import { Cron } from 'croner'
import type { Component, Context } from 'cordis'
import type {
  AuditService,
  DbService,
  JobDraft,
  RunTriggerType,
  ScheduleSpec,
  SchedulerService,
  SchedulerStatus,
} from '@epscheduler/sdk'
import { isAppError } from './errors.js'
import type { Jobs } from './jobs.js'
import { normalizeForComparison } from './normalize.js'
import type { Runner } from './runner.js'
import { isValidTimezone, parseScheduleDate } from './time.js'
import { safeJsonParse } from './util.js'

interface SchedulerJobRow {
  code: string
  draft_json: string
  enabled: number
  next_run_at: string | null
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

  private scheduleOf(draft: JobDraft): ScheduleSpec {
    return draft.schedule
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

  recomputeNextRun(jobCode: string, from: Date = new Date()): string | null {
    const row = this.deps.db.get<SchedulerJobRow>('SELECT code, draft_json, enabled, next_run_at FROM jobs WHERE code = ?', [jobCode])
    if (!row) return null
    if (!row.enabled) {
      this.deps.db.run('UPDATE jobs SET next_run_at = NULL WHERE code = ?', [jobCode])
      return null
    }
    const draft = normalizeForComparison(safeJsonParse(row.draft_json, {}), '')
    const next = this.nextOccurrence(this.scheduleOf(draft), from)
    const iso = next ? next.toISOString() : null
    this.deps.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [iso, jobCode])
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
        'SELECT code, draft_json, enabled, next_run_at FROM jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC',
        [now.toISOString()],
      )
      for (const dueRow of due) {
        const scheduledForIso = dueRow.next_run_at
        if (!scheduledForIso) continue
        const scheduledFor = new Date(scheduledForIso)
        if (Number.isNaN(scheduledFor.getTime())) {
          this.deps.db.run('UPDATE jobs SET next_run_at = NULL WHERE code = ? AND next_run_at = ?', [dueRow.code, scheduledForIso])
          continue
        }
        const draft = normalizeForComparison(safeJsonParse(dueRow.draft_json, {}), '')
        const schedule = draft.schedule

        // Transactional claim: re-read the row, decide, advance next_run_at and guard with
        // `WHERE next_run_at = scheduledForIso` so a second ticker/process cannot claim the same occurrence.
        const claim = this.deps.db.transaction(() => {
          const fresh = this.deps.db.get<SchedulerJobRow>('SELECT code, draft_json, enabled, next_run_at FROM jobs WHERE code = ?', [dueRow.code])
          if (!fresh || !fresh.enabled || fresh.next_run_at !== scheduledForIso) return null
          let fire = false
          let reason = 'fire'
          if (schedule.kind === 'date') {
            fire = true
          } else if (schedule.kind === 'manual') {
            fire = false
            reason = 'manual'
          } else {
            const latenessMs = now.getTime() - scheduledFor.getTime()
            // Polling latency: an occurrence is never considered misfired just because the ticker
            // woke up slightly after the scheduled instant. With grace 0 the tolerance is one tick.
            const graceMs = Math.max(Number(schedule.misfireGraceSeconds ?? 0) * 1000, this.tickMs)
            if (latenessMs <= graceMs) {
              fire = true
            } else if (schedule.coalesce) {
              fire = true
              reason = 'misfire_coalesced'
            } else {
              fire = false
              reason = 'misfire_skipped'
            }
          }
          const next = this.nextAfterFiring(schedule, scheduledFor, now)
          const nextIso = next ? next.toISOString() : null
          const res = this.deps.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ? AND next_run_at = ?', [nextIso, dueRow.code, scheduledForIso])
          if (res.changes !== 1) return null
          return { fire, reason, nextRunAt: nextIso }
        })
        if (!claim) continue

        if (!claim.fire) {
          this.deps.audit.record({
            actor: 'scheduler',
            action: 'schedule.skipped',
            target: dueRow.code,
            details: { jobCode: dueRow.code, reason: claim.reason, scheduledFor: scheduledForIso },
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
            details: { jobCode: dueRow.code, reason: 'revision_missing', scheduledFor: scheduledForIso },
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
            details: { jobCode: dueRow.code, runSeq: detail.runSeq, scheduledFor: scheduledForIso, nextRunAt: claim.nextRunAt, reason: claim.reason },
          })
        } catch (err) {
          const code = isAppError(err) ? err.code : 'internal_error'
          const message = err instanceof Error ? err.message : String(err)
          this.deps.audit.record({
            actor: 'scheduler',
            action: SKIPPABLE_RUN_ERRORS.has(code) ? 'schedule.skipped' : 'schedule.error',
            target: dueRow.code,
            details: { jobCode: dueRow.code, reason: code, message, scheduledFor: scheduledForIso },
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
