/** Read-only resolver for a job-scoped resource root bound to one run. */
export interface JobAssetsService {
  readonly jobCode: string
  readonly root: string
  readonly readOnly: true
  /** Resolve an existing regular file under this job root; rejects unsafe paths and symlink escapes. */
  resolve(relativePath: string): string
}

export const JOB_ASSET_PREFIX = 'job://'

export type JobAssetErrorCode =
  | 'invalid_asset_path'
  | 'job_asset_not_found'
  | 'job_resource_read_only'
  | 'job_asset_unavailable'
  | 'job_resource_missing'
  | 'job_resource_not_found'

export class JobAssetError extends Error {
  readonly code: JobAssetErrorCode
  constructor(code: JobAssetErrorCode, message: string) {
    super(message.includes(code) ? message : `${code}: ${message}`)
    this.name = 'JobAssetError'
    this.code = code
  }
}

export interface JobResourceFileInfo {
  path: string
  bytes: number
  sha256: string
  modifiedAt: string
}

export interface JobResourceReadResult extends JobResourceFileInfo {
  content: string
}

export interface JobResourceWriteResult {
  path: string
  sha256: string
  bytes: number
  created: boolean
}

export interface JobResourceListResult {
  items: JobResourceFileInfo[]
  resourcesDigest: string
}

export interface JobResourceArchiveInfo {
  id: string
  jobCode: string
  archivedAt: string
  archivedBy: string | null
  relativeDir: string
  manifest: unknown
}

export interface JobResourceArchiveRestoreResult {
  archiveId: string
  jobCode: string
  resourcesDigest: string
  restoredFiles: number
  restoredRevisions: number
}

export interface JobResourceMigrateItem {
  fromPath: string
  toPath?: string
}

export interface JobResourceMigrateItemResult {
  fromPath: string
  toPath: string
  action: 'create' | 'update' | 'unchanged' | 'would_create' | 'would_update' | 'unchanged_dry_run'
  sha256: string
  bytes: number
}

export interface JobResourceMigrateResult {
  dryRun: boolean
  items: JobResourceMigrateItemResult[]
  draft?: unknown
  resourcesDigest?: string
}

/** Host service for job-scoped resources (draft tree, revision snapshots, archives). */
export interface JobResourcesService {
  readonly root: string
  listFiles(jobCode: string): JobResourceListResult
  readFile(jobCode: string, path: string): JobResourceReadResult
  writeFile(jobCode: string, path: string, content: string, expectedSha256: string | null, actor: string | null): JobResourceWriteResult
  deleteFile(jobCode: string, path: string, actor: string | null): void
  draftAssets(jobCode: string): JobAssetsService
  revisionAssets(jobCode: string, revNo: number): JobAssetsService
  draftDigest(jobCode: string): string
  listArchives(): JobResourceArchiveInfo[]
  restoreArchive(archiveId: string, actor: string | null): Promise<JobResourceArchiveRestoreResult>
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const MAX_PATH_CHARS = 240
const MAX_PATH_SEGMENTS = 12

/** True when a config value uses the explicit job resource scope. */
export function isJobAssetRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(JOB_ASSET_PREFIX)
}

/** Strip `job://` and validate the relative resource path. Throws JobAssetError('invalid_asset_path'). */
export function parseJobAssetRef(ref: string): string {
  if (typeof ref !== 'string' || !ref.startsWith(JOB_ASSET_PREFIX)) {
    throw new JobAssetError('invalid_asset_path', 'job asset reference must start with job://')
  }
  return assertSafeJobAssetPath(ref.slice(JOB_ASSET_PREFIX.length))
}

/** Validate a relative POSIX path for job resource storage; returns it unchanged. */
export function assertSafeJobAssetPath(path: string): string {
  const fail = (reason: string): never => {
    throw new JobAssetError('invalid_asset_path', `invalid job resource path ${JSON.stringify(path)}: ${reason}`)
  }
  if (typeof path !== 'string' || path.length === 0) fail('path must be a non-empty string')
  if (path.length > MAX_PATH_CHARS) fail(`path exceeds ${MAX_PATH_CHARS} characters`)
  if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/.test(path)) fail('absolute, drive and home paths are not allowed')
  if (path.includes('\\')) fail('backslashes are not allowed')
  if (CONTROL_RE.test(path)) fail('control characters are not allowed')
  const segments = path.split('/')
  if (segments.length > MAX_PATH_SEGMENTS) fail(`path exceeds ${MAX_PATH_SEGMENTS} segments`)
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') fail('empty, dot and dot-dot segments are not allowed')
    if (segment.endsWith('.') || segment.endsWith(' ')) fail('segments must not end with a dot or space')
    if (segment.includes(':') || segment.includes('*') || segment.includes('?') || segment.includes('"') || segment.includes('<') || segment.includes('>') || segment.includes('|')) fail('segment contains a forbidden character')
    if (WINDOWS_RESERVED_NAME.test(segment)) fail('Windows reserved device names are not allowed')
    if (Buffer.byteLength(segment, 'utf8') > 240) fail('segment is too long')
  }
  return path
}
