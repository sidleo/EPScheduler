/**
 * 宿主版本钉住黑盒契约（docs/api-contract.md「Run definition rules」）：
 * - 修订记录 hostVersion；real 运行记录主版本不同 → 409 host_version_mismatch
 * - 同主版本（minor/patch 不同）允许运行
 * - test 运行执行 draft，不受 hostVersion 限制
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { createPublishedJob } from '../helpers/suite.ts'
import { getFreePort, startInstance, waitFor, type ServerInstance } from '../helpers/harness.ts'

const dirs: string[] = []
let current: ServerInstance | null = null
afterAll(async () => {
  if (current) await current.stop()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function waitTerminal(admin: ApiClient, code: string, runSeq: number, timeoutMs = 12_000): Promise<any> {
  return waitFor(
    async () => {
      const res = await admin.get(`/api/runs/${code}/${runSeq}`)
      if (res.status !== 200) return undefined
      return TERMINAL.includes(res.body.status) ? res.body : undefined
    },
    { timeoutMs, intervalMs: 80, label: `run ${code}/${runSeq}` },
  )
}

describe('hostVersion 钉住', () => {
  it('主版本变化 → real 运行 409 host_version_mismatch；同主版本允许；test 运行不受限', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-hostver-'))
    dirs.push(dataDir)
    const port = await getFreePort()
    const baseEnv = { EPS_SCHEDULER_TICK_MS: '100', EPS_SKILL_DISABLED: '1' }

    // 1) 宿主 1.2.0 上创建并发布
    current = await startInstance({ dataDir, port, env: { ...baseEnv, EPS_VERSION: '1.2.0' } })
    let admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')
    const health1 = await admin.get('/api/health')
    expect(health1.body.version).toBe('1.2.0')

    const code = uniqueCode('hostver')
    const { revision } = await createPublishedJob(admin, code, singleNoopDraft({}, { message: 'hostver' }))
    expect(revision.hostVersion, '修订应记录 hostVersion').toBe('1.2.0')

    const run1 = await admin.post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(run1.status, `同版本 real 运行：${describeResponse(run1)}`).toBe(201)
    expect((await waitTerminal(admin, code, run1.body.runSeq)).status).toBe('success')

    // 2) 重启为宿主 2.0.0（主版本不同）
    await current.stop()
    current = await startInstance({ dataDir, port, env: { ...baseEnv, EPS_VERSION: '2.0.0' } })
    admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')
    expect((await admin.get('/api/health')).body.version).toBe('2.0.0')

    const jobAfter = await admin.get(`/api/jobs/${code}`)
    expect(jobAfter.status, describeResponse(jobAfter)).toBe(200)
    expect(jobAfter.body.revisionDirty, '重启 + 宿主版本变化不应使草稿变脏').toBe(false)

    const runsBefore = (await admin.get(`/api/runs?jobCode=${code}&page=1&size=50`)).body.total
    const mismatch = await admin.post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(mismatch.status, `主版本不同 real 运行：${describeResponse(mismatch)}`).toBe(409)
    expect(errorShapeOk(mismatch.body), `错误体：${mismatch.text}`).toBe(true)
    expect(mismatch.body.error.code, `错误码应为 host_version_mismatch：${mismatch.text}`).toBe('host_version_mismatch')
    expect((await admin.get(`/api/runs?jobCode=${code}&page=1&size=50`)).body.total, '409 拒绝不应创建运行记录').toBe(runsBefore)

    // test 运行执行当前 draft，不受 hostVersion 限制
    const testRun = await admin.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(testRun.status, `主版本不同仍允许 test 运行：${describeResponse(testRun)}`).toBe(201)
    expect(testRun.body.revisionNo).toBeNull()
    expect((await waitTerminal(admin, code, testRun.body.runSeq)).status).toBe('success')

    // 3) 重启为宿主 1.9.5（同主版本 1，minor/patch 不同）→ 允许运行
    await current.stop()
    current = await startInstance({ dataDir, port, env: { ...baseEnv, EPS_VERSION: '1.9.5' } })
    admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')
    const minorRun = await admin.post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(minorRun.status, `同主版本 real 运行：${describeResponse(minorRun)}`).toBe(201)
    expect(minorRun.body.revisionNo).toBe(1)
    expect((await waitTerminal(admin, code, minorRun.body.runSeq)).status).toBe('success')

    // 重新发布后修订记录新 hostVersion，仍可运行
    const pub = await admin.post(`/api/jobs/${code}/publish`, { message: 'republish on 1.9.5' })
    expect(pub.status, describeResponse(pub)).toBe(200)
    expect(pub.body.hostVersion).toBe('1.9.5')
    const republishedRun = await admin.post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(republishedRun.status, describeResponse(republishedRun)).toBe(201)
    expect((await waitTerminal(admin, code, republishedRun.body.runSeq)).status).toBe('success')
  }, 60_000)
})
