import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JobsService, RunDetail, RunnerService } from '@epscheduler/sdk'
import { Audit, Backfill, Db, buildBackfillParams, nowIso } from '../src/index.js'

interface FakeJob {
  draft: { schedule: { kind: string; timezone: string } }
}

interface CallRecord {
  jobCode: string
  runSeq: number
  params: Record<string, unknown>
  triggerType: string
  mode: string
  actor: string | null | undefined
  startedAt: number
  finishedAt?: number
}

interface Behavior {
  delayMs?: number
  outcome?: 'success' | 'failed' | 'hang'
  error?: string
  throwError?: string
}

class FakeRunner {
  seq = 0
  runs = new Map<string, RunDetail & { startedWall: number }>()
  calls: CallRecord[] = []
  stopCalls: Array<{ jobCode: string; runSeq: number }> = []
  active = 0
  maxActive = 0
  behavior: (input: any, runSeq: number) => Behavior = () => ({ delayMs: 12 })
  private timers = new Map<string, NodeJS.Timeout>()

  private key(jobCode: string, runSeq: number): string {
    return `${jobCode}#${runSeq}`
  }

  private finish(key: string, status: 'success' | 'failed' | 'cancelled', error: string | null): void {
    const run = this.runs.get(key)
    if (!run || run.status !== 'running') return
    const now = Date.now()
    run.status = status
    run.error = error
    run.finishedAt = new Date(now).toISOString()
    run.durationMs = Math.max(0, now - run.startedWall)
    this.active -= 1
    const call = this.calls.find((c) => c.jobCode === run.jobCode && c.runSeq === run.runSeq)
    if (call) call.finishedAt = now
  }

  startRun(input: any): Promise<RunDetail> {
    const runSeq = ++this.seq
    const behavior = this.behavior(input, runSeq)
    if (behavior.throwError) return Promise.reject(new Error(behavior.throwError))
    const now = Date.now()
    const iso = new Date(now).toISOString()
    const key = this.key(input.jobCode, runSeq)
    const run: RunDetail & { startedWall: number } = {
      jobCode: input.jobCode,
      runSeq,
      revisionNo: 1,
      mode: input.mode,
      triggerType: input.triggerType,
      status: 'running',
      createdAt: iso,
      startedAt: iso,
      finishedAt: null,
      durationMs: null,
      error: null,
      parentJobCode: null,
      parentRunSeq: null,
      parentNodeKey: null,
      params: input.params ?? {},
      nodes: [],
      startedWall: now,
    }
    this.runs.set(key, run)
    this.calls.push({
      jobCode: input.jobCode,
      runSeq,
      params: input.params ?? {},
      triggerType: input.triggerType,
      mode: input.mode,
      actor: input.actor,
      startedAt: now,
    })
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    if ((behavior.outcome ?? 'success') === 'hang') return Promise.resolve(run)
    const timer = setTimeout(
      () => {
        this.timers.delete(key)
        const outcome = behavior.outcome ?? 'success'
        this.finish(key, outcome === 'failed' ? 'failed' : 'success', outcome === 'failed' ? (behavior.error ?? 'failed by test') : null)
      },
      behavior.delayMs ?? 12,
    )
    timer.unref?.()
    this.timers.set(key, timer)
    return Promise.resolve(run)
  }

  getRun(jobCode: string, runSeq: number): RunDetail | undefined {
    return this.runs.get(this.key(jobCode, runSeq))
  }

  stopRun(jobCode: string, runSeq: number): Promise<RunDetail> {
    this.stopCalls.push({ jobCode, runSeq })
    const key = this.key(jobCode, runSeq)
    const timer = this.timers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
    this.finish(key, 'cancelled', 'Cancelled by user')
    return Promise.resolve(this.runs.get(key)!)
  }
}

interface Ctx {
  db: Db
  audit: Audit
  jobs: Map<string, FakeJob>
  runner: FakeRunner
  backfill: Backfill
  seedJob: (code: string, tz?: string) => void
  insertRun: (code: string, runSeq: number, row: Record<string, unknown>) => void
  dispose: () => void
}

function setup(): Ctx {
  const db = new Db(':memory:')
  const audit = new Audit(db)
  const jobs = new Map<string, FakeJob>()
  const runner = new FakeRunner()
  const fakeJobs = {
    get: (code: string) => jobs.get(code),
  } as unknown as JobsService
  const backfill = new Backfill({
    db,
    jobs: fakeJobs,
    runner: runner as unknown as RunnerService,
    audit,
  })
  const seedJob = (code: string, tz = 'Asia/Shanghai'): void => {
    const now = nowIso()
    const draft = { name: code, schedule: { kind: 'cron', timezone: tz } }
    jobs.set(code, { draft: draft as any })
    db.run(
      'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
      [code, JSON.stringify(draft), now, now],
    )
  }
  const insertRun = (code: string, runSeq: number, row: Record<string, unknown>): void => {
    const now = nowIso()
    db.run(
      `INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at, started_at, finished_at, duration_ms, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        runSeq,
        row.revision_no ?? 1,
        row.mode ?? 'real',
        row.trigger_type ?? 'cron',
        row.status ?? 'success',
        JSON.stringify(row.params ?? {}),
        '{}',
        '{}',
        '1.0.0',
        row.created_at ?? now,
        row.created_at ?? now,
        row.created_at ?? now,
        1,
        row.error ?? null,
      ],
    )
  }
  return {
    db,
    audit,
    jobs,
    runner,
    backfill,
    seedJob,
    insertRun,
    dispose: () => db.close(),
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function auditRows(c: Ctx, action: string): Array<{ actor: string | null; target: string | null; details: any }> {
  return c.db
    .all<{ actor: string | null; target: string | null; details: string }>(
      'SELECT actor, target, details FROM audits WHERE action = ? ORDER BY id',
      [action],
    )
    .map((r) => ({ actor: r.actor, target: r.target, details: JSON.parse(r.details) }))
}

describe('backfill: planning', () => {
  it('computes pending/skipped/invalid items, validates structure and matches existing runs by params or createdAt', () => {
    const c = setup()
    try {
      c.seedJob('bf-plan', 'Asia/Shanghai')
      expect(() => c.backfill.plan('missing', { dates: ['2025-01-01'], slots: ['09:30'] })).toThrow(/not found/)
      try {
        c.backfill.plan('missing', { dates: ['2025-01-01'], slots: ['09:30'] })
      } catch (err: any) {
        expect(err.code).toBe('job_not_found')
        expect(err.status).toBe(404)
      }
      const badRequests: any[] = [
        { dates: [], slots: ['09:30'] },
        { dates: Array.from({ length: 32 }, (_, i) => `2025-01-${String((i % 28) + 1).padStart(2, '0')}`), slots: ['09:30'] },
        { dates: [123], slots: ['09:30'] },
        { dates: ['2025-01-01'], slots: [] },
        { dates: ['2025-01-01'], slots: Array.from({ length: 13 }, () => '09:30') },
        { dates: ['2025-01-01'], slots: [123] },
        { dates: ['2025-01-01'], slots: ['09:30'], params: [] },
        { dates: ['2025-01-01'], slots: ['09:30'], skipExisting: 'yes' },
      ]
      for (const request of badRequests) {
        expect(() => c.backfill.plan('bf-plan', request)).toThrow()
        try {
          c.backfill.plan('bf-plan', request)
        } catch (err: any) {
          expect(err.status).toBe(400)
          expect(err.code).toBe('invalid_request')
        }
      }

      // Existing successful scheduled/backfill runs:
      // - by params.batch dateCompact+slotCompact (createdAt points to a different slot/date on purpose)
      c.insertRun('bf-plan', 3, { params: { batch: { dateCompact: '20250101', slotCompact: '0930' } }, created_at: '2025-02-01T00:00:00.000Z' })
      // - duplicate matching run with a higher run_seq wins
      c.insertRun('bf-plan', 9, { params: { batch: { dateCompact: '20250101', slotCompact: '0930' } }, created_at: '2025-02-02T00:00:00.000Z' })
      // - by createdAt in the job timezone: 2025-01-02T02:16Z = 2025-01-02 10:16 Asia/Shanghai (no batch)
      c.insertRun('bf-plan', 4, { params: {}, created_at: '2025-01-02T02:16:00.000Z' })
      // - batch wins over createdAt (createdAt is 2025-01-03 18:20 Shanghai but batch says 2025-01-04 09:30)
      c.insertRun('bf-plan', 5, { params: { batch: { dateCompact: '20250104', slotCompact: '0930' } }, created_at: '2025-01-03T10:20:00.000Z' })
      // - ignored: failed run, test-mode run, manual/webhook/retry/rerun triggers
      c.insertRun('bf-plan', 6, { status: 'failed', params: { batch: { dateCompact: '20250105', slotCompact: '0930' } } })
      c.insertRun('bf-plan', 7, { mode: 'test', params: { batch: { dateCompact: '20250106', slotCompact: '0930' } } })
      c.insertRun('bf-plan', 8, { trigger_type: 'manual_test', params: { batch: { dateCompact: '20250107', slotCompact: '0930' } } })
      // - legacy top-level date/run_hhmm is ignored; manual_real is excluded even if createdAt matches (2025-01-08 09:30 Shanghai)
      c.insertRun('bf-plan', 10, { trigger_type: 'manual_real', params: { date: '20250101', run_hhmm: '0930' }, created_at: '2025-01-08T01:30:00.000Z' })
      // - webhook/retry/rerun runs are never treated as existing slots
      c.insertRun('bf-plan', 11, { trigger_type: 'webhook', params: { batch: { dateCompact: '20250108', slotCompact: '1016' } } })
      c.insertRun('bf-plan', 12, { trigger_type: 'retry', params: { batch: { dateCompact: '20250108', slotCompact: '1820' } } })
      c.insertRun('bf-plan', 13, { trigger_type: 'rerun', params: { batch: { dateCompact: '20250109', slotCompact: '1016' } } })
      // - cron run with no batch and old preview-ish params: fallback createdAt (2025-01-09 09:30 Shanghai); deploy/send_card are ignored
      c.insertRun('bf-plan', 14, { trigger_type: 'cron', params: { date: '20250101', run_hhmm: '0930', deploy: false, send_card: false }, created_at: '2025-01-09T01:30:00.000Z' })

      const plan = c.backfill.plan('bf-plan', {
        dates: ['2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04', '2025-01-05', '2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-02-30', '2999-01-01'],
        slots: ['09:30', '10:16', '18:20', '25:00'],
      })
      expect(plan.items).toHaveLength(44)
      const at = (date: string, slot: string) => plan.items.find((i) => i.date === date && i.slot === slot)!
      // date-major ordering: first four items are 2025-01-01 slots in input order
      expect(plan.items.slice(0, 4).map((i) => `${i.date} ${i.slot}`)).toEqual([
        '2025-01-01 09:30',
        '2025-01-01 10:16',
        '2025-01-01 18:20',
        '2025-01-01 25:00',
      ])
      expect(at('2025-01-01', '09:30')).toEqual({ date: '2025-01-01', slot: '09:30', status: 'skipped', existingRunSeq: 9 })
      expect(at('2025-01-01', '18:20').status).toBe('pending')
      expect(at('2025-01-02', '10:16')).toEqual({ date: '2025-01-02', slot: '10:16', status: 'skipped', existingRunSeq: 4 })
      expect(at('2025-01-02', '09:30').status).toBe('pending')
      expect(at('2025-01-03', '18:20').status).toBe('pending') // run #5's createdAt is not used when batch matches elsewhere
      expect(at('2025-01-04', '09:30')).toEqual({ date: '2025-01-04', slot: '09:30', status: 'skipped', existingRunSeq: 5 })
      expect(at('2025-01-05', '09:30').status).toBe('pending') // failed run ignored
      expect(at('2025-01-06', '09:30').status).toBe('pending') // test run ignored
      expect(at('2025-01-07', '09:30').status).toBe('pending') // manual_test ignored
      expect(at('2025-01-08', '09:30').status).toBe('pending') // manual_real ignored despite legacy params.batch match
      expect(at('2025-01-08', '10:16').status).toBe('pending') // webhook ignored
      expect(at('2025-01-08', '18:20').status).toBe('pending') // retry ignored
      expect(at('2025-01-09', '09:30')).toEqual({ date: '2025-01-09', slot: '09:30', status: 'skipped', existingRunSeq: 14 })
      expect(at('2025-01-09', '10:16').status).toBe('pending') // rerun ignored
      expect(at('2025-01-01', '25:00')).toEqual({ date: '2025-01-01', slot: '25:00', status: 'invalid', reason: 'invalid_slot' })
      for (const slot of ['09:30', '10:16', '18:20', '25:00']) {
        expect(at('2025-02-30', slot)).toEqual({ date: '2025-02-30', slot, status: 'invalid', reason: 'invalid_date' })
        expect(at('2999-01-01', slot)).toEqual({ date: '2999-01-01', slot, status: 'invalid', reason: 'future_date' })
      }

      // skipExisting=false keeps existing items pending without existingRunSeq; invalid items stay invalid.
      const noSkip = c.backfill.plan('bf-plan', {
        dates: ['2025-01-01', '2025-02-30'],
        slots: ['09:30', '25:00'],
        skipExisting: false,
      })
      expect(noSkip.items[0]).toEqual({ date: '2025-01-01', slot: '09:30', status: 'pending' })
      expect(noSkip.items[1]).toEqual({ date: '2025-01-01', slot: '25:00', status: 'invalid', reason: 'invalid_slot' })
      expect(noSkip.items[2]).toEqual({ date: '2025-02-30', slot: '09:30', status: 'invalid', reason: 'invalid_date' })
    } finally {
      c.dispose()
    }
  })

  it('rejects invalid date strings and future dates per item in the job timezone', () => {
    const c = setup()
    try {
      c.seedJob('bf-dates', 'UTC')
      const plan = c.backfill.plan('bf-dates', {
        dates: ['2025-13-01', '2025-1-01', 'yesterday'],
        slots: ['9:16', '24:00', '10:60', '00:00'],
        skipExisting: false,
      })
      for (const date of ['2025-13-01', '2025-1-01', 'yesterday']) {
        expect(plan.items.find((i) => i.date === date && i.slot === '00:00')).toEqual({
          date,
          slot: '00:00',
          status: 'invalid',
          reason: 'invalid_date',
        })
      }
      for (const slot of ['9:16', '24:00', '10:60']) {
        expect(plan.items.find((i) => i.date === '2025-13-01' && i.slot === slot)!.reason).toBe('invalid_date')
      }
    } finally {
      c.dispose()
    }
  })
})

describe('backfill: execution', () => {
  it('runs items serially with injected params and recursive placeholder replacement', async () => {
    const c = setup()
    try {
      c.seedJob('bf-run', 'Asia/Shanghai')
      expect(
        buildBackfillParams(
          {
            date: 'CUSTOM',
            label: '{{date}}|{{date_compact}}|{{slot}}|{{slot_compact}}|{{run_ts}}',
            untouched: '{{unknown}}',
            nested: { arr: ['d={{date_compact}}', { s: '{{slot}}' }], n: 5, flag: true },
          },
          '2025-03-04',
          '05:06',
        ),
      ).toEqual({
        batch: { date: '2025-03-04', dateCompact: '20250304', slot: '05:06', slotCompact: '0506', runTs: '202503040506' },
        date: 'CUSTOM',
        label: '2025-03-04|20250304|05:06|0506|202503040506',
        untouched: '{{unknown}}',
        nested: { arr: ['d=20250304', { s: '05:06' }], n: 5, flag: true },
      })
      // A custom top-level params.batch overrides the injected batch object (shallow merge).
      expect(buildBackfillParams({ batch: { custom: true } }, '2025-03-04', '05:06')).toEqual({ batch: { custom: true } })

      const record = await c.backfill.create(
        'bf-run',
        {
          dates: ['2025-01-01', '2025-01-02'],
          slots: ['09:30', '18:20'],
          params: {
            label: '{{date}}|{{date_compact}}|{{slot}}|{{slot_compact}}|{{run_ts}}',
            nested: { arr: ['d={{date_compact}}', { t: '{{slot_compact}}' }], n: 5 },
          },
        },
        'operator',
      )
      expect(record.id).toMatch(/^bf-/)
      expect(record.jobCode).toBe('bf-run')
      expect(record.actor).toBe('operator')
      expect(record.dates).toEqual(['2025-01-01', '2025-01-02'])
      expect(record.slots).toEqual(['09:30', '18:20'])
      expect(record.skipExisting).toBe(true)
      expect(record.status).toBe('running')
      await c.backfill.whenDone(record.id)
      expect(record.status).toBe('completed')
      expect(record.startedAt).toBeTruthy()
      expect(record.finishedAt).toBeTruthy()
      expect(record.items.map((i) => `${i.date} ${i.slot}:${i.status}`)).toEqual([
        '2025-01-01 09:30:success',
        '2025-01-01 18:20:success',
        '2025-01-02 09:30:success',
        '2025-01-02 18:20:success',
      ])
      expect(record.items.every((i) => typeof i.runSeq === 'number' && i.startedAt && i.finishedAt)).toBe(true)
      expect(c.runner.calls.map((call) => [call.params.batch.date, call.params.batch.slot])).toEqual([
        ['2025-01-01', '09:30'],
        ['2025-01-01', '18:20'],
        ['2025-01-02', '09:30'],
        ['2025-01-02', '18:20'],
      ])
      expect(c.runner.calls.every((call) => !('date' in call.params) && !('run_hhmm' in call.params) && !('run_ts' in call.params) && !('run_date' in call.params))).toBe(true)
      // Serial: never more than one active run, and each call carries the backfill trigger + actor.
      expect(c.runner.maxActive).toBe(1)
      for (let i = 0; i < c.runner.calls.length; i++) {
        const call = c.runner.calls[i]!
        expect(call.triggerType).toBe('backfill')
        expect(call.mode).toBe('real')
        expect(call.actor).toBe('operator')
        if (i > 0) expect(call.startedAt).toBeGreaterThanOrEqual(c.runner.calls[i - 1]!.finishedAt!)
      }
      expect(c.runner.calls[0]!.params).toEqual({
        batch: { date: '2025-01-01', dateCompact: '20250101', slot: '09:30', slotCompact: '0930', runTs: '202501010930' },
        label: '2025-01-01|20250101|09:30|0930|202501010930',
        nested: { arr: ['d=20250101', { t: '0930' }], n: 5 },
      })
      expect(c.runner.calls[3]!.params).toMatchObject({
        batch: { date: '2025-01-02', dateCompact: '20250102', slot: '18:20', slotCompact: '1820', runTs: '202501021820' },
        label: '2025-01-02|20250102|18:20|1820|202501021820',
        nested: { arr: ['d=20250102', { t: '1820' }], n: 5 },
      })

      const audits = auditRows(c, 'backfill.start')
      expect(audits).toHaveLength(1)
      expect(audits[0]!.actor).toBe('operator')
      expect(audits[0]!.target).toBe(record.id)
      expect(audits[0]!.details).toMatchObject({
        backfillId: record.id,
        jobCode: 'bf-run',
        dates: ['2025-01-01', '2025-01-02'],
        slots: ['09:30', '18:20'],
        skipExisting: true,
        paramsKeys: ['label', 'nested'],
        itemCount: 4,
        pendingCount: 4,
      })
      // Completion audit events carry final status + counts only, never param values.
      const finishAudits = auditRows(c, 'backfill.finish').filter((a) => a.target === record.id)
      expect(finishAudits).toHaveLength(1)
      expect(finishAudits[0]).toMatchObject({
        actor: 'operator',
        target: record.id,
        details: {
          backfillId: record.id,
          jobCode: 'bf-run',
          status: 'completed',
          itemCount: 4,
          pendingCount: 0,
          runningCount: 0,
          successCount: 4,
          failedCount: 0,
          cancelledCount: 0,
          skippedCount: 0,
          invalidCount: 0,
        },
      })
      expect(JSON.stringify(finishAudits[0]!.details)).not.toContain('2025-01-01|20250101')
      const completeAudits = auditRows(c, 'backfill.complete').filter((a) => a.target === record.id)
      expect(completeAudits).toHaveLength(1)
      expect(completeAudits[0]).toMatchObject({ actor: 'operator', target: record.id })
      expect(completeAudits[0]!.details).toEqual(finishAudits[0]!.details)
      // The completed record + items are persisted with final statuses.
      const persisted = c.db.get<{ status: string; finished_at: string }>('SELECT status, finished_at FROM backfill_records WHERE id = ?', [record.id])
      expect(persisted).toMatchObject({ status: 'completed', finished_at: record.finishedAt })
      expect(c.db.all<{ status: string }>('SELECT status FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', [record.id]).map((r) => r.status)).toEqual(['success', 'success', 'success', 'success'])
    } finally {
      c.dispose()
    }
  })

  it('continues after item failures and start failures, skips existing items, and records error details', async () => {
    const c = setup()
    try {
      c.seedJob('bf-fail', 'UTC')
      c.runner.behavior = (input: any) => {
        if (input.params.batch.date === '2025-01-01' && input.params.batch.slot === '18:20') {
          return { delayMs: 5, outcome: 'failed', error: 'boom-1820' }
        }
        if (input.params.batch.date === '2025-01-02' && input.params.batch.slot === '09:30') {
          return { throwError: 'start rejected' }
        }
        return { delayMs: 5 }
      }
      // Existing successful run for 2025-01-01 09:30 by params.
      c.insertRun('bf-fail', 1, { params: { batch: { dateCompact: '20250101', slotCompact: '0930' } }, created_at: '2025-01-01T00:00:00.000Z' })
      const record = await c.backfill.create(
        'bf-fail',
        { dates: ['2025-01-01', '2025-01-02'], slots: ['09:30', '18:20'], skipExisting: true },
        'operator',
      )
      await c.backfill.whenDone(record.id)
      expect(record.status).toBe('failed')
      const statuses = record.items.map((i) => `${i.date} ${i.slot}:${i.status}`)
      expect(statuses).toEqual([
        '2025-01-01 09:30:skipped',
        '2025-01-01 18:20:failed',
        '2025-01-02 09:30:failed',
        '2025-01-02 18:20:success',
      ])
      expect(record.items[0]).toMatchObject({ existingRunSeq: 1, status: 'skipped' })
      expect(record.items[0]!.runSeq).toBeUndefined()
      expect(record.items[1]).toMatchObject({ status: 'failed', error: 'boom-1820' })
      expect(record.items[2]).toMatchObject({ status: 'failed', error: 'start rejected' })
      expect(record.items[2]!.runSeq).toBeUndefined()
      expect(record.items[3]!.runSeq).toBeTypeOf('number')
      expect(c.runner.calls.map((call) => `${call.params.batch.date} ${call.params.batch.slot}`)).toEqual([
        '2025-01-01 18:20',
        '2025-01-02 18:20',
      ])
      expect(c.runner.maxActive).toBe(1)

      // skipExisting=false re-runs the existing slot too.
      c.runner.calls = []
      c.runner.behavior = () => ({ delayMs: 5 })
      const rerunAll = await c.backfill.create(
        'bf-fail',
        { dates: ['2025-01-01'], slots: ['09:30'], skipExisting: false },
        'operator',
      )
      await c.backfill.whenDone(rerunAll.id)
      expect(rerunAll.status).toBe('completed')
      expect(rerunAll.items[0]).toMatchObject({ date: '2025-01-01', slot: '09:30', status: 'success' })
      expect(rerunAll.items[0]!.existingRunSeq).toBeUndefined()
      expect(c.runner.calls).toHaveLength(1)

      // Invalid-only requests complete with no runs.
      c.runner.calls = []
      const invalidOnly = await c.backfill.create('bf-fail', { dates: ['2999-01-01', 'not-a-date'], slots: ['10:16'] }, 'operator')
      await c.backfill.whenDone(invalidOnly.id)
      expect(invalidOnly.status).toBe('completed')
      expect(invalidOnly.items.map((i) => i.status)).toEqual(['invalid', 'invalid'])
      expect(c.runner.calls).toHaveLength(0)

      // Failed batches get unified finish + specific failed audits with final counts (no params).
      const failedFinish = auditRows(c, 'backfill.finish').filter((a) => a.target === record.id)
      expect(failedFinish).toHaveLength(1)
      expect(failedFinish[0]!.details).toMatchObject({
        backfillId: record.id,
        jobCode: 'bf-fail',
        status: 'failed',
        itemCount: 4,
        successCount: 1,
        failedCount: 2,
        skippedCount: 1,
        cancelledCount: 0,
        invalidCount: 0,
      })
      const failedSpecific = auditRows(c, 'backfill.failed').filter((a) => a.target === record.id)
      expect(failedSpecific).toHaveLength(1)
      expect(failedSpecific[0]!.details).toEqual(failedFinish[0]!.details)
      expect(c.db.get<{ status: string }>('SELECT status FROM backfill_records WHERE id = ?', [record.id])).toEqual({ status: 'failed' })
      expect(c.db.all<{ status: string }>('SELECT status FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', [record.id]).map((r) => r.status)).toEqual(['skipped', 'failed', 'failed', 'success'])
    } finally {
      c.dispose()
    }
  })

  it('cancels pending items and stops the running item, idempotently, with audit', async () => {
    const c = setup()
    try {
      c.seedJob('bf-cancel', 'UTC')
      c.runner.behavior = () => ({ outcome: 'hang' })
      const record = await c.backfill.create('bf-cancel', { dates: ['2025-01-01', '2025-01-02'], slots: ['09:30'] }, 'operator')
      await waitFor(() => record.items[0]!.status === 'running' && c.runner.calls.length === 1, 2000, 'first item running')
      expect(record.status).toBe('running')
      const cancelled = await c.backfill.cancel(record.id, 'canceller')
      expect(cancelled).toBe(record)
      expect(record.status).toBe('cancelled')
      expect(record.finishedAt).toBeTruthy()
      expect(record.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled'])
      expect(record.items[0]!.runSeq).toBe(1)
      expect(record.items[1]!.runSeq).toBeUndefined()
      expect(record.items[1]!.finishedAt).toBeTruthy()
      expect(c.runner.stopCalls).toEqual([{ jobCode: 'bf-cancel', runSeq: 1 }])
      expect(c.runner.calls).toHaveLength(1)
      const audits = auditRows(c, 'backfill.cancel')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ actor: 'canceller', target: record.id })
      expect(audits[0]!.details).toMatchObject({ backfillId: record.id, jobCode: 'bf-cancel', status: 'cancelled', itemCount: 2, cancelledCount: 2, failedCount: 0, successCount: 0 })
      const cancelFinish = auditRows(c, 'backfill.finish').filter((a) => a.target === record.id)
      expect(cancelFinish).toHaveLength(1)
      expect(cancelFinish[0]).toMatchObject({
        actor: 'operator',
        details: { backfillId: record.id, jobCode: 'bf-cancel', status: 'cancelled', itemCount: 2, cancelledCount: 2, pendingCount: 0 },
      })
      expect(c.db.get<{ status: string }>('SELECT status FROM backfill_records WHERE id = ?', [record.id])).toEqual({ status: 'cancelled' })
      expect(c.db.all<{ status: string }>('SELECT status FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', [record.id]).map((r) => r.status)).toEqual(['cancelled', 'cancelled'])

      // Idempotent second cancel: same terminal record, no additional stop.
      const again = await c.backfill.cancel(record.id, 'canceller')
      expect(again.status).toBe('cancelled')
      expect(c.runner.stopCalls).toHaveLength(1)
      expect(c.runner.calls).toHaveLength(1)
      await expect(c.backfill.cancel('bf-missing', 'x')).rejects.toMatchObject({ status: 404, code: 'backfill_not_found' })
    } finally {
      c.dispose()
    }
  })

  it('lists the latest 50 newest-first while retaining older persisted records for get()', async () => {
    const c = setup()
    try {
      c.seedJob('bf-many', 'UTC')
      const ids: string[] = []
      for (let i = 0; i < 51; i++) {
        const record = await c.backfill.create('bf-many', { dates: ['2999-01-01'], slots: ['10:16'] }, 'operator')
        await c.backfill.whenDone(record.id)
        ids.push(record.id)
      }
      expect(new Set(ids).size).toBe(51)
      const list = c.backfill.list()
      expect(list).toHaveLength(50)
      expect(list[0]!.id).toBe(ids[50])
      expect(list[49]!.id).toBe(ids[1])
      // DB keeps every record; get(id) falls back to SQLite for records outside the in-memory window.
      expect(c.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM backfill_records')!.c).toBe(51)
      expect(c.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM backfill_items')!.c).toBe(51)
      const oldest = c.backfill.get(ids[0]!)
      expect(oldest).toMatchObject({ id: ids[0], jobCode: 'bf-many', status: 'completed', actor: 'operator', dates: ['2999-01-01'], slots: ['10:16'], skipExisting: true })
      expect(oldest!.items).toEqual([{ date: '2999-01-01', slot: '10:16', status: 'invalid', reason: 'future_date' }])
      expect(c.backfill.get(ids[50]!)).toBeTruthy()
    } finally {
      c.dispose()
    }
  })

  it('dispose cancels running loops, refuses new items, and rejects new batches; cancelAll only cancels current batches', async () => {
    const c = setup()
    try {
      c.seedJob('bf-dispose', 'UTC')
      c.runner.behavior = () => ({ outcome: 'hang' })
      const record = await c.backfill.create('bf-dispose', { dates: ['2025-01-01', '2025-01-02'], slots: ['09:30'] }, 'operator')
      await waitFor(() => record.items[0]!.status === 'running' && c.runner.calls.length === 1, 2000, 'first item running')
      await c.backfill.cancelAll()
      expect(record.status).toBe('cancelled')
      expect(record.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled'])
      expect(c.runner.calls).toHaveLength(1)

      // cancelAll does not close the manager: a new batch can still run.
      c.runner.calls = []
      c.runner.behavior = () => ({ delayMs: 5 })
      const afterCancelAll = await c.backfill.create('bf-dispose', { dates: ['2025-01-03'], slots: ['09:30'] }, 'operator')
      await c.backfill.whenDone(afterCancelAll.id)
      expect(afterCancelAll.status).toBe('completed')
      expect(c.runner.calls).toHaveLength(1)

      // dispose: cancels running loop, refuses further items and rejects new batches.
      c.runner.calls = []
      c.runner.behavior = () => ({ outcome: 'hang' })
      const running = await c.backfill.create('bf-dispose', { dates: ['2025-01-04', '2025-01-05'], slots: ['09:30'] }, 'operator')
      await waitFor(() => running.items[0]!.status === 'running' && c.runner.calls.length === 1, 2000, 'disposable item running')
      await c.backfill.dispose(500)
      expect(running.status).toBe('cancelled')
      expect(running.items.map((i) => i.status)).toEqual(['cancelled', 'cancelled'])
      expect(c.runner.calls).toHaveLength(1) // no second item was ever started
      await expect(c.backfill.create('bf-dispose', { dates: ['2025-01-06'], slots: ['09:30'] }, 'operator')).rejects.toMatchObject({
        status: 503,
        code: 'backfill_unavailable',
      })
      expect(c.runner.calls).toHaveLength(1)
    } finally {
      c.dispose()
    }
  })
})


describe('backfill: persistence, restart recovery and failure handling', () => {
  function fileSetup(dir: string): { db: Db; audit: Audit; jobs: Map<string, FakeJob>; fakeJobs: JobsService; runner: FakeRunner; seedJob: (code: string, tz?: string) => void } {
    const db = new Db(join(dir, 'eps.db'))
    const audit = new Audit(db)
    const jobs = new Map<string, FakeJob>()
    const runner = new FakeRunner()
    const fakeJobs = { get: (code: string) => jobs.get(code) } as unknown as JobsService
    const seedJob = (code: string, tz = 'UTC'): void => {
      const now = nowIso()
      const draft = { name: code, schedule: { kind: 'cron', timezone: tz } }
      jobs.set(code, { draft: draft as any })
      db.run(
        'INSERT OR IGNORE INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
        [code, JSON.stringify(draft), now, now],
      )
    }
    return { db, audit, jobs, fakeJobs, runner, seedJob }
  }

  it('persists records/items and reloads them from a fresh instance on the same SQLite DB without re-running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-backfill-persist-'))
    let firstDb: Db | undefined
    let secondDb: Db | undefined
    try {
      const one = fileSetup(dir)
      firstDb = one.db
      one.seedJob('bf-persist', 'UTC')
      const b1 = new Backfill({ db: one.db, jobs: one.fakeJobs, runner: one.runner as unknown as RunnerService, audit: one.audit })
      const record = await b1.create('bf-persist', {
        dates: ['2025-01-01'],
        slots: ['09:30', '18:20'],
        params: { label: '{{date}}', nested: { n: 1 } },
      }, 'operator')
      await b1.whenDone(record.id)
      expect(record.status).toBe('completed')
      expect(record.items.every((i) => i.status === 'success')).toBe(true)
      expect(one.runner.calls).toHaveLength(2)
      const rawRow = one.db.get<{ params_json: string; status: string; skip_existing: number }>('SELECT params_json, status, skip_existing FROM backfill_records WHERE id = ?', [record.id])!
      expect(rawRow.status).toBe('completed')
      expect(rawRow.skip_existing).toBe(1)
      expect(JSON.parse(rawRow.params_json)).toEqual({ label: '{{date}}', nested: { n: 1 } })
      const rawItems = one.db.all<{ item_index: number; date: string; slot: string; status: string; run_seq: number; error: string | null; started_at: string; finished_at: string }>('SELECT * FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', [record.id])
      expect(rawItems.map((i) => [i.item_index, i.status, i.run_seq])).toEqual([[0, 'success', 1], [1, 'success', 2]])
      firstDb.close()
      firstDb = undefined

      const two = fileSetup(dir)
      secondDb = two.db
      // Same job definition is available again in the fresh process; the batch must not auto-resume.
      two.seedJob('bf-persist', 'UTC')
      const b2 = new Backfill({ db: two.db, jobs: two.fakeJobs, runner: two.runner as unknown as RunnerService, audit: two.audit })
      expect(two.runner.calls).toHaveLength(0)
      expect(b2.list().map((r) => r.id)).toEqual([record.id])
      expect(b2.get(record.id)).toEqual(record)
      const audits = two.db.all<{ action: string; details: string }>("SELECT action, details FROM audits WHERE target = ? ORDER BY id", [record.id])
      expect(audits.map((a) => a.action).sort()).toEqual(['backfill.complete', 'backfill.finish', 'backfill.start'])
      const finish = audits.find((a) => a.action === 'backfill.finish')!
      expect(JSON.parse(finish.details)).toMatchObject({ backfillId: record.id, status: 'completed', itemCount: 2, successCount: 2 })
    } finally {
      firstDb?.close()
      secondDb?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('marks a batch left running by a previous process as failed/interrupted (no auto-resume), persists recovery and audits it once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-backfill-recover-'))
    let db: Db | undefined
    let db2: Db | undefined
    try {
      const one = fileSetup(dir)
      db = one.db
      one.seedJob('bf-recover', 'UTC')
      const created = '2026-01-01T00:00:00.000Z'
      const started = '2026-01-01T00:00:01.000Z'
      db.run(
        `INSERT INTO backfill_records (id, job_code, status, actor, dates_json, slots_json, params_json, skip_existing, created_at, started_at, finished_at)
         VALUES ('bf-crashed', 'bf-recover', 'running', 'operator', ?, ?, ?, 1, ?, ?, NULL)`,
        [JSON.stringify(['2025-01-01']), JSON.stringify(['09:30', '18:20', '20:00', '21:00']), JSON.stringify({ label: 'x', secret: '***' }), created, started],
      )
      const items: Array<[number, string, string, string | null, number | null, string | null, number | null, string | null, string | null]> = [
        [0, '09:30', 'running', null, null, 7, null, started, null],
        [1, '18:20', 'pending', null, null, null, null, null, null],
        [2, '20:00', 'skipped', null, 3, null, null, null, null],
        [3, '21:00', 'invalid', 'future_date', null, null, null, null, null],
      ]
      for (const [idx, slot, status, reason, existing, runSeq, error, startedAt, finishedAt] of items) {
        db.run(
          `INSERT INTO backfill_items (backfill_id, item_index, date, slot, status, existing_run_seq, reason, run_seq, error, started_at, finished_at)
           VALUES ('bf-crashed', ?, '2025-01-01', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [idx, slot, status, existing, reason, runSeq, error, startedAt, finishedAt],
        )
      }
      db.close()
      db = undefined

      const two = fileSetup(dir)
      db2 = two.db
      two.seedJob('bf-recover', 'UTC')
      const backfill = new Backfill({ db: two.db, jobs: two.fakeJobs, runner: two.runner as unknown as RunnerService, audit: two.audit })
      expect(two.runner.calls).toHaveLength(0)
      const record = backfill.get('bf-crashed')!
      expect(record).toMatchObject({ id: 'bf-crashed', jobCode: 'bf-recover', status: 'failed', actor: 'operator', skipExisting: true, createdAt: created, startedAt: started, params: { label: 'x', secret: '***' } })
      expect(record.finishedAt).toBeTruthy()
      expect(record.items[0]).toMatchObject({ date: '2025-01-01', slot: '09:30', status: 'failed', error: 'Interrupted by server restart', runSeq: 7, startedAt: started })
      expect(record.items[0]!.finishedAt).toBeTruthy()
      expect(record.items[1]).toMatchObject({ slot: '18:20', status: 'cancelled', error: 'Interrupted by server restart' })
      expect(record.items[1]!.finishedAt).toBeTruthy()
      expect(record.items[2]).toMatchObject({ slot: '20:00', status: 'skipped', existingRunSeq: 3 })
      expect(record.items[3]).toMatchObject({ slot: '21:00', status: 'invalid', reason: 'future_date' })
      // Recovery is persisted so a second restart sees the same terminal state.
      const row = two.db.get<{ status: string; finished_at: string }>('SELECT status, finished_at FROM backfill_records WHERE id = ?', ['bf-crashed'])!
      expect(row).toMatchObject({ status: 'failed', finished_at: record.finishedAt })
      const dbItems = two.db.all<{ item_index: number; status: string; error: string | null }>('SELECT item_index, status, error FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', ['bf-crashed'])
      expect(dbItems.map((i) => [i.item_index, i.status, i.error])).toEqual([
        [0, 'failed', 'Interrupted by server restart'],
        [1, 'cancelled', 'Interrupted by server restart'],
        [2, 'skipped', null],
        [3, 'invalid', null],
      ])
      const audits = auditRows({ db: two.db } as Ctx, 'backfill.finish').filter((a) => a.target === 'bf-crashed')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ actor: 'system', target: 'bf-crashed' })
      expect(audits[0]!.details).toMatchObject({
        backfillId: 'bf-crashed', jobCode: 'bf-recover', status: 'failed', interrupted: true, reason: 'Interrupted by server restart',
        itemCount: 4, pendingCount: 0, runningCount: 0, successCount: 0, failedCount: 1, cancelledCount: 1, skippedCount: 1, invalidCount: 1,
      })
      expect(auditRows({ db: two.db } as Ctx, 'backfill.failed').filter((a) => a.target === 'bf-crashed')).toHaveLength(1)
      expect(auditRows({ db: two.db } as Ctx, 'backfill.complete')).toHaveLength(0)
      db2.close()
      db2 = undefined

      // Reopen once more: already-terminal record is not recovered/audited again.
      const three = fileSetup(dir)
      db2 = three.db
      three.seedJob('bf-recover', 'UTC')
      const backfill2 = new Backfill({ db: three.db, jobs: three.fakeJobs, runner: three.runner as unknown as RunnerService, audit: three.audit })
      expect(backfill2.get('bf-crashed')).toMatchObject({ status: 'failed', finishedAt: record.finishedAt })
      expect(auditRows({ db: three.db } as Ctx, 'backfill.finish').filter((a) => a.target === 'bf-crashed')).toHaveLength(1)
    } finally {
      db?.close()
      db2?.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('logs persistence failures without crashing create/run/cancel, keeping the in-memory result', async () => {
    const c = setup()
    const warnings: string[] = []
    const originalWarn = console.warn
    const originalRun = c.db.run.bind(c.db)
    try {
      c.seedJob('bf-broken', 'UTC')
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
      c.db.run = (() => { throw new Error('simulated disk full') }) as typeof c.db.run

      const record = await c.backfill.create('bf-broken', { dates: ['2025-01-01'], slots: ['09:30'] }, 'operator')
      expect(record.status).toBe('running')
      await c.backfill.whenDone(record.id)
      expect(record.status).toBe('completed')
      expect(record.items[0]).toMatchObject({ date: '2025-01-01', slot: '09:30', status: 'success' })
      const cancelled = await c.backfill.cancel(record.id, 'operator')
      expect(cancelled.status).toBe('completed')
      expect(warnings.some((w) => w.includes('[backfill] Failed to') && w.includes('simulated disk full'))).toBe(true)
      expect(warnings.some((w) => w.includes('simulated disk full'))).toBe(true)

      // A failing DB read on get()/load/new batch id probe is also tolerated.
      c.db.get = (() => { throw new Error('simulated read failure') }) as typeof c.db.get
      expect(c.backfill.list()).toHaveLength(1)
      const second = await c.backfill.create('bf-broken', { dates: ['2025-01-01'], slots: ['18:20'] }, 'operator')
      await c.backfill.whenDone(second.id)
      expect(second.status).toBe('completed')
    } finally {
      console.warn = originalWarn
      c.db.run = originalRun
      c.dispose()
    }
  })
})
