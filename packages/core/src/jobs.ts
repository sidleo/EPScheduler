import type { Component, Context } from 'cordis'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type {
  AuditService,
  CreateJobInput,
  DbService,
  GraphService,
  GraphValidationResult,
  ImportApplyMultiResult,
  ImportPreviewResult,
  ImportedJobDefinition,
  ImportedJobPreview,
  Issue,
  JobDetail,
  JobDraft,
  JobAssignableUser,
  JobAuthorization,
  JobListQuery,
  JobResourceWriteResult,
  JobRevision,
  JobSummary,
  JobsService,
  Paginated,
  PluginPin,
  RunStatus,
} from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { parseJobAssetRef, type JobAssetsService } from '@epscheduler/sdk'
import { normalizeForComparison, normalizeDraftStrict, sanitizeDraft } from './normalize.js'
import type { NodeRegistry } from './nodes.js'
import {
  collectJobAssetRefs,
  exportResourceEntries,
  AsyncKeyedMutex,
  JobResources,
  parseBundleResources,
  rewriteDraftRefs,
  type SnapshotResult,
} from './job-resources.js'
import { isValidTimezone, parseScheduleDate } from './time.js'
import {
  isPlainObject,
  nowIso,
  paginate,
  parsePagination,
  randomToken,
  safeEqualText,
  safeJsonParse,
  sha256Hex,
  stableStringify,
} from './util.js'

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const DEFAULT_TIMEZONE = 'Asia/Shanghai'

/** Node type code whose legacy config still used the old `python` field. */
const LEGACY_SCRIPT_CODE = 'general.script'

/**
 * Import-only config normalisation for the old `general.script` node: the legacy `python`
 * interpreter field is renamed to `runtime` (an existing `runtime` wins and `python` is
 * dropped either way). `language` is intentionally not written — omitting it means Python.
 * Other nodes and all other config fields are left untouched.
 */
function normalizeLegacyNodeConfig(typeCode: unknown, config: unknown): unknown {
  if (typeCode !== LEGACY_SCRIPT_CODE || !isPlainObject(config)) return config
  if (!Object.prototype.hasOwnProperty.call(config, 'python')) return config
  const out: Record<string, unknown> = { ...config }
  if (!Object.prototype.hasOwnProperty.call(out, 'runtime') && out.python !== undefined) out.runtime = out.python
  delete out.python
  return out
}

export interface JobViewer {
  userId: number
  isAdmin: boolean
}

export interface JobRow {
  code: string
  draft_json: string
  enabled: number
  webhook_token_hash: string | null
  next_run_at: string | null
  created_at: string
  updated_at: string
  owner_user_id?: number | null
}

interface OwnerUserRow {
  id: number
  username: string
  display_name: string
  role: 'admin' | 'editor' | 'operator' | 'viewer'
  active: number
}

interface AuthorizationRow {
  user_id: number
  username: string
  display_name: string
  role: 'admin' | 'editor' | 'operator' | 'viewer'
  active: number
  granted_by: string | null
  created_at: string
}

interface RevisionRow {
  id: number
  job_code: string
  rev_no: number
  message: string
  definition_json: string
  host_version: string
  plugin_pins_json: string
  created_at: string
  created_by: string
  resources_digest?: string | null
}

interface LastRunRow {
  run_seq: number
  status: RunStatus
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
}

export interface JobsConfig {
  hostVersion: string
  defaultTimezone?: string
}

export interface ImportResourcesResult {
  ok: boolean
  issues: Issue[]
  resources: Array<{ path: string; sha256: string; bytes: number; content: string }>
}

export class Jobs implements JobsService {
  private schedulerBinding: ((jobCode: string, from?: Date) => string | null) | null = null
  /** Used only when Jobs is constructed without the JobResources service (core unit tests). */
  private readonly fallbackMutex = new AsyncKeyedMutex()

  constructor(
    private readonly deps: {
      db: DbService
      graph: GraphService
      nodes: NodeRegistry
      audit: AuditService
      hostVersion: string
      defaultTimezone?: string
      jobResources?: JobResources
    },
  ) {}

  /** Called by the scheduler once bound, so enable/draft/rollback keep next_run_at consistent. */
  bindScheduler(fn: (jobCode: string, from?: Date) => string | null): void {
    this.schedulerBinding = fn
  }

  private get db(): DbService {
    return this.deps.db
  }

  private withJobLock<T>(code: string, fn: () => T | Promise<T>): Promise<T> {
    const jr = this.deps.jobResources
    return jr ? jr.withJobLock(code, fn) : this.fallbackMutex.withLock(code, fn)
  }

  private withJobLocks<T>(codes: readonly string[], fn: () => T | Promise<T>): Promise<T> {
    const jr = this.deps.jobResources
    return jr ? jr.withJobLocks(codes, fn) : this.fallbackMutex.withLocks(codes, fn)
  }

  /** Read/write/delete a draft resource under the per-job mutex; re-checks job existence inside the lock. */
  async putResource(code: string, path: string, content: string, expectedSha256: string | null, actor: string | null, viewer?: JobViewer): Promise<JobResourceWriteResult> {
    return this.withJobLock(code, () => {
      this.requireVisibleRow(code, viewer)
      const jr = this.deps.jobResources
      if (!jr) throw new AppError(500, 'job_resources_unavailable', 'Job resources are not configured')
      return jr.writeFile(code, path, content, expectedSha256, actor)
    })
  }

  async deleteResource(code: string, path: string, actor: string | null, viewer?: JobViewer): Promise<void> {
    return this.withJobLock(code, () => {
      this.requireVisibleRow(code, viewer)
      const jr = this.deps.jobResources
      if (!jr) throw new AppError(500, 'job_resources_unavailable', 'Job resources are not configured')
      jr.deleteFile(code, path, actor)
    })
  }

  private get tz(): string {
    return this.deps.defaultTimezone ?? DEFAULT_TIMEZONE
  }

  // --- row mapping --------------------------------------------------------

  private mapRevision(row: RevisionRow): JobRevision {
    return {
      id: Number(row.id),
      jobCode: row.job_code,
      revNo: Number(row.rev_no),
      message: row.message,
      definition: normalizeForComparison(safeJsonParse(row.definition_json, {})),
      hostVersion: row.host_version,
      resourcesDigest: row.resources_digest ?? '',
      pluginPins: safeJsonParse<Record<string, PluginPin>>(row.plugin_pins_json, {}),
      createdAt: row.created_at,
      createdBy: row.created_by,
    }
  }

  private readRevisionRow(code: string): RevisionRow | undefined {
    return this.db.get<RevisionRow>(
      'SELECT * FROM job_revisions WHERE job_code = ? ORDER BY rev_no DESC LIMIT 1',
      [code],
    )
  }

  private rowToDetail(row: JobRow): JobDetail {
    const parsed = safeJsonParse<unknown>(row.draft_json, {})
    const draft = normalizeForComparison(parsed)
    const revisionRow = this.readRevisionRow(row.code)
    const revision = revisionRow ? this.mapRevision(revisionRow) : null
    const dirty = revision ? stableStringify(draft) !== stableStringify(revision.definition) : true
    const lastRunRow = this.db.get<LastRunRow>(
      'SELECT run_seq, status, started_at, finished_at, duration_ms FROM runs WHERE job_code = ? ORDER BY run_seq DESC LIMIT 1',
      [row.code],
    )
    const ownerRow = row.owner_user_id === null || row.owner_user_id === undefined
      ? undefined
      : this.db.get<OwnerUserRow>('SELECT id, username, display_name, role, active FROM users WHERE id = ?', [Number(row.owner_user_id)])
    return {
      code: row.code,
      name: draft.name,
      description: draft.description,
      group: draft.group,
      tags: draft.tags,
      owner: ownerRow?.username ?? '',
      ownerUserId: ownerRow ? Number(ownerRow.id) : null,
      enabled: Boolean(row.enabled),
      schedule: draft.schedule,
      schedules: draft.schedules,
      revisionNo: revision ? revision.revNo : null,
      revisionDirty: dirty,
      nextRunAt: row.next_run_at,
      lastRun: lastRunRow
        ? {
            runSeq: Number(lastRunRow.run_seq),
            status: lastRunRow.status,
            startedAt: lastRunRow.started_at,
            finishedAt: lastRunRow.finished_at,
            durationMs: lastRunRow.duration_ms === null ? null : Number(lastRunRow.duration_ms),
          }
        : null,
      updatedAt: row.updated_at,
      draft,
      webhookConfigured: Boolean(row.webhook_token_hash),
      revision,
      authorizations: this.authorizationsOf(row.code),
    }
  }

  private summaryOf(detail: JobDetail): JobSummary {
    const { draft: _draft, webhookConfigured: _w, revision: _r, authorizations: _a, ...summary } = detail
    return summary
  }

  private authorizationsOf(code: string): JobAuthorization[] {
    const rows = this.db.all<AuthorizationRow>(
      `SELECT u.id AS user_id, u.username, u.display_name, u.role, u.active, ja.granted_by, ja.created_at
       FROM job_authorizations ja JOIN users u ON u.id = ja.user_id
       WHERE ja.job_code = ? ORDER BY u.username ASC, u.id ASC`,
      [code],
    )
    return rows.map((row) => ({
      userId: Number(row.user_id),
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      active: Boolean(row.active),
      grantedBy: row.granted_by,
      createdAt: row.created_at,
    }))
  }

  private requireRow(code: string): JobRow {
    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [code])
    if (!row) throw ERR.notFound(`Job "${code}" not found`)
    return row
  }

  // --- CRUD ---------------------------------------------------------------

  list(query: JobListQuery = {}, viewer?: JobViewer): Paginated<JobSummary> {
    const { page, size } = parsePagination({ page: query.page, size: query.size })
    const rows = viewer && !viewer.isAdmin
      ? this.db.all<JobRow>(
          `SELECT * FROM jobs
           WHERE owner_user_id IN (SELECT id FROM users)
             AND (owner_user_id = ?
               OR code IN (SELECT job_code FROM job_authorizations WHERE user_id = ?))
           ORDER BY updated_at DESC, code ASC`,
          [viewer.userId, viewer.userId],
        )
      : this.db.all<JobRow>('SELECT * FROM jobs ORDER BY updated_at DESC, code ASC')
    let items = rows.map((row) => this.summaryOf(this.rowToDetail(row)))
    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : ''
    if (search) {
      items = items.filter((j) =>
        [j.code, j.name, j.description, j.group, j.owner, ...j.tags].some((v) => String(v ?? '').toLowerCase().includes(search)),
      )
    }
    if (typeof query.group === 'string' && query.group !== '') items = items.filter((j) => j.group === query.group)
    if (query.enabled !== undefined) items = items.filter((j) => j.enabled === query.enabled)
    return paginate(items, { page, size })
  }

  get(code: string): JobDetail | undefined {
    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [code])
    return row ? this.rowToDetail(row) : undefined
  }

  isVisibleTo(code: string, userId: number): boolean {
    const row = this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM jobs j
        WHERE j.code = ?
          AND EXISTS (SELECT 1 FROM users o WHERE o.id = j.owner_user_id)
          AND (j.owner_user_id = ? OR EXISTS (
            SELECT 1 FROM job_authorizations ja WHERE ja.job_code = j.code AND ja.user_id = ?
          ))`,
      [code, userId, userId],
    )
    return Boolean(row)
  }

  visibleJobCodes(userId: number): string[] {
    const rows = this.db.all<{ code: string }>(
      `SELECT code FROM jobs j
        WHERE j.owner_user_id = ?
          AND EXISTS (SELECT 1 FROM users o WHERE o.id = j.owner_user_id)
       UNION
       SELECT ja.job_code AS code
         FROM job_authorizations ja
         JOIN jobs j ON j.code = ja.job_code
        WHERE ja.user_id = ?
          AND EXISTS (SELECT 1 FROM users o WHERE o.id = j.owner_user_id)
       ORDER BY code ASC`,
      [userId, userId],
    )
    return rows.map((row) => row.code)
  }

  /** A non-admin may see a job only when it has an existing owner account and the caller is that owner or an explicit grantee. */
  private jobVisibleTo(row: JobRow, viewer: JobViewer): boolean {
    if (viewer.isAdmin) return true
    if (row.owner_user_id === null || row.owner_user_id === undefined) return false
    const ownerId = Number(row.owner_user_id)
    if (!Number.isInteger(ownerId) || ownerId < 1) return false
    if (!this.userExists(ownerId)) return false
    if (ownerId === viewer.userId) return true
    return Boolean(
      this.db.get('SELECT 1 FROM job_authorizations WHERE job_code = ? AND user_id = ?', [row.code, viewer.userId]),
    )
  }

  /** Visibility re-check performed inside the per-job mutex so a queued request cannot outlive a transfer/revocation. */
  private requireVisibleRow(code: string, viewer?: JobViewer): JobRow {
    const row = this.requireRow(code)
    if (viewer && !this.jobVisibleTo(row, viewer)) throw ERR.notFound(`Job "${code}" not found`)
    return row
  }

  listAssignableUsers(): JobAssignableUser[] {
    return this.db
      .all<OwnerUserRow>('SELECT id, username, display_name, role, active FROM users WHERE active = 1 ORDER BY id ASC')
      .map((row) => ({ id: Number(row.id), username: row.username, displayName: row.display_name, role: row.role }))
  }

  async setJobAccess(
    code: string,
    input: { ownerUserId?: number; authorizedUserIds?: number[] },
    actor: string | null,
    viewer?: JobViewer,
  ): Promise<JobDetail> {
    return this.withJobLock(code, () => this.setJobAccessLocked(code, input, actor, viewer))
  }

  private setJobAccessLocked(
    code: string,
    input: { ownerUserId?: number; authorizedUserIds?: number[] },
    actor: string | null,
    viewer?: JobViewer,
  ): JobDetail {
    const row = this.requireRow(code)
    if (viewer && !viewer.isAdmin) {
      if (!this.jobVisibleTo(row, viewer)) throw ERR.notFound(`Job "${code}" not found`)
      if (row.owner_user_id === null || row.owner_user_id === undefined || Number(row.owner_user_id) !== viewer.userId) {
        throw ERR.forbidden('Only the job owner or an administrator can manage access')
      }
    }
    const hasOwner = Object.prototype.hasOwnProperty.call(input, 'ownerUserId')
    const hasAuths = Object.prototype.hasOwnProperty.call(input, 'authorizedUserIds')
    if (!hasOwner && !hasAuths) throw ERR.invalidRequest('ownerUserId or authorizedUserIds is required')
    const currentOwnerId = row.owner_user_id === null || row.owner_user_id === undefined ? null : Number(row.owner_user_id)
    let nextOwnerId = currentOwnerId
    if (hasOwner) {
      const ownerUserId = input.ownerUserId
      if (typeof ownerUserId !== 'number' || !Number.isInteger(ownerUserId) || ownerUserId < 1) {
        throw ERR.invalidRequest('ownerUserId must be a positive integer')
      }
      if (!this.userExists(ownerUserId)) throw ERR.invalidRequest(`User ${ownerUserId} not found`)
      nextOwnerId = ownerUserId
    }
    let nextAuthIds: number[] | undefined
    if (hasAuths) {
      const raw = input.authorizedUserIds
      if (!Array.isArray(raw)) throw ERR.invalidRequest('authorizedUserIds must be an array of positive integers')
      const seen = new Set<number>()
      for (const value of raw) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
          throw ERR.invalidRequest('authorizedUserIds must be an array of positive integers')
        }
        if (!this.userExists(value)) throw ERR.invalidRequest(`User ${value} not found`)
        if (value !== nextOwnerId) seen.add(value)
      }
      nextAuthIds = [...seen].sort((a, b) => a - b)
    }
    if (hasAuths && nextAuthIds && nextAuthIds.length > 0 && nextOwnerId === null) {
      throw ERR.invalidRequest('Assign a job owner before authorizing users')
    }
    const previousAuths = hasAuths ? this.authorizationIdsOf(code) : []
    const ownerChanged = hasOwner && nextOwnerId !== currentOwnerId
    const authsChanged = hasAuths && stableStringify(previousAuths) !== stableStringify(nextAuthIds)
    if (!ownerChanged && !authsChanged) return this.rowToDetail(this.requireRow(code))
    this.db.transaction(() => {
      if (ownerChanged) {
        this.db.run('UPDATE jobs SET owner_user_id = ?, updated_at = ? WHERE code = ?', [nextOwnerId, nowIso(), code])
        if (nextOwnerId !== null) this.db.run('DELETE FROM job_authorizations WHERE job_code = ? AND user_id = ?', [code, nextOwnerId])
      }
      if (authsChanged && nextAuthIds) {
        this.db.run('DELETE FROM job_authorizations WHERE job_code = ?', [code])
        const now = nowIso()
        for (const userId of nextAuthIds) {
          this.db.run(
            'INSERT INTO job_authorizations (job_code, user_id, granted_by, created_at) VALUES (?, ?, ?, ?)',
            [code, userId, actor, now],
          )
        }
        this.db.run('UPDATE jobs SET updated_at = ? WHERE code = ?', [nowIso(), code])
      }
    })
    if (ownerChanged) {
      this.deps.audit.record({
        actor,
        action: 'job.owner.update',
        target: code,
        details: { code, fromUserId: currentOwnerId, toUserId: nextOwnerId },
      })
    }
    if (authsChanged && nextAuthIds) {
      const before = new Set(previousAuths)
      const after = new Set(nextAuthIds)
      this.deps.audit.record({
        actor,
        action: 'job.authorization.update',
        target: code,
        details: {
          code,
          userIds: nextAuthIds,
          added: nextAuthIds.filter((id) => !before.has(id)),
          removed: previousAuths.filter((id) => !after.has(id)),
        },
      })
    }
    return this.rowToDetail(this.requireRow(code))
  }

  private userExists(userId: number): boolean {
    return Boolean(this.db.get('SELECT id FROM users WHERE id = ?', [userId]))
  }

  private authorizationIdsOf(code: string): number[] {
    return this.db
      .all<{ user_id: number }>('SELECT user_id FROM job_authorizations WHERE job_code = ? ORDER BY user_id ASC', [code])
      .map((row) => Number(row.user_id))
  }

  async create(input: CreateJobInput, actor: string): Promise<JobDetail> {
    const code = isPlainObject(input) && typeof input.code === 'string' ? input.code : ''
    if (CODE_RE.test(code)) return this.withJobLock(code, () => this.createLocked(input, actor))
    return this.createLocked(input, actor)
  }

  private createLocked(input: CreateJobInput, actor: string): JobDetail {
    if (!isPlainObject(input)) throw ERR.invalidRequest('Invalid job payload')
    const { code, name } = input
    if (typeof code !== 'string' || !CODE_RE.test(code)) {
      throw ERR.invalidRequest('code must be 1-64 characters: letters, digits, dot, underscore or dash, starting with a letter or digit')
    }
    if (typeof name !== 'string' || name.trim() === '') throw ERR.invalidRequest('name is required')
    if (input.description !== undefined && typeof input.description !== 'string') throw ERR.invalidRequest('description must be a string')
    if (input.group !== undefined && typeof input.group !== 'string') throw ERR.invalidRequest('group must be a string')
    const existing = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE code = ?', [code])
    if (existing) throw ERR.conflict(`Job "${code}" already exists`, 'job_exists')
    const now = nowIso()
    const draft: JobDraft = {
      name,
      description: input.description ?? '',
      group: input.group ?? '',
      tags: [],
      schedule: { kind: 'manual', timezone: this.tz },
      schedules: [{ kind: 'manual', timezone: this.tz }],
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
      defaultParams: {},
      variableDefs: [],
      retryNum: 0,
      nodeTimeoutSeconds: 300,
      runTimeoutSeconds: 3600,
      graph: { nodes: [], edges: [], hooks: [] },
    }
    const ownerUserId = this.resolveUserId(actor) ?? null
    this.db.run(
      'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, NULL, NULL, ?, ?, ?)',
      [code, JSON.stringify(draft), now, now, ownerUserId],
    )
    this.deps.jobResources?.prepareJob(code)
    this.deps.audit.record({ actor, action: 'job.create', target: code, details: { code, name } })
    return this.rowToDetail(this.requireRow(code))
  }

  saveDraft(code: string, draftInput: JobDraft, actor?: string | null, viewer?: JobViewer): Promise<JobDetail> {
    return this.withJobLock(code, () => this.saveDraftLocked(code, draftInput, actor, viewer))
  }

  private saveDraftLocked(code: string, draftInput: JobDraft, actor?: string | null, viewer?: JobViewer): JobDetail {
    this.requireVisibleRow(code, viewer)
    const draft = normalizeDraftStrict(draftInput)
    this.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(draft), nowIso(), code])
    this.refreshNextRun(code)
    this.deps.audit.record({ actor: actor ?? null, action: 'job.update', target: code, details: { code, name: draft.name, nodes: draft.graph.nodes.length } })
    return this.rowToDetail(this.requireRow(code))
  }

  remove(code: string, actor?: string | null, viewer?: JobViewer): Promise<void> {
    return this.withJobLock(code, () => this.removeLocked(code, actor, viewer))
  }

  private removeLocked(code: string, actor?: string | null, viewer?: JobViewer): void {
    const row = this.requireVisibleRow(code, viewer)
    if (row.enabled) throw ERR.conflict('Disable the job before deleting it', 'job_enabled')
    const active = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM runs WHERE job_code = ? AND status IN ('pending', 'running')",
      [code],
    )
    if (Number(active?.c ?? 0) > 0) throw ERR.conflict('The job has active runs; stop them before deleting it', 'job_has_active_run')
    const jr = this.deps.jobResources
    const archive = jr?.archiveJob(code, actor ?? null)
    try {
      this.db.run('DELETE FROM jobs WHERE code = ?', [code])
    } catch (err) {
      if (jr && archive) jr.rollbackArchive(archive)
      throw err
    }
    if (jr && archive) {
      this.deps.audit.record({ actor: actor ?? null, action: 'job.resource.archive', target: code, details: { archiveId: archive.id, jobCode: code, relativeDir: archive.relativeDir } })
    }
    this.deps.audit.record({ actor: actor ?? null, action: 'job.delete', target: code, details: { code } })
  }

  // --- validation & publishing -------------------------------------------

  private structuralIssues(input: unknown): { draft: JobDraft | null; issues: Issue[] } {
    const { draft, errors } = sanitizeDraft(input)
    if (errors.length === 0) return { draft, issues: [] }
    const issues: Issue[] = errors.map((e) => {
      let scope: Issue['scope'] = 'graph'
      if (e.field.startsWith('schedule')) scope = 'schedule'
      else if (e.field.startsWith('graph.nodes') || e.field === 'graph.nodes') scope = 'node'
      else if (e.field.startsWith('graph.edges') || e.field === 'graph.edges') scope = 'edge'
      else if (e.field.startsWith('graph.hooks') || e.field === 'graph.hooks') scope = 'hook'
      return { level: 'error', code: 'invalid_draft', message: e.field ? `${e.field}: ${e.message}` : e.message, field: e.field || undefined, scope }
    })
    return { draft: null, issues }
  }

  /** Resolve a user id from an actor username ('' / unknown / non-user actors resolve to undefined). */
  private resolveUserId(actor?: string | null): number | undefined {
    if (typeof actor !== 'string' || actor.trim() === '') return undefined
    const row = this.db.get<{ id: number }>('SELECT id FROM users WHERE username = ?', [actor])
    return row ? Number(row.id) : undefined
  }

  async validate(code: string, draftInput?: JobDraft, actor?: string | null): Promise<GraphValidationResult> {
    const row = this.requireRow(code)
    let draft: JobDraft
    let structural: Issue[] = []
    if (draftInput !== undefined && draftInput !== null) {
      const existing = normalizeForComparison(safeJsonParse(row.draft_json, {}))
      const result = this.structuralIssues(draftInput)
      structural = result.issues
      draft = result.draft ?? existing
    } else {
      draft = normalizeForComparison(safeJsonParse(row.draft_json, {}))
    }
    let result: GraphValidationResult
    if (structural.length > 0) {
      result = { ok: false, issues: structural }
    } else {
      result = await this.deps.graph.validate(draft, { userId: this.resolveUserId(actor) })
    }
    const resourceIssues = this.jobResourceIssues(code, draft)
    if (resourceIssues.length > 0) {
      const issues = [...result.issues, ...resourceIssues]
      result = { ok: false, issues }
    }
    this.deps.audit.record({
      actor: actor ?? null,
      action: 'job.validate',
      target: code,
      details: { ok: result.ok, errors: result.issues.filter((i) => i.level === 'error').length, warnings: result.issues.filter((i) => i.level === 'warning').length },
    })
    return result
  }

  /** Provider pins for the node/hook type codes actually used by the draft. */
  buildPins(draft: JobDraft): Record<string, PluginPin> {
    const pins: Record<string, PluginPin> = {}
    const codes = new Set<string>()
    for (const n of draft.graph.nodes) codes.add(n.typeCode)
    for (const h of draft.graph.hooks) codes.add(h.typeCode)
    for (const code of codes) {
      const provider = this.deps.nodes.providerOf(code)
      if (!provider) continue
      const pin: PluginPin = { version: provider.version }
      if (provider.sha256) pin.sha256 = provider.sha256
      pins[provider.name] = pin
    }
    return pins
  }

  private insertRevision(code: string, draft: JobDraft, message: string, actor: string, resourcesDigest = '', fixedRevNo?: number): JobRevision {
    const pins = this.buildPins(draft)
    const maxRow = this.db.get<{ m: number | null }>('SELECT MAX(rev_no) AS m FROM job_revisions WHERE job_code = ?', [code])
    const revNo = fixedRevNo ?? Number(maxRow?.m ?? 0) + 1
    const now = nowIso()
    this.db.run(
      'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by, resources_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [code, revNo, message ?? '', JSON.stringify(draft), this.deps.hostVersion, JSON.stringify(pins), now, actor, resourcesDigest],
    )
    const row = this.db.get<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? AND rev_no = ?', [code, revNo])!
    return this.mapRevision(row)
  }

  publish(code: string, message: string | undefined, actor: string, viewer?: JobViewer): Promise<JobRevision> {
    return this.withJobLock(code, () => this.publishLocked(code, message, actor, viewer))
  }

  private async publishLocked(code: string, message: string | undefined, actor: string, viewer?: JobViewer): Promise<JobRevision> {
    const row = this.requireVisibleRow(code, viewer)
    const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}))
    const result = await this.deps.graph.validate(draft, { userId: this.resolveUserId(actor) })
    if (!result.ok) {
      const resourceIssues = result.issues.filter((i) => i.code === 'job_resource_missing' || i.code === 'invalid_asset_path')
      if (resourceIssues.length > 0) {
        throw new AppError(422, 'job_resource_validation_failed', 'Job resource validation failed (job_resource_validation_failed)', { issues: result.issues, paths: resourceIssues.map((i) => i.field ?? i.message) })
      }
      throw ERR.validation('Job draft failed validation', { issues: result.issues })
    }
    if (message !== undefined && message !== null && typeof message !== 'string') throw ERR.invalidRequest('message must be a string')
    // The lock is held across graph.validate; re-read the draft to guarantee the snapshot
    // matches the definition written to job_revisions even if an unlocked DB change occurred.
    const latestRow = this.requireRow(code)
    const latestDraft = normalizeForComparison(safeJsonParse(latestRow.draft_json, {}))
    if (stableStringify(latestDraft) !== stableStringify(draft)) {
      throw new AppError(409, 'job_resource_conflict', 'Job draft changed during publish; retry publish (job_resource_conflict)')
    }
    const jr = this.deps.jobResources
    const maxRow = this.db.get<{ m: number | null }>('SELECT MAX(rev_no) AS m FROM job_revisions WHERE job_code = ?', [code])
    const nextRevNo = Number(maxRow?.m ?? 0) + 1
    let snapshot: SnapshotResult | null = null
    if (jr) {
      try {
        snapshot = jr.snapshotPublish(code, nextRevNo, actor)
      } catch (err) {
        if (err instanceof AppError && err.code === 'job_resource_missing') {
          throw new AppError(422, 'job_resource_validation_failed', err.message, err.details)
        }
        if (err instanceof AppError && (err.code === 'job_resource_validation_failed' || err.code === 'invalid_asset_path' || err.code === 'job_resource_conflict')) {
          throw new AppError(422, 'job_resource_validation_failed', err.message, { paths: err.details ?? null })
        }
        throw err
      }
    }
    let revision: JobRevision
    try {
      revision = this.deps.db.transaction(() => {
        const rev = this.insertRevision(code, draft, message ?? '', actor, snapshot?.digest ?? '', jr ? nextRevNo : undefined)
        if (jr && snapshot) jr.writeRevisionRows(code, rev.revNo, snapshot.items)
        this.db.run('UPDATE jobs SET updated_at = ? WHERE code = ?', [nowIso(), code])
        return rev
      })
    } catch (err) {
      if (jr) jr.discardSnapshot(code, nextRevNo)
      throw err
    }
    this.deps.audit.record({
      actor,
      action: 'job.publish',
      target: code,
      details: { revNo: revision.revNo, providers: Object.keys(revision.pluginPins), resourcesDigest: revision.resourcesDigest, resourceCount: snapshot?.items.length ?? 0 },
    })
    this.refreshNextRun(code)
    return revision
  }

  revisions(code: string): JobRevision[] {
    this.requireRow(code)
    const rows = this.db.all<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? ORDER BY rev_no DESC', [code])
    return rows.map((r) => this.mapRevision(r))
  }

  getRevision(code: string, revNo: number): JobRevision | undefined {
    const row = this.db.get<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? AND rev_no = ?', [code, revNo])
    return row ? this.mapRevision(row) : undefined
  }

  latestRevision(code: string): JobRevision | undefined {
    const row = this.readRevisionRow(code)
    return row ? this.mapRevision(row) : undefined
  }

  rollback(code: string, revNo: number, actor?: string | null, viewer?: JobViewer): Promise<JobDetail> {
    return this.withJobLock(code, () => this.rollbackLocked(code, revNo, actor, viewer))
  }

  private rollbackLocked(code: string, revNo: number, actor?: string | null, viewer?: JobViewer): JobDetail {
    const row = this.requireVisibleRow(code, viewer)
    if (!Number.isInteger(revNo)) throw ERR.invalidRequest('revNo must be an integer')
    const target = this.db.get<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? AND rev_no = ?', [code, revNo])
    if (!target) throw ERR.notFound(`Revision ${revNo} of job "${code}" not found`, 'revision_not_found')
    const definition = normalizeForComparison(safeJsonParse(target.definition_json, {}))
    const restored = this.deps.jobResources?.restoreDraft(code, revNo)
    this.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(definition), nowIso(), code])
    this.refreshNextRun(code)
    this.deps.audit.record({ actor: actor ?? null, action: 'job.rollback', target: code, details: { revNo, currentRevNo: row.code ? this.readRevisionRow(code)?.rev_no ?? null : null, resourcesDigest: restored?.digest ?? '' } })
    return this.rowToDetail(this.requireRow(code))
  }

  // --- scheduling switch ---------------------------------------------------

  private refreshNextRun(code: string): void {
    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [code])
    if (!row) return
    if (!row.enabled) {
      if (row.next_run_at !== null) this.db.run('UPDATE jobs SET next_run_at = NULL, schedule_states_json = NULL WHERE code = ?', [code])
      return
    }
    if (this.schedulerBinding) this.schedulerBinding(code, new Date())
  }

  setEnabled(code: string, enabled: boolean, actor?: string | null): JobDetail {
    const row = this.requireRow(code)
    if (typeof enabled !== 'boolean') throw ERR.invalidRequest('enabled must be a boolean')
    if (enabled) {
      const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}))
      const scheduleIssues = this.deps.graph.validateSchedules(draft.schedules).filter((i) => i.level === 'error')
      if (scheduleIssues.length > 0) throw ERR.validation('Job schedule is invalid', { issues: scheduleIssues })
    }
    this.db.run('UPDATE jobs SET enabled = ?, updated_at = ? WHERE code = ?', [enabled ? 1 : 0, nowIso(), code])
    if (!enabled) {
      this.db.run('UPDATE jobs SET next_run_at = NULL, schedule_states_json = NULL WHERE code = ?', [code])
    } else if (this.schedulerBinding) {
      this.schedulerBinding(code, new Date())
    }
    this.deps.audit.record({ actor: actor ?? null, action: enabled ? 'job.enable' : 'job.disable', target: code, details: { code } })
    return this.rowToDetail(this.requireRow(code))
  }

  // --- webhook tokens ------------------------------------------------------

  rotateWebhookToken(code: string, actor?: string | null): string {
    this.requireRow(code)
    const token = randomToken(32)
    this.db.run('UPDATE jobs SET webhook_token_hash = ?, updated_at = ? WHERE code = ?', [sha256Hex(token), nowIso(), code])
    this.deps.audit.record({ actor: actor ?? null, action: 'job.webhook_token.rotate', target: code, details: { code } })
    return token
  }

  getWebhookConfigured(code: string): boolean {
    const row = this.requireRow(code)
    return Boolean(row.webhook_token_hash)
  }

  findJobByWebhookToken(token: string): { code: string } | undefined {
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return undefined
    const hash = sha256Hex(token)
    const row = this.db.get<{ code: string; webhook_token_hash: string | null }>(
      'SELECT code, webhook_token_hash FROM jobs WHERE webhook_token_hash = ?',
      [hash],
    )
    if (!row || !row.webhook_token_hash) return undefined
    // Constant-time confirmation of the stored hash.
    if (!safeEqualText(hash, row.webhook_token_hash)) return undefined
    return { code: row.code }
  }

  // --- job resources / copy / export bundle --------------------------------

  private jobResourceIssues(code: string, draft: JobDraft): Issue[] {
    const jr = this.deps.jobResources
    const issues: Issue[] = []
    const rows = jr ? jr.dbRows(code) : []
    const available = new Set(rows.map((r) => r.path))
    const visit = (config: Record<string, unknown> | undefined, nodeKey?: string): void => {
      if (!config) return
      const refs = collectJobAssetRefs({ graph: { nodes: [{ nodeKey: nodeKey ?? '', config }], hooks: [] } } as unknown as JobDraft)
      for (const ref of refs) {
        let path: string
        try {
          path = parseJobAssetRef(ref)
        } catch (err) {
          issues.push({ level: 'error', code: 'invalid_asset_path', message: err instanceof Error ? err.message : String(err), ...(nodeKey ? { nodeKey } : {}), scope: 'node' })
          continue
        }
        if (jr && !available.has(path)) {
          issues.push({ level: 'error', code: 'job_resource_missing', message: `job_resource_missing: job://${path} does not exist in job "${code}" draft resources`, ...(nodeKey ? { nodeKey } : {}), scope: 'node', field: path })
        }
      }
    }
    for (const node of draft.graph?.nodes ?? []) visit(node.config, node.nodeKey)
    for (const hook of draft.graph?.hooks ?? []) visit(hook.config)
    return issues
  }

  /** Validate and summarize optional import resources (array or full bundle document). */
  parseImportResources(input: unknown): ImportResourcesResult {
    try {
      const parsed = parseBundleResources(input)
      return { ok: true, issues: [], resources: parsed.resources }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const code = err instanceof AppError ? err.code : 'job_resource_validation_failed'
      return { ok: false, resources: [], issues: [{ level: 'error', code, message, scope: 'graph' }] }
    }
  }

  private resourceBundleIssues(draft: JobDraft, label: string, resources: ReadonlyArray<{ path: string }>): Issue[] {
    const available = new Set(resources.map((r) => r.path))
    const issues: Issue[] = []
    for (const ref of collectJobAssetRefs(draft)) {
      let path: string
      try {
        path = parseJobAssetRef(ref)
      } catch (err) {
        issues.push({ level: 'error', code: 'invalid_asset_path', message: `[${label}] ${err instanceof Error ? err.message : String(err)}`, scope: 'node' })
        continue
      }
      if (!available.has(path)) {
        issues.push({ level: 'error', code: 'job_resource_missing', message: `[${label}] job_resource_missing: job://${path} is not present in imported resources`, scope: 'node', field: path })
      }
    }
    return issues
  }

  /** Copy draft definition + draft resources to a new disabled job (no revisions/history/webhook token). */
  async copy(code: string, newCode: string, name: string | undefined, actor: string, viewer?: JobViewer): Promise<JobDetail> {
    const lockKey = typeof newCode === 'string' && newCode !== '' ? newCode : '__invalid_copy_target__'
    return this.withJobLocks([code, lockKey], () => this.copyLocked(code, newCode, name, actor, viewer))
  }

  private copyLocked(code: string, newCode: string, name: string | undefined, actor: string, viewer?: JobViewer): JobDetail {
    const source = this.requireVisibleRow(code, viewer)
    if (typeof newCode !== 'string' || !CODE_RE.test(newCode)) throw ERR.invalidRequest('code must be 1-64 characters: letters, digits, dot, underscore or dash, starting with a letter or digit')
    if (this.db.get('SELECT code FROM jobs WHERE code = ?', [newCode])) throw ERR.conflict(`Job "${newCode}" already exists`, 'job_exists')
    const sourceDraft = normalizeForComparison(safeJsonParse(source.draft_json, {}))
    if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) throw ERR.invalidRequest('name must be a non-empty string')
    const draft: JobDraft = { ...JSON.parse(JSON.stringify(sourceDraft)), name: name ?? sourceDraft.name }
    const jr = this.deps.jobResources
    const now = nowIso()
    const ownerUserId = this.resolveUserId(actor) ?? null
    try {
      this.db.transaction(() => {
        this.db.run('INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, NULL, NULL, ?, ?, ?)', [newCode, JSON.stringify(draft), now, now, ownerUserId])
        if (jr) {
          jr.prepareJob(newCode)
          for (const row of jr.dbRows(code)) {
            const file = jr.readFile(code, row.path)
            jr.writeFile(newCode, file.path, file.content, null, actor)
          }
        }
      })
    } catch (err) {
      if (jr) try { jr.prepareJob(newCode) } catch { /* ignore */ }
      throw err
    }
    this.deps.audit.record({ actor, action: 'job.copy', target: newCode, details: { from: code, to: newCode, resources: jr ? jr.dbRows(newCode).length : 0 } })
    return this.rowToDetail(this.requireRow(newCode))
  }

  /** Export a self-contained text resource bundle. */
  exportBundle(code: string): { format: 'eps-job-bundle'; version: 1; definition: JobDraft; resources: Array<{ path: string; sha256: string; bytes: number; content: string }> } {
    const detail = this.get(code)
    if (!detail) throw ERR.notFound(`Job "${code}" not found`)
    const jr = this.deps.jobResources
    const resources = jr ? exportResourceEntries(code, jr, detail.draft) : []
    return { format: 'eps-job-bundle', version: 1, definition: detail.draft, resources }
  }

  /** Copy selected personal files into the job draft and optionally rewrite draft refs to job://. */
  async migrateResources(
    code: string,
    actor: string,
    actorId: number,
    personalRoot: string,
    items: Array<{ fromPath: string; toPath?: string; expectedSha256?: string | null }>,
    rewriteConfig: boolean,
    dryRun: boolean,
    viewer?: JobViewer,
  ): Promise<{ dryRun: boolean; items: Array<{ fromPath: string; toPath: string; action: string; sha256: string; bytes: number }>; draft?: JobDraft; resourcesDigest: string }> {
    return this.withJobLock(code, () => this.migrateResourcesLocked(code, actor, actorId, personalRoot, items, rewriteConfig, dryRun, viewer))
  }

  private migrateResourcesLocked(
    code: string,
    actor: string,
    actorId: number,
    personalRoot: string,
    items: Array<{ fromPath: string; toPath?: string; expectedSha256?: string | null }>,
    rewriteConfig: boolean,
    dryRun: boolean,
    viewer?: JobViewer,
  ): { dryRun: boolean; items: Array<{ fromPath: string; toPath: string; action: string; sha256: string; bytes: number }>; draft?: JobDraft; resourcesDigest: string } {
    const row = this.requireVisibleRow(code, viewer)
    const jr = this.deps.jobResources
    if (!jr) throw new AppError(500, 'job_resources_unavailable', 'Job resources are not configured')
    const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}))
    const result = jr.migrateFromPersonal(code, actorId, personalRoot, items, rewriteConfig, dryRun, draft)
    if (!dryRun && result.changed) {
      const next = normalizeDraftStrict(result.draft)
      this.db.transaction(() => {
        this.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(next), nowIso(), code])
        this.refreshNextRun(code)
      })
    }
    this.deps.audit.record({ actor, action: 'job.resource.migrate', target: code, details: { dryRun, rewriteConfig, items: result.items.map((i) => ({ fromPath: i.fromPath, toPath: i.toPath, action: i.action, sha256: i.sha256, bytes: i.bytes })), resourcesDigest: result.resourcesDigest } })
    return { dryRun, items: result.items, ...(dryRun || rewriteConfig ? { draft: result.draft } : {}), resourcesDigest: result.resourcesDigest }
  }

  // --- export / import -----------------------------------------------------

  exportYaml(code: string): { format: 'yaml'; yaml: string; definition: JobDraft } {
    const detail = this.get(code)
    if (!detail) throw ERR.notFound(`Job "${code}" not found`)
    const doc = { code, ...detail.draft }
    return {
      format: 'yaml',
      yaml: stringifyYaml(doc, { lineWidth: 0 }),
      definition: detail.draft,
    }
  }

  private mapLegacySchedule(raw: unknown): unknown {
    const kindSynonyms: Record<string, string> = {
      manual: 'manual',
      none: 'manual',
      cron: 'cron',
      interval: 'interval',
      date: 'date',
      once: 'date',
      one_time: 'date',
      at: 'date',
    }
    const defaultTz = this.tz
    if (raw === undefined || raw === null) return { kind: 'manual', timezone: defaultTz }
    if (typeof raw === 'string') {
      const s = raw.trim()
      const kind = kindSynonyms[s.toLowerCase()]
      if (kind === 'manual') return { kind: 'manual', timezone: defaultTz }
      if (kind === 'date') return { kind: 'date', runDate: s, timezone: defaultTz }
      if (parseScheduleDate(s, defaultTz) && /^\d{4}-\d{2}-\d{2}/.test(s)) return { kind: 'date', runDate: s, timezone: defaultTz }
      return { kind: 'cron', cron: s, timezone: defaultTz, misfireGraceSeconds: 86340, coalesce: true }
    }
    if (!isPlainObject(raw)) return { kind: 'manual', timezone: defaultTz }
    const s = raw
    const rawKind = String(s.kind ?? s.type ?? s.mode ?? 'manual').toLowerCase()
    const kind = kindSynonyms[rawKind] ?? rawKind
    const timezone = typeof s.timezone === 'string' ? s.timezone : typeof s.tz === 'string' ? s.tz : defaultTz
    if (kind === 'cron') {
      return {
        kind: 'cron',
        cron: s.cron ?? s.cron_expression ?? s.expression ?? s.cronExpression ?? '',
        timezone,
        misfireGraceSeconds: s.misfire_grace_seconds ?? s.misfireGraceSeconds ?? 86340,
        coalesce: s.coalesce ?? true,
      }
    }
    if (kind === 'interval') {
      return {
        kind: 'interval',
        intervalSeconds: s.interval_seconds ?? s.intervalSeconds ?? s.interval ?? 0,
        timezone,
        misfireGraceSeconds: s.misfire_grace_seconds ?? s.misfireGraceSeconds ?? 86340,
        coalesce: s.coalesce ?? true,
      }
    }
    if (kind === 'date') {
      return { kind: 'date', runDate: s.run_date ?? s.runDate ?? s.date ?? s.at ?? '', timezone }
    }
    return { kind: 'manual', timezone }
  }

  private mapLegacyConcurrency(raw: unknown): unknown {
    if (!isPlainObject(raw)) return { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 }
    const c = raw
    return {
      policy: c.policy ?? 'allow',
      queueLimit: c.queue_limit ?? c.queueLimit ?? 0,
      maxParallelNodes: c.max_parallel_nodes ?? c.maxParallelNodes ?? 4,
    }
  }

  private mapResource(raw: unknown): Record<string, string> | undefined {
    if (!isPlainObject(raw)) return undefined
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined || v === '') continue
      const camelKey = k.replace(/_([a-zA-Z0-9])/g, (_m, ch: string) => ch.toUpperCase())
      out[camelKey] = typeof v === 'string' ? v : String(v)
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  private mapPos(raw: unknown): { x: number; y: number } | undefined {
    if (Array.isArray(raw) && raw.length >= 2 && typeof raw[0] === 'number' && typeof raw[1] === 'number') {
      return { x: raw[0], y: raw[1] }
    }
    if (isPlainObject(raw) && typeof raw.x === 'number' && typeof raw.y === 'number') return { x: raw.x, y: raw.y }
    return undefined
  }

  private mapLegacyNode(raw: unknown): unknown {
    if (!isPlainObject(raw)) return raw
    const n = raw
    const typeCode = n.type_code ?? n.typeCode
    const node: Record<string, unknown> = {
      nodeKey: n.node_key ?? n.nodeKey,
      typeCode,
      config: normalizeLegacyNodeConfig(typeCode, n.config ?? {}),
      retryOverride: n.retry_override ?? n.retryOverride ?? null,
      retryIntervalSeconds:
        n.retry_interval_s ?? n.retry_interval_seconds ?? n.retryIntervalSeconds ?? null,
      timeoutOverride: n.timeout_override ?? n.timeoutOverride ?? null,
    }
    if (typeof n.title === 'string' && n.title !== '') node.title = n.title
    const resource = this.mapResource(n.resource)
    if (resource) node.resource = resource
    const pos = this.mapPos(n.pos)
    if (pos) node.pos = pos
    return node
  }

  private mapLegacyEdge(raw: unknown): unknown {
    if (!isPlainObject(raw)) return raw
    return {
      fromNodeKey: raw.from_node_key ?? raw.fromNodeKey,
      toNodeKey: raw.to_node_key ?? raw.toNodeKey,
      condition: raw.condition ?? null,
    }
  }

  private mapLegacyHook(raw: unknown): unknown {
    if (!isPlainObject(raw)) return raw
    const action = isPlainObject(raw.action) ? raw.action : raw
    const typeCode = action.type_code ?? action.typeCode ?? action.type ?? raw.type_code ?? raw.typeCode
    const hook: Record<string, unknown> = {
      event: raw.event,
      typeCode,
      config: normalizeLegacyNodeConfig(typeCode, action.config ?? raw.config ?? {}),
    }
    const title = raw.title ?? action.title
    if (typeof title === 'string' && title !== '') hook.title = title
    return hook
  }

  private mapLegacyGraph(raw: unknown): unknown {
    if (!isPlainObject(raw)) return { nodes: [], edges: [], hooks: [] }
    return {
      nodes: Array.isArray(raw.nodes) ? raw.nodes.map((n) => this.mapLegacyNode(n)) : [],
      edges: Array.isArray(raw.edges) ? raw.edges.map((e) => this.mapLegacyEdge(e)) : [],
      hooks: Array.isArray(raw.hooks) ? raw.hooks.map((h) => this.mapLegacyHook(h)) : [],
    }
  }

  /**
   * Flat v1 exports are already camelCase and pass through unchanged, except that a residual
   * legacy `python` field on a `general.script` node/hook config is still normalised to
   * `runtime` (old exports and drafts created before the rename may carry it).
   */
  private normalizeExportGraphConfigs(raw: unknown): unknown {
    if (!isPlainObject(raw)) return raw
    const out: Record<string, unknown> = { ...raw }
    if (Array.isArray(raw.nodes)) {
      out.nodes = raw.nodes.map((node) =>
        isPlainObject(node) && node.typeCode === LEGACY_SCRIPT_CODE ? { ...node, config: normalizeLegacyNodeConfig(node.typeCode, node.config) } : node,
      )
    }
    if (Array.isArray(raw.hooks)) {
      out.hooks = raw.hooks.map((hook) =>
        isPlainObject(hook) && hook.typeCode === LEGACY_SCRIPT_CODE ? { ...hook, config: normalizeLegacyNodeConfig(hook.typeCode, hook.config) } : hook,
      )
    }
    return out
  }

  private async mapImport(yamlText: string, actor: string, resources: ReadonlyArray<{ path: string }> = []): Promise<{
    multi: boolean
    candidates: Array<{ code: string; definition?: ImportedJobDefinition; draft?: JobDraft; enabled: boolean; webhookToken: string | null; issues: Issue[] }>
    topIssues: Issue[]
    yamlError: boolean
  }> {
    const topIssues: Issue[] = []
    let doc: unknown
    try {
      doc = parseYaml(yamlText)
    } catch (err) {
      return {
        multi: false,
        candidates: [],
        topIssues: [{ level: 'error', code: 'invalid_yaml', message: `Invalid YAML: ${err instanceof Error ? err.message : String(err)}`, scope: 'graph' }],
        yamlError: true,
      }
    }
    if (!isPlainObject(doc)) {
      return {
        multi: false,
        candidates: [],
        topIssues: [{ level: 'error', code: 'invalid_yaml', message: 'YAML document must be a mapping', scope: 'graph' }],
        yamlError: true,
      }
    }

    let rawEntries: Array<{ rawDraft: Record<string, unknown>; enabled: boolean; webhookToken: string | null }> = []
    let multi = false
    if (Array.isArray(doc.jobs)) {
      multi = doc.jobs.length > 1
      for (const entry of doc.jobs) {
        if (!isPlainObject(entry)) {
          topIssues.push({ level: 'error', code: 'invalid_import_entry', message: 'jobs[] entries must be mappings', scope: 'graph' })
          continue
        }
        const job = isPlainObject(entry.job) ? entry.job : {}
        const graph = isPlainObject(entry.graph) ? entry.graph : {}
        const webhookToken = typeof job.webhook_token === 'string' && job.webhook_token !== '' ? job.webhook_token : null
        rawEntries.push({
          enabled: job.enabled === true,
          webhookToken,
          rawDraft: {
            code: job.code,
            name: job.name,
            description: job.description ?? '',
            group: job.group_name ?? job.group ?? '',
            tags: job.tags ?? [],
            schedule: this.mapLegacySchedule(job.schedule),
            concurrency: this.mapLegacyConcurrency(job.concurrency),
            defaultParams: job.default_params ?? job.defaultParams ?? {},
            variableDefs: job.variable_defs ?? job.variableDefs ?? [],
            retryNum: job.retry_num ?? job.retryNum ?? 0,
            // Legacy ORM default for node_timeout_seconds is 0 (no timeout); new jobs still default to 300.
            nodeTimeoutSeconds: job.node_timeout_seconds ?? job.nodeTimeoutSeconds ?? 0,
            runTimeoutSeconds: job.run_timeout_seconds ?? job.runTimeoutSeconds ?? 3600,
            graph: this.mapLegacyGraph(graph),
          },
        })
      }
    } else {
      if (!('code' in doc)) {
        topIssues.push({ level: 'error', code: 'invalid_import', message: 'YAML must be a v1 job export ({code, ...JobDraft}) or a legacy export ({jobs: [...]})', scope: 'graph' })
      }
      const webhookToken = typeof doc.webhook_token === 'string' && doc.webhook_token !== '' ? doc.webhook_token : null
      rawEntries = [
        {
          enabled: doc.enabled === true,
          webhookToken,
          rawDraft: { ...doc, graph: this.normalizeExportGraphConfigs(doc.graph) },
        },
      ]
    }

    const candidates: Array<{ code: string; definition?: ImportedJobDefinition; draft?: JobDraft; enabled: boolean; webhookToken: string | null; issues: Issue[] }> = []
    const seenCodes = new Set<string>()
    for (const entry of rawEntries) {
      const rawCode = entry.rawDraft.code
      const code = typeof rawCode === 'string' ? rawCode : ''
      const label = code || '(missing code)'
      const jobIssues: Issue[] = []
      if (typeof rawCode !== 'string' || !CODE_RE.test(rawCode)) {
        jobIssues.push({ level: 'error', code: 'invalid_job_code', message: `[${label}] code must be 1-64 characters: letters, digits, dot, underscore or dash`, scope: 'graph', field: 'code' })
      }
      if (code) {
        if (seenCodes.has(code)) {
          jobIssues.push({ level: 'error', code: 'duplicate_job_code', message: `[${label}] duplicate job code in YAML`, scope: 'graph', field: 'code' })
        }
        seenCodes.add(code)
      }
      const { draft, errors } = sanitizeDraft(entry.rawDraft)
      if (errors.length > 0) {
        for (const e of errors) {
          jobIssues.push({ level: 'error', code: 'invalid_draft', message: `[${label}] ${e.field}: ${e.message}`, field: e.field, scope: 'graph' })
        }
        candidates.push({ code: code || label, enabled: entry.enabled, webhookToken: entry.webhookToken, issues: jobIssues })
        continue
      }
      const definition: ImportedJobDefinition = { code, ...draft }
      const result = await this.deps.graph.validate(draft, { userId: this.resolveUserId(actor) })
      jobIssues.push(...result.issues.map((i) => ({ ...i, message: `[${label}] ${i.message}` })))
      jobIssues.push(...this.resourceBundleIssues(draft, label, resources))
      candidates.push({
        code: code || label,
        draft,
        definition,
        enabled: entry.enabled,
        webhookToken: entry.webhookToken,
        issues: jobIssues,
      })
    }
    // Duplicate webhook tokens (within the batch or against existing jobs) are preview errors.
    const tokenOwners = new Map<string, string[]>()
    for (const c of candidates) {
      if (!c.webhookToken) continue
      const hash = sha256Hex(c.webhookToken)
      const list = tokenOwners.get(hash) ?? []
      list.push(c.code)
      tokenOwners.set(hash, list)
    }
    for (const c of candidates) {
      if (!c.webhookToken) continue
      // Legacy webhook tokens are kept for cutover compatibility. Newly issued tokens are >=256 bits;
      // imported legacy tokens shorter than 32 characters are flagged in preview and must be rotated.
      const token = c.webhookToken
      if (token.length < 32) {
        c.issues.push({
          level: 'warning',
          code: 'legacy_webhook_token_weak',
          message: `[${c.code}] legacy webhook_token is shorter than 32 characters; rotate it after import before relying on it`,
          scope: 'graph',
          field: 'webhook_token',
        })
      }
      const hash = sha256Hex(c.webhookToken)
      const owners = tokenOwners.get(hash) ?? []
      if (owners.length > 1) {
        c.issues.push({
          level: 'error',
          code: 'duplicate_webhook_token',
          message: `[${c.code}] webhook_token is shared by multiple jobs in this import (${owners.join(', ')})`,
          scope: 'graph',
          field: 'webhook_token',
        })
      }
      const existing = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE webhook_token_hash = ? AND code != ?', [hash, c.code])
      if (existing) {
        c.issues.push({
          level: 'error',
          code: 'duplicate_webhook_token',
          message: `[${c.code}] webhook_token is already used by existing job "${existing.code}"`,
          scope: 'graph',
          field: 'webhook_token',
        })
      }
    }
    return { multi, candidates, topIssues, yamlError: false }
  }

  async previewImport(yamlText: string, actor?: string | null, resourcesInput?: unknown): Promise<ImportPreviewResult> {
    if (typeof yamlText !== 'string' || yamlText.trim() === '') throw ERR.invalidRequest('yaml must be a non-empty string')
    const parsedResources = this.parseImportResources(resourcesInput)
    const { multi, candidates, topIssues: baseTopIssues } = await this.mapImport(yamlText, typeof actor === 'string' ? actor : '', parsedResources.resources)
    const topIssues = [...baseTopIssues, ...parsedResources.issues]
    if (multi) {
      const jobs: ImportedJobPreview[] = candidates.map((c) => {
        const ok = !c.issues.some((i) => i.level === 'error')
        const entry: ImportedJobPreview = { code: c.code, ok, issues: c.issues }
        if (ok && c.definition) entry.definition = c.definition
        return entry
      })
      const allIssues = [...topIssues, ...candidates.flatMap((c) => c.issues)]
      return { ok: allIssues.every((i) => i.level !== 'error') && jobs.length > 0, issues: allIssues, jobs }
    }
    const issues = [...topIssues, ...(candidates[0]?.issues ?? [])]
    const ok = issues.every((i) => i.level !== 'error') && candidates.length === 1
    const out: ImportPreviewResult = { ok, issues }
    if (ok && candidates[0]?.definition) out.definition = candidates[0].definition
    return out
  }

  async applyImport(
    yamlText: string,
    actor: string,
    apply = true,
    resourcesInput?: unknown,
  ): Promise<JobDetail | ImportApplyMultiResult | ImportPreviewResult> {
    if (typeof yamlText !== 'string' || yamlText.trim() === '') throw ERR.invalidRequest('yaml must be a non-empty string')
    const parsedResources = this.parseImportResources(resourcesInput)
    const parsed = await this.mapImport(yamlText, actor, parsedResources.resources)
    const { multi, candidates, topIssues: baseTopIssues } = parsed
    const topIssues = [...baseTopIssues, ...parsedResources.issues]
    const allIssues = [...topIssues, ...candidates.flatMap((c) => c.issues)]
    const ok = allIssues.every((i) => i.level !== 'error') && candidates.length > 0
    if (!apply) return this.previewImport(yamlText, actor, resourcesInput)
    if (!ok) {
      throw ERR.validation('Import failed validation', {
        issues: allIssues,
        jobs: candidates.map((c) => ({ code: c.code, ok: !c.issues.some((i) => i.level === 'error'), issues: c.issues })),
      })
    }

    // Serialize apply against all other mutations of the target codes (already-existing checks re-run inside the lock).
    const targetCodes = candidates.map((c) => c.definition!.code).filter((code) => typeof code === 'string' && CODE_RE.test(code))
    return await this.withJobLocks(targetCodes, async () => {
    if (multi) {
      // Transactional batch import: refuse the whole batch if any target job already exists.
      const existingCodes = candidates
        .map((c) => c.definition!.code)
        .filter((code) => Boolean(this.db.get<{ code: string }>('SELECT code FROM jobs WHERE code = ?', [code])))
      if (existingCodes.length > 0) {
        throw ERR.conflict(`Jobs already exist: ${existingCodes.join(', ')}`, 'conflict', { codes: existingCodes })
      }
      const now = nowIso()
      const jr = this.deps.jobResources
      const resources = parsedResources.resources
      const importedCodes = candidates.map((c) => c.definition!.code)
      try {
        this.db.transaction(() => {
          for (const c of candidates) {
            const draft = normalizeForComparison(c.definition!)
            const code = c.definition!.code
            const tokenHash = c.webhookToken ? sha256Hex(c.webhookToken) : null
            if (tokenHash) {
              const dup = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE webhook_token_hash = ?', [tokenHash])
              if (dup) throw ERR.conflict(`Duplicate webhook token for job "${code}"`, 'duplicate_webhook_token')
            }
            this.db.run(
              'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, ?, NULL, ?, ?, ?)',
              [code, JSON.stringify(draft), tokenHash, now, now, this.resolveUserId(actor) ?? null],
            )
            let digest = ''
            if (jr && resources.length > 0) {
              jr.prepareJob(code)
              for (const r of resources) jr.writeFile(code, r.path, r.content, null, actor)
              const snapshot = jr.snapshotPublish(code, 1, actor)
              digest = snapshot.digest
              this.insertRevision(code, draft, 'Imported', actor, digest, 1)
              jr.writeRevisionRows(code, 1, snapshot.items)
            } else {
              this.insertRevision(code, draft, 'Imported', actor, digest)
            }
          }
        })
      } catch (err) {
        if (jr) for (const code of importedCodes) try { if (this.db.get('SELECT code FROM jobs WHERE code = ?', [code])) jr.discardSnapshot(code, 1); else jr.prepareJob(code) } catch { /* ignore */ }
        throw err
      }
      const codes = candidates.map((c) => c.definition!.code)
      // Imported jobs always start disabled: schedule activation is an explicit operator decision.
      const legacyEnabled = candidates.filter((c) => c.enabled).map((c) => c.definition!.code)
      const weakLegacyTokens = candidates.filter((c) => c.webhookToken && c.webhookToken.length < 32).map((c) => c.definition!.code)
      this.deps.audit.record({
        actor,
        action: 'job.import',
        target: codes.join(','),
        details: { codes, legacyEnabled, enabled: [], weakLegacyTokens },
      })
      return { jobs: codes.map((code) => this.rowToDetail(this.requireRow(code))) }
    }

    // Single-job import: existing codes are refused (never overwrite a live definition).
    const existingCodes = candidates
      .map((c) => c.definition!.code)
      .filter((code) => Boolean(this.db.get<{ code: string }>('SELECT code FROM jobs WHERE code = ?', [code])))
    if (existingCodes.length > 0) {
      throw ERR.conflict(`Jobs already exist: ${existingCodes.join(', ')}`, 'conflict', { codes: existingCodes })
    }
    const now = nowIso()
    const created: string[] = []
    const jr = this.deps.jobResources
    const resources = parsedResources.resources
    try {
      this.db.transaction(() => {
        for (const c of candidates) {
          const draft = normalizeForComparison(c.definition!)
          const code = c.definition!.code
          created.push(code)
          const tokenHash = c.webhookToken ? sha256Hex(c.webhookToken) : null
          if (tokenHash) {
            const dup = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE webhook_token_hash = ?', [tokenHash])
            if (dup) throw ERR.conflict('Duplicate webhook token in import', 'duplicate_webhook_token')
          }
          this.db.run(
            'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, ?, NULL, ?, ?, ?)',
            [code, JSON.stringify(draft), tokenHash, now, now, this.resolveUserId(actor) ?? null],
          )
          let digest = ''
          if (jr && resources.length > 0) {
            jr.prepareJob(code)
            for (const r of resources) jr.writeFile(code, r.path, r.content, null, actor)
            const snapshot = jr.snapshotPublish(code, 1, actor)
            digest = snapshot.digest
            this.insertRevision(code, draft, 'Imported', actor, digest, 1)
            jr.writeRevisionRows(code, 1, snapshot.items)
          } else {
            this.insertRevision(code, draft, 'Imported', actor, digest)
          }
        }
      })
    } catch (err) {
      if (jr) for (const code of created) try { if (this.db.get('SELECT code FROM jobs WHERE code = ?', [code])) jr.discardSnapshot(code, 1); else jr.prepareJob(code) } catch { /* ignore */ }
      throw err
    }
    // Imported jobs always start disabled: schedule activation is an explicit operator decision.
    const legacyEnabled = candidates.filter((c) => c.enabled).map((c) => c.definition!.code)
    const weakLegacyTokens = candidates.filter((c) => c.webhookToken && c.webhookToken.length < 32).map((c) => c.definition!.code)
    this.deps.audit.record({
      actor,
      action: 'job.import',
      target: created.join(','),
      details: { codes: created, legacyEnabled, enabled: [], weakLegacyTokens },
    })
    return this.rowToDetail(this.requireRow(created[0]!))
    })
  }

}

export const jobsPlugin: Component<JobsConfig> = {
  name: 'eps-jobs',
  inject: ['db', 'graph', 'nodes', 'audit', 'jobResources'],
  apply(ctx: Context, config: JobsConfig) {
    const jobs = new Jobs({
      db: ctx.db,
      graph: ctx.graph,
      nodes: ctx.nodes as NodeRegistry,
      audit: ctx.audit,
      hostVersion: config?.hostVersion ?? '1.0.0',
      defaultTimezone: config?.defaultTimezone,
      ...(ctx.jobResources ? { jobResources: ctx.jobResources as unknown as JobResources } : {}),
    })
    ctx.provide('jobs', jobs)
  },
}
