/**
 * 公开 Agent Skill 下载与 Agent 访问令牌黑盒契约（docs/api-contract.md「Agent skill」「Auth and roles」）。
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import { uniqueCode } from '../helpers/fixtures.ts'
import { waitFor } from '../helpers/harness.ts'
import { readZipEntries } from '../helpers/zip.ts'

const ctx = useIsolatedServer()

function aiClient(baseUrl: string, token: string): ApiClient {
  const client = new ApiClient(baseUrl)
  client.accessToken = token
  return client
}

describe('公开 Agent Skill 下载', () => {
  it('无需认证即可获取 manifest 与 ZIP；版本与实例一致、校验和匹配且归档内容完整', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const health = await anon.get('/api/health')
    expect(health.status, describeResponse(health)).toBe(200)

    const manifestRes = await anon.get('/api/agent/skill/manifest')
    expect(manifestRes.status, describeResponse(manifestRes)).toBe(200)
    expect(manifestRes.headers.get('content-type') ?? '').toContain('application/json')
    expect(manifestRes.headers.get('cache-control')).toBe('no-cache')
    const manifest = manifestRes.body
    expect(manifest.version).toBe(String(health.body.version))
    expect(manifest.filename).toBe(`epscheduler-skill-${health.body.version}.zip`)
    expect(manifest.downloadUrl).toBe('/api/agent/skill/download')
    expect(manifest.bytes).toBeGreaterThan(10_000)
    expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/)

    const downloadRes = await fetch(`${ctx.baseUrl}/api/agent/skill/download`)
    expect(downloadRes.status).toBe(200)
    expect(downloadRes.headers.get('content-type') ?? '').toContain('application/zip')
    expect(downloadRes.headers.get('content-disposition')).toBe(
      `attachment; filename="${manifest.filename}"`,
    )
    const zip = Buffer.from(await downloadRes.arrayBuffer())
    expect(downloadRes.headers.get('content-length')).toBe(String(zip.length))
    expect(zip.length).toBe(manifest.bytes)
    expect(zip.subarray(0, 4).toString('latin1')).toBe('PK\x03\x04')
    expect(createHash('sha256').update(zip).digest('hex')).toBe(manifest.sha256)

    const entries = readZipEntries(zip)
    expect(entries.map((e) => e.name).sort()).toEqual([
      'epscheduler/SKILL.md',
      'epscheduler/references/api.md',
      'epscheduler/scripts/eps.mjs',
    ])
    const byName = new Map(entries.map((e) => [e.name, e.data.toString('utf8')]))
    const skill = byName.get('epscheduler/SKILL.md')!
    const reference = byName.get('epscheduler/references/api.md')!
    expect(skill).toContain(`Bundled CLI version: ${health.body.version}`)
    expect(skill).toContain('Node.js 24')
    expect(skill).toContain('scripts/eps.mjs instance add')
    expect(skill).not.toContain('{{VERSION}}')
    expect(reference).toContain(`version ${health.body.version}`)
    expect(reference).toContain('/api/agent/skill/manifest')
    expect(reference).not.toContain('{{VERSION}}')
    // 公开归档不应包含凭据、环境秘密或旧自描述入口
    for (const forbidden of ['EPS_ADMIN_PASSWORD', '/llms.txt', 'eps_ai_']) {
      expect(skill, `SKILL.md 不应包含 ${forbidden}`).not.toContain(forbidden)
      expect(reference, `api.md 不应包含 ${forbidden}`).not.toContain(forbidden)
    }

    const removed = await fetch(`${ctx.baseUrl}/llms.txt`)
    expect(removed.status).toBe(404)
  })

  it('Skill 的 API 参考列出当前版本全部 HTTP 路由，并附带可执行的完整作业示例', async () => {
    const admin = adminOf(ctx)
    const downloadRes = await fetch(`${ctx.baseUrl}/api/agent/skill/download`)
    expect(downloadRes.status).toBe(200)
    const entries = readZipEntries(Buffer.from(await downloadRes.arrayBuffer()))
    const text = entries.find((e) => e.name === 'epscheduler/references/api.md')!.data.toString('utf8')
    for (const needle of ['ScheduleSpec', 'ConcurrencySpec', 'NodeSpec', 'EdgeSpec', 'HookSpec', 'JobDraft', 'JobVariableDef', 'Worked example']) {
      expect(text, `Skill API 参考缺少类型或章节：${needle}`).toContain(needle)
    }
    const routes = [
      '/api/auth/login', '/api/auth/me', '/api/auth/logout', '/api/auth/change-password', '/api/auth/ai-tokens',
      '/api/health', '/api/agent/skill/manifest', '/api/agent/skill/download',
      '/api/system/info', '/api/system/stats', '/api/events',
      '/api/nodetypes', '/api/nodetypes/:code', '/api/runtime-environments', '/api/plugins',
      '/api/ext/ui', '/api/ext/pages', '/api/ext/slots', '/api/ext/settings', '/api/ext/commands',
      '/api/ext/cli/:pluginId/:command', '/api/ext/api/:pluginId/*', '/api/ext/assets/:pluginId/*',
      '/api/jobs', '/api/jobs/assignable-users', '/api/jobs/:code', '/api/jobs/:code/validate',
      '/api/jobs/:code/publish', '/api/jobs/:code/revisions', '/api/jobs/:code/rollback',
      '/api/jobs/:code/enable', '/api/jobs/:code/disable', '/api/jobs/:code/access', '/api/jobs/:code/copy',
      '/api/jobs/resource-archives', '/api/jobs/resource-archives/:id/restore', '/api/jobs/:code/export',
      '/api/transfer/import/preview', '/api/transfer/import/apply', '/api/jobs/:code/webhook-token',
      '/api/jobs/:code/webhook-token/rotate', '/webhook/:token', '/api/webhooks/:token', '/api/hooks/:token',
      '/api/jobs/:code/resources/files', '/api/jobs/:code/resources', '/api/jobs/:code/resources/migrate',
      '/api/jobs/:code/runs', '/api/runs', '/api/runs/:jobCode/:runSeq', '/api/runs/:jobCode/:runSeq/stop',
      '/api/runs/:jobCode/:runSeq/retry-failed', '/api/runs/:jobCode/:runSeq/rerun',
      '/api/runs/:jobCode/:runSeq/nodes/:nodeKey/log',
      '/api/jobs/:code/backfill/plan', '/api/jobs/:code/backfill', '/api/backfills', '/api/backfills/:id',
      '/api/backfills/:id/cancel', '/api/alerts', '/api/alerts/:key/ack',
      '/api/assets/code', '/api/assets/code/files',
      '/api/users', '/api/users/:id', '/api/system/audits',
      '/api/plugins/resolve-upload', '/api/plugins/install-upload', '/api/plugins/resolve',
      '/api/plugins/resolve-bundle', '/api/plugins/install', '/api/plugins/install-bundle',
      '/api/plugins/enable', '/api/plugins/disable', '/api/plugins/rollback',
      '/api/plugins/components/enable', '/api/plugins/components/disable', '/api/plugins/remove',
    ]
    for (const route of routes) {
      expect(text, `Skill API 参考路由清单缺少：${route}`).toContain(route)
    }

    const match = text.match(/```json\r?\n([\s\S]*?)\r?\n```/)
    expect(match, 'Skill API 参考应包含一个 ```json 完整示例').toBeTruthy()
    const draft = JSON.parse(match![1]!)
    expect(draft.graph.nodes[0].typeCode).toBe('general.noop')

    const code = uniqueCode('guide-example')
    const created = await admin.post('/api/jobs', { code, name: 'guide example' })
    expect(created.status, describeResponse(created)).toBe(201)
    const saved = await admin.put(`/api/jobs/${code}`, draft)
    expect(saved.status, describeResponse(saved)).toBe(200)
    expect(saved.body.draft.name).toBe('hello-world')
    const validated = await admin.post(`/api/jobs/${code}/validate`)
    expect(validated.status, describeResponse(validated)).toBe(200)
    expect(validated.body).toEqual({ ok: true, issues: [] })
    const published = await admin.post(`/api/jobs/${code}/publish`, { message: 'guide example' })
    expect(published.status, describeResponse(published)).toBe(200)

    const started = await admin.post(`/api/jobs/${code}/runs`, { mode: 'test' })
    expect(started.status, describeResponse(started)).toBe(201)
    const run = await waitFor(async () => {
      const res = await admin.get(`/api/runs/${code}/${started.body.runSeq}`)
      expect(res.status, describeResponse(res)).toBe(200)
      return ['success', 'failed', 'cancelled', 'interrupted'].includes(res.body.status) ? res.body : undefined
    })
    expect(run.status, `按指南示例运行时节点应成功：${JSON.stringify(run.nodes)}`).toBe('success')
    const log = await admin.get(`/api/runs/${code}/${started.body.runSeq}/nodes/hello/log`)
    expect(log.status, describeResponse(log)).toBe(200)
    expect(typeof log.body.text).toBe('string')
  })
})

describe('Agent 访问令牌：创建、认证与撤销', () => {
  it('仅登录用户可管理；令牌只返回一次，可用于 Bearer 认证与写入，撤销后立即失效并留审计', async () => {
    const admin = adminOf(ctx)
    const anon = new ApiClient(ctx.baseUrl)

    const anonList = await anon.get('/api/auth/ai-tokens')
    expect(anonList.status, describeResponse(anonList)).toBe(401)
    expect(errorShapeOk(anonList.body)).toBe(true)
    const anonCreate = await anon.post('/api/auth/ai-tokens', { name: '匿名' })
    expect(anonCreate.status, describeResponse(anonCreate)).toBe(401)

    const noCsrf = await admin.post('/api/auth/ai-tokens', { name: '无 CSRF' }, { csrf: false })
    expect(noCsrf.status, describeResponse(noCsrf)).toBe(403)
    expect(noCsrf.body?.error?.code).toBe('csrf_failed')

    const created = await admin.post('/api/auth/ai-tokens', { name: '  我的 Agent  ' })
    expect(created.status, describeResponse(created)).toBe(201)
    expect(typeof created.body.id).toBe('number')
    expect(created.body.name).toBe('我的 Agent')
    expect(typeof created.body.createdAt).toBe('string')
    expect(Number.isNaN(Date.parse(created.body.createdAt))).toBe(false)
    expect(typeof created.body.token).toBe('string')
    expect(created.body.token.startsWith('eps_ai_')).toBe(true)
    const token: string = created.body.token
    const tokenId: number = created.body.id

    const list = await admin.get('/api/auth/ai-tokens')
    expect(list.status, describeResponse(list)).toBe(200)
    const row = list.body.items.find((item: any) => item.id === tokenId)
    expect(row).toEqual({ id: tokenId, name: '我的 Agent', createdAt: created.body.createdAt })
    expect(JSON.stringify(list.body)).not.toContain(token)
    expect(Object.keys(row).sort()).toEqual(['createdAt', 'id', 'name'])

    const ai = aiClient(ctx.baseUrl, token)
    const me = await ai.get('/api/auth/me')
    expect(me.status, describeResponse(me)).toBe(200)
    expect(me.body.user.username).toBe('admin')

    // Bearer 写入无需 CSRF：用令牌创建作业
    const code = uniqueCode('ai-token')
    const job = await ai.post('/api/jobs', { code, name: 'Agent 访问令牌创建的作业' })
    expect(job.status, describeResponse(job)).toBe(201)
    expect(job.body.code).toBe(code)
    const jobRead = await ai.get(`/api/jobs/${code}`)
    expect(jobRead.status, describeResponse(jobRead)).toBe(200)

    // Agent tokens cannot manage (or mint additional) agent tokens.
    for (const denied of [
      await ai.get('/api/auth/ai-tokens'),
      await ai.post('/api/auth/ai-tokens', { name: 'nested token' }),
      await ai.delete(`/api/auth/ai-tokens/${tokenId}`),
    ]) {
      expect(denied.status, describeResponse(denied)).toBe(403)
      expect(errorShapeOk(denied.body)).toBe(true)
      expect(denied.body?.error?.code).toBe('forbidden')
    }
    expect((await ai.get('/api/auth/me')).status, '被拒绝的令牌操作不应影响原令牌').toBe(200)

    const audits = await admin.get('/api/system/audits?page=1&size=200')
    expect(audits.status, describeResponse(audits)).toBe(200)
    const createAudit = audits.body.items.find((item: any) => item.action === 'auth.ai_token.create' && item.target === String(tokenId))
    expect(createAudit, '应有 auth.ai_token.create 审计').toBeTruthy()
    expect(createAudit.actor).toBe('admin')
    expect(createAudit.details).toEqual({ name: '我的 Agent' })
    expect(JSON.stringify(audits.body)).not.toContain(token)

    const noCsrfDelete = await admin.delete(`/api/auth/ai-tokens/${tokenId}`, { csrf: false })
    expect(noCsrfDelete.status, describeResponse(noCsrfDelete)).toBe(403)

    const revoked = await admin.delete(`/api/auth/ai-tokens/${tokenId}`)
    expect(revoked.status, describeResponse(revoked)).toBe(204)
    expect((await ai.get('/api/auth/me')).status, '撤销后令牌应立即失效').toBe(401)
    expect((await ai.get('/api/jobs')).status).toBe(401)

    const after = await admin.get('/api/auth/ai-tokens')
    expect(after.body.items.some((item: any) => item.id === tokenId)).toBe(false)
    const revokeAgain = await admin.delete(`/api/auth/ai-tokens/${tokenId}`)
    expect(revokeAgain.status, describeResponse(revokeAgain)).toBe(404)
    expect(revokeAgain.body?.error?.code).toBe('not_found')

    const auditsAfter = await admin.get('/api/system/audits?page=1&size=200')
    const revokeAudit = auditsAfter.body.items.find((item: any) => item.action === 'auth.ai_token.revoke' && item.target === String(tokenId))
    expect(revokeAudit, '应有 auth.ai_token.revoke 审计').toBeTruthy()
    expect(revokeAudit.actor).toBe('admin')
  })

  it('每个用户只能看到和撤销自己的令牌；名称校验失败返回 400', async () => {
    const admin = adminOf(ctx)
    const editor = await createAccount(admin, 'editor')
    const viewer = await createAccount(admin, 'viewer')

    const editorToken = await editor.client.post('/api/auth/ai-tokens', { name: '编辑者的令牌' })
    expect(editorToken.status, describeResponse(editorToken)).toBe(201)
    const viewerCreated = await viewer.client.post('/api/auth/ai-tokens', { name: '只读用户的令牌' })
    expect(viewerCreated.status, describeResponse(viewerCreated)).toBe(201)

    const editorList = await editor.client.get('/api/auth/ai-tokens')
    expect(editorList.status, describeResponse(editorList)).toBe(200)
    expect(editorList.body.items).toHaveLength(1)
    expect(editorList.body.items[0].name).toBe('编辑者的令牌')
    const viewerList = await viewer.client.get('/api/auth/ai-tokens')
    expect(viewerList.body.items).toHaveLength(1)
    expect(viewerList.body.items[0].name).toBe('只读用户的令牌')

    const crossRevoke = await viewer.client.delete(`/api/auth/ai-tokens/${editorToken.body.id}`)
    expect(crossRevoke.status, '跨用户撤销应按不存在处理').toBe(404)
    expect(crossRevoke.body?.error?.code).toBe('not_found')
    const stillWorks = await aiClient(ctx.baseUrl, editorToken.body.token).get('/api/auth/me')
    expect(stillWorks.status, describeResponse(stillWorks)).toBe(200)

    const missing = await editor.client.delete('/api/auth/ai-tokens/999999')
    expect(missing.status).toBe(404)

    for (const badBody of [{}, { name: '' }, { name: '   ' }, { name: 123 }, { name: 'x'.repeat(101) }]) {
      const bad = await editor.client.post('/api/auth/ai-tokens', badBody)
      expect(bad.status, `非法请求体应 400：${JSON.stringify(badBody)}`).toBe(400)
      expect(errorShapeOk(bad.body)).toBe(true)
      expect(bad.body?.error?.code).toBe('invalid_request')
    }
    const accepted = await editor.client.post('/api/auth/ai-tokens', { name: 'x'.repeat(100) })
    expect(accepted.status, describeResponse(accepted)).toBe(201)
  })

  it('令牌沿用所属用户的角色与作业可见性：viewer 不能写，他人的作业不可见', async () => {
    const admin = adminOf(ctx)
    const editor = await createAccount(admin, 'editor')
    const viewer = await createAccount(admin, 'viewer')

    const viewerTokenRes = await viewer.client.post('/api/auth/ai-tokens', { name: '只读 Agent' })
    expect(viewerTokenRes.status).toBe(201)
    const viewerAi = aiClient(ctx.baseUrl, viewerTokenRes.body.token)
    const nodes = await viewerAi.get('/api/nodetypes')
    expect(nodes.status, describeResponse(nodes)).toBe(200)
    const forbidden = await viewerAi.post('/api/jobs', { code: uniqueCode('ai-viewer'), name: '只读令牌不应能创建作业' })
    expect(forbidden.status, describeResponse(forbidden)).toBe(403)
    expect(errorShapeOk(forbidden.body)).toBe(true)

    const editorTokenRes = await editor.client.post('/api/auth/ai-tokens', { name: '编辑 Agent' })
    expect(editorTokenRes.status).toBe(201)
    const editorAi = aiClient(ctx.baseUrl, editorTokenRes.body.token)
    const code = uniqueCode('ai-owned')
    const created = await editorAi.post('/api/jobs', { code, name: '编辑的作业' })
    expect(created.status, describeResponse(created)).toBe(201)

    expect((await editorAi.get(`/api/jobs/${code}`)).status).toBe(200)
    const hidden = await viewerAi.get(`/api/jobs/${code}`)
    expect(hidden.status, '未被授权的令牌应看不到该作业').toBe(404)
    expect((await admin.get(`/api/jobs/${code}`)).status, '管理员仍可见').toBe(200)
  })

  it('修改密码与退出登录不会撤销 Agent 令牌；停用用户会吊销令牌，重新启用后旧令牌仍失效', async () => {
    const admin = adminOf(ctx)
    const account = await createAccount(admin, 'editor')
    const created = await account.client.post('/api/auth/ai-tokens', { name: '长期令牌' })
    expect(created.status, describeResponse(created)).toBe(201)
    const token: string = created.body.token
    const ai = aiClient(ctx.baseUrl, token)

    const newPassword = 'New-Pass-2026!'
    const changed = await account.client.post('/api/auth/change-password', {
      currentPassword: account.password,
      newPassword,
    })
    expect(changed.status, describeResponse(changed)).toBe(200)
    expect((await ai.get('/api/auth/me')).status, '改密不应撤销 Agent 令牌').toBe(200)

    const logout = await account.client.post('/api/auth/logout')
    expect([200, 204], describeResponse(logout)).toContain(logout.status)
    expect((await ai.get('/api/auth/me')).status, '退出登录不应撤销 Agent 令牌').toBe(200)

    const disabled = await admin.patch(`/api/users/${account.id}`, { active: false })
    expect(disabled.status, describeResponse(disabled)).toBe(200)
    expect((await ai.get('/api/auth/me')).status, '停用用户后令牌应失效').toBe(401)

    const enabled = await admin.patch(`/api/users/${account.id}`, { active: true })
    expect(enabled.status, describeResponse(enabled)).toBe(200)
    expect((await ai.get('/api/auth/me')).status, '重新启用后旧令牌仍应保持失效').toBe(401)

    const freshClient = new ApiClient(ctx.baseUrl)
    const relogin = await freshClient.login(account.username, newPassword, 'cookie')
    expect(relogin.status, describeResponse(relogin)).toBe(200)
    const fresh = await freshClient.post('/api/auth/ai-tokens', { name: '重新创建的令牌' })
    expect(fresh.status, describeResponse(fresh)).toBe(201)
    const freshAi = aiClient(ctx.baseUrl, fresh.body.token)
    expect((await freshAi.get('/api/auth/me')).status).toBe(200)

    const deleted = await admin.delete(`/api/users/${account.id}`)
    expect(deleted.status, describeResponse(deleted)).toBe(204)
    expect((await freshAi.get('/api/auth/me')).status, '删除用户后令牌应失效').toBe(401)
  })
})
