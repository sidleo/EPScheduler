import { createHash, randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute as isAbsolutePath, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as tar from 'tar'
import type { Component, Context, Fiber } from 'cordis'
import type {
  AuditService,
  BuiltinPluginInput,
  DbService,
  EpsPluginManifest,
  EventsService,
  PluginCandidate,
  PluginComponentDeclaration,
  PluginComponentInfo,
  PluginInfo,
  PluginInstallBundleInput,
  PluginInstallInput,
  PluginInstallUploadInput,
  PluginUploadResolveResult,
  PluginReleaseInfo,
  PluginResolveResult,
  PluginRuntimeInfo,
  PluginSource,
  PluginsService,
  ReleaseIndex,
  ReleaseIndexEntry,
} from '@epscheduler/sdk'
import { derivePluginId } from '@epscheduler/sdk'
import { AppError, errorMessage, isAppError } from './errors.js'
import { safeExtractZip } from './zip.js'
import type { NodeRegistry } from './nodes.js'
import type { Extensions } from './extensions.js'
import type { Runner } from './runner.js'
import {
  compareVersionStrings,
  delay,
  isPlainObject,
  nowIso,
  parseSemver,
  safeJsonParse,
  semverSatisfies,
  sha256Hex,
  stableStringify,
} from './util.js'

export interface HttpResponseLike {
  status: number
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}

export type Fetcher = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; redirect?: 'follow' | 'manual' },
) => Promise<HttpResponseLike>

export interface PluginsPluginConfig {
  dataDir: string
  hostVersion: string
  githubToken?: string
  /** Override for the GitHub REST API base (default https://api.github.com); used by tests with a fake server. */
  githubApiBase?: string
  fetcher?: Fetcher
  activationTimeoutMs?: number
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface PluginsDeps {
  db: DbService
  /** Optional eagerly-supplied node registry; otherwise resolved lazily from rootCtx after workspace loads. */
  nodes?: NodeRegistry
  audit: AuditService
  events: EventsService
  rootCtx: Context
  extensions: Extensions
  dataDir: string
  hostVersion: string
  githubToken?: string
  githubApiBase?: string
  fetcher?: Fetcher
  activationTimeoutMs?: number
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const API_VERSION = 1
const INDEX_FILE = 'eps-plugins.json'
const FORBIDDEN_SCRIPTS = new Set([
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
])
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX40_RE = /^[0-9a-f]{40}$/
const RESERVED_WINDOWS_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const CORDIS_IMPORT_PATTERNS: RegExp[] = [
  /\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](?:cordis|@deepseek-ai\/cordis)(?:\/[^'"]*)?['"]/,
  /\bimport\s*\(\s*['"](?:cordis|@deepseek-ai\/cordis)(?:\/[^'"]*)?['"]\s*\)/,
  /\brequire\s*\(\s*['"](?:cordis|@deepseek-ai\/cordis)(?:\/[^'"]*)?['"]\s*\)/,
]

interface ExtractLimits {
  maxFiles: number
  maxPathBytes: number
  maxFileBytes: number
  maxTotalBytes: number
}

/** Upper bound for a downloaded plugin tarball (compressed); extraction limits apply after download. */
const MAX_PLUGIN_TARBALL_BYTES = 64 * 1024 * 1024
/** Upper bound for a raw uploaded offline bundle archive. */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024
/** Staged uploads are valid for one hour. */
const UPLOAD_TTL_MS = 60 * 60 * 1000
const UPLOAD_ID_RE = /^[0-9a-f]{32}$/
const UPLOAD_META_FILE = 'meta.json'
const SAFE_BUNDLE_TARBALL_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.(?:tgz|tar\.gz)$/

function assertSafeBundleTarballName(name: unknown): string {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 200 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.includes('..') ||
    !SAFE_BUNDLE_TARBALL_RE.test(name)
  ) {
    throw new AppError(422, 'plugin.invalid_index', `Refusing unsafe tarball file name in release index: ${JSON.stringify(name)}`)
  }
  return name
}

/** Locate the bundle root inside an extracted archive: the root itself or its single top-level directory. */
function locateBundleRoot(dir: string): string {
  if (existsSync(join(dir, INDEX_FILE))) return dir
  const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') && e.name !== '__MACOSX')
  const dirs = entries.filter((e) => e.isDirectory())
  if (dirs.length === 1) {
    const candidate = join(dir, dirs[0]!.name)
    if (existsSync(join(candidate, INDEX_FILE))) return candidate
  }
  throw new AppError(422, 'plugin.invalid_index', `Archive must contain ${INDEX_FILE} at its root or inside a single top-level directory`)
}

interface UploadMeta {
  format: 1
  uploadId: string
  filename: string
  createdAt: string
  expiresAt: string
  release: PluginReleaseInfo
}

const PLUGIN_TARBALL_LIMITS: ExtractLimits = {
  maxFiles: 512,
  maxPathBytes: 240,
  maxFileBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
}

// Offline bundle .tgz archives are subject to the same extraction limits as plugin tarballs.
const BUNDLE_LIMITS: ExtractLimits = PLUGIN_TARBALL_LIMITS

/**
 * Safely extract a tar(.gz) archive: reject absolute paths, `..`, backslashes, links/devices,
 * duplicate paths, bombs and oversized entries. Validation errors are recorded inside the
 * `filter` callback (which must never throw: node-tar invokes it outside the promise chain,
 * so a throw would escape as an uncaughtException) and surfaced after extraction.
 */
export async function safeExtractTarball(file: string, dest: string, limits: ExtractLimits, label = 'archive'): Promise<string[]> {
  mkdirSync(dest, { recursive: true })
  const destAbs = resolve(dest)
  let fileCount = 0
  let totalBytes = 0
  const files: string[] = []
  const seenPaths = new Set<string>()
  let validationError: string | null = null
  const fail = (message: string): false => {
    if (validationError === null) validationError = message
    return false
  }
  try {
    await tar.x({
      file,
      cwd: destAbs,
      strict: true,
      preservePaths: false,
      noChmod: true,
      maxReadSize: 16 * 1024 * 1024,
      filter: (entryPath, entry) => {
        if (validationError !== null) return false
        try {
          const raw = String(entryPath)
          if (!raw || raw.includes('\0')) return fail(`${label}: invalid entry path`)
          if (raw.includes('\\')) return fail(`${label}: backslashes are not allowed in entry paths`)
          if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return fail(`${label}: absolute entry paths are not allowed`)
          const normalized = raw.replace(/^\.\//, '')
          const segments = normalized.split('/').filter((s) => s !== '')
          if (segments.length === 0) return fail(`${label}: empty entry path`)
          if (segments.some((s) => s === '..' || s === '.')) return fail(`${label}: "${raw}" contains traversal segments`)
          if (Buffer.byteLength(normalized, 'utf8') > limits.maxPathBytes) {
            return fail(`${label}: entry path "${normalized}" exceeds ${limits.maxPathBytes} bytes`)
          }
          for (const seg of segments) {
            if (RESERVED_WINDOWS_NAMES.test(seg)) return fail(`${label}: entry "${normalized}" uses a reserved Windows name`)
          }
          const target = resolve(destAbs, normalized)
          if (target !== destAbs && !target.startsWith(destAbs + sep)) return fail(`${label}: entry "${normalized}" escapes the extraction directory`)
          const entryInfo = entry as unknown as { type?: string; size?: number }
          const type = String(entryInfo.type)
          if (type !== 'File' && type !== 'Directory') {
            return fail(`${label}: entry "${normalized}" has unsupported type "${type}" (links and devices are not allowed)`)
          }
          if (seenPaths.has(target)) return fail(`${label}: duplicate entry "${normalized}"`)
          seenPaths.add(target)
          if (type === 'File') {
            fileCount++
            if (fileCount > limits.maxFiles) return fail(`${label}: archive contains more than ${limits.maxFiles} files`)
            const size = Number(entryInfo.size ?? 0)
            if (size > limits.maxFileBytes) return fail(`${label}: file "${normalized}" exceeds ${limits.maxFileBytes} bytes`)
            totalBytes += size
            if (totalBytes > limits.maxTotalBytes) return fail(`${label}: total uncompressed size exceeds ${limits.maxTotalBytes} bytes`)
            files.push(normalized)
          }
          return true
        } catch (err) {
          return fail(`${label}: ${errorMessage(err)}`)
        }
      },
    })
  } catch (err) {
    if (isAppError(err)) throw err
    if (validationError !== null) {
      throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: ${validationError}`)
    }
    throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: ${errorMessage(err)}`)
  }
  if (validationError !== null) {
    throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: ${validationError}`)
  }
  return files
}

function readJsonFile(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new AppError(422, 'plugin.invalid_index', 'Release index could not be read')
  }
  if (text.length > 4 * 1024 * 1024) throw new AppError(422, 'plugin.invalid_index', 'Release index is too large')
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new AppError(422, 'plugin.invalid_index', `Release index is not valid JSON: ${errorMessage(err)}`)
  }
}

export interface IndexValidation {
  index: ReleaseIndex | null
  issues: string[]
}

export function validateReleaseIndex(raw: unknown): IndexValidation {
  const issues: string[] = []
  if (!isPlainObject(raw)) return { index: null, issues: ['index must be a JSON object'] }
  if (raw.format !== 1) issues.push(`format must be 1 (got ${JSON.stringify(raw.format)})`)
  if (typeof raw.release !== 'string' || raw.release.trim() === '') issues.push('release must be a non-empty string')
  if (typeof raw.commit !== 'string' || !HEX40_RE.test(raw.commit.toLowerCase())) issues.push('commit must be a 40-character hex SHA')
  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) {
    issues.push('plugins must be a non-empty array')
    return { index: null, issues }
  }
  const names = new Set<string>()
  raw.plugins.forEach((p: unknown, i: number) => {
    const label = `plugins[${i}]`
    if (!isPlainObject(p)) {
      issues.push(`${label} must be an object`)
      return
    }
    if (typeof p.name !== 'string' || !PACKAGE_NAME_RE.test(p.name) || p.name.length > 214) {
      issues.push(`${label}.name must be a valid npm package name`)
    } else if (names.has(p.name)) {
      issues.push(`${label}.name duplicates package "${p.name}"`)
    } else {
      names.add(p.name)
    }
    if (typeof p.version !== 'string' || !parseSemver(p.version)) issues.push(`${label}.version must be a semver version`)
    if (typeof p.tarball !== 'string' || p.tarball === '' || p.tarball.includes('/') || p.tarball.includes('\\') || p.tarball.includes('..')) {
      issues.push(`${label}.tarball must be a bare file name`)
    }
    if (typeof p.sha256 !== 'string' || !HEX64_RE.test(p.sha256.toLowerCase())) issues.push(`${label}.sha256 must be 64 hex characters`)
    const engines = p.engines
    if (!isPlainObject(engines) || typeof engines.epscheduler !== 'string' || engines.epscheduler.trim() === '') {
      issues.push(`${label}.engines.epscheduler must be a non-empty semver range`)
    }
    if (typeof p.apiVersion !== 'number' || !Number.isInteger(p.apiVersion)) issues.push(`${label}.apiVersion must be an integer`)
    if (p.permissions !== undefined) {
      if (!Array.isArray(p.permissions) || p.permissions.some((x: unknown) => typeof x !== 'string')) {
        issues.push(`${label}.permissions must be an array of strings`)
      }
    }
    if (p.displayName !== undefined && typeof p.displayName !== 'string') issues.push(`${label}.displayName must be a string`)
    if (p.description !== undefined && typeof p.description !== 'string') issues.push(`${label}.description must be a string`)
    if (p.nodes !== undefined) {
      if (!Array.isArray(p.nodes)) {
        issues.push(`${label}.nodes must be an array`)
      } else {
        const codes = new Set<string>()
        p.nodes.forEach((n: unknown, j: number) => {
          if (!isPlainObject(n) || typeof n.code !== 'string' || n.code.trim() === '' || typeof n.displayName !== 'string') {
            issues.push(`${label}.nodes[${j}] must be {code, displayName}`)
          } else if (codes.has(n.code)) {
            issues.push(`${label}.nodes[${j}].code duplicates "${n.code}"`)
          } else {
            codes.add(n.code)
          }
        })
      }
    }
  })
  if (issues.length > 0) return { index: null, issues }
  const index: ReleaseIndex = {
    format: 1,
    release: String(raw.release),
    commit: String(raw.commit).toLowerCase(),
    plugins: (raw.plugins as Record<string, unknown>[]).map((p) => ({
      name: String(p.name),
      version: String(p.version),
      displayName: typeof p.displayName === 'string' ? p.displayName : String(p.name),
      description: typeof p.description === 'string' ? p.description : '',
      tarball: String(p.tarball),
      sha256: String(p.sha256).toLowerCase(),
      engines: { epscheduler: String((p.engines as Record<string, unknown>).epscheduler) },
      apiVersion: Number(p.apiVersion),
      permissions: Array.isArray(p.permissions) ? (p.permissions as string[]) : [],
      nodes: Array.isArray(p.nodes) ? (p.nodes as { code: string; displayName: string }[]).map((n) => ({ code: n.code, displayName: n.displayName })) : [],
    })),
  }
  return { index, issues: [] }
}

function entryToCandidate(entry: ReleaseIndexEntry): PluginCandidate {
  return {
    name: entry.name,
    version: entry.version,
    displayName: entry.displayName || entry.name,
    description: entry.description || '',
    engines: { epscheduler: entry.engines.epscheduler },
    apiVersion: entry.apiVersion,
    permissions: [...entry.permissions ?? []],
    nodes: (entry.nodes ?? []).map((n) => ({ code: n.code, displayName: n.displayName })),
    tarball: entry.tarball,
    sha256: entry.sha256,
  }
}

function packageDirName(name: string): string {
  // Include a hash of the exact package name so scoped names and plain names can never collide
  // (e.g. `@a/b` vs `a__b`).
  const base = name.replace(/^@/, '').replace(/\//g, '__').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100)
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 12)
  return `${base || 'plugin'}-${hash}`
}

function normalizeManifestNodes(nodes: unknown): Array<{ code: string; displayName: string }> | null {
  if (nodes === undefined) return []
  if (!Array.isArray(nodes)) return null
  const out: Array<{ code: string; displayName: string }> = []
  for (const n of nodes) {
    if (!isPlainObject(n) || typeof n.code !== 'string' || typeof n.displayName !== 'string') return null
    out.push({ code: n.code, displayName: n.displayName })
  }
  return out
}

function resolveEntryPoint(manifest: EpsPluginManifest): string | null {
  const pick = (v: unknown): string | null => {
    if (typeof v === 'string') return v
    if (isPlainObject(v)) {
      for (const key of ['import', 'node', 'default', 'module']) {
        const got = pick(v[key])
        if (got) return got
      }
    }
    return null
  }
  if (manifest.exports !== undefined) {
    if (typeof manifest.exports === 'string') return manifest.exports
    if (isPlainObject(manifest.exports)) {
      if ('.' in manifest.exports) return pick(manifest.exports['.'])
      return pick(manifest.exports)
    }
  }
  if (typeof manifest.main === 'string') return manifest.main
  return './index.js'
}

interface PackagedPlugin {
  manifest: EpsPluginManifest
  entryRel: string
}

function validatePackageManifest(manifest: unknown, entry: ReleaseIndexEntry, hostVersion: string, pkgDir: string): PackagedPlugin {
  if (!isPlainObject(manifest)) throw new AppError(422, 'plugin.invalid_package', 'package.json is not a JSON object')
  const m = manifest as EpsPluginManifest
  if (typeof m.name !== 'string' || m.name !== entry.name) {
    throw new AppError(422, 'plugin.invalid_package', 'package.json name does not match the release index', { field: 'name', expected: entry.name, actual: m.name ?? null })
  }
  if (typeof m.version !== 'string' || m.version !== entry.version) {
    throw new AppError(422, 'plugin.invalid_package', 'package.json version does not match the release index', { field: 'version', expected: entry.version, actual: m.version ?? null })
  }
  if (!isPlainObject(m.epscheduler)) throw new AppError(422, 'plugin.invalid_package', 'package.json is missing the "epscheduler" section')
  const eps = m.epscheduler
  const manifestNodes = normalizeManifestNodes(eps.nodes)
  if (manifestNodes === null) throw new AppError(422, 'plugin.invalid_package', 'epscheduler.nodes must be an array of {code, displayName}')
  const manifestPerms = eps.permissions ?? []
  if (!Array.isArray(manifestPerms) || manifestPerms.some((p) => typeof p !== 'string')) {
    throw new AppError(422, 'plugin.invalid_package', 'epscheduler.permissions must be an array of strings')
  }
  if (typeof eps.apiVersion !== 'number' || eps.apiVersion !== entry.apiVersion) {
    throw new AppError(422, 'plugin.invalid_package', 'epscheduler.apiVersion does not match the release index', { field: 'apiVersion', expected: entry.apiVersion, actual: eps.apiVersion ?? null })
  }
  if (typeof m.engines?.epscheduler !== 'string' || m.engines.epscheduler !== entry.engines.epscheduler) {
    throw new AppError(422, 'plugin.invalid_package', 'engines.epscheduler does not match the release index', {
      field: 'engines.epscheduler',
      expected: entry.engines.epscheduler,
      actual: m.engines?.epscheduler ?? null,
    })
  }
  const sameNodes =
    manifestNodes.length === (entry.nodes ?? []).length &&
    manifestNodes.every((n, i) => n.code === entry.nodes![i]!.code && n.displayName === entry.nodes![i]!.displayName)
  if (!sameNodes) {
    throw new AppError(422, 'plugin.invalid_package', 'epscheduler.nodes does not match the release index', { field: 'nodes' })
  }
  const samePerms = manifestPerms.length === (entry.permissions ?? []).length && manifestPerms.every((p, i) => p === entry.permissions![i])
  if (!samePerms) {
    throw new AppError(422, 'plugin.invalid_package', 'epscheduler.permissions does not match the release index', { field: 'permissions' })
  }
  // lifecycle scripts are forbidden
  if (m.scripts && typeof m.scripts === 'object') {
    const forbidden = Object.keys(m.scripts).filter((k) => FORBIDDEN_SCRIPTS.has(k))
    if (forbidden.length > 0) {
      throw new AppError(422, 'plugin.invalid_package', `Plugin package must not declare lifecycle scripts: ${forbidden.join(', ')}`, { scripts: forbidden })
    }
  }
  for (const depField of ['dependencies', 'optionalDependencies'] as const) {
    const deps = m[depField]
    if (isPlainObject(deps) && ('cordis' in deps || '@deepseek-ai/cordis' in deps)) {
      throw new AppError(422, 'plugin.invalid_package', 'Plugin package must not depend on cordis at runtime')
    }
  }
  // module format & entry point
  const entryRel = resolveEntryPoint(m)
  if (!entryRel || !entryRel.startsWith('./')) {
    throw new AppError(422, 'plugin.invalid_package', 'Plugin package must expose an ESM entry point via "exports" (relative path)')
  }
  const entryAbs = resolve(pkgDir, entryRel)
  if (!entryAbs.startsWith(pkgDir + sep)) throw new AppError(422, 'plugin.invalid_package', 'Plugin entry point escapes the package directory')
  if (!existsSync(entryAbs) || !statSync(entryAbs).isFile()) {
    throw new AppError(422, 'plugin.invalid_package', `Plugin entry point "${entryRel}" does not exist in the tarball`)
  }
  const isModule = m.type === 'module' || /\.mjs$/i.test(entryRel)
  if (!isModule) throw new AppError(422, 'plugin.invalid_package', 'Plugin packages must be ESM ("type": "module")')
  // scan JS files for runtime cordis imports / bundled host runtime
  scanForbiddenImports(pkgDir)
  return { manifest: m, entryRel }
}

function scanForbiddenImports(pkgDir: string): void {
  const stack = [pkgDir]
  let scanned = 0
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const st = statSync(abs)
      if (st.isDirectory()) {
        if (name === 'node_modules') continue
        stack.push(abs)
        continue
      }
      if (!/\.(?:m?js|cjs)$/i.test(name)) continue
      if (st.size > 16 * 1024 * 1024) {
        throw new AppError(422, 'plugin.invalid_package', `Plugin file "${relative(pkgDir, abs)}" is too large to verify`)
      }
      const text = readFileSync(abs, 'utf8')
      for (const pattern of CORDIS_IMPORT_PATTERNS) {
        if (pattern.test(text)) {
          throw new AppError(422, 'plugin.invalid_package', `Plugin file "${relative(pkgDir, abs)}" imports or bundles the host cordis runtime; plugins must use the host-provided context`, {
            file: relative(pkgDir, abs),
          })
        }
      }
      scanned++
    }
  }
  void scanned
}

interface PluginRow {
  name: string
  active_version: string | null
  enabled: number
  status: PluginInfo['status']
  error: string | null
  display_name: string
  description: string
  permissions_json: string
  nodes_json: string
  source_json: string | null
  installed_at: string
  updated_at: string
}

interface PluginVersionRow {
  name: string
  version: string
  dir: string
  sha256: string
  manifest_json: string
  index_entry_json: string
  source_json: string | null
  installed_at: string
}

interface ResolvedInternal {
  release: PluginReleaseInfo
  entries: ReleaseIndexEntry[]
  candidates: PluginCandidate[]
  /** Where tarball bytes come from for each candidate name. */
  tarballSource: (name: string) => { kind: 'url'; url: string; useAssetAccept: boolean } | { kind: 'file'; path: string }
  /** Optional cleanup for temp extraction directories. */
  cleanup: () => void
}

interface ActiveActivation {
  fiber: Fiber
  version: string
  codes: string[]
}

export class Plugins implements PluginsService {
  private readonly fibers = new Map<string, ActiveActivation>()
  /** Built-in plugins registered in memory for this process (never written to the plugin DB). */
  private readonly builtins = new Map<string, PluginInfo>()
  /** Optional Cordis components for built-ins managed (loaded/unloaded) by this plugin manager. */
  private readonly builtinComponents = new Map<string, unknown>()
  private readonly builtinConfigs = new Map<string, Record<string, unknown>>()
  private readonly builtinOrders = new Map<string, number>()
  private readonly builtinStaticComponents = new Map<string, PluginComponentDeclaration[]>()
  /** Inferred web/api/cli component metadata remembered after a plugin is deactivated (per process). */
  private readonly inferredComponentCache = new Map<string, PluginComponentDeclaration[]>()
  private readonly builtinFibers = new Map<string, Fiber>()
  private readonly dataDir: string
  private readonly pluginsDir: string
  private readonly uploadsDir: string
  private readonly hostVersion: string
  private readonly token: string | undefined
  private readonly apiBase: string
  private readonly fetcher: Fetcher
  private readonly activationTimeoutMs: number
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void
  private disposed = false
  /** Per-package-name install serialisation (prevents concurrent installs from racing the version store). */
  private readonly installLocks = new Map<string, Promise<void>>()
  /** Uploads with installs currently in flight (cleanup of a consumed stage is deferred until they settle). */
  private readonly uploadInFlight = new Map<string, number>()
  /** Staged uploads that were successfully consumed and are waiting for in-flight installs to drain. */
  private readonly uploadConsumed = new Set<string>()

  private async withPluginLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.installLocks.get(name) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate, () => gate)
    this.installLocks.set(name, tail)
    await prev.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.installLocks.get(name) === tail) this.installLocks.delete(name)
    }
  }

  constructor(private readonly deps: PluginsDeps) {
    this.dataDir = resolve(deps.dataDir)
    this.pluginsDir = join(this.dataDir, 'plugins')
    this.uploadsDir = join(this.dataDir, 'plugin-uploads')
    this.hostVersion = deps.hostVersion
    this.token = deps.githubToken && deps.githubToken !== '' ? deps.githubToken : undefined
    this.apiBase = (deps.githubApiBase ?? 'https://api.github.com').replace(/\/+$/, '')
    const f = deps.fetcher ?? (globalThis.fetch as unknown as Fetcher)
    this.fetcher = (url, init) => f(url, init)
    this.activationTimeoutMs = deps.activationTimeoutMs ?? 10_000
    this.log = deps.onLog ?? (() => undefined)
  }

  private get db(): DbService {
    return this.deps.db
  }

  /** Node registry is provided by the built-in workspace plugin; resolve it lazily to avoid a load cycle. */
  private get nodes(): NodeRegistry {
    let lazy: NodeRegistry | undefined
    try {
      const root = this.deps.rootCtx as unknown as { get?: (name: string) => unknown; nodes?: NodeRegistry }
      lazy = typeof root.get === 'function' ? (root.get('nodes') as NodeRegistry | undefined) : root.nodes
    } catch {
      lazy = undefined
    }
    const nodes = this.deps.nodes ?? lazy
    if (!nodes) {
      throw new AppError(409, 'plugin.activation_failed', 'Node registry service is not available yet (workspace plugin has not been loaded)', {})
    }
    return nodes
  }

  // --- DB helpers ---------------------------------------------------------

  private getPluginRow(name: string): PluginRow | undefined {
    return this.db.get<PluginRow>('SELECT * FROM plugins WHERE name = ?', [name])
  }

  private getVersionRows(name: string): PluginVersionRow[] {
    return this.db.all<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ?', [name]).sort((a, b) => compareVersionStrings(a.version, b.version))
  }

  private requirePluginRow(name: unknown): PluginRow {
    if (typeof name !== 'string' || name === '') throw new AppError(400, 'invalid_request', 'name is required')
    const row = this.getPluginRow(name)
    if (!row) throw new AppError(404, 'not_found', `Plugin "${name}" is not installed`, { reason: 'plugin_not_found', name })
    return row
  }

  toInfo(row: PluginRow): PluginInfo {
    const versions = this.getVersionRows(row.name)
    const installedVersions = versions.map((v) => v.version)
    const version = row.active_version ?? installedVersions[installedVersions.length - 1] ?? ''
    const activeRow = versions.find((v) => v.version === row.active_version) ?? versions[versions.length - 1]
    let source: PluginSource | null = null
    if (activeRow?.source_json) source = safeJsonParse<PluginSource | null>(activeRow.source_json, null)
    let requires: string[] = []
    if (activeRow?.manifest_json) {
      const manifest = safeJsonParse<EpsPluginManifest>(activeRow.manifest_json, {} as EpsPluginManifest)
      const rawRequires = manifest.epscheduler?.requires
      if (Array.isArray(rawRequires)) requires = rawRequires.filter((r): r is string => typeof r === 'string')
    }
    const info: PluginInfo = {
      name: row.name,
      version,
      activeVersion: row.active_version,
      installedVersions,
      enabled: Boolean(row.enabled),
      status: row.status,
      error: row.error,
      displayName: row.display_name,
      description: row.description,
      source,
      permissions: safeJsonParse<string[]>(row.permissions_json, []),
      nodes: safeJsonParse<{ code: string; displayName: string }[]>(row.nodes_json, []),
      installedAt: row.installed_at,
      builtin: false,
      canDisable: true,
      requires,
      components: [],
    }
    info.components = this.buildComponents(info.name, info)
    return info
  }

  private componentStateRow(pluginName: string, componentId: string): boolean | undefined {
    const row = this.db.get<{ enabled: number }>('SELECT enabled FROM plugin_component_state WHERE plugin_name = ? AND component_id = ?', [pluginName, componentId])
    return row ? Boolean(row.enabled) : undefined
  }

  /** Merge static declarations, inferred node/extension components, dependency rules and persisted enable state. */
  private buildComponents(name: string, info: PluginInfo): PluginComponentInfo[] {
    const defs = new Map<string, { id: string; type: 'node' | 'web' | 'api' | 'cli'; label: string; canDisable: boolean; requires: Set<string> }>()
    const add = (def: {
      id: string
      type: 'node' | 'web' | 'api' | 'cli'
      label: string
      canDisable?: boolean
      requires?: string[]
    }): void => {
      let cur = defs.get(def.id)
      if (!cur) {
        cur = { id: def.id, type: def.type, label: def.label, canDisable: def.canDisable !== false, requires: new Set<string>() }
        defs.set(def.id, cur)
      }
      for (const req of def.requires ?? []) if (typeof req === 'string' && req.trim() !== '') cur.requires.add(req.trim())
    }
    for (const declared of this.builtinStaticComponents.get(name) ?? []) add(declared)
    for (const node of info.nodes ?? []) {
      add({ id: `node:${node.code}`, type: 'node', label: node.displayName || node.code, canDisable: true })
    }
    const inferred = this.deps.extensions.inferComponents(name)
    const ownerActive = this.fibers.has(name) || this.builtinFibers.has(name)
    if (inferred.length > 0 || ownerActive) {
      // Fresh live registrations are authoritative while the plugin is active — including an
      // empty set (upgrade/rollback to a version with no web/api/cli contributions or runtime
      // unregister of the last one). Inactive owners keep the last observed metadata cache.
      this.inferredComponentCache.set(
        name,
        inferred.map((def) => ({
          id: def.id,
          type: def.type,
          label: def.label,
          canDisable: def.canDisable !== false,
          requires: [...(def.requires ?? [])].sort(),
        })),
      )
    }
    for (const cached of this.inferredComponentCache.get(name) ?? []) {
      add({ ...cached, canDisable: cached.canDisable !== false, requires: cached.requires ?? [] })
    }
    // Default dependency rules (applied uniformly to builtins and external plugins):
    // - web:<suffix> requires api:<suffix> when the same plugin provides it;
    // - node:* requires every api:* component of the same plugin.
    const apiIds = [...defs.values()].filter((d) => d.type === 'api').map((d) => d.id)
    for (const def of defs.values()) {
      if (def.type === 'web' && def.id.startsWith('web:')) {
        const apiId = `api:${def.id.slice(4)}`
        if (defs.has(apiId)) def.requires.add(apiId)
      }
      if (def.type === 'node' && def.id.startsWith('node:')) {
        for (const apiId of apiIds) def.requires.add(apiId)
      }
    }
    const order: Record<string, number> = { node: 0, web: 1, api: 2, cli: 3 }
    const out: PluginComponentInfo[] = []
    for (const def of defs.values()) {
      const persisted = def.canDisable ? this.componentStateRow(name, def.id) : undefined
      out.push({
        id: def.id,
        type: def.type,
        label: def.label,
        enabled: def.canDisable ? persisted ?? true : true,
        canDisable: def.canDisable,
        requires: [...def.requires].sort(),
      })
    }
    out.sort((a, b) => order[a.type]! - order[b.type]! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return out
  }

  private syncRuntimeComponents(name: string, info: PluginInfo): void {
    const components = this.buildComponents(name, info)
    const disabled = components.filter((c) => c.canDisable !== false && !c.enabled).map((c) => c.id)
    this.deps.extensions.setDisabledComponents(name, disabled)
    for (const component of components) {
      if (component.type !== 'node') continue
      const code = component.id.startsWith('node:') ? component.id.slice(5) : component.id
      try {
        this.nodes.setNodeEnabled(code, component.enabled)
      } catch {
        /* node registry may not be available yet for metadata-only builtins */
      }
    }
  }

  private copyBuiltin(info: PluginInfo): PluginInfo {
    const copy: PluginInfo = {
      ...info,
      installedVersions: [...info.installedVersions],
      permissions: [...info.permissions],
      nodes: info.nodes.map((n) => ({ ...n })),
      requires: [...(info.requires ?? [])],
      components: [],
    }
    copy.components = this.buildComponents(info.name, info)
    return copy
  }

  private builtinRuntimeInfo(name: string, info: PluginInfo): PluginRuntimeInfo {
    return {
      name,
      version: info.version,
      id: derivePluginId(name),
      dir: this.deps.dataDir,
      dataDir: this.deps.dataDir,
      builtin: true,
    }
  }

  /** Builtins ordered by their list order hint (stable registration order on ties). */
  private orderedBuiltins(): Array<{ name: string; info: PluginInfo; order: number; index: number }> {
    return [...this.builtins.entries()]
      .map(([name, info], index) => ({ name, info, index, order: this.builtinOrders.get(name) ?? 1000 }))
      .sort((a, b) => a.order - b.order || a.index - b.index)
  }

  private builtinIsActive(name: string, info: PluginInfo): boolean {
    if (!info.enabled || info.status !== 'active') return false
    return !this.builtinComponents.has(name) || this.builtinFibers.has(name)
  }

  /** Ids currently served by active built-ins (loaded components/metadata) or active external plugins. */
  private activeDependencyIds(): Map<string, string> {
    const active = new Map<string, string>()
    for (const [name, info] of this.builtins) {
      if (this.builtinIsActive(name, info)) active.set(derivePluginId(name), name)
    }
    for (const name of this.fibers.keys()) {
      const id = derivePluginId(name)
      if (!active.has(id)) active.set(id, name)
    }
    return active
  }

  private externalRequires(name: string): string[] {
    try {
      const row = this.getPluginRow(name)
      if (!row || !row.active_version) return []
      const versionRow = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [name, row.active_version])
      if (!versionRow) return []
      const manifest = safeJsonParse<EpsPluginManifest>(versionRow.manifest_json, {} as EpsPluginManifest)
      const req = manifest.epscheduler?.requires
      return Array.isArray(req) ? req.filter((r): r is string => typeof r === 'string') : []
    } catch {
      return []
    }
  }

  private activeDependentsOf(targetId: string): string[] {
    const dependents: string[] = []
    for (const { name, info } of this.orderedBuiltins()) {
      if (!this.builtinIsActive(name, info)) continue
      if ((info.requires ?? []).includes(targetId)) dependents.push(name)
    }
    for (const name of [...this.fibers.keys()].sort()) {
      if (this.externalRequires(name).includes(targetId)) dependents.push(name)
    }
    return dependents
  }

  private saveBuiltinState(name: string, enabled: boolean): void {
    this.db.run(
      'INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at',
      [name, enabled ? 1 : 0, nowIso()],
    )
  }

  /** Load (or re-load) a built-in component: claim its owner id, apply the Cordis plugin and keep its fiber. */
  private async activateBuiltin(name: string): Promise<void> {
    const info = this.builtins.get(name)
    if (!info) throw new AppError(404, 'not_found', `Built-in plugin "${name}" is not registered`, { name })
    const component = this.builtinComponents.get(name)
    if (component === undefined) {
      info.enabled = true
      info.status = 'active'
      info.error = null
      this.syncRuntimeComponents(name, info)
      return
    }
    if (this.builtinFibers.has(name)) {
      info.enabled = true
      info.status = 'active'
      info.error = null
      this.syncRuntimeComponents(name, info)
      return
    }
    const runtime = this.builtinRuntimeInfo(name, info)
    try {
      this.deps.extensions.clearOwner(name)
      this.deps.extensions.claimOwner(runtime, true)
      const extraConfig = this.builtinConfigs.get(name) ?? {}
      const fiber = (this.deps.rootCtx as unknown as { plugin: (c: unknown, cfg: unknown) => Fiber }).plugin(component, { ...extraConfig, epsPlugin: runtime })
      const settled = await this.waitFiber(fiber)
      if (!settled.ok) {
        try {
          await fiber.dispose()
        } catch {
          /* ignore */
        }
        throw new AppError(422, 'plugin.activation_failed', `Built-in plugin "${name}" failed to activate: ${errorMessage(settled.reason)}`, {
          cause: errorMessage(settled.reason),
        })
      }
      this.builtinFibers.set(name, fiber)
      info.enabled = true
      info.status = 'active'
      info.error = null
      this.syncRuntimeComponents(name, info)
    } catch (err) {
      this.deps.extensions.clearOwner(name)
      const message = errorMessage(err)
      if (isAppError(err) && err.code === 'plugin.extension_id_conflict') {
        info.enabled = false
        info.status = 'disabled'
        info.error = null
        throw err
      }
      info.enabled = false
      info.status = 'failed'
      info.error = message
      if (isAppError(err) && err.code === 'plugin.activation_failed') throw err
      throw new AppError(422, 'plugin.activation_failed', `Built-in plugin "${name}" failed to activate: ${message}`, { cause: message })
    }
  }

  /** Dispose a built-in component fiber and remove all of its extension/host-route registrations. */
  private async deactivateBuiltinFiber(name: string): Promise<void> {
    const fiber = this.builtinFibers.get(name)
    if (fiber) {
      this.builtinFibers.delete(name)
      try {
        await fiber.dispose()
      } catch (err) {
        this.log('warn', `built-in plugin "${name}" fiber disposal reported an error: ${errorMessage(err)}`)
      }
    }
    this.deps.extensions.clearOwner(name)
  }

  private assertBuiltinIdAvailable(name: string): void {
    const id = derivePluginId(name)
    for (const builtinName of this.builtins.keys()) {
      if (builtinName !== name && derivePluginId(builtinName) === id) {
        throw new AppError(409, 'plugin.extension_id_conflict', `Plugin id "${id}" is already in use by built-in plugin "${builtinName}"`, {
          id,
          name,
          owner: builtinName,
        })
      }
    }
    for (const activeName of this.fibers.keys()) {
      if (activeName !== name && derivePluginId(activeName) === id) {
        throw new AppError(409, 'plugin.extension_id_conflict', `Plugin id "${id}" is already in use by active plugin "${activeName}"`, {
          id,
          name,
          owner: activeName,
        })
      }
    }
  }

  registerBuiltin(input: BuiltinPluginInput): PluginInfo {
    const raw = isPlainObject(input) ? (input as unknown as Record<string, unknown>) : null
    if (!raw) throw new AppError(400, 'invalid_request', 'Built-in plugin definition must be an object')
    const issues: string[] = []
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    const version = typeof raw.version === 'string' ? raw.version.trim() : ''
    const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : ''
    const description = typeof raw.description === 'string' ? raw.description : ''
    if (name === '') issues.push('name must be a non-empty string')
    if (version === '') issues.push('version must be a non-empty string')
    if (displayName === '') issues.push('displayName must be a non-empty string')
    if (typeof raw.description !== 'string') issues.push('description must be a string')
    if (!Array.isArray(raw.permissions) || raw.permissions.some((p) => typeof p !== 'string')) {
      issues.push('permissions must be an array of strings')
    }
    let nodes: { code: string; displayName: string }[] = []
    if (
      !Array.isArray(raw.nodes) ||
      raw.nodes.some(
        (n) => !isPlainObject(n) || typeof n.code !== 'string' || n.code.trim() === '' || typeof n.displayName !== 'string',
      )
    ) {
      issues.push('nodes must be an array of { code, displayName } objects')
    } else {
      nodes = raw.nodes.map((n) => ({
        code: String((n as { code: string }).code),
        displayName: String((n as { displayName: string }).displayName),
      }))
    }
    if (raw.canDisable !== undefined && typeof raw.canDisable !== 'boolean') issues.push('canDisable must be a boolean when provided')
    if (
      raw.component !== undefined &&
      !(typeof raw.component === 'function' || (isPlainObject(raw.component) && typeof (raw.component as { apply?: unknown }).apply === 'function'))
    ) {
      issues.push('component must be a Cordis plugin (function or { apply } object)')
    }
    if (raw.config !== undefined && !isPlainObject(raw.config)) issues.push('config must be an object when provided')
    if (raw.order !== undefined && (typeof raw.order !== 'number' || !Number.isFinite(raw.order))) issues.push('order must be a finite number when provided')
    let requires: string[] = []
    if (raw.requires !== undefined) {
      if (!Array.isArray(raw.requires) || raw.requires.some((r) => typeof r !== 'string' || r.trim() === '')) {
        issues.push('requires must be an array of non-empty plugin id strings')
      } else {
        requires = [...new Set((raw.requires as string[]).map((r) => r.trim()))]
      }
    }
    let components: PluginComponentDeclaration[] = []
    if (raw.components !== undefined) {
      if (!Array.isArray(raw.components)) {
        issues.push('components must be an array of component declarations')
      } else {
        const seen = new Set<string>()
        for (const entry of raw.components) {
          if (!isPlainObject(entry)) {
            issues.push('components entries must be objects')
            continue
          }
          const c = entry as unknown as Record<string, unknown>
          if (typeof c.id !== 'string' || c.id.trim() === '' || /\s/.test(c.id)) {
            issues.push('component id must be a non-empty string without whitespace')
            continue
          }
          if (c.type !== 'node' && c.type !== 'web' && c.type !== 'api' && c.type !== 'cli') {
            issues.push(`component "${c.id}" type must be node, web, api or cli`)
          }
          if (typeof c.label !== 'string' || c.label.trim() === '') issues.push(`component "${c.id}" label must be a non-empty string`)
          if (c.canDisable !== undefined && typeof c.canDisable !== 'boolean') issues.push(`component "${c.id}" canDisable must be a boolean`)
          let compRequires: string[] = []
          if (c.requires !== undefined) {
            if (!Array.isArray(c.requires) || c.requires.some((r) => typeof r !== 'string' || r.trim() === '')) {
              issues.push(`component "${c.id}" requires must be an array of non-empty component id strings`)
            } else {
              compRequires = [...new Set((c.requires as string[]).map((r) => r.trim()))].sort()
            }
          }
          if (seen.has(c.id.trim())) issues.push(`duplicate component id "${c.id.trim()}"`)
          seen.add(c.id.trim())
          components.push({
            id: c.id.trim(),
            type: c.type as PluginComponentDeclaration['type'],
            label: typeof c.label === 'string' ? c.label.trim() : '',
            ...(typeof c.canDisable === 'boolean' ? { canDisable: c.canDisable } : {}),
            requires: compRequires,
          })
        }
      }
    }
    if (issues.length > 0) throw new AppError(400, 'invalid_request', 'Invalid built-in plugin definition', { issues })
    if (this.builtins.has(name)) {
      throw new AppError(409, 'plugin.builtin_conflict', `Built-in plugin "${name}" is already registered`, { name })
    }
    if (this.getPluginRow(name)) {
      throw new AppError(409, 'plugin.builtin_name_reserved', `Cannot register built-in plugin "${name}": a plugin with this name is already installed`, {
        name,
      })
    }
    this.assertBuiltinIdAvailable(name)
    const info: PluginInfo = {
      name,
      version,
      activeVersion: version,
      installedVersions: [version],
      enabled: true,
      status: 'active',
      error: null,
      displayName,
      description,
      source: null,
      permissions: [...(raw.permissions as string[])],
      nodes,
      installedAt: nowIso(),
      builtin: true,
      canDisable: typeof raw.canDisable === 'boolean' ? raw.canDisable : false,
      requires,
      components: [],
    }
    this.builtins.set(name, info)
    if (raw.component !== undefined) this.builtinComponents.set(name, raw.component)
    if (raw.config !== undefined) this.builtinConfigs.set(name, { ...(raw.config as Record<string, unknown>) })
    if (raw.order !== undefined) this.builtinOrders.set(name, raw.order as number)
    if (components.length > 0) this.builtinStaticComponents.set(name, components)
    this.syncRuntimeComponents(name, info)
    return this.copyBuiltin(info)
  }

  list(): PluginInfo[] {
    const builtinInfo = [...this.builtins.values()]
      .map((info, index) => ({ info, index, order: this.builtinOrders.get(info.name) ?? 1000 }))
      .sort((a, b) => a.order - b.order || a.index - b.index)
      .map((entry) => this.copyBuiltin(entry.info))
    const rows = this.db.all<PluginRow>('SELECT * FROM plugins ORDER BY name ASC').filter((row) => !this.builtins.has(row.name))
    return [...builtinInfo, ...rows.map((r) => this.toInfo(r))]
  }

  get(name: string): PluginInfo | undefined {
    const builtin = typeof name === 'string' ? this.builtins.get(name) : undefined
    if (builtin) return this.copyBuiltin(builtin)
    const row = this.getPluginRow(name)
    return row ? this.toInfo(row) : undefined
  }

  private emitPlugin(row: PluginRow): PluginInfo {
    const info = this.toInfo(row)
    this.deps.events.publish('plugin.updated', info)
    return info
  }

  private audit(actor: string | null | undefined, action: string, name: string, details: Record<string, unknown> = {}): void {
    this.deps.audit.record({ actor: actor ?? null, action, target: name, details: { name, ...details } })
  }

  // --- GitHub / bundle resolution -----------------------------------------

  private parseGithubUrl(input: unknown): { owner: string; repo: string; ref: string | undefined; canonical: string } {
    if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
      throw new AppError(400, 'plugin.unsupported_url', 'Repository URL must be https://github.com/<owner>/<repo>')
    }
    let url: URL
    try {
      url = new URL(input)
    } catch {
      throw new AppError(400, 'plugin.unsupported_url', 'Repository URL must be https://github.com/<owner>/<repo>')
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username !== '' || url.password !== '') {
      throw new AppError(400, 'plugin.unsupported_url', 'Only https://github.com/<owner>/<repo> URLs are supported (no credentials, ports, other hosts or schemes)')
    }
    if (url.search !== '' || url.hash !== '') throw new AppError(400, 'plugin.unsupported_url', 'Repository URL must not carry query parameters or fragments')
    const rawSegments = url.pathname.split('/').filter((s) => s !== '')
    let owner: string
    let repo: string
    let ref: string | undefined
    if (rawSegments.length === 2) {
      owner = rawSegments[0]!
      repo = rawSegments[1]!
    } else if (rawSegments.length === 4 && rawSegments[2] === 'tree') {
      owner = rawSegments[0]!
      repo = rawSegments[1]!
      ref = decodeURIComponent(rawSegments[3]!)
    } else {
      throw new AppError(400, 'plugin.unsupported_url', 'Repository URL must be https://github.com/<owner>/<repo>')
    }
    repo = repo.replace(/\.git$/i, '')
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw new AppError(400, 'plugin.unsupported_url', 'Repository URL must be https://github.com/<owner>/<repo>')
    }
    return { owner, repo, ref, canonical: `https://github.com/${owner}/${repo}` }
  }

  private shouldSendAuth(targetUrl: string): boolean {
    try {
      const u = new URL(targetUrl)
      const api = new URL(this.apiBase)
      if (u.origin === api.origin) return true
      return u.protocol === 'https:' && (u.hostname === 'api.github.com' || u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com'))
    } catch {
      return false
    }
  }

  private async request(url: string, headers: Record<string, string>): Promise<HttpResponseLike> {
    let current = url
    let sendAuth = this.shouldSendAuth(current)
    for (let i = 0; i < 6; i++) {
      const h = { ...headers }
      if (sendAuth && this.token) h.authorization = `Bearer ${this.token}`
      let res: HttpResponseLike
      try {
        res = await this.fetcher(current, { method: 'GET', headers: h, redirect: 'manual' })
      } catch {
        throw new AppError(502, 'plugin.unreachable', 'Repository host is unreachable')
      }
      const status = res.status
      const location = res.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        let next: string
        try {
          next = new URL(location, current).toString()
        } catch {
          throw new AppError(502, 'plugin.unreachable', 'Repository returned an invalid redirect')
        }
        if (new URL(next).origin !== new URL(current).origin) sendAuth = false
        current = next
        continue
      }
      return res
    }
    throw new AppError(502, 'plugin.unreachable', 'Too many redirects while fetching repository assets')
  }

  private async apiGet(path: string): Promise<HttpResponseLike> {
    return this.request(`${this.apiBase}${path}`, {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'epscheduler',
    })
  }

  private classifyUpstreamStatus(status: number, context: 'release' | 'asset'): never {
    if (status === 401 || status === 403) {
      throw new AppError(404, 'plugin.private_repository', 'Repository is private or credentials are missing/invalid (set EPS_GITHUB_TOKEN with read access)')
    }
    if (status === 404) {
      if (context === 'asset') throw new AppError(422, 'plugin.invalid_index', 'A release asset listed in the index is missing')
      throw new AppError(404, 'plugin.no_release', 'Repository has no published release')
    }
    throw new AppError(502, 'plugin.unreachable', `Repository host returned HTTP ${status}`)
  }

  /**
   * Resolve a git ref (release tag) to its commit SHA using the GitHub commits API.
   * Returns null when the API/host cannot resolve it (some compatible hosts and fixtures only
   * expose release metadata), so the check is enforced whenever the information is available.
   */
  private async resolveRefCommit(owner: string, repo: string, ref: string): Promise<string | null> {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    const readJson = async (path: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await this.apiGet(path)
        if (res.status !== 200) return null
        const body = (await res.json()) as unknown
        return isPlainObject(body) ? body : null
      } catch {
        return null
      }
    }
    const shaOf = (v: unknown): string | null => (typeof v === 'string' && HEX40_RE.test(v.toLowerCase()) ? v.toLowerCase() : null)
    // Lightweight endpoint: resolves branches, tags and commits to a commit SHA on GitHub.
    const commit = await readJson(`${base}/commits/${encodeURIComponent(ref)}`)
    const direct = shaOf(commit?.sha)
    if (direct) return direct
    // Fallback: git refs. Annotated tags point at a tag object that must be dereferenced.
    const refData = await readJson(`${base}/git/ref/tags/${encodeURIComponent(ref)}`)
    const object = isPlainObject(refData?.object) ? (refData!.object as Record<string, unknown>) : null
    const objectSha = shaOf(object?.sha)
    if (!objectSha) return null
    if (object?.type === 'tag') {
      const tagData = await readJson(`${base}/git/tags/${objectSha}`)
      const target = isPlainObject(tagData?.object) ? (tagData!.object as Record<string, unknown>) : null
      return shaOf(target?.sha)
    }
    return objectSha
  }

  private checkCompatibility(entries: ReleaseIndexEntry[]): void {
    for (const entry of entries) {
      if (entry.apiVersion !== API_VERSION) {
        throw new AppError(409, 'plugin.incompatible', `Plugin "${entry.name}" targets plugin API version ${entry.apiVersion}; this host supports API version ${API_VERSION}`, {
          package: entry.name,
          reason: 'apiVersion',
          required: entry.apiVersion,
          actual: API_VERSION,
        })
      }
      if (!semverSatisfies(this.hostVersion, entry.engines.epscheduler)) {
        throw new AppError(409, 'plugin.incompatible', `Plugin "${entry.name}" requires EPScheduler ${entry.engines.epscheduler}; this host is ${this.hostVersion}`, {
          package: entry.name,
          reason: 'engines',
          required: entry.engines.epscheduler,
          actual: this.hostVersion,
        })
      }
    }
  }

  private async resolveGithub(refInput: { url: string; ref?: string }): Promise<ResolvedInternal> {
    const parsed = this.parseGithubUrl(refInput.url)
    if (refInput.ref !== undefined && refInput.ref !== null && typeof refInput.ref !== 'string') throw new AppError(400, 'invalid_request', 'ref must be a string')
    const ref = (typeof refInput.ref === 'string' && refInput.ref.trim() !== '' ? refInput.ref.trim() : parsed.ref) || undefined
    const ownerEnc = encodeURIComponent(parsed.owner)
    const repoEnc = encodeURIComponent(parsed.repo)
    const releasePath = ref
      ? `/repos/${ownerEnc}/${repoEnc}/releases/tags/${encodeURIComponent(ref)}`
      : `/repos/${ownerEnc}/${repoEnc}/releases/latest`
    const res = await this.apiGet(releasePath)
    if (res.status !== 200) {
      if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new AppError(502, 'plugin.unreachable', 'GitHub API rate limit exceeded')
      }
      if (res.status === 404) {
        // Distinguish "no release" from "repository missing/private" with a repository probe.
        const probe = await this.apiGet(`/repos/${ownerEnc}/${repoEnc}`)
        if (probe.status === 200) {
          throw new AppError(404, 'plugin.no_release', `Repository "${parsed.owner}/${parsed.repo}" has no published release${ref ? ` for ref "${ref}"` : ''}`)
        }
        if (probe.status === 401 || probe.status === 403 || probe.status === 404) {
          throw new AppError(404, 'plugin.private_repository', 'Repository is private or does not exist; set EPS_GITHUB_TOKEN with read access for private repositories')
        }
        throw new AppError(502, 'plugin.unreachable', `Repository host returned HTTP ${probe.status}`)
      }
      this.classifyUpstreamStatus(res.status, 'release')
    }
    let release: Record<string, unknown>
    try {
      release = (await res.json()) as Record<string, unknown>
    } catch {
      throw new AppError(502, 'plugin.unreachable', 'Repository host returned an invalid release payload')
    }
    if (!isPlainObject(release)) throw new AppError(502, 'plugin.unreachable', 'Repository host returned an invalid release payload')
    const assets = Array.isArray(release.assets) ? (release.assets as Record<string, unknown>[]) : []
    const assetByName = new Map<string, Record<string, unknown>>()
    for (const asset of assets) {
      if (isPlainObject(asset) && typeof asset.name === 'string') assetByName.set(asset.name, asset)
    }
    const indexAsset = assetByName.get(INDEX_FILE)
    if (!indexAsset) throw new AppError(422, 'plugin.invalid_index', `Release has no ${INDEX_FILE} asset`)
    const assetUrlOf = (asset: Record<string, unknown>): { url: string; isApiUrl: boolean } => {
      const rawUrl = typeof asset.url === 'string' ? asset.url : typeof asset.browser_download_url === 'string' ? asset.browser_download_url : ''
      if (!rawUrl) throw new AppError(422, 'plugin.invalid_index', 'Release asset has no download URL')
      const url = rawUrl.startsWith('/') ? `${this.apiBase}${rawUrl}` : rawUrl
      return { url, isApiUrl: typeof asset.url === 'string' && typeof asset.browser_download_url === 'string' ? url === asset.url || rawUrl === asset.url : typeof asset.url === 'string' }
    }
    const indexUrl = assetUrlOf(indexAsset)
    const indexRes = await this.request(indexUrl.url, { accept: indexUrl.isApiUrl ? 'application/octet-stream' : 'application/json', 'user-agent': 'epscheduler' })
    if (indexRes.status !== 200) this.classifyUpstreamStatus(indexRes.status, 'asset')
    let rawIndex: unknown
    try {
      rawIndex = await indexRes.json()
    } catch {
      throw new AppError(422, 'plugin.invalid_index', 'Release index is not valid JSON')
    }
    const validation = validateReleaseIndex(rawIndex)
    if (!validation.index) {
      throw new AppError(422, 'plugin.invalid_index', `Invalid release index: ${validation.issues[0]}`, { issues: validation.issues })
    }
    const index = validation.index
    const targetCommitish = typeof release.target_commitish === 'string' ? release.target_commitish.toLowerCase() : ''
    // GitHub release target_commitish is usually a branch name, so resolve the release tag itself
    // to a real git commit (commits API, then git refs for annotated tags). Only when the API cannot
    // resolve it and the release carries a full commit SHA may that SHA stand in. Anything else is a
    // release mismatch: the index commit must never be self-certifying.
    const tagRef = typeof release.tag_name === 'string' && release.tag_name !== '' ? release.tag_name : ref ?? ''
    let resolvedCommit: string | null = null
    if (tagRef) resolvedCommit = await this.resolveRefCommit(parsed.owner, parsed.repo, tagRef)
    if (!resolvedCommit && HEX40_RE.test(targetCommitish)) resolvedCommit = targetCommitish
    if (!resolvedCommit) {
      throw new AppError(409, 'plugin.release_mismatch', 'Could not resolve the release tag to a git commit to verify the release index', {
        tag: tagRef || null,
        indexCommit: index.commit,
      })
    }
    if (resolvedCommit !== index.commit) {
      throw new AppError(409, 'plugin.release_mismatch', 'Release tag resolves to a different commit than the one declared in the release index', {
        tag: tagRef || null,
        tagCommit: resolvedCommit,
        indexCommit: index.commit,
      })
    }
    this.checkCompatibility(index.plugins)
    const sourceOf = (entry: ReleaseIndexEntry) => {
      const asset = assetByName.get(entry.tarball)
      if (!asset) throw new AppError(422, 'plugin.invalid_index', `Tarball "${entry.tarball}" is not attached to the release`)
      return assetUrlOf(asset)
    }
    for (const entry of index.plugins) sourceOf(entry) // fail fast on missing tarball assets
    return {
      release: {
        tag: typeof release.tag_name === 'string' ? release.tag_name : ref ?? '',
        commit: index.commit,
        url: parsed.canonical,
      },
      entries: index.plugins,
      candidates: index.plugins.map(entryToCandidate),
      tarballSource: (name: string) => {
        const entry = index.plugins.find((p) => p.name === name)!
        const asset = sourceOf(entry)
        return { kind: 'url', url: asset.url, useAssetAccept: asset.isApiUrl }
      },
      cleanup: () => undefined,
    }
  }

  private async resolveBundleDir(pathInput: unknown): Promise<{ bundleDir: string; cleanup: () => void; originalPath: string }> {
    if (typeof pathInput !== 'string' || pathInput.trim() === '') throw new AppError(400, 'invalid_request', 'path must be a non-empty string')
    let raw = pathInput.trim()
    if (raw.startsWith('file://')) {
      try {
        raw = fileURLToPath(raw)
      } catch {
        throw new AppError(400, 'plugin.unsupported_url', 'Invalid file:// bundle path')
      }
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      throw new AppError(400, 'plugin.unsupported_url', 'Bundle path must be a server-local directory or .tgz file')
    }
    if (!isAbsolutePath(raw)) {
      throw new AppError(400, 'invalid_request', 'Bundle path must be an absolute server-local path')
    }
    const abs = resolve(raw)
    if (!existsSync(abs)) throw new AppError(422, 'plugin.invalid_package', 'Offline bundle path does not exist on the server', { path: abs })
    const st = statSync(abs)
    if (st.isDirectory()) return { bundleDir: abs, cleanup: () => undefined, originalPath: abs }
    if (!st.isFile()) throw new AppError(422, 'plugin.invalid_package', 'Offline bundle path must be a directory or .tgz file')
    const tmp = mkdtempSync(join(tmpdir(), 'eps-bundle-'))
    const cleanup = () => rmSync(tmp, { recursive: true, force: true })
    try {
      if (abs.toLowerCase().endsWith('.zip')) {
        await safeExtractZip(abs, tmp, PLUGIN_TARBALL_LIMITS, 'bundle archive')
      } else {
        await safeExtractTarball(abs, tmp, BUNDLE_LIMITS, 'bundle archive')
      }
      return { bundleDir: locateBundleRoot(tmp), cleanup, originalPath: abs }
    } catch (err) {
      cleanup()
      throw err
    }
  }

  /** Build the internal resolved-release view from an extracted offline bundle directory. */
  private resolvedFromBundleDir(bundleDir: string, originUrl: string, cleanup: () => void, requireTarballs: boolean): ResolvedInternal {
    const rawIndex = readJsonFile(join(bundleDir, INDEX_FILE))
    const validation = validateReleaseIndex(rawIndex)
    if (!validation.index) {
      throw new AppError(422, 'plugin.invalid_index', `Invalid release index: ${validation.issues[0]}`, { issues: validation.issues })
    }
    const index = validation.index
    this.checkCompatibility(index.plugins)
    const dirAbs = resolve(bundleDir)
    const fileFor = (tarball: string): string => {
      const abs = resolve(dirAbs, tarball)
      if (abs === dirAbs || !abs.startsWith(dirAbs + sep)) throw new AppError(422, 'plugin.invalid_index', 'Tarball path escapes the bundle directory')
      if (requireTarballs && (!existsSync(abs) || !statSync(abs).isFile())) {
        throw new AppError(422, 'plugin.invalid_index', `Tarball "${tarball}" is missing from the offline bundle`)
      }
      return abs
    }
    for (const entry of index.plugins) {
      assertSafeBundleTarballName(entry.tarball)
      // Eagerly verify tarball presence when requested (uploads) instead of waiting for install.
      if (requireTarballs) fileFor(entry.tarball)
    }
    return {
      release: { tag: index.release, commit: index.commit, url: originUrl },
      entries: index.plugins,
      candidates: index.plugins.map(entryToCandidate),
      tarballSource: (name: string) => {
        const entry = index.plugins.find((p) => p.name === name)!
        return { kind: 'file', path: fileFor(entry.tarball) }
      },
      cleanup,
    }
  }

  private async resolveOffline(pathInput: unknown): Promise<ResolvedInternal> {
    const { bundleDir, cleanup, originalPath } = await this.resolveBundleDir(pathInput)
    try {
      return this.resolvedFromBundleDir(bundleDir, originalPath, cleanup, false)
    } catch (err) {
      cleanup()
      throw err
    }
  }

  // --- local uploads (browser -> server) ---------------------------------

  /** Remove staged uploads whose TTL elapsed (best effort, called before each upload/install). */
  private sweepExpiredUploads(nowMs: number = Date.now()): void {
    if (!existsSync(this.uploadsDir)) return
    let names: string[]
    try {
      names = readdirSync(this.uploadsDir)
    } catch {
      return
    }
    for (const name of names) {
      const dir = join(this.uploadsDir, name)
      try {
        if (this.uploadInFlight.has(name) || this.uploadConsumed.has(name)) continue
        if (!statSync(dir).isDirectory()) continue
        if (name.startsWith('.tmp-')) {
          // Stale extraction scratch directories older than the TTL are removed as well.
          if (nowMs - statSync(dir).mtimeMs > UPLOAD_TTL_MS) rmSync(dir, { recursive: true, force: true })
          continue
        }
        if (!UPLOAD_ID_RE.test(name)) continue
        const metaPath = join(dir, UPLOAD_META_FILE)
        let expired = false
        if (!existsSync(metaPath)) {
          expired = nowMs - statSync(dir).mtimeMs > UPLOAD_TTL_MS
        } else {
          try {
            const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<UploadMeta>
            const expiresAt = typeof meta.expiresAt === 'string' ? Date.parse(meta.expiresAt) : NaN
            expired = !Number.isFinite(expiresAt) || expiresAt <= nowMs
          } catch {
            expired = true
          }
        }
        if (expired) rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best effort cleanup */
      }
    }
  }

  private readUpload(uploadId: unknown, nowMs: number = Date.now()): { dir: string; meta: UploadMeta } {
    if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
      throw new AppError(404, 'plugin.upload_expired', 'Upload id is unknown or has expired; upload the bundle again')
    }
    if (this.uploadConsumed.has(uploadId)) {
      throw new AppError(404, 'plugin.upload_expired', 'Upload id has already been consumed; upload the bundle again', { uploadId })
    }
    const dir = join(this.uploadsDir, uploadId)
    const metaPath = join(dir, UPLOAD_META_FILE)
    if (!existsSync(dir) || !existsSync(metaPath)) {
      throw new AppError(404, 'plugin.upload_expired', 'Upload id is unknown or has expired; upload the bundle again', { uploadId })
    }
    let meta: UploadMeta
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<UploadMeta>
      if (
        parsed.format !== 1 ||
        parsed.uploadId !== uploadId ||
        typeof parsed.expiresAt !== 'string' ||
        !parsed.release ||
        typeof parsed.release.commit !== 'string' ||
        typeof parsed.release.url !== 'string'
      ) {
        throw new Error('invalid upload metadata')
      }
      meta = parsed as UploadMeta
    } catch {
      rmSync(dir, { recursive: true, force: true })
      throw new AppError(404, 'plugin.upload_expired', 'Upload id is unknown or has expired; upload the bundle again', { uploadId })
    }
    const expiresAt = Date.parse(meta.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || !existsSync(join(dir, 'bundle'))) {
      rmSync(dir, { recursive: true, force: true })
      throw new AppError(404, 'plugin.upload_expired', 'Upload id is unknown or has expired; upload the bundle again', { uploadId })
    }
    return { dir, meta }
  }

  private normalizeUploadFilename(filename: unknown): { filename: string; kind: 'zip' | 'tar' } {
    if (typeof filename !== 'string' || filename.trim() === '') {
      throw new AppError(400, 'invalid_request', 'filename query parameter is required')
    }
    const base = filename.trim().split(/[\\/]/).pop() ?? ''
    if (base === '' || base.includes('\0') || base.length > 200) {
      throw new AppError(415, 'plugin.unsupported_archive', 'Unsupported archive filename')
    }
    const lower = base.toLowerCase()
    if (lower.endsWith('.zip')) return { filename: base, kind: 'zip' }
    if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) return { filename: base, kind: 'tar' }
    throw new AppError(415, 'plugin.unsupported_archive', 'Unsupported archive type; upload a .zip, .tgz or .tar.gz plugin bundle')
  }

  private auditUploadResolve(actor: string | null | undefined, action: string, target: string, details: Record<string, unknown>): void {
    this.deps.audit.record({ actor: actor ?? null, action, target, details: { target, ...details } })
  }

  /** Stage an uploaded .zip/.tgz/.tar.gz offline bundle and return candidates (admin-only API). */
  async resolveUpload(input: { filename: string; data: Uint8Array }, actor?: string | null): Promise<PluginUploadResolveResult> {
    const now = Date.now()
    this.sweepExpiredUploads(now)
    let filename = ''
    try {
      const normalized = this.normalizeUploadFilename(input?.filename)
      filename = normalized.filename
      const data = input?.data
      if (!(data instanceof Uint8Array) || data.length === 0) {
        throw new AppError(422, 'plugin.invalid_package', 'Uploaded archive is empty or missing')
      }
      if (data.length > MAX_UPLOAD_BYTES) {
        throw new AppError(413, 'plugin.upload_too_large', `Uploaded archive exceeds the ${MAX_UPLOAD_BYTES} byte limit`)
      }
      mkdirSync(this.uploadsDir, { recursive: true })
      const uploadId = randomBytes(16).toString('hex')
      const tmpDir = join(this.uploadsDir, `.tmp-${uploadId}`)
      const finalDir = join(this.uploadsDir, uploadId)
      mkdirSync(tmpDir, { recursive: true })
      try {
        const archivePath = join(tmpDir, normalized.kind === 'zip' ? 'upload.zip' : 'upload.tgz')
        writeFileSync(archivePath, data, { mode: 0o600 })
        const extractDir = join(tmpDir, 'extract')
        if (normalized.kind === 'zip') {
          await safeExtractZip(archivePath, extractDir, PLUGIN_TARBALL_LIMITS, 'uploaded bundle')
        } else {
          if (data[0] !== 0x1f || data[1] !== 0x8b) {
            throw new AppError(422, 'plugin.invalid_package', 'Uploaded archive is not a valid gzip/tar bundle')
          }
          await safeExtractTarball(archivePath, extractDir, PLUGIN_TARBALL_LIMITS, 'uploaded bundle')
        }
        rmSync(archivePath, { force: true })
        const runRoot = locateBundleRoot(extractDir)
        const originUrl = `upload:${filename}`
        // Validate index, compatibility, tarball names and presence before staging.
        const preview = this.resolvedFromBundleDir(runRoot, originUrl, () => undefined, true)
        mkdirSync(finalDir, { recursive: true })
        renameSync(runRoot, join(finalDir, 'bundle'))
        const meta: UploadMeta = {
          format: 1,
          uploadId,
          filename,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + UPLOAD_TTL_MS).toISOString(),
          release: preview.release,
        }
        writeFileSync(join(finalDir, UPLOAD_META_FILE), JSON.stringify(meta, null, 2), { mode: 0o600 })
        const result: PluginUploadResolveResult = { uploadId, release: preview.release, plugins: preview.candidates }
        this.auditUploadResolve(actor, 'plugin.resolve-upload', uploadId, {
          uploadId,
          filename,
          commit: preview.release.commit,
          packages: preview.candidates.map((c) => `${c.name}@${c.version}`),
          bytes: data.length,
        })
        return result
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    } catch (err) {
      this.auditUploadResolve(actor, 'plugin.resolve-upload', filename || 'upload', {
        filename: filename || null,
        ok: false,
        code: isAppError(err) ? err.code : 'internal_error',
      })
      throw err
    }
  }

  /** Install one package from a staged upload; the staged directory is removed after a successful install. */
  async installUpload(input: PluginInstallUploadInput, actor?: string | null): Promise<PluginInfo> {
    if (!isPlainObject(input)) throw new AppError(400, 'invalid_request', 'Invalid install-upload payload')
    const now = Date.now()
    this.sweepExpiredUploads(now)
    const uploadId = typeof input.uploadId === 'string' ? input.uploadId : ''
    let dir: string | null = null
    let inFlight = false
    try {
      this.assertConfirm(input.confirm)
      if (typeof input.package !== 'string' || input.package === '') throw new AppError(400, 'invalid_request', 'package is required')
      const expected = this.assertExpected(input.expected, true)
      const upload = this.readUpload(input.uploadId, now)
      dir = upload.dir
      const meta = upload.meta
      this.uploadInFlight.set(uploadId, (this.uploadInFlight.get(uploadId) ?? 0) + 1)
      inFlight = true
      const bundleDir = join(dir, 'bundle')
      const resolved = this.resolvedFromBundleDir(bundleDir, meta.release.url, () => undefined, true)
      if (resolved.release.commit !== meta.release.commit) {
        throw new AppError(409, 'plugin.release_mismatch', 'Staged upload index does not match its recorded release commit')
      }
      const info = await this.installResolved(resolved, input.package, expected, actor, 'plugin.install-upload', { uploadId })
      this.uploadConsumed.add(uploadId)
      return info
    } catch (err) {
      // Failed attempts stay retryable until the TTL expires.
      this.auditUploadResolve(actor, 'plugin.install-upload', uploadId || 'upload', {
        uploadId: uploadId || null,
        package: typeof input.package === 'string' ? input.package : null,
        ok: false,
        code: isAppError(err) ? err.code : 'internal_error',
      })
      throw err
    } finally {
      if (inFlight) {
        const remaining = (this.uploadInFlight.get(uploadId) ?? 1) - 1
        if (remaining > 0) {
          this.uploadInFlight.set(uploadId, remaining)
        } else {
          this.uploadInFlight.delete(uploadId)
          if (this.uploadConsumed.has(uploadId) && dir) {
            // All in-flight installs from this upload have settled: remove the consumed stage (best effort).
            this.uploadConsumed.delete(uploadId)
            try {
              rmSync(dir, { recursive: true, force: true })
            } catch {
              /* cleanup is best effort; the sweep will retry */
            }
          }
        }
      }
    }
  }

  private async resolveInternal(input: { url: string; ref?: string }): Promise<ResolvedInternal> {
    return this.resolveGithub(input)
  }

  async resolve(input: { url: string; ref?: string }, actor?: string | null): Promise<PluginResolveResult> {
    if (!isPlainObject(input)) throw new AppError(400, 'invalid_request', 'Invalid resolve payload')
    try {
      const resolved = await this.resolveInternal({ url: input.url, ref: input.ref })
      this.audit(actor, 'plugin.resolve', resolved.release.url, {
        ref: resolved.release.tag || input.ref || '',
        commit: resolved.release.commit,
        packages: resolved.candidates.map((c) => `${c.name}@${c.version}`),
      })
      return { release: resolved.release, plugins: resolved.candidates }
    } catch (err) {
      const code = isAppError(err) ? err.code : 'internal_error'
      this.audit(actor, 'plugin.resolve.failure', typeof input.url === 'string' ? sanitizeAuditUrl(input.url) : 'unknown', { code })
      throw err
    }
  }

  /** Extended admin helper used by the CLI to resolve an offline bundle (non-contract convenience endpoint). */
  async resolveBundle(pathInput: string, actor?: string | null): Promise<PluginResolveResult> {
    const resolved = await this.resolveOffline(pathInput)
    try {
      this.audit(actor, 'plugin.resolve', resolved.release.url, {
        commit: resolved.release.commit,
        packages: resolved.candidates.map((c) => `${c.name}@${c.version}`),
      })
      return { release: resolved.release, plugins: resolved.candidates }
    } finally {
      resolved.cleanup()
    }
  }

  // --- install ------------------------------------------------------------

  async install(input: PluginInstallInput, actor?: string | null): Promise<PluginInfo> {
    if (!isPlainObject(input)) throw new AppError(400, 'invalid_request', 'Invalid install payload')
    this.assertConfirm(input.confirm)
    if (typeof input.package !== 'string' || input.package === '') throw new AppError(400, 'invalid_request', 'package is required')
    const expected = this.assertExpected(input.expected, true)
    const resolved = await this.resolveInternal({ url: input.url, ref: input.ref })
    try {
      return await this.installResolved(resolved, input.package, expected, actor, 'plugin.install')
    } finally {
      resolved.cleanup()
    }
  }

  async installBundle(input: PluginInstallBundleInput, actor?: string | null): Promise<PluginInfo> {
    if (!isPlainObject(input)) throw new AppError(400, 'invalid_request', 'Invalid install-bundle payload')
    this.assertConfirm(input.confirm)
    if (typeof input.package !== 'string' || input.package === '') throw new AppError(400, 'invalid_request', 'package is required')
    const expected = this.assertExpected(input.expected, true)
    const resolved = await this.resolveOffline(input.path)
    try {
      return await this.installResolved(resolved, input.package, expected, actor, 'plugin.install-bundle')
    } finally {
      resolved.cleanup()
    }
  }

  private assertConfirm(value: unknown): void {
    if (value !== true) throw new AppError(400, 'invalid_request', 'Installation requires confirm: true')
  }

  private assertExpected(raw: unknown, requireCommit: boolean): { commit?: string; sha256: string } {
    if (!isPlainObject(raw)) throw new AppError(400, 'invalid_request', 'expected {commit, sha256} from resolve is required')
    if (typeof raw.sha256 !== 'string' || !HEX64_RE.test(raw.sha256.toLowerCase())) {
      throw new AppError(400, 'invalid_request', 'expected.sha256 must be a 64-character hex SHA-256')
    }
    if (requireCommit) {
      if (typeof raw.commit !== 'string' || !HEX40_RE.test(raw.commit.toLowerCase())) {
        throw new AppError(400, 'invalid_request', 'expected.commit must be a 40-character hex commit SHA from resolve')
      }
      return { commit: raw.commit.toLowerCase(), sha256: raw.sha256.toLowerCase() }
    }
    return { sha256: raw.sha256.toLowerCase() }
  }

  private async installResolved(
    resolved: ResolvedInternal,
    packageName: string,
    expected: { commit?: string; sha256: string },
    actor: string | null | undefined,
    auditAction: string,
    extraAudit: Record<string, unknown> = {},
  ): Promise<PluginInfo> {
    // Install/activation is serialised host-wide: concurrent requests then observe each other's committed
    // state, and the registry diff used to verify a static node catalog cannot interleave between plugins.
    return this.withPluginLock('install', () => this.installResolvedUnlocked(resolved, packageName, expected, actor, auditAction, extraAudit))
  }

  private async installResolvedUnlocked(
    resolved: ResolvedInternal,
    packageName: string,
    expected: { commit?: string; sha256: string },
    actor: string | null | undefined,
    auditAction: string,
    extraAudit: Record<string, unknown> = {},
  ): Promise<PluginInfo> {
    const entry = resolved.entries.find((e) => e.name === packageName)
    if (!entry) {
      throw new AppError(404, 'not_found', `Package "${packageName}" is not part of this release`, {
        reason: 'package_not_found',
        package: packageName,
        available: resolved.entries.map((e) => e.name),
      })
    }
    if (this.builtins.has(entry.name) || this.builtins.has(packageName)) {
      throw new AppError(409, 'plugin.builtin_name_reserved', `Plugin "${entry.name}" is a built-in plugin and cannot be installed or replaced as an external package`, {
        name: entry.name,
      })
    }
    if (expected.commit !== undefined && resolved.release.commit !== expected.commit) {
      throw new AppError(409, 'plugin.release_mismatch', 'The release commit changed since resolve; resolve again and confirm the new release', {
        expectedCommit: expected.commit,
        actualCommit: resolved.release.commit,
      })
    }
    if (entry.sha256 !== expected.sha256) {
      throw new AppError(409, 'plugin.release_mismatch', 'The package digest changed since resolve; resolve again and confirm the new release', {
        expectedSha256: expected.sha256,
        actualSha256: entry.sha256,
      })
    }
    this.checkCompatibility([entry])

    // Installed versions are immutable: re-installing an existing version (or finding its versioned
    // directory on disk) is a conflict rather than a silent overwrite of an active provider.
    const existingVersion = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [entry.name, entry.version])
    const existingDir = join(this.pluginsDir, packageDirName(entry.name), entry.version)
    if (existingVersion || existsSync(existingDir)) {
      throw new AppError(409, 'plugin.already_installed', `Plugin "${entry.name}" version ${entry.version} is already installed; remove it or install a different version`, {
        name: entry.name,
        version: entry.version,
      })
    }

    // Obtain bytes and verify the digest before extracting anything.
    let bytes: Buffer
    const source = resolved.tarballSource(entry.name)
    if (source.kind === 'file') {
      if (!existsSync(source.path)) throw new AppError(422, 'plugin.invalid_package', `Tarball "${entry.tarball}" is missing from the offline bundle`)
      bytes = readFileSync(source.path)
    } else {
      const res = await this.request(source.url, { accept: source.useAssetAccept ? 'application/octet-stream' : '*/*', 'user-agent': 'epscheduler' })
      if (res.status !== 200) this.classifyUpstreamStatus(res.status, 'asset')
      const declared = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > MAX_PLUGIN_TARBALL_BYTES) {
        throw new AppError(422, 'plugin.invalid_package', `Tarball "${entry.tarball}" exceeds the ${MAX_PLUGIN_TARBALL_BYTES} byte download limit`)
      }
      bytes = Buffer.from(await res.arrayBuffer())
      if (bytes.length > MAX_PLUGIN_TARBALL_BYTES) {
        throw new AppError(422, 'plugin.invalid_package', `Tarball "${entry.tarball}" exceeds the ${MAX_PLUGIN_TARBALL_BYTES} byte download limit`)
      }
    }
    if (bytes.length > MAX_PLUGIN_TARBALL_BYTES) {
      throw new AppError(422, 'plugin.invalid_package', `Tarball "${entry.tarball}" exceeds the ${MAX_PLUGIN_TARBALL_BYTES} byte download limit`)
    }
    const actualSha = sha256Hex(bytes)
    if (actualSha !== entry.sha256) {
      throw new AppError(422, 'plugin.digest_mismatch', `Tarball SHA-256 mismatch for "${entry.name}@${entry.version}"`, {
        expected: entry.sha256,
        actual: actualSha,
      })
    }

    const psource: PluginSource = {
      url: resolved.release.url,
      ref: resolved.release.tag || '',
      commit: resolved.release.commit,
      sha256: entry.sha256,
    }

    // Extract into a fresh temp directory, validate, then move atomically to the immutable versioned directory.
    const work = mkdtempSync(join(tmpdir(), 'eps-plugin-install-'))
    try {
      const tarballFile = join(work, 'package.tgz')
      writeFileSync(tarballFile, bytes)
      const extractDir = join(work, 'extract')
      const files = await safeExtractTarball(tarballFile, extractDir, PLUGIN_TARBALL_LIMITS, `plugin "${entry.name}@${entry.version}"`)
      void files
      let pkgRoot = join(extractDir, 'package')
      if (!existsSync(join(pkgRoot, 'package.json'))) {
        if (existsSync(join(extractDir, 'package.json'))) pkgRoot = extractDir
        else throw new AppError(422, 'plugin.invalid_package', 'Tarball has no package/package.json (npm-pack layout required)')
      }
      const manifestRaw = readJsonFile(join(pkgRoot, 'package.json'))
      const { manifest } = validatePackageManifest(manifestRaw, entry, this.hostVersion, resolve(pkgRoot))
      const displayName = manifest.epscheduler?.displayName ?? manifest.name
      const description = manifest.epscheduler?.description ?? ''
      const permissions = manifest.epscheduler?.permissions ?? []
      const nodes = manifest.epscheduler?.nodes ?? []

      // Move to the versioned directory.
      const safeName = packageDirName(entry.name)
      if (!/^[A-Za-z0-9._-]+$/.test(safeName)) throw new AppError(422, 'plugin.invalid_package', 'Package name cannot be mapped to a safe directory name')
      const pluginRoot = join(this.pluginsDir, safeName)
      const versionDir = join(pluginRoot, entry.version)
      const mkdirResult = ((): { pluginRoot: string; versionDir: string } => {
        mkdirSync(pluginRoot, { recursive: true })
        // Never delete or overwrite an existing version directory: it may be active or referenced.
        if (existsSync(versionDir)) {
          throw new AppError(409, 'plugin.already_installed', `Plugin "${entry.name}" version ${entry.version} is already installed; remove it or install a different version`, {
            name: entry.name,
            version: entry.version,
          })
        }
        try {
          renameSync(pkgRoot, versionDir)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'EEXIST' || code === 'ENOTEMPTY') {
            throw new AppError(409, 'plugin.already_installed', `Plugin "${entry.name}" version ${entry.version} is already installed; remove it or install a different version`, {
              name: entry.name,
              version: entry.version,
            })
          }
          try {
            cpSync(pkgRoot, versionDir, { recursive: true, errorOnExist: true, force: false })
          } catch (copyErr) {
            try {
              rmSync(versionDir, { recursive: true, force: true })
            } catch {
              /* ignore cleanup failure */
            }
            if ((copyErr as NodeJS.ErrnoException).code === 'ERR_FS_CP_EEXIST' || (copyErr as NodeJS.ErrnoException).code === 'EEXIST') {
              throw new AppError(409, 'plugin.already_installed', `Plugin "${entry.name}" version ${entry.version} is already installed; remove it or install a different version`, {
                name: entry.name,
                version: entry.version,
              })
            }
            throw copyErr
          }
        }
        return { pluginRoot, versionDir }
      })()
      void mkdirResult

      const now = nowIso()
      let row = this.getPluginRow(entry.name)
      try {
        this.db.transaction(() => {
          this.db.run(
            'INSERT INTO plugin_versions (name, version, dir, sha256, manifest_json, index_entry_json, source_json, installed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [entry.name, entry.version, versionDir, entry.sha256, JSON.stringify(manifest), JSON.stringify(entry), JSON.stringify(psource), now],
          )
          if (!row) {
            this.db.run(
              'INSERT INTO plugins (name, active_version, enabled, status, error, display_name, description, permissions_json, nodes_json, source_json, installed_at, updated_at) VALUES (?, NULL, 0, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
              [entry.name, 'disabled', displayName, description, JSON.stringify(permissions), JSON.stringify(nodes), JSON.stringify(psource), now, now],
            )
            row = this.getPluginRow(entry.name)!
          }
        })
      } catch (err) {
        // No DB row references the directory we just placed: roll the filesystem change back so disk and DB stay consistent.
        try {
          rmSync(versionDir, { recursive: true, force: true })
        } catch {
          /* ignore cleanup failure */
        }
        if (/UNIQUE constraint failed/i.test(errorMessage(err))) {
          throw new AppError(409, 'plugin.already_installed', `Plugin "${entry.name}" version ${entry.version} is already installed`, {
            name: entry.name,
            version: entry.version,
          })
        }
        throw err
      }

      // A brand-new plugin or one without any active version becomes active on install.
      // An already active version is never switched silently.
      row = this.getPluginRow(entry.name)!
      const shouldActivate = row.active_version === null
      if (!shouldActivate) {
        this.audit(actor, auditAction, entry.name, { version: entry.version, activeVersion: row.active_version, activated: false, sha256: entry.sha256, ...extraAudit })
        return this.emitPlugin(this.getPluginRow(entry.name)!)
      }
      try {
        await this.activate(entry.name, entry.version)
        const depFailure = this.externalDependencyFailure(entry.name, manifest)
        if (depFailure) {
          await this.deactivate(entry.name)
          throw depFailure
        }
      } catch (err) {
        const message = errorMessage(err)
        this.db.run("UPDATE plugins SET status = 'failed', error = ?, enabled = 0, active_version = NULL, updated_at = ? WHERE name = ?", [message, nowIso(), entry.name])
        this.audit(actor, auditAction, entry.name, { version: entry.version, activated: false, error: message, code: isAppError(err) ? err.code : 'plugin.activation_failed', ...extraAudit })
        throw err instanceof AppError &&
          (err.code === 'plugin.activation_failed' || err.code === 'plugin.extension_id_conflict' || err.code === 'plugin.dependency_unavailable')
          ? err
          : new AppError(422, 'plugin.activation_failed', `Plugin "${entry.name}" failed to activate: ${message}`, { cause: message })
      }
      this.db.run(
        "UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = NULL, display_name = ?, description = ?, permissions_json = ?, nodes_json = ?, source_json = ?, updated_at = ? WHERE name = ?",
        [entry.version, displayName, description, JSON.stringify(permissions), JSON.stringify(nodes), JSON.stringify(psource), nowIso(), entry.name],
      )
      this.audit(actor, auditAction, entry.name, { version: entry.version, activated: true, sha256: entry.sha256, commit: resolved.release.commit, ...extraAudit })
      return this.emitPlugin(this.getPluginRow(entry.name)!)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }

  // --- activation ---------------------------------------------------------

  private async waitFiber(fiber: Fiber): Promise<{ ok: boolean; reason?: unknown }> {
    const deadline = Date.now() + this.activationTimeoutMs
    for (;;) {
      let snap: { state: string; reason?: unknown; missing?: readonly string[] }
      try {
        snap = fiber.snapshot as { state: string; reason?: unknown; missing?: readonly string[] }
      } catch (err) {
        return { ok: false, reason: err }
      }
      if (snap.state === 'ACTIVE') return { ok: true }
      if (snap.state === 'FAILED') return { ok: false, reason: snap.reason }
      if (snap.state === 'DISPOSED') return { ok: false, reason: new Error('plugin fiber was disposed during activation') }
      if (Date.now() >= deadline) {
        const missing = snap.state === 'PENDING' && Array.isArray(snap.missing) ? ` (missing services: ${(snap.missing as string[]).join(', ')})` : ''
        return { ok: false, reason: new Error(`activation timed out after ${this.activationTimeoutMs}ms in state ${snap.state}${missing}`) }
      }
      await delay(15)
    }
  }

  private activeRunsUsingPlugin(name: string): string[] {
    const codes = new Set<string>()
    for (const v of this.getVersionRows(name)) {
      const manifest = safeJsonParse<EpsPluginManifest>(v.manifest_json, {} as EpsPluginManifest)
      for (const n of manifest.epscheduler?.nodes ?? []) codes.add(n.code)
    }
    for (const info of this.nodes.listInfo()) {
      if (info.plugin?.name === name) codes.add(info.code)
    }
    if (codes.size === 0) return []
    const rows = this.db.all<{ job_code: string; run_seq: number; definition_json: string }>(
      "SELECT job_code, run_seq, definition_json FROM runs WHERE status IN ('pending', 'running')",
    )
    const hits: string[] = []
    for (const row of rows) {
      const def = safeJsonParse<{ graph?: { nodes?: { typeCode?: string }[]; hooks?: { typeCode?: string }[] } }>(row.definition_json, {})
      const used = [...(def.graph?.nodes ?? []), ...(def.graph?.hooks ?? [])].some((n) => typeof n.typeCode === 'string' && codes.has(n.typeCode))
      if (used) hits.push(`${row.job_code}/${row.run_seq}`)
    }
    return hits
  }

  private assertNoActiveRuns(name: string): void {
    const runs = this.activeRunsUsingPlugin(name)
    if (runs.length > 0) {
      throw new AppError(409, 'plugin.active_runs', `Plugin "${name}" is used by active or queued runs: ${runs.join(', ')}`, { name, runs })
    }
  }

  private referencedRevisions(name: string): string[] {
    const rows = this.db.all<{ job_code: string; rev_no: number; plugin_pins_json: string }>('SELECT job_code, rev_no, plugin_pins_json FROM job_revisions')
    const hits: string[] = []
    for (const row of rows) {
      const pins = safeJsonParse<Record<string, unknown>>(row.plugin_pins_json, {})
      if (Object.prototype.hasOwnProperty.call(pins, name)) hits.push(`${row.job_code}#${row.rev_no}`)
    }
    return hits
  }

  private async deactivate(name: string): Promise<void> {
    const act = this.fibers.get(name)
    if (!act) {
      this.deps.extensions.clearOwner(name)
      return
    }
    this.fibers.delete(name)
    try {
      await act.fiber.dispose()
    } catch (err) {
      this.log('warn', `plugin "${name}" fiber disposal reported an error: ${errorMessage(err)}`)
    }
    this.deps.extensions.clearOwner(name)
    for (const code of act.codes) {
      const provider = this.nodes.providerOf(code)
      if (provider && provider.name === name && provider.version === act.version) this.nodes.unregister(code)
    }
  }

  private async activate(name: string, version: string, opts: { checkDuplicate?: boolean } = {}): Promise<void> {
    return this.withPluginLock('activation', () => this.activateUnlocked(name, version, opts))
  }

  private async activateUnlocked(name: string, version: string, opts: { checkDuplicate?: boolean } = {}): Promise<void> {
    const versionRow = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [name, version])
    if (!versionRow) throw new AppError(404, 'not_found', `Plugin "${name}" version ${version} is not installed`, { reason: 'plugin_version_not_found' })
    const manifest = safeJsonParse<EpsPluginManifest>(versionRow.manifest_json, {} as EpsPluginManifest)
    const nodes = manifest.epscheduler?.nodes ?? []
    const pkgDir = resolve(versionRow.dir)
    if (!existsSync(pkgDir)) throw new AppError(422, 'plugin.activation_failed', `Installed files for "${name}@${version}" are missing`)
    const entryRel = resolveEntryPoint(manifest)
    if (!entryRel) throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" has no entry point`)
    const entryAbs = resolve(pkgDir, entryRel)
    if (!entryAbs.startsWith(pkgDir + sep) || !existsSync(entryAbs)) {
      throw new AppError(422, 'plugin.activation_failed', `Plugin entry point for "${name}@${version}" is missing`)
    }
    if (opts.checkDuplicate !== false) {
      for (const node of nodes) {
        if (this.nodes.has(node.code)) {
          const owner = this.nodes.providerOf(node.code)
          throw new AppError(409, 'plugin.duplicate_node', `Node code "${node.code}" is already registered${owner ? ` by provider "${owner.name}"` : ''}; plugin "${name}" was not activated`, {
            name,
            code: node.code,
            owner: owner ?? null,
          })
        }
      }
    }
    const beforeCodes = new Set(this.nodes.list().map((d) => d.code))
    const pluginId = derivePluginId(name)
    const runtimeInfo = {
      name,
      version,
      id: pluginId,
      dir: pkgDir,
      dataDir: this.deps.dataDir,
      builtin: false,
    }
    // Plugin ids must be unique among active plugins and enabled/loaded built-ins. A disabled
    // built-in has released its id so an external package with the same derived id can replace it.
    for (const [builtinName, builtinInfo] of this.builtins) {
      if (builtinName !== name && this.builtinIsActive(builtinName, builtinInfo) && derivePluginId(builtinName) === pluginId) {
        throw new AppError(409, 'plugin.extension_id_conflict', `Plugin id "${pluginId}" is already in use by built-in plugin "${builtinName}"`, {
          id: pluginId,
          name,
          owner: builtinName,
        })
      }
    }
    for (const activeName of this.fibers.keys()) {
      if (activeName !== name && derivePluginId(activeName) === pluginId) {
        throw new AppError(409, 'plugin.extension_id_conflict', `Plugin id "${pluginId}" is already in use by active plugin "${activeName}"`, {
          id: pluginId,
          name,
          owner: activeName,
        })
      }
    }
    this.deps.extensions.claimOwner(runtimeInfo, false)
    let fiber: Fiber | undefined
    try {
      let mod: Record<string, unknown>
      try {
        mod = (await import(`${pathToFileURL(entryAbs).href}?v=${encodeURIComponent(version)}&t=${Date.now()}`)) as Record<string, unknown>
      } catch (err) {
        throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" could not be imported: ${errorMessage(err)}`, { cause: errorMessage(err) })
      }
      const component = mod.default ?? mod.plugin
      if (typeof component !== 'function' && !(isPlainObject(component) && typeof component.apply === 'function')) {
        throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" default export is not a Cordis plugin (function or {apply})`)
      }
      fiber = (this.deps.rootCtx as unknown as { plugin: (c: unknown, cfg: unknown) => Fiber }).plugin(component, { epsPlugin: runtimeInfo })
      const settled = await this.waitFiber(fiber)
      if (!settled.ok) {
        throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" failed to activate: ${errorMessage(settled.reason)}`, { cause: errorMessage(settled.reason) })
      }
      const newCodes = this.nodes
        .list()
        .map((d) => d.code)
        .filter((code) => !beforeCodes.has(code))
      const declared = new Set(nodes.map((n) => n.code))
      const missing = [...declared].filter((code) => !newCodes.includes(code))
      const extra = newCodes.filter((code) => !declared.has(code))
      if (missing.length > 0 || extra.length > 0) {
        const parts: string[] = []
        if (missing.length > 0) parts.push(`declared but not registered: ${missing.join(', ')}`)
        if (extra.length > 0) parts.push(`registered but not declared: ${extra.join(', ')}`)
        throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" registered node codes that do not match its static catalog (${parts.join('; ')})`, {
          missing,
          extra,
        })
      }
      // Ownership check + stamp.
      for (const code of newCodes) {
        const existing = this.nodes.providerOf(code)
        if (existing && !(existing.name === name && existing.version === version)) {
          throw new AppError(409, 'plugin.duplicate_node', `Node code "${code}" is already owned by provider "${existing.name}"`, { name, code, owner: existing })
        }
      }
      this.nodes.stampProvider(newCodes, { name, version, sha256: versionRow.sha256 })
      this.fibers.set(name, { fiber, version, codes: newCodes })
      // Apply persisted component-level disable state now that nodes and extension registrations exist.
      const syncInfo = { nodes: nodes.map((n) => ({ code: n.code, displayName: n.displayName })) } as unknown as PluginInfo
      this.syncRuntimeComponents(name, syncInfo)
    } catch (err) {
      if (fiber) {
        try {
          await fiber.dispose()
        } catch {
          /* ignore */
        }
      }
      for (const code of this.nodes.list().map((d) => d.code)) {
        if (beforeCodes.has(code)) continue
        const provider = this.nodes.providerOf(code)
        if (!provider || provider.name === name) this.nodes.unregister(code)
      }
      this.deps.extensions.clearOwner(name)
      if (isAppError(err)) throw err
      throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}@${version}" failed to activate: ${errorMessage(err)}`, { cause: errorMessage(err) })
    }
  }

  private refreshRowFromVersion(name: string, version: string): void {
    const versionRow = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [name, version])
    if (!versionRow) return
    const manifest = safeJsonParse<EpsPluginManifest>(versionRow.manifest_json, {} as EpsPluginManifest)
    const eps = manifest.epscheduler ?? {}
    this.db.run('UPDATE plugins SET display_name = ?, description = ?, permissions_json = ?, nodes_json = ?, source_json = ?, updated_at = ? WHERE name = ?', [
      eps.displayName ?? manifest.name ?? name,
      eps.description ?? '',
      JSON.stringify(eps.permissions ?? []),
      JSON.stringify(eps.nodes ?? []),
      versionRow.source_json,
      nowIso(),
      name,
    ])
  }

  async enable(name: string, actor?: string | null): Promise<PluginInfo> {
    const builtin = this.builtins.get(name)
    if (builtin) {
      if (!builtin.canDisable) {
        throw new AppError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载', { name })
      }
      if (this.builtinIsActive(name, builtin)) return this.copyBuiltin(builtin)
      const requires = builtin.requires ?? []
      const activeIds = this.activeDependencyIds()
      const missing = requires.filter((id) => !activeIds.has(id))
      if (missing.length > 0) {
        throw new AppError(409, 'plugin.dependency_unavailable', `Cannot enable plugin "${name}": missing dependencies: ${missing.join(', ')}`, {
          name,
          requires,
          missing,
        })
      }
      const id = derivePluginId(name)
      for (const activeName of this.fibers.keys()) {
        if (derivePluginId(activeName) === id) {
          throw new AppError(409, 'plugin.extension_id_conflict', `Cannot enable plugin "${name}": plugin id "${id}" is already in use by active plugin "${activeName}"`, {
            name,
            id,
            owner: activeName,
          })
        }
      }
      for (const [otherName, otherInfo] of this.builtins) {
        if (otherName !== name && this.builtinIsActive(otherName, otherInfo) && derivePluginId(otherName) === id) {
          throw new AppError(409, 'plugin.extension_id_conflict', `Cannot enable plugin "${name}": plugin id "${id}" is already in use by active built-in plugin "${otherName}"`, {
            name,
            id,
            owner: otherName,
          })
        }
      }
      try {
        await this.activateBuiltin(name)
      } catch (err) {
        this.audit(actor, 'plugin.enable', name, { version: builtin.version, ok: false, code: isAppError(err) ? err.code : 'plugin.activation_failed', builtin: true })
        throw err
      }
      // Component-level dependency check runs after activation so live/inferred components
      // (e.g. inferred API groups or registrations restored after a restart) are known.
      const componentsAfter = this.buildComponents(name, builtin)
      const availableIds = new Set(this.activeEnabledComponents().map((entry) => entry.component.id))
      const failures = this.componentDependencyFailures(componentsAfter, availableIds)
      if (failures.length > 0) {
        const missingIds = [...new Set(failures.flatMap((f) => f.missing))].sort()
        const message = `Cannot enable plugin "${name}": missing dependencies: ${missingIds.join(', ')}`
        await this.deactivateBuiltinFiber(name)
        builtin.enabled = false
        builtin.status = 'disabled'
        builtin.error = null
        this.audit(actor, 'plugin.enable', name, { version: builtin.version, ok: false, code: 'plugin.dependency_unavailable', builtin: true })
        throw new AppError(409, 'plugin.dependency_unavailable', message, {
          name,
          requires: builtin.requires ?? [],
          missing: missingIds,
          componentMissing: failures,
        })
      }
      this.saveBuiltinState(name, true)
      this.audit(actor, 'plugin.enable', name, { version: builtin.version, builtin: true })
      return this.copyBuiltin(builtin)
    }
    const row = this.requirePluginRow(name)
    const versions = this.getVersionRows(name)
    if (versions.length === 0) throw new AppError(409, 'plugin.activation_failed', `Plugin "${name}" has no installed versions`)
    // Enable activates the currently shown version: last active version, or highest installed when none was ever active.
    const target = row.active_version ?? versions[versions.length - 1]!.version
    if (row.enabled && row.status === 'active' && row.active_version === target && this.fibers.has(name)) return this.toInfo(row)
    this.assertNoActiveRuns(name)
    const prevActive = row.active_version
    await this.deactivate(name)
    try {
      await this.activate(name, target)
    } catch (err) {
      const message = errorMessage(err)
      let restored = false
      if (prevActive && prevActive !== target) {
        try {
          await this.activate(name, prevActive, { checkDuplicate: false })
          restored = true
        } catch {
          restored = false
        }
      }
      if (restored) {
        this.db.run("UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = ?, updated_at = ? WHERE name = ?", [prevActive, `Failed to activate ${target}: ${message}`, nowIso(), name])
      } else {
        this.db.run("UPDATE plugins SET active_version = NULL, enabled = 0, status = 'failed', error = ?, updated_at = ? WHERE name = ?", [message, nowIso(), name])
      }
      this.emitPlugin(this.getPluginRow(name)!)
      this.audit(actor, 'plugin.enable', name, { version: target, ok: false, code: isAppError(err) ? err.code : 'plugin.activation_failed' })
      if (isAppError(err) && err.code === 'plugin.extension_id_conflict') throw err
      throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}" failed to activate version ${target}: ${message}`, { cause: message })
    }
    {
      // Component/plugin dependency validation after activation (live registrations are known).
      const versionRowForCheck = this.getVersionRows(name).find((v) => v.version === target)
      const manifestForCheck = safeJsonParse<EpsPluginManifest>(versionRowForCheck?.manifest_json ?? '{}', {} as EpsPluginManifest)
      const failure = this.externalDependencyFailure(name, manifestForCheck)
      if (failure) {
        await this.deactivate(name)
        this.db.run("UPDATE plugins SET enabled = 0, status = 'disabled', active_version = ?, error = ?, updated_at = ? WHERE name = ?", [prevActive, failure.message, nowIso(), name])
        this.emitPlugin(this.getPluginRow(name)!)
        this.audit(actor, 'plugin.enable', name, { version: target, ok: false, code: failure.code })
        throw failure
      }
    }
    this.refreshRowFromVersion(name, target)
    this.db.run("UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = NULL, updated_at = ? WHERE name = ?", [target, nowIso(), name])
    this.audit(actor, 'plugin.enable', name, { version: target, previousActiveVersion: prevActive })
    return this.emitPlugin(this.getPluginRow(name)!)
  }

  async disable(name: string, actor?: string | null): Promise<PluginInfo> {
    const builtin = this.builtins.get(name)
    if (builtin) {
      if (!builtin.canDisable) {
        throw new AppError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载', { name })
      }
      if (!builtin.enabled && builtin.status === 'disabled' && !this.builtinFibers.has(name)) {
        return this.copyBuiltin(builtin)
      }
      const targetId = derivePluginId(name)
      const dependents = this.activeDependentsOf(targetId)
      const componentDependents = this.componentDependentsOfPlugin(name, this.buildComponents(name, builtin))
      if (dependents.length > 0 || componentDependents.length > 0) {
        const requiredBy = [...dependents, ...componentDependents.map((d) => `${d.plugin}:${d.component}`)]
        throw new AppError(409, 'plugin.required_by', `Cannot disable plugin "${name}": required by active plugins: ${requiredBy.join(', ')}`, {
          name,
          id: targetId,
          dependents,
          componentDependents,
        })
      }
      await this.deactivateBuiltinFiber(name)
      builtin.enabled = false
      builtin.status = 'disabled'
      builtin.error = null
      this.saveBuiltinState(name, false)
      this.audit(actor, 'plugin.disable', name, { activeVersion: builtin.activeVersion, builtin: true })
      return this.copyBuiltin(builtin)
    }
    const row = this.requirePluginRow(name)
    {
      const targetId = derivePluginId(name)
      const dependents = this.activeDependentsOf(targetId)
      const componentDependents = this.componentDependentsOfPlugin(name, this.toInfo(row).components)
      if (dependents.length > 0 || componentDependents.length > 0) {
        const requiredBy = [...dependents, ...componentDependents.map((d) => `${d.plugin}:${d.component}`)]
        throw new AppError(409, 'plugin.required_by', `Cannot disable plugin "${name}": required by active plugins: ${requiredBy.join(', ')}`, {
          name,
          id: targetId,
          dependents,
          componentDependents,
        })
      }
    }
    this.assertNoActiveRuns(name)
    await this.deactivate(name)
    this.db.run("UPDATE plugins SET enabled = 0, status = 'disabled', error = NULL, updated_at = ? WHERE name = ?", [nowIso(), name])
    this.audit(actor, 'plugin.disable', name, { activeVersion: row.active_version })
    return this.emitPlugin(this.getPluginRow(name)!)
  }

  /** All enabled components of currently active plugins (builtins + external). */
  private activeEnabledComponents(): Array<{ plugin: string; component: PluginComponentInfo }> {
    const out: Array<{ plugin: string; component: PluginComponentInfo }> = []
    for (const { name, info } of this.orderedBuiltins()) {
      if (!this.builtinIsActive(name, info)) continue
      for (const component of this.buildComponents(name, info)) {
        if (component.enabled) out.push({ plugin: name, component })
      }
    }
    for (const name of [...this.fibers.keys()].sort()) {
      const row = this.getPluginRow(name)
      if (!row || !row.enabled || row.status !== 'active') continue
      for (const component of this.toInfo(row).components) {
        if (component.enabled) out.push({ plugin: name, component })
      }
    }
    return out
  }

  private sortComponentDependents(list: Array<{ plugin: string; component: string }>): Array<{ plugin: string; component: string }> {
    return list.sort((a, b) => (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : a.component < b.component ? -1 : a.component > b.component ? 1 : 0))
  }

  /** Active plugins' enabled components that require targetComponentId (excluding the target itself). */
  private componentDependentsFor(targetComponentId: string, excludePlugin?: string, excludeComponent?: string): Array<{ plugin: string; component: string }> {
    const deps: Array<{ plugin: string; component: string }> = []
    for (const entry of this.activeEnabledComponents()) {
      if (excludePlugin !== undefined && entry.plugin === excludePlugin && entry.component.id === excludeComponent) continue
      if (entry.component.requires.includes(targetComponentId)) {
        deps.push({ plugin: entry.plugin, component: entry.component.id })
      }
    }
    return this.sortComponentDependents(deps)
  }

  /** Other active plugins' enabled components requiring any component of targetPluginName. */
  private componentDependentsOfPlugin(targetPluginName: string, targetComponents: PluginComponentInfo[]): Array<{ plugin: string; component: string }> {
    const targetIds = new Set(targetComponents.map((c) => c.id))
    const deps: Array<{ plugin: string; component: string }> = []
    for (const entry of this.activeEnabledComponents()) {
      if (entry.plugin === targetPluginName) continue
      if (entry.component.requires.some((id) => targetIds.has(id))) deps.push({ plugin: entry.plugin, component: entry.component.id })
    }
    return this.sortComponentDependents(deps)
  }

  /** Enabled components of the given plugin whose requires are not satisfied by available component ids. */
  private componentDependencyFailures(components: PluginComponentInfo[], availableIds: Set<string>): Array<{ component: string; requires: string[]; missing: string[] }> {
    const failures: Array<{ component: string; requires: string[]; missing: string[] }> = []
    for (const component of components) {
      if (!component.enabled) continue
      const missing = [...new Set(component.requires.filter((id) => !availableIds.has(id)))].sort()
      if (missing.length > 0) failures.push({ component: component.id, requires: [...component.requires], missing })
    }
    return failures.sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0))
  }

  /** Validate plugin-level requires and enabled component requires for an activated external plugin. */
  private externalDependencyFailure(name: string, manifest: EpsPluginManifest): AppError | null {
    const pluginRequires = Array.isArray(manifest.epscheduler?.requires)
      ? manifest.epscheduler!.requires!.filter((r): r is string => typeof r === 'string')
      : []
    const pluginMissing = pluginRequires.filter((id) => !this.activeDependencyIds().has(id))
    const ownComponents = this.buildComponents(name, {
      name,
      nodes: manifest.epscheduler?.nodes ?? [],
    } as unknown as PluginInfo)
    const availableIds = new Set<string>()
    for (const entry of this.activeEnabledComponents()) if (entry.plugin !== name) availableIds.add(entry.component.id)
    for (const component of ownComponents) if (component.enabled) availableIds.add(component.id)
    const failures = this.componentDependencyFailures(ownComponents, availableIds)
    if (pluginMissing.length === 0 && failures.length === 0) return null
    const compMissingIds = [...new Set(failures.flatMap((f) => f.missing))].sort()
    const missingIds = [...new Set([...pluginMissing, ...compMissingIds])].sort()
    const message = `Cannot enable plugin "${name}": missing dependencies: ${missingIds.join(', ')}`
    const details: Record<string, unknown> = {
      name,
      requires: pluginRequires,
      missing: failures.length > 0 ? missingIds : pluginMissing,
    }
    if (failures.length > 0) details.componentMissing = failures
    return new AppError(409, 'plugin.dependency_unavailable', message, details)
  }

  private graphUsesNode(definitionJson: string, code: string): boolean {
    const def = safeJsonParse<{ graph?: { nodes?: unknown[]; hooks?: unknown[] } }>(definitionJson, {})
    for (const list of [def.graph?.nodes, def.graph?.hooks]) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (isPlainObject(item) && (item as { typeCode?: unknown }).typeCode === code) return true
      }
    }
    return false
  }

  private publishedJobsUsingNode(code: string): string[] {
    const rows = this.db.all<{ job_code: string; definition_json: string }>('SELECT job_code, definition_json FROM job_revisions')
    const jobs = new Set<string>()
    for (const row of rows) if (this.graphUsesNode(row.definition_json, code)) jobs.add(row.job_code)
    return [...jobs].sort()
  }

  private activeRunsUsingNode(code: string): string[] {
    const rows = this.db.all<{ job_code: string; run_seq: number; definition_json: string }>(
      "SELECT job_code, run_seq, definition_json FROM runs WHERE status IN ('pending', 'running')",
    )
    const runs = new Set<string>()
    for (const row of rows) if (this.graphUsesNode(row.definition_json, code)) runs.add(`${row.job_code}/${row.run_seq}`)
    return [...runs].sort()
  }

  setComponentEnabled(name: string, component: string, enabled: boolean): PluginInfo {
    if (typeof name !== 'string' || name.trim() === '') throw new AppError(400, 'invalid_request', 'name must be a non-empty string')
    if (typeof component !== 'string' || component.trim() === '') throw new AppError(400, 'invalid_request', 'component must be a non-empty string')
    const builtin = this.builtins.get(name)
    let current: PluginInfo
    if (builtin) {
      if (!this.builtinIsActive(name, builtin)) {
        throw new AppError(409, 'plugin.disabled', `Plugin "${name}" is disabled`, { name })
      }
      current = this.copyBuiltin(builtin)
    } else {
      const row = this.getPluginRow(name)
      if (!row) {
        throw new AppError(404, 'not_found', `Plugin "${name}" is not installed`, { reason: 'plugin_not_found', name })
      }
      if (!row.enabled || row.status !== 'active' || !this.fibers.has(name)) {
        throw new AppError(409, 'plugin.disabled', `Plugin "${name}" is disabled`, { name })
      }
      current = this.toInfo(row)
    }
    const target = current.components.find((c) => c.id === component)
    if (!target) throw new AppError(404, 'plugin.component_not_found', `Plugin "${name}" has no component "${component}"`, { name, component })
    if (!enabled) {
      if (target.canDisable === false) {
        throw new AppError(409, 'plugin.component_readonly', `Component "${component}" of plugin "${name}" cannot be disabled`, { name, component })
      }
      const dependents = this.componentDependentsFor(component, name, component)
      if (dependents.length > 0) {
        throw new AppError(
          409,
          'plugin.component_required_by',
          `Cannot disable component "${component}" of plugin "${name}": required by active components: ${dependents.map((d) => `${d.plugin}:${d.component}`).join(', ')}`,
          { name, component, dependents },
        )
      }
      if (target.type === 'node') {
        const code = component.startsWith('node:') ? component.slice(5) : component
        const jobs = this.publishedJobsUsingNode(code)
        const runs = this.activeRunsUsingNode(code)
        if (jobs.length > 0 || runs.length > 0) {
          throw new AppError(
            409,
            'plugin.component_in_use',
            `Cannot disable node component "${component}" of plugin "${name}": node "${code}" is in use`,
            { name, component, code, jobs, runs },
          )
        }
      }
    } else {
      const available = new Set(this.activeEnabledComponents().map((entry) => entry.component.id))
      const missing = [...new Set(target.requires.filter((id) => !available.has(id)))].sort()
      if (missing.length > 0) {
        throw new AppError(
          409,
          'plugin.component_dependency_unavailable',
          `Cannot enable component "${component}" of plugin "${name}": missing dependencies: ${missing.join(', ')}`,
          { name, component, missing },
        )
      }
    }
    if (target.canDisable !== false) {
      this.db.run(
        'INSERT INTO plugin_component_state (plugin_name, component_id, enabled, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(plugin_name, component_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at',
        [name, component, enabled ? 1 : 0, nowIso()],
      )
    }
    if (builtin) {
      this.syncRuntimeComponents(name, builtin)
      return this.copyBuiltin(builtin)
    }
    const freshRow = this.getPluginRow(name)!
    const info = this.toInfo(freshRow)
    this.syncRuntimeComponents(name, info)
    return info
  }

  async rollback(name: string, version: string, actor?: string | null): Promise<PluginInfo> {
    if (this.builtins.has(name)) {
      throw new AppError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载', { name })
    }
    const row = this.requirePluginRow(name)
    if (typeof version !== 'string' || version === '') throw new AppError(400, 'invalid_request', 'version is required')
    const versionRow = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [name, version])
    if (!versionRow) throw new AppError(404, 'not_found', `Plugin "${name}" version ${version} is not installed`, { reason: 'plugin_version_not_found', name, version })
    this.assertNoActiveRuns(name)
    const prevActive = row.active_version
    if (prevActive === version && row.enabled && row.status === 'active' && this.fibers.has(name)) return this.toInfo(row)
    await this.deactivate(name)
    try {
      await this.activate(name, version)
      const manifestForCheck = safeJsonParse<EpsPluginManifest>(versionRow.manifest_json, {} as EpsPluginManifest)
      const depFailure = this.externalDependencyFailure(name, manifestForCheck)
      if (depFailure) {
        await this.deactivate(name)
        throw depFailure
      }
    } catch (err) {
      const message = errorMessage(err)
      let restored = false
      if (prevActive && prevActive !== version) {
        try {
          await this.activate(name, prevActive, { checkDuplicate: false })
          restored = true
        } catch {
          restored = false
        }
      }
      if (restored) {
        this.db.run("UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = ?, updated_at = ? WHERE name = ?", [prevActive, `Failed to roll back to ${version}: ${message}`, nowIso(), name])
      } else {
        this.db.run("UPDATE plugins SET active_version = NULL, enabled = 0, status = 'failed', error = ?, updated_at = ? WHERE name = ?", [message, nowIso(), name])
      }
      this.emitPlugin(this.getPluginRow(name)!)
      this.audit(actor, 'plugin.rollback', name, { version, ok: false, code: isAppError(err) ? err.code : 'plugin.activation_failed' })
      if (isAppError(err) && (err.code === 'plugin.dependency_unavailable' || err.code === 'plugin.extension_id_conflict')) throw err
      throw new AppError(422, 'plugin.activation_failed', `Plugin "${name}" failed to roll back to ${version}: ${message}`, { cause: message })
    }
    this.refreshRowFromVersion(name, version)
    this.db.run("UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = NULL, updated_at = ? WHERE name = ?", [version, nowIso(), name])
    this.audit(actor, 'plugin.rollback', name, { version, previousActiveVersion: prevActive })
    return this.emitPlugin(this.getPluginRow(name)!)
  }

  async remove(name: string, actor?: string | null): Promise<void> {
    if (this.builtins.has(name)) {
      throw new AppError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载', { name })
    }
    const row = this.requirePluginRow(name)
    this.assertNoActiveRuns(name)
    const refs = this.referencedRevisions(name)
    if (refs.length > 0) {
      throw new AppError(409, 'plugin.referenced_by_revision', `Plugin "${name}" is pinned by published revisions: ${refs.join(', ')}`, { name, revisions: refs })
    }
    const previous = this.toInfo(row)
    const versionRowsBefore = this.db.all<{ dir: string }>('SELECT dir FROM plugin_versions WHERE name = ?', [name])
    await this.deactivate(name)
    this.db.transaction(() => {
      this.db.run('DELETE FROM plugin_versions WHERE name = ?', [name])
      this.db.run('DELETE FROM plugins WHERE name = ?', [name])
      this.db.run('DELETE FROM plugin_component_state WHERE plugin_name = ?', [name])
    })
    this.inferredComponentCache.delete(name)
    const pluginsRoot = resolve(this.pluginsDir)
    const candidates = new Set<string>([join(this.pluginsDir, packageDirName(name))])
    for (const row of versionRowsBefore) {
      const abs = resolve(row.dir)
      if (abs.startsWith(pluginsRoot + sep)) candidates.add(resolve(dirname(abs)))
    }
    for (const dir of candidates) {
      if (resolve(dir).startsWith(pluginsRoot + sep) && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
    this.audit(actor, 'plugin.remove', name, {})
    this.deps.events.publish('plugin.updated', { ...previous, activeVersion: null, enabled: false, status: 'disabled', error: null })
  }

  // --- lifecycle ----------------------------------------------------------

  async init(): Promise<void> {
    this.sweepExpiredUploads()
    // Built-in enable states persist in their own table (never in plugins/plugin_versions).
    // A missing row means enabled; canDisable:false built-ins ignore persisted disable values.
    const stateRows = this.db.all<{ name: string; enabled: number }>('SELECT name, enabled FROM builtin_plugin_state')
    const persisted = new Map(stateRows.map((r) => [r.name, Boolean(r.enabled)]))
    for (const [name, info] of this.builtins) {
      if (!info.canDisable) continue
      const state = persisted.get(name)
      if (state === undefined) continue
      info.enabled = state
      info.status = state ? 'active' : 'disabled'
      info.error = null
    }
    // Built-in components load first, in dependency/list order; skipped ones are retried once
    // after external plugins (which may replace a disabled built-in's id/service) are restored.
    const pendingBuiltins: string[] = []
    for (const { name, info } of this.orderedBuiltins()) {
      if (!this.builtinComponents.has(name) || !info.enabled) continue
      const missing = (info.requires ?? []).filter((id) => !this.activeDependencyIds().has(id))
      if (missing.length > 0) {
        pendingBuiltins.push(name)
        continue
      }
      try {
        await this.activateBuiltin(name)
      } catch (err) {
        this.log('error', `built-in plugin "${name}" failed to restore: ${errorMessage(err)}`)
      }
    }
    const rows = this.db.all<PluginRow>('SELECT * FROM plugins')
    const dependencyRetry: Array<{ name: string; target: string }> = []
    for (const row of rows) {
      if (!row.enabled) {
        // Preserve a recorded activation failure across restarts; only stale "active" rows are normalised.
        if (row.status === 'active') {
          this.db.run("UPDATE plugins SET status = 'disabled', active_version = NULL WHERE name = ?", [row.name])
        }
        continue
      }
      const target = row.active_version ?? this.getVersionRows(row.name).slice(-1)[0]?.version ?? null
      if (!target) {
        this.db.run("UPDATE plugins SET enabled = 0, status = 'failed', error = 'No installed version available', active_version = NULL WHERE name = ?", [row.name])
        this.log('error', `plugin "${row.name}" could not be restored: no installed version`)
        continue
      }
      try {
        await this.activate(row.name, target)
        const versionRowForCheck = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [row.name, target])
        const manifestForCheck = safeJsonParse<EpsPluginManifest>(versionRowForCheck?.manifest_json ?? '{}', {} as EpsPluginManifest)
        const depFailure = this.externalDependencyFailure(row.name, manifestForCheck)
        if (depFailure) {
          await this.deactivate(row.name)
          throw depFailure
        }
        this.db.run("UPDATE plugins SET active_version = ?, status = 'active', error = NULL, updated_at = ? WHERE name = ?", [target, nowIso(), row.name])
      } catch (err) {
        const message = errorMessage(err)
        await this.deactivate(row.name)
        this.db.run("UPDATE plugins SET enabled = 0, status = 'failed', error = ?, active_version = NULL, updated_at = ? WHERE name = ?", [message, nowIso(), row.name])
        this.log('error', `plugin "${row.name}" failed to restore version ${target}: ${message}`)
        if (isAppError(err) && err.code === 'plugin.dependency_unavailable') dependencyRetry.push({ name: row.name, target })
      }
    }
    for (const name of pendingBuiltins) {
      const info = this.builtins.get(name)
      if (!info || !info.enabled) continue
      const missing = (info.requires ?? []).filter((id) => !this.activeDependencyIds().has(id))
      if (missing.length > 0) {
        // Inconsistent persisted state (e.g. DB edited manually): never advertise an unloaded
        // component as active. Mark it failed so /api/plugins and active plugin counts agree.
        info.enabled = false
        info.status = 'failed'
        info.error = `Missing dependencies: ${missing.join(', ')}`
        this.log('error', `built-in plugin "${name}" could not be restored: missing dependencies ${missing.join(', ')}`)
        continue
      }
      try {
        await this.activateBuiltin(name)
      } catch (err) {
        this.log('error', `built-in plugin "${name}" failed to restore: ${errorMessage(err)}`)
      }
    }
    // Retry external plugins that only failed because another external dependency loaded later.
    // Iterate until a full round makes no progress so multi-level reverse-ordered chains
    // (A requires B requires C with row order A,B,C) all converge before reporting failures.
    let pendingDeps = dependencyRetry.slice()
    const lastDependencyError = new Map<string, string>()
    while (pendingDeps.length > 0) {
      const nextPending: typeof pendingDeps = []
      let progressed = false
      for (const item of pendingDeps) {
        try {
          await this.activate(item.name, item.target)
          const versionRowForCheck = this.db.get<PluginVersionRow>('SELECT * FROM plugin_versions WHERE name = ? AND version = ?', [item.name, item.target])
          const manifestForCheck = safeJsonParse<EpsPluginManifest>(versionRowForCheck?.manifest_json ?? '{}', {} as EpsPluginManifest)
          const depFailure = this.externalDependencyFailure(item.name, manifestForCheck)
          if (depFailure) {
            await this.deactivate(item.name)
            throw depFailure
          }
          this.db.run("UPDATE plugins SET active_version = ?, enabled = 1, status = 'active', error = NULL, updated_at = ? WHERE name = ?", [item.target, nowIso(), item.name])
          progressed = true
        } catch (err) {
          const message = errorMessage(err)
          await this.deactivate(item.name)
          if (isAppError(err) && err.code === 'plugin.dependency_unavailable') {
            lastDependencyError.set(item.name, message)
            nextPending.push(item)
            continue
          }
          this.db.run("UPDATE plugins SET enabled = 0, status = 'failed', error = ?, active_version = NULL, updated_at = ? WHERE name = ?", [message, nowIso(), item.name])
          this.log('error', `plugin "${item.name}" failed to restore version ${item.target}: ${message}`)
          progressed = true
        }
      }
      if (nextPending.length === 0) break
      if (!progressed) {
        for (const item of nextPending) {
          const message = lastDependencyError.get(item.name) ?? 'Missing dependencies'
          this.db.run("UPDATE plugins SET enabled = 0, status = 'failed', error = ?, active_version = NULL, updated_at = ? WHERE name = ?", [message, nowIso(), item.name])
          this.log('error', `plugin "${item.name}" failed to restore version ${item.target}: ${message}`)
        }
        break
      }
      pendingDeps = nextPending
    }
    // Built-in component consistency after all plugins are loaded: auto-disable persisted-enabled
    // built-in components whose required components are missing, instead of advertising active.
    for (const { name, info } of this.orderedBuiltins()) {
      if (!this.builtinIsActive(name, info)) continue
      const components = this.buildComponents(name, info)
      const available = new Set(this.activeEnabledComponents().map((entry) => entry.component.id))
      const failures = this.componentDependencyFailures(components, available)
      if (failures.length === 0) continue
      let changed = false
      for (const failure of failures) {
        const component = components.find((c) => c.id === failure.component)
        if (!component || component.canDisable === false) continue
        this.db.run(
          'INSERT INTO plugin_component_state (plugin_name, component_id, enabled, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(plugin_name, component_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at',
          [name, failure.component, 0, nowIso()],
        )
        changed = true
        this.log('error', `built-in plugin "${name}" component "${failure.component}" disabled: missing dependencies ${failure.missing.join(', ')}`)
      }
      if (changed) this.syncRuntimeComponents(name, info)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const name of [...this.fibers.keys()]) {
      await this.deactivate(name)
    }
    for (const name of [...this.builtinFibers.keys()]) {
      await this.deactivateBuiltinFiber(name)
    }
    for (const name of this.builtins.keys()) this.deps.extensions.clearOwner(name)
  }
}

function sanitizeAuditUrl(raw: string): string {
  // Never echo credentials or query tokens into audit records.
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.hostname}${u.pathname}`.slice(0, 300)
  } catch {
    return raw.split('@').pop()?.slice(0, 120) ?? 'invalid-url'
  }
}

export const pluginsPlugin: Component<PluginsPluginConfig> = {
  name: 'eps-plugins',
  inject: ['db', 'audit', 'events', 'extensions'],
  apply(ctx: Context, config: PluginsPluginConfig) {
    const plugins = new Plugins({
      db: ctx.db,
      audit: ctx.audit,
      events: ctx.events,
      rootCtx: ctx,
      extensions: ctx.extensions as Extensions,
      dataDir: config.dataDir,
      hostVersion: config.hostVersion,
      githubToken: config.githubToken ?? process.env.EPS_GITHUB_TOKEN,
      githubApiBase: config.githubApiBase ?? process.env.EPS_GITHUB_API_BASE,
      fetcher: config.fetcher,
      activationTimeoutMs: config.activationTimeoutMs ?? (process.env.EPS_PLUGIN_ACTIVATION_TIMEOUT_MS ? Number(process.env.EPS_PLUGIN_ACTIVATION_TIMEOUT_MS) : undefined),
      onLog: config.onLog,
    })
    ctx.provide('plugins', plugins)
    ctx.effect(() => () => plugins.dispose())
  },
}

export interface ResolvedPluginBundleInfo {
  release: PluginReleaseInfo
  candidates: PluginCandidate[]
}
