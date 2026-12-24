import { describe, expect, it } from 'vitest'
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

      // Existing real successful runs:
      // - by params date+run_hhmm (createdAt points to a different slot/date on purpose)
      c.insertRun('bf-plan', 3, { params: { date: '20250101', run_hhmm: '0930' }, created_at: '2025-02-01T00:00:00.000Z' })
      // - duplicate matching run with a higher run_seq wins
      c.insertRun('bf-plan', 9, { params: { date: '20250101', run_hhmm: '0930' }, created_at: '2025-02-02T00:00:00.000Z' })
      // - by createdAt in the job timezone: 2025-01-02T02:16Z = 2025-01-02 10:16 Asia/Shanghai
      c.insertRun('bf-plan', 4, { params: {}, created_at: '2025-01-02T02:16:00.000Z' })
      // - params.date present but run_hhmm missing -> falls back to createdAt (2025-01-03 18:20 Shanghai)
      c.insertRun('bf-plan', 5, { params: { date: '20250104' }, created_at: '2025-01-03T10:20:00.000Z' })
      // - ignored: failed run, test-mode run, manual_test trigger, and a params run whose date is elsewhere
      c.insertRun('bf-plan', 6, { status: 'failed', params: { date: '20250105', run_hhmm: '0930' } })
      c.insertRun('bf-plan', 7, { mode: 'test', params: { date: '20250106', run_hhmm: '0930' } })
      c.insertRun('bf-plan', 8, { trigger_type: 'manual_test', params: { date: '20250107', run_hhmm: '0930' } })
      c.insertRun('bf-plan', 10, { params: { date: '20250108', run_hhmm: '0930' }, created_at: '2025-01-09T02:16:00.000Z' })
      c.insertRun('bf-plan', 11, { params: { date: '20250109', run_hhmm: '0930', deploy: false, send_card: false } })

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
      expect(at('2025-01-03', '18:20')).toEqual({ date: '2025-01-03', slot: '18:20', status: 'skipped', existingRunSeq: 5 })
      // 2025-01-04 09:30 must not be matched by run #10's createdAt
      expect(at('2025-01-04', '09:30').status).toBe('pending')
      expect(at('2025-01-05', '09:30').status).toBe('pending') // failed run ignored
      expect(at('2025-01-06', '09:30').status).toBe('pending') // test run ignored
      expect(at('2025-01-07', '09:30').status).toBe('pending') // manual_test ignored
      expect(at('2025-01-08', '09:30')).toEqual({ date: '2025-01-08', slot: '09:30', status: 'skipped', existingRunSeq: 10 })
      expect(at('2025-01-09', '09:30').status).toBe('pending') // safe preview run (deploy=false/send_card=false) ignored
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
        date: 'CUSTOM',
        run_hhmm: '0506',
        run_ts: '202503040506',
        run_date: '2025-03-04',
        label: '2025-03-04|20250304|05:06|0506|202503040506',
        untouched: '{{unknown}}',
        nested: { arr: ['d=20250304', { s: '05:06' }], n: 5, flag: true },
      })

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
      expect(c.runner.calls.map((call) => [call.params.date, call.params.run_hhmm])).toEqual([
        ['20250101', '0930'],
        ['20250101', '1820'],
        ['20250102', '0930'],
        ['20250102', '1820'],
      ])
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
        date: '20250101',
        run_hhmm: '0930',
        run_ts: '202501010930',
        run_date: '2025-01-01',
        label: '2025-01-01|20250101|09:30|0930|202501010930',
        nested: { arr: ['d=20250101', { t: '0930' }], n: 5 },
      })
      expect(c.runner.calls[3]!.params).toMatchObject({
        date: '20250102',
        run_hhmm: '1820',
        run_ts: '202501021820',
        run_date: '2025-01-02',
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
    } finally {
      c.dispose()
    }
  })

  it('continues after item failures and start failures, skips existing items, and records error details', async () => {
    const c = setup()
    try {
      c.seedJob('bf-fail', 'UTC')
      c.runner.behavior = (input: any) => {
        if (input.params.run_date === '2025-01-01' && input.params.run_hhmm === '1820') {
          return { delayMs: 5, outcome: 'failed', error: 'boom-1820' }
        }
        if (input.params.run_date === '2025-01-02' && input.params.run_hhmm === '0930') {
          return { throwError: 'start rejected' }
        }
        return { delayMs: 5 }
      }
      // Existing successful run for 2025-01-01 09:30 by params.
      c.insertRun('bf-fail', 1, { params: { date: '20250101', run_hhmm: '0930' }, created_at: '2025-01-01T00:00:00.000Z' })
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
      expect(c.runner.calls.map((call) => `${call.params.run_date} ${call.params.run_hhmm}`)).toEqual([
        '2025-01-01 1820',
        '2025-01-02 1820',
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
      expect(audits[0]!.details).toMatchObject({ backfillId: record.id, jobCode: 'bf-cancel', status: 'cancelled' })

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

  it('keeps only the latest 50 backfill records and returns them newest first', async () => {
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
      expect(c.backfill.get(ids[0]!)).toBeUndefined()
      expect(c.backfill.get(ids[50]!)).toBeTruthy()
    } finally {
      c.dispose()
    }
  })
})
