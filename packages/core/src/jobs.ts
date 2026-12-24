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
  JobListQuery,
  JobRevision,
  JobSummary,
  JobsService,
  Paginated,
  PluginPin,
  RunStatus,
} from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { normalizeForComparison, normalizeDraftStrict, sanitizeDraft } from './normalize.js'
import type { NodeRegistry } from './nodes.js'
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

export interface JobRow {
  code: string
  draft_json: string
  enabled: number
  webhook_token_hash: string | null
  next_run_at: string | null
  created_at: string
  updated_at: string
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

export class Jobs implements JobsService {
  private schedulerBinding: ((jobCode: string, from?: Date) => string | null) | null = null

  constructor(
    private readonly deps: {
      db: DbService
      graph: GraphService
      nodes: NodeRegistry
      audit: AuditService
      hostVersion: string
      defaultTimezone?: string
    },
  ) {}

  /** Called by the scheduler once bound, so enable/draft/rollback keep next_run_at consistent. */
  bindScheduler(fn: (jobCode: string, from?: Date) => string | null): void {
    this.schedulerBinding = fn
  }

  private get db(): DbService {
    return this.deps.db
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
    const draft = normalizeForComparison(parsed, '')
    const revisionRow = this.readRevisionRow(row.code)
    const revision = revisionRow ? this.mapRevision(revisionRow) : null
    const dirty = revision ? stableStringify(draft) !== stableStringify(revision.definition) : true
    const lastRunRow = this.db.get<LastRunRow>(
      'SELECT run_seq, status, started_at, finished_at, duration_ms FROM runs WHERE job_code = ? ORDER BY run_seq DESC LIMIT 1',
      [row.code],
    )
    return {
      code: row.code,
      name: draft.name,
      description: draft.description,
      group: draft.group,
      tags: draft.tags,
      owner: draft.owner,
      enabled: Boolean(row.enabled),
      schedule: draft.schedule,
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
    }
  }

  private summaryOf(detail: JobDetail): JobSummary {
    const { draft: _draft, webhookConfigured: _w, revision: _r, ...summary } = detail
    return summary
  }

  private requireRow(code: string): JobRow {
    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [code])
    if (!row) throw ERR.notFound(`Job "${code}" not found`)
    return row
  }

  // --- CRUD ---------------------------------------------------------------

  list(query: JobListQuery = {}): Paginated<JobSummary> {
    const { page, size } = parsePagination({ page: query.page, size: query.size })
    const rows = this.db.all<JobRow>('SELECT * FROM jobs ORDER BY updated_at DESC, code ASC')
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

  create(input: CreateJobInput, actor: string): JobDetail {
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
      owner: actor,
      schedule: { kind: 'manual', timezone: this.tz },
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
      defaultParams: {},
      variableDefs: [],
      retryNum: 0,
      nodeTimeoutSeconds: 300,
      runTimeoutSeconds: 3600,
      graph: { nodes: [], edges: [], hooks: [] },
    }
    this.db.run(
      'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
      [code, JSON.stringify(draft), now, now],
    )
    this.deps.audit.record({ actor, action: 'job.create', target: code, details: { code, name } })
    return this.rowToDetail(this.requireRow(code))
  }

  saveDraft(code: string, draftInput: JobDraft, actor?: string | null): JobDetail {
    const row = this.requireRow(code)
    const existing = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
    const draft = normalizeDraftStrict(draftInput, { ownerFallback: existing.owner })
    this.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(draft), nowIso(), code])
    this.refreshNextRun(code)
    this.deps.audit.record({ actor: actor ?? null, action: 'job.update', target: code, details: { code, name: draft.name, nodes: draft.graph.nodes.length } })
    return this.rowToDetail(this.requireRow(code))
  }

  remove(code: string, actor?: string | null): void {
    const row = this.requireRow(code)
    if (row.enabled) throw ERR.conflict('Disable the job before deleting it', 'job_enabled')
    const active = this.db.get<{ c: number }>(
      "SELECT COUNT(*) AS c FROM runs WHERE job_code = ? AND status IN ('pending', 'running')",
      [code],
    )
    if (Number(active?.c ?? 0) > 0) throw ERR.conflict('The job has active runs; stop them before deleting it', 'job_has_active_run')
    this.db.run('DELETE FROM jobs WHERE code = ?', [code])
    this.deps.audit.record({ actor: actor ?? null, action: 'job.delete', target: code, details: { code } })
  }

  // --- validation & publishing -------------------------------------------

  private structuralIssues(input: unknown, ownerFallback: string): { draft: JobDraft | null; issues: Issue[] } {
    const { draft, errors } = sanitizeDraft(input, { ownerFallback })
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
      const existing = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
      const result = this.structuralIssues(draftInput, existing.owner)
      structural = result.issues
      draft = result.draft ?? existing
    } else {
      draft = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
    }
    let result: GraphValidationResult
    if (structural.length > 0) {
      result = { ok: false, issues: structural }
    } else {
      result = await this.deps.graph.validate(draft, { userId: this.resolveUserId(actor) })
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

  private insertRevision(code: string, draft: JobDraft, message: string, actor: string): JobRevision {
    const pins = this.buildPins(draft)
    const maxRow = this.db.get<{ m: number | null }>('SELECT MAX(rev_no) AS m FROM job_revisions WHERE job_code = ?', [code])
    const revNo = Number(maxRow?.m ?? 0) + 1
    const now = nowIso()
    this.db.run(
      'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [code, revNo, message ?? '', JSON.stringify(draft), this.deps.hostVersion, JSON.stringify(pins), now, actor],
    )
    const row = this.db.get<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? AND rev_no = ?', [code, revNo])!
    return this.mapRevision(row)
  }

  async publish(code: string, message: string | undefined, actor: string): Promise<JobRevision> {
    const row = this.requireRow(code)
    const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
    const result = await this.deps.graph.validate(draft, { userId: this.resolveUserId(actor) })
    if (!result.ok) {
      throw ERR.validation('Job draft failed validation', { issues: result.issues })
    }
    if (message !== undefined && message !== null && typeof message !== 'string') throw ERR.invalidRequest('message must be a string')
    const revision = this.deps.db.transaction(() => {
      const rev = this.insertRevision(code, draft, message ?? '', actor)
      this.db.run('UPDATE jobs SET updated_at = ? WHERE code = ?', [nowIso(), code])
      return rev
    })
    this.deps.audit.record({
      actor,
      action: 'job.publish',
      target: code,
      details: { revNo: revision.revNo, providers: Object.keys(revision.pluginPins) },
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

  rollback(code: string, revNo: number, actor?: string | null): JobDetail {
    const row = this.requireRow(code)
    if (!Number.isInteger(revNo)) throw ERR.invalidRequest('revNo must be an integer')
    const target = this.db.get<RevisionRow>('SELECT * FROM job_revisions WHERE job_code = ? AND rev_no = ?', [code, revNo])
    if (!target) throw ERR.notFound(`Revision ${revNo} of job "${code}" not found`, 'revision_not_found')
    const definition = normalizeForComparison(safeJsonParse(target.definition_json, {}), '')
    this.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(definition), nowIso(), code])
    this.refreshNextRun(code)
    this.deps.audit.record({ actor: actor ?? null, action: 'job.rollback', target: code, details: { revNo, currentRevNo: row.code ? this.readRevisionRow(code)?.rev_no ?? null : null } })
    return this.rowToDetail(this.requireRow(code))
  }

  // --- scheduling switch ---------------------------------------------------

  private refreshNextRun(code: string): void {
    const row = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [code])
    if (!row) return
    if (!row.enabled) {
      if (row.next_run_at !== null) this.db.run('UPDATE jobs SET next_run_at = NULL WHERE code = ?', [code])
      return
    }
    if (this.schedulerBinding) this.schedulerBinding(code, new Date())
  }

  setEnabled(code: string, enabled: boolean, actor?: string | null): JobDetail {
    const row = this.requireRow(code)
    if (typeof enabled !== 'boolean') throw ERR.invalidRequest('enabled must be a boolean')
    if (enabled) {
      const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
      const scheduleIssues = this.deps.graph.validateSchedule(draft.schedule).filter((i) => i.level === 'error')
      if (scheduleIssues.length > 0) throw ERR.validation('Job schedule is invalid', { issues: scheduleIssues })
    }
    this.db.run('UPDATE jobs SET enabled = ?, updated_at = ? WHERE code = ?', [enabled ? 1 : 0, nowIso(), code])
    if (!enabled) {
      this.db.run('UPDATE jobs SET next_run_at = NULL WHERE code = ?', [code])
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

  private async mapImport(yamlText: string, actor: string): Promise<{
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
            owner: job.owner ?? actor,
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
      const { draft, errors } = sanitizeDraft(entry.rawDraft, { ownerFallback: actor })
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

  async previewImport(yamlText: string, actor?: string | null): Promise<ImportPreviewResult> {
    if (typeof yamlText !== 'string' || yamlText.trim() === '') throw ERR.invalidRequest('yaml must be a non-empty string')
    const { multi, candidates, topIssues } = await this.mapImport(yamlText, typeof actor === 'string' ? actor : '')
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
  ): Promise<JobDetail | ImportApplyMultiResult | ImportPreviewResult> {
    if (typeof yamlText !== 'string' || yamlText.trim() === '') throw ERR.invalidRequest('yaml must be a non-empty string')
    const parsed = await this.mapImport(yamlText, actor)
    const { multi, candidates, topIssues } = parsed
    const allIssues = [...topIssues, ...candidates.flatMap((c) => c.issues)]
    const ok = allIssues.every((i) => i.level !== 'error') && candidates.length > 0
    if (!apply) return this.previewImport(yamlText, actor)
    if (!ok) {
      throw ERR.validation('Import failed validation', {
        issues: allIssues,
        jobs: candidates.map((c) => ({ code: c.code, ok: !c.issues.some((i) => i.level === 'error'), issues: c.issues })),
      })
    }

    if (multi) {
      // Transactional batch import: refuse the whole batch if any target job already exists.
      const existingCodes = candidates
        .map((c) => c.definition!.code)
        .filter((code) => Boolean(this.db.get<{ code: string }>('SELECT code FROM jobs WHERE code = ?', [code])))
      if (existingCodes.length > 0) {
        throw ERR.conflict(`Jobs already exist: ${existingCodes.join(', ')}`, 'conflict', { codes: existingCodes })
      }
      const now = nowIso()
      this.db.transaction(() => {
        for (const c of candidates) {
          const draft = normalizeForComparison(c.definition!, actor)
          const code = c.definition!.code
          const tokenHash = c.webhookToken ? sha256Hex(c.webhookToken) : null
          if (tokenHash) {
            const dup = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE webhook_token_hash = ?', [tokenHash])
            if (dup) throw ERR.conflict(`Duplicate webhook token for job "${code}"`, 'duplicate_webhook_token')
          }
          this.db.run(
            'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, ?, NULL, ?, ?)',
            [code, JSON.stringify(draft), tokenHash, now, now],
          )
          this.insertRevision(code, draft, 'Imported', actor)
        }
      })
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
    this.db.transaction(() => {
      for (const c of candidates) {
        const draft = normalizeForComparison(c.definition!, actor)
        const code = c.definition!.code
        created.push(code)
        const tokenHash = c.webhookToken ? sha256Hex(c.webhookToken) : null
        if (tokenHash) {
          const dup = this.db.get<{ code: string }>('SELECT code FROM jobs WHERE webhook_token_hash = ?', [tokenHash])
          if (dup) throw ERR.conflict('Duplicate webhook token in import', 'duplicate_webhook_token')
        }
        this.db.run(
          'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, ?, NULL, ?, ?)',
          [code, JSON.stringify(draft), tokenHash, now, now],
        )
        this.insertRevision(code, draft, 'Imported', actor)
      }
    })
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
  }

}

export const jobsPlugin: Component<JobsConfig> = {
  name: 'eps-jobs',
  inject: ['db', 'graph', 'nodes', 'audit'],
  apply(ctx: Context, config: JobsConfig) {
    const jobs = new Jobs({
      db: ctx.db,
      graph: ctx.graph,
      nodes: ctx.nodes as NodeRegistry,
      audit: ctx.audit,
      hostVersion: config?.hostVersion ?? '1.0.0',
      defaultTimezone: config?.defaultTimezone,
    })
    ctx.provide('jobs', jobs)
  },
}
