/**
 * 进程重启恢复黑盒契约（docs/api-contract.md「Runs」/ architecture「Persistence」）：
 * - SIGKILL 模拟崩溃：重启后作业/草稿/修订/历史运行保留
 * - 上次 running/pending 的 run 标为 interrupted，未完成节点标为 cancelled（不谎报成功）
 * - 已启用的 interval 调度在重启后继续触发；SIGTERM 优雅重启数据同样保留
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { createPublishedJob } from '../helpers/suite.ts'
import { getFreePort, sleep, startInstance, waitFor, type ServerInstance } from '../helpers/harness.ts'

const dirs: string[] = []
let current: ServerInstance | null = null

afterAll(async () => {
  if (current) {
    await current.stop()
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

describe('重启恢复', () => {
  it('SIGKILL 后重启：数据保留、运行中 run → interrupted、节点 cancelled、调度恢复；SIGTERM 重启数据仍保留', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-recover-'))
    dirs.push(dataDir)
    const port = await getFreePort()
    const env = { EPS_SCHEDULER_TICK_MS: '100' }

    current = await startInstance({ dataDir, port, env })
    let admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')

    // 1) interval 调度作业：已发布 + 启用
    const schedCode = uniqueCode('recover-sched')
    const schedDraft = singleNoopDraft(
      {
        schedule: {
          kind: 'interval',
          intervalSeconds: 1,
          timezone: 'Asia/Shanghai',
          misfireGraceSeconds: 10,
          coalesce: true,
        },
        concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 },
      },
      { message: 'recover-scheduled' },
    )
    await createPublishedJob(admin, schedCode, schedDraft)
    const en = await admin.post(`/api/jobs/${schedCode}/enable`, {})
    expect(en.status, describeResponse(en)).toBe(200)

    const firstScheduled = await waitFor(
      async () => {
        const list = await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)
        return list.body.items.find((r: any) => r.triggerType === 'cron' && r.mode === 'real')
      },
      { timeoutMs: 9000, intervalMs: 100, label: '首次 interval 运行' },
    )
    await waitFor(
      async () => {
        const run = await admin.get(`/api/runs/${schedCode}/${firstScheduled.runSeq}`)
        return TERMINAL.includes(run.body.status) ? run.body : undefined
      },
      { timeoutMs: 8000, label: '首次 interval 运行终态' },
    )

    // 2) 长运行作业：test 模式 noop sleep 20s，制造"运行中"
    const longCode = uniqueCode('recover-long')
    await createPublishedJob(admin, longCode, singleNoopDraft({}, { sleep_seconds: 20 }))
    const longRun = await admin.post(`/api/jobs/${longCode}/runs`, { mode: 'test', params: {} })
    expect(longRun.status, `启动长运行：${describeResponse(longRun)}`).toBe(201)
    await waitFor(
      async () => {
        const run = await admin.get(`/api/runs/${longCode}/${longRun.body.runSeq}`)
        return run.body.status === 'running' ? run.body : undefined
      },
      { timeoutMs: 6000, intervalMs: 80, label: '长运行进入 running' },
    )

    const beforeRuns = (await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)).body
    expect(beforeRuns.total).toBeGreaterThanOrEqual(1)
    const beforeSeqs: number[] = beforeRuns.items.map((r: any) => r.runSeq)
    const maxBefore = Math.max(...beforeSeqs)

    // 3) SIGKILL 模拟崩溃 → 同数据目录/端口重启
    await current.kill()
    current = await startInstance({ dataDir, port, env })
    admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')

    // 作业、草稿、修订保留
    const longJob = await admin.get(`/api/jobs/${longCode}`)
    expect(longJob.status, `重启后读取作业：${describeResponse(longJob)}`).toBe(200)
    expect(longJob.body.revisionNo).toBe(1)
    expect(longJob.body.enabled).toBe(false)
    expect(longJob.body.draft.graph.nodes[0]).toMatchObject({ nodeKey: 'n1', typeCode: 'general.noop' })

    // 崩溃时运行中的 run → interrupted；未完成节点 → cancelled
    const recovered = await admin.get(`/api/runs/${longCode}/${longRun.body.runSeq}`)
    expect(recovered.status, `重启后读取运行：${describeResponse(recovered)}`).toBe(200)
    expect(recovered.body.status, `运行中 run 应恢复为 interrupted：${JSON.stringify(recovered.body)}`).toBe('interrupted')
    expect(recovered.body.finishedAt, 'interrupted run 应有 finishedAt').toBeTruthy()
    expect(recovered.body.nodes[0].status, `未完成节点应标 cancelled：${JSON.stringify(recovered.body.nodes)}`).toBe('cancelled')
    expect(recovered.body.nodes.some((n: any) => n.status === 'running' || n.status === 'pending')).toBe(false)

    // 调度作业仍启用，历史运行保留，nextRunAt 重新计算
    const schedJob = await admin.get(`/api/jobs/${schedCode}`)
    expect(schedJob.status, describeResponse(schedJob)).toBe(200)
    expect(schedJob.body.enabled).toBe(true)
    expect(schedJob.body.revisionNo).toBe(1)
    expect(schedJob.body.nextRunAt, '重启后已启用调度作业应重新计算 nextRunAt').toBeTruthy()

    const afterRestartList = (await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)).body
    expect(afterRestartList.total, '历史运行记录应保留').toBeGreaterThanOrEqual(beforeRuns.total)
    for (const seq of beforeSeqs) {
      expect(afterRestartList.items.some((r: any) => r.runSeq === seq), `运行 #${seq} 应保留`).toBe(true)
    }

    // 4) 重启后调度器恢复：出现新的 runSeq 更大、triggerType=cron 的运行并成功
    const fresh = await waitFor(
      async () => {
        const list = await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)
        return list.body.items.find((r: any) => r.runSeq > maxBefore && r.triggerType === 'cron')
      },
      { timeoutMs: 10_000, intervalMs: 120, label: '重启后新调度运行' },
    )
    expect(fresh.mode, '调度运行应为 real 模式').toBe('real')
    const freshDone = await waitFor(
      async () => {
        const run = await admin.get(`/api/runs/${schedCode}/${fresh.runSeq}`)
        return TERMINAL.includes(run.body.status) ? run.body : undefined
      },
      { timeoutMs: 8000, label: '重启后调度运行终态' },
    )
    expect(freshDone.status, `重启后调度运行应成功：${JSON.stringify(freshDone)}`).toBe('success')
    expect(freshDone.runSeq, '新运行 runSeq 应严格递增').toBeGreaterThan(maxBefore)

    // 5) SIGTERM 优雅重启：数据仍保留
    const runsBeforeGraceful = (await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)).body.total
    await current.stop()
    current = await startInstance({ dataDir, port, env })
    admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')
    expect((await admin.get(`/api/jobs/${schedCode}`)).status).toBe(200)
    expect((await admin.get(`/api/jobs/${longCode}`)).status).toBe(200)
    const afterGraceful = (await admin.get(`/api/runs?jobCode=${schedCode}&page=1&size=100`)).body.total
    expect(afterGraceful, 'SIGTERM 重启后历史运行不应丢失').toBeGreaterThanOrEqual(runsBeforeGraceful)
    await sleep(50)
  }, 90_000)
})
