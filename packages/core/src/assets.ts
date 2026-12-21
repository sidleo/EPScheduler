import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Dirent,
  type Stats,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import type { Component, Context } from 'cordis'
import type { AssetsService, DbService } from '@epscheduler/sdk'
import { AppError } from './errors.js'
import { sha256Hex } from './util.js'

const CODE_ASSET_EXTENSIONS = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'])
const MAX_CODE_ASSET_BYTES = 512 * 1024
const MAX_CODE_ASSET_LIST_FILES = 2000
const MAX_CODE_ASSET_LIST_DEPTH = 12
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export interface CodeAssetReadResult {
  path: string
  content: string
  sha256: string
  bytes: number
}

export interface CodeAssetWriteResult {
  path: string
  sha256: string
  bytes: number
  created: boolean
}

export interface CodeAssetListEntry {
  path: string
  bytes: number
  modifiedAt: string
}

export interface CodeAssetListResult {
  items: CodeAssetListEntry[]
}

/** Deterministic Unicode code-point comparison (not locale-aware, not UTF-16 code-unit order). */
function compareCodePoints(a: string, b: string): number {
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!
    const cb = b.codePointAt(j)!
    if (ca !== cb) return ca < cb ? -1 : 1
    i += ca > 0xffff ? 2 : 1
    j += cb > 0xffff ? 2 : 1
  }
  return a.length - i - (b.length - j)
}

function invalidAssetPath(message: string): AppError {
  return new AppError(400, 'invalid_asset_path', message)
}

function assetNotFound(path: string): AppError {
  return new AppError(404, 'asset_not_found', `Asset "${path}" was not found under EPS_ASSETS_DIR`)
}

function assetTooLarge(path: string): AppError {
  return new AppError(413, 'asset_too_large', `Code asset "${path}" exceeds the ${MAX_CODE_ASSET_BYTES} byte limit`, {
    maxBytes: MAX_CODE_ASSET_BYTES,
  })
}

function isNameTooLong(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENAMETOOLONG'
}

function normalizeRoot(root: string): string {
  mkdirSync(root, { recursive: true })
  return realpathSync(root)
}

/**
 * Strict relative-POSIX path validation shared by code-asset APIs and legacy migration.
 * Rejects traversal, absolute/drive/`~` paths, backslashes, NUL/control chars, empty
 * segments, Windows reserved device names, trailing dots/spaces and overlong paths/segments.
 */
function normalizeRelativeAssetPath(relativePath: unknown): string {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw invalidAssetPath('Asset path must be a non-empty relative path')
  }
  const raw = relativePath.trim()
  if (raw.length > 240) throw invalidAssetPath('Asset path must not exceed 240 characters')
  if (raw.includes('\0')) throw invalidAssetPath('Asset path contains a NUL byte')
  if (raw.includes('\\')) throw invalidAssetPath('Asset path must use forward slashes')
  if (raw.startsWith('/') || isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
    throw invalidAssetPath('Asset path must be relative to EPS_ASSETS_DIR')
  }
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw invalidAssetPath('Asset path must not contain empty, "." or ".." segments')
    }
    if (Buffer.byteLength(segment, 'utf8') > 255) throw invalidAssetPath('Asset path segments must not exceed 255 bytes')
    if (/[\u0000-\u001f\u007f]/.test(segment)) throw invalidAssetPath('Asset path contains control characters')
    if (segment.includes(':')) throw invalidAssetPath('Asset path segments must not contain ":"')
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw invalidAssetPath('Asset path segments must not end with a dot or space')
    }
    const stem = segment.split('.')[0]!.trim()
    if (WINDOWS_RESERVED_NAME.test(stem)) {
      throw invalidAssetPath(`Asset path segment "${segment}" uses a reserved Windows name`)
    }
  }
  return segments.join('/')
}

/**
 * Safe resolution of operator-managed code/SQL/script assets under EPS_ASSETS_DIR.
 * Rejects absolute paths, `..`, backslashes, NUL bytes, symlink escapes and non-files.
 */
export class Assets implements AssetsService {
  readonly root: string
  /** True for the safe empty scope returned by forUser() when no real user identity exists. */
  private readonly unavailable: boolean

  constructor(root: string, unavailable = false) {
    this.unavailable = unavailable
    this.root = unavailable ? '' : normalizeRoot(root)
  }

  /**
   * Personal-scope Assets rooted at `<base>/users/<userId>/` (created on demand).
   * Undefined/invalid user ids return a safe unavailable scope that never points at the
   * legacy/global root: resolve/read/write/delete throw asset_owner_unavailable and list is empty.
   */
  forUser(userId?: number): Assets {
    if (this.unavailable) return new Assets('', true)
    if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) return new Assets('', true)
    try {
      const usersRoot = join(this.root, 'users')
      mkdirSync(usersRoot, { recursive: true })
      const expected = join(usersRoot, String(userId))
      const personalRoot = normalizeRoot(expected)
      // Never accept a symlinked/aliased user directory that resolves outside `<base>/users/<id>`.
      if (personalRoot !== expected || !(personalRoot.startsWith(this.root + sep))) return new Assets('', true)
      return new Assets(personalRoot)
    } catch {
      return new Assets('', true)
    }
  }

  private assertAvailable(): void {
    if (this.unavailable) {
      throw new AppError(403, 'asset_owner_unavailable', 'Personal assets are unavailable for this execution identity')
    }
  }

  resolve(relativePath: string): string {
    this.assertAvailable()
    if (typeof relativePath !== 'string' || relativePath.trim() === '') {
      throw new AppError(400, 'invalid_asset_path', 'Asset path must be a non-empty relative path')
    }
    const raw = relativePath.trim()
    if (raw.includes('\0')) throw new AppError(400, 'invalid_asset_path', 'Asset path contains a NUL byte')
    if (raw.includes('\\')) throw new AppError(400, 'invalid_asset_path', 'Asset path must use forward slashes')
    if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
      throw new AppError(400, 'invalid_asset_path', 'Asset path must be relative to EPS_ASSETS_DIR')
    }
    const segments = raw.split('/')
    if (segments.some((s) => s === '..' || s === '.')) {
      throw new AppError(400, 'invalid_asset_path', 'Asset path must not contain "." or ".." segments')
    }
    const candidate = resolve(this.root, raw)
    const rel = relative(this.root, candidate)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new AppError(400, 'invalid_asset_path', 'Asset path escapes EPS_ASSETS_DIR')
    }
    if (!existsSync(candidate)) {
      throw new AppError(404, 'asset_not_found', `Asset "${raw}" was not found under EPS_ASSETS_DIR`)
    }
    let real: string
    try {
      real = realpathSync(candidate)
    } catch {
      throw new AppError(400, 'invalid_asset_path', `Asset "${raw}" cannot be resolved`)
    }
    if (real !== this.root && !real.startsWith(this.root + sep)) {
      throw new AppError(400, 'invalid_asset_path', `Asset "${raw}" resolves outside EPS_ASSETS_DIR`)
    }
    const stat = statSync(real)
    if (!stat.isFile()) throw new AppError(400, 'invalid_asset_path', `Asset "${raw}" is not a regular file`)
    return real
  }

  /**
   * Strict relative-POSIX path normalisation shared by the code-asset editor APIs.
   * Rejects traversal, absolute/drive/`~` paths, backslashes, NUL/control chars, empty
   * segments, Windows reserved device names and trailing dots/spaces on any segment.
   */
  private normalizeCodeAssetPath(relativePath: unknown): { path: string; abs: string } {
    const path = normalizeRelativeAssetPath(relativePath)
    const candidate = resolve(this.root, path)
    const rel = relative(this.root, candidate)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw invalidAssetPath('Asset path escapes EPS_ASSETS_DIR')
    }
    return { path, abs: candidate }
  }

  private assertCodeAssetExtension(path: string): void {
    const ext = extname(path).toLowerCase()
    if (!CODE_ASSET_EXTENSIONS.has(ext)) {
      throw new AppError(
        422,
        'asset_unsupported_type',
        `Code assets must use one of these extensions: ${[...CODE_ASSET_EXTENSIONS].join(', ')}`,
      )
    }
  }

  /** Read a UTF-8 source asset for the online editor. Rejects symlinks, non-text and oversized files. */
  readCodeAsset(relativePath: string): CodeAssetReadResult {
    this.assertAvailable()
    const norm = this.normalizeCodeAssetPath(relativePath)
    this.assertCodeAssetExtension(norm.path)
    const segments = norm.path.split('/')
    let current = this.root
    let targetStat: Stats | null = null
    for (let i = 0; i < segments.length; i++) {
      current = join(current, segments[i]!)
      let lst: Stats
      try {
        lst = lstatSync(current)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENAMETOOLONG') throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
        if (code === 'ENOENT' || code === 'ENOTDIR') throw assetNotFound(norm.path)
        throw err
      }
      if (lst.isSymbolicLink()) throw invalidAssetPath(`Asset "${norm.path}" resolves through a symbolic link`)
      if (i < segments.length - 1) {
        if (!lst.isDirectory()) throw invalidAssetPath(`Asset "${norm.path}" is not inside a directory`)
      } else {
        if (!lst.isFile()) throw invalidAssetPath(`Asset "${norm.path}" is not a regular file`)
        targetStat = lst
      }
    }
    let real: string
    try {
      real = realpathSync(norm.abs)
    } catch {
      throw invalidAssetPath(`Asset "${norm.path}" cannot be resolved`)
    }
    if (real !== this.root && !real.startsWith(this.root + sep)) {
      throw invalidAssetPath(`Asset "${norm.path}" resolves outside EPS_ASSETS_DIR`)
    }
    if (!targetStat || targetStat.size > MAX_CODE_ASSET_BYTES) throw assetTooLarge(norm.path)
    let bytes: Buffer
    try {
      bytes = readFileSync(norm.abs)
    } catch (err) {
      if (isNameTooLong(err)) throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
      throw err
    }
    if (bytes.length > MAX_CODE_ASSET_BYTES) throw assetTooLarge(norm.path)
    if (bytes.includes(0)) {
      throw new AppError(422, 'asset_not_text', `Code asset "${norm.path}" is not UTF-8 text (contains NUL bytes)`)
    }
    let content: string
    try {
      content = utf8Decoder.decode(bytes)
    } catch {
      throw new AppError(422, 'asset_not_text', `Code asset "${norm.path}" is not valid UTF-8 text`)
    }
    return { path: norm.path, content, sha256: sha256Hex(bytes), bytes: bytes.length }
  }

  /**
   * List supported code assets recursively under EPS_ASSETS_DIR for the editor file picker.
   * Never follows or lists symlinks, skips non-regular files / entries that fail the same strict
   * path rules as readCodeAsset, and sorts deterministically by path code points.
   * Limits: at most MAX_CODE_ASSET_LIST_FILES entries and MAX_CODE_ASSET_LIST_DEPTH path segments.
   */
  listCodeAssets(): CodeAssetListResult {
    if (this.unavailable) return { items: [] }
    const items: CodeAssetListEntry[] = []
    let truncated = false
    const walk = (absDir: string, segments: string[]): void => {
      if (truncated || segments.length >= MAX_CODE_ASSET_LIST_DEPTH) return
      let entries: Dirent[]
      try {
        entries = readdirSync(absDir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => compareCodePoints(a.name, b.name))
      for (const entry of entries) {
        if (truncated) return
        const relPath = [...segments, entry.name].join('/')
        let norm: { path: string; abs: string }
        try {
          norm = this.normalizeCodeAssetPath(relPath)
        } catch {
          continue
        }
        if (norm.path !== relPath) continue
        const abs = join(absDir, entry.name)
        if (norm.abs !== abs) continue
        let lst: Stats
        try {
          lst = lstatSync(abs)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue
        if (lst.isDirectory()) {
          walk(abs, [...segments, entry.name])
          continue
        }
        if (!lst.isFile()) continue
        if (!CODE_ASSET_EXTENSIONS.has(extname(relPath).toLowerCase())) continue
        if (items.length >= MAX_CODE_ASSET_LIST_FILES) {
          truncated = true
          return
        }
        items.push({ path: relPath, bytes: lst.size, modifiedAt: lst.mtime.toISOString() })
      }
    }
    try {
      walk(this.root, [])
    } catch {
      return { items: [] }
    }
    items.sort((a, b) => compareCodePoints(a.path, b.path))
    return { items }
  }

  /**
   * Create or update a UTF-8 code asset with optimistic concurrency.
   * `expectedSha256: null` creates a new file (fails 409 if it already exists); a 64-char
   * lowercase hex expects the current file digest (fails 409 when missing or stale).
   * Writes are atomic (same-directory temp file + rename) and never follow symlinks.
   */
  writeCodeAsset(relativePath: string, content: string, expectedSha256: string | null): CodeAssetWriteResult {
    this.assertAvailable()
    const norm = this.normalizeCodeAssetPath(relativePath)
    this.assertCodeAssetExtension(norm.path)
    if (typeof content !== 'string') throw new AppError(400, 'invalid_request', 'content must be a string')
    if (expectedSha256 !== null && (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256))) {
      throw new AppError(400, 'invalid_request', 'expectedSha256 must be null or a 64-character lowercase hex SHA-256')
    }
    if (content.includes('\0')) {
      throw new AppError(422, 'asset_not_text', `Code asset "${norm.path}" content must not contain NUL bytes`)
    }
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.length > MAX_CODE_ASSET_BYTES) throw assetTooLarge(norm.path)

    const segments = norm.path.split('/')
    const parents = segments.slice(0, -1)
    let current = this.root
    let missingFrom = -1
    for (let i = 0; i < parents.length; i++) {
      current = join(current, parents[i]!)
      let lst: Stats
      try {
        lst = lstatSync(current)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENAMETOOLONG') throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
        if (code === 'ENOENT') {
          missingFrom = i
          break
        }
        if (code === 'ENOTDIR') throw invalidAssetPath(`Asset "${norm.path}" has a non-directory parent component`)
        throw err
      }
      if (lst.isSymbolicLink()) throw invalidAssetPath(`Asset "${norm.path}" traverses a symbolic link`)
      if (!lst.isDirectory()) throw invalidAssetPath(`Asset "${norm.path}" has a non-directory parent component`)
    }

    let targetStat: Stats | null = null
    if (missingFrom === -1) {
      try {
        targetStat = lstatSync(norm.abs)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENAMETOOLONG') throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
        if (code === 'ENOENT') targetStat = null
        else if (code === 'ENOTDIR') throw invalidAssetPath(`Asset "${norm.path}" has a non-directory parent component`)
        else throw err
      }
    }

    let created = false
    if (targetStat) {
      if (targetStat.isSymbolicLink()) throw invalidAssetPath(`Asset "${norm.path}" is a symbolic link`)
      if (!targetStat.isFile()) throw invalidAssetPath(`Asset "${norm.path}" is not a regular file`)
      if (expectedSha256 === null) {
        throw new AppError(409, 'asset_conflict', `Asset "${norm.path}" already exists; supply its current sha256 to overwrite`, {
          reason: 'exists',
        })
      }
      let currentSha: string
      try {
        currentSha = sha256Hex(readFileSync(norm.abs))
      } catch {
        throw new AppError(409, 'asset_conflict', `Asset "${norm.path}" changed while it was being written`, { reason: 'sha_mismatch' })
      }
      if (currentSha !== expectedSha256) {
        throw new AppError(409, 'asset_conflict', `Asset "${norm.path}" changed since it was read`, {
          reason: 'sha_mismatch',
          currentSha256: currentSha,
        })
      }
    } else {
      if (expectedSha256 !== null) {
        throw new AppError(409, 'asset_conflict', `Asset "${norm.path}" does not exist; use expectedSha256 null to create it`, {
          reason: 'missing',
        })
      }
      created = true
    }

    // Only a valid new-file write may create missing parent directories, one checked segment at a time.
    if (created && missingFrom !== -1) {
      current = missingFrom === 0 ? this.root : join(this.root, ...parents.slice(0, missingFrom))
      for (let i = missingFrom; i < parents.length; i++) {
        current = join(current, parents[i]!)
        try {
          mkdirSync(current)
        } catch (err) {
          if (isNameTooLong(err)) throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
        let lst: Stats
        try {
          lst = lstatSync(current)
        } catch (err) {
          if (isNameTooLong(err)) throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
          throw err
        }
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          throw invalidAssetPath(`Asset "${norm.path}" has an unsafe parent directory`)
        }
      }
    }
    const parentDir = dirname(norm.abs)
    let realParent: string
    try {
      realParent = realpathSync(parentDir)
    } catch {
      throw invalidAssetPath(`Asset "${norm.path}" cannot be resolved`)
    }
    if (realParent !== this.root && !realParent.startsWith(this.root + sep)) {
      throw invalidAssetPath(`Asset "${norm.path}" resolves outside EPS_ASSETS_DIR`)
    }

    const sha256 = sha256Hex(bytes)
    const tmpPath = join(parentDir, `.eps-asset-write-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
    let fd: number | null = null
    try {
      fd = openSync(tmpPath, 'wx', 0o644)
      let offset = 0
      while (offset < bytes.length) {
        offset += writeSync(fd, bytes, offset, bytes.length - offset)
      }
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmpPath, norm.abs)
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmpPath)
      } catch {
        /* ignore */
      }
      if (isNameTooLong(err)) throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
      throw err
    }
    return { path: norm.path, sha256, bytes: bytes.length, created }
  }

  /** Delete a regular code asset in this scope. Rejects symlinks/non-files; missing → 404 asset_not_found. */
  deleteCodeAsset(relativePath: string): void {
    this.assertAvailable()
    const norm = this.normalizeCodeAssetPath(relativePath)
    this.assertCodeAssetExtension(norm.path)
    const segments = norm.path.split('/')
    let current = this.root
    let targetStat: Stats | null = null
    for (let i = 0; i < segments.length; i++) {
      current = join(current, segments[i]!)
      let lst: Stats
      try {
        lst = lstatSync(current)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENAMETOOLONG') throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
        if (code === 'ENOENT' || code === 'ENOTDIR') throw assetNotFound(norm.path)
        throw err
      }
      if (lst.isSymbolicLink()) throw invalidAssetPath(`Asset "${norm.path}" resolves through a symbolic link`)
      if (i < segments.length - 1) {
        if (!lst.isDirectory()) throw invalidAssetPath(`Asset "${norm.path}" is not inside a directory`)
      } else {
        if (!lst.isFile()) throw invalidAssetPath(`Asset "${norm.path}" is not a regular file`)
        targetStat = lst
      }
    }
    if (!targetStat) throw assetNotFound(norm.path)
    let real: string
    try {
      real = realpathSync(norm.abs)
    } catch {
      throw invalidAssetPath(`Asset "${norm.path}" cannot be resolved`)
    }
    if (real !== this.root && !real.startsWith(this.root + sep)) {
      throw invalidAssetPath(`Asset "${norm.path}" resolves outside EPS_ASSETS_DIR`)
    }
    try {
      unlinkSync(norm.abs)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') throw assetNotFound(norm.path)
      if (code === 'ENAMETOOLONG') throw invalidAssetPath(`Asset "${norm.path}" is too long for the file system`)
      throw err
    }
  }
}

export const LEGACY_ASSETS_MARKER = '.legacy-assets-migrated-v1'

export interface LegacyAssetMigrationOptions {
  baseDir: string
  db: Pick<DbService, 'all'>
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface LegacyAssetMigrationResult {
  migrated: boolean
  marker: string
  users: number
  files: number
  copied: number
  skippedExisting: number
  failed: number
}

/**
 * One-time startup migration of legacy global assets into personal user roots.
 * Copies (never moves/overwrites) all regular safe files under the base root, excluding the
 * top-level `users/` directory, the marker itself and stale write temp files, to every
 * eligible user (role admin/editor, plus users named in job_revisions.created_by).
 * Source symlinks/special/unsafe/unreadable entries are skipped; per-file failures are counted.
 * Legacy files stay on disk but personal APIs only resolve under users/<id>/.
 */
export function migrateLegacyAssets(options: LegacyAssetMigrationOptions): LegacyAssetMigrationResult {
  const base = normalizeRoot(options.baseDir)
  const marker = join(base, LEGACY_ASSETS_MARKER)
  const skipped: LegacyAssetMigrationResult = { migrated: false, marker, users: 0, files: 0, copied: 0, skippedExisting: 0, failed: 0 }
  try {
    lstatSync(marker)
    return skipped
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      options.log?.('warn', `Legacy assets migration skipped: marker "${LEGACY_ASSETS_MARKER}" could not be checked`)
      return skipped
    }
  }
  const recipients = new Map<number, string>()
  for (const row of options.db.all<{ id: number; username: string }>("SELECT id, username FROM users WHERE role IN ('admin', 'editor')")) {
    if (Number.isInteger(row.id) && row.id > 0) recipients.set(row.id, row.username)
  }
  for (const row of options.db.all<{ id: number; username: string }>(
    'SELECT DISTINCT u.id, u.username FROM users u JOIN job_revisions r ON r.created_by = u.username',
  )) {
    if (Number.isInteger(row.id) && row.id > 0) recipients.set(row.id, row.username)
  }
  const files: Array<{ rel: string; abs: string }> = []
  const walk = (absDir: string, segments: string[]): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => compareCodePoints(a.name, b.name))
    for (const entry of entries) {
      if (segments.length === 0 && (entry.name === 'users' || entry.name === LEGACY_ASSETS_MARKER)) continue
      if (/^\.eps-asset-write-.*\.tmp$/.test(entry.name)) continue
      const rel = [...segments, entry.name].join('/')
      let normalized: string
      try {
        normalized = normalizeRelativeAssetPath(rel)
      } catch {
        continue
      }
      if (normalized !== rel) continue
      const abs = join(absDir, entry.name)
      let lst: Stats
      try {
        lst = lstatSync(abs)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) continue
      if (lst.isDirectory()) {
        walk(abs, [...segments, entry.name])
        continue
      }
      if (!lst.isFile()) continue
      files.push({ rel, abs })
    }
  }
  walk(base, [])
  let copied = 0
  let skippedExisting = 0
  let failed = 0
  for (const [userId] of [...recipients.entries()].sort((a, b) => a[0] - b[0])) {
    const expectedRoot = join(base, 'users', String(userId))
    let userRoot: string
    try {
      userRoot = normalizeRoot(expectedRoot)
    } catch {
      failed += files.length
      continue
    }
    if (userRoot !== expectedRoot) {
      failed += files.length
      options.log?.('warn', `Legacy assets migration skipped user #${userId}: personal root is not a safe directory`)
      continue
    }
    for (const file of files) {
      const dest = join(userRoot, ...file.rel.split('/'))
      try {
        mkdirSync(dirname(dest), { recursive: true })
        let parentReal: string
        try {
          parentReal = realpathSync(dirname(dest))
        } catch {
          failed += 1
          continue
        }
        if (parentReal !== userRoot && !parentReal.startsWith(userRoot + sep)) {
          failed += 1
          continue
        }
        try {
          lstatSync(dest)
          skippedExisting += 1
          continue
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            failed += 1
            continue
          }
        }
        const data = readFileSync(file.abs)
        writeFileSync(dest, data, { flag: 'wx' })
        copied += 1
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') skippedExisting += 1
        else failed += 1
      }
    }
  }
  const result: LegacyAssetMigrationResult = {
    migrated: true,
    marker,
    users: recipients.size,
    files: files.length,
    copied,
    skippedExisting,
    failed,
  }
  try {
    writeFileSync(
      marker,
      `${JSON.stringify({ version: 1, migratedAt: new Date().toISOString(), users: [...recipients.entries()].map(([id, username]) => ({ id, username })), files: files.length, copied, skippedExisting, failed })}\n`,
      { flag: 'wx' },
    )
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      options.log?.('warn', `Legacy assets migration could not write marker: ${(err as Error).message}`)
    }
  }
  options.log?.(
    'info',
    `Legacy assets migration: ${copied} copied, ${skippedExisting} existing skipped, ${failed} failed across ${recipients.size} user(s) (${files.length} legacy file(s))`,
  )
  return result
}

export interface AssetsPluginConfig {
  /** Asset root directory (EPS_ASSETS_DIR, default `<dataDir>/assets`). */
  dir: string
}

export const assetsPlugin: Component<AssetsPluginConfig> = {
  name: 'eps-assets',
  apply(ctx: Context, config: AssetsPluginConfig) {
    const assets = new Assets(config?.dir ?? './data/assets')
    ctx.provide('assets', assets)
  },
}
