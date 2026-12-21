/**
 * 调度器黑盒契约：interval/cron 时区、nextRunAt、启用/禁用调度、并发策略（skip/queue/allow）。
 * 通过 EPS_SCHEDULER_TICK_MS=100 缩短 tick，不依赖长时间 sleep。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk } from '../helpers/client.ts'
import { makeDraft, singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { sleep, waitFor } from '../helpers/harness.ts'
import { nextDailyAt, nextJan1Midnight } from '../helpers/cron-time.ts'

const ctx = useIsolatedServer({ env: { EPS_SCHEDULER_TICK_MS: '100' } })
const admin = () => adminOf(ctx)

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function listRuns(code: string): Promise<{ items: any[]; total: number }> {
  const res = await admin().get(`/api/runs?jobCode=${code}&page=1&size=100`)
  expect(res.status, describeResponse(res)).toBe(200)
  return { items: res.body.items, total: res.body.total }
}

async function getJob(code: string): Promise<any> {
  const res = await admin().get(`/api/jobs/${code}`)
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body
}

async function trigger(code: string, mode: 'test' | 'real' = 'test') {
  return admin().post(`/api/jobs/${code}/runs`, { mode, params: {} })
}

async function getRun(code: string, runSeq: number): Promise<any> {
  const res = await admin().get(`/api/runs/${code}/${runSeq}`)
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body
}

async function waitRunTerminal(code: string, runSeq: number, timeoutMs = 12_000): Promise<any> {
  return waitFor(
    async () => {
      const run = await getRun(code, runSeq)
      return TERMINAL.includes(run.status) ? run : undefined
    },
    { timeoutMs, intervalMs: 80, label: `run ${code}/${runSeq} 终态` },
  )
}

function scheduledDraft(schedule: JobDraft['schedule'], overrides: Partial<JobDraft> = {}): JobDraft {
  return singleNoopDraft(
    {
      schedule,
      concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 },
      ...overrides,
    },
    { message: 'scheduled' },
  )
}

describe('调度与 nextRunAt', () => {
  it('interval 作业发布并启用后按短间隔触发 real 运行（triggerType=cron）；禁用后停止触发', async () => {
    const code = uniqueCode('sched-interval')
    const draft = scheduledDraft({
      kind: 'interval',
      intervalSeconds: 1,
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 10,
      coalesce: true,
    })
    await createPublishedJob(admin(), code, draft)
    const beforeEnable = await getJob(code)
    expect(beforeEnable.nextRunAt, '禁用作业 nextRunAt 应为 null').toBeNull()

    const en = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(en.status, describeResponse(en)).toBe(200)
    expect(en.body.enabled).toBe(true)
    expect(typeof en.body.nextRunAt, `启用后应计算 nextRunAt：${en.text}`).toBe('string')
    expect(Number.isNaN(Date.parse(en.body.nextRunAt))).toBe(false)
    expect(Date.parse(en.body.nextRunAt)).toBeGreaterThan(Date.now() - 5000)

    // 等待第一次调度运行（tick=100ms，interval=1s）
    const first = await waitFor(
      async () => {
        const { items } = await listRuns(code)
        return items.find((r) => r.triggerType === 'cron' && r.mode === 'real')
      },
      { timeoutMs: 8000, intervalMs: 100, label: '首次 interval 调度运行' },
    )
    expect(first.revisionNo).toBe(1)
    const finished = await waitRunTerminal(code, first.runSeq, 8000)
    expect(finished.status, `调度运行应成功：${JSON.stringify(finished)}`).toBe('success')

    const detail = await getJob(code)
    expect(detail.lastRun, '执行后 JobSummary.lastRun 应非空').toBeTruthy()
    expect(detail.lastRun.runSeq).toBe(first.runSeq)
    expect(TERMINAL).toContain(detail.lastRun.status)

    // 禁用后 nextRunAt 置空且不再新增运行
    const dis = await admin().post(`/api/jobs/${code}/disable`, {})
    expect(dis.status, describeResponse(dis)).toBe(200)
    expect(dis.body.enabled).toBe(false)
    expect(dis.body.nextRunAt).toBeNull()
    const countAfterDisable = (await listRuns(code)).total
    await sleep(2500)
    const countLater = (await listRuns(code)).total
    expect(countLater, `禁用后不应继续调度新运行（${countAfterDisable} → ${countLater}）`).toBe(countAfterDisable)
  }, 25_000)

  it('cron nextRunAt 按作业时区计算（Pacific/Kiritimati vs Pacific/Pago_Pago vs Asia/Shanghai）', async () => {
    const zones = [
      { tz: 'Pacific/Kiritimati', cron: '0 0 1 1 *' },
      { tz: 'Pacific/Pago_Pago', cron: '0 0 1 1 *' },
    ]
    for (const z of zones) {
      const code = uniqueCode('sched-tz')
      const draft = scheduledDraft({
        kind: 'cron',
        cron: z.cron,
        timezone: z.tz,
        misfireGraceSeconds: 60,
        coalesce: true,
      })
      await createPublishedJob(admin(), code, draft)
      const en = await admin().post(`/api/jobs/${code}/enable`, {})
      expect(en.status, describeResponse(en)).toBe(200)
      expect(typeof en.body.nextRunAt, `${z.tz} nextRunAt：${en.text}`).toBe('string')
      const actual = Date.parse(en.body.nextRunAt)
      const expected = nextJan1Midnight(z.tz, Date.now(), 1000)
      expect(
        Math.abs(actual - expected),
        `${z.tz} 的 1 月 1 日 00:00 计算错误：nextRunAt=${en.body.nextRunAt}（${new Date(actual).toISOString()}），期望≈${new Date(expected).toISOString()}`,
      ).toBeLessThanOrEqual(1500)
      await admin().post(`/api/jobs/${code}/disable`, {})
    }

    // 每日 09:30 Asia/Shanghai
    const code = uniqueCode('sched-tz-sh')
    const draft = scheduledDraft({
      kind: 'cron',
      cron: '30 9 * * *',
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 60,
      coalesce: true,
    })
    await createPublishedJob(admin(), code, draft)
    const en = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(en.status, describeResponse(en)).toBe(200)
    const actual = Date.parse(en.body.nextRunAt)
    const expected = nextDailyAt('Asia/Shanghai', 9, 30, Date.now(), 1000)
    expect(
      Math.abs(actual - expected),
      `Asia/Shanghai 09:30 计算错误：nextRunAt=${en.body.nextRunAt}，期望≈${new Date(expected).toISOString()}`,
    ).toBeLessThanOrEqual(1500)
    await admin().post(`/api/jobs/${code}/disable`, {})
  })

  it('POST validate 拒绝非法调度：cron 语法错误 / interval<=0 / 未知时区 / date 缺 runDate', async () => {
    const code = uniqueCode('sched-invalid')
    await createPublishedJob(admin(), code, singleNoopDraft())
    const badSchedules: { name: string; schedule: any }[] = [
      { name: 'cron 5 段以外', schedule: { kind: 'cron', cron: '* * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 60, coalesce: true } },
      { name: 'cron 非法表达式', schedule: { kind: 'cron', cron: '99 99 * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 60, coalesce: true } },
      { name: 'interval=0', schedule: { kind: 'interval', intervalSeconds: 0, timezone: 'Asia/Shanghai', misfireGraceSeconds: 60, coalesce: true } },
      { name: '未知时区', schedule: { kind: 'cron', cron: '0 9 * * *', timezone: 'Mars/Olympus', misfireGraceSeconds: 60, coalesce: true } },
      { name: 'date 缺 runDate', schedule: { kind: 'date', timezone: 'Asia/Shanghai' } },
    ]
    for (const bad of badSchedules) {
      const draft = makeDraft({
        schedule: bad.schedule,
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }], edges: [], hooks: [] },
      })
      const res = await admin().post(`/api/jobs/${code}/validate`, draft)
      expect(res.status, `${bad.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${bad.name} 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.length, `${bad.name} 应有 error issue：${res.text}`).toBeGreaterThan(0)
    }
  })
})

describe('并发策略（手动触发）', () => {
  it('skip：运行中再次触发返回 409 job_busy 且不创建 run；结束后可再次触发', async () => {
    const code = uniqueCode('conc-skip')
    const draft = singleNoopDraft(
      { concurrency: { policy: 'skip', queueLimit: 5, maxParallelNodes: -1 } },
      { sleep_seconds: 2 },
    )
    await createPublishedJob(admin(), code, draft)

    const a = await trigger(code, 'test')
    expect(a.status, describeResponse(a)).toBe(201)
    await waitFor(
      async () => ((await getRun(code, a.body.runSeq)).status === 'running' ? true : undefined),
      { timeoutMs: 5000, label: 'run A running' },
    )
    const b = await trigger(code, 'test')
    expect(b.status, `skip 并发应 409：${describeResponse(b)}`).toBe(409)
    expect(errorShapeOk(b.body), `skip 409 错误体：${b.text}`).toBe(true)
    expect(b.body.error.code, `错误码应为 job_busy：${b.text}`).toBe('job_busy')

    const during = await listRuns(code)
    expect(during.total, `409 不应创建 run 记录：${JSON.stringify(during.items.map((r) => r.runSeq))}`).toBe(1)

    const finishedA = await waitRunTerminal(code, a.body.runSeq, 10_000)
    expect(finishedA.status).toBe('success')

    const c = await trigger(code, 'test')
    expect(c.status, `前一次结束后应可触发：${describeResponse(c)}`).toBe(201)
    const finishedC = await waitRunTerminal(code, c.body.runSeq, 10_000)
    expect(finishedC.status).toBe('success')
    expect((await listRuns(code)).total).toBe(2)
  }, 25_000)

  it('queue：排队运行 pending 至前一次结束，队列满返回 409 queue_full', async () => {
    const code = uniqueCode('conc-queue')
    const draft = singleNoopDraft(
      { concurrency: { policy: 'queue', queueLimit: 1, maxParallelNodes: -1 } },
      { sleep_seconds: 2 },
    )
    await createPublishedJob(admin(), code, draft)

    const a = await trigger(code, 'test')
    expect(a.status, describeResponse(a)).toBe(201)
    await waitFor(
      async () => ((await getRun(code, a.body.runSeq)).status === 'running' ? true : undefined),
      { timeoutMs: 5000, label: 'run A running' },
    )
    const b = await trigger(code, 'test')
    expect(b.status, `queue 未满应接受：${describeResponse(b)}`).toBe(201)
    expect(b.body.runSeq).not.toBe(a.body.runSeq)
    expect(['pending', 'running']).toContain(b.body.status)

    const c = await trigger(code, 'test')
    expect(c.status, `queue 满应 409：${describeResponse(c)}`).toBe(409)
    expect(errorShapeOk(c.body), `queue_full 错误体：${c.text}`).toBe(true)
    expect(c.body.error.code, `错误码应为 queue_full：${c.text}`).toBe('queue_full')
    expect((await listRuns(code)).total, 'queue 满的 409 不应创建 run').toBe(2)

    const finishedA = await waitRunTerminal(code, a.body.runSeq, 12_000)
    const finishedB = await waitRunTerminal(code, b.body.runSeq, 12_000)
    expect(finishedA.status).toBe('success')
    expect(finishedB.status).toBe('success')
    // B 在 A 结束后才开始
    expect(Date.parse(finishedB.startedAt), `排队运行不得与 A 重叠：A=${JSON.stringify(finishedA)} B=${JSON.stringify(finishedB)}`).toBeGreaterThanOrEqual(
      Date.parse(finishedA.finishedAt) - 5,
    )
  }, 25_000)

  it('allow：并发触发两个运行均创建且执行区间重叠', async () => {
    const code = uniqueCode('conc-allow')
    const draft = singleNoopDraft(
      { concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 } },
      { sleep_seconds: 1.5 },
    )
    await createPublishedJob(admin(), code, draft)
    const a = await trigger(code, 'test')
    const b = await trigger(code, 'test')
    expect(a.status, describeResponse(a)).toBe(201)
    expect(b.status, describeResponse(b)).toBe(201)
    expect(a.body.runSeq).not.toBe(b.body.runSeq)
    const [fa, fb] = await Promise.all([
      waitRunTerminal(code, a.body.runSeq, 12_000),
      waitRunTerminal(code, b.body.runSeq, 12_000),
    ])
    expect(fa.status).toBe('success')
    expect(fb.status).toBe('success')
    const overlap = Date.parse(fa.startedAt) < Date.parse(fb.finishedAt) && Date.parse(fb.startedAt) < Date.parse(fa.finishedAt)
    expect(overlap, `allow 策略下两个运行应重叠执行：A=${fa.startedAt}~${fa.finishedAt} B=${fb.startedAt}~${fb.finishedAt}`).toBe(true)
  }, 20_000)
})
