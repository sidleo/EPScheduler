import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { assertOk, hasErrors, issue, PluginKitError, type ValidationIssue } from './errors.js'
import {
  checkCompatibility,
  isValidNodeCode,
  isValidPackageName,
  validateManifest,
  type ManifestValidationOptions,
  type PluginNodeCatalogEntry,
  type ValidatedPluginManifest,
} from './manifest.js'
import { tarballFileName } from './naming.js'
import { isPlainObject } from './schema.js'
import { isValidRange, parseSemVer, satisfies } from './semver.js'
import { analyzeTarball, packTarball, sha256Hex, writeTarball, type PackOptions } from './tarball.js'

export const RELEASE_INDEX_FILENAME = 'eps-plugins.json'
export const RELEASE_INDEX_FORMAT = 1

export interface ReleaseIndexPlugin {
  name: string
  version: string
  displayName?: string
  description?: string
  tarball: string
  sha256: string
  engines: { epscheduler: string }
  apiVersion: number
  permissions: string[]
  nodes: PluginNodeCatalogEntry[]
}

export interface ReleaseIndex {
  format: 1
  release: string
  commit: string
  plugins: ReleaseIndexPlugin[]
}

export interface ReleaseIndexValidationOptions {
  engineVersion?: string
  apiVersion?: number
  /** Enforce `<scope-name>-<version>.tgz` (default true). */
  checkTarballNaming?: boolean
}

const HEX40_RE = /^[0-9a-f]{40}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const TARBALL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/

/** A release index tarball field must be a bare `.tgz` filename, never a path. */
export function isSafeTarballFileName(fileName: unknown): fileName is string {
  return (
    typeof fileName === 'string' &&
    fileName.length <= 255 &&
    TARBALL_NAME_RE.test(fileName) &&
    !fileName.includes('..') &&
    !fileName.includes('/') &&
    !fileName.includes('\\')
  )
}

/** Validate the structure and compatibility of an `eps-plugins.json` index. */
export function validateReleaseIndex(index: unknown, options: ReleaseIndexValidationOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const checkNaming = options.checkTarballNaming ?? true
  if (!isPlainObject(index)) {
    issues.push(issue('error', 'invalid-index', '发布索引必须是 JSON 对象'))
    return issues
  }
  if (index.format !== RELEASE_INDEX_FORMAT) {
    issues.push(
      issue('error', 'invalid-index-format', `发布索引 format 必须为 ${RELEASE_INDEX_FORMAT}（当前值: ${JSON.stringify(index.format)}）`, 'format'),
    )
  }
  if (typeof index.release !== 'string' || index.release.trim() === '') {
    issues.push(issue('error', 'invalid-release', 'release 必须是非空字符串', 'release'))
  }
  if (typeof index.commit !== 'string' || !HEX40_RE.test(index.commit)) {
    issues.push(issue('error', 'invalid-commit', 'commit 必须是 40 位小写 git commit SHA', 'commit'))
  }
  if (!Array.isArray(index.plugins) || index.plugins.length === 0) {
    issues.push(issue('error', 'invalid-index-plugins', 'plugins 必须是非空数组', 'plugins'))
    return issues
  }
  let engineVersionValid = false
  if (options.engineVersion !== undefined) {
    engineVersionValid = parseSemVer(options.engineVersion) !== null
    if (!engineVersionValid) {
      issues.push(issue('error', 'invalid-engine-version', `宿主引擎版本不合法: ${options.engineVersion}`))
    }
  }
  const supportedApi = options.apiVersion ?? 1
  const seenNames = new Set<string>()
  const seenTarballs = new Set<string>()
  const nodeOwners = new Map<string, string>()

  index.plugins.forEach((plugin, indexNumber) => {
    const base = `plugins[${indexNumber}]`
    if (!isPlainObject(plugin)) {
      issues.push(issue('error', 'invalid-index-plugin', '插件条目必须是对象', base))
      return
    }
    const name = plugin.name
    if (!isValidPackageName(name)) {
      issues.push(issue('error', 'invalid-name', 'name 必须是小写 npm 包名（可带 @scope/）', `${base}.name`))
    } else {
      if (seenNames.has(name)) {
        issues.push(issue('error', 'duplicate-package-name', `包名 "${name}" 在索引中重复`, `${base}.name`))
      }
      seenNames.add(name)
    }
    const version = plugin.version
    const versionValid = typeof version === 'string' && parseSemVer(version) !== null
    if (!versionValid) {
      issues.push(issue('error', 'invalid-version', 'version 必须是合法 semver', `${base}.version`))
    }
    if (plugin.displayName !== undefined && (typeof plugin.displayName !== 'string' || plugin.displayName.trim() === '')) {
      issues.push(issue('error', 'invalid-display-name', 'displayName 必须是非空字符串', `${base}.displayName`))
    }
    if (plugin.description !== undefined && typeof plugin.description !== 'string') {
      issues.push(issue('error', 'invalid-description', 'description 必须是字符串', `${base}.description`))
    }
    const tarball = plugin.tarball
    if (!isSafeTarballFileName(tarball)) {
      issues.push(
        issue('error', 'invalid-tarball-name', 'tarball 必须是同目录下的 .tgz 文件名（不能含路径分隔符或 ".."）', `${base}.tarball`),
      )
    } else {
      if (seenTarballs.has(tarball)) {
        issues.push(issue('error', 'duplicate-tarball-name', `tarball 文件名 "${tarball}" 重复`, `${base}.tarball`))
      }
      seenTarballs.add(tarball)
      if (checkNaming && isValidPackageName(name) && versionValid && tarball !== tarballFileName(name, version)) {
        issues.push(
          issue(
            'error',
            'tarball-name-mismatch',
            `tarball 文件名应为 "${tarballFileName(name, version)}"（当前: ${tarball}）`,
            `${base}.tarball`,
          ),
        )
      }
    }
    if (typeof plugin.sha256 !== 'string' || !SHA256_RE.test(plugin.sha256)) {
      issues.push(issue('error', 'invalid-sha256', 'sha256 必须是 64 位小写十六进制字符串', `${base}.sha256`))
    }
    const engines = plugin.engines
    if (!isPlainObject(engines) || typeof engines.epscheduler !== 'string' || !isValidRange(engines.epscheduler)) {
      issues.push(issue('error', 'invalid-engines', 'engines.epscheduler 必须是合法的 semver 范围', `${base}.engines.epscheduler`))
    } else if (engineVersionValid && options.engineVersion !== undefined && !satisfies(options.engineVersion, engines.epscheduler)) {
      issues.push(
        issue(
          'error',
          'incompatible-engine',
          `插件要求 EPScheduler ${engines.epscheduler}，当前宿主版本 ${options.engineVersion} 不满足`,
          `${base}.engines.epscheduler`,
        ),
      )
    }
    if (plugin.apiVersion !== supportedApi) {
      issues.push(
        issue(
          'error',
          'incompatible-api-version',
          `插件 apiVersion=${JSON.stringify(plugin.apiVersion)} 与宿主支持的 apiVersion=${supportedApi} 不兼容`,
          `${base}.apiVersion`,
        ),
      )
    }
    if (!Array.isArray(plugin.permissions)) {
      issues.push(issue('error', 'invalid-permissions', 'permissions 必须是字符串数组', `${base}.permissions`))
    } else {
      const seen = new Set<string>()
      plugin.permissions.forEach((permission, permissionIndex) => {
        if (typeof permission !== 'string' || permission.trim() === '') {
          issues.push(issue('error', 'invalid-permissions', 'permission 必须是非空字符串', `${base}.permissions[${permissionIndex}]`))
          return
        }
        if (seen.has(permission)) {
          issues.push(issue('warning', 'duplicate-permission', `权限披露标签 "${permission}" 重复`, `${base}.permissions[${permissionIndex}]`))
        }
        seen.add(permission)
      })
    }
    if (plugin.nodes !== undefined && !Array.isArray(plugin.nodes)) {
      issues.push(issue('error', 'invalid-nodes', 'nodes 必须是静态节点目录数组（可为空）', `${base}.nodes`))
    } else if (Array.isArray(plugin.nodes)) {
      const seenCodes = new Set<string>()
      plugin.nodes.forEach((node, nodeIndex) => {
        const nodeBase = `${base}.nodes[${nodeIndex}]`
        if (!isPlainObject(node)) {
          issues.push(issue('error', 'invalid-nodes', '节点目录项必须是 { code, displayName } 对象', nodeBase))
          return
        }
        if (!isValidNodeCode(node.code)) {
          issues.push(issue('error', 'invalid-node-code', '节点 code 不合法', `${nodeBase}.code`))
        } else {
          if (seenCodes.has(node.code)) {
            issues.push(issue('error', 'duplicate-node-code', `节点 code "${node.code}" 重复`, `${nodeBase}.code`))
          }
          seenCodes.add(node.code)
          const owner = nodeOwners.get(node.code)
          if (owner && owner !== name) {
            issues.push(
              issue(
                'warning',
                'duplicate-node-code-across-plugins',
                `节点 code "${node.code}" 同时由 ${owner} 与 ${String(name)} 声明，激活时注册会冲突`,
                `${nodeBase}.code`,
              ),
            )
          } else if (!owner && typeof name === 'string') {
            nodeOwners.set(node.code, name)
          }
        }
        if (typeof node.displayName !== 'string' || node.displayName.trim() === '') {
          issues.push(issue('error', 'invalid-node-display-name', '节点 displayName 必须是非空字符串', `${nodeBase}.displayName`))
        }
      })
    }
  })
  return issues
}

export interface VerifyBundleOptions extends ReleaseIndexValidationOptions {}

export interface ReleaseVerification {
  ok: boolean
  issues: ValidationIssue[]
  index: ReleaseIndex | null
  plugins: Array<{
    name: string
    version: string
    tarball: string
    sha256: string
    manifest: ValidatedPluginManifest | null
  }>
}

function sameStringSet(a: string[], b: string[]): boolean {
  const left = [...a].sort()
  const right = [...b].sort()
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function sameNodeCatalog(a: PluginNodeCatalogEntry[], b: PluginNodeCatalogEntry[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort((x, y) => x.code.localeCompare(y.code))
  const right = [...b].sort((x, y) => x.code.localeCompare(y.code))
  return left.every((item, index) => item.code === right[index].code && item.displayName === right[index].displayName)
}

/**
 * Verify a release index together with the tarball bytes it lists: digests,
 * tarball safety, manifest validity and metadata equality.
 */
export function verifyReleaseBundle(
  index: unknown,
  tarballs: Map<string, Uint8Array> | Record<string, Uint8Array>,
  options: VerifyBundleOptions = {},
): ReleaseVerification {
  const issues = validateReleaseIndex(index, options)
  const verified: ReleaseVerification['plugins'] = []
  const lookup = (fileName: string): Uint8Array | undefined => {
    if (tarballs instanceof Map) return tarballs.get(fileName)
    return (tarballs as Record<string, Uint8Array>)[fileName]
  }
  const plugins = isPlainObject(index) && Array.isArray(index.plugins) ? index.plugins : []

  plugins.forEach((entry, entryIndex) => {
    const base = `plugins[${entryIndex}]`
    if (!isPlainObject(entry)) return
    const name = typeof entry.name === 'string' ? entry.name : ''
    const version = typeof entry.version === 'string' ? entry.version : ''
    const tarball = typeof entry.tarball === 'string' ? entry.tarball : ''
    if (!isSafeTarballFileName(tarball)) return
    const data = lookup(tarball)
    if (!data) {
      issues.push(issue('error', 'tarball-missing', `发布目录缺少索引列出的 tarball: ${tarball}`, `${base}.tarball`))
      return
    }
    const actualSha = sha256Hex(data)
    if (typeof entry.sha256 === 'string' && entry.sha256 !== actualSha) {
      issues.push(
        issue(
          'error',
          'digest-mismatch',
          `tarball ${tarball} 的 SHA-256 不匹配：索引 ${entry.sha256}，实际 ${actualSha}`,
          `${base}.sha256`,
        ),
      )
    }
    const analysis = analyzeTarball(data, { engineVersion: options.engineVersion })
    issues.push(
      ...analysis.issues.map((item) => ({ ...item, path: item.path ? `${base}: ${item.path}` : base })),
    )
    const manifest = analysis.manifest
    if (!manifest) {
      verified.push({ name, version, tarball, sha256: actualSha, manifest: null })
      return
    }
    const manifestName = manifest.name
    const manifestVersion = manifest.version
    if (manifestName !== name) {
      issues.push(issue('error', 'manifest-mismatch', `tarball 内包名 ${manifestName} 与索引 ${name} 不一致`, `${base}.name`))
    }
    if (manifestVersion !== version) {
      issues.push(issue('error', 'manifest-mismatch', `tarball 内版本 ${manifestVersion} 与索引 ${version} 不一致`, `${base}.version`))
    }
    const manifestRange = manifest.engines.epscheduler
    const entryEngines = isPlainObject(entry.engines) ? entry.engines.epscheduler : undefined
    if (entryEngines !== manifestRange) {
      issues.push(
        issue('error', 'manifest-mismatch', `索引 engines.epscheduler=${JSON.stringify(entryEngines)} 与 tarball 内 ${JSON.stringify(manifestRange)} 不一致`, `${base}.engines.epscheduler`),
      )
    }
    if (entry.apiVersion !== manifest.epscheduler.apiVersion) {
      issues.push(
        issue('error', 'manifest-mismatch', `索引 apiVersion 与 tarball 内不一致`, `${base}.apiVersion`),
      )
    }
    if (entry.displayName !== undefined && entry.displayName !== manifest.epscheduler.displayName) {
      issues.push(issue('error', 'manifest-mismatch', '索引 displayName 与 tarball 内清单不一致', `${base}.displayName`))
    }
    if (entry.description !== undefined && entry.description !== manifest.epscheduler.description) {
      issues.push(issue('error', 'manifest-mismatch', '索引 description 与 tarball 内清单不一致', `${base}.description`))
    }
    if (Array.isArray(entry.permissions) && !sameStringSet(entry.permissions as string[], manifest.epscheduler.permissions)) {
      issues.push(issue('error', 'manifest-mismatch', `索引 permissions 与 tarball 内清单不一致`, `${base}.permissions`))
    }
    if (Array.isArray(entry.nodes) && !sameNodeCatalog(entry.nodes as PluginNodeCatalogEntry[], manifest.epscheduler.nodes ?? [])) {
      issues.push(issue('error', 'manifest-mismatch', `索引 nodes 静态目录与 tarball 内清单不一致`, `${base}.nodes`))
    }
    verified.push({ name: manifestName, version: manifestVersion, tarball, sha256: actualSha, manifest })
  })

  return {
    ok: !hasErrors(issues),
    issues,
    index: isPlainObject(index) ? (index as unknown as ReleaseIndex) : null,
    plugins: verified,
  }
}

export interface VerifyReleaseDirOptions extends ReleaseIndexValidationOptions {}

export interface ReleaseDirVerification extends ReleaseVerification {
  indexFile: string
}

/** Read `eps-plugins.json` plus referenced tarballs from a release directory and verify everything. */
export function verifyReleaseDir(dirOrIndexPath: string, options: VerifyReleaseDirOptions = {}): ReleaseDirVerification {
  const absolute = resolve(dirOrIndexPath)
  let indexFile: string
  try {
    indexFile = statSync(absolute).isDirectory() ? join(absolute, RELEASE_INDEX_FILENAME) : absolute
  } catch (error) {
    return {
      ok: false,
      issues: [issue('error', 'invalid-index', `发布索引不存在: ${absolute} (${(error as Error).message})`)],
      index: null,
      plugins: [],
      indexFile: absolute,
    }
  }
  const directory = dirname(indexFile)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(indexFile, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      issues: [issue('error', 'invalid-index', `无法读取或解析发布索引 ${indexFile}: ${(error as Error).message}`)],
      index: null,
      plugins: [],
      indexFile,
    }
  }
  const tarballs = new Map<string, Uint8Array>()
  const plugins = isPlainObject(parsed) && Array.isArray(parsed.plugins) ? parsed.plugins : []
  for (const entry of plugins) {
    if (!isPlainObject(entry)) continue
    const fileName = entry.tarball
    if (!isSafeTarballFileName(fileName)) continue
    try {
      tarballs.set(fileName, readFileSync(join(directory, fileName)))
    } catch {
      // verifyReleaseBundle reports the missing tarball.
    }
  }
  const result = verifyReleaseBundle(parsed, tarballs, options)
  const extraIssues: ValidationIssue[] = []
  try {
    const listed = new Set(tarballs.keys())
    for (const name of readdirSync(directory)) {
      if (name.endsWith('.tgz') && !listed.has(name)) {
        extraIssues.push(issue('warning', 'unlisted-tarball', `发布目录中存在索引未列出的 tarball: ${name}`))
      }
    }
  } catch {
    // Directory listing failure does not affect verification of listed files.
  }
  return { ...result, issues: [...result.issues, ...extraIssues], indexFile }
}

export interface BuildReleaseOptions {
  packageDirs: string[]
  outDir: string
  release: string
  commit?: string
  repoDir?: string
  engineVersion?: string
  /** Remove existing `*.tgz` and `eps-plugins.json` in outDir before writing. */
  clean?: boolean
  pack?: Omit<PackOptions, 'engineVersion' | 'excludeDir' | 'mtime' | 'compressLevel'>
}

export interface BuiltRelease {
  index: ReleaseIndex
  indexFile: string
  tarballs: Array<{ name: string; version: string; filePath: string; fileName: string; sha256: string }>
}

export function resolveGitCommit(repoDir: string): string | null {
  try {
    const output = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return HEX40_RE.test(output) ? output : null
  } catch {
    return null
  }
}

/**
 * Build a complete release directory: validate/pack every plugin package,
 * write the tarballs and the `eps-plugins.json` release index.
 */
export function buildRelease(options: BuildReleaseOptions): BuiltRelease {
  if (!Array.isArray(options.packageDirs) || options.packageDirs.length === 0) {
    throw new PluginKitError('没有可打包的插件包目录', [issue('error', 'no-packages', 'packageDirs 不能为空')])
  }
  if (typeof options.release !== 'string' || options.release.trim() === '') {
    throw new PluginKitError('release 不能为空', [issue('error', 'invalid-release', '必须提供 --release <name>')])
  }
  const commit = options.commit ?? resolveGitCommit(options.repoDir ?? process.cwd())
  if (!commit || !HEX40_RE.test(commit)) {
    throw new PluginKitError('无法确定 git commit', [
      issue('error', 'invalid-commit', '请传入 --commit <40 位 git SHA>，或确保仓库有 HEAD 且 git 可用'),
    ])
  }
  const outDir = resolve(options.outDir)
  const seenNames = new Set<string>()
  const packed = options.packageDirs.map((dir) => {
    const result = packTarball(dir, {
      engineVersion: options.engineVersion,
      checkLifecycleScripts: options.pack?.checkLifecycleScripts,
      checkRuntimeDependencies: options.pack?.checkRuntimeDependencies,
      files: options.pack?.files,
      excludeDir: outDir,
    })
    if (seenNames.has(result.manifest.name)) {
      throw new PluginKitError('发布中包名重复', [
        issue('error', 'duplicate-package-name', `包名 "${result.manifest.name}" 在本次发布中重复`),
      ])
    }
    seenNames.add(result.manifest.name)
    return result
  })

  mkdirSync(outDir, { recursive: true })
  if (options.clean) {
    for (const name of readdirSync(outDir)) {
      if (name === RELEASE_INDEX_FILENAME || name.endsWith('.tgz')) {
        rmSync(join(outDir, name), { force: true })
      }
    }
  }

  const tarballs: BuiltRelease['tarballs'] = []
  const indexPlugins: ReleaseIndexPlugin[] = []
  for (const item of packed) {
    const filePath = join(outDir, item.fileName)
    writeFileSync(filePath, item.data)
    tarballs.push({
      name: item.manifest.name,
      version: item.manifest.version,
      filePath,
      fileName: item.fileName,
      sha256: item.sha256,
    })
    indexPlugins.push({
      name: item.manifest.name,
      version: item.manifest.version,
      displayName: item.manifest.epscheduler.displayName,
      description: item.manifest.epscheduler.description,
      tarball: item.fileName,
      sha256: item.sha256,
      engines: { epscheduler: item.manifest.engines.epscheduler },
      apiVersion: item.manifest.epscheduler.apiVersion,
      permissions: [...item.manifest.epscheduler.permissions],
      nodes: (item.manifest.epscheduler.nodes ?? []).map((node) => ({ code: node.code, displayName: node.displayName })),
    })
  }
  const index: ReleaseIndex = {
    format: 1,
    release: options.release,
    commit,
    plugins: indexPlugins,
  }
  const indexIssues = validateReleaseIndex(index, { engineVersion: options.engineVersion })
  assertOk(indexIssues, '生成的发布索引校验失败')
  const indexFile = join(outDir, RELEASE_INDEX_FILENAME)
  writeFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`)
  return { index, indexFile, tarballs }
}

/**
 * Locate plugin packages in a repository: the root package, legacy `packages/*` / `plugins/*`
 * layouts, or the canonical `plugins/builtin/*` and `plugins/external/*` directories.
 */
export function discoverPluginPackages(repoDir: string): string[] {
  const root = resolve(repoDir)
  const rootManifestPath = join(root, 'package.json')
  try {
    const rootManifest: unknown = JSON.parse(readFileSync(rootManifestPath, 'utf8'))
    if (isPlainObject(rootManifest) && isPlainObject(rootManifest.epscheduler)) return [root]
  } catch {
    // Fall through to workspace-style discovery.
  }
  const discovered: string[] = []
  for (const parent of ['packages', 'plugins', 'plugins/builtin', 'plugins/external']) {
    const parentDir = join(root, parent)
    let names: string[] = []
    try {
      names = readdirSync(parentDir).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const candidateDir = join(parentDir, name)
      try {
        const manifest: unknown = JSON.parse(readFileSync(join(candidateDir, 'package.json'), 'utf8'))
        if (isPlainObject(manifest) && isPlainObject(manifest.epscheduler)) discovered.push(candidateDir)
      } catch {
        // Not a package directory.
      }
    }
  }
  return discovered
}

export { writeTarball, tarballFileName }
