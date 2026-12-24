import type { Component, Context } from 'cordis'
import type {
  AuditService,
  BackfillItem,
  BackfillPlan,
  BackfillPlanItem,
  BackfillRecord,
  BackfillRequest,
  BackfillService,
  DbService,
  JobsService,
  RunMode,
  RunTriggerType,
  RunnerService,
} from '@epscheduler/sdk'
import { ERR, errorMessage } from './errors.js'
import { isValidTimezone, zonedParts } from './time.js'
import { isPlainObject, nowIso, safeJsonParse } from './util.js'
import { maskSecretParams } from './variable-defs.js'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const SLOT_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_RECORDS = 50
const POLL_MS = 20

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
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

function compactDateOf(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const s = String(value).trim()
  if (/^\d{8}$/.test(s)) return s
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.replace(/-/g, '')
  return undefined
}

function isValidCompactSlot(s: string): boolean {
  if (!/^\d{4}$/.test(s)) return false
  const hh = Number(s.slice(0, 2))
  const mm = Number(s.slice(2))
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
}

/** Normalize `params.run_hhmm` values such as "1016", 1016, "10:16" to HHMM. */
function compactSlotOf(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 2359) return undefined
    const s = String(value).padStart(4, '0')
    return isValidCompactSlot(s) ? s : undefined
  }
  if (typeof value !== 'string') return undefined
  const s = value.trim()
  let digits: string | undefined
  if (/^\d{3,4}$/.test(s)) digits = s.padStart(4, '0')
  else if (/^\d{1,2}:\d{2}$/.test(s)) {
    const [hh, mm] = s.split(':')
    digits = `${hh!.padStart(2, '0')}${mm!}`
  } else return undefined
  return isValidCompactSlot(digits) ? digits : undefined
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

/** Build the params for one backfill item: injected schedule values first, custom params (placeholders resolved) override. */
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
    date: dateCompact,
    run_hhmm: slotCompact,
    run_ts: runTs,
    run_date: date,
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
}

interface BackfillRunState {
  cancelRequested: boolean
  done: Promise<void>
  /** Raw custom params used for execution; the public record exposes secret values as `***`. */
  rawParams: Record<string, unknown>
}

/** In-memory backfill manager: plans/queries skipExisting, runs items serially, records last 50. */
export class Backfill implements BackfillService {
  private readonly records: BackfillRecord[] = []
  private readonly states = new Map<string, BackfillRunState>()
  private seq = 0

  constructor(private readonly deps: BackfillDeps) {}

  private nextId(): string {
    this.seq += 1
    return `bf-${Date.now().toString(36)}-${this.seq.toString(36)}`
  }

  private requireJob(jobCode: string): { tz: string; variableDefs: unknown } {
    const job = this.deps.jobs.get(jobCode)
    if (!job) throw ERR.notFound(`Job "${jobCode}" not found`, 'job_not_found')
    const tz = isValidTimezone(job.draft.schedule?.timezone) ? job.draft.schedule.timezone : 'UTC'
    return { tz, variableDefs: job.draft.variableDefs }
  }

  /** Latest successful real run per (YYYYMMDD, HHMM), preferring params.date+run_hhmm then createdAt in job tz. */
  private existingRuns(jobCode: string, tz: string): Map<string, number> {
    const rows = this.deps.db.all<{ run_seq: number; params_json: string; created_at: string }>(
      "SELECT run_seq, params_json, created_at FROM runs WHERE job_code = ? AND mode = 'real' AND status = 'success' AND trigger_type <> 'manual_test' ORDER BY run_seq DESC",
      [jobCode],
    )
    const found = new Map<string, number>()
    for (const row of rows) {
      const params = safeJsonParse<Record<string, unknown>>(row.params_json, {})
      // A preview/safe run (deploy=false or send_card=false) must not suppress a real backfill for that slot.
      if (params.deploy === false || params.send_card === false) continue
      const compactDate = compactDateOf(params.date)
      const compactSlot = compactSlotOf(params.run_hhmm)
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
    this.deps.audit.record({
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
    })
    const state: BackfillRunState = { cancelRequested: false, done: Promise.resolve(), rawParams: req.params }
    this.states.set(record.id, state)
    state.done = this.run(record, state)
    return record
  }

  private async run(record: BackfillRecord, state: BackfillRunState): Promise<void> {
    record.status = 'running'
    record.startedAt = nowIso()
    try {
      for (const item of record.items) {
        if (item.status !== 'pending') continue
        if (state.cancelRequested) {
          item.status = 'cancelled'
          item.finishedAt = nowIso()
          continue
        }
        item.status = 'running'
        item.startedAt = nowIso()
        item.error = null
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
            await sleep(POLL_MS)
          }
        } catch (err) {
          item.status = 'failed'
          item.error = errorMessage(err)
          item.finishedAt = nowIso()
        }
      }
      for (const item of record.items) {
        if (item.status === 'pending') {
          item.status = 'cancelled'
          item.finishedAt = nowIso()
        }
      }
      if (state.cancelRequested) record.status = 'cancelled'
      else record.status = record.items.some((i) => i.status === 'failed') ? 'failed' : 'completed'
    } catch {
      record.status = 'failed'
    } finally {
      record.finishedAt = nowIso()
    }
  }

  list(): BackfillRecord[] {
    return [...this.records]
  }

  get(id: string): BackfillRecord | undefined {
    return this.records.find((record) => record.id === id)
  }

  async cancel(id: string, actor: string): Promise<BackfillRecord> {
    const record = this.get(id)
    if (!record) throw ERR.notFound(`Backfill "${id}" not found`, 'backfill_not_found')
    const state = this.states.get(id)
    if (record.status === 'running' && state) {
      state.cancelRequested = true
      await state.done
    }
    this.deps.audit.record({
      actor,
      action: 'backfill.cancel',
      target: id,
      details: { backfillId: id, jobCode: record.jobCode, status: record.status },
    })
    return record
  }

  /** Await completion of a backfill's execution loop (tests / graceful shutdown helpers). */
  async whenDone(id: string): Promise<void> {
    await this.states.get(id)?.done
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
  },
}

/** Exposed for tests and callers that validate single items without a job lookup. */
export function isFutureOrInvalidBackfillDate(date: string, tz = 'UTC'): 'invalid_date' | 'future_date' | null {
  if (!isValidDateString(date)) return 'invalid_date'
  if (date > todayInTz(tz)) return 'future_date'
  return null
}

