/**
 * SSE 事件流黑盒契约（docs/api-contract.md「Events」）。
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { openSse } from '../helpers/sse.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

describe('GET /api/events', () => {
  it('未认证访问返回 401', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const res = await anon.get('/api/events')
    expect(res.status, `匿名访问 SSE：${describeResponse(res)}`).toBe(401)
  })

  it('认证后返回 text/event-stream；运行作业产生 run.updated / node.updated / log 事件', async () => {
    const code = uniqueCode('events')
    await createPublishedJob(admin(), code, singleNoopDraft({}, { message: 'sse-hello' }))

    const token = admin().accessToken!
    expect(token, 'admin accessToken 缺失').toBeTruthy()
    const sse = await openSse(`${ctx.baseUrl}/api/events`, { authorization: `Bearer ${token}` })
    try {
      expect(sse.status, `SSE 状态：${sse.status}`).toBe(200)
      expect(sse.contentType ?? '', `SSE Content-Type：${sse.contentType}`).toContain('text/event-stream')

      const run = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })
      expect(run.status, `触发运行：${describeResponse(run)}`).toBe(201)
      const runSeq = run.body.runSeq

      // 终态 run.updated（RunDetail：含 jobCode/runSeq/status/nodes）
      const terminalRun = await sse.waitFor(
        (ev) =>
          ev.event === 'run.updated' &&
          ev.data?.jobCode === code &&
          ev.data?.runSeq === runSeq &&
          ['success', 'failed', 'cancelled', 'interrupted'].includes(ev.data?.status),
        12_000,
        `run.updated 终态 ${code}/${runSeq}`,
      )
      expect(terminalRun.data.status, JSON.stringify(terminalRun.data)).toBe('success')
      expect(Array.isArray(terminalRun.data.nodes)).toBe(true)
      expect(terminalRun.data.nodes[0].nodeKey).toBe('n1')

      // node.updated：NodeRun + jobCode/runSeq
      const nodeEvent = await sse.waitFor(
        (ev) => ev.event === 'node.updated' && ev.data?.jobCode === code && ev.data?.runSeq === runSeq && ev.data?.nodeKey === 'n1',
        2000,
        'node.updated n1',
      )
      expect(typeof nodeEvent.data.status).toBe('string')
      expect(nodeEvent.data.typeCode).toBe('general.noop')

      // log：{jobCode, runSeq, nodeKey, line}
      const logEvent = await sse.waitFor(
        (ev) => ev.event === 'log' && ev.data?.jobCode === code && ev.data?.runSeq === runSeq,
        2000,
        'log event',
      )
      expect(logEvent.data.nodeKey).toBe('n1')
      expect(typeof logEvent.data.line).toBe('string')
      expect(logEvent.data.line.length).toBeGreaterThan(0)
      if ('event' in logEvent.data) expect(typeof logEvent.data.event).toBe('string')
    } finally {
      sse.close()
    }
  })
})
