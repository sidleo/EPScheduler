import { Cron } from 'croner'
import type { Component, Context } from 'cordis'
import type {
  AuditService,
  DbService,
  RunTriggerType,
  ScheduleSpec,
  SchedulerService,
  SchedulerStatus,
} from '@epscheduler/sdk'
import {
  isAppError,
  isValidTimezone,
  normalizeForComparison,
  parseScheduleDate,
  safeJsonParse,
  type Jobs,
  type Runner,
} from '@epscheduler/core'

interface SchedulerJobRow {
  code: string
  draft_json: string
  enabled: number
  next_run_at: string | null
  schedule_states_json?: string | null
}

/** Per-schedule next occurrence, parallel to `JobDraft.schedules`. */
interface ScheduleState {
  nextRunAt: string | null
}

export interface SchedulerDeps {
  db: DbService
  jobs: Jobs
  runner: Runner
  audit: AuditService
  tickMs: number
  disabled?: boolean
}

const SKIPPABLE_RUN_ERRORS = new Set([
  'job_busy',
  'queue_full',
  'revision_missing',
  'revision_dirty',
  'plugin_version_mismatch',
  'plugin_unavailable',
  'validation_failed',
])

export class Scheduler implements SchedulerService {
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private running = false
  readonly tickMs: number

  constructor(private readonly deps: SchedulerDeps) {
    this.tickMs = deps.tickMs
    this.deps.jobs.bindScheduler((jobCode, from) => this.recomputeNextRun(jobCode, from))
  }

  get status(): SchedulerStatus {
    return { running: this.running, tickMs: this.tickMs }
  }

  private nextOccurrence(schedule: ScheduleSpec, after: Date): Date | null {
    const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : 'UTC'
    if (schedule.kind === 'manual') return null
    if (schedule.kind === 'cron') {
      try {
        const cron = new Cron(schedule.cron, { timezone: tz, paused: true })
        return cron.nextRun(after) ?? null
      } catch {
        return null
      }
    }
    if (schedule.kind === 'interval') {
      if (!(schedule.intervalSeconds > 0)) return null
      return new Date(after.getTime() + schedule.intervalSeconds * 1000)
    }
    if (schedule.kind === 'date') {
      const at = parseScheduleDate(schedule.runDate, tz)
      if (!at || at.getTime() <= after.getTime()) return null
      return at
    }
    return null
  }

  /** Next occurrence strictly after `now`, aligned to the previous scheduled instant for intervals. */
  private nextAfterFiring(schedule: ScheduleSpec, scheduledFor: Date, now: Date): Date | null {
    if (schedule.kind === 'manual' || schedule.kind === 'date') return null
    if (schedule.kind === 'interval') {
      const step = schedule.intervalSeconds * 1000
      if (!(step > 0)) return null
      let next = scheduledFor.getTime() + step
      if (next <= now.getTime()) {
        const k = Math.ceil((now.getTime() - scheduledFor.getTime() + 1) / step)
        next = scheduledFor.getTime() + k * step
      }
      return new Date(next)
    }
    // cron: croner returns the next occurrence strictly after `now`
    return this.nextOccurrence(schedule, now)
  }

  /** Earliest occurrence at/after `instant` for calendar-based schedules (used to rebuild missing state). */
  private nextOccurrenceAtOrAfter(schedule: ScheduleSpec, instant: Date): Date | null {
    if (schedule.kind === 'cron') {
      const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : 'UTC'
      try {
        const cron = new Cron(schedule.cron, { timezone: tz, paused: true })
        return cron.nextRun(new Date(instant.getTime() - 1)) ?? null
      } catch {
        return null
      }
    }
    if (schedule.kind === 'date') {
      const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : 'UTC'
      const at = parseScheduleDate(schedule.runDate, tz)
      return at && at.getTime() >= instant.getTime() ? at : null
    }
    return null
  }

  private parseStates(raw: string | null | undefined, count: number): ScheduleState[] | null {
    if (!raw) return null
    const parsed = safeJsonParse<unknown>(raw, null)
    if (!Array.isArray(parsed) || parsed.length !== count) return null
    const states: ScheduleState[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const next = (item as { nextRunAt?: unknown }).nextRunAt
      if (next !== null && typeof next !== 'string') return null
      if (typeof next === 'string' && Number.isNaN(Date.parse(next))) return null
      states.push({ nextRunAt: typeof next === 'string' ? next : null })
    }
    return states
  }

  private earliestNext(states: ScheduleState[]): string | null {
    let earliest: number | null = null
    for (const state of states) {
      if (!state.nextRunAt) continue
      const ms = Date.parse(state.nextRunAt)
      if (!Number.isFinite(ms)) continue
      if (earliest === null || ms < earliest) earliest = ms
    }
    return earliest === null ? null : new Date(earliest).toISOString()
  }

  /**
   * Rebuild per-schedule state when the stored JSON is missing (legacy rows) or an operator/test
   * pointed `next_run_at` at an instant no stored state matches. Single-schedule jobs keep the
   * historical rule: the stored `next_run_at` is that schedule's due occurrence.
   */
  private reconstructStates(schedules: ScheduleSpec[], scheduledFor: Date, scheduledForIso: string): ScheduleState[] {
    if (schedules.length === 1) return [{ nextRunAt: scheduledForIso }]
    const firstAuto = schedules.findIndex((s) => s.kind !== 'manual')
    if (firstAuto < 0) return schedules.map(() => ({ nextRunAt: null }))
    return schedules.map((schedule, index) => {
      if (index === firstAuto) return { nextRunAt: scheduledForIso }
      if (schedule.kind === 'cron' || schedule.kind === 'date') {
        const next = this.nextOccurrenceAtOrAfter(schedule, scheduledFor)
        if (next && next.getTime() === scheduledFor.getTime()) return { nextRunAt: scheduledForIso }
        return { nextRunAt: next ? next.toISOString() : null }
      }
      const next = this.nextOccurrence(schedule, scheduledFor)
      return { nextRunAt: next ? next.toISOString() : null }
    })
  }

  recomputeNextRun(jobCode: string, from: Date = new Date()): string | null {
    const row = this.deps.db.get<SchedulerJobRow>('SELECT code, draft_json, enabled, next_run_at, schedule_states_json FROM jobs WHERE code = ?', [jobCode])
    if (!row) return null
    if (!row.enabled) {
      this.deps.db.run('UPDATE jobs SET next_run_at = NULL, schedule_states_json = NULL WHERE code = ?', [jobCode])
      return null
    }
    const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
    const states: ScheduleState[] = draft.schedules.map((schedule) => {
      const next = this.nextOccurrence(schedule, from)
      return { nextRunAt: next ? next.toISOString() : null }
    })
    const iso = this.earliestNext(states)
    this.deps.db.run('UPDATE jobs SET next_run_at = ?, schedule_states_json = ? WHERE code = ?', [iso, JSON.stringify(states), jobCode])
    return iso
  }

  start(): void {
    if (this.deps.disabled || this.running) return
    this.running = true
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* tick errors are audited below; never crash the timer */
      })
    }, this.tickMs)
    this.timer.unref?.()
    void this.tick().catch(() => undefined)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.running = false
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const due = this.deps.db.all<SchedulerJobRow>(
        'SELECT code, draft_json, enabled, next_run_at, schedule_states_json FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC',
        [now.toISOString()],
      )
      for (const dueRow of due) {
        const scheduledForIso = dueRow.next_run_at
        if (!scheduledForIso) continue
        const scheduledFor = new Date(scheduledForIso)
        if (Number.isNaN(scheduledFor.getTime())) {
          this.deps.db.run('UPDATE jobs SET next_run_at = NULL, schedule_states_json = NULL WHERE code = ? AND next_run_at = ?', [dueRow.code, scheduledForIso])
          continue
        }
        const draft = normalizeForComparison(safeJsonParse(dueRow.draft_json, {}), '')
        const schedules = draft.schedules

        // Transactional claim: re-read the row, decide, advance next_run_at and guard with
        // `WHERE next_run_at = scheduledForIso` so a second ticker/process cannot claim the same occurrence.
        const claim = this.deps.db.transaction(() => {
          const fresh = this.deps.db.get<SchedulerJobRow>(
            'SELECT code, draft_json, enabled, next_run_at, schedule_states_json FROM jobs WHERE code = ?',
            [dueRow.code],
          )
          if (!fresh || !fresh.enabled || fresh.next_run_at !== scheduledForIso) return null
          let states = this.parseStates(fresh.schedule_states_json, schedules.length)
          let dueIndexes = states
            ? states.map((state, index) => (state.nextRunAt === scheduledForIso ? index : -1)).filter((index) => index >= 0)
            : []
          if (!states || dueIndexes.length === 0) {
            states = this.reconstructStates(schedules, scheduledFor, scheduledForIso)
            dueIndexes = states.map((state, index) => (state.nextRunAt === scheduledForIso ? index : -1)).filter((index) => index >= 0)
          }
          if (dueIndexes.length === 0) {
            // No schedule is actually due at this instant (e.g. all-manual legacy row): resync state.
            const resynced = schedules.map((schedule) => {
              const next = this.nextOccurrence(schedule, now)
              return { nextRunAt: next ? next.toISOString() : null }
            })
            const resyncedNext = this.earliestNext(resynced)
            const res = this.deps.db.run('UPDATE jobs SET next_run_at = ?, schedule_states_json = ? WHERE code = ? AND next_run_at = ?', [
              resyncedNext,
              JSON.stringify(resynced),
              dueRow.code,
              scheduledForIso,
            ])
            if (res.changes !== 1) return null
            return { fire: false, reason: 'manual', nextRunAt: resyncedNext, scheduleIndexes: [] as number[] }
          }

          const dueSchedules = dueIndexes.map((index) => schedules[index]!).filter(Boolean)
          let fire = false
          let reason = 'fire'
          if (dueSchedules.some((s) => s.kind === 'date')) {
            fire = true
          } else {
            const outcomes: string[] = []
            for (const schedule of dueSchedules) {
              if (schedule.kind !== 'cron' && schedule.kind !== 'interval') continue
              const latenessMs = now.getTime() - scheduledFor.getTime()
              // Polling latency: an occurrence is never considered misfired just because the ticker
              // woke up slightly after the scheduled instant. With grace 0 the tolerance is one tick.
              const graceMs = Math.max(Number(schedule.misfireGraceSeconds ?? 0) * 1000, this.tickMs)
              if (latenessMs <= graceMs) outcomes.push('fire')
              else if (schedule.coalesce) outcomes.push('misfire_coalesced')
              else outcomes.push('misfire_skipped')
            }
            if (outcomes.includes('fire')) {
              fire = true
              reason = 'fire'
            } else if (outcomes.includes('misfire_coalesced')) {
              fire = true
              reason = 'misfire_coalesced'
            } else {
              fire = false
              reason = outcomes.length === 0 ? 'manual' : 'misfire_skipped'
            }
          }
          // Advance every schedule that fired at this instant; schedules sharing the same instant are
          // advanced together and therefore produce a single run (deduplicated trigger).
          const advanced = states.map((state, index) => {
            if (!dueIndexes.includes(index)) return state
            const schedule = schedules[index]
            if (!schedule) return { nextRunAt: null }
            const next = this.nextAfterFiring(schedule, scheduledFor, now)
            return { nextRunAt: next ? next.toISOString() : null }
          })
          const nextIso = this.earliestNext(advanced)
          const res = this.deps.db.run(
            'UPDATE jobs SET next_run_at = ?, schedule_states_json = ? WHERE code = ? AND next_run_at = ?',
            [nextIso, JSON.stringify(advanced), dueRow.code, scheduledForIso],
          )
          if (res.changes !== 1) return null
          return { fire, reason, nextRunAt: nextIso, scheduleIndexes: dueIndexes }
        })
        if (!claim) continue

        const scheduleIndexes = claim.scheduleIndexes
        if (!claim.fire) {
          this.deps.audit.record({
            actor: 'scheduler',
            action: 'schedule.skipped',
            target: dueRow.code,
            details: { jobCode: dueRow.code, reason: claim.reason, scheduledFor: scheduledForIso, scheduleIndexes },
          })
          continue
        }

        const hasRevision = this.deps.db.get<{ c: number }>(
          'SELECT COUNT(*) AS c FROM job_revisions WHERE job_code = ?',
          [dueRow.code],
        )
        if (Number(hasRevision?.c ?? 0) === 0) {
          this.deps.audit.record({
            actor: 'scheduler',
            action: 'schedule.skipped',
            target: dueRow.code,
            details: { jobCode: dueRow.code, reason: 'revision_missing', scheduledFor: scheduledForIso, scheduleIndexes },
          })
          continue
        }
        try {
          const triggerType: RunTriggerType = 'cron'
          const detail = await this.deps.runner.startRun({
            jobCode: dueRow.code,
            mode: 'real',
            triggerType,
            params: {},
            actor: 'scheduler',
          })
          this.deps.audit.record({
            actor: 'scheduler',
            action: 'schedule.fire',
            target: dueRow.code,
            details: { jobCode: dueRow.code, runSeq: detail.runSeq, scheduledFor: scheduledForIso, nextRunAt: claim.nextRunAt, reason: claim.reason, scheduleIndexes },
          })
        } catch (err) {
          const code = isAppError(err) ? err.code : 'internal_error'
          const message = err instanceof Error ? err.message : String(err)
          this.deps.audit.record({
            actor: 'scheduler',
            action: SKIPPABLE_RUN_ERRORS.has(code) ? 'schedule.skipped' : 'schedule.error',
            target: dueRow.code,
            details: { jobCode: dueRow.code, reason: code, message, scheduledFor: scheduledForIso, scheduleIndexes },
          })
        }
      }
    } finally {
      this.ticking = false
    }
  }
}

export interface SchedulerPluginConfig {
  tickMs?: number
  disabled?: boolean
}

export const schedulerPlugin: Component<SchedulerPluginConfig> = {
  name: 'eps-scheduler',
  inject: ['db', 'jobs', 'runner', 'audit'],
  apply(ctx: Context, config: SchedulerPluginConfig = {}) {
    const scheduler = new Scheduler({
      db: ctx.db,
      jobs: ctx.jobs as Jobs,
      runner: ctx.runner as Runner,
      audit: ctx.audit,
      tickMs: config.tickMs ?? 1000,
      disabled: config.disabled,
    })
    ctx.provide('scheduler', scheduler)
    // Start ticking as soon as the plugin is active (including re-enable after disable).
    // Server bootstrap also calls start(); start() is idempotent.
    if (!config.disabled) scheduler.start()
    // Unloading the scheduler fiber stops the ticker.
    ctx.effect(() => () => scheduler.stop())
  },
}

export default schedulerPlugin
