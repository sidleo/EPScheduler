import type { Component, Context } from 'cordis'
import type {
  AuditInput,
  AuditService,
  BackfillItem,
  BackfillPlan,
  BackfillPlanItem,
  BackfillRecord,
  BackfillRequest,
  BackfillService,
  BackfillStatus,
  DbService,
  JobsService,
  RunMode,
  RunTriggerType,
  RunnerService,
} from '@epscheduler/sdk'
import { AppError, ERR, errorMessage } from './errors.js'
import { isValidTimezone, zonedParts } from './time.js'
import { isPlainObject, nowIso, safeJsonParse } from './util.js'
import { maskSecretParams } from './variable-defs.js'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SLOT_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_RECORDS = 50
const POLL_MS = 20
const INTERRUPTED_ERROR = 'Interrupted by server restart'

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const finish = (): void => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const onAbort = (): void => finish()
    timer = setTimeout(finish, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0')
}

function isValidDateString(value: string): boolean {
  const m = DATE_RE.exec(value)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const d = new Date(Date.UTC(year, month - 1, day))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

function isValidCompactSlot(s: string): boolean {
  if (!/^\d{4}$/.test(s)) return false
  const hh = Number(s.slice(0, 2))
  const mm = Number(s.slice(2))
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
}

function todayInTz(tz: string): string {
  const p = zonedParts(new Date(), tz)
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`
}

/** Recursively replace backfill placeholders in custom params (objects, arrays, strings, repeated). */
function replacePlaceholders(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') {
    let text = value
    for (let i = 0; i < 10; i++) {
      const next = text.replace(/\{\{\s*(date|date_compact|slot|slot_compact|run_ts)\s*\}\}/g, (_m, name: string) => vars[name] ?? '')
      if (next === text) break
      text = next
    }
    return text
  }
  if (Array.isArray(value)) return value.map((entry) => replacePlaceholders(entry, vars))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = replacePlaceholders(entry, vars)
    return out
  }
  return value
}

/** Build the params for one batch item: injected `batch` namespace first, custom params (placeholders resolved) override. */
export function buildBackfillParams(
  customParams: Record<string, unknown>,
  date: string,
  slot: string,
): Record<string, unknown> {
  const dateCompact = date.replace(/-/g, '')
  const slotCompact = slot.replace(':', '')
  const runTs = `${dateCompact}${slotCompact}`
  const vars: Record<string, string> = {
    date,
    date_compact: dateCompact,
    slot,
    slot_compact: slotCompact,
    run_ts: runTs,
  }
  const injected: Record<string, unknown> = {
    batch: {
      date,
      dateCompact,
      slot,
      slotCompact,
      runTs,
    },
  }
  const replaced = replacePlaceholders(customParams, vars) as Record<string, unknown>
  return { ...injected, ...replaced }
}

function normalizeRequest(input: BackfillRequest): {
  dates: string[]
  slots: string[]
  params: Record<string, unknown>
  skipExisting: boolean
} {
  if (!isPlainObject(input)) throw ERR.invalidRequest('backfill request must be a JSON object')
  const dates = input.dates
  const slots = input.slots
  if (!Array.isArray(dates) || dates.length < 1 || dates.length > 31) {
    throw ERR.invalidRequest('dates must be an array of 1-31 YYYY-MM-DD strings')
  }
  for (const date of dates) {
    if (typeof date !== 'string') throw ERR.invalidRequest('dates must be an array of 1-31 YYYY-MM-DD strings')
  }
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > 12) {
    throw ERR.invalidRequest('slots must be an array of 1-12 HH:MM strings')
  }
  for (const slot of slots) {
    if (typeof slot !== 'string') throw ERR.invalidRequest('slots must be an array of 1-12 HH:MM strings')
  }
  const rawParams = input.params
  if (rawParams !== undefined && rawParams !== null && !isPlainObject(rawParams)) {
    throw ERR.invalidRequest('params must be an object')
  }
  if (input.skipExisting !== undefined && typeof input.skipExisting !== 'boolean') {
    throw ERR.invalidRequest('skipExisting must be a boolean')
  }
  let params: Record<string, unknown> = {}
  if (rawParams && isPlainObject(rawParams)) {
    try {
      params = JSON.parse(JSON.stringify(rawParams)) as Record<string, unknown>
    } catch {
      throw ERR.invalidRequest('params must be JSON serializable')
    }
  }
  return {
    dates: dates.slice(),
    slots: slots.slice(),
    params,
    skipExisting: input.skipExisting ?? true,
  }
}

export interface BackfillDeps {
  db: DbService
  jobs: JobsService
  runner: RunnerService
  audit: AuditService
  /** Optional warning logger for persistence/audit failures; defaults to console.warn. */
  log?: (level: 'warn' | 'error', message: string) => void
}

interface BackfillRunState {
  cancelRequested: boolean
  /** True when cancellation was requested through the cancel() API (that call records its own audit). */
  cancelViaApi: boolean
  done: Promise<void>
  abort: AbortController
  /** Raw custom params used for execution only; never persisted or exposed. */
  rawParams: Record<string, unknown>
}

interface BackfillCounts {
  itemCount: number
  pendingCount: number
  runningCount: number
  successCount: number
  failedCount: number
  cancelledCount: number
  skippedCount: number
  invalidCount: number
}

/** SQLite-backed backfill manager: plans/queries skipExisting, runs items serially, persists records. */
export class Backfill implements BackfillService {
  private readonly records: BackfillRecord[] = []
  private readonly states = new Map<string, BackfillRunState>()
  private seq = 0
  private closed = false

  constructor(private readonly deps: BackfillDeps) {
    this.recoverInterruptedRecords()
    this.loadRecentRecords()
  }

  private reportPersistFailure(op: string, err: unknown): void {
    const message = `[backfill] Failed to ${op}: ${errorMessage(err)}`
    try {
      if (this.deps.log) this.deps.log('warn', message)
      else console.warn(message)
    } catch {
      /* logging must never break the backfill loop */
    }
  }

  private safeAudit(input: AuditInput, op = 'write audit'): void {
    try {
      this.deps.audit.record(input)
    } catch (err) {
      this.reportPersistFailure(op, err)
    }
  }

  private nextId(): string {
    for (let attempt = 0; attempt < 20; attempt++) {
      this.seq += 1
      const id = `bf-${Date.now().toString(36)}-${this.seq.toString(36)}${attempt === 0 ? '' : `-${Math.random().toString(36).slice(2, 6)}`}`
      if (this.records.some((r) => r.id === id)) continue
      try {
        if (this.deps.db.get('SELECT 1 AS one FROM backfill_records WHERE id = ?', [id])) continue
      } catch {
        /* persistence unavailable: in-memory uniqueness is enough to keep going */
      }
      return id
    }
    return `bf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }

  /** Persist record + all items atomically. Errors are logged and never crash the batch loop. */
  private writeRecord(record: BackfillRecord, op = 'persist backfill'): void {
    try {
      this.deps.db.transaction(() => {
        this.deps.db.run(
          `INSERT INTO backfill_records
             (id, job_code, status, actor, dates_json, slots_json, params_json, skip_existing, created_at, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = excluded.status,
             actor = excluded.actor,
             dates_json = excluded.dates_json,
             slots_json = excluded.slots_json,
             params_json = excluded.params_json,
             skip_existing = excluded.skip_existing,
             started_at = excluded.started_at,
             finished_at = excluded.finished_at`,
          [
            record.id,
            record.jobCode,
            record.status,
            record.actor,
            JSON.stringify(record.dates),
            JSON.stringify(record.slots),
            JSON.stringify(record.params),
            record.skipExisting ? 1 : 0,
            record.createdAt,
            record.startedAt ?? null,
            record.finishedAt ?? null,
          ],
        )
        this.deps.db.run('DELETE FROM backfill_items WHERE backfill_id = ?', [record.id])
        for (let index = 0; index < record.items.length; index++) {
          const item = record.items[index]!
          this.deps.db.run(
            `INSERT INTO backfill_items
               (backfill_id, item_index, date, slot, status, existing_run_seq, reason, run_seq, error, started_at, finished_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              record.id,
              index,
              item.date,
              item.slot,
              item.status,
              item.existingRunSeq ?? null,
              item.reason ?? null,
              item.runSeq ?? null,
              item.error ?? null,
              item.startedAt ?? null,
              item.finishedAt ?? null,
            ],
          )
        }
      })
    } catch (err) {
      this.reportPersistFailure(op, err)
    }
  }

  private hydrateRecord(row: any): BackfillRecord {
    const itemRows = this.deps.db.all<any>('SELECT * FROM backfill_items WHERE backfill_id = ? ORDER BY item_index ASC', [row.id])
    const items: BackfillItem[] = itemRows.map((r) => {
      const item: BackfillItem = { date: String(r.date), slot: String(r.slot), status: r.status as BackfillItem['status'] }
      if (r.existing_run_seq !== null && r.existing_run_seq !== undefined) item.existingRunSeq = Number(r.existing_run_seq)
      if (r.reason !== null && r.reason !== undefined) item.reason = String(r.reason)
      if (r.run_seq !== null && r.run_seq !== undefined) item.runSeq = Number(r.run_seq)
      if (r.error !== null && r.error !== undefined) item.error = String(r.error)
      else if (r.status === 'success') item.error = null
      if (r.started_at !== null && r.started_at !== undefined) item.startedAt = String(r.started_at)
      if (r.finished_at !== null && r.finished_at !== undefined) item.finishedAt = String(r.finished_at)
      return item
    })
    const dates = safeJsonParse<unknown>(row.dates_json, [])
    const slots = safeJsonParse<unknown>(row.slots_json, [])
    const params = safeJsonParse<unknown>(row.params_json, {})
    return {
      id: String(row.id),
      jobCode: String(row.job_code),
      status: row.status as BackfillStatus,
      actor: String(row.actor),
      dates: Array.isArray(dates) ? (dates as string[]) : [],
      slots: Array.isArray(slots) ? (slots as string[]) : [],
      params: isPlainObject(params) ? (params as Record<string, unknown>) : {},
      skipExisting: Number(row.skip_existing) !== 0,
      items,
      createdAt: String(row.created_at),
      startedAt: row.started_at === null || row.started_at === undefined ? null : String(row.started_at),
      finishedAt: row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
    }
  }

  private readRecordById(id: string): BackfillRecord | undefined {
    try {
      const row = this.deps.db.get<any>('SELECT * FROM backfill_records WHERE id = ?', [id])
      if (!row) return undefined
      return this.hydrateRecord(row)
    } catch (err) {
      this.reportPersistFailure('load backfill', err)
      return undefined
    }
  }

  private loadRecentRecords(): void {
    try {
      const rows = this.deps.db.all<any>(
        'SELECT * FROM backfill_records ORDER BY created_at DESC, rowid DESC LIMIT ?',
        [MAX_RECORDS],
      )
      for (const row of rows) {
        this.records.push(this.hydrateRecord(row))
      }
    } catch (err) {
      this.reportPersistFailure('load backfill records', err)
    }
  }

  /** Mark batches left running by a previous process as failed; never resumes them. */
  private recoverInterruptedRecords(): void {
    let rows: any[] = []
    try {
      rows = this.deps.db.all<any>("SELECT * FROM backfill_records WHERE status = 'running' ORDER BY created_at ASC, rowid ASC")
    } catch (err) {
      this.reportPersistFailure('scan interrupted backfill records', err)
      return
    }
    for (const row of rows) {
      let record: BackfillRecord
      try {
        record = this.hydrateRecord(row)
      } catch (err) {
        this.reportPersistFailure('load interrupted backfill record', err)
        continue
      }
      const finishedAt = nowIso()
      for (const item of record.items) {
        if (item.status === 'running') {
          item.status = 'failed'
          item.error = INTERRUPTED_ERROR
          item.finishedAt = finishedAt
        } else if (item.status === 'pending') {
          item.status = 'cancelled'
          item.error = INTERRUPTED_ERROR
          item.finishedAt = finishedAt
        }
      }
      record.status = 'failed'
      record.finishedAt = finishedAt
      this.writeRecord(record, 'recover interrupted backfill')
      this.recordFinishAudits(record, { actor: 'system', interrupted: true })
    }
  }

  private itemCounts(record: BackfillRecord): BackfillCounts {
    const counts: BackfillCounts = {
      itemCount: record.items.length,
      pendingCount: 0,
      runningCount: 0,
      successCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      skippedCount: 0,
      invalidCount: 0,
    }
    for (const item of record.items) {
      if (item.status === 'pending') counts.pendingCount += 1
      else if (item.status === 'running') counts.runningCount += 1
      else if (item.status === 'success') counts.successCount += 1
      else if (item.status === 'failed') counts.failedCount += 1
      else if (item.status === 'cancelled') counts.cancelledCount += 1
      else if (item.status === 'skipped') counts.skippedCount += 1
      else if (item.status === 'invalid') counts.invalidCount += 1
    }
    return counts
  }

  /**
   * Record terminal audit events with final status + item counts only (never params/values):
   * unified `backfill.finish` for every terminal batch, plus `backfill.complete` /
   * `backfill.failed`. Cancellation audits are `backfill.cancel`: explicit cancel() records
   * it with the canceller actor; dispose/cancelAll cancellations are recorded here.
   */
  private recordFinishAudits(
    record: BackfillRecord,
    options: { actor?: string; interrupted?: boolean; cancelledByApi?: boolean } = {},
  ): void {
    const actor = options.actor ?? record.actor
    const details: Record<string, unknown> = {
      backfillId: record.id,
      jobCode: record.jobCode,
      status: record.status,
      ...this.itemCounts(record),
    }
    if (options.interrupted) {
      details.interrupted = true
      details.reason = INTERRUPTED_ERROR
    }
    this.safeAudit({ actor, action: 'backfill.finish', target: record.id, details }, 'write backfill.finish audit')
    if (record.status === 'completed') {
      this.safeAudit({ actor, action: 'backfill.complete', target: record.id, details }, 'write backfill.complete audit')
    } else if (record.status === 'failed') {
      this.safeAudit({ actor, action: 'backfill.failed', target: record.id, details }, 'write backfill.failed audit')
    } else if (record.status === 'cancelled' && !options.cancelledByApi) {
      this.safeAudit({ actor, action: 'backfill.cancel', target: record.id, details }, 'write backfill.cancel audit')
    }
  }

  private requireJob(jobCode: string): { tz: string; variableDefs: unknown } {
    const job = this.deps.jobs.get(jobCode)
    if (!job) throw ERR.notFound(`Job "${jobCode}" not found`, 'job_not_found')
    const scheduleTz = job.draft.schedules?.[0]?.timezone ?? job.draft.schedule?.timezone
    const tz = isValidTimezone(scheduleTz) ? scheduleTz : 'UTC'
    return { tz, variableDefs: job.draft.variableDefs }
  }

  /**
   * Latest successful scheduled/backfill real run per (YYYYMMDD, HHMM), preferring
   * `params.batch.dateCompact` + `params.batch.slotCompact` and falling back to createdAt in
   * the job timezone. Manual/retry/rerun/webhook runs are never treated as existing slots.
   */
  private existingRuns(jobCode: string, tz: string): Map<string, number> {
    const rows = this.deps.db.all<{ run_seq: number; params_json: string; created_at: string }>(
      "SELECT run_seq, params_json, created_at FROM runs WHERE job_code = ? AND mode = 'real' AND status = 'success' AND trigger_type IN ('cron', 'backfill') ORDER BY run_seq DESC",
      [jobCode],
    )
    const found = new Map<string, number>()
    for (const row of rows) {
      const params = safeJsonParse<Record<string, unknown>>(row.params_json, {})
      const batch = isPlainObject(params.batch) ? params.batch : undefined
      const compactDate =
        batch && typeof batch.dateCompact === 'string' && /^\d{8}$/.test(batch.dateCompact) &&
        isValidDateString(`${batch.dateCompact.slice(0, 4)}-${batch.dateCompact.slice(4, 6)}-${batch.dateCompact.slice(6, 8)}`)
          ? batch.dateCompact
          : undefined
      const compactSlot =
        batch && typeof batch.slotCompact === 'string' && isValidCompactSlot(batch.slotCompact)
          ? batch.slotCompact
          : undefined
      let key: string | undefined
      if (compactDate && compactSlot) {
        key = `${compactDate}|${compactSlot}`
      } else {
        const created = new Date(row.created_at)
        if (!Number.isNaN(created.getTime())) {
          const p = zonedParts(created, tz)
          key = `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}|${pad(p.hour)}${pad(p.minute)}`
        }
      }
      if (key && !found.has(key)) found.set(key, Number(row.run_seq))
    }
    return found
  }

  private buildItems(jobCode: string, req: ReturnType<typeof normalizeRequest>, tz: string): BackfillItem[] {
    const existing = this.existingRuns(jobCode, tz)
    const today = todayInTz(tz)
    const items: BackfillItem[] = []
    for (const date of req.dates) {
      for (const slot of req.slots) {
        if (!isValidDateString(date)) {
          items.push({ date, slot, status: 'invalid', reason: 'invalid_date' })
          continue
        }
        if (date > today) {
          items.push({ date, slot, status: 'invalid', reason: 'future_date' })
          continue
        }
        if (!SLOT_RE.test(slot)) {
          items.push({ date, slot, status: 'invalid', reason: 'invalid_slot' })
          continue
        }
        const key = `${date.replace(/-/g, '')}|${slot.replace(':', '')}`
        const existingRunSeq = existing.get(key)
        if (existingRunSeq !== undefined && req.skipExisting) {
          items.push({ date, slot, status: 'skipped', existingRunSeq })
        } else {
          items.push({ date, slot, status: 'pending' })
        }
      }
    }
    return items
  }

  plan(jobCode: string, input: BackfillRequest): BackfillPlan {
    const { tz } = this.requireJob(jobCode)
    const req = normalizeRequest(input)
    return { items: this.buildItems(jobCode, req, tz) as BackfillPlanItem[] }
  }

  async create(jobCode: string, input: BackfillRequest, actor: string): Promise<BackfillRecord> {
    if (this.closed) throw new AppError(503, 'backfill_unavailable', 'Backfill manager is shutting down and cannot start new batches')
    const { tz, variableDefs } = this.requireJob(jobCode)
    const req = normalizeRequest(input)
    const items: BackfillItem[] = this.buildItems(jobCode, req, tz)
    const record: BackfillRecord = {
      id: this.nextId(),
      jobCode,
      status: 'running',
      actor,
      dates: req.dates,
      slots: req.slots,
      // Persist only the public masked snapshot; rawParams stays in memory for execution.
      params: maskSecretParams(variableDefs, req.params),
      skipExisting: req.skipExisting,
      items,
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
    }
    this.records.unshift(record)
    while (this.records.length > MAX_RECORDS) {
      const removed = this.records.pop()
      if (removed) this.states.delete(removed.id)
    }
    this.writeRecord(record, 'create backfill')
    this.safeAudit(
      {
        actor,
        action: 'backfill.start',
        target: record.id,
        details: {
          backfillId: record.id,
          jobCode,
          dates: record.dates,
          slots: record.slots,
          skipExisting: record.skipExisting,
          paramsKeys: Object.keys(req.params),
          itemCount: record.items.length,
          pendingCount: record.items.filter((i) => i.status === 'pending').length,
          skippedCount: record.items.filter((i) => i.status === 'skipped').length,
          invalidCount: record.items.filter((i) => i.status === 'invalid').length,
        },
      },
      'write backfill.start audit',
    )
    const state: BackfillRunState = {
      cancelRequested: false,
      cancelViaApi: false,
      done: Promise.resolve(),
      abort: new AbortController(),
      rawParams: req.params,
    }
    this.states.set(record.id, state)
    state.done = this.run(record, state)
    return record
  }

  private async run(record: BackfillRecord, state: BackfillRunState): Promise<void> {
    record.status = 'running'
    record.startedAt = nowIso()
    this.writeRecord(record, 'start backfill')
    try {
      for (const item of record.items) {
        if (item.status !== 'pending') continue
        if (this.closed) state.cancelRequested = true
        if (state.cancelRequested) {
          item.status = 'cancelled'
          item.finishedAt = nowIso()
          this.writeRecord(record, 'cancel pending backfill item')
          continue
        }
        item.status = 'running'
        item.startedAt = nowIso()
        item.error = null
        this.writeRecord(record, 'start backfill item')
        try {
          const params = buildBackfillParams(state.rawParams, item.date, item.slot)
          const detail = await this.deps.runner.startRun({
            jobCode: record.jobCode,
            mode: 'real' as RunMode,
            triggerType: 'backfill' as RunTriggerType,
            params,
            actor: record.actor,
          })
          item.runSeq = detail.runSeq
          let stopRequested = false
          for (;;) {
            if (state.cancelRequested && !stopRequested) {
              stopRequested = true
              try {
                await this.deps.runner.stopRun(record.jobCode, detail.runSeq)
              } catch {
                /* the run may already be terminal; the poll below records the final state */
              }
            }
            const run = this.deps.runner.getRun(record.jobCode, detail.runSeq)
            const status = run?.status
            if (status === 'success' || status === 'failed' || status === 'cancelled' || status === 'interrupted') {
              item.status = status === 'success' ? 'success' : status === 'cancelled' ? 'cancelled' : 'failed'
              item.error = status === 'success' ? null : (run?.error ?? null)
              item.finishedAt = nowIso()
              break
            }
            await sleep(POLL_MS, state.abort.signal.aborted ? undefined : state.abort.signal)
          }
        } catch (err) {
          item.status = 'failed'
          item.error = errorMessage(err)
          item.finishedAt = nowIso()
        }
        this.writeRecord(record, 'finish backfill item')
      }
      for (const item of record.items) {
        if (item.status === 'pending') {
          item.status = 'cancelled'
          item.finishedAt = nowIso()
        }
      }
      record.status = state.cancelRequested ? 'cancelled' : record.items.some((i) => i.status === 'failed') ? 'failed' : 'completed'
    } catch (err) {
      for (const item of record.items) {
        if (item.status === 'running') {
          item.status = 'failed'
          item.error = errorMessage(err)
          item.finishedAt = nowIso()
        } else if (item.status === 'pending') {
          item.status = 'cancelled'
          item.finishedAt = nowIso()
        }
      }
      record.status = 'failed'
    }
    record.finishedAt = nowIso()
    this.writeRecord(record, 'finish backfill')
    this.recordFinishAudits(record, { cancelledByApi: state.cancelViaApi })
  }

  list(): BackfillRecord[] {
    return [...this.records]
  }

  get(id: string): BackfillRecord | undefined {
    return this.records.find((record) => record.id === id) ?? this.readRecordById(id)
  }

  async cancel(id: string, actor: string): Promise<BackfillRecord> {
    const record = this.get(id)
    if (!record) throw ERR.notFound(`Backfill "${id}" not found`, 'backfill_not_found')
    const state = this.states.get(id)
    if (record.status === 'running' && state) {
      state.cancelRequested = true
      state.cancelViaApi = true
      if (!state.abort.signal.aborted) state.abort.abort()
      await state.done
    }
    this.safeAudit(
      {
        actor,
        action: 'backfill.cancel',
        target: id,
        details: {
          backfillId: id,
          jobCode: record.jobCode,
          status: record.status,
          ...this.itemCounts(record),
        },
      },
      'write backfill.cancel audit',
    )
    return record
  }

  /** Await completion of a backfill's execution loop (tests / graceful shutdown helpers). */
  async whenDone(id: string): Promise<void> {
    await this.states.get(id)?.done
  }

  /** Request cancellation of every running batch without closing this manager. */
  async cancelAll(): Promise<void> {
    const pending: Promise<void>[] = []
    for (const state of this.states.values()) {
      state.cancelRequested = true
      if (!state.abort.signal.aborted) state.abort.abort()
      pending.push(state.done)
    }
    if (pending.length > 0) {
      await Promise.race([Promise.allSettled(pending).then(() => undefined), sleep(1500)])
    }
  }

  /**
   * Permanently stop this manager (plugin unload / server shutdown): reject new batches, cancel
   * all running loops and wait briefly for them to settle so no new item runs are created.
   */
  async dispose(waitMs = 1500): Promise<void> {
    this.closed = true
    const pending: Promise<void>[] = []
    for (const state of this.states.values()) {
      state.cancelRequested = true
      if (!state.abort.signal.aborted) state.abort.abort()
      pending.push(state.done)
    }
    if (pending.length > 0) {
      await Promise.race([Promise.allSettled(pending).then(() => undefined), sleep(waitMs)])
    }
  }
}

export const backfillPlugin: Component = {
  name: 'eps-backfill',
  inject: ['db', 'jobs', 'runner', 'audit'],
  apply(ctx: Context) {
    const backfill = new Backfill({
      db: ctx.db as DbService,
      jobs: ctx.jobs as JobsService,
      runner: ctx.runner as RunnerService,
      audit: ctx.audit as AuditService,
    })
    ctx.provide('backfill', backfill)
    ctx.effect(() => () => backfill.dispose())
  },
}

/** Exposed for tests and callers that validate single items without a job lookup. */
export function isFutureOrInvalidBackfillDate(date: string, tz = 'UTC'): 'invalid_date' | 'future_date' | null {
  if (!isValidDateString(date)) return 'invalid_date'
  if (date > todayInTz(tz)) return 'future_date'
  return null
}
