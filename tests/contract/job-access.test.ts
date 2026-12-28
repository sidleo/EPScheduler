/**
 * 作业负责人/授权访问控制黑盒契约（docs/api-contract.md「Auth and roles」「Jobs and revisions」）：
 * 查看限负责人、被授权人和管理员；编辑/运行仍需全局角色能力；管理访问权限仅限负责人与管理员；
 * 作业列表、详情、修订、资源、运行、日志、补数、统计、事件、归档均按同一可见性收敛；自动触发不受影响。
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createJob, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'
import { openSse } from '../helpers/sse.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function waitRun(client: ApiClient, code: string, runSeq: number): Promise<any> {
  return await waitFor(async () => {
    const res = await client.get(`/api/runs/${code}/${runSeq}`)
    return res.status === 200 && TERMINAL.includes(res.body.status) ? res.body : undefined
  }, { timeoutMs: 15_000, label: `run ${code}/${runSeq}` })
}

async function startRun(client: ApiClient, code: string, mode: 'test' | 'real'): Promise<any> {
  const res = await client.post(`/api/jobs/${code}/runs`, { mode, params: {} })
  expect(res.status, `trigger ${mode} run ${code}: ${describeResponse(res)}`).toBe(201)
  return await waitRun(client, code, res.body.runSeq)
}

describe('作业负责人与授权访问控制', () => {
  it('创建者成为负责人；非负责人/未授权人不可见也不可操作；授权只限定作业，不提升角色能力', async () => {
    const owner = await createAccount(admin(), 'editor')
    const partner = await createAccount(admin(), 'editor')
    const operator = await createAccount(admin(), 'operator')
    const viewer = await createAccount(admin(), 'viewer')
    const code = uniqueCode('access')
    const created = await owner.client.post('/api/jobs', { code, name: '访问控制作业' })
    expect(created.status, describeResponse(created)).toBe(201)
    expect(created.body.owner).toBe(owner.username)
    expect(created.body.ownerUserId).toBe(Number(owner.id))
    expect(created.body.authorizations).toEqual([])
    expect('owner' in created.body.draft).toBe(false)
    expect((await owner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await owner.client.post(`/api/jobs/${code}/publish`, { message: 'v1' })).status).toBe(200)

    // 非负责人且未授权：列表不可见，详情/写/运行/资源全部 404。
    for (const account of [partner, operator, viewer]) {
      const list = await account.client.get('/api/jobs?page=1&size=200')
      expect(list.status, describeResponse(list)).toBe(200)
      expect(list.body.items.map((j: any) => j.code)).not.toContain(code)
      expect((await account.client.get(`/api/jobs/${code}`)).status, `${account.role} 隐藏详情应为 404`).toBe(404)
      expect((await account.client.get(`/api/jobs/${code}/revisions`)).status).toBe(404)
      expect((await account.client.get(`/api/jobs/${code}/resources/files`)).status).toBe(404)
    }
    expect((await partner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status, '未授权 editor 写草稿应 404').toBe(404)
    expect((await partner.client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })).status, '未授权 editor 运行应 404').toBe(404)
    // 隐藏作业的全部读写/运行子入口都必须在处理器内返回 404（用有对应 capability 的未授权 editor，避免 403 掩盖）。
    const hiddenCalls = [
      () => partner.client.get(`/api/jobs/${code}/export`),
      () => partner.client.get(`/api/jobs/${code}/export?include=resources`),
      () => partner.client.get(`/api/jobs/${code}/resources?path=a.txt`),
      () => partner.client.put(`/api/jobs/${code}/resources`, { path: 'a.txt', content: 'x', expectedSha256: null }),
      () => partner.client.delete(`/api/jobs/${code}/resources?path=a.txt`),
      () => partner.client.post(`/api/jobs/${code}/resources/migrate`, { items: [{ fromPath: 'jobs/x.py' }] }),
      () => partner.client.post(`/api/jobs/${code}/copy`, { code: uniqueCode('hidden-copy') }),
      () => partner.client.get(`/api/jobs/${code}/webhook-token`),
      () => partner.client.post(`/api/jobs/${code}/webhook-token/rotate`, {}),
      () => partner.client.post(`/api/jobs/${code}/rollback`, { revNo: 1 }),
      () => partner.client.post(`/api/jobs/${code}/enable`, {}),
      () => partner.client.post(`/api/jobs/${code}/disable`, {}),
      () => partner.client.delete(`/api/jobs/${code}`),
      () => partner.client.post(`/api/runs/${code}/1/stop`, {}),
      () => partner.client.post(`/api/runs/${code}/1/retry-failed`, {}),
      () => partner.client.post(`/api/runs/${code}/1/rerun`, { nodeKey: 'n1' }),
      () => partner.client.get(`/api/runs/${code}/1/nodes/n1/log`),
      () => partner.client.post(`/api/jobs/${code}/backfill/plan`, { dates: ['2026-12-28'], slots: ['10:00'] }),
      () => partner.client.post(`/api/jobs/${code}/backfill`, { dates: ['2026-12-28'], slots: ['10:00'] }),
    ]
    for (const call of hiddenCalls) {
      const res = await call()
      expect(res.status, `hidden job route should return 404: ${describeResponse(res)}`).toBe(404)
    }
    expect((await operator.client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })).status, '未授权 operator 运行应 404').toBe(404)
    // 管理员不受负责人限制。
    expect((await admin().get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await admin().get('/api/jobs?page=1&size=200')).body.items.map((j: any) => j.code)).toContain(code)

    // 负责人授权：给 editor、operator、viewer（viewer 仍只能看）。
    const grant = await owner.client.put(`/api/jobs/${code}/access`, {
      authorizedUserIds: [partner.id, operator.id, viewer.id],
    })
    expect(grant.status, describeResponse(grant)).toBe(200)
    expect(grant.body.authorizations.map((a: any) => a.username).sort()).toEqual(
      [partner.username, operator.username, viewer.username].sort(),
    )
    expect(grant.body.authorizations.every((a: any) => typeof a.userId === 'number' && typeof a.active === 'boolean')).toBe(true)

    // editor 被授权后可编辑、发布、运行。
    expect((await partner.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await partner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await partner.client.post(`/api/jobs/${code}/publish`, { message: 'granted' })).status).toBe(200)
    const partnerRun = await startRun(partner.client, code, 'test')
    expect(partnerRun.status, JSON.stringify(partnerRun)).toBe('success')
    expect((await partner.client.get(`/api/jobs/${code}/revisions`)).status).toBe(200)
    expect((await partner.client.get(`/api/jobs/${code}/resources/files`)).status).toBe(200)

    // operator 授权后仍只能运行，不能编辑/发布。
    expect((await operator.client.get(`/api/jobs/${code}`)).status).toBe(200)
    const opRun = await startRun(operator.client, code, 'test')
    expect(opRun.status, JSON.stringify(opRun)).toBe('success')
    expect((await operator.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(403)
    expect((await operator.client.post(`/api/jobs/${code}/publish`, {})).status).toBe(403)

    // viewer 授权后仍只读。
    expect((await viewer.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await viewer.client.get(`/api/jobs/${code}/revisions`)).status).toBe(200)
    expect((await viewer.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(403)
    expect((await viewer.client.post(`/api/jobs/${code}/runs`, { mode: 'test' })).status).toBe(403)

    // 被授权人不能管理访问权限；管理员可以。
    expect((await partner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [] })).status).toBe(403)
    expect((await admin().put(`/api/jobs/${code}/access`, { authorizedUserIds: [partner.id] })).status).toBe(200)
    // 只有负责人/授权/管理员可见，因此被撤销授权的 viewer 重新不可见。
    expect((await viewer.client.get(`/api/jobs/${code}`)).status).toBe(404)

    // 可选账号目录供负责人/管理员分配；匿名不可读，且不含密码相关字段。
    const anon = new ApiClient(ctx.baseUrl)
    expect((await anon.get('/api/jobs/assignable-users')).status).toBe(401)
    const options = await partner.client.get('/api/jobs/assignable-users')
    expect(options.status).toBe(200)
    expect(options.body.items.some((u: any) => u.username === viewer.username)).toBe(true)
    expect(JSON.stringify(options.body)).not.toMatch(/password/i)

    // 复制作业：新作业归执行复制的人，不继承源作业权限。
    const copyCode = uniqueCode('copy-access')
    const copied = await partner.client.post(`/api/jobs/${code}/copy`, { code: copyCode, name: '复制作业' })
    expect(copied.status, describeResponse(copied)).toBe(201)
    expect(copied.body.owner).toBe(partner.username)
    expect(copied.body.ownerUserId).toBe(Number(partner.id))
    expect(copied.body.authorizations).toEqual([])
    expect((await owner.client.get(`/api/jobs/${copyCode}`)).status, '源负责人不能访问复制出的新作业').toBe(404)
    expect((await partner.client.get(`/api/jobs/${copyCode}`)).status).toBe(200)

    // 导入作业：新作业归导入人。
    const exported = await partner.client.get(`/api/jobs/${code}/export`)
    expect(exported.status, describeResponse(exported)).toBe(200)
    const importedCode = uniqueCode('import-access')
    // Inject another real account as the YAML owner; import must ignore it and keep the importer as owner.
    const yaml = String(exported.body.yaml).replace(
      /^code: .*$/m,
      `code: ${importedCode}\nowner: ${owner.username}`,
    )
    const imported = await partner.client.post('/api/transfer/import/apply', { yaml })
    expect(imported.status, describeResponse(imported)).toBe(201)
    expect(imported.body.owner).toBe(partner.username)
    expect(imported.body.ownerUserId).toBe(Number(partner.id))
    expect((await owner.client.get(`/api/jobs/${importedCode}`)).status).toBe(404)
  }, 60_000)

  it('负责人转让、角色受限的负责人仍可管理访问、删除负责人后仅管理员可操作且可重新指定；变更写审计', async () => {
    const owner = await createAccount(admin(), 'editor')
    const operatorOwner = await createAccount(admin(), 'operator')
    const viewerOwner = await createAccount(admin(), 'viewer')
    const editor = await createAccount(admin(), 'editor')
    const probe = await createAccount(admin(), 'editor')
    const code = uniqueCode('transfer')
    await createJob(owner.client, code)
    expect((await owner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await owner.client.post(`/api/jobs/${code}/publish`, {})).status).toBe(200)

    // 授权中自动排除负责人本人。
    const grantSelf = await owner.client.put(`/api/jobs/${code}/access`, {
      authorizedUserIds: [Number(owner.id), Number(editor.id)],
    })
    expect(grantSelf.status, describeResponse(grantSelf)).toBe(200)
    expect(grantSelf.body.authorizations.map((a: any) => a.userId)).toEqual([Number(editor.id)])

    // 转让给 operator：旧负责人失去访问；新负责人虽无 edit 能力仍可管理访问，但不能编辑/发布。
    const transfer = await owner.client.put(`/api/jobs/${code}/access`, { ownerUserId: operatorOwner.id })
    expect(transfer.status, describeResponse(transfer)).toBe(200)
    expect(transfer.body.owner).toBe(operatorOwner.username)
    expect((await owner.client.get(`/api/jobs/${code}`)).status).toBe(404)
    expect((await operatorOwner.client.get(`/api/jobs/${code}`)).status).toBe(200)
    const opGrant = await operatorOwner.client.put(`/api/jobs/${code}/access`, {
      authorizedUserIds: [Number(editor.id), Number(probe.id)],
    })
    expect(opGrant.status, describeResponse(opGrant)).toBe(200)
    expect((await operatorOwner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(403)
    expect((await operatorOwner.client.post(`/api/jobs/${code}/publish`, {})).status).toBe(403)

    // 再转让给 viewer：负责人仍可管理访问但只读。
    const transfer2 = await operatorOwner.client.put(`/api/jobs/${code}/access`, { ownerUserId: viewerOwner.id })
    expect(transfer2.status, describeResponse(transfer2)).toBe(200)
    expect((await viewerOwner.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [Number(editor.id)] })).status).toBe(200)
    expect((await viewerOwner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(403)

    // 参数校验。
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, {})).status).toBe(400)
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, { ownerUserId: 999999 })).status).toBe(400)
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, { ownerUserId: 'x' })).status).toBe(400)
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: ['x'] })).status).toBe(400)
    expect((await viewerOwner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [999999] })).status).toBe(400)

    // 审计包含负责人与授权变更。
    const audits = await admin().get('/api/system/audits?page=1&size=200')
    expect(audits.status).toBe(200)
    const actions = audits.body.items.map((a: any) => a.action)
    expect(actions).toContain('job.owner.update')
    expect(actions).toContain('job.authorization.update')
    expect(
      audits.body.items.some(
        (a: any) =>
          a.action === 'job.owner.update' &&
          a.target === code &&
          a.details?.fromUserId === Number(owner.id) &&
          a.details?.toUserId === Number(operatorOwner.id),
      ),
    ).toBe(true)

    // 删除负责人账号：作业变为无负责人，仅管理员可见/可操作；管理员可重新指定负责人。
    expect((await admin().put(`/api/jobs/${code}/access`, { authorizedUserIds: [] })).status).toBe(200)
    expect((await admin().delete(`/api/users/${Number(viewerOwner.id)}`)).status).toBe(204)
    const orphan = await admin().get(`/api/jobs/${code}`)
    expect(orphan.status).toBe(200)
    expect(orphan.body.ownerUserId).toBeNull()
    expect(orphan.body.owner).toBe('')
    expect(orphan.body.authorizations).toEqual([])
    expect((await probe.client.get(`/api/jobs/${code}`)).status).toBe(404)
    expect((await admin().get('/api/jobs?page=1&size=200')).body.items.map((j: any) => j.code)).toContain(code)
    // 非管理员（原被授权人）在无负责人时也不可见。
    expect((await editor.client.get(`/api/jobs/${code}`)).status).toBe(404)
    const reassign = await admin().put(`/api/jobs/${code}/access`, { ownerUserId: editor.id })
    expect(reassign.status, describeResponse(reassign)).toBe(200)
    expect(reassign.body.owner).toBe(editor.username)
    expect((await editor.client.get(`/api/jobs/${code}`)).status).toBe(200)
  }, 60_000)

  it('运行记录、日志、补数、统计与事件流按同一可见性收敛；停用负责人后 webhook 自动触发仍运行', async () => {
    const owner = await createAccount(admin(), 'editor')
    const outsider = await createAccount(admin(), 'editor')
    const code = uniqueCode('scope')
    await createJob(owner.client, code)
    expect((await owner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await owner.client.post(`/api/jobs/${code}/publish`, { message: 'scope' })).status).toBe(200)

    const outsiderBefore = await outsider.client.get('/api/system/stats')
    expect(outsiderBefore.status).toBe(200)
    const adminBefore = await admin().get('/api/system/stats')
    const run = await startRun(owner.client, code, 'test')
    expect(run.status, JSON.stringify(run)).toBe('success')
    const runSeq = run.runSeq

    // 非负责人/未授权：运行列表为空，详情/日志/停止/重跑/补数均 404。
    const hiddenRuns = await outsider.client.get(`/api/runs?jobCode=${code}&page=1&size=50`)
    expect(hiddenRuns.status).toBe(200)
    expect(hiddenRuns.body.items).toEqual([])
    expect((await outsider.client.get(`/api/runs/${code}/${runSeq}`)).status).toBe(404)
    expect((await outsider.client.get(`/api/runs/${code}/${runSeq}/nodes/n1/log`)).status).toBe(404)
    expect((await outsider.client.post(`/api/runs/${code}/${runSeq}/stop`, {})).status).toBe(404)
    expect((await outsider.client.post(`/api/runs/${code}/${runSeq}/rerun`, { nodeKey: 'n1', scope: 'node' })).status).toBe(404)
    const backfillReq = { dates: ['2026-12-28'], slots: ['10:00'], params: {} }
    expect((await outsider.client.post(`/api/jobs/${code}/backfill/plan`, backfillReq)).status).toBe(404)
    expect((await outsider.client.post(`/api/jobs/${code}/backfill`, backfillReq)).status).toBe(404)

    // 负责人可见并可生成补数；补数列表/详情/取消同样隔离。
    expect((await owner.client.get(`/api/runs?jobCode=${code}&page=1&size=50`)).body.items.map((r: any) => r.runSeq)).toContain(runSeq)
    expect((await owner.client.get(`/api/runs/${code}/${runSeq}/nodes/n1/log`)).status).toBe(200)
    const plan = await owner.client.post(`/api/jobs/${code}/backfill/plan`, backfillReq)
    expect(plan.status, describeResponse(plan)).toBe(200)
    const createdBackfill = await owner.client.post(`/api/jobs/${code}/backfill`, backfillReq)
    expect(createdBackfill.status, describeResponse(createdBackfill)).toBe(201)
    const backfillId = createdBackfill.body.id
    await waitFor(async () => {
      const cur = await owner.client.get(`/api/backfills/${backfillId}`)
      return cur.status === 200 && ['completed', 'failed', 'cancelled'].includes(cur.body.status) ? cur.body : undefined
    }, { timeoutMs: 10_000, label: 'backfill settle' })
    const ownerBackfills = await owner.client.get('/api/backfills')
    expect(ownerBackfills.status).toBe(200)
    expect(ownerBackfills.body.items.map((b: any) => b.id)).toContain(backfillId)
    const outsiderBackfills = await outsider.client.get('/api/backfills')
    expect(outsiderBackfills.status).toBe(200)
    expect(outsiderBackfills.body.items.map((b: any) => b.id)).not.toContain(backfillId)
    expect((await outsider.client.get(`/api/backfills/${backfillId}`)).status).toBe(404)
    expect((await outsider.client.post(`/api/backfills/${backfillId}/cancel`, {})).status).toBe(404)

    // 统计：不可见作业/运行不计入非管理员的统计。
    const outsiderAfter = await outsider.client.get('/api/system/stats')
    expect(outsiderAfter.body.jobs).toBe(outsiderBefore.body.jobs)
    expect(outsiderAfter.body.runs).toBe(outsiderBefore.body.runs)
    const adminAfter = await admin().get('/api/system/stats')
    expect(adminAfter.body.jobs).toBe(adminBefore.body.jobs)
    expect(adminAfter.body.runs).toBeGreaterThanOrEqual(adminBefore.body.runs + 2)

    // 事件流：隐藏作业事件不下发；授权后同一流可收到。
    const sse = await openSse(`${ctx.baseUrl}/api/events`, { authorization: `Bearer ${outsider.client.accessToken}` })
    try {
      expect(sse.status).toBe(200)
      const hiddenRun = await startRun(owner.client, code, 'test')
      expect(hiddenRun.status).toBe('success')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(sse.events.some((ev) => ev.data?.jobCode === code), '未授权 SSE 不应收到隐藏作业事件').toBe(false)

      const grant = await owner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [Number(outsider.id)] })
      expect(grant.status, describeResponse(grant)).toBe(200)
      const visibleRun = await startRun(owner.client, code, 'test')
      expect(visibleRun.status).toBe('success')
      const event = await sse.waitFor(
        (ev) => ev.event === 'run.updated' && ev.data?.jobCode === code && ev.data?.runSeq === visibleRun.runSeq && TERMINAL.includes(ev.data?.status),
        10_000,
        `授权后 run.updated ${code}/${visibleRun.runSeq}`,
      )
      expect(event.data.jobCode).toBe(code)
      const visibleRuns = await outsider.client.get(`/api/runs?jobCode=${code}&page=1&size=50`)
      expect(visibleRuns.body.items.map((r: any) => r.runSeq)).toContain(visibleRun.runSeq)
      expect((await outsider.client.get(`/api/runs/${code}/${runSeq}`)).status).toBe(200)
    } finally {
      sse.close()
    }

    // 停用负责人后，外部 webhook 触发仍按已发布修订运行（自动触发不校验负责人可见性）。
    const rotate = await owner.client.post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(rotate.status, describeResponse(rotate)).toBe(200)
    const token = rotate.body.webhookToken
    expect(typeof token).toBe('string')
    expect((await admin().patch(`/api/users/${Number(owner.id)}`, { active: false })).status).toBe(200)
    const webhook = await new ApiClient(ctx.baseUrl).post(`/webhook/${token}`, {})
    expect(webhook.status, `停用负责人后 webhook 仍应触发：${describeResponse(webhook)}`).toBe(201)
    const webhookRun = await waitRun(admin(), code, webhook.body.runSeq)
    expect(['success', 'failed', 'cancelled', 'interrupted']).toContain(webhookRun.status)
    expect(webhookRun.triggerType).toBe('webhook')
    expect((await admin().get(`/api/jobs/${code}`)).status).toBe(200)

    // Deleting the deactivated owner leaves the job admin-only but automatic webhook triggers keep working.
    expect((await admin().delete(`/api/users/${Number(owner.id)}`)).status).toBe(204)
    expect((await admin().get(`/api/jobs/${code}`)).body.ownerUserId).toBeNull()
    const webhookAfterDelete = await new ApiClient(ctx.baseUrl).post(`/webhook/${token}`, {})
    expect(webhookAfterDelete.status, `删除负责人后 webhook 仍应触发：${describeResponse(webhookAfterDelete)}`).toBe(201)
    const webhookRunAfterDelete = await waitRun(admin(), code, webhookAfterDelete.body.runSeq)
    expect(['success', 'failed', 'cancelled', 'interrupted']).toContain(webhookRunAfterDelete.status)
    expect(webhookRunAfterDelete.triggerType).toBe('webhook')
  }, 90_000)

  it('删除后的资源归档仍按原负责人/授权可见；恢复后保留原负责人与授权', async () => {
    const owner = await createAccount(admin(), 'editor')
    const grantee = await createAccount(admin(), 'editor')
    const outsider = await createAccount(admin(), 'editor')
    const code = uniqueCode('archive')
    await createPublishedJob(owner.client, code, singleNoopDraft())
    const grant = await owner.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [Number(grantee.id)] })
    expect(grant.status, describeResponse(grant)).toBe(200)
    expect((await owner.client.delete(`/api/jobs/${code}`)).status).toBe(204)
    // 归档 id 从有权限者的归档列表获取。
    const adminArchives = await admin().get('/api/jobs/resource-archives')
    expect(adminArchives.status).toBe(200)
    const archive = adminArchives.body.items.find((item: any) => item.jobCode === code)
    expect(archive, '删除作业应生成资源归档').toBeTruthy()
    const archiveId = archive.id
    const ownerArchives = await owner.client.get('/api/jobs/resource-archives')
    expect(ownerArchives.status).toBe(200)
    expect(ownerArchives.body.items.map((item: any) => item.id)).toContain(archiveId)
    const granteeArchives = await grantee.client.get('/api/jobs/resource-archives')
    expect(granteeArchives.body.items.map((item: any) => item.id)).toContain(archiveId)
    const outsiderArchives = await outsider.client.get('/api/jobs/resource-archives')
    expect(outsiderArchives.status).toBe(200)
    expect(outsiderArchives.body.items.map((item: any) => item.id)).not.toContain(archiveId)
    expect((await outsider.client.post(`/api/jobs/resource-archives/${archiveId}/restore`, {})).status).toBe(404)
    const restored = await grantee.client.post(`/api/jobs/resource-archives/${archiveId}/restore`, {})
    expect(restored.status, describeResponse(restored)).toBe(200)
    expect(restored.body.job.owner).toBe(owner.username)
    expect(restored.body.job.ownerUserId).toBe(Number(owner.id))
    expect(restored.body.job.authorizations.map((a: any) => a.username)).toEqual([grantee.username])
    expect((await owner.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await grantee.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await outsider.client.get(`/api/jobs/${code}`)).status).toBe(404)
  }, 60_000)

  it('负责人被删除且保留其他授权时：作业仅管理员可见/可操作；重新指定负责人后原授权恢复生效', async () => {
    const owner = await createAccount(admin(), 'editor')
    const grantee = await createAccount(admin(), 'editor')
    const viewerGrant = await createAccount(admin(), 'viewer')
    const code = uniqueCode('orphan-grant')
    await createJob(owner.client, code)
    expect((await owner.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await owner.client.post(`/api/jobs/${code}/publish`, { message: 'orphan' })).status).toBe(200)
    const grant = await owner.client.put(`/api/jobs/${code}/access`, {
      authorizedUserIds: [Number(grantee.id), Number(viewerGrant.id)],
    })
    expect(grant.status, describeResponse(grant)).toBe(200)
    const run = await startRun(owner.client, code, 'test')
    expect((await grantee.client.get(`/api/jobs/${code}`)).status).toBe(200)

    expect((await admin().delete(`/api/users/${Number(owner.id)}`)).status).toBe(204)
    const detail = await admin().get(`/api/jobs/${code}`)
    expect(detail.status).toBe(200)
    expect(detail.body.owner).toBe('')
    expect(detail.body.ownerUserId).toBeNull()
    expect(detail.body.authorizations.map((a: any) => a.username).sort()).toEqual(
      [grantee.username, viewerGrant.username].sort(),
    )

    // No valid owner => admin-only, even though the explicit grant rows are retained.
    for (const account of [grantee, viewerGrant]) {
      const list = await account.client.get('/api/jobs?page=1&size=200')
      expect(list.body.items.map((j: any) => j.code)).not.toContain(code)
      expect((await account.client.get(`/api/jobs/${code}`)).status).toBe(404)
      expect((await account.client.get(`/api/jobs/${code}/revisions`)).status).toBe(404)
      expect((await account.client.get(`/api/jobs/${code}/resources/files`)).status).toBe(404)
      expect((await account.client.get(`/api/runs/${code}/${run.runSeq}`)).status).toBe(404)
      expect((await account.client.get(`/api/runs/${code}/${run.runSeq}/nodes/n1/log`)).status).toBe(404)
      expect((await account.client.get(`/api/runs?jobCode=${code}`)).body.items).toEqual([])
    }
    expect((await grantee.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(404)
    expect((await grantee.client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })).status).toBe(404)
    expect((await grantee.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [] })).status).toBe(404)

    // An unowned job cannot receive a non-empty authorization list.
    expect((await admin().put(`/api/jobs/${code}/access`, { authorizedUserIds: [Number(grantee.id)] })).status).toBe(400)

    // Reassigning an owner makes retained grants active again; the new owner is removed from the grant list.
    const reassign = await admin().put(`/api/jobs/${code}/access`, { ownerUserId: Number(grantee.id) })
    expect(reassign.status, describeResponse(reassign)).toBe(200)
    expect(reassign.body.ownerUserId).toBe(Number(grantee.id))
    expect(reassign.body.authorizations.map((a: any) => a.username)).toEqual([viewerGrant.username])
    expect((await grantee.client.get(`/api/jobs/${code}`)).status).toBe(200)
    expect((await grantee.client.put(`/api/jobs/${code}`, singleNoopDraft())).status).toBe(200)
    expect((await viewerGrant.client.get(`/api/jobs/${code}`)).status).toBe(200)
  }, 60_000)

  it('非管理员作业/运行列表先过滤后分页，统计只计可见作业', async () => {
    const owner = await createAccount(admin(), 'editor')
    const outsider = await createAccount(admin(), 'editor')
    const hiddenCode = uniqueCode('hidden-runs')
    await createJob(owner.client, hiddenCode)
    expect((await owner.client.put(`/api/jobs/${hiddenCode}`, singleNoopDraft())).status).toBe(200)
    expect((await owner.client.post(`/api/jobs/${hiddenCode}/publish`, {})).status).toBe(200)
    await startRun(owner.client, hiddenCode, 'test')
    await startRun(owner.client, hiddenCode, 'test')

    const visibleCode = uniqueCode('visible-runs')
    await createJob(outsider.client, visibleCode)
    expect((await outsider.client.put(`/api/jobs/${visibleCode}`, singleNoopDraft())).status).toBe(200)
    expect((await outsider.client.post(`/api/jobs/${visibleCode}/publish`, {})).status).toBe(200)
    expect((await outsider.client.post(`/api/jobs/${visibleCode}/enable`, {})).status).toBe(200)
    const visibleRun = await startRun(outsider.client, visibleCode, 'test')

    const jobs = await outsider.client.get('/api/jobs?page=1&size=1')
    expect(jobs.status).toBe(200)
    expect(jobs.body.total).toBe(1)
    expect(jobs.body.items.map((j: any) => j.code)).toEqual([visibleCode])

    const runs = await outsider.client.get('/api/runs?page=1&size=1')
    expect(runs.status).toBe(200)
    expect(runs.body.total).toBe(1)
    expect(runs.body.items.map((r: any) => r.runSeq)).toEqual([visibleRun.runSeq])
    expect(runs.body.items.every((r: any) => r.jobCode === visibleCode)).toBe(true)

    const hiddenRuns = await outsider.client.get('/api/runs?jobCode=' + encodeURIComponent(hiddenCode))
    expect(hiddenRuns.body.total).toBe(0)
    expect(hiddenRuns.body.items).toEqual([])

    const stats = await outsider.client.get('/api/system/stats')
    expect(stats.status).toBe(200)
    expect(stats.body.jobs).toBe(1)
    expect(stats.body.enabledJobs).toBe(1)
    expect(stats.body.runs).toBe(1)
  }, 60_000)

  it('SSE 连接在管理员被降权后立即按新角色过滤事件', async () => {
    const owner = await createAccount(admin(), 'editor')
    const secondAdmin = await createAccount(admin(), 'admin', 'bearer')
    const code = uniqueCode('sse-demote')
    await createPublishedJob(owner.client, code, singleNoopDraft())
    const sse = await openSse(`${ctx.baseUrl}/api/events`, { authorization: `Bearer ${secondAdmin.client.accessToken}` })
    try {
      expect(sse.status).toBe(200)
      const first = await startRun(owner.client, code, 'test')
      const delivered = await sse.waitFor(
        (ev) => ev.event === 'run.updated' && ev.data?.jobCode === code && ev.data?.runSeq === first.runSeq && TERMINAL.includes(ev.data?.status),
        10_000,
        `管理员应收到事件 ${code}/${first.runSeq}`,
      )
      expect(delivered.data.jobCode).toBe(code)

      const demote = await admin().patch(`/api/users/${Number(secondAdmin.id)}`, { role: 'viewer' })
      expect(demote.status, describeResponse(demote)).toBe(200)
      const second = await startRun(owner.client, code, 'test')
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(
        sse.events.some((ev) => ev.data?.jobCode === code && ev.data?.runSeq === second.runSeq),
        '降权为 viewer 后不应再收到隐藏作业事件',
      ).toBe(false)
    } finally {
      sse.close()
    }
  }, 60_000)
})
