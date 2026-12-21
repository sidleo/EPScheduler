/**
 * task-108 独立黑盒契约：旧版全局 assets 根一次性迁移到用户个人根。
 * 启动（seedAdmin 后）扫描 base 根全部常规文件（排除 users/、marker、.eps-asset-write-*.tmp），复制到 eligible 用户
 * （role admin/editor 的全部用户 ∪ job_revisions.created_by 中存在的用户名）个人根，保持逻辑相对路径；
 * 不覆盖已有个人文件；跳过 symlink/特殊/不安全路径；写一次性 marker `.legacy-assets-migrated-v1`；
 * marker 存在后不再迁移（删除个人副本不复活）；legacy 源文件保留但不再被个人 API 提供。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { startInstance } from '../helpers/harness.ts'

const ADMIN = { username: 'admin', password: 'Admin-Pass-2026!' }
const PASS = 'Migrate-User-Pass-2026!'

async function createUser(admin: ApiClient, username: string, role: 'editor' | 'viewer' | 'operator'): Promise<{ id: number | string; username: string; password: string }> {
  const res = await admin.post('/api/users', { username, displayName: `迁移 ${username}`, password: PASS, role })
  expect(res.status, `创建 ${username}：${describeResponse(res)}`).toBe(201)
  return { id: res.body.id, username, password: PASS }
}

async function login(baseUrl: string, username: string, password: string): Promise<ApiClient> {
  const client = new ApiClient(baseUrl)
  const res = await client.login(username, password, 'cookie')
  expect(res.status, `登录 ${username}：${describeResponse(res)}`).toBe(200)
  return client
}

async function publishNoop(client: ApiClient, code: string): Promise<void> {
  const create = await client.post('/api/jobs', { code, name: `迁移资格 ${code}` })
  expect(create.status, `创建作业 ${code}：${describeResponse(create)}`).toBe(201)
  const draft = makeDraft({ graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', title: 'noop', config: { message: 'migrate' } }], edges: [], hooks: [] } })
  const put = await client.put(`/api/jobs/${code}`, draft)
  expect(put.status, `保存草稿 ${code}：${describeResponse(put)}`).toBe(200)
  const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'publisher for migration eligibility' })
  expect(pub.status, `发布 ${code}：${describeResponse(pub)}`).toBe(200)
}

it('旧 assets 根启动迁移：eligible=admin/editor ∪ 曾发布 revision 的用户；非覆盖已有个人文件；跳过 symlink/非普通；marker 一次性（删除副本重启不复活）；legacy 源保留但 API 只读个人根', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'eps-migration-user-assets-'))
  const base = join(dataDir, 'assets')
  const marker = join(base, '.legacy-assets-migrated-v1')
  let inst: Awaited<ReturnType<typeof startInstance>> | null = null
  try {
    // 第一轮：建立用户与 job_revisions（模拟已运行过的旧版本；随后去掉 marker 以模拟升级前的旧库）
    inst = await startInstance({ dataDir })
    let admin = new ApiClient(inst.baseUrl)
    await admin.loginAdmin('cookie')
    const tag = uniqueCode('mig').replace(/-/g, '_')
    const editorA = await createUser(admin, `mig-editor-a-${tag}`, 'editor')
    const viewer = await createUser(admin, `mig-viewer-${tag}`, 'viewer')
    const operator = await createUser(admin, `mig-operator-${tag}`, 'operator')
    // 曾为 editor 发布过 revision，随后改成 viewer：应按 created_by 仍为 eligible
    const formerEditor = await createUser(admin, `mig-former-editor-${tag}`, 'editor')

    const editorAClient = await login(inst.baseUrl, editorA.username, editorA.password)
    const formerClient = await login(inst.baseUrl, formerEditor.username, formerEditor.password)
    await publishNoop(editorAClient, uniqueCode('mig-editor-job'))
    await publishNoop(formerClient, uniqueCode('mig-former-job'))
    const patch = await admin.patch(`/api/users/${formerEditor.id}`, { role: 'viewer' })
    expect(patch.status, `改 formerEditor 为 viewer：${describeResponse(patch)}`).toBe(200)

    // editorA 预先拥有 legacy/shared.py 个人文件（迁移不得覆盖）
    const editorKeep = 'def run(params):\n    return {"owner": "editor-keep"}\n'
    const pre = await editorAClient.put('/api/assets/code', { path: 'legacy/shared.py', content: editorKeep, expectedSha256: null })
    expect(pre.status, `预置 editor 个人文件：${describeResponse(pre)}`).toBe(200)
    await inst.stop()
    inst = null

    // 模拟旧版全局 assets 根：普通代码/非代码文件 + symlink 文件 + symlink 目录；清除首次启动已写的 marker
    rmSync(marker, { force: true })
    mkdirSync(join(base, 'legacy'), { recursive: true })
    mkdirSync(join(base, 'scripts'), { recursive: true })
    const legacyCode = 'def run(params):\n    return {"owner": "legacy-root"}\n'
    const legacyScript = 'print(\'{"from": "legacy-script"}\')\n'
    writeFileSync(join(base, 'legacy', 'shared.py'), legacyCode)
    writeFileSync(join(base, 'legacy', 'extra.py'), 'def run(params):\n    return {"extra": true}\n')
    writeFileSync(join(base, 'scripts', 'legacy.py'), legacyScript)
    // 非代码普通文件也应迁移（scope=全部常规文件；API 不提供读取但它应出现在个人根磁盘）
    writeFileSync(join(base, 'legacy', 'data.txt'), 'legacy non-code data\n')
    symlinkSync(join(base, 'legacy', 'shared.py'), join(base, 'legacy', 'link.py'))
    symlinkSync(join(base, 'scripts'), join(base, 'legacy', 'linkdir'), 'dir')

    // 第二轮（升级启动）：迁移到 eligible 用户
    inst = await startInstance({ dataDir })
    admin = new ApiClient(inst.baseUrl)
    await admin.loginAdmin('cookie')
    const editorAClient2 = await login(inst.baseUrl, editorA.username, editorA.password)
    const viewerClient = await login(inst.baseUrl, viewer.username, viewer.password)
    const operatorClient = await login(inst.baseUrl, operator.username, operator.password)
    const formerClient2 = await login(inst.baseUrl, formerEditor.username, formerEditor.password)

    const adminId = admin.user!.id
    const adminRoot = join(base, 'users', String(adminId))
    const editorRoot = join(base, 'users', String(editorA.id))
    const formerRoot = join(base, 'users', String(formerEditor.id))
    const viewerRoot = join(base, 'users', String(viewer.id))
    const operatorRoot = join(base, 'users', String(operator.id))

    // 迁移结果：admin 得到 legacy 内容；editorA 保留既有个人文件不覆盖；曾发布后改 viewer 的前 editor 也迁入；普通 viewer/operator 不迁
    const adminShared = await admin.get('/api/assets/code?path=legacy/shared.py')
    expect(adminShared.status, `admin GET 迁移后的 legacy/shared.py：${describeResponse(adminShared)}`).toBe(200)
    expect(adminShared.body.content).toBe(legacyCode)
    expect(readFileSync(join(adminRoot, 'legacy', 'data.txt'), 'utf8'), '非代码普通文件也应复制到 admin 个人根').toBe('legacy non-code data\n')
    expect(readFileSync(join(adminRoot, 'scripts', 'legacy.py'), 'utf8')).toBe(legacyScript)

    const editorShared = await editorAClient2.get('/api/assets/code?path=legacy/shared.py')
    expect(editorShared.status, describeResponse(editorShared)).toBe(200)
    expect(editorShared.body.content, '已有个人文件不被 legacy 覆盖').toBe(editorKeep)
    expect(readFileSync(join(editorRoot, 'scripts', 'legacy.py'), 'utf8'), 'editorA 也获得其他 legacy 文件').toBe(legacyScript)
    expect(existsSync(join(editorRoot, 'legacy', 'data.txt'))).toBe(true)

    const formerShared = await formerClient2.get('/api/assets/code?path=legacy/shared.py')
    expect(formerShared.status, `曾发布 revision 的 former-viewer 应迁移：${describeResponse(formerShared)}`).toBe(200)
    expect(formerShared.body.content).toBe(legacyCode)
    expect(existsSync(join(formerRoot, 'scripts', 'legacy.py'))).toBe(true)

    // 普通 viewer/operator 不迁（没有 legacy 文件）；legacy 源文件仍留在磁盘
    expect((await viewerClient.get('/api/assets/code?path=legacy/shared.py')).status).toBe(404)
    expect((await operatorClient.get('/api/assets/code?path=legacy/shared.py')).status).toBe(404)
    expect(existsSync(join(viewerRoot, 'legacy', 'shared.py'))).toBe(false)
    expect(existsSync(join(operatorRoot, 'legacy', 'shared.py'))).toBe(false)
    expect(existsSync(join(base, 'legacy', 'shared.py')), 'legacy 源文件复制而非移动').toBe(true)

    // symlink 文件/目录不迁移，不能被 API 读到
    expect(existsSync(join(adminRoot, 'legacy', 'link.py')), 'symlink 文件不迁移').toBe(false)
    expect(existsSync(join(adminRoot, 'legacy', 'linkdir', 'legacy.py')), 'symlink 目录不遍历迁移').toBe(false)
    expect((await admin.get('/api/assets/code?path=legacy/link.py')).status).toBe(404)
    // 列表只含代码/脚本文件（不含非代码 data.txt、不含 symlink、不含 legacy 源根）
    const list = await admin.get('/api/assets/code/files')
    expect(list.status).toBe(200)
    const paths: string[] = list.body.items.map((i: any) => i.path)
    expect(paths).toEqual(expect.arrayContaining(['legacy/extra.py', 'legacy/shared.py', 'scripts/legacy.py']))
    expect(paths).not.toContain('legacy/data.txt')
    expect(paths).not.toContain('legacy/link.py')

    // marker 存在且为 JSON 摘要；重启/新用户不会再次迁移
    expect(existsSync(marker), '迁移后应写一次性 marker').toBe(true)
    const summary = JSON.parse(readFileSync(marker, 'utf8'))
    expect(summary && typeof summary === 'object').toBe(true)
    for (const key of ['users', 'files', 'copied', 'skippedExisting', 'failed']) {
      expect(Object.prototype.hasOwnProperty.call(summary, key), `marker 摘要应含 ${key}`).toBe(true)
    }
    const editorB = await createUser(admin, `mig-editor-b-${tag}`, 'editor')
    const editorBClient = await login(inst.baseUrl, editorB.username, editorB.password)
    expect((await editorBClient.get('/api/assets/code?path=legacy/shared.py')).status, '新用户不会触发再次迁移').toBe(404)

    // 删除个人迁移副本 → 重启（marker 存在）→ 不复活；legacy 源文件仍在
    expect((await admin.delete('/api/assets/code?path=legacy/extra.py')).status).toBe(204)
    expect((await editorAClient2.delete('/api/assets/code?path=scripts/legacy.py')).status).toBe(204)
    const markerBefore = readFileSync(marker, 'utf8')
    await inst.stop()
    inst = null
    inst = await startInstance({ dataDir })
    admin = new ApiClient(inst.baseUrl)
    await admin.loginAdmin('cookie')
    const editorAClient3 = await login(inst.baseUrl, editorA.username, editorA.password)
    expect((await admin.get('/api/assets/code?path=legacy/extra.py')).status, 'marker 阻止已删除副本复活').toBe(404)
    expect((await editorAClient3.get('/api/assets/code?path=scripts/legacy.py')).status, 'marker 阻止 editor 删除副本复活').toBe(404)
    expect(existsSync(join(base, 'legacy', 'extra.py')), 'legacy 源文件仍在').toBe(true)
    expect(readFileSync(marker, 'utf8'), 'marker 已存在时不再改写').toBe(markerBefore)
  } finally {
    if (inst) {
      try { await inst.stop() } catch { /* ignore */ }
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 120_000)
