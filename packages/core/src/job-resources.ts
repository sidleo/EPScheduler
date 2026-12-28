import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import type { Component, Context } from 'cordis'
import { TextDecoder } from 'node:util'
import type {
  DbService,
  JobAssetsService,
  JobDraft,
  JobResourceArchiveInfo,
  JobResourceFileInfo,
  JobResourceListResult,
  JobResourceMigrateItemResult,
  JobResourceReadResult,
  JobResourceWriteResult,
  JobResourcesService,
} from '@epscheduler/sdk'
import { assertSafeJobAssetPath, isJobAssetRef, JobAssetError, parseJobAssetRef } from '@epscheduler/sdk'
import { AppError } from './errors.js'
import { nowIso, randomToken, sha256Hex } from './util.js'

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_FILES = 2000
const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
const SHA_RE = /^[0-9a-f]{64}$/
export const EMPTY_RESOURCES_DIGEST = sha256Hex('')

export interface JobResourceLimits {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
}

export interface JobResourceRow {
  job_code: string
  path: string
  sha256: string
  bytes: number
  modified_at: string
  modified_by: string | null
}

export interface JobResourceRevisionRow {
  job_code: string
  rev_no: number
  path: string
  sha256: string
  bytes: number
}

export interface SnapshotResult {
  digest: string
  items: Array<{ path: string; sha256: string; bytes: number }>
  dir: string
}

export interface JobArchiveHandle {
  id: string
  jobCode: string
  relativeDir: string
  dir: string
  moved: boolean
}

export interface JobResourcesConfig {
  db: DbService
  root: string
  limits?: Partial<JobResourceLimits>
}

function badRequest(message: string): AppError {
  return new AppError(400, 'invalid_asset_path', `${message} (invalid_asset_path)`)
}

function safePath(path: unknown): string {
  if (typeof path !== 'string') throw badRequest('resource path must be a string')
  try {
    return assertSafeJobAssetPath(path)
  } catch (err) {
    if (err instanceof JobAssetError) throw badRequest(err.message)
    throw err
  }
}

function resourceError(status: number, code: string, message: string, details: unknown = null): AppError {
  return new AppError(status, code, `${message} (${code})`, details)
}

function isText(content: string): boolean {
  if (typeof content !== 'string' || content.includes('\u0000')) return false
  const buf = Buffer.from(content, 'utf8')
  try {
    return utf8Decoder.decode(buf) === content
  } catch {
    return false
  }
}

function digestRows(rows: ReadonlyArray<{ path: string; sha256: string }>): string {
  const lines = [...rows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((r) => `${r.path}\0${r.sha256}\n`)
  return sha256Hex(lines.join(''))
}

/** Collect all `job://` references in node/hook configs of a draft (including defaults). */
export function collectJobAssetRefs(definition: JobDraft | Record<string, unknown>): string[] {
  const refs: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (isJobAssetRef(value)) refs.push(value)
      else {
        const re = /job:\/\/[^\s"'`]+/g
        let m: RegExpExecArray | null
        while ((m = re.exec(value))) refs.push(m[0])
      }
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item)
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item)
    }
  }
  const graph = (definition as { graph?: { nodes?: unknown; hooks?: unknown } }).graph
  if (graph) {
    visit(graph.nodes)
    visit(graph.hooks)
  } else visit(definition)
  return [...new Set(refs)]
}

/** In-process FIFO async mutex keyed by job code (used to serialize resource/draft/lifecycle mutations). */
export class AsyncKeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async withLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.then(() => gate)
    this.tails.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  /** Acquire multiple keys in sorted order to avoid lock-order deadlocks. */
  async withLocks<T>(keys: readonly string[], fn: () => T | Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    const run = (index: number): Promise<T> => {
      if (index >= ordered.length) return Promise.resolve().then(fn)
      return this.withLock(ordered[index]!, () => run(index + 1))
    }
    return run(0)
  }
}

/** Read-only per-run resolver. Missing files and unsafe paths reject with code-bearing JobAssetError. */
export class JobAssetResolver implements JobAssetsService {
  readonly readOnly = true as const
  constructor(
    readonly jobCode: string,
    readonly root: string,
    private readonly options: { missingCode?: 'job_asset_not_found' | 'job_resource_not_found' } = {},
  ) {}

  resolve(relativePath: string): string {
    let norm: string
    try {
      norm = assertSafeJobAssetPath(relativePath)
    } catch (err) {
      throw new JobAssetError('invalid_asset_path', err instanceof Error ? err.message : String(err))
    }
    const base = resolve(this.root)
    let current = base
    const segments = norm.split('/')
    for (const segment of segments) {
      current = join(current, segment)
      let st: Stats
      try {
        st = lstatSync(current)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new JobAssetError(this.options.missingCode ?? 'job_asset_not_found', `job asset "${relativePath}" was not found`)
        }
        throw err
      }
      if (st.isSymbolicLink()) throw new JobAssetError('invalid_asset_path', `job asset "${relativePath}" traverses a symbolic link`)
    }
    let st: Stats
    try {
      st = lstatSync(current)
    } catch {
      throw new JobAssetError(this.options.missingCode ?? 'job_asset_not_found', `job asset "${relativePath}" was not found`)
    }
    if (!st.isFile()) throw new JobAssetError(this.options.missingCode ?? 'job_asset_not_found', `job asset "${relativePath}" is not a regular file`)
    return current
  }
}

export class JobResources implements JobResourcesService {
  readonly root: string
  readonly limits: JobResourceLimits
  readonly db: DbService
  private readonly mutex = new AsyncKeyedMutex()

  constructor(config: JobResourcesConfig) {
    this.db = config.db
    this.root = resolve(config.root)
    this.limits = {
      maxFiles: config.limits?.maxFiles ?? MAX_FILES,
      maxFileBytes: config.limits?.maxFileBytes ?? MAX_FILE_BYTES,
      maxTotalBytes: config.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES,
    }
    this.cleanupStaging()
  }

  /** Startup repair: remove leftover staging/temp directories and orphan draft rows. */
  cleanupStaging(): void {
    const jobsRoot = join(this.root, 'jobs')
    try {
      for (const entry of readdirSync(jobsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const jobDir = join(jobsRoot, entry.name)
        let children: import('node:fs').Dirent[] = []
        try { children = readdirSync(jobDir, { withFileTypes: true }) } catch { continue }
        for (const child of children) {
          if (child.isDirectory() && child.name.startsWith('.staging-')) rmSync(join(jobDir, child.name), { recursive: true, force: true })
        }
        // A directory without a live job row is an orphan draft scope from a failed create/import.
        if (!this.db.get('SELECT code FROM jobs WHERE code = ?', [entry.name])) {
          try { rmSync(jobDir, { recursive: true, force: true }) } catch { /* ignore */ }
          continue
        }
        // DB rows are authoritative metadata, but a missing/corrupt draft file cannot be served.
        try {
          const rows = this.db.all<{ path: string }>('SELECT path FROM job_resources WHERE job_code = ?', [entry.name])
          for (const row of rows) {
            const abs = join(jobDir, 'draft', ...row.path.split('/'))
            let ok = false
            try {
              const st = lstatSync(abs)
              ok = st.isFile() && !st.isSymbolicLink()
            } catch { ok = false }
            if (!ok) this.db.run('DELETE FROM job_resources WHERE job_code = ? AND path = ?', [entry.name, row.path])
          }
        } catch { /* ignore */ }
      }
    } catch { /* root/jobs does not exist yet */ }
    try {
      for (const entry of readdirSync(join(this.root, 'archive'), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('.staging-')) rmSync(join(this.root, 'archive', entry.name), { recursive: true, force: true })
      }
    } catch { /* ignore */ }
  }

  /** Serialize a mutation for one job (all resource/draft/lifecycle entry points share this mutex). */
  withJobLock<T>(jobCode: string, fn: () => T | Promise<T>): Promise<T> {
    return this.mutex.withLock(jobCode, fn)
  }

  /** Serialize a mutation spanning several jobs (copy/import) in deterministic lock order. */
  withJobLocks<T>(jobCodes: readonly string[], fn: () => T | Promise<T>): Promise<T> {
    return this.mutex.withLocks(jobCodes, fn)
  }

  private jobDir(jobCode: string): string {
    if (typeof jobCode !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(jobCode)) throw badRequest('invalid job code')
    return join(this.root, 'jobs', jobCode)
  }

  draftRoot(jobCode: string): string {
    return join(this.jobDir(jobCode), 'draft')
  }

  revisionRoot(jobCode: string, revNo: number): string {
    if (!Number.isInteger(revNo) || revNo < 1) throw badRequest('invalid revision number')
    return join(this.jobDir(jobCode), 'revisions', String(revNo))
  }

  dbRows(jobCode: string): JobResourceRow[] {
    return this.db.all<JobResourceRow>('SELECT * FROM job_resources WHERE job_code = ? ORDER BY path', [jobCode])
  }

  resourcesDigest(jobCode: string): string {
    return digestRows(this.dbRows(jobCode))
  }

  draftDigest(jobCode: string): string {
    return this.resourcesDigest(jobCode)
  }

  draftAssets(jobCode: string): JobAssetsService {
    return new JobAssetResolver(jobCode, this.draftRoot(jobCode), { missingCode: 'job_asset_not_found' })
  }

  ensureDraftRoot(jobCode: string): void {
    mkdirSync(this.draftRoot(jobCode), { recursive: true })
  }

  revisionAssets(jobCode: string, revNo: number): JobAssetsService {
    return new JobAssetResolver(jobCode, this.revisionRoot(jobCode, revNo), { missingCode: 'job_asset_not_found' })
  }

  private listDir(root: string): JobResourceFileInfo[] {
    const out: JobResourceFileInfo[] = []
    const walk = (dir: string, rel: string): void => {
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
        const abs = join(dir, entry.name)
        let st: Stats
        try {
          st = lstatSync(abs)
        } catch {
          continue
        }
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) walk(abs, childRel)
        else if (st.isFile()) {
          try {
            safePath(childRel)
            out.push({ path: childRel, bytes: st.size, sha256: sha256Hex(readFileSync(abs)), modifiedAt: st.mtime.toISOString() })
          } catch {
            // Ignore unsafe leftovers outside the logical resource convention.
          }
        }
      }
    }
    walk(root, '')
    return out
  }

  listFiles(jobCode: string): JobResourceListResult {
    const rows = this.dbRows(jobCode)
    return {
      items: rows.map((r) => ({ path: r.path, bytes: Number(r.bytes), sha256: r.sha256, modifiedAt: r.modified_at })),
      resourcesDigest: digestRows(rows),
    }
  }

  private locateDraftFile(jobCode: string, path: string): string {
    const norm = safePath(path)
    const root = this.draftRoot(jobCode)
    if (!existsSync(root)) throw resourceError(404, 'job_resource_not_found', `Resource "${norm}" not found`)
    const segments = norm.split('/')
    let current = root
    for (const segment of segments) {
      current = join(current, segment)
      let st: Stats
      try {
        st = lstatSync(current)
      } catch {
        throw resourceError(404, 'job_resource_not_found', `Resource "${norm}" not found`)
      }
      if (st.isSymbolicLink()) throw badRequest(`Resource path "${norm}" traverses a symbolic link`)
    }
    return current
  }

  readFile(jobCode: string, path: string): JobResourceReadResult {
    const norm = safePath(path)
    const row = this.db.get<JobResourceRow>('SELECT * FROM job_resources WHERE job_code = ? AND path = ?', [jobCode, norm])
    if (!row) throw resourceError(404, 'job_resource_not_found', `Resource "${norm}" not found`)
    const abs = this.locateDraftFile(jobCode, norm)
    let buf: Buffer
    try {
      buf = readFileSync(abs)
    } catch {
      throw resourceError(404, 'job_resource_not_found', `Resource "${norm}" not found`)
    }
    let content: string
    try {
      content = utf8Decoder.decode(buf)
    } catch {
      throw resourceError(422, 'job_resource_not_text', `Resource "${norm}" is not UTF-8 text`)
    }
    return { path: norm, content, sha256: row.sha256, bytes: Number(row.bytes), modifiedAt: row.modified_at }
  }

  private assertRootBelow(): void {
    mkdirSync(this.root, { recursive: true })
    const st = lstatSync(this.root)
    if (st.isSymbolicLink()) throw badRequest('job resources root must not be a symbolic link')
  }

  private ensureSafeParents(root: string, norm: string): string {
    mkdirSync(root, { recursive: true })
    let current = root
    const segments = norm.split('/')
    for (let i = 0; i < segments.length - 1; i++) {
      current = join(current, segments[i]!)
      try {
        const st = lstatSync(current)
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw resourceError(409, 'job_resource_conflict', `Path parent "${segments.slice(0, i + 1).join('/')}" is not a directory`)
        }
      } catch (err) {
        if (err instanceof AppError) throw err
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') mkdirSync(current)
        else throw err
      }
    }
    return join(current, segments[segments.length - 1]!)
  }

  private checkQuota(jobCode: string, existing: JobResourceRow | undefined, bytes: number): void {
    const rows = this.dbRows(jobCode)
    const total = rows.reduce((sum, r) => sum + Number(r.bytes), 0) - (existing ? Number(existing.bytes) : 0) + bytes
    if ((existing ? rows.length : rows.length + 1) > this.limits.maxFiles || total > this.limits.maxTotalBytes) {
      throw resourceError(413, 'job_resource_quota_exceeded', 'Job resource quota exceeded')
    }
  }

  writeFile(jobCode: string, path: string, content: string, expectedSha256: string | null = null, actor: string | null = null): JobResourceWriteResult {
    const norm = safePath(path)
    if (typeof content !== 'string') throw resourceError(422, 'job_resource_not_text', 'Resource content must be UTF-8 text')
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > this.limits.maxFileBytes) throw resourceError(413, 'job_resource_too_large', `Resource "${norm}" exceeds ${this.limits.maxFileBytes} bytes`)
    if (!isText(content)) throw resourceError(422, 'job_resource_not_text', `Resource "${norm}" must be UTF-8 text without NUL`)
    if (expectedSha256 !== null && (typeof expectedSha256 !== 'string' || !SHA_RE.test(expectedSha256))) {
      throw new AppError(400, 'invalid_request', 'expectedSha256 must be null or a lowercase SHA-256 hex digest')
    }
    const root = this.draftRoot(jobCode)
    const existing = this.db.get<JobResourceRow>('SELECT * FROM job_resources WHERE job_code = ? AND path = ?', [jobCode, norm])
    // Check on-disk conflicts even if a row is stale/absent.
    if (existsSync(root)) {
      const segments = norm.split('/')
      let current = root
      for (let i = 0; i < segments.length; i++) {
        current = join(current, segments[i]!)
        try {
          const st = lstatSync(current)
          if (st.isSymbolicLink()) throw badRequest(`Resource path "${norm}" traverses a symbolic link`)
          if (i < segments.length - 1 && !st.isDirectory()) throw resourceError(409, 'job_resource_conflict', `Path parent of "${norm}" is not a directory`)
          if (i === segments.length - 1 && !st.isFile()) throw resourceError(409, 'job_resource_conflict', `Resource "${norm}" conflicts with an existing directory`)
        } catch (err) {
          if (err instanceof AppError) throw err
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
          throw err
        }
      }
    }
    if (existing) {
      if (expectedSha256 === null) throw resourceError(409, 'job_resource_conflict', `Resource "${norm}" already exists`)
      if (existing.sha256 !== expectedSha256) throw resourceError(409, 'job_resource_conflict', `Resource "${norm}" changed (digest mismatch)`)
    } else if (expectedSha256 !== null) {
      throw resourceError(409, 'job_resource_conflict', `Resource "${norm}" does not exist`)
    }
    this.checkQuota(jobCode, existing, bytes)
    this.assertRootBelow()
    const abs = this.ensureSafeParents(root, norm)
    const tmp = join(dirname(abs), `.${randomToken(8)}.tmp`)
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, Buffer.from(content, 'utf8'))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, abs)
    const sha = sha256Hex(content)
    const now = nowIso()
    if (existing) {
      this.db.run('UPDATE job_resources SET sha256 = ?, bytes = ?, modified_at = ?, modified_by = ? WHERE job_code = ? AND path = ?', [sha, bytes, now, actor, jobCode, norm])
    } else {
      this.db.run('INSERT INTO job_resources (job_code, path, sha256, bytes, modified_at, modified_by) VALUES (?, ?, ?, ?, ?, ?)', [jobCode, norm, sha, bytes, now, actor])
    }
    return { path: norm, sha256: sha, bytes, created: !existing }
  }

  deleteFile(jobCode: string, path: string, _actor: string | null = null): void {
    const norm = safePath(path)
    const row = this.db.get<JobResourceRow>('SELECT * FROM job_resources WHERE job_code = ? AND path = ?', [jobCode, norm])
    if (!row) throw resourceError(404, 'job_resource_not_found', `Resource "${norm}" not found`)
    const abs = this.locateDraftFile(jobCode, norm)
    try {
      unlinkSync(abs)
    } catch {
      // DB row is authoritative for list/read; missing disk file is cleaned up.
    }
    this.db.run('DELETE FROM job_resources WHERE job_code = ? AND path = ?', [jobCode, norm])
  }

  /** Reset a newly created job's draft scope and remove leftover staging/orphan draft directories. */
  prepareJob(jobCode: string): void {
    const dir = this.jobDir(jobCode)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, 'draft'), { recursive: true })
    this.db.run('DELETE FROM job_resources WHERE job_code = ?', [jobCode])
  }

  /** Snapshot the complete draft into revisions/<revNo> atomically. Throws on missing/corrupt draft files. */
  snapshotPublish(jobCode: string, revNo: number, _actor: string | null = null): SnapshotResult {
    const rows = this.dbRows(jobCode)
    const staging = join(this.jobDir(jobCode), `.staging-publish-${randomToken(6)}`)
    const finalDir = this.revisionRoot(jobCode, revNo)
    if (existsSync(finalDir)) throw resourceError(409, 'job_resource_conflict', `Revision snapshot ${revNo} already exists`)
    const items: Array<{ path: string; sha256: string; bytes: number }> = []
    try {
      mkdirSync(staging, { recursive: true })
      for (const row of rows) {
        const norm = safePath(row.path)
        const src = this.locateDraftFile(jobCode, norm)
        let buf: Buffer
        try {
          buf = readFileSync(src)
        } catch {
          throw resourceError(409, 'job_resource_validation_failed', `Draft resource "${norm}" is missing on disk`, { paths: [norm] })
        }
        const sha = sha256Hex(buf)
        if (sha !== row.sha256) {
          throw resourceError(409, 'job_resource_validation_failed', `Draft resource "${norm}" does not match its recorded digest`, { paths: [norm] })
        }
        const dest = this.ensureSafeParents(staging, norm)
        writeFileSync(dest, buf)
        items.push({ path: norm, sha256: sha, bytes: buf.length })
      }
      const digest = digestRows(items)
      mkdirSync(dirname(finalDir), { recursive: true })
      renameSync(staging, finalDir)
      return { digest, items, dir: finalDir }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true })
      rmSync(finalDir, { recursive: true, force: true })
      throw err
    }
  }

  discardSnapshot(jobCode: string, revNo: number): void {
    rmSync(this.revisionRoot(jobCode, revNo), { recursive: true, force: true })
  }

  snapshotExists(jobCode: string, revNo: number): boolean {
    const dir = this.revisionRoot(jobCode, revNo)
    try {
      return lstatSync(dir).isDirectory()
    } catch {
      return false
    }
  }

  /** Validate that a revision snapshot exists and matches recorded rows; never falls back to draft. */
  assertRevisionSnapshot(jobCode: string, revNo: number, requireDir: boolean): void {
    const rows = this.db.all<JobResourceRevisionRow>('SELECT * FROM job_resource_revisions WHERE job_code = ? AND rev_no = ? ORDER BY path', [jobCode, revNo])
    const dir = this.revisionRoot(jobCode, revNo)
    if ((requireDir || rows.length > 0) && !this.snapshotExists(jobCode, revNo)) {
      throw resourceError(409, 'job_resource_missing', `Resource snapshot for job "${jobCode}" revision ${revNo} is missing`)
    }
    if (rows.length === 0) return
    for (const row of rows) {
      const norm = safePath(row.path)
      let abs: string
      try {
        abs = new JobAssetResolver(jobCode, dir).resolve(norm)
      } catch {
        throw resourceError(409, 'job_resource_missing', `Resource snapshot for job "${jobCode}" revision ${revNo} is missing "${norm}"`)
      }
      const sha = sha256Hex(readFileSync(abs))
      if (sha !== row.sha256) {
        throw resourceError(409, 'job_resource_missing', `Resource snapshot for job "${jobCode}" revision ${revNo} is corrupt at "${norm}"`)
      }
    }
  }

  /** Atomically replace draft resources from a revision snapshot and update job_resources. */
  restoreDraft(jobCode: string, revNo: number): { digest: string; files: number } {
    const rows = this.db.all<JobResourceRevisionRow>('SELECT * FROM job_resource_revisions WHERE job_code = ? AND rev_no = ? ORDER BY path', [jobCode, revNo])
    const srcDir = this.revisionRoot(jobCode, revNo)
    if (!this.snapshotExists(jobCode, revNo)) {
      if (rows.length > 0) throw resourceError(409, 'job_resource_missing', `Resource snapshot for revision ${revNo} is missing`)
      // Legacy revision without resources: draft resources become empty.
      const draftDir = this.draftRoot(jobCode)
      this.db.transaction(() => {
        this.db.run('DELETE FROM job_resources WHERE job_code = ?', [jobCode])
        if (existsSync(draftDir)) rmSync(draftDir, { recursive: true, force: true })
        mkdirSync(draftDir, { recursive: true })
      })
      return { digest: EMPTY_RESOURCES_DIGEST, files: 0 }
    }
    this.assertRevisionSnapshot(jobCode, revNo, true)
    const staging = join(this.jobDir(jobCode), `.staging-rollback-${randomToken(6)}`)
    const old = join(this.jobDir(jobCode), `.staging-old-${randomToken(6)}`)
    mkdirSync(staging, { recursive: true })
    for (const row of rows) {
      const norm = safePath(row.path)
      const src = new JobAssetResolver(jobCode, srcDir).resolve(norm)
      const dest = this.ensureSafeParents(staging, norm)
      writeFileSync(dest, readFileSync(src))
    }
    const draftDir = this.draftRoot(jobCode)
    const movedOld = existsSync(draftDir)
    const digest = digestRows(rows)
    try {
      if (movedOld) renameSync(draftDir, old)
      renameSync(staging, draftDir)
      this.db.transaction(() => {
        this.db.run('DELETE FROM job_resources WHERE job_code = ?', [jobCode])
        const now = nowIso()
        for (const row of rows) {
          const abs = join(draftDir, ...row.path.split('/'))
          const mtime = statSync(abs).mtime.toISOString()
          this.db.run('INSERT INTO job_resources (job_code, path, sha256, bytes, modified_at, modified_by) VALUES (?, ?, ?, ?, ?, NULL)', [jobCode, row.path, row.sha256, Number(row.bytes), mtime > now ? now : mtime])
        }
      })
      if (movedOld) rmSync(old, { recursive: true, force: true })
      return { digest, files: rows.length }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true })
      if (existsSync(draftDir)) rmSync(draftDir, { recursive: true, force: true })
      if (movedOld && existsSync(old)) renameSync(old, draftDir)
      throw err
    }
  }

  writeRevisionRows(jobCode: string, revNo: number, items: ReadonlyArray<{ path: string; sha256: string; bytes: number }>): void {
    for (const item of items) {
      this.db.run('INSERT INTO job_resource_revisions (job_code, rev_no, path, sha256, bytes) VALUES (?, ?, ?, ?, ?)', [jobCode, revNo, item.path, item.sha256, item.bytes])
    }
  }

  // --- lifecycle archive ---------------------------------------------------

  archiveJob(jobCode: string, actor: string | null): JobArchiveHandle {
    const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const relativeDir = `archive/${jobCode}-${id}`
    const dir = join(this.root, relativeDir)
    mkdirSync(dirname(dir), { recursive: true })
    const job = this.db.get<Record<string, unknown>>('SELECT * FROM jobs WHERE code = ?', [jobCode])
    const revisions = this.db.all<Record<string, unknown>>('SELECT * FROM job_revisions WHERE job_code = ? ORDER BY rev_no', [jobCode])
    const resources = this.dbRows(jobCode)
    const revisionResources = this.db.all<JobResourceRevisionRow>('SELECT * FROM job_resource_revisions WHERE job_code = ? ORDER BY rev_no, path', [jobCode])
    const archivedAt = nowIso()
    const authorizations = this.db.all<{ user_id: number; granted_by: string | null; created_at: string }>(
      'SELECT user_id, granted_by, created_at FROM job_authorizations WHERE job_code = ? ORDER BY user_id ASC',
      [jobCode],
    )
    const manifest = { version: 1, jobCode, archivedAt, archivedBy: actor, job: job ?? null, authorizations, revisions: revisions.map((r) => ({ ...r, resources: revisionResources.filter((rr) => Number(rr.rev_no) === Number(r.rev_no)).map(({ job_code: _j, rev_no: _r, ...rest }) => rest) })), resources, files: [] as Array<{ path: string; sha256: string; bytes: number; dir: 'draft' | 'revisions' }>, }
    for (const row of resources) manifest.files.push({ path: row.path, sha256: row.sha256, bytes: Number(row.bytes), dir: 'draft' })
    const base = this.jobDir(jobCode)
    let moved = false
    if (existsSync(base)) {
      mkdirSync(dirname(dir), { recursive: true })
      renameSync(base, dir)
      moved = true
      const revisionsDir = join(dir, 'revisions')
      if (existsSync(revisionsDir)) {
        for (const entry of readdirSync(revisionsDir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
          for (const f of this.listDir(join(revisionsDir, entry.name))) manifest.files.push({ path: f.path, sha256: f.sha256, bytes: f.bytes, dir: 'revisions' })
        }
      }
    }
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    this.db.run('INSERT INTO job_resource_archives (id, job_code, archived_at, archived_by, manifest_json, relative_dir) VALUES (?, ?, ?, ?, ?, ?)', [id, jobCode, archivedAt, actor, JSON.stringify(manifest), relativeDir])
    return { id, jobCode, relativeDir, dir, moved }
  }

  rollbackArchive(handle: JobArchiveHandle): void {
    this.db.run('DELETE FROM job_resource_archives WHERE id = ?', [handle.id])
    const base = this.jobDir(handle.jobCode)
    try {
      if (existsSync(handle.dir)) {
        rmSync(base, { recursive: true, force: true })
        renameSync(handle.dir, base)
      }
    } catch {
      // Restore best effort; DB delete already rolled back by the caller.
    }
  }

  listArchives(): JobResourceArchiveInfo[] {
    return this.db.all<{ id: string; job_code: string; archived_at: string; archived_by: string | null; manifest_json: string; relative_dir: string }>('SELECT * FROM job_resource_archives ORDER BY archived_at DESC').map((r) => ({
      id: r.id,
      jobCode: r.job_code,
      archivedAt: r.archived_at,
      archivedBy: r.archived_by,
      relativeDir: r.relative_dir,
      manifest: JSON.parse(r.manifest_json),
    }))
  }

  /** Restore an archived job (disabled, no webhook token) and its resource snapshots. */
  async restoreArchive(archiveId: string, _actor: string | null): Promise<{ archiveId: string; jobCode: string; resourcesDigest: string; restoredFiles: number; restoredRevisions: number }> {
    const row = this.db.get<{ id: string; job_code: string; relative_dir: string; manifest_json: string }>('SELECT * FROM job_resource_archives WHERE id = ?', [archiveId])
    if (!row) throw resourceError(404, 'job_resource_archive_not_found', `Resource archive "${archiveId}" not found`)
    if (this.db.get('SELECT code FROM jobs WHERE code = ?', [row.job_code])) throw resourceError(409, 'job_resource_archive_exists', `Job "${row.job_code}" already exists; restore would overwrite it`)
    const manifest = JSON.parse(row.manifest_json) as {
      job?: Record<string, unknown> | null
      revisions?: Array<Record<string, unknown>>
      resources?: JobResourceRow[]
      authorizations?: Array<{ user_id: number; granted_by?: string | null; created_at?: string | null }>
    }
    if (!manifest.job) throw resourceError(409, 'job_resource_missing', 'Archive manifest has no job definition')
    const archiveDir = join(this.root, row.relative_dir)
    if (!existsSync(archiveDir)) throw resourceError(409, 'job_resource_missing', `Archive files for "${archiveId}" are missing`)
    const base = this.jobDir(row.job_code)
    if (existsSync(base)) throw resourceError(409, 'job_resource_conflict', `Job "${row.job_code}" resource directory already exists`)
    const staging = join(this.root, 'archive', `.staging-restore-${randomToken(6)}`)
    try {
      mkdirSync(staging, { recursive: true })
      const draftSrc = join(archiveDir, 'draft')
      if (existsSync(draftSrc)) {
        for (const f of this.listDir(draftSrc)) {
          const src = join(draftSrc, ...f.path.split('/'))
          const dest = this.ensureSafeParents(join(staging, 'draft'), f.path)
          writeFileSync(dest, readFileSync(src))
        }
      } else mkdirSync(join(staging, 'draft'), { recursive: true })
      const revisionsDir = join(archiveDir, 'revisions')
      let restoredRevisions = 0
      if (existsSync(revisionsDir)) {
        for (const entry of readdirSync(revisionsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const srcDir = join(revisionsDir, entry.name)
          for (const f of this.listDir(srcDir)) {
            const dest = this.ensureSafeParents(join(staging, 'revisions', entry.name), f.path)
            writeFileSync(dest, readFileSync(join(srcDir, ...f.path.split('/'))))
          }
          restoredRevisions++
        }
      }
      this.db.transaction(() => {
        const job = manifest.job!
        const findUserById = (id: number): { id: number } | undefined =>
          this.db.get<{ id: number }>('SELECT id FROM users WHERE id = ?', [id])
        const findUserByName = (username: string): { id: number } | undefined =>
          this.db.get<{ id: number }>('SELECT id FROM users WHERE username = ?', [username])
        let ownerUserId: number | null = null
        const hasOwnerField = Object.prototype.hasOwnProperty.call(job, 'owner_user_id')
        const rawOwnerId = Number(job.owner_user_id)
        if (Number.isInteger(rawOwnerId) && rawOwnerId > 0 && findUserById(rawOwnerId)) ownerUserId = rawOwnerId
        if (!hasOwnerField) {
          // Only pre-v5 archives (manifest without an owner_user_id column) fall back to the legacy owner text.
          try {
            const parsed = JSON.parse(String(job.draft_json ?? '{}')) as { owner?: unknown }
            const legacyOwner = typeof parsed?.owner === 'string' ? parsed.owner.trim() : ''
            const found = legacyOwner ? findUserByName(legacyOwner) : undefined
            if (found) ownerUserId = Number(found.id)
          } catch {
            /* leave unassigned (admin-only) */
          }
        }
        this.db.run(
          'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, NULL, NULL, ?, ?, ?)',
          [row.job_code, String(job.draft_json), String(job.created_at), nowIso(), ownerUserId],
        )
        for (const grant of manifest.authorizations ?? []) {
          const grantUserId = Number(grant.user_id)
          if (!Number.isInteger(grantUserId) || grantUserId < 1 || grantUserId === ownerUserId) continue
          if (!findUserById(grantUserId)) continue
          this.db.run(
            'INSERT OR IGNORE INTO job_authorizations (job_code, user_id, granted_by, created_at) VALUES (?, ?, ?, ?)',
            [row.job_code, grantUserId, grant.granted_by ?? null, grant.created_at ?? nowIso()],
          )
        }
        for (const rev of manifest.revisions ?? []) {
          this.db.run('INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by, resources_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [row.job_code, Number(rev.rev_no), String(rev.message ?? ''), String(rev.definition_json), String(rev.host_version ?? '1.0.0'), String(rev.plugin_pins_json ?? '{}'), String(rev.created_at ?? nowIso()), String(rev.created_by ?? ''), String(rev.resources_digest ?? '')])
          for (const rr of (rev.resources as Array<Record<string, unknown>>) ?? []) {
            this.db.run('INSERT INTO job_resource_revisions (job_code, rev_no, path, sha256, bytes) VALUES (?, ?, ?, ?, ?)', [row.job_code, Number(rev.rev_no), String(rr.path), String(rr.sha256), Number(rr.bytes)])
          }
        }
        for (const res of manifest.resources ?? []) {
          this.db.run('INSERT INTO job_resources (job_code, path, sha256, bytes, modified_at, modified_by) VALUES (?, ?, ?, ?, ?, ?)', [row.job_code, res.path, res.sha256, Number(res.bytes), res.modified_at, res.modified_by ?? null])
        }
        mkdirSync(join(this.root, 'jobs'), { recursive: true })
        renameSync(staging, base)
        this.db.run('DELETE FROM job_resource_archives WHERE id = ?', [archiveId])
        rmSync(archiveDir, { recursive: true, force: true })
      })
      return { archiveId, jobCode: row.job_code, resourcesDigest: digestRows(manifest.resources ?? []), restoredFiles: (manifest.resources ?? []).length, restoredRevisions }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true })
      throw err
    }
  }

  // --- personal resource migration ---------------------------------------

  /**
   * Copy selected personal files into the draft under one all-or-nothing operation.
   * Existing targets are only overwritten when the item carries their exact expected SHA-256.
   */
  migrateFromPersonal(
    jobCode: string,
    actorId: number,
    personalRoot: string,
    items: Array<{ fromPath: string; toPath?: string; expectedSha256?: string | null }>,
    rewriteConfig: boolean,
    dryRun: boolean,
    draft: JobDraft,
  ): { items: JobResourceMigrateItemResult[]; draft: JobDraft; resourcesDigest: string; changed: boolean } {
    if (!Array.isArray(items) || items.length === 0) throw new AppError(400, 'invalid_request', 'items must be a non-empty array')
    const existingRows = this.dbRows(jobCode)
    const rowsByPath = new Map(existingRows.map((r) => [r.path, { ...r }]))
    const results: JobResourceMigrateItemResult[] = []
    const planned = new Map<string, { target: string; content: string; sha: string; bytes: number }>()
    const rewriteMap = new Map<string, string>()
    const sourceRoot = resolve(personalRoot)
    const personalResolver = new JobAssetResolver(`user-${actorId}`, sourceRoot, { missingCode: 'job_asset_not_found' })
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') throw ERR_INVALID('items entries must be objects')
      const fromPath = safePath(raw.fromPath)
      const target = raw.toPath === undefined || raw.toPath === null || raw.toPath === '' ? fromPath : safePath(raw.toPath)
      if (planned.has(target)) throw resourceError(409, 'job_resource_conflict', `Duplicate target path "${target}"`)
      let abs: string
      try {
        abs = personalResolver.resolve(fromPath)
      } catch (err) {
        if (err instanceof JobAssetError) {
          if (err.code === 'invalid_asset_path') throw badRequest(err.message)
          throw resourceError(404, 'job_resource_not_found', `Personal resource "${fromPath}" not found`)
        }
        throw err
      }
      const buf = readFileSync(abs)
      if (buf.length > this.limits.maxFileBytes) throw resourceError(413, 'job_resource_too_large', `Personal resource "${fromPath}" exceeds ${this.limits.maxFileBytes} bytes`)
      let content: string
      try {
        content = utf8Decoder.decode(buf)
      } catch {
        throw resourceError(422, 'job_resource_not_text', `Personal resource "${fromPath}" is not UTF-8 text`)
      }
      if (!isText(content)) throw resourceError(422, 'job_resource_not_text', `Personal resource "${fromPath}" is not UTF-8 text without NUL`)
      const sha = sha256Hex(buf)
      const existing = rowsByPath.get(target)
      let action: JobResourceMigrateItemResult['action']
      if (existing) {
        if (existing.sha256 === sha) action = dryRun ? 'unchanged_dry_run' : 'unchanged'
        else if (raw.expectedSha256 === existing.sha256) action = dryRun ? 'would_update' : 'update'
        else throw resourceError(409, 'job_resource_conflict', `Draft resource "${target}" already exists with different content`, { path: target, existingSha256: existing.sha256 })
      } else action = dryRun ? 'would_create' : 'create'
      planned.set(target, { target, content, sha, bytes: buf.length })
      rewriteMap.set(fromPath, target)
      results.push({ fromPath, toPath: target, action, sha256: sha, bytes: buf.length })
    }
    // Quota over the resulting tree.
    const resulting = new Map(rowsByPath)
    for (const p of planned.values()) resulting.set(p.target, { ...(resulting.get(p.target) ?? { job_code: jobCode, path: p.target, modified_at: '', modified_by: null }), sha256: p.sha, bytes: p.bytes } as JobResourceRow)
    const total = [...resulting.values()].reduce((sum, r) => sum + Number(r.bytes), 0)
    if (resulting.size > this.limits.maxFiles || total > this.limits.maxTotalBytes) throw resourceError(413, 'job_resource_quota_exceeded', 'Job resource quota exceeded')
    if (dryRun) {
      const newDraft = rewriteConfig ? rewriteDraftRefs(draft, rewriteMap) : draft
      return { items: results, draft: newDraft, resourcesDigest: digestRows([...resulting.values()]), changed: false }
    }
    // Apply file writes with rollback snapshots of prior targets; then DB rows.
    const root = this.draftRoot(jobCode)
    const backups: Array<{ target: string; existed: boolean; abs?: string; content?: Buffer; row?: JobResourceRow }> = []
    const createdAbs: string[] = []
    let newDraft = rewriteConfig ? rewriteDraftRefs(draft, rewriteMap) : draft
    try {
      for (const p of planned.values()) {
        const existing = rowsByPath.get(p.target)
        const abs = existing ? this.locateDraftFile(jobCode, p.target) : this.ensureSafeParents(root, p.target)
        if (existing) {
          backups.push({ target: p.target, existed: true, abs, content: readFileSync(abs), row: existing })
        } else {
          backups.push({ target: p.target, existed: false, abs })
          createdAbs.push(abs)
        }
        if (!existing && existsSync(abs)) throw resourceError(409, 'job_resource_conflict', `Draft path "${p.target}" already exists on disk`)
      }
      this.assertRootBelow()
      for (const p of planned.values()) {
        if (rowsByPath.has(p.target) && rowsByPath.get(p.target)!.sha256 === p.sha) continue
        const abs = this.ensureSafeParents(root, p.target)
        const tmp = join(dirname(abs), `.${randomToken(8)}.tmp`)
        const fd = openSync(tmp, 'w')
        try {
          writeSync(fd, Buffer.from(p.content, 'utf8'))
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(tmp, abs)
      }
      const now = nowIso()
      this.db.transaction(() => {
        for (const p of planned.values()) {
          const existing = rowsByPath.get(p.target)
          if (existing && existing.sha256 === p.sha) continue
          if (existing) this.db.run('UPDATE job_resources SET sha256 = ?, bytes = ?, modified_at = ?, modified_by = ? WHERE job_code = ? AND path = ?', [p.sha, p.bytes, now, `user:${actorId}`, jobCode, p.target])
          else this.db.run('INSERT INTO job_resources (job_code, path, sha256, bytes, modified_at, modified_by) VALUES (?, ?, ?, ?, ?, ?)', [jobCode, p.target, p.sha, p.bytes, now, `user:${actorId}`])
        }
      })
    } catch (err) {
      for (const b of backups.reverse()) {
        if (b.existed && b.abs && b.content !== undefined) {
          try {
            writeFileSync(b.abs, b.content)
          } catch { /* best effort */ }
        } else {
          try {
            unlinkSync(b.abs ?? '')
          } catch { /* best effort */ }
        }
      }
      throw err
    }
    return { items: results, draft: newDraft, resourcesDigest: this.resourcesDigest(jobCode), changed: true }
  }
}

function ERR_INVALID(message: string): AppError {
  return new AppError(400, 'invalid_request', message)
}

/** Rewrite unprefixed node config `module_path`/`path` values that match a migrated target path. */
export function rewriteDraftRefs(draft: JobDraft, migratedPaths: ReadonlyMap<string, string>): JobDraft {
  const clone = JSON.parse(JSON.stringify(draft)) as JobDraft
  const rewriteConfig = (config: Record<string, unknown> | undefined): void => {
    if (!config || typeof config !== 'object') return
    for (const key of ['module_path', 'path'] as const) {
      const value = config[key]
      if (typeof value === 'string' && !value.startsWith('job://') && migratedPaths.has(value)) config[key] = `job://${migratedPaths.get(value)}`
    }
  }
  for (const node of clone.graph?.nodes ?? []) rewriteConfig(node.config)
  for (const hook of clone.graph?.hooks ?? []) rewriteConfig(hook.config)
  return clone
}

/** Extract bundle resources from import payload (array entries or a full bundle object). */
export function parseBundleResources(input: unknown): { definition?: unknown; resources: Array<{ path: string; sha256: string; bytes: number; content: string }> } {
  if (input === undefined || input === null) return { resources: [] }
  let source: unknown = input
  if (!Array.isArray(input)) {
    const obj = input as Record<string, unknown>
    if (obj.format !== 'eps-job-bundle' || obj.version !== 1) throw ERR_INVALID('resources bundle must use format "eps-job-bundle" version 1')
    source = obj.resources ?? []
    return { definition: obj.definition, resources: parseBundleResources(source).resources }
  }
  const out: Array<{ path: string; sha256: string; bytes: number; content: string }> = []
  const seen = new Set<string>()
  for (const raw of input as unknown[]) {
    if (!raw || typeof raw !== 'object') throw ERR_INVALID('resource entries must be objects')
    const r = raw as Record<string, unknown>
    const path = safePath(r.path)
    if (seen.has(path)) throw resourceError(409, 'job_resource_conflict', `Duplicate resource path "${path}"`)
    seen.add(path)
    if (typeof r.content !== 'string') throw resourceError(422, 'job_resource_not_text', `Resource "${path}" content must be UTF-8 text`)
    const bytes = Buffer.byteLength(r.content, 'utf8')
    if (bytes > MAX_FILE_BYTES) throw resourceError(413, 'job_resource_too_large', `Resource "${path}" exceeds ${MAX_FILE_BYTES} bytes`)
    if (!isText(r.content)) throw resourceError(422, 'job_resource_not_text', `Resource "${path}" is not UTF-8 text`)
    const sha = sha256Hex(r.content)
    if (typeof r.sha256 !== 'string' || !SHA_RE.test(r.sha256) || r.sha256 !== sha) throw resourceError(422, 'job_resource_validation_failed', `Resource "${path}" sha256 does not match its content`)
    if (r.bytes !== bytes) throw resourceError(422, 'job_resource_validation_failed', `Resource "${path}" bytes does not match its content`)
    out.push({ path, sha256: sha, bytes, content: r.content })
  }
  if (out.length > MAX_FILES) throw resourceError(413, 'job_resource_quota_exceeded', 'Too many bundle resources')
  if (out.reduce((sum, r) => sum + r.bytes, 0) > MAX_TOTAL_BYTES) throw resourceError(413, 'job_resource_quota_exceeded', 'Bundle resources exceed total size quota')
  return { resources: out }
}

/** Export a job's draft resources as text bundle entries (quota-limited, validated). */
export function exportResourceEntries(jobCode: string, resources: JobResources, draft: JobDraft): Array<{ path: string; sha256: string; bytes: number; content: string }> {
  const missing: string[] = []
  for (const ref of collectJobAssetRefs(draft)) {
    try {
      const p = parseJobAssetRef(ref)
      if (!resources.db.get('SELECT path FROM job_resources WHERE job_code = ? AND path = ?', [jobCode, p])) missing.push(p)
    } catch {
      missing.push(ref)
    }
  }
  if (missing.length > 0) throw resourceError(409, 'job_resource_missing', 'Draft references missing job resources', { paths: [...new Set(missing)] })
  const rows = resources.dbRows(jobCode)
  return rows.map((row) => {
    const r = resources.readFile(jobCode, row.path)
    return { path: r.path, sha256: r.sha256, bytes: r.bytes, content: r.content }
  })
}

export interface JobResourcesPluginConfig {
  root: string
  limits?: Partial<JobResourceLimits>
}

export const jobResourcesPlugin: Component<JobResourcesPluginConfig> = {
  name: 'eps-job-resources',
  inject: ['db'],
  apply(ctx: Context, config: JobResourcesPluginConfig) {
    const service = new JobResources({ db: ctx.db, root: config.root, limits: config.limits })
    ctx.provide('jobResources', service)
  },
}
