import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { assertOk, hasErrors, issue, PluginKitError, type ValidationIssue } from './errors.js'
import {
  assertValidManifest,
  validateManifest,
  type ManifestValidationOptions,
  type ValidatedPluginManifest,
} from './manifest.js'
import { tarballFileName } from './naming.js'
import { isPlainObject } from './schema.js'
import { createTar, DEFAULT_TAR_MTIME, parseTar, type TarEntry } from './tar.js'

export interface TarballLimits {
  maxEntries: number
  maxFileBytes: number
  maxTotalBytes: number
  maxPathLength: number
}

export const DEFAULT_TARBALL_LIMITS: TarballLimits = {
  maxEntries: 512,
  maxFileBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxPathLength: 240,
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Host-internal modules a plugin must never import at runtime. The SDK is
 * type-only; upstream cordis would create a second instance inside a plugin
 * bundle, so both are refused.
 */
export const FORBIDDEN_RUNTIME_MODULES = [
  'cordis',
  '@deepseek-ai/cordis',
  '@epscheduler/sdk',
  '@epscheduler/core',
  '@epscheduler/server',
  '@epscheduler/plugin-tooling',
] as const

const FORBIDDEN_RUNTIME_PREFIXES = ['@deepseek-ai/', '@cordisjs/']
const BUNDLED_CORDIS_MARKERS = [/\bFiberState\b/, /\bFiberError\b/, /@cordisjs\//, /@deepseek-ai\/cordis/]

export interface ForbiddenRuntimeReference {
  file: string
  kind: 'import' | 'require' | 'dynamic-import' | 'bundle-marker'
  specifier: string
}

function isForbiddenRuntimeSpecifier(specifier: string): boolean {
  return (
    (FORBIDDEN_RUNTIME_MODULES as readonly string[]).some((module) => specifier === module || specifier.startsWith(`${module}/`)) ||
    FORBIDDEN_RUNTIME_PREFIXES.some((prefix) => specifier.startsWith(prefix))
  )
}

/** Scan emitted JavaScript for runtime references to host internals or bundled cordis. */
export function scanForbiddenRuntimeImports(source: string, file = '<source>'): ForbiddenRuntimeReference[] {
  const references: ForbiddenRuntimeReference[] = []
  const seen = new Set<string>()
  const record = (kind: ForbiddenRuntimeReference['kind'], value: string): void => {
    const key = `${kind}:${value}`
    if (seen.has(key)) return
    seen.add(key)
    references.push({ file, kind, specifier: value })
  }
  const patterns: Array<{ kind: ForbiddenRuntimeReference['kind']; regex: RegExp }> = [
    { kind: 'import', regex: /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g },
    { kind: 'require', regex: /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g },
    { kind: 'dynamic-import', regex: /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g },
  ]
  for (const { kind, regex } of patterns) {
    for (const match of source.matchAll(regex)) {
      const specifier = match[1]
      if (specifier && isForbiddenRuntimeSpecifier(specifier)) record(kind, specifier)
    }
  }
  for (const marker of BUNDLED_CORDIS_MARKERS) {
    if (marker.test(source)) record('bundle-marker', String(marker))
  }
  return references
}

export type TarballPathCheck =
  | { ok: true; path: string; relativePath: string }
  | { ok: false; message: string }

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*\x00-\x1f]/

/**
 * Validate a tar entry path before extraction: must be a safe relative path
 * under `package/`. Rejects absolute paths, drive letters, backslashes, `..`,
 * `.`, empty segments and Windows-reserved / invalid names.
 */
export function checkTarballPath(raw: string, options: { maxPathLength?: number } = {}): TarballPathCheck {
  const maxPathLength = options.maxPathLength ?? DEFAULT_TARBALL_LIMITS.maxPathLength
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, message: '路径为空' }
  if (Buffer.byteLength(raw, 'utf8') > maxPathLength) {
    return { ok: false, message: `路径超过 ${maxPathLength} 字节限制` }
  }
  if (raw.includes('\0')) return { ok: false, message: '路径包含 NUL 字符' }
  if (raw.includes('\\')) return { ok: false, message: '路径包含反斜杠' }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return { ok: false, message: '不允许绝对路径或盘符路径' }
  const trimmed = raw.replace(/\/+$/, '')
  if (trimmed === '') return { ok: false, message: '路径为空' }
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return { ok: false, message: `路径包含非法片段 "${segment}"` }
    }
    if (WINDOWS_INVALID_CHARS_RE.test(segment)) {
      return { ok: false, message: `路径片段 "${segment}" 包含跨平台不安全字符` }
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return { ok: false, message: `路径片段 "${segment}" 以点或空格结尾` }
    }
    if (WINDOWS_RESERVED_RE.test(segment)) {
      return { ok: false, message: `路径片段 "${segment}" 是 Windows 保留设备名` }
    }
  }
  if (segments[0] !== 'package') {
    return { ok: false, message: '路径必须位于 package/ 目录下' }
  }
  if (raw.endsWith('/') && trimmed === 'package' && segments.length === 1) {
    return { ok: true, path: 'package', relativePath: '' }
  }
  return { ok: true, path: trimmed, relativePath: segments.slice(1).join('/') }
}

export interface TarballEntryInfo {
  path: string
  type: 'file' | 'directory'
  size: number
  mode: number
}

export interface TarballAnalysis {
  ok: boolean
  issues: ValidationIssue[]
  sha256: string
  entries: TarballEntryInfo[]
  /** Package-relative file paths (without the `package/` prefix). */
  files: string[]
  totalBytes: number
  packageJson: Record<string, unknown> | null
  manifest: ValidatedPluginManifest | null
}

export interface TarballCheckOptions extends ManifestValidationOptions {
  limits?: Partial<TarballLimits>
  expectedSha256?: string
}

function resolveLimits(limits?: Partial<TarballLimits>): TarballLimits {
  return { ...DEFAULT_TARBALL_LIMITS, ...limits }
}

/** Inspect and validate a gzipped plugin tarball without extracting it. */
export function analyzeTarball(data: Uint8Array, options: TarballCheckOptions = {}): TarballAnalysis {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const limits = resolveLimits(options.limits)
  const digest = sha256Hex(buffer)
  const issues: ValidationIssue[] = []
  if (options.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== digest) {
    issues.push(
      issue(
        'error',
        'digest-mismatch',
        `tarball SHA-256 不匹配：期望 ${options.expectedSha256.toLowerCase()}，实际 ${digest}`,
      ),
    )
  }
  const empty: TarballAnalysis = {
    ok: false,
    issues,
    sha256: digest,
    entries: [],
    files: [],
    totalBytes: 0,
    packageJson: null,
    manifest: null,
  }

  let tar: Buffer
  try {
    tar = gunzipSync(buffer)
  } catch (error) {
    issues.push(issue('error', 'invalid-tarball', `无法解压 gzip 数据: ${(error as Error).message}`))
    empty.issues = issues
    return empty
  }

  let parsed: TarEntry[]
  try {
    parsed = parseTar(tar)
  } catch (error) {
    issues.push(issue('error', 'invalid-tarball', `无法解析 tar 数据: ${(error as Error).message}`))
    empty.issues = issues
    return empty
  }

  if (parsed.length > limits.maxEntries) {
    issues.push(issue('error', 'tarball-too-many-entries', `tarball 条目数 ${parsed.length} 超过上限 ${limits.maxEntries}`))
  }

  const entries: TarballEntryInfo[] = []
  const files: string[] = []
  const fileSet = new Set<string>()
  const dirSet = new Set<string>()
  const payloads = new Map<string, Buffer>()
  let totalBytes = 0
  let packageJson: Record<string, unknown> | null = null

  for (const entry of parsed) {
    if (entry.type === 'symlink' || entry.type === 'hardlink') {
      issues.push(issue('error', 'tarball-link', `不允许链接条目（${entry.type}）: ${entry.path}`, entry.path))
      continue
    }
    if (entry.type !== 'file' && entry.type !== 'directory') {
      issues.push(
        issue('error', 'tarball-unsupported-entry', `不允许的 tar 条目类型 ${entry.type}: ${entry.path}`, entry.path),
      )
      continue
    }
    const check = checkTarballPath(entry.path, { maxPathLength: limits.maxPathLength })
    if (!check.ok) {
      issues.push(issue('error', 'tarball-unsafe-path', `${check.message}: ${JSON.stringify(entry.path)}`, entry.path))
      continue
    }
    const normalized = check.path
    if (fileSet.has(normalized) || dirSet.has(normalized)) {
      issues.push(issue('error', 'tarball-duplicate-path', `tarball 中路径重复: ${normalized}`, entry.path))
      continue
    }
    if (entry.type === 'directory') {
      if (fileSet.has(normalized)) {
        issues.push(issue('error', 'tarball-path-conflict', `路径既是文件又是目录: ${normalized}`, entry.path))
        continue
      }
      dirSet.add(normalized)
      entries.push({ path: normalized, type: 'directory', size: 0, mode: entry.mode })
      continue
    }
    if (normalized === 'package') {
      issues.push(issue('error', 'tarball-unsafe-path', 'package 根必须是目录，不能是文件', entry.path))
      continue
    }
    if (entry.size > limits.maxFileBytes) {
      issues.push(
        issue('error', 'tarball-file-too-large', `文件 ${normalized} 大小 ${entry.size} 超过单文件上限 ${limits.maxFileBytes}`, entry.path),
      )
      continue
    }
    totalBytes += entry.size
    if (totalBytes > limits.maxTotalBytes) {
      issues.push(
        issue('error', 'tarball-too-large', `tarball 解压后总大小超过上限 ${limits.maxTotalBytes} 字节`, entry.path),
      )
      break
    }
    let conflict = false
    if (dirSet.has(normalized)) conflict = true
    const segments = normalized.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      if (fileSet.has(segments.slice(0, index).join('/'))) conflict = true
    }
    if (conflict) {
      issues.push(issue('error', 'tarball-path-conflict', `路径与已有文件/目录冲突: ${normalized}`, entry.path))
      continue
    }
    fileSet.add(normalized)
    const relativePath = check.relativePath
    files.push(relativePath)
    entries.push({ path: normalized, type: 'file', size: entry.size, mode: entry.mode })
    payloads.set(normalized, entry.data)
  }

  // A directory entry declared after its files must not turn a file path into a directory.
  for (const dir of dirSet) {
    if (fileSet.has(dir)) {
      issues.push(issue('error', 'tarball-path-conflict', `路径既是文件又是目录: ${dir}`, dir))
    }
  }

  const packageJsonBuffer = payloads.get('package/package.json')
  for (const [normalizedPath, payload] of payloads) {
    if (!/\.(?:m?js|cjs)$/.test(normalizedPath)) continue
    for (const reference of scanForbiddenRuntimeImports(payload.toString('utf8'), normalizedPath)) {
      issues.push(
        issue(
          'error',
          'forbidden-runtime-import',
          `${normalizedPath} 运行期引用了宿主内部模块（${reference.kind}: ${reference.specifier}）；只允许 type-only import @epscheduler/sdk，运行时依赖必须自带且不得 bundle cordis`,
          normalizedPath,
        ),
      )
    }
  }
  if (!packageJsonBuffer) {
    issues.push(issue('error', 'missing-package-json', 'tarball 缺少 package/package.json'))
  } else {
    try {
      const parsedJson: unknown = JSON.parse(packageJsonBuffer.toString('utf8'))
      if (!isPlainObject(parsedJson)) {
        issues.push(issue('error', 'invalid-package-json', 'package/package.json 必须是 JSON 对象'))
      } else {
        packageJson = parsedJson
      }
    } catch (error) {
      issues.push(issue('error', 'invalid-package-json', `package/package.json 不是合法 JSON: ${(error as Error).message}`))
    }
  }

  let manifest: ValidatedPluginManifest | null = null
  if (packageJson) {
    const manifestIssues = validateManifest(packageJson, options)
    issues.push(...manifestIssues)
    if (!hasErrors(manifestIssues)) manifest = packageJson as unknown as ValidatedPluginManifest
  }

  files.sort()
  const ok = !hasErrors(issues)
  return {
    ok,
    issues,
    sha256: digest,
    entries,
    files,
    totalBytes,
    packageJson,
    manifest,
  }
}

/** Like analyzeTarball but throws PluginKitError when any error-level issue exists. */
export function inspectTarball(data: Uint8Array, options: TarballCheckOptions = {}): TarballAnalysis {
  const analysis = analyzeTarball(data, options)
  assertOk(analysis.issues, '插件 tarball 校验失败')
  return analysis
}

export interface ExtractTarballOptions {
  limits?: Partial<TarballLimits>
  engineVersion?: string
  /** Allow extracting into a non-empty directory (default false: require a fresh/empty destination). */
  allowNonEmptyDestination?: boolean
}

export interface ExtractTarballResult {
  destDir: string
  packageDir: string
  /** Extracted file paths relative to the package root. */
  files: string[]
}

function mkdirSafe(root: string, relativeDir: string): void {
  if (relativeDir === '') return
  let current = root
  for (const segment of relativeDir.split('/')) {
    current = join(current, segment)
    let stats
    try {
      stats = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        mkdirSync(current)
        continue
      }
      throw error
    }
    if (stats.isSymbolicLink()) {
      throw new PluginKitError('解包失败：目标目录中存在符号链接', [
        issue('error', 'extract-symlink-escape', `拒绝穿越符号链接: ${current}`),
      ])
    }
    if (!stats.isDirectory()) {
      throw new PluginKitError('解包失败：目标路径不是目录', [
        issue('error', 'extract-path-conflict', `目标路径已存在且不是目录: ${current}`),
      ])
    }
  }
}

/**
 * Validate and safely extract a plugin tarball under `<destDir>/package`.
 * Symlinks / hardlinks / absolute paths / `..` are refused before any write;
 * files are opened with `wx` so existing files and symlinks are never followed.
 */
export function extractTarballSync(data: Uint8Array, destDir: string, options: ExtractTarballOptions = {}): ExtractTarballResult {
  const analysis = analyzeTarball(data, { limits: options.limits, engineVersion: options.engineVersion })
  if (!analysis.ok) {
    throw new PluginKitError('插件 tarball 校验失败，拒绝解包', analysis.issues.filter((item) => item.level === 'error'))
  }
  const tar = gunzipSync(Buffer.isBuffer(data) ? data : Buffer.from(data))
  const parsed = parseTar(tar)

  const createdDest = !existsSync(destDir)
  if (!createdDest) {
    const existing = lstatSync(destDir)
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new PluginKitError('解包目标必须是真实目录（不能是符号链接）', [
        issue('error', 'extract-unsafe-destination', `解包目标不是普通目录: ${destDir}`),
      ])
    }
    if (!options.allowNonEmptyDestination && readdirSync(destDir).length > 0) {
      throw new PluginKitError('解包目标必须为空目录（请先解到全新的临时目录）', [
        issue('error', 'extract-destination-not-empty', `解包目标目录非空: ${destDir}`),
      ])
    }
  }
  mkdirSync(destDir, { recursive: true })
  const root = realpathSync(destDir)
  const packageDir = join(root, 'package')
  const extractedFiles: string[] = []

  try {
    for (const entry of parsed) {
      const check = checkTarballPath(entry.path, { maxPathLength: (options.limits?.maxPathLength ?? DEFAULT_TARBALL_LIMITS.maxPathLength) })
      if (!check.ok) throw new PluginKitError('插件 tarball 校验失败，拒绝解包', [issue('error', 'tarball-unsafe-path', check.message, entry.path)])
      if (entry.type === 'directory') {
        mkdirSafe(root, check.path)
        continue
      }
      const relativePath = check.relativePath
      const slash = check.path.lastIndexOf('/')
      mkdirSafe(root, slash === -1 ? '' : check.path.slice(0, slash))
      const target = resolve(root, check.path)
      const withinPackage = relative(packageDir, target)
      if (withinPackage === '' || withinPackage.startsWith('..') || isAbsolute(withinPackage)) {
        throw new PluginKitError('插件 tarball 校验失败，拒绝解包', [
          issue('error', 'extract-path-escape', `解包路径越出 package 目录: ${entry.path}`),
        ])
      }
      let fd: number
      try {
        fd = openSync(target, 'wx', 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'EISDIR') {
          throw new PluginKitError('解包冲突：目标文件已存在', [
            issue('error', 'extract-path-conflict', `目标文件已存在或与目录冲突: ${check.path}`),
          ])
        }
        throw error
      }
      try {
        writeSync(fd, entry.data)
      } finally {
        closeSync(fd)
      }
      // Never carry setuid/setgid/sticky bits from the archive.
      chmodSync(target, entry.mode & 0o777)
      extractedFiles.push(relativePath)
    }
  } catch (error) {
    if (createdDest) rmSync(destDir, { recursive: true, force: true })
    throw error
  }
  extractedFiles.sort()
  return { destDir: root, packageDir, files: extractedFiles }
}

/** Async convenience wrapper around the synchronous safe extractor. */
export async function extractTarball(
  data: Uint8Array,
  destDir: string,
  options: ExtractTarballOptions = {},
): Promise<ExtractTarballResult> {
  return await Promise.resolve().then(() => extractTarballSync(data, destDir, options))
}

export interface PackOptions extends ManifestValidationOptions {
  /** Override the package.json `files` allowlist. */
  files?: string[]
  compressLevel?: number
  mtime?: number
  /** Absolute directory to exclude (used when the output dir sits inside the package). */
  excludeDir?: string
}

export interface PackedTarball {
  data: Buffer
  sha256: string
  fileName: string
  manifest: ValidatedPluginManifest
  files: string[]
}

const GLOB_SPECIAL_RE = /[.+^${}()|[\]\\]/g

function globToRegExp(pattern: string): RegExp {
  const segments = pattern.split('/')
  const body = segments
    .map((segment) => {
      if (segment === '**') return '(?:.*)'
      return segment
        .replace(GLOB_SPECIAL_RE, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
    })
    .join('/')
  return new RegExp(`^${body}$`)
}

function makeFileMatcher(patterns: string[], explicitAllowlist: boolean): (relativePath: string) => boolean {
  if (patterns.length === 0) return explicitAllowlist ? () => false : () => true
  const matchers: Array<{ literalPrefix?: string; regex?: RegExp }> = []
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue
    if (rawPattern.includes('\\') || rawPattern.startsWith('/') || /^[A-Za-z]:/.test(rawPattern)) {
      throw new PluginKitError('package.json files 含非法路径', [
        issue('error', 'invalid-files-field', `files 条目必须是不越出包目录的相对路径: ${rawPattern}`, 'files'),
      ])
    }
    let pattern = rawPattern.replace(/^\.\//, '').replace(/\/+$/, '')
    if (pattern === '' || pattern === '.') continue
    if (pattern.split('/').includes('..')) {
      throw new PluginKitError('package.json files 含非法路径', [
        issue('error', 'invalid-files-field', `files 条目不能包含 "..": ${rawPattern}`, 'files'),
      ])
    }
    if (!/[*?]/.test(pattern)) matchers.push({ literalPrefix: pattern })
    else matchers.push({ regex: globToRegExp(pattern) })
  }
  return (relativePath: string) => {
    const segments = relativePath.split('/')
    const candidates = segments.map((_, index) => segments.slice(0, index + 1).join('/'))
    for (const matcher of matchers) {
      if (matcher.literalPrefix !== undefined) {
        const prefix = matcher.literalPrefix
        if (relativePath === prefix || relativePath.startsWith(`${prefix}/`)) return true
      } else if (matcher.regex) {
        if (candidates.some((candidate) => matcher.regex!.test(candidate))) return true
      }
    }
    return false
  }
}

interface ScannedFile {
  relativePath: string
  kind: 'file' | 'directory' | 'symlink'
  mode: number
}

const PACK_SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn'])
const ALWAYS_INCLUDED_ROOT_FILES = /^(?:readme|license|licence|changelog)(?:\..*)?$/i

function scanPackageDir(root: string): ScannedFile[] {
  const found: ScannedFile[] = []
  const walk = (relativeDir: string): void => {
    const absoluteDir = relativeDir === '' ? root : join(root, relativeDir)
    const names = readdirSorted(absoluteDir)
    for (const name of names) {
      const relativePath = relativeDir === '' ? name : `${relativeDir}/${name}`
      const absolutePath = join(root, relativePath)
      const stats = lstatSync(absolutePath)
      if (stats.isSymbolicLink()) {
        found.push({ relativePath, kind: 'symlink', mode: 0o644 })
      } else if (stats.isDirectory()) {
        found.push({ relativePath, kind: 'directory', mode: stats.mode & 0o777 })
        if (!PACK_SKIP_DIRS.has(name)) walk(relativePath)
      } else if (stats.isFile()) {
        found.push({ relativePath, kind: 'file', mode: (stats.mode & 0o111) !== 0 ? 0o755 : 0o644 })
      }
    }
  }
  walk('')
  return found
}

function readdirSorted(dir: string): string[] {
  return readdirSync(dir).sort()
}

interface CollectedFile {
  relativePath: string
  data: Buffer
  mode: number
}

function collectPackageFiles(packageDir: string, filesField: string[] | undefined, excludeDir: string | undefined): CollectedFile[] {
  const root = resolve(packageDir)
  const scanned = scanPackageDir(root)
  const explicitAllowlist = filesField !== undefined
  const match = makeFileMatcher(filesField ?? [], explicitAllowlist)
  const excludedRoot = excludeDir ? resolve(excludeDir) : null
  const collected: CollectedFile[] = []
  const issues: ValidationIssue[] = []

  for (const item of scanned) {
    const topLevel = item.relativePath.split('/')[0]
    if (item.kind === 'directory') continue
    if (PACK_SKIP_DIRS.has(topLevel)) continue
    const absolutePath = join(root, item.relativePath)
    if (excludedRoot && (absolutePath === excludedRoot || absolutePath.startsWith(`${excludedRoot}/`))) continue
    const isRootMetadata = !item.relativePath.includes('/') && (item.relativePath === 'package.json' || ALWAYS_INCLUDED_ROOT_FILES.test(item.relativePath))
    const included = item.relativePath === 'package.json' || isRootMetadata || match(item.relativePath)
    if (!included) continue
    if (item.kind === 'symlink') {
      issues.push(issue('error', 'symlink-in-package', `不允许打包符号链接: ${item.relativePath}`, item.relativePath))
      continue
    }
    const pathCheck = checkTarballPath(`package/${item.relativePath}`)
    if (!pathCheck.ok) {
      issues.push(issue('error', 'invalid-file-name', `${pathCheck.message}: ${item.relativePath}`, item.relativePath))
      continue
    }
    if (!explicitAllowlist && item.relativePath.endsWith('.tgz')) continue
    collected.push({ relativePath: item.relativePath, data: readFileSync(absolutePath), mode: item.mode })
  }
  assertOk(issues, '插件包包含无法安全打包的文件')
  collected.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
  return collected
}

/**
 * Pack a plugin package directory into a deterministic, self-contained
 * `.tgz` buffer. Validates the manifest first; refuses symlinks, unsafe file
 * names, install-time scripts and unbundled runtime dependencies.
 */
export function packTarball(packageDir: string, options: PackOptions = {}): PackedTarball {
  const root = resolve(packageDir)
  const manifestPath = join(root, 'package.json')
  const manifestStats = lstatSync(manifestPath)
  if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
    throw new PluginKitError('package.json 必须是普通文件', [
      issue('error', 'invalid-manifest', 'package.json 必须是普通文件（不能是符号链接）', 'package.json'),
    ])
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new PluginKitError('package.json 不是合法 JSON', [
      issue('error', 'invalid-manifest', (error as Error).message, 'package.json'),
    ])
  }
  if (!isPlainObject(parsed)) {
    throw new PluginKitError('package.json 必须是 JSON 对象', [
      issue('error', 'invalid-manifest', 'package.json 必须是 JSON 对象', 'package.json'),
    ])
  }
  const manifest = assertValidManifest(parsed, {
    engineVersion: options.engineVersion,
    checkLifecycleScripts: options.checkLifecycleScripts,
    checkRuntimeDependencies: options.checkRuntimeDependencies,
  })
  let filesField: string[] | undefined
  if (options.files !== undefined) {
    filesField = options.files
  } else if (Array.isArray(parsed.files)) {
    filesField = parsed.files.filter((item): item is string => typeof item === 'string')
  } else if (parsed.files !== undefined) {
    throw new PluginKitError('package.json files 必须是数组', [
      issue('error', 'invalid-files-field', 'files 必须是字符串数组', 'files'),
    ])
  }
  const collected = collectPackageFiles(root, filesField, options.excludeDir)
  if (!collected.some((file) => file.relativePath === 'package.json')) {
    throw new PluginKitError('插件包缺少 package.json', [issue('error', 'invalid-manifest', '未收集到 package.json')])
  }
  const mtime = options.mtime ?? DEFAULT_TAR_MTIME
  const tar = createTar(
    collected.map((file) => ({
      path: `package/${file.relativePath}`,
      type: 'file' as const,
      data: file.data,
      mode: file.mode,
      mtime,
    })),
    { mtime },
  )
  const data = gzipSync(tar, { level: options.compressLevel ?? 9 })
  return {
    data,
    sha256: sha256Hex(data),
    fileName: tarballFileName(manifest.name, manifest.version),
    manifest,
    files: collected.map((file) => file.relativePath),
  }
}

export interface WrittenTarball extends Omit<PackedTarball, 'data'> {
  filePath: string
  bytes: number
}

/** Pack a package directory and write `<outDir>/<name>-<version>.tgz`. */
export function writeTarball(packageDir: string, outDir: string, options: PackOptions = {}): WrittenTarball {
  const absoluteOutDir = resolve(outDir)
  const packed = packTarball(packageDir, { ...options, excludeDir: absoluteOutDir })
  mkdirSync(absoluteOutDir, { recursive: true })
  const filePath = join(absoluteOutDir, packed.fileName)
  writeFileSync(filePath, packed.data)
  return {
    filePath,
    fileName: packed.fileName,
    sha256: packed.sha256,
    manifest: packed.manifest,
    files: packed.files,
    bytes: packed.data.length,
  }
}
