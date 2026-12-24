import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertOk, hasErrors, issue, type ValidationIssue } from './errors.js'
import { isPlainObject } from './schema.js'
import { isValidRange, parseSemVer, satisfies } from './semver.js'

export const PLUGIN_API_VERSION = 1
export const SUPPORTED_API_VERSIONS: readonly number[] = [PLUGIN_API_VERSION]

/**
 * Scripts the installer never runs (mirrors `FORBIDDEN_PLUGIN_SCRIPTS` in
 * `@epscheduler/sdk`). A plugin must not rely on any of them.
 */
export const FORBIDDEN_PLUGIN_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'prepare',
  'prepack',
  'postpack',
  'prepublish',
  'prepublishOnly',
] as const

export const INSTALL_LIFECYCLE_SCRIPTS = FORBIDDEN_PLUGIN_SCRIPTS

export interface PluginNodeCatalogEntry {
  code: string
  displayName: string
}

export interface PluginEpschedulerManifest {
  apiVersion: number
  displayName: string
  description: string
  permissions: string[]
  nodes?: PluginNodeCatalogEntry[]
}

export interface PluginManifest {
  name: string
  version: string
  type?: string
  exports?: unknown
  engines?: Record<string, unknown>
  epscheduler?: unknown
  scripts?: Record<string, unknown>
  dependencies?: Record<string, unknown>
  optionalDependencies?: Record<string, unknown>
  peerDependencies?: Record<string, unknown>
  [key: string]: unknown
}

export interface ValidatedPluginManifest extends PluginManifest {
  type: 'module'
  engines: { epscheduler: string; [key: string]: unknown }
  epscheduler: PluginEpschedulerManifest
}

export interface ManifestValidationOptions {
  /** Host engine version to check `engines.epscheduler` against. Omit to skip compatibility. */
  engineVersion?: string
  /** Check install-time lifecycle scripts (default true). */
  checkLifecycleScripts?: boolean
  /** Reject declared runtime dependencies (default true). */
  checkRuntimeDependencies?: boolean
}

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const NODE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function isValidPackageName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 214 && PACKAGE_NAME_RE.test(name)
}

export function isValidNodeCode(code: unknown): code is string {
  return typeof code === 'string' && code.length > 0 && code.length <= 128 && NODE_CODE_RE.test(code)
}

/** Resolve the root export target from package.json `exports`. */
export function resolveRootExportTarget(exportsField: unknown): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value
    if (!isPlainObject(value)) return null
    for (const key of ['import', 'default', 'node', 'types']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const target = pick(value[key])
        if (target) return target
      }
    }
    return null
  }
  if (typeof exportsField === 'string') return exportsField
  if (!isPlainObject(exportsField)) return null
  if (Object.prototype.hasOwnProperty.call(exportsField, '.')) return pick(exportsField['.'])
  const hasConditionKeys = Object.keys(exportsField).some((key) => !key.startsWith('.'))
  if (hasConditionKeys) return pick(exportsField)
  return null
}

function isSafeRelativeTarget(target: string): boolean {
  if (!target.startsWith('./')) return false
  if (target.includes('\\') || target.includes('\0')) return false
  const segments = target.slice(2).split('/')
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/**
 * Validate a plugin package.json manifest (the `epscheduler` section, package
 * metadata, exports, engine range, install-time scripts and runtime deps).
 */
export function validateManifest(manifest: unknown, options: ManifestValidationOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const checkLifecycle = options.checkLifecycleScripts ?? true
  const checkRuntimeDeps = options.checkRuntimeDependencies ?? true

  if (!isPlainObject(manifest)) {
    issues.push(issue('error', 'invalid-manifest', 'package.json 必须是 JSON 对象'))
    return issues
  }

  const name = manifest.name
  if (!isValidPackageName(name)) {
    issues.push(issue('error', 'invalid-name', 'name 必须是小写 npm 包名（可带 @scope/）', 'name'))
  }

  const version = manifest.version
  if (typeof version !== 'string' || !parseSemVer(version)) {
    issues.push(issue('error', 'invalid-version', 'version 必须是合法 semver（如 1.2.0）', 'version'))
  }

  if (manifest.type !== 'module') {
    issues.push(issue('error', 'module-type-required', '插件包必须是 ESM：type 必须为 "module"', 'type'))
  }

  const target = resolveRootExportTarget(manifest.exports)
  if (!target) {
    issues.push(issue('error', 'invalid-exports', 'exports 必须声明 "." 的 ESM 入口（如 { ".": "./dist/index.js" }）', 'exports'))
  } else if (!isSafeRelativeTarget(target)) {
    issues.push(issue('error', 'invalid-exports', `入口 "${target}" 必须是以 "./" 开头且不越出包目录的相对路径`, 'exports'))
  } else if (!/\.(?:m?js)$/.test(target)) {
    issues.push(issue('error', 'invalid-exports', `入口 "${target}" 必须是 .js 或 .mjs 文件`, 'exports'))
  }

  const engines = manifest.engines
  const engineRange = isPlainObject(engines) ? engines.epscheduler : undefined
  if (typeof engineRange !== 'string' || engineRange.trim() === '') {
    issues.push(issue('error', 'engines-missing', 'engines.epscheduler 必填（如 ">=1.0.0 <2"）', 'engines.epscheduler'))
  } else if (!isValidRange(engineRange)) {
    issues.push(issue('error', 'engines-invalid', `engines.epscheduler 不是合法的 semver 范围: ${engineRange}`, 'engines.epscheduler'))
  }

  const eps = manifest.epscheduler
  if (!isPlainObject(eps)) {
    issues.push(issue('error', 'invalid-epscheduler-section', 'package.json 缺少 epscheduler 元数据对象', 'epscheduler'))
  } else {
    if (eps.apiVersion !== PLUGIN_API_VERSION) {
      issues.push(
        issue(
          'error',
          'unsupported-api-version',
          `epscheduler.apiVersion 必须为 ${PLUGIN_API_VERSION}（当前值: ${JSON.stringify(eps.apiVersion)}）`,
          'epscheduler.apiVersion',
        ),
      )
    }
    if (typeof eps.displayName !== 'string' || eps.displayName.trim() === '') {
      issues.push(issue('error', 'invalid-display-name', 'epscheduler.displayName 必须是非空字符串', 'epscheduler.displayName'))
    }
    if (typeof eps.description !== 'string') {
      issues.push(issue('error', 'invalid-description', 'epscheduler.description 必须是字符串', 'epscheduler.description'))
    } else if (eps.description.trim() === '') {
      issues.push(issue('warning', 'empty-description', 'epscheduler.description 为空，安装确认页将没有说明', 'epscheduler.description'))
    }
    if (!Array.isArray(eps.permissions)) {
      issues.push(issue('error', 'invalid-permissions', 'epscheduler.permissions 必须是字符串数组（可为空数组）', 'epscheduler.permissions'))
    } else {
      const seen = new Set<string>()
      eps.permissions.forEach((permission, index) => {
        if (typeof permission !== 'string' || permission.trim() === '') {
          issues.push(issue('error', 'invalid-permissions', 'permission 必须是非空字符串', `epscheduler.permissions[${index}]`))
          return
        }
        if (seen.has(permission)) {
          issues.push(issue('warning', 'duplicate-permission', `权限披露标签 "${permission}" 重复`, `epscheduler.permissions[${index}]`))
        }
        seen.add(permission)
      })
    }
    if (eps.nodes !== undefined && !Array.isArray(eps.nodes)) {
      issues.push(issue('error', 'invalid-nodes', 'epscheduler.nodes 必须是静态节点目录数组（可为空）', 'epscheduler.nodes'))
    } else if (Array.isArray(eps.nodes)) {
      const seenCodes = new Set<string>()
      eps.nodes.forEach((node, index) => {
        const field = `epscheduler.nodes[${index}]`
        if (!isPlainObject(node)) {
          issues.push(issue('error', 'invalid-nodes', '节点目录项必须是 { code, displayName } 对象', field))
          return
        }
        if (!isValidNodeCode(node.code)) {
          issues.push(
            issue('error', 'invalid-node-code', '节点 code 必须以字母或数字开头，仅包含字母、数字、点、下划线和连字符', `${field}.code`),
          )
        } else {
          if (seenCodes.has(node.code)) {
            issues.push(issue('error', 'duplicate-node-code', `节点 code "${node.code}" 重复`, `${field}.code`))
          }
          seenCodes.add(node.code)
        }
        if (typeof node.displayName !== 'string' || node.displayName.trim() === '') {
          issues.push(issue('error', 'invalid-node-display-name', '节点 displayName 必须是非空字符串', `${field}.displayName`))
        }
      })
    }
  }

  if (checkLifecycle) {
    const scripts = isPlainObject(manifest.scripts) ? manifest.scripts : {}
    for (const name of INSTALL_LIFECYCLE_SCRIPTS) {
      if (typeof scripts[name] === 'string' && scripts[name].trim() !== '') {
        issues.push(
          issue(
            'error',
            'lifecycle-script',
            `禁止安装期生命周期脚本 scripts.${name}：安装器不会执行它，请在发布前手动构建并把产物打进 tarball`,
            `scripts.${name}`,
          ),
        )
      }
    }
  }

  if (checkRuntimeDeps) {
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      const deps = manifest[field]
      if (isPlainObject(deps) && Object.keys(deps).length > 0) {
        issues.push(
          issue(
            'error',
            'runtime-dependencies',
            `${field} 非空：tarball 必须自包含，请用打包器（如 tsup）把运行时依赖打进 dist，并从已发布 package.json 移除 ${field}`,
            field,
          ),
        )
      }
    }
    const peerDeps = manifest.peerDependencies
    if (isPlainObject(peerDeps) && Object.keys(peerDeps).length > 0) {
      issues.push(
        issue('warning', 'peer-dependencies-declared', '安装器不会安装 peerDependencies；运行时依赖必须已打进 dist', 'peerDependencies'),
      )
    }
  }

  if (options.engineVersion !== undefined) {
    issues.push(...checkCompatibility(manifest, { engineVersion: options.engineVersion }))
  }

  return issues
}

/** Validate the manifest against a concrete host engine version and API version. */
export function checkCompatibility(
  manifest: unknown,
  host: { engineVersion: string; apiVersion?: number },
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!parseSemVer(host.engineVersion)) {
    issues.push(issue('error', 'invalid-engine-version', `宿主引擎版本不合法: ${host.engineVersion}`))
    return issues
  }
  const supportedApi = host.apiVersion ?? PLUGIN_API_VERSION
  if (!isPlainObject(manifest)) {
    issues.push(issue('error', 'invalid-manifest', 'package.json 必须是 JSON 对象'))
    return issues
  }
  const eps = isPlainObject(manifest.epscheduler) ? manifest.epscheduler : null
  if (!eps) {
    issues.push(issue('error', 'invalid-epscheduler-section', 'package.json 缺少 epscheduler 元数据对象', 'epscheduler'))
  } else if (eps.apiVersion !== supportedApi) {
    issues.push(
      issue(
        'error',
        'incompatible-api-version',
        `插件 apiVersion=${JSON.stringify(eps.apiVersion)} 与宿主支持的 apiVersion=${supportedApi} 不兼容`,
        'epscheduler.apiVersion',
      ),
    )
  }
  const engines = isPlainObject(manifest.engines) ? manifest.engines : {}
  const range = engines.epscheduler
  if (typeof range !== 'string' || !isValidRange(range)) {
    issues.push(issue('error', 'engines-invalid', 'engines.epscheduler 缺失或不是合法的 semver 范围', 'engines.epscheduler'))
  } else if (!satisfies(host.engineVersion, range)) {
    issues.push(
      issue(
        'error',
        'incompatible-engine',
        `插件要求 EPScheduler ${range}，当前宿主版本 ${host.engineVersion} 不满足`,
        'engines.epscheduler',
      ),
    )
  }
  return issues
}

/** Validate and return a typed manifest, throwing PluginKitError on errors. */
export function assertValidManifest(manifest: unknown, options: ManifestValidationOptions = {}): ValidatedPluginManifest {
  const issues = validateManifest(manifest, options)
  assertOk(issues, '插件清单校验失败')
  return manifest as ValidatedPluginManifest
}

/** Read `<packageDir>/package.json`, validate it and return the typed manifest. */
export function readPluginManifest(packageDir: string, options: ManifestValidationOptions = {}): ValidatedPluginManifest {
  const manifestPath = join(packageDir, 'package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`无法读取插件清单 ${manifestPath}: ${(error as Error).message}`)
  }
  return assertValidManifest(parsed, options)
}

export function manifestHasErrors(issues: readonly ValidationIssue[]): boolean {
  return hasErrors(issues)
}

export interface RegisteredNodeLike {
  code: string
  displayName?: string
}

/**
 * Verify the runtime node registrations exactly match the static catalog:
 * every declared node registered, no undeclared node, and display names agree.
 * Used by the author test helper and available to the host plugin manager.
 */
export function verifyRegisteredNodes(
  manifest: Pick<PluginManifest, 'epscheduler'>,
  registered: Iterable<RegisteredNodeLike>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const eps = isPlainObject(manifest.epscheduler) ? manifest.epscheduler : null
  const declared = Array.isArray(eps?.nodes) ? (eps!.nodes as PluginNodeCatalogEntry[]) : []
  const catalog = new Map<string, string>()
  for (const node of declared) {
    if (node && typeof node.code === 'string') catalog.set(node.code, node.displayName)
  }
  const runtime = new Map<string, string | undefined>()
  for (const node of registered) {
    if (!node || typeof node.code !== 'string') continue
    runtime.set(node.code, node.displayName)
  }
  for (const [code, displayName] of catalog) {
    if (!runtime.has(code)) {
      issues.push(issue('error', 'node-not-registered', `清单声明的节点 "${code}" 未在激活时注册`, 'epscheduler.nodes'))
    } else if (typeof runtime.get(code) === 'string' && runtime.get(code) !== displayName) {
      issues.push(
        issue('error', 'node-display-name-mismatch', `节点 "${code}" 的 displayName 与静态目录不一致`, `nodes.${code}.displayName`),
      )
    }
  }
  for (const code of runtime.keys()) {
    if (!catalog.has(code)) {
      issues.push(issue('error', 'node-not-in-manifest', `激活时注册的节点 "${code}" 未在 package.json 静态目录声明`, `nodes.${code}`))
    }
  }
  return issues
}
