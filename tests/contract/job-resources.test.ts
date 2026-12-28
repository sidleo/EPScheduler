/**
 * 作业级资源域（阶段 1 + 3 服务端）黑盒契约：
 * 草稿 CRUD/校验/权限/配额、发布快照不可变、测试/正式来源、摘要复用、
 * 回滚、复制、导出/导入 bundle、删除归档/恢复、个人资源迁入与节点只读。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { makeDraft, singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { waitFor } from '../helpers/harness.ts'
import { adminOf, createJob, serverOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

async function waitRun(client: ReturnType<typeof admin>, code: string, runSeq: number): Promise<any> {
  return await waitFor(async () => {
    const res = await client.get(`/api/runs/${code}/${runSeq}`)
    return res.status === 200 && TERMINAL.includes(res.body.status) ? res.body : undefined
  }, { timeoutMs: 15_000, label: `run ${code}/${runSeq}` })
}

async function putResource(client: ReturnType<typeof admin>, code: string, path: string, content: string, expectedSha256: string | null = null) {
  return client.put(`/api/jobs/${code}/resources`, { path, content, expectedSha256 })
}

function readDraft(code: string, path = 'files/data.txt'): JobDraft {
  return makeDraft({
    name: `读取资源 ${code}`,
    graph: {
      nodes: [{ nodeKey: 'n1', typeCode: 'general.file_read', title: '读文件', config: { path: `job://${path}`, format: 'text' } }],
      edges: [],
      hooks: [],
    },
  })
}

async function startAndWait(client: ReturnType<typeof admin>, code: string, mode: 'test' | 'real'): Promise<any> {
  const started = await client.post(`/api/jobs/${code}/runs`, { mode })
  expect(started.status, `启动 ${mode} 运行：${describeResponse(started)}`).toBe(201)
  return await waitRun(client, code, started.body.runSeq)
}

describe('作业资源 CRUD、校验、权限与审计', () => {
  it('创建/读取/列表/更新/删除、expectedSha256 冲突、路径/文本/大小错误码与 RBAC', async () => {
    const code = uniqueCode('jr-crud')
    await createJob(admin(), code, '资源 CRUD')
    const created = await putResource(admin(), code, 'scripts/hello.py', 'print("hi")\n', null)
    expect(created.status, describeResponse(created)).toBe(200)
    expect(created.body).toMatchObject({ path: 'scripts/hello.py', bytes: 12, created: true })
    expect(created.body.sha256).toMatch(/^[0-9a-f]{64}$/)

    const list = await admin().get(`/api/jobs/${code}/resources/files`)
    expect(list.status).toBe(200)
    expect(list.body.items).toEqual([{ path: 'scripts/hello.py', bytes: 12, sha256: created.body.sha256, modifiedAt: expect.any(String) }])
    expect(list.body.resourcesDigest).toMatch(/^[0-9a-f]{64}$/)

    const read = await admin().get(`/api/jobs/${code}/resources?path=scripts/hello.py`)
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ path: 'scripts/hello.py', content: 'print("hi")\n', bytes: 12, sha256: created.body.sha256 })

    const conflictCreate = await putResource(admin(), code, 'scripts/hello.py', 'x', null)
    expect(conflictCreate.status).toBe(409)
    expect(conflictCreate.body.error.code).toBe('job_resource_conflict')
    const stale = await putResource(admin(), code, 'scripts/hello.py', 'x', '0'.repeat(64))
    expect(stale.status).toBe(409)
    const updated = await putResource(admin(), code, 'scripts/hello.py', 'print("v2")\n', created.body.sha256)
    expect(updated.status, describeResponse(updated)).toBe(200)
    expect(updated.body.created).toBe(false)

    const badPath = await putResource(admin(), code, '../escape.txt', 'x', null)
    expect(badPath.status).toBe(400)
    expect(badPath.body.error.code).toBe('invalid_asset_path')
    const nonText = await putResource(admin(), code, 'files/binary.txt', 'a\u0000b', null)
    expect(nonText.status).toBe(422)
    expect(nonText.body.error.code).toBe('job_resource_not_text')
    const tooBig = await putResource(admin(), code, 'files/big.txt', 'a'.repeat(512 * 1024 + 1), null)
    expect(tooBig.status).toBe(413)
    expect(tooBig.body.error.code).toBe('job_resource_too_large')

    const missing = await admin().get(`/api/jobs/${code}/resources?path=files/none.txt`)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('job_resource_not_found')
    const delMissing = await admin().delete(`/api/jobs/${code}/resources?path=files/none.txt`)
    expect(delMissing.status).toBe(404)

    const viewer = await createAccount(admin(), 'viewer')
    expect((await viewer.client.get(`/api/jobs/${code}/resources/files`)).status).toBe(404)
    const grant = await admin().put(`/api/jobs/${code}/access`, { authorizedUserIds: [viewer.id] })
    expect(grant.status, `管理员授权 viewer：${describeResponse(grant)}`).toBe(200)
    expect((await viewer.client.get(`/api/jobs/${code}/resources/files`)).status).toBe(200)
    expect((await viewer.client.get(`/api/jobs/${code}/resources?path=scripts/hello.py`)).status).toBe(200)
    const denied = await putResource(viewer.client, code, 'files/viewer.txt', 'no', null)
    expect(denied.status).toBe(403)
    expect((await viewer.client.delete(`/api/jobs/${code}/resources?path=scripts/hello.py`)).status).toBe(403)

    const del = await admin().delete(`/api/jobs/${code}/resources?path=scripts/hello.py`)
    expect(del.status).toBe(204)
    expect((await admin().get(`/api/jobs/${code}/resources/files`)).body.items).toEqual([])

    const audits = await admin().get('/api/system/audits?page=1&size=200')
    expect(audits.status).toBe(200)
    const actions = audits.body.items.map((a: any) => a.action)
    expect(actions).toContain('job.resource.create')
    expect(actions).toContain('job.resource.update')
    expect(actions).toContain('job.resource.delete')
    const resourceAudits = audits.body.items.filter((a: any) => String(a.action).startsWith('job.resource.'))
    expect(JSON.stringify(resourceAudits)).not.toContain('print("v2")')
  })
})

describe('发布快照、测试/正式来源与摘要复用', () => {
  it('测试读草稿、正式读不可变快照；仅资源变化的新修订使 rerun 不复用；快照缺失明确失败', async () => {
    const code = uniqueCode('jr-snap')
    await createJob(admin(), code, '快照语义')
    const save = await admin().put(`/api/jobs/${code}`, readDraft(code))
    expect(save.status, describeResponse(save)).toBe(200)
    const f1 = await putResource(admin(), code, 'files/data.txt', 'before', null)
    expect(f1.status).toBe(200)
    const pub1 = await admin().post(`/api/jobs/${code}/publish`, { message: 'rev1' })
    expect(pub1.status, describeResponse(pub1)).toBe(200)
    expect(pub1.body.resourcesDigest).toMatch(/^[0-9a-f]{64}$/)

    // 发布后修改草稿资源：测试立即读到新内容，正式仍读 rev1 快照。
    const f2 = await putResource(admin(), code, 'files/data.txt', 'after', f1.body.sha256)
    expect(f2.status).toBe(200)
    const testRun = await startAndWait(admin(), code, 'test')
    expect(testRun.status, JSON.stringify(testRun)).toBe('success')
    expect(testRun.resourcesFrom).toBe('draft')
    expect(testRun.nodes[0].output.content).toBe('after')
    const real1 = await startAndWait(admin(), code, 'real')
    expect(real1.status, JSON.stringify(real1)).toBe('success')
    expect(real1.resourcesFrom).toBe('revision')
    expect(real1.nodes[0].output.content).toBe('before')
    expect(real1.resourcesDigest).toBe(pub1.body.resourcesDigest)
    expect(real1.resourcesDigest).not.toBe(testRun.resourcesDigest)

    const pub2 = await admin().post(`/api/jobs/${code}/publish`, { message: 'rev2-only-resource-change' })
    expect(pub2.status, describeResponse(pub2)).toBe(200)
    expect(pub2.body.revNo).toBe(2)
    expect(pub2.body.resourcesDigest).not.toBe(pub1.body.resourcesDigest)
    const real2 = await startAndWait(admin(), code, 'real')
    expect(real2.status, JSON.stringify(real2)).toBe('success')
    expect(real2.nodes[0].output.content).toBe('after')

    // 定义完全相同、仅资源变化的 rev2 不得复用 rev1 运行节点输出。
    const rerunRes = await admin().post(`/api/runs/${code}/${real1.runSeq}/rerun`, { nodeKey: 'n1', scope: 'node' })
    expect(rerunRes.status, describeResponse(rerunRes)).toBe(201)
    const rerun = await waitRun(admin(), code, rerunRes.body.runSeq)
    expect(rerun.status, JSON.stringify(rerun)).toBe('success')
    expect(rerun.resourcesDigest).toBe(pub2.body.resourcesDigest)
    const node = rerun.nodes.find((n: any) => n.nodeKey === 'n1')
    expect(node.reused).toBe(false)
    expect(node.output.content).toBe('after')

    // 缺失已发布快照：正式运行必须明确失败，绝不回退到草稿。
    const snapshotDir = join(serverOf(ctx).dataDir, 'job-resources', 'jobs', code, 'revisions', '2')
    rmSync(snapshotDir, { recursive: true, force: true })
    const missing = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(missing.status, describeResponse(missing)).toBe(409)
    expect(missing.body.error.code).toBe('job_resource_missing')
    expect(String(missing.body.error.message)).toContain('job_resource_missing')
  })
})

describe('回滚、复制、导出/导入、删除归档与恢复', () => {
  it('rollback 恢复草稿资源；copy/export/import 往返保持内容与摘要；删除归档且同 code 重建为空；恢复拒绝覆盖', async () => {
    const code = uniqueCode('jr-life')
    await createJob(admin(), code, '生命周期')
    const draft = singleNoopDraft()
    await admin().put(`/api/jobs/${code}`, draft)
    const v1 = await putResource(admin(), code, 'files/a.txt', 'v1', null)
    expect(v1.status).toBe(200)
    expect((await admin().post(`/api/jobs/${code}/publish`, { message: 'v1' })).status).toBe(200)
    const v2 = await putResource(admin(), code, 'files/a.txt', 'v2', v1.body.sha256)
    expect(v2.status).toBe(200)
    const pub2 = await admin().post(`/api/jobs/${code}/publish`, { message: 'v2' })
    expect(pub2.status, describeResponse(pub2)).toBe(200)

    const rolled = await admin().post(`/api/jobs/${code}/rollback`, { revNo: 1 })
    expect(rolled.status, describeResponse(rolled)).toBe(200)
    expect((await admin().get(`/api/jobs/${code}/resources?path=files/a.txt`)).body.content).toBe('v1')
    expect((await admin().get(`/api/jobs/${code}/revisions`)).body.items).toHaveLength(2)

    const copyCode = uniqueCode('jr-copy')
    const copied = await admin().post(`/api/jobs/${code}/copy`, { code: copyCode, name: '复制作业' })
    expect(copied.status, describeResponse(copied)).toBe(201)
    expect(copied.body).toMatchObject({ code: copyCode, name: '复制作业', enabled: false, revisionNo: null, revision: null })
    expect((await admin().get(`/api/jobs/${copyCode}/revisions`)).body.items).toEqual([])
    const copyFile = await admin().get(`/api/jobs/${copyCode}/resources?path=files/a.txt`)
    expect(copyFile.status).toBe(200)
    expect(copyFile.body.content).toBe('v1')

    const yamlRes = await admin().get(`/api/jobs/${code}/export`)
    expect(yamlRes.status).toBe(200)
    expect(yamlRes.body.format).toBe('yaml')
    const bundleRes = await admin().get(`/api/jobs/${code}/export?include=resources`)
    expect(bundleRes.status, describeResponse(bundleRes)).toBe(200)
    expect(bundleRes.body).toMatchObject({ format: 'eps-job-bundle', version: 1 })
    expect(bundleRes.body.resources).toEqual([
      expect.objectContaining({ path: 'files/a.txt', content: 'v1', bytes: 2 }),
    ])
    const draftDigest = (await admin().get(`/api/jobs/${code}/resources/files`)).body.resourcesDigest
    expect(bundleRes.body.resources[0].sha256).toMatch(/^[0-9a-f]{64}$/)

    const importedCode = uniqueCode('jr-import')
    const importYaml = String(yamlRes.body.yaml).replace(`code: ${code}`, `code: ${importedCode}`)
    // 直接提交导出的 bundle 文档（definition 不含 code 时由 code 字段补全）也应通过预览。
    const directPreview = await admin().post('/api/transfer/import/preview', { ...bundleRes.body, code: uniqueCode('jr-direct') })
    expect(directPreview.status, describeResponse(directPreview)).toBe(200)
    expect(directPreview.body.ok, JSON.stringify(directPreview.body)).toBe(true)
    const preview = await admin().post('/api/transfer/import/preview', { yaml: importYaml, resources: bundleRes.body.resources })
    expect(preview.status, describeResponse(preview)).toBe(200)
    expect(preview.body.ok, JSON.stringify(preview.body)).toBe(true)
    const applied = await admin().post('/api/transfer/import/apply', { yaml: importYaml, resources: bundleRes.body.resources })
    expect(applied.status, describeResponse(applied)).toBe(201)
    expect(applied.body.code).toBe(importedCode)
    expect((await admin().get(`/api/jobs/${importedCode}/resources?path=files/a.txt`)).body.content).toBe('v1')
    const importedRevs = (await admin().get(`/api/jobs/${importedCode}/revisions`)).body.items
    expect(importedRevs).toHaveLength(1)
    expect(importedRevs[0].resourcesDigest).toBe(draftDigest)

    // 缺失 job:// 引用在预览报 job_resource_missing。
    const missCode = uniqueCode('jr-miss')
    await createJob(admin(), missCode, '缺失引用')
    await admin().put(`/api/jobs/${missCode}`, readDraft(missCode, 'files/nope.txt'))
    const missYaml = (await admin().get(`/api/jobs/${missCode}/export`)).body.yaml
    const missPreview = await admin().post('/api/transfer/import/preview', { yaml: missYaml, resources: [] })
    expect(missPreview.status).toBe(200)
    expect(missPreview.body.ok).toBe(false)
    expect(missPreview.body.issues.some((i: any) => i.code === 'job_resource_missing')).toBe(true)

    // 删除 → 归档；同 code 重建从空草稿开始，不继承旧资源。
    const del = await admin().delete(`/api/jobs/${code}`)
    expect(del.status).toBe(204)
    const archives = await admin().get('/api/jobs/resource-archives')
    expect(archives.status).toBe(200)
    const originalArchive = archives.body.items.find((a: any) => a.jobCode === code)
    expect(originalArchive, JSON.stringify(archives.body)).toBeTruthy()
    await createJob(admin(), code, '同 code 重建')
    expect((await admin().get(`/api/jobs/${code}/resources/files`)).body.items).toEqual([])
    const conflictRestore = await admin().post(`/api/jobs/resource-archives/${originalArchive.id}/restore`, {})
    expect(conflictRestore.status, describeResponse(conflictRestore)).toBe(409)

    expect((await admin().delete(`/api/jobs/${code}`)).status).toBe(204)
    const restored = await admin().post(`/api/jobs/resource-archives/${originalArchive.id}/restore`, {})
    expect(restored.status, describeResponse(restored)).toBe(200)
    expect(restored.body).toMatchObject({ archiveId: originalArchive.id, jobCode: code, restoredRevisions: 2, restoredFiles: 1 })
    expect(restored.body.job).toMatchObject({ code, enabled: false })
    expect((await admin().get(`/api/jobs/${code}/resources?path=files/a.txt`)).body.content).toBe('v1')
    expect((await admin().get(`/api/jobs/${code}/revisions`)).body.items).toHaveLength(2)
    const again = await admin().post(`/api/jobs/resource-archives/${originalArchive.id}/restore`, {})
    expect(again.status).toBe(404)
    expect(again.body.error.code).toBe('job_resource_archive_not_found')
  })
})

describe('个人资源迁入与节点作用域', () => {
  it('migrate dryRun 不写入，apply 复制并改写配置且保留个人文件；file_write 拒绝 job://', async () => {
    const editor = await createAccount(admin(), 'editor')
    const code = uniqueCode('jr-mig')
    await createJob(editor.client, code, '迁移')
    const personalPath = `scripts/mig-${Date.now()}.py`
    const personal = await editor.client.put('/api/assets/code', { path: personalPath, content: 'print("personal")\n', expectedSha256: null })
    expect(personal.status, describeResponse(personal)).toBe(200)
    const draft = makeDraft({
      name: '迁移',
      graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.file_read', title: '读', config: { path: personalPath, format: 'text' } }], edges: [], hooks: [] },
    })
    await editor.client.put(`/api/jobs/${code}`, draft)

    const dry = await editor.client.post(`/api/jobs/${code}/resources/migrate`, { items: [{ fromPath: personalPath }], rewriteConfig: true, dryRun: true })
    expect(dry.status, describeResponse(dry)).toBe(200)
    expect(dry.body.dryRun).toBe(true)
    expect(dry.body.items[0]).toMatchObject({ fromPath: personalPath, toPath: personalPath, action: 'would_create' })
    expect((await editor.client.get(`/api/jobs/${code}/resources/files`)).body.items).toEqual([])
    expect((await editor.client.get(`/api/jobs/${code}`)).body.draft.graph.nodes[0].config.path).toBe(personalPath)

    const applied = await editor.client.post(`/api/jobs/${code}/resources/migrate`, { items: [{ fromPath: personalPath }], rewriteConfig: true })
    expect(applied.status, describeResponse(applied)).toBe(200)
    expect(applied.body.items[0].action).toBe('create')
    expect(applied.body.draft.graph.nodes[0].config.path).toBe(`job://${personalPath}`)
    expect((await editor.client.get(`/api/jobs/${code}`)).body.draft.graph.nodes[0].config.path).toBe(`job://${personalPath}`)
    expect((await editor.client.get(`/api/jobs/${code}/resources?path=${encodeURIComponent(personalPath)}`)).body.content).toBe('print("personal")\n')
    expect((await editor.client.get(`/api/assets/code?path=${encodeURIComponent(personalPath)}`)).status).toBe(200)

    // general.file_write 写入 job:// 在任何运行前即被校验拒绝。
    const wcode = uniqueCode('jr-write')
    await createJob(admin(), wcode, '只读')
    await admin().put(`/api/jobs/${wcode}`, makeDraft({
      name: '只读',
      graph: { nodes: [{ nodeKey: 'w1', typeCode: 'general.file_write', title: '写', config: { path: 'job://files/out.txt', content: 'x' } }], edges: [], hooks: [] },
    }))
    const run = await admin().post(`/api/jobs/${wcode}/runs`, { mode: 'test' })
    expect(run.status, describeResponse(run)).toBe(422)
    expect(run.body.error.code).toBe('validation_failed')
    expect(run.body.error.details.issues.some((i: any) => i.code === 'job_resource_read_only')).toBe(true)
  })
})

describe('每作业异步互斥锁', () => {
  it('并发 PUT 与 publish 串行化：快照内容、修订摘要、DB 草稿一致且无 staging 残留；并发 publish 修订号唯一', async () => {
    const code = uniqueCode('jr-lock')
    await createJob(admin(), code, '并发锁')
    await admin().put(`/api/jobs/${code}`, readDraft(code, 'files/data.txt'))
    const initial = await putResource(admin(), code, 'files/data.txt', 'A', null)
    expect(initial.status, describeResponse(initial)).toBe(200)
    expect((await admin().post(`/api/jobs/${code}/publish`, { message: 'base' })).status).toBe(200)

    const [publishRes, putB, putC] = await Promise.all([
      admin().post(`/api/jobs/${code}/publish`, { message: 'race' }),
      putResource(admin(), code, 'files/data.txt', 'B', initial.body.sha256),
      putResource(admin(), code, 'files/data.txt', 'C', initial.body.sha256),
    ])
    expect(publishRes.status, describeResponse(publishRes)).toBe(200)
    expect(publishRes.body.revNo).toBe(2)
    const putResults = [putB, putC]
    const winners = putResults.filter((r) => r.status === 200)
    const conflicts = putResults.filter((r) => r.status === 409)
    expect(winners, JSON.stringify(putResults.map(describeResponse))).toHaveLength(1)
    expect(conflicts, JSON.stringify(putResults.map(describeResponse))).toHaveLength(1)
    expect(conflicts[0]!.body.error.code).toBe('job_resource_conflict')
    const winnerContent = putB.status === 200 ? 'B' : 'C'
    expect(winners[0]!.body.sha256).toBe(createHash('sha256').update(winnerContent, 'utf8').digest('hex'))

    const current = await admin().get(`/api/jobs/${code}/resources?path=files/data.txt`)
    expect(current.status, describeResponse(current)).toBe(200)
    expect(current.body.content).toBe(winnerContent)

    // rev2 snapshot must be either the pre-PUT content (publish won) or the winner content (PUT won),
    // and its file bytes must match the digest recorded on the revision row.
    const jobDir = join(serverOf(ctx).dataDir, 'job-resources', 'jobs', code)
    const snapshotFile = join(jobDir, 'revisions', '2', 'files', 'data.txt')
    expect(existsSync(snapshotFile), 'rev2 snapshot must exist').toBe(true)
    const snapContent = readFileSync(snapshotFile, 'utf8')
    expect(['A', winnerContent]).toContain(snapContent)
    const snapSha = createHash('sha256').update(snapContent, 'utf8').digest('hex')
    const expectedDigest = createHash('sha256').update(`files/data.txt\0${snapSha}\n`, 'utf8').digest('hex')
    const revisions = await admin().get(`/api/jobs/${code}/revisions`)
    const rev2 = revisions.body.items.find((r: any) => r.revNo === 2)
    expect(rev2.resourcesDigest).toBe(expectedDigest)

    const realRun = await startAndWait(admin(), code, 'real')
    expect(realRun.status, JSON.stringify(realRun)).toBe('success')
    expect(realRun.resourcesFrom).toBe('revision')
    expect(realRun.nodes[0].output.content).toBe(snapContent)

    // Three concurrent publishes serialize into unique consecutive revisions, each with a snapshot.
    const burst = await Promise.all([1, 2, 3].map((i) => admin().post(`/api/jobs/${code}/publish`, { message: `burst-${i}` })))
    for (const res of burst) expect(res.status, describeResponse(res)).toBe(200)
    expect(burst.map((r) => r.body.revNo).sort((a, b) => a - b)).toEqual([3, 4, 5])
    expect((await admin().get(`/api/jobs/${code}/revisions`)).body.items).toHaveLength(5)
    for (const n of [3, 4, 5]) expect(existsSync(join(jobDir, 'revisions', String(n), 'files', 'data.txt'))).toBe(true)
    expect(readdirSync(jobDir).filter((name) => name.startsWith('.staging-'))).toEqual([])
  })

  it('并发 DELETE/PUT 串行化：无 500，列表与读取内容一致，发布结论与资源状态一致', async () => {
    const code = uniqueCode('jr-lock-del')
    await createJob(admin(), code, '并发删除')
    await admin().put(`/api/jobs/${code}`, readDraft(code, 'files/data.txt'))
    const initial = await putResource(admin(), code, 'files/data.txt', 'A', null)
    expect(initial.status, describeResponse(initial)).toBe(200)

    const [del, putUpdate, putCreate] = await Promise.all([
      admin().delete(`/api/jobs/${code}/resources?path=files/data.txt`),
      putResource(admin(), code, 'files/data.txt', 'B', initial.body.sha256),
      putResource(admin(), code, 'files/data.txt', 'C', null),
    ])
    for (const res of [del, putUpdate, putCreate]) {
      expect([200, 204, 404, 409], describeResponse(res)).toContain(res.status)
    }
    const list = await admin().get(`/api/jobs/${code}/resources/files`)
    expect(list.status).toBe(200)
    const read = await admin().get(`/api/jobs/${code}/resources?path=files/data.txt`)
    if (read.status === 200) {
      expect(['B', 'C']).toContain(read.body.content)
      const item = list.body.items.find((i: any) => i.path === 'files/data.txt')
      expect(item).toBeTruthy()
      expect(item.sha256).toBe(read.body.sha256)
      expect(item.bytes).toBe(read.body.bytes)
    } else {
      expect(read.status).toBe(404)
      expect(list.body.items.some((i: any) => i.path === 'files/data.txt')).toBe(false)
    }
    // Publishing after the race either snapshots the surviving resource or rejects the dangling job:// reference.
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'after-race' })
    if (read.status === 200) {
      expect(pub.status, describeResponse(pub)).toBe(200)
      expect((await admin().get(`/api/jobs/${code}/revisions`)).body.items).toHaveLength(1)
    } else {
      expect(pub.status, describeResponse(pub)).toBe(422)
      expect(pub.body.error.code).toBe('job_resource_validation_failed')
    }
    expect(readdirSync(join(serverOf(ctx).dataDir, 'job-resources', 'jobs', code)).filter((name) => name.startsWith('.staging-'))).toEqual([])
  })
})

describe('job:// 节点端到端（code/script/file_list/hook/subjob）', () => {
  it('general.code 与 general.script 读取 job://jobs、job://scripts：test 读草稿，real 读不可变快照', async () => {
    const code = uniqueCode('jr-nodes-code')
    await createJob(admin(), code, '代码脚本资源')
    const moduleV1 = 'export function run(params) { return { value: "v1", job: params._eps && params._eps.job_code } }\n'
    const scriptV1 = 'console.log(JSON.stringify({ value: "v1" }))\n'
    const c1 = await putResource(admin(), code, 'jobs/mod.mjs', moduleV1, null)
    const s1 = await putResource(admin(), code, 'scripts/run.mjs', scriptV1, null)
    expect(c1.status, describeResponse(c1)).toBe(200)
    expect(s1.status, describeResponse(s1)).toBe(200)
    const draft = makeDraft({
      name: '代码脚本资源',
      graph: {
        nodes: [
          { nodeKey: 'code', typeCode: 'general.code', title: 'job code', config: { language: 'javascript', module_path: 'job://jobs/mod.mjs', entry: 'run', test_mode: 'execute' } },
          { nodeKey: 'script', typeCode: 'general.script', title: 'job script', config: { language: 'javascript', path: 'job://scripts/run.mjs', test_mode: 'run', parse_stdout_json: true } },
        ],
        edges: [],
        hooks: [],
      },
    })
    expect((await admin().put(`/api/jobs/${code}`, draft)).status).toBe(200)
    const pub1 = await admin().post(`/api/jobs/${code}/publish`, { message: 'rev1' })
    expect(pub1.status, describeResponse(pub1)).toBe(200)

    const moduleV2 = 'export function run(params) { return { value: "v2", job: params._eps && params._eps.job_code } }\n'
    const scriptV2 = 'console.log(JSON.stringify({ value: "v2" }))\n'
    const c2 = await putResource(admin(), code, 'jobs/mod.mjs', moduleV2, c1.body.sha256)
    const s2 = await putResource(admin(), code, 'scripts/run.mjs', scriptV2, s1.body.sha256)
    expect(c2.status, describeResponse(c2)).toBe(200)
    expect(s2.status, describeResponse(s2)).toBe(200)

    const testRun = await startAndWait(admin(), code, 'test')
    expect(testRun.status, JSON.stringify(testRun)).toBe('success')
    const testCode = testRun.nodes.find((n: any) => n.nodeKey === 'code')
    const testScript = testRun.nodes.find((n: any) => n.nodeKey === 'script')
    expect(testCode.output).toMatchObject({ value: 'v2', job: code })
    expect(testScript.output.json).toMatchObject({ value: 'v2' })

    const real1 = await startAndWait(admin(), code, 'real')
    expect(real1.status, JSON.stringify(real1)).toBe('success')
    expect(real1.resourcesFrom).toBe('revision')
    const realCode1 = real1.nodes.find((n: any) => n.nodeKey === 'code')
    const realScript1 = real1.nodes.find((n: any) => n.nodeKey === 'script')
    expect(realCode1.output).toMatchObject({ value: 'v1', job: code })
    expect(realScript1.output.json).toMatchObject({ value: 'v1' })

    expect((await admin().post(`/api/jobs/${code}/publish`, { message: 'rev2' })).status).toBe(200)
    const real2 = await startAndWait(admin(), code, 'real')
    expect(real2.status, JSON.stringify(real2)).toBe('success')
    expect(real2.nodes.find((n: any) => n.nodeKey === 'code').output).toMatchObject({ value: 'v2' })
    expect(real2.nodes.find((n: any) => n.nodeKey === 'script').output.json).toMatchObject({ value: 'v2' })
  })

  it('general.file_list 读取 job://，on_success hook 使用同一 run 的 jobAssets', async () => {
    const code = uniqueCode('jr-nodes-list')
    await createJob(admin(), code, '列表与 hook')
    for (const [path, content] of [['files/a.txt', 'A'], ['files/sub/b.txt', 'B'], ['files/hook.txt', 'hook-value']] as const) {
      expect((await putResource(admin(), code, path, content, null)).status).toBe(200)
    }
    const draft = makeDraft({
      name: '列表与 hook',
      graph: {
        nodes: [{ nodeKey: 'list', typeCode: 'general.file_list', title: 'job list', config: { dir: 'job://files', recursive: true } }],
        edges: [],
        hooks: [{ event: 'on_success', typeCode: 'general.file_read', config: { path: 'job://files/hook.txt', format: 'text' } }],
      },
    })
    expect((await admin().put(`/api/jobs/${code}`, draft)).status).toBe(200)
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'list+hook' })
    expect(pub.status, describeResponse(pub)).toBe(200)
    const run = await startAndWait(admin(), code, 'real')
    expect(run.status, JSON.stringify(run)).toBe('success')
    const listNode = run.nodes.find((n: any) => n.nodeKey === 'list')
    const paths = listNode.output.files.map((f: any) => f.path)
    expect(paths).toEqual(expect.arrayContaining(['files/a.txt', 'files/hook.txt', 'files/sub', 'files/sub/b.txt']))
    expect(listNode.output.count).toBe(4)

    const audits = await admin().get('/api/system/audits?page=1&size=200')
    expect(audits.status).toBe(200)
    const target = `${code}/${run.runSeq}`
    const hookAudits = audits.body.items.filter((a: any) => a.target === target && (a.action === 'hook.success' || a.action === 'hook.failed'))
    expect(hookAudits.some((a: any) => a.action === 'hook.success'), JSON.stringify(hookAudits)).toBe(true)
    expect(hookAudits.some((a: any) => a.action === 'hook.failed')).toBe(false)
  })

  it('子作业 general.job_call 使用自己的 job:// 快照，不读取父作业同名资源', async () => {
    const childCode = uniqueCode('jr-child')
    const parentCode = uniqueCode('jr-parent')
    await createJob(admin(), childCode, '子作业')
    expect((await putResource(admin(), childCode, 'files/child.txt', 'child-value', null)).status).toBe(200)
    expect((await admin().put(`/api/jobs/${childCode}`, readDraft(childCode, 'files/child.txt'))).status).toBe(200)
    const childPub = await admin().post(`/api/jobs/${childCode}/publish`, { message: 'child' })
    expect(childPub.status, describeResponse(childPub)).toBe(200)

    await createJob(admin(), parentCode, '父作业')
    expect((await putResource(admin(), parentCode, 'files/child.txt', 'parent-value', null)).status).toBe(200)
    const parentDraft = makeDraft({
      name: '父作业',
      graph: {
        nodes: [{ nodeKey: 'call', typeCode: 'general.job_call', title: 'call child', config: { job_code: childCode } }],
        edges: [],
        hooks: [],
      },
    })
    expect((await admin().put(`/api/jobs/${parentCode}`, parentDraft)).status).toBe(200)
    expect((await admin().post(`/api/jobs/${parentCode}/publish`, { message: 'parent' })).status).toBe(200)

    const run = await startAndWait(admin(), parentCode, 'real')
    expect(run.status, JSON.stringify(run)).toBe('success')
    const callNode = run.nodes.find((n: any) => n.nodeKey === 'call')
    expect(callNode.output.job_code).toBe(childCode)
    expect(callNode.output.outputs.n1.content).toBe('child-value')
    const childRun = await admin().get(`/api/runs/${childCode}/${callNode.output.run_seq}`)
    expect(childRun.status).toBe(200)
    expect(childRun.body.resourcesFrom).toBe('revision')
    expect(childRun.body.nodes.find((n: any) => n.nodeKey === 'n1').output.content).toBe('child-value')
    expect((await admin().get(`/api/jobs/${parentCode}/resources?path=files/child.txt`)).body.content).toBe('parent-value')
  })
})
