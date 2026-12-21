/**
 * Webhook 触发黑盒契约：禁用作业仍可触发、token 轮换、参数传递（docs/api-contract.md）。
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const anon = () => new ApiClient(ctx.baseUrl)

const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function waitWebhookRun(code: string, runSeq: number): Promise<any> {
  return waitFor(
    async () => {
      const res = await admin().get(`/api/runs/${code}/${runSeq}`)
      if (res.status !== 200) return undefined
      return TERMINAL.includes(res.body.status) ? res.body : undefined
    },
    { timeoutMs: 12_000, intervalMs: 80, label: `webhook run ${code}/${runSeq}` },
  )
}

describe('Webhook', () => {
  it('禁用作业仍可通过 /webhook/:token 与 /api/webhooks/:token 触发 real 运行，body 作为运行参数', async () => {
    const code = uniqueCode('webhook')
    const created = await admin().post('/api/jobs', { code, name: `作业 ${code}` })
    expect(created.status, describeResponse(created)).toBe(201)
    expect(created.body.webhookConfigured, '新作业未 rotate 前 webhookConfigured=false').toBe(false)
    expect(created.body.webhookToken == null, 'JobDetail 不应含 webhookToken 明文字段').toBe(true)
    const beforeRotate = await admin().get(`/api/jobs/${code}/webhook-token`)
    expect(beforeRotate.status, describeResponse(beforeRotate)).toBe(200)
    expect(beforeRotate.body).toEqual({ configured: false })
    // 未配置 token 时任意 token 都不可触发
    const noToken = await anon().post('/webhook/any-token-before-rotate', {})
    expect(noToken.status, `未配置 webhook token 时触发：${describeResponse(noToken)}`).toBe(404)
    const put = await admin().put(`/api/jobs/${code}`, singleNoopDraft({}, { message: 'webhook' }))
    expect(put.status, describeResponse(put)).toBe(200)
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'webhook fixture' })
    expect(pub.status, describeResponse(pub)).toBe(200)
    expect(pub.body.revNo).toBe(1)

    // 通过 rotate 取得明文 token（rotate 是唯一返回明文的响应）
    const rotated = await admin().post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(rotated.status, describeResponse(rotated)).toBe(200)
    const token = rotated.body.webhookToken
    expect(typeof token).toBe('string')
    expect(token.length, 'webhook token 应为高熵随机值').toBeGreaterThanOrEqual(16)

    // GET webhook-token 只返回 configured 状态，不回显明文；JobDetail 也不回显
    const tokTok = await admin().get(`/api/jobs/${code}/webhook-token`)
    expect(tokTok.status, describeResponse(tokTok)).toBe(200)
    expect(tokTok.body).toEqual({ configured: true })
    const detailGet = await admin().get(`/api/jobs/${code}`)
    expect(detailGet.body.enabled, '新作业默认禁用').toBe(false)
    expect(detailGet.body.webhookConfigured).toBe(true)
    expect(detailGet.body.webhookToken == null).toBe(true)

    // 未认证 POST /webhook/:token
    const params = { sdate: '2026-02-01', nested: { flag: true } }
    const res = await anon().post(`/webhook/${token}`, params)
    expect(res.status, `webhook 触发：${describeResponse(res)}`).toBe(201)
    expect(res.body.jobCode).toBe(code)
    expect(res.body.mode).toBe('real')
    expect(res.body.triggerType).toBe('webhook')
    expect(res.body.params).toMatchObject(params)
    expect(res.body.revisionNo).toBe(1)
    const run = await waitWebhookRun(code, res.body.runSeq)
    expect(run.status, `webhook 运行应成功（作业仍禁用）：${JSON.stringify(run)}`).toBe('success')

    // /api/webhooks/:token 同样不需要登录
    const res2 = await anon().post(`/api/webhooks/${token}`, { sdate: '2026-02-02' })
    expect(res2.status, `/api/webhooks 触发：${describeResponse(res2)}`).toBe(201)
    expect(res2.body.triggerType).toBe('webhook')
    expect(res2.body.params).toMatchObject({ sdate: '2026-02-02' })
    const run2 = await waitWebhookRun(code, res2.body.runSeq)
    expect(run2.status).toBe('success')

    // legacy alias /api/hooks/:token
    const res3 = await anon().post(`/api/hooks/${token}`, { sdate: '2026-02-03' })
    expect(res3.status, `/api/hooks 别名触发：${describeResponse(res3)}`).toBe(201)
    expect(res3.body.triggerType).toBe('webhook')
    expect(res3.body.params).toMatchObject({ sdate: '2026-02-03' })
    const run3 = await waitWebhookRun(code, res3.body.runSeq)
    expect(run3.status).toBe('success')

    // 作业仍然禁用（webhook 不改变启用状态）
    const after = await admin().get(`/api/jobs/${code}`)
    expect(after.body.enabled).toBe(false)
  })

  it('未知 token 返回 404 统一错误体；rotate 后旧 token 失效、新 token 生效', async () => {
    const code = uniqueCode('webhook-rotate')
    await createPublishedJob(admin(), code, singleNoopDraft())
    // 通过 rotate 获得一个可验证的旧 token
    const firstRotate = await admin().post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(firstRotate.status, describeResponse(firstRotate)).toBe(200)
    const oldToken = firstRotate.body.webhookToken
    expect(typeof oldToken).toBe('string')

    const unknown = await anon().post('/webhook/no-such-token-xyz', {})
    expect(unknown.status, `未知 token：${describeResponse(unknown)}`).toBe(404)
    expect(errorShapeOk(unknown.body), `未知 token 错误体：${unknown.text}`).toBe(true)
    const unknown2 = await anon().post('/api/webhooks/no-such-token-xyz', {})
    expect(unknown2.status).toBe(404)

    const rotate = await admin().post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(rotate.status, `rotate：${describeResponse(rotate)}`).toBe(200)
    expect(typeof rotate.body.webhookToken).toBe('string')
    expect(rotate.body.webhookToken).not.toBe(oldToken)

    const oldRes = await anon().post(`/webhook/${oldToken}`, {})
    expect(oldRes.status, `旧 token 应失效：${describeResponse(oldRes)}`).toBe(404)
    const newRes = await anon().post(`/webhook/${rotate.body.webhookToken}`, { a: 1 })
    expect(newRes.status, `新 token 应可用：${describeResponse(newRes)}`).toBe(201)
    const run = await waitWebhookRun(code, newRes.body.runSeq)
    expect(run.status).toBe('success')

    const configured = await admin().get(`/api/jobs/${code}/webhook-token`)
    expect(configured.body.configured).toBe(true)
  })

  it('未发布作业的 webhook 触发被拒（409 job_not_published）', async () => {
    const code = uniqueCode('webhook-unpublished')
    const create = await admin().post('/api/jobs', { code, name: '未发布 webhook 作业' })
    expect(create.status, describeResponse(create)).toBe(201)
    const rotated = await admin().post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(rotated.status, describeResponse(rotated)).toBe(200)
    const token = rotated.body.webhookToken
    expect(typeof token).toBe('string')
    const res = await anon().post(`/webhook/${token}`, {})
    expect(res.status, `未发布 webhook：${describeResponse(res)}`).toBe(409)
    expect(errorShapeOk(res.body), `错误体：${res.text}`).toBe(true)
    expect(res.body.error.code, `错误码应为 revision_missing：${res.text}`).toBe('revision_missing')
  })
})
