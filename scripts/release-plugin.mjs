#!/usr/bin/env node
/**
 * Dependency-free plugin release pipeline for EPScheduler.
 *
 *   node scripts/release-plugin.mjs --package plugins/my-plugin --release 1.2.2 --out dist-release/my-plugin
 *   node scripts/release-plugin.mjs --package plugins/my-plugin --check-only
 *   node scripts/release-plugin.mjs --package plugins/my-plugin --out /srv/eps-bundles/my-plugin --deploy \
 *     --server https://eps.example.com --token-file /secure/eps-token [--activate]
 *
 * The script validates the package manifest/README, checks that only the
 * package directory and this script are clean in git, packs a deterministic
 * tarball (sorted paths, mtime/uid/gid = 0) and writes eps-plugins.json.
 * With --deploy it talks to an already-running server through the admin API
 * (`resolve-bundle` -> `install-bundle` -> optional `rollback` activation ->
 * GET `/api/plugins` verification) and restores the previous active version
 * when a later step fails. Tokens are read from --token-file and are never
 * printed, including in error messages.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const PLUGIN_API_VERSION = 1
const INDEX_FILE = 'eps-plugins.json'
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const NODE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const HEX40_RE = /^[0-9a-f]{40}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const SAFE_TARBALL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn'])
const ALWAYS_INCLUDED_ROOT_FILES = /^(?:readme|license|licence|changelog)(?:\..*)?$/i
const FORBIDDEN_SCRIPTS = [
  'preinstall', 'install', 'postinstall', 'preuninstall', 'uninstall', 'postuninstall',
  'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly',
]
const LIMITS = { maxEntries: 512, maxFileBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxPathBytes: 240 }

const USAGE = `EPScheduler plugin release pipeline (Node.js built-ins only)

Usage:
  node scripts/release-plugin.mjs --package <dir> [options]

Options:
  --package <dir>       Plugin package directory (default: current directory)
  --out <dir>           Output directory for eps-plugins.json and the tarball
                        (default: ./dist-release/<name>-<version>)
  --release <name>      Release train name written to eps-plugins.json (default: package version)
  --engine <version>    EPScheduler host version for engines.epscheduler compatibility check
                        (default: $EPS_VERSION when set)
  --allow-dirty         Skip the git clean check (release paths must be clean by default)
  --check-only          Validate and compute the digest/index without writing any files
  --deploy              Install the built offline bundle on a running server (requires --server/--token-file)
  --server <url>        Internal EPScheduler server base URL (http/https) for --deploy
  --token-file <path>   File containing the admin bearer token (never printed)
  --activate            With --deploy: activate the target version via POST /api/plugins/rollback
                        and verify activeVersion/nodes; on failure restore the previous active version
  --json                Print a machine-readable JSON summary
  --help                Show this help
`

class ReleaseError extends Error {}

function die(message) {
  throw new ReleaseError(message)
}

function parseArgs(argv) {
  const valueFlags = new Set(['package', 'out', 'release', 'engine', 'server', 'token-file'])
  const booleanFlags = new Set(['allow-dirty', 'check-only', 'deploy', 'activate', 'json', 'help'])
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) die(`unexpected argument "${token}"; see --help`)
    const equals = token.indexOf('=')
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals)
    if (valueFlags.has(name)) {
      const value = equals === -1 ? argv[(index += 1)] : token.slice(equals + 1)
      if (value === undefined) die(`option --${name} requires a value`)
      args[name] = value
    } else if (booleanFlags.has(name)) {
      if (equals !== -1) die(`option --${name} does not take a value`)
      args[name] = true
    } else {
      die(`unknown option --${name}; see --help`)
    }
  }
  if (args.help || args.h) return args
  if (args['check-only'] && args.deploy) die('--check-only cannot be combined with --deploy')
  if (args.activate && !args.deploy) die('--activate requires --deploy')
  if (args.deploy && (!args.server || !args['token-file'])) die('--deploy requires --server and --token-file')
  if ((args.server || args['token-file']) && !args.deploy) die('--server and --token-file require --deploy')
  return args
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

// --- semver subset (matches the plugin-tooling range grammar) -------------------

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

function parseSemVer(input) {
  if (typeof input !== 'string') return null
  const match = SEMVER_RE.exec(input.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [],
    raw: input.trim(),
  }
}

function compareSemVer(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (index >= a.prerelease.length) return -1
    if (index >= b.prerelease.length) return 1
    const left = a.prerelease[index]
    const right = b.prerelease[index]
    if (left === right) continue
    const leftNum = typeof left === 'number'
    const rightNum = typeof right === 'number'
    if (leftNum && rightNum) return left - right
    if (leftNum) return -1
    if (rightNum) return 1
    return left < right ? -1 : 1
  }
  return 0
}

const PARTIAL_RE = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9a-zA-Z.-]+))?(?:\+[0-9a-zA-Z.-]+)?$/

function parsePartial(text) {
  const input = text.trim()
  if (input === '' || input === '*' || input === 'x' || input === 'X') return { major: null, minor: null, patch: null, prerelease: [] }
  const match = PARTIAL_RE.exec(input)
  if (!match) return null
  const part = (value, index) => {
    if (value === undefined) return undefined
    if (value === 'x' || value === 'X' || value === '*') return null
    if (index > 0 && match[index] === undefined) return undefined
    return Number(value)
  }
  const major = part(match[1], 0)
  if (major === null || major === undefined || Number.isNaN(major)) return { major: null, minor: null, patch: null, prerelease: [] }
  const minor = part(match[2], 1)
  const patch = part(match[3], 2)
  const prerelease = match[4] ? match[4].split('.').map((item) => (/^\d+$/.test(item) ? Number(item) : item)) : []
  return { major, minor: minor === undefined ? null : minor, patch: patch === undefined ? null : patch, prerelease }
}

function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease, raw: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}` }
}

function fullVersion(partial) {
  return makeVersion(partial.major ?? 0, partial.minor ?? 0, partial.patch ?? 0, partial.prerelease)
}

function expandToken(token) {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(token.trim())
  if (!match) return null
  const op = match[1] ?? ''
  const operand = (match[2] ?? '').trim()
  if (operand === '') return null
  const partial = parsePartial(operand)
  if (!partial) return null
  const { major, minor, patch, prerelease } = partial
  if (major === null) return []
  if (op === '^') {
    const lower = fullVersion(partial)
    let upper
    if (major > 0) upper = makeVersion(major + 1, 0, 0)
    else if (minor === null) upper = makeVersion(1, 0, 0)
    else if (minor > 0) upper = makeVersion(0, minor + 1, 0)
    else if (patch === null) upper = makeVersion(0, 1, 0)
    else upper = makeVersion(0, 0, patch + 1)
    return [{ op: '>=', version: lower }, { op: '<', version: upper }]
  }
  if (op === '~') {
    const lower = fullVersion(partial)
    const upper = minor === null ? makeVersion(major + 1, 0, 0) : makeVersion(major, minor + 1, 0)
    return [{ op: '>=', version: lower }, { op: '<', version: upper }]
  }
  const xMinor = minor === null
  const xPatch = patch === null
  if (op === '' || op === '=') {
    if (xMinor) return [{ op: '>=', version: makeVersion(major, 0, 0) }, { op: '<', version: makeVersion(major + 1, 0, 0) }]
    if (xPatch) return [{ op: '>=', version: makeVersion(major, minor, 0) }, { op: '<', version: makeVersion(major, minor + 1, 0) }]
    return [{ op: '=', version: fullVersion(partial) }]
  }
  if (op === '>=') return [{ op: '>=', version: fullVersion(partial) }]
  if (op === '<') return [{ op: '<', version: makeVersion(major, minor ?? 0, patch ?? 0, prerelease) }]
  if (op === '<=') {
    if (xMinor) return [{ op: '<', version: makeVersion(major + 1, 0, 0) }]
    if (xPatch) return [{ op: '<', version: makeVersion(major, minor + 1, 0) }]
    return [{ op: '<=', version: fullVersion(partial) }]
  }
  if (op === '>') {
    if (xMinor) return [{ op: '>=', version: makeVersion(major + 1, 0, 0) }]
    if (xPatch) return [{ op: '>=', version: makeVersion(major, minor + 1, 0) }]
    return [{ op: '>', version: fullVersion(partial) }]
  }
  return null
}

function parseRange(range) {
  if (typeof range !== 'string') return null
  const raw = range.trim()
  if (raw === '') return null
  const sets = []
  for (const alternative of raw.split('||')) {
    const text = alternative.trim()
    if (text === '') return null
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
    let comparators = []
    if (hyphen) {
      const lower = parsePartial(hyphen[1])
      const upper = parsePartial(hyphen[2])
      if (!lower || !upper) return null
      comparators.push({ op: '>=', version: fullVersion(lower) })
      if (upper.major !== null) {
        if (upper.minor === null) comparators.push({ op: '<', version: makeVersion(upper.major + 1, 0, 0) })
        else if (upper.patch === null) comparators.push({ op: '<', version: makeVersion(upper.major, upper.minor + 1, 0) })
        else comparators.push({ op: '<=', version: fullVersion(upper) })
      }
    } else {
      const normalized = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
      const tokens = normalized.split(/\s+/).filter(Boolean)
      if (tokens.length === 0) return null
      for (const token of tokens) {
        const expanded = expandToken(token)
        if (!expanded) return null
        comparators = comparators.concat(expanded)
      }
    }
    sets.push(comparators)
  }
  return { raw, sets }
}

function testComparator(version, comparator) {
  const result = compareSemVer(version, comparator.version)
  switch (comparator.op) {
    case '>': return result > 0
    case '>=': return result >= 0
    case '<': return result < 0
    case '<=': return result <= 0
    case '=': return result === 0
    default: return false
  }
}

function satisfies(version, range) {
  const parsedVersion = parseSemVer(version)
  const parsedRange = parseRange(range)
  if (!parsedVersion || !parsedRange) return false
  return parsedRange.sets.some((set) => {
    if (!set.every((comparator) => testComparator(parsedVersion, comparator))) return false
    if (parsedVersion.prerelease.length === 0) return true
    return set.some(
      (comparator) =>
        comparator.version.prerelease.length > 0 &&
        comparator.version.major === parsedVersion.major &&
        comparator.version.minor === parsedVersion.minor &&
        comparator.version.patch === parsedVersion.patch,
    )
  })
}

function isValidRange(range) {
  return parseRange(range) !== null
}

// --- manifest / README validation ------------------------------------------

function issue(level, code, message) {
  return { level, code, message }
}

function resolveRootExportTarget(exportsField) {
  const pick = (value) => {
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

function isSafeRelativeTarget(target) {
  if (typeof target !== 'string' || target.trim() === '') return false
  if (target.includes('\\') || target.includes('\0') || target.includes('\\')) return false
  const normalized = target.replace(/^\.\//, '')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false
  const segments = normalized.split('/')
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

function normalizeTarget(target) {
  return target.replace(/^\.\//, '')
}

function validateManifest(manifest, options = {}) {
  const issues = []
  const error = (code, message) => issues.push(issue('error', code, message))
  const warning = (code, message) => issues.push(issue('warning', code, message))
  if (!isPlainObject(manifest)) {
    error('invalid-manifest', 'package.json must be a JSON object')
    return issues
  }
  if (typeof manifest.name !== 'string' || !PACKAGE_NAME_RE.test(manifest.name) || manifest.name.length > 214) {
    error('invalid-name', 'name must be a lowercase npm package name (scoped names allowed)')
  }
  const version = parseSemVer(manifest.version)
  if (!version) error('invalid-version', `version must be valid semver (got ${JSON.stringify(manifest.version)})`)
  if (manifest.type !== 'module') error('module-type-required', 'type must be "module" (ESM plugin package)')

  const exportTarget = resolveRootExportTarget(manifest.exports)
  if (!exportTarget) {
    error('invalid-exports', 'exports must declare a "." root entry (for example { ".": "./dist/index.js" })')
  } else if (!isSafeRelativeTarget(exportTarget) || !exportTarget.startsWith('./')) {
    error('invalid-exports', `exports root target must be a safe "./" relative path (got ${JSON.stringify(exportTarget)})`)
  } else if (!/\.(?:m?js)$/.test(exportTarget)) {
    error('invalid-exports', `exports root target must be a .js or .mjs file (got ${exportTarget})`)
  }
  if (manifest.main !== undefined) {
    if (typeof manifest.main !== 'string' || !isSafeRelativeTarget(manifest.main)) {
      error('invalid-main', `main must be a safe relative path inside the package (got ${JSON.stringify(manifest.main)})`)
    }
  }
  if (manifest.files !== undefined && (!Array.isArray(manifest.files) || manifest.files.some((item) => typeof item !== 'string' || item.trim() === ''))) {
    error('invalid-files-field', 'files must be an array of non-empty relative paths')
  }

  const engines = isPlainObject(manifest.engines) ? manifest.engines : null
  const range = engines?.epscheduler
  if (typeof range !== 'string' || range.trim() === '') {
    error('engines-missing', 'engines.epscheduler is required (for example ">=1.0.0 <2")')
  } else if (!isValidRange(range)) {
    error('engines-invalid', `engines.epscheduler is not a valid semver range: ${range}`)
  } else if (options.engineVersion !== undefined) {
    if (!satisfies(options.engineVersion, range)) {
      error('incompatible-engine', `host version ${options.engineVersion} does not satisfy engines.epscheduler ${range}`)
    }
  }

  const eps = manifest.epscheduler
  if (!isPlainObject(eps)) {
    error('invalid-epscheduler-section', 'package.json is missing the epscheduler metadata object')
  } else {
    if (eps.apiVersion !== PLUGIN_API_VERSION) {
      error('unsupported-api-version', `epscheduler.apiVersion must be ${PLUGIN_API_VERSION} (got ${JSON.stringify(eps.apiVersion)})`)
    }
    if (typeof eps.displayName !== 'string' || eps.displayName.trim() === '') {
      error('invalid-display-name', 'epscheduler.displayName must be a non-empty string')
    }
    if (typeof eps.description !== 'string') {
      error('invalid-description', 'epscheduler.description must be a string')
    } else if (eps.description.trim() === '') {
      warning('empty-description', 'epscheduler.description is empty')
    }
    if (!Array.isArray(eps.permissions) || eps.permissions.some((item) => typeof item !== 'string' || item.trim() === '')) {
      error('invalid-permissions', 'epscheduler.permissions must be an array of non-empty strings (may be empty)')
    }
    if (!Array.isArray(eps.nodes)) {
      error('invalid-nodes', 'epscheduler.nodes must be a non-empty array of { code, displayName }')
    } else if (eps.nodes.length === 0) {
      error('empty-nodes', 'epscheduler.nodes must not be empty')
    } else {
      const seen = new Set()
      eps.nodes.forEach((node, index) => {
        const field = `epscheduler.nodes[${index}]`
        if (!isPlainObject(node)) {
          error('invalid-nodes', `${field} must be a { code, displayName } object`)
          return
        }
        if (typeof node.code !== 'string' || node.code.length === 0 || node.code.length > 128 || !NODE_CODE_RE.test(node.code)) {
          error('invalid-node-code', `${field}.code must start with a letter or digit and contain only letters, digits, ".", "_" and "-"`)
        } else if (seen.has(node.code)) {
          error('duplicate-node-code', `duplicate node code "${node.code}"`)
        } else {
          seen.add(node.code)
        }
        if (typeof node.displayName !== 'string' || node.displayName.trim() === '') {
          error('invalid-node-display-name', `${field}.displayName must be a non-empty string`)
        }
      })
    }
  }

  const scripts = isPlainObject(manifest.scripts) ? manifest.scripts : {}
  for (const name of FORBIDDEN_SCRIPTS) {
    if (typeof scripts[name] === 'string' && scripts[name].trim() !== '') {
      error('lifecycle-script', `install-time lifecycle script scripts.${name} is forbidden; build before packing and ship dist in the tarball`)
    }
  }
  for (const field of ['dependencies', 'optionalDependencies']) {
    const deps = manifest[field]
    if (isPlainObject(deps) && Object.keys(deps).length > 0) {
      error('runtime-dependencies', `${field} must be empty: bundle runtime dependencies into dist; the tarball must be self-contained`)
    }
  }
  if (isPlainObject(manifest.peerDependencies) && Object.keys(manifest.peerDependencies).length > 0) {
    warning('peer-dependencies', 'peerDependencies are not installed by the host; ensure runtime code is bundled')
  }
  return issues
}

function checkReadmeVersion(text, label, version, issues) {
  const patterns = [
    /(?:version|版本)\s*[:：=]?\s*[`"']?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
    /--release(?:=|\s+)[`"']?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gi,
    /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz\b/gi,
  ]
  const found = new Set()
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) found.add(match[1])
  }
  if (found.size === 0) {
    issues.push(issue('error', 'readme-version-missing', `${label} does not declare the plugin version (expected ${version})`))
    return
  }
  const mismatched = [...found].filter((item) => item !== version).sort()
  if (mismatched.length > 0) {
    issues.push(
      issue(
        'error',
        'readme-version-mismatch',
        `${label} declares version ${mismatched.join(', ')} but package.json version is ${version}`,
      ),
    )
  }
}

function validatePackage(packageDir, options = {}) {
  const issues = []
  const manifestPath = join(packageDir, 'package.json')
  let manifestStats
  try {
    manifestStats = lstatSync(manifestPath)
  } catch {
    die(`package.json not found in ${packageDir}`)
  }
  if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) die('package.json must be a regular file (not a symlink)')
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    die(`cannot parse ${manifestPath}: ${error.message}`)
  }
  issues.push(...validateManifest(manifest, options))

  const version = typeof manifest?.version === 'string' ? manifest.version : ''
  const readmePath = join(packageDir, 'README.md')
  if (!existsSync(readmePath)) {
    issues.push(issue('error', 'readme-missing', 'README.md is required in the package directory'))
  } else {
    const stats = lstatSync(readmePath)
    if (stats.isSymbolicLink() || !stats.isFile()) issues.push(issue('error', 'invalid-readme', 'README.md must be a regular file'))
    else if (version) checkReadmeVersion(readFileSync(readmePath, 'utf8'), 'README.md', version, issues)
  }
  const zhReadmePath = join(packageDir, 'README.zh-CN.md')
  if (existsSync(zhReadmePath)) {
    const stats = lstatSync(zhReadmePath)
    if (stats.isSymbolicLink() || !stats.isFile()) issues.push(issue('error', 'invalid-readme', 'README.zh-CN.md must be a regular file'))
    else if (version) checkReadmeVersion(readFileSync(zhReadmePath, 'utf8'), 'README.zh-CN.md', version, issues)
  }

  if (isPlainObject(manifest)) {
    const eps = isPlainObject(manifest.epscheduler) ? manifest.epscheduler : null
    if (eps) {
      const exportTarget = resolveRootExportTarget(manifest.exports)
      if (exportTarget && isSafeRelativeTarget(exportTarget) && exportTarget.startsWith('./')) {
        checkTargetExists(packageDir, normalizeTarget(exportTarget), 'exports', issues)
      }
      if (typeof manifest.main === 'string' && isSafeRelativeTarget(manifest.main)) {
        checkTargetExists(packageDir, normalizeTarget(manifest.main), 'main', issues)
      }
    }
  }
  return { manifest, issues }
}

function checkTargetExists(packageDir, target, field, issues) {
  const absolute = resolve(packageDir, target)
  const root = resolve(packageDir)
  if (absolute !== root && !absolute.startsWith(root + sep)) {
    issues.push(issue('error', `invalid-${field}`, `${field} target escapes the package directory: ${target}`))
    return
  }
  if (!existsSync(absolute)) {
    issues.push(issue('error', `missing-${field}-target`, `${field} target does not exist: ${target}`))
    return
  }
  const stats = lstatSync(absolute)
  if (stats.isSymbolicLink() || !stats.isFile()) {
    issues.push(issue('error', `invalid-${field}-target`, `${field} target must be a regular file: ${target}`))
  }
}

// --- file collection / deterministic tarball -------------------------------

const GLOB_SPECIAL_RE = /[.+^${}()|[\]\\]/g

function globToRegExp(pattern) {
  const body = pattern
    .split('/')
    .map((segment) => {
      if (segment === '**') return '(?:.*)'
      return segment.replace(GLOB_SPECIAL_RE, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    })
    .join('/')
  return new RegExp(`^${body}$`)
}

function buildMatcher(filesField) {
  const matchers = []
  const explicit = filesField !== undefined
  for (const rawPattern of filesField ?? []) {
    if (typeof rawPattern !== 'string') continue
    if (rawPattern.includes('\\') || rawPattern.startsWith('/') || /^[A-Za-z]:/.test(rawPattern)) {
      die(`package.json files entry must be a safe relative path: ${rawPattern}`)
    }
    let pattern = rawPattern.replace(/^\.\//, '').replace(/\/+$/, '')
    if (pattern === '' || pattern === '.') continue
    if (pattern.split('/').includes('..')) die(`package.json files entry must not contain "..": ${rawPattern}`)
    if (!/[*?]/.test(pattern)) matchers.push({ literal: pattern })
    else matchers.push({ regex: globToRegExp(pattern) })
  }
  const match = (relativePath) => {
    const segments = relativePath.split('/')
    const candidates = segments.map((_, index) => segments.slice(0, index + 1).join('/'))
    return matchers.some((matcher) => {
      if (matcher.literal !== undefined) {
        return relativePath === matcher.literal || relativePath.startsWith(`${matcher.literal}/`)
      }
      return candidates.some((candidate) => matcher.regex.test(candidate))
    })
  }
  return { explicit, match, matchers }
}

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*\x00-\x1f]/

function checkTarPath(relativePath) {
  const full = `package/${relativePath}`
  if (Buffer.byteLength(full, 'utf8') > LIMITS.maxPathBytes) return `path exceeds ${LIMITS.maxPathBytes} bytes: ${relativePath}`
  if (relativePath.includes('\\') || relativePath.includes('\0')) return `path contains a backslash or NUL: ${relativePath}`
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return `absolute path is not allowed: ${relativePath}`
  for (const segment of relativePath.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return `path contains illegal segment "${segment}": ${relativePath}`
    if (WINDOWS_INVALID_CHARS_RE.test(segment)) return `path contains cross-platform unsafe characters: ${relativePath}`
    if (segment.endsWith('.') || segment.endsWith(' ')) return `path segment ends with a dot or space: ${relativePath}`
    if (WINDOWS_RESERVED_RE.test(segment)) return `path uses a Windows reserved device name: ${relativePath}`
  }
  return null
}

function scanPackage(root, excludedDir) {
  const found = []
  const walk = (relativeDir) => {
    const absoluteDir = relativeDir === '' ? root : join(root, relativeDir)
    let names
    try {
      names = readdirSync(absoluteDir).sort()
    } catch (error) {
      die(`cannot read package directory ${absoluteDir}: ${error.message}`)
    }
    for (const name of names) {
      const relativePath = relativeDir === '' ? name : `${relativeDir}/${name}`
      const absolutePath = join(root, relativePath)
      if (excludedDir && (absolutePath === excludedDir || absolutePath.startsWith(excludedDir + sep))) continue
      const stats = lstatSync(absolutePath)
      if (stats.isSymbolicLink()) {
        found.push({ relativePath, kind: 'symlink' })
      } else if (stats.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        walk(relativePath)
      } else if (stats.isFile()) {
        found.push({ relativePath, kind: 'file', mode: (stats.mode & 0o111) !== 0 ? 0o755 : 0o644 })
      }
    }
  }
  walk('')
  return found
}

function collectPackageFiles(packageDir, manifest, outDir) {
  const root = resolve(packageDir)
  const excludedDir = outDir && (resolve(outDir) === root || resolve(outDir).startsWith(root + sep)) ? resolve(outDir) : null
  const filesField = Array.isArray(manifest.files) ? manifest.files : undefined
  const { explicit, match, matchers } = buildMatcher(filesField)
  const issues = []
  const warnings = []
  for (const matcher of matchers) {
    if (matcher.literal !== undefined && !existsSync(join(root, matcher.literal))) {
      warnings.push(issue('warning', 'files-entry-missing', `files entry does not exist: ${matcher.literal}`))
    }
  }
  const scanned = scanPackage(root, excludedDir)
  const collected = []
  let totalBytes = 0
  for (const item of scanned) {
    if (item.kind !== 'file' && item.kind !== 'symlink') continue
    const isRootMetadata =
      !item.relativePath.includes('/') &&
      (item.relativePath === 'package.json' || ALWAYS_INCLUDED_ROOT_FILES.test(item.relativePath))
    const included = item.relativePath === 'package.json' || isRootMetadata || match(item.relativePath)
    if (!included) continue
    if (item.kind === 'symlink') {
      issues.push(issue('error', 'symlink-in-package', `symlinks are not allowed in the release package: ${item.relativePath}`))
      continue
    }
    if (!explicit && item.relativePath.endsWith('.tgz')) continue
    const pathError = checkTarPath(item.relativePath)
    if (pathError) {
      issues.push(issue('error', 'invalid-file-name', pathError))
      continue
    }
    const absolutePath = join(root, item.relativePath)
    const data = readFileSync(absolutePath)
    if (data.length > LIMITS.maxFileBytes) {
      issues.push(issue('error', 'file-too-large', `file ${item.relativePath} exceeds ${LIMITS.maxFileBytes} bytes`))
      continue
    }
    totalBytes += data.length
    if (totalBytes > LIMITS.maxTotalBytes) {
      issues.push(issue('error', 'package-too-large', `package files exceed ${LIMITS.maxTotalBytes} bytes total`))
      break
    }
    collected.push({ relativePath: item.relativePath, data, mode: item.mode })
  }
  if (collected.length > LIMITS.maxEntries) {
    issues.push(issue('error', 'too-many-entries', `package has ${collected.length} files, limit is ${LIMITS.maxEntries}`))
  }
  collected.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
  return { files: collected, issues, warnings }
}

// --- tar / gzip writer ------------------------------------------------------

const TAR_BLOCK_SIZE = 512

function writeOctal(buffer, offset, length, value) {
  if (!Number.isSafeInteger(value) || value < 0) die(`tar field value must be a non-negative integer: ${value}`)
  const octal = value.toString(8)
  if (octal.length > length - 1) die(`tar field overflow: ${value} does not fit in ${length} bytes`)
  buffer.write(octal.padStart(length - 1, '0'), offset, length - 1, 'ascii')
  buffer[offset + length - 1] = 0
}

function writeString(buffer, offset, length, value) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) die(`tar field overflow: "${value}" does not fit in ${length} bytes`)
  bytes.copy(buffer, offset)
}

function splitTarPath(path) {
  if (Buffer.byteLength(path, 'utf8') <= 100) return { name: path, prefix: '' }
  for (let index = path.length - 1; index > 0; index -= 1) {
    if (path[index] !== '/') continue
    const prefix = path.slice(0, index)
    const name = path.slice(index + 1)
    if (!name) continue
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) return { name, prefix }
  }
  die(`tar path is too long to encode in ustar: ${path}`)
}

function createTarHeader(entry) {
  const header = Buffer.alloc(TAR_BLOCK_SIZE)
  const { name, prefix } = splitTarPath(entry.path)
  writeString(header, 0, 100, name)
  writeOctal(header, 100, 8, entry.mode)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, entry.data.length)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header[156] = '0'.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  writeString(header, 345, 155, prefix)
  let checksum = 0
  for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) checksum += header[index]
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

/** Build a deterministic uncompressed ustar archive: sorted paths, mtime=0, uid=gid=0. */
function createTar(files) {
  const chunks = []
  for (const file of files) {
    const data = file.data
    const header = createTarHeader({ path: `package/${file.relativePath}`, mode: file.mode, data })
    chunks.push(header)
    if (data.length > 0) {
      chunks.push(data)
      const padding = (TAR_BLOCK_SIZE - (data.length % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2))
  return Buffer.concat(chunks)
}

function createDeterministicTarball(files) {
  const tar = createTar(files)
  const gzip = gzipSync(tar, { level: 9 })
  // Normalize gzip header fields: MTIME=0, XFL=0, OS=255 so builds do not depend on clock or platform.
  gzip[4] = 0
  gzip[5] = 0
  gzip[6] = 0
  gzip[7] = 0
  gzip[8] = 0
  gzip[9] = 255
  return gzip
}

function tarballFileName(name, version) {
  const base = name.replace(/^@/, '').replace(/\//g, '-')
  return `${base}-${version}.tgz`
}

function sanitizeSegment(name) {
  return name.replace(/^@/, '').replace(/\//g, '-').replace(/[^A-Za-z0-9._-]/g, '_')
}

// --- git / release output ---------------------------------------------------

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch (error) {
    const stderr = String(error.stderr ?? '').trim()
    die(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`)
  }
}

function resolveThroughExistingParent(target) {
  let current = resolve(target)
  const tail = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    tail.unshift(basename(current))
    current = parent
  }
  let real
  try {
    real = realpathSync.native(current)
  } catch {
    real = current
  }
  return tail.length > 0 ? join(real, ...tail) : real
}

/** Canonical repo-relative path in git's forward-slash form. */
function toGitPath(repoRoot, target) {
  const rel = relative(repoRoot, target)
  return rel === '' ? '.' : rel.split(sep).join('/')
}

/** Whether target lives strictly inside repoRoot (paths must already be canonical). */
function isInsideRoot(repoRoot, target) {
  const rel = relative(repoRoot, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function resolveGitState(packageDir, allowDirty, outDir) {
  let repoRoot
  try {
    // `.native` resolves Windows 8.3 short names/casing so relative() below yields a valid git pathspec.
    repoRoot = realpathSync.native(resolve(git(packageDir, ['rev-parse', '--show-toplevel']).trim()))
  } catch {
    die(`${packageDir} is not inside a git repository; commit the package or pass a valid --package directory`)
  }
  const commit = git(repoRoot, ['rev-parse', 'HEAD']).trim().toLowerCase()
  if (!HEX40_RE.test(commit)) die(`git HEAD is not a 40-character commit SHA: ${JSON.stringify(commit)}`)
  if (!allowDirty) {
    const packageAbs = realpathSync.native(resolve(packageDir))
    const pathspecs = [toGitPath(repoRoot, packageAbs)]
    if (outDir) {
      const outAbs = resolveThroughExistingParent(outDir)
      if (isInsideRoot(repoRoot, outAbs)) {
        pathspecs.push(`:(exclude)${toGitPath(repoRoot, outAbs)}`)
      }
    }
    let scriptPath
    try {
      scriptPath = realpathSync.native(resolve(SCRIPT_PATH))
    } catch {
      scriptPath = resolve(SCRIPT_PATH)
    }
    if (isInsideRoot(repoRoot, scriptPath)) {
      const scriptRel = toGitPath(repoRoot, scriptPath)
      if (!pathspecs.includes(scriptRel)) pathspecs.push(scriptRel)
    }
    const status = git(repoRoot, ['status', '--porcelain', '--untracked-files=all', '--', ...pathspecs]).trim()
    if (status !== '') {
      const lines = status.split(/\r?\n/).filter(Boolean)
      const shown = lines.slice(0, 10).map((line) => `  ${line}`).join('\n')
      const more = lines.length > 10 ? `\n  ... and ${lines.length - 10} more` : ''
      die(
        `release paths are not clean (only the package directory and this script are checked):\n${shown}${more}\n` +
          'Commit or stash these changes, exclude generated output, or pass --allow-dirty explicitly.',
      )
    }
  }
  return { repoRoot, commit }
}

function assertIncluded(files, target, field) {
  const normalized = normalizeTarget(target)
  return files.some((file) => file.relativePath === normalized)
}

function buildIndex(manifest, release, commit, tarball, sha256, fileName) {
  const eps = manifest.epscheduler
  return {
    format: 1,
    release,
    commit,
    plugins: [
      {
        name: manifest.name,
        version: manifest.version,
        displayName: eps.displayName,
        description: eps.description,
        tarball: fileName,
        sha256,
        engines: { epscheduler: manifest.engines.epscheduler },
        apiVersion: eps.apiVersion,
        permissions: [...eps.permissions],
        nodes: eps.nodes.map((node) => ({ code: node.code, displayName: node.displayName })),
      },
    ],
  }
}

// --- deployment -------------------------------------------------------------

function normalizeNodes(nodes) {
  return (Array.isArray(nodes) ? nodes : [])
    .map((node) => ({ code: String(node?.code ?? ''), displayName: String(node?.displayName ?? '') }))
    .sort((a, b) => {
      if (a.code !== b.code) return a.code < b.code ? -1 : 1
      if (a.displayName !== b.displayName) return a.displayName < b.displayName ? -1 : 1
      return 0
    })
}

function sameNodes(left, right) {
  const a = normalizeNodes(left)
  const b = normalizeNodes(right)
  return a.length === b.length && a.every((node, index) => node.code === b[index].code && node.displayName === b[index].displayName)
}

async function deployBundle(options) {
  const { server, tokenFile, bundleDir, index } = options
  const entry = index.plugins[0]
  const { name, version, sha256 } = entry
  const localCommit = index.commit.toLowerCase()

  let token
  try {
    token = readFileSync(resolve(tokenFile), 'utf8').trim()
  } catch (error) {
    die(`cannot read token file ${resolve(tokenFile)}: ${error.code ?? error.message}`)
  }
  if (token === '') die(`token file ${resolve(tokenFile)} is empty`)
  const sanitize = (value) => String(value).split(token).join('[REDACTED]')

  const base = String(server).replace(/\/+$/, '')
  let url
  try {
    url = new URL(base)
  } catch {
    die(`invalid --server URL: ${server}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') die('--server must use http:// or https://')
  if (url.username || url.password) die('--server must not embed credentials; use --token-file')
  if (url.search || url.hash) die('--server must not include a query string or fragment')

  const log = options.json ? () => {} : (line) => process.stdout.write(`${line}\n`)

  async function request(method, path, body) {
    let response
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      })
    } catch (error) {
      die(sanitize(`${method} ${path} request failed: ${error?.message ?? error}`))
    }
    let text = ''
    try {
      text = await response.text()
    } catch (error) {
      die(sanitize(`${method} ${path} response read failed: ${error?.message ?? error}`))
    }
    let data = null
    if (text.trim() !== '') {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    if (response.status >= 300 && response.status < 400) {
      die(`${method} ${path} failed: HTTP ${response.status} redirect refused`)
    }
    if (!response.ok) {
      const errorObject = isPlainObject(data?.error) ? data.error : null
      const code = typeof errorObject?.code === 'string' ? errorObject.code : ''
      const message =
        typeof errorObject?.message === 'string'
          ? errorObject.message
          : typeof data?.error === 'string'
            ? data.error
            : text.slice(0, 300)
      die(sanitize(`${method} ${path} failed: HTTP ${response.status}${code ? ` ${code}` : ''}${message ? `: ${message.slice(0, 500)}` : ''}`))
    }
    return data
  }

  async function getPluginItem() {
    const data = await request('GET', '/api/plugins')
    if (!isPlainObject(data) || !Array.isArray(data.items)) die('GET /api/plugins returned an unexpected payload (expected { items: [...] })')
    return data.items.find((item) => isPlainObject(item) && item.name === name) ?? null
  }

  function verifyActiveItem(item) {
    if (!item) die(`plugin "${name}" is not installed after deployment`)
    if (!Array.isArray(item.installedVersions) || !item.installedVersions.includes(version)) {
      die(`installedVersions does not include ${version} (got ${JSON.stringify(item.installedVersions ?? null)})`)
    }
    if (item.activeVersion !== version) {
      die(`activeVersion is ${JSON.stringify(item.activeVersion ?? null)}, expected ${version}`)
    }
    if (item.enabled !== true || item.status !== 'active') {
      die(`plugin is not active after activation (enabled=${JSON.stringify(item.enabled)}, status=${JSON.stringify(item.status)})`)
    }
    if (!sameNodes(item.nodes, entry.nodes)) {
      die(`active node catalog does not match package.json (expected ${JSON.stringify(entry.nodes)}, got ${JSON.stringify(item.nodes)})`)
    }
  }

  log(`deploy: resolve-bundle ${bundleDir}`)
  const resolved = await request('POST', '/api/plugins/resolve-bundle', { path: bundleDir })
  if (!isPlainObject(resolved) || !isPlainObject(resolved.release) || !Array.isArray(resolved.plugins)) {
    die('resolve-bundle returned an unexpected payload')
  }
  const resolvedCommit = String(resolved.release.commit ?? '').toLowerCase()
  if (resolvedCommit !== localCommit) {
    die(`resolve-bundle commit mismatch: bundle index ${localCommit}, server returned ${JSON.stringify(resolved.release.commit ?? null)}`)
  }
  if (resolved.release.tag !== undefined && resolved.release.tag !== index.release) {
    die(`resolve-bundle release mismatch: bundle index ${JSON.stringify(index.release)}, server returned ${JSON.stringify(resolved.release.tag)}`)
  }
  const candidate = resolved.plugins.find((item) => isPlainObject(item) && item.name === name)
  if (!candidate) {
    const available = resolved.plugins.map((item) => item?.name).filter(Boolean).join(', ') || 'none'
    die(`resolve-bundle did not return package "${name}" (available: ${available})`)
  }
  if (candidate.version !== version) die(`resolve-bundle version mismatch: expected ${version}, got ${JSON.stringify(candidate.version ?? null)}`)
  if (String(candidate.sha256 ?? '').toLowerCase() !== sha256.toLowerCase()) {
    die(`resolve-bundle sha256 mismatch: expected ${sha256}, got ${JSON.stringify(candidate.sha256 ?? null)}`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/.test(String(candidate.tarball ?? ''))) {
    die(`resolve-bundle returned an unsafe tarball name: ${JSON.stringify(candidate.tarball ?? null)}`)
  }
  if (!sameNodes(candidate.nodes, entry.nodes)) {
    die('resolve-bundle node catalog does not match package.json')
  }
  log(`deploy: resolve-bundle ok (${name}@${version}, sha256 ${sha256}, commit ${localCommit})`)

  const beforeItem = await getPluginItem()
  const prevActive = typeof beforeItem?.activeVersion === 'string' ? beforeItem.activeVersion : null
  const prevEnabled = beforeItem?.enabled === true
  const prevStatus = typeof beforeItem?.status === 'string' ? beforeItem.status : null
  let stateMayHaveChanged = false

  async function restorePrevious() {
    let current
    try {
      current = await getPluginItem()
    } catch (error) {
      return `could not inspect current state: ${sanitize(error.message)}`
    }
    const currentActive = typeof current?.activeVersion === 'string' ? current.activeVersion : null
    if (prevActive) {
      if (
        currentActive === prevActive &&
        (current?.enabled === true) === prevEnabled &&
        (prevStatus === null || current?.status === prevStatus)
      ) {
        return `previous active ${name}@${prevActive} unchanged`
      }
      try {
        await request('POST', '/api/plugins/rollback', { name, version: prevActive })
      } catch (error) {
        let after = null
        try {
          after = await getPluginItem()
        } catch {
          /* state unknown */
        }
        if (after?.activeVersion === prevActive && after?.enabled === true && after?.status === 'active') {
          return `previous active ${name}@${prevActive} restored by server`
        }
        return `FAILED to restore previous active ${name}@${prevActive}: ${sanitize(error.message)}`
      }
      let after = null
      try {
        after = await getPluginItem()
      } catch (error) {
        return `rollback to previous active ${name}@${prevActive} was sent but could not be verified: ${sanitize(error.message)}`
      }
      if (after?.activeVersion === prevActive && after?.enabled === true && after?.status === 'active') {
        return `restored previous active ${name}@${prevActive}`
      }
      return `FAILED to restore previous active ${name}@${prevActive}: activeVersion is ${JSON.stringify(after?.activeVersion ?? null)}`
    }
    if (currentActive === null && current?.enabled !== true) {
      return 'no previous active version; plugin remains inactive'
    }
    try {
      await request('POST', '/api/plugins/disable', { name })
    } catch (error) {
      return `no previous active version; FAILED to deactivate newly installed ${name}@${version}: ${sanitize(error.message)}`
    }
    let after = null
    try {
      after = await getPluginItem()
    } catch {
      /* state unknown */
    }
    if (after && (after.activeVersion === null || after.enabled === false)) {
      return `no previous active version; disabled ${name} (installed version ${version} remains on disk)`
    }
    return `no previous active version; FAILED to deactivate newly installed ${name}@${version}`
  }

  try {
    stateMayHaveChanged = true
    log(`deploy: install-bundle ${name}@${version}`)
    await request('POST', '/api/plugins/install-bundle', {
      path: bundleDir,
      package: name,
      confirm: true,
      expected: { commit: localCommit, sha256 },
    })
    log('deploy: install-bundle ok')

    let item = await getPluginItem()
    if (!item) die(`plugin "${name}" is not listed by GET /api/plugins after install`)
    if (!Array.isArray(item.installedVersions) || !item.installedVersions.includes(version)) {
      die(`installedVersions does not include ${version} after install (got ${JSON.stringify(item.installedVersions ?? null)})`)
    }

    if (options.activate) {
      if (item.activeVersion !== version || item.enabled !== true || item.status !== 'active') {
        log(`deploy: activate ${name}@${version} via rollback API`)
        await request('POST', '/api/plugins/rollback', { name, version })
        log('deploy: rollback activation ok')
      } else {
        log(`deploy: ${name}@${version} already active`)
      }
      item = await getPluginItem()
      verifyActiveItem(item)
      log(`deploy: verified activeVersion=${version} nodes=${entry.nodes.length}`)
      return {
        ok: true,
        name,
        version,
        previousActiveVersion: prevActive,
        activeVersion: item.activeVersion,
        installedVersions: item.installedVersions,
        sha256,
        commit: localCommit,
        release: index.release,
        nodes: entry.nodes,
        activated: true,
      }
    }

    log(`deploy: verified installed version ${version} (activeVersion=${item.activeVersion ?? 'null'})`)
    return {
      ok: true,
      name,
      version,
      previousActiveVersion: prevActive,
      activeVersion: item.activeVersion ?? null,
      installedVersions: item.installedVersions,
      sha256,
      commit: localCommit,
      release: index.release,
      nodes: entry.nodes,
      activated: false,
    }
  } catch (error) {
    const message = sanitize(error?.message ?? error)
    if (!stateMayHaveChanged) throw new ReleaseError(message)
    const rollbackNote = await restorePrevious().catch((rollbackError) => `FAILED to restore previous active: ${sanitize(rollbackError?.message ?? rollbackError)}`)
    throw new ReleaseError(`${message}\nrollback: ${rollbackNote}`)
  }
}

// --- main -------------------------------------------------------------------

async function run(argv) {
  const args = parseArgs(argv)
  if (args.help || args.h) {
    process.stdout.write(USAGE)
    return { ok: true, exitCode: 0, help: true }
  }
  const cwd = process.cwd()
  const packageDir = resolve(cwd, args.package ?? '.')
  let engineVersion
  if (args.engine !== undefined) {
    if (!parseSemVer(args.engine)) die(`--engine must be a valid semver version: ${args.engine}`)
    engineVersion = args.engine
  } else if (process.env.EPS_VERSION) {
    if (!parseSemVer(process.env.EPS_VERSION)) die(`EPS_VERSION must be a valid semver version: ${process.env.EPS_VERSION}`)
    engineVersion = process.env.EPS_VERSION
  }

  const validation = validatePackage(packageDir, { engineVersion })
  const manifest = validation.manifest
  const issues = validation.issues
  if (issues.some((item) => item.level === 'error')) {
    const lines = issues.map((item) => `${item.level} [${item.code}] ${item.message}`).join('\n')
    die(`package validation failed:\n${lines}`)
  }
  const eps = manifest.epscheduler
  const version = manifest.version
  const release = typeof args.release === 'string' ? args.release.trim() : version
  if (release === '') die('--release must not be empty')
  const outDir = resolve(cwd, args.out ?? join('dist-release', `${sanitizeSegment(manifest.name)}-${version}`))

  const collected = collectPackageFiles(packageDir, manifest, outDir)
  issues.push(...collected.issues, ...collected.warnings)
  if (collected.issues.some((item) => item.level === 'error')) {
    const lines = collected.issues.map((item) => `${item.level} [${item.code}] ${item.message}`).join('\n')
    die(`package file collection failed:\n${lines}`)
  }
  const exportTarget = resolveRootExportTarget(manifest.exports)
  if (exportTarget && !assertIncluded(collected.files, exportTarget, 'exports')) {
    die(`exports target "${exportTarget}" is not included by package.json files`)
  }
  if (typeof manifest.main === 'string' && !assertIncluded(collected.files, manifest.main, 'main')) {
    die(`main target "${manifest.main}" is not included by package.json files`)
  }
  if (!assertIncluded(collected.files, 'README.md', 'README')) die('README.md is not included in the package tarball')
  if (collected.files.some((file) => file.relativePath === 'package.json') === false) die('package.json is missing from the package tarball')

  const { commit } = resolveGitState(packageDir, args['allow-dirty'] === true, outDir)
  const fileName = tarballFileName(manifest.name, version)
  if (!SAFE_TARBALL_RE.test(fileName)) die(`derived tarball name is unsafe: ${fileName}`)
  const tarball = createDeterministicTarball(collected.files)
  const sha256 = sha256Hex(tarball)
  const index = buildIndex(manifest, release, commit, tarball, sha256, fileName)
  if (!HEX64_RE.test(sha256)) die('computed SHA-256 is invalid')

  const warnings = issues.filter((item) => item.level === 'warning')
  for (const warning of warnings) process.stderr.write(`warning [${warning.code}] ${warning.message}\n`)

  const summary = {
    ok: true,
    mode: args['check-only'] ? 'check-only' : 'build',
    packageDir,
    outDir,
    release,
    commit,
    name: manifest.name,
    version,
    tarball: fileName,
    sha256,
    files: collected.files.map((file) => file.relativePath),
    nodes: eps.nodes,
    indexFile: join(outDir, INDEX_FILE),
    written: false,
  }

  if (!args['check-only']) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, fileName), tarball)
    writeFileSync(join(outDir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`)
    summary.written = true
  }

  if (args.deploy) {
    const deployed = await deployBundle({
      server: args.server,
      tokenFile: args['token-file'],
      bundleDir: outDir,
      index,
      activate: args.activate === true,
      json: args.json === true,
    })
    summary.mode = 'deploy'
    summary.deploy = deployed
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } else if (args['check-only']) {
    process.stdout.write(
      `check-only ok: ${manifest.name}@${version} (${collected.files.length} files, release ${release}, commit ${commit}, sha256 ${sha256})\n`,
    )
  } else {
    process.stdout.write(
      `built ${manifest.name}@${version} -> ${join(outDir, fileName)} (${tarball.length} bytes, sha256 ${sha256})\n`,
    )
    process.stdout.write(`index ${join(outDir, INDEX_FILE)} (release ${release}, commit ${commit})\n`)
    if (args.deploy) {
      process.stdout.write(
        `deployed ${manifest.name}@${version} (activeVersion ${summary.deploy.activeVersion ?? 'null'}, installed ${summary.deploy.installedVersions.join(', ')})\n`,
      )
    }
  }
  return summary
}

async function main(argv = process.argv.slice(2)) {
  try {
    const result = await run(argv)
    if (result && result.help) return 0
    return 0
  } catch (error) {
    const message = error instanceof ReleaseError ? error.message : error?.stack ?? String(error)
    process.stderr.write(`error: ${message}\n`)
    return 1
  }
}

if (resolve(process.argv[1] ?? '') === resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code
  })
}

export {
  parseArgs,
  parseSemVer,
  isValidRange,
  satisfies,
  validateManifest,
  validatePackage,
  collectPackageFiles,
  createTar,
  createDeterministicTarball,
  tarballFileName,
  buildIndex,
  run,
  main,
}
