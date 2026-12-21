/**
 * 运行、重试、超时、停止、retry-failed 与 run 查询黑盒契约（docs/api-contract.md「Runs」）。
 * 使用 general.noop（纯节点，test 通道真实执行）与 general.command（真实模式子进程）构造场景。
 */
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk } from '../helpers/client.ts'
import { makeDraft, singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { sleep, waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

/** 在隔离实例当前管理员个人资产目录（<EPS_DATA_DIR>/assets/users/<adminId>）写入 Python 模块资产。 */
function writeCodeModule(rel: string, source: string): string {
  const uid = admin().user?.id
  expect(uid, '管理员登录后应有 user.id').toBeTruthy()
  const abs = join(serverOf(ctx).dataDir, 'assets', 'users', String(uid), rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, source)
  return rel
}

function markerModule(marker: string): string {
  return [
    'import pathlib',
    `MARKER = pathlib.Path(${JSON.stringify(marker)})`,
    'def run(params):',
    '    if MARKER.exists():',
    '        return {"ok": True, "channel": params.get("_eps", {}).get("channel")}',
    '    MARKER.write_text("x")',
    '    raise RuntimeError("flaky first attempt")',
    '',
  ].join('\n')
}

/** 前两次尝试失败、第三次成功（配合 retryOverride: 2 → attempts=3）。 */
function counterModule(counter: string): string {
  return [
    'import pathlib',
    `COUNTER = pathlib.Path(${JSON.stringify(counter)})`,
    'def run(params):',
    '    n = int(COUNTER.read_text()) if COUNTER.exists() else 0',
    '    if n >= 2:',
    '        return {"ok": True, "failures": n, "channel": params.get("_eps", {}).get("channel")}',
    '    COUNTER.write_text(str(n + 1))',
    '    raise RuntimeError("flaky attempt " + str(n + 1))',
    '',
  ].join('\n')
}

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function getRun(code: string, runSeq: number): Promise<any> {
  const res = await admin().get(`/api/runs/${code}/${runSeq}`)
  expect(res.status, `GET run ${code}/${runSeq}：${describeResponse(res)}`).toBe(200)
  return res.body
}

async function waitTerminal(code: string, runSeq: number, timeoutMs = 12_000): Promise<any> {
  return waitFor(
    async () => {
      const run = await getRun(code, runSeq)
      return TERMINAL.includes(run.status) ? run : undefined
    },
    { timeoutMs, intervalMs: 80, label: `run ${code}/${runSeq} 终态` },
  )
}

async function startRun(code: string, mode: 'test' | 'real' = 'test', params: Record<string, unknown> = {}): Promise<any> {
  const res = await admin().post(`/api/jobs/${code}/runs`, { mode, params })
  expect(res.status, `POST runs ${code}：${describeResponse(res)}`).toBe(201)
  return res.body
}

describe('手动运行与 RunDetail', () => {
  it('test 模式手动运行 → 201 RunDetail，异步完成；RunDetail/NodeRun 字段齐全；节点日志可读', async () => {
    const code = uniqueCode('run-ok')
    const draft = singleNoopDraft({}, { message: 'hello-run', output: { value: 42 } })
    await createPublishedJob(admin(), code, draft)

    const res = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test', params: { who: 'tester' } })
    expect(res.status, `POST runs：${describeResponse(res)}`).toBe(201)
    const created = res.body
    expect(created.jobCode).toBe(code)
    expect(typeof created.runSeq).toBe('number')
    // test 模式执行当前 draft，不绑定修订
    expect(created.revisionNo).toBeNull()
    expect(created.mode).toBe('test')
    expect(created.triggerType).toBe('manual_test')
    expect(TERMINAL).not.toContain(created.status) // 异步：创建时不应已终态（noop 可能需要毫秒级，允许 running/pending）
    expect(created.params).toMatchObject({ who: 'tester' })
    expect(Array.isArray(created.nodes)).toBe(true)

    const run = await waitTerminal(code, created.runSeq)
    expect(run.status, `test 模式 noop 应成功：${JSON.stringify(run)}`).toBe('success')
    expect(run.jobCode).toBe(code)
    expect(run.runSeq).toBe(created.runSeq)
    expect(run.revisionNo).toBeNull()
    expect(run.mode).toBe('test')
    expect(run.triggerType).toBe('manual_test')
    expect(run.error).toBeNull()
    expect(typeof run.createdAt).toBe('string')
    expect(typeof run.startedAt).toBe('string')
    expect(typeof run.finishedAt).toBe('string')
    expect(Number.isNaN(Date.parse(run.startedAt))).toBe(false)
    expect(Number.isNaN(Date.parse(run.finishedAt))).toBe(false)
    expect(typeof run.durationMs).toBe('number')
    expect(run.durationMs).toBeGreaterThanOrEqual(0)
    expect(run.params).toMatchObject({ who: 'tester' })
    expect(run.nodes).toHaveLength(1)
    const node = run.nodes[0]
    for (const key of [
      'nodeKey', 'typeCode', 'title', 'status', 'attempts', 'startedAt', 'finishedAt',
      'durationMs', 'output', 'error', 'logs',
    ]) {
      expect(key in node, `NodeRun 缺字段 ${key}：${JSON.stringify(node)}`).toBe(true)
    }
    expect(node.nodeKey).toBe('n1')
    expect(node.typeCode).toBe('general.noop')
    expect(node.title).toBe('noop n1')
    expect(node.status).toBe('success')
    expect(node.attempts).toBeGreaterThanOrEqual(1)
    expect(node.error).toBeNull()
    expect(node.output).not.toBeNull()
    expect(node.output).not.toBeUndefined()
    expect(Array.isArray(node.logs)).toBe(true)
    for (const line of node.logs) expect(typeof line).toBe('string')

    const log = await admin().get(`/api/runs/${code}/${created.runSeq}/nodes/n1/log`)
    expect(log.status, `节点日志：${describeResponse(log)}`).toBe(200)
    expect(typeof log.body.text).toBe('string')
    const missingLog = await admin().get(`/api/runs/${code}/${created.runSeq}/nodes/no-such-node/log`)
    expect(missingLog.status, `不存在节点日志：${describeResponse(missingLog)}`).toBe(404)
  })

  it('real 模式手动运行 triggerType=manual_real；非法 mode 被拒', async () => {
    const code = uniqueCode('run-real')
    await createPublishedJob(admin(), code, singleNoopDraft({}, { message: 'real' }))
    const created = await startRun(code, 'real', {})
    expect(created.mode).toBe('real')
    expect(created.triggerType).toBe('manual_real')
    expect(created.revisionNo).toBe(1)
    const run = await waitTerminal(code, created.runSeq)
    expect(run.status, JSON.stringify(run)).toBe('success')

    const bad = await admin().post(`/api/jobs/${code}/runs`, { mode: 'nonsense' })
    expect([400, 422], `非法 mode：${describeResponse(bad)}`).toContain(bad.status)
    expect(errorShapeOk(bad.body), `非法 mode 错误体：${bad.text}`).toBe(true)
  })

  it('real 运行要求最新已发布且草稿干净：脏草稿 409 revision_dirty；test 不受影响；重新发布后恢复', async () => {
    const code = uniqueCode('run-dirty')
    await createPublishedJob(admin(), code, singleNoopDraft({}, { message: 'v1' }))

    const okReal = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(okReal.status, `干净修订 real 运行：${describeResponse(okReal)}`).toBe(201)
    expect(okReal.body.revisionNo).toBe(1)
    expect((await waitTerminal(code, okReal.body.runSeq)).status).toBe('success')

    const detail = (await admin().get(`/api/jobs/${code}`)).body
    const dirtyDraft = structuredClone(detail.draft)
    dirtyDraft.description = 'dirty change after publish'
    const put = await admin().put(`/api/jobs/${code}`, dirtyDraft)
    expect(put.status, describeResponse(put)).toBe(200)
    expect(put.body.revisionDirty).toBe(true)

    const realDirty = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(realDirty.status, `脏草稿 real 运行应 409：${describeResponse(realDirty)}`).toBe(409)
    expect(errorShapeOk(realDirty.body), `错误体：${realDirty.text}`).toBe(true)
    expect(realDirty.body.error.code, `错误码应为 revision_dirty：${realDirty.text}`).toBe('revision_dirty')

    const testDirty = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test' })
    expect(testDirty.status, `脏草稿 test 运行仍允许：${describeResponse(testDirty)}`).toBe(201)
    expect(testDirty.body.revisionNo).toBeNull()
    expect((await waitTerminal(code, testDirty.body.runSeq)).status).toBe('success')

    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'v2' })
    expect(pub.status, describeResponse(pub)).toBe(200)
    const real2 = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(real2.status, `重新发布后 real 运行应 201：${describeResponse(real2)}`).toBe(201)
    expect(real2.body.revisionNo).toBe(2)
    expect((await waitTerminal(code, real2.body.runSeq)).status).toBe('success')
  })

  it('运行历史列表：GET /api/runs?jobCode 分页并包含新建运行；未发布作业 real 运行 409 revision_missing', async () => {
    const code = uniqueCode('run-list')
    await createPublishedJob(admin(), code, singleNoopDraft())
    const r1 = await startRun(code)
    await waitTerminal(code, r1.runSeq)
    const r2 = await startRun(code)
    await waitTerminal(code, r2.runSeq)

    const list = await admin().get(`/api/runs?jobCode=${code}&page=1&size=10`)
    expect(list.status, describeResponse(list)).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.page).toBe(1)
    expect(list.body.size).toBe(10)
    expect(list.body.items.map((r: any) => r.runSeq).sort()).toEqual([r1.runSeq, r2.runSeq].sort())
    for (const item of list.body.items) {
      for (const key of [
        'jobCode', 'runSeq', 'revisionNo', 'mode', 'triggerType', 'status', 'createdAt',
        'startedAt', 'finishedAt', 'durationMs', 'error',
      ]) {
        expect(key in item, `RunSummary 缺字段 ${key}：${JSON.stringify(item)}`).toBe(true)
      }
    }

    const page1 = await admin().get(`/api/runs?jobCode=${code}&page=1&size=1`)
    expect(page1.status).toBe(200)
    expect(page1.body.items).toHaveLength(1)
    const paged = await admin().get(`/api/runs?jobCode=${code}&page=2&size=1`)
    expect(paged.status).toBe(200)
    expect(paged.body.total).toBe(2)
    expect(paged.body.items).toHaveLength(1)
    // 分页不重不漏（不限定排序方向，只要求两页并集为两条运行）
    expect([...page1.body.items, ...paged.body.items].map((r: any) => r.runSeq).sort()).toEqual([r1.runSeq, r2.runSeq].sort())

    // 分页默认值 page=1 / size=20
    const defaults = await admin().get('/api/runs')
    expect(defaults.status, describeResponse(defaults)).toBe(200)
    expect(defaults.body.page).toBe(1)
    expect(defaults.body.size).toBe(20)

    // 未发布作业：test 模式跑当前 draft（revisionNo=0）；real 模式要求已发布修订 → 409
    const unpublished = uniqueCode('no-rev')
    const createdJob = await admin().post('/api/jobs', { code: unpublished, name: '无修订' })
    expect(createdJob.status, describeResponse(createdJob)).toBe(201)
    const putDraft = await admin().put(`/api/jobs/${unpublished}`, singleNoopDraft())
    expect(putDraft.status, describeResponse(putDraft)).toBe(200)
    const testRun = await admin().post(`/api/jobs/${unpublished}/runs`, { mode: 'test' })
    expect(testRun.status, `未发布作业 test 运行应允许：${describeResponse(testRun)}`).toBe(201)
    expect(testRun.body.revisionNo).toBeNull()
    expect((await waitTerminal(unpublished, testRun.body.runSeq)).status).toBe('success')
    const realRun = await admin().post(`/api/jobs/${unpublished}/runs`, { mode: 'real' })
    expect(realRun.status, `未发布作业 real 运行应 409：${describeResponse(realRun)}`).toBe(409)
    expect(errorShapeOk(realRun.body), `未发布 real 运行错误体：${realRun.text}`).toBe(true)
    expect(realRun.body.error.code, `错误码应为 revision_missing：${realRun.text}`).toBe('revision_missing')

    // 不存在的作业/运行 404
    const noJob = await admin().post('/api/jobs/no-such-job-xyz/runs', { mode: 'test' })
    expect(noJob.status, describeResponse(noJob)).toBe(404)
    expect((await admin().get(`/api/runs/${code}/9999`)).status).toBe(404)
  })

  it('禁用作业仍可通过 POST /api/jobs/:code/runs 手动触发', async () => {
    const code = uniqueCode('run-disabled')
    await createPublishedJob(admin(), code, singleNoopDraft())
    const disabled = await admin().post(`/api/jobs/${code}/disable`, {})
    expect(disabled.status, describeResponse(disabled)).toBe(200)
    expect(disabled.body.enabled).toBe(false)
    const created = await startRun(code, 'test')
    const run = await waitTerminal(code, created.runSeq)
    expect(run.status, `禁用作业手动运行应成功：${JSON.stringify(run)}`).toBe('success')
  })
})

describe('停止与取消', () => {
  it('停止运行中的长节点 → 终态 cancelled，节点不再 running；可继续发起新运行', async () => {
    const code = uniqueCode('run-stop')
    const draft = singleNoopDraft(
      { concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 } },
      { sleep_seconds: 15 },
    )
    await createPublishedJob(admin(), code, draft)
    const created = await startRun(code, 'test')
    await waitFor(async () => {
      const run = await getRun(code, created.runSeq)
      return run.status === 'running' || run.nodes?.some((n: any) => n.status === 'running') ? run : undefined
    }, { timeoutMs: 5000, label: 'run 进入 running' })

    const stop = await admin().post(`/api/runs/${code}/${created.runSeq}/stop`, {})
    expect(stop.status, `stop：${describeResponse(stop)}`).toBe(200)
    expect(typeof stop.body.runSeq).toBe('number')

    const run = await waitTerminal(code, created.runSeq, 8000)
    expect(run.status, `停止后应为 cancelled：${JSON.stringify(run)}`).toBe('cancelled')
    expect(typeof run.finishedAt).toBe('string')
    expect(run.nodes.some((n: any) => n.status === 'running'), `停止后不应有 running 节点：${JSON.stringify(run.nodes)}`).toBe(false)
    expect(run.nodes.every((n: any) => ['success', 'failed', 'skipped', 'cancelled'].includes(n.status))).toBe(true)

    const stopAgain = await admin().post(`/api/runs/${code}/${created.runSeq}/stop`, {})
    expect([400, 409], `重复停止终态运行：${describeResponse(stopAgain)}`).toContain(stopAgain.status)
    const stopMissing = await admin().post(`/api/runs/${code}/9999/stop`, {})
    expect(stopMissing.status, describeResponse(stopMissing)).toBe(404)
  })

  it('停止未执行节点不产生成功假象；长运行在 cancelled 后资源释放', async () => {
    const code = uniqueCode('run-stop-chain')
    const draft = makeDraft({
      concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 },
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 'general.noop', config: { sleep_seconds: 15 } },
          { nodeKey: 'b', typeCode: 'general.noop', config: { message: 'downstream' } },
        ],
        edges: [{ fromNodeKey: 'a', toNodeKey: 'b' }],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const created = await startRun(code, 'test')
    await waitFor(async () => {
      const run = await getRun(code, created.runSeq)
      return run.status === 'running' ? run : undefined
    }, { timeoutMs: 5000, label: 'run running' })
    const stop = await admin().post(`/api/runs/${code}/${created.runSeq}/stop`, {})
    expect(stop.status, describeResponse(stop)).toBe(200)
    const run = await waitTerminal(code, created.runSeq, 8000)
    expect(run.status).toBe('cancelled')
    expect(run.nodes.some((n: any) => n.status === 'success'), `取消后不应有节点伪成功：${JSON.stringify(run.nodes)}`).toBe(false)
  })
})

describe('重试、超时与 retry-failed', () => {
  it('节点级 retryOverride + 真实执行 general.code：首次失败、重试后成功，attempts=3', async () => {
    const code = uniqueCode('run-retry')
    const marker = join(tmpdir(), `eps-retry-${Date.now()}-${Math.random().toString(36).slice(2)}.counter`)
    try {
      const modulePath = writeCodeModule(`tests/flaky_${code.replace(/[^a-z0-9]/g, '_')}.py`, counterModule(marker))
      const draft = makeDraft({
        graph: {
          nodes: [
            {
              nodeKey: 'flaky',
              typeCode: 'general.code',
              title: 'flaky 代码节点',
              config: { module_path: modulePath, entry: 'run', test_mode: 'execute' },
              retryOverride: 2,
              retryIntervalSeconds: 0,
            },
          ],
          edges: [],
          hooks: [],
        },
      })
      await createPublishedJob(admin(), code, draft)
      const created = await startRun(code, 'real')
      const run = await waitTerminal(code, created.runSeq, 15_000)
      const node = run.nodes.find((n: any) => n.nodeKey === 'flaky')
      expect(node, JSON.stringify(run)).toBeTruthy()
      expect(node.attempts, `flaky 节点应在第 3 次尝试成功：${JSON.stringify(node)}`).toBe(3)
      expect(node.status, `重试后应成功：${JSON.stringify(node)}`).toBe('success')
      expect(run.status, `全部节点成功后 run 应成功：${JSON.stringify(run)}`).toBe('success')
    } finally {
      rmSync(marker, { force: true })
    }
  })

  it('重试耗尽：general.code 抛错耗尽 retryOverride+1 次尝试后 run=failed 且 error 非空', async () => {
    const code = uniqueCode('run-retry-exhaust')
    const modulePath = writeCodeModule(
      `tests/always_fail_${code.replace(/[^a-z0-9]/g, '_')}.py`,
      ['def run(params):', '    raise RuntimeError("intentional-code-failure")', ''].join('\n'),
    )
    const draft = makeDraft({
      retryNum: 0,
      graph: {
        nodes: [
          {
            nodeKey: 'always-fail',
            typeCode: 'general.code',
            title: '必败代码节点',
            config: { module_path: modulePath, entry: 'run' },
            retryOverride: 1,
            retryIntervalSeconds: 0,
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const created = await startRun(code, 'real')
    const run = await waitTerminal(code, created.runSeq, 15_000)
    expect(run.status, JSON.stringify(run)).toBe('failed')
    expect(typeof run.error).toBe('string')
    expect(run.error!.length).toBeGreaterThan(0)
    const node = run.nodes[0]
    expect(node.status).toBe('failed')
    expect(node.attempts, `应尝试 retryOverride+1=2 次：${JSON.stringify(node)}`).toBe(2)
    expect(typeof node.error).toBe('string')
    expect(node.error!.length).toBeGreaterThan(0)
    expect(node.error!, `节点错误应保留原始失败原因：${node.error}`).toContain('intentional-code-failure')
  })

  it('节点超时（timeoutOverride 秒）：长节点被判定失败并快速结束，下游不执行', async () => {
    const code = uniqueCode('run-timeout')
    const draft = makeDraft({
      retryNum: 0,
      graph: {
        nodes: [
          {
            nodeKey: 'slow',
            typeCode: 'general.noop',
            title: '超时节点',
            config: { sleep_seconds: 10 },
            timeoutOverride: 0.6,
          },
          {
            nodeKey: 'after',
            typeCode: 'general.noop',
            title: '下游节点',
            config: { message: 'should not run' },
          },
        ],
        edges: [{ fromNodeKey: 'slow', toNodeKey: 'after' }],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const started = Date.now()
    const created = await startRun(code, 'test')
    const run = await waitTerminal(code, created.runSeq, 8_000)
    const elapsed = Date.now() - started
    expect(run.status, `节点超时应导致 run failed：${JSON.stringify(run)}`).toBe('failed')
    const slow = run.nodes.find((n: any) => n.nodeKey === 'slow')
    expect(slow.status, JSON.stringify(slow)).toBe('failed')
    expect(typeof slow.error).toBe('string')
    expect(slow.error.length).toBeGreaterThan(0)
    const after = run.nodes.find((n: any) => n.nodeKey === 'after')
    expect(after?.status, `下游节点不应成功：${JSON.stringify(after)}`).not.toBe('success')
    expect(elapsed, `超时应快速生效（实际 ${elapsed}ms，节点 sleep 10s）`).toBeLessThan(6000)
  })

  it('整次运行超时（runTimeoutSeconds）：长作业被判 failed，剩余节点不继续', async () => {
    const code = uniqueCode('run-timeout-overall')
    const draft = makeDraft({
      runTimeoutSeconds: 0.8,
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 'general.noop', config: { sleep_seconds: 10 } },
          { nodeKey: 'b', typeCode: 'general.noop', config: { message: 'next' } },
        ],
        edges: [{ fromNodeKey: 'a', toNodeKey: 'b' }],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const started = Date.now()
    const created = await startRun(code, 'test')
    const run = await waitTerminal(code, created.runSeq, 8_000)
    const elapsed = Date.now() - started
    expect(run.status, `整次运行超时应 failed：${JSON.stringify(run)}`).toBe('failed')
    expect(typeof run.error).toBe('string')
    expect(run.error.length).toBeGreaterThan(0)
    const b = run.nodes.find((n: any) => n.nodeKey === 'b')
    expect(b?.status, `超时后下游不应成功：${JSON.stringify(b)}`).not.toBe('success')
    expect(elapsed, `整次超时应快速生效（实际 ${elapsed}ms）`).toBeLessThan(6000)
  })

  it('retry-failed：对失败运行重跑失败节点，返回 201 新 run（triggerType=retry）并可成功', async () => {
    const code = uniqueCode('run-retry-failed')
    const marker = join(tmpdir(), `eps-retry-failed-${Date.now()}-${Math.random().toString(36).slice(2)}.marker`)
    try {
      const modulePath = writeCodeModule(`tests/flaky_rf_${code.replace(/[^a-z0-9]/g, '_')}.py`, markerModule(marker))
      const draft = makeDraft({
        retryNum: 0,
        graph: {
          nodes: [
            { nodeKey: 'ok', typeCode: 'general.noop', config: { message: 'always ok' } },
            {
              nodeKey: 'flaky',
              typeCode: 'general.code',
              config: { module_path: modulePath, entry: 'run' },
              retryOverride: 0,
              retryIntervalSeconds: 0,
            },
          ],
          edges: [{ fromNodeKey: 'ok', toNodeKey: 'flaky' }],
          hooks: [],
        },
      })
      await createPublishedJob(admin(), code, draft)
      const first = await startRun(code, 'real', { tag: 'first' })
      const failedRun = await waitTerminal(code, first.runSeq, 15_000)
      expect(failedRun.status, `首次运行应失败：${JSON.stringify(failedRun)}`).toBe('failed')

      const retry = await admin().post(`/api/runs/${code}/${first.runSeq}/retry-failed`, {})
      expect(retry.status, `retry-failed 应 201：${describeResponse(retry)}`).toBe(201)
      expect(retry.body.runSeq).not.toBe(first.runSeq)
      expect(retry.body.jobCode).toBe(code)
      expect(retry.body.triggerType).toBe('retry')
      expect(retry.body.mode, 'retry-failed 应保持同一 mode').toBe('real')
      expect(retry.body.revisionNo).toBe(failedRun.revisionNo)
      const retried = await waitTerminal(code, retry.body.runSeq, 15_000)
      expect(retried.status, `retry-failed 后应成功：${JSON.stringify(retried)}`).toBe('success')
      expect(retried.triggerType).toBe('retry')
      const flaky = retried.nodes.find((n: any) => n.nodeKey === 'flaky')
      expect(flaky.status).toBe('success')

      // 对不存在的运行 retry-failed → 404；对成功运行 retry-failed 应被拒（400/409）
      const notFound = await admin().post(`/api/runs/${code}/9999/retry-failed`, {})
      expect(notFound.status, describeResponse(notFound)).toBe(404)
      const onSuccess = await admin().post(`/api/runs/${code}/${retried.runSeq}/retry-failed`, {})
      expect([400, 409], `成功运行 retry-failed：${describeResponse(onSuccess)}`).toContain(onSuccess.status)
    } finally {
      rmSync(marker, { force: true })
    }
  })

  it('并行无依赖节点按 maxParallelNodes 限制并发执行', async () => {
    const code = uniqueCode('run-parallel')
    const draft = makeDraft({
      concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: 1 },
      graph: {
        nodes: [
          { nodeKey: 'p1', typeCode: 'general.noop', config: { sleep_seconds: 0.6 } },
          { nodeKey: 'p2', typeCode: 'general.noop', config: { sleep_seconds: 0.6 } },
          { nodeKey: 'p3', typeCode: 'general.noop', config: { sleep_seconds: 0.6 } },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const created = await startRun(code, 'test')
    const run = await waitTerminal(code, created.runSeq, 15_000)
    expect(run.status, JSON.stringify(run)).toBe('success')
    const intervals = run.nodes
      .map((n: any) => ({ key: n.nodeKey, start: Date.parse(n.startedAt), end: Date.parse(n.finishedAt) }))
      .sort((a: any, b: any) => a.start - b.start)
    expect(intervals).toHaveLength(3)
    for (let i = 1; i < intervals.length; i++) {
      expect(
        intervals[i].start,
        `maxParallelNodes=1 时节点不应重叠：${JSON.stringify(intervals)}`,
      ).toBeGreaterThanOrEqual(intervals[i - 1].end - 5)
    }
  })
})
