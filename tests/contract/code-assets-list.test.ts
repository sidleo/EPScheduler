/**
 * task-108 独立黑盒契约：按用户隔离的代码资源 API（GET/PUT /api/assets/code、GET /api/assets/code/files、DELETE /api/assets/code）。
 * - 个人根 <dataDir>/assets/users/<userId>/；逻辑相对路径（jobs/scripts/...）；capability read（四角色均可管理自己的文件）
 * - 匿名 401；cookie 非 GET 需 CSRF；Bearer 免；跨用户不可见/不可改（admin 也不能）；同逻辑路径互不影响
 * - 列表：仅自己的文件、仅受支持扩展名（大小写不敏感）、码点升序、bytes=UTF-8/ISO modifiedAt、无 content/sha；
 *   忽略非代码/symlink 文件与 symlink 目录；api:assets 组件禁用或 assets 插件停用 → 404
 * - DELETE：204 空 body + 审计 asset.delete{path}；缺失 404 asset_not_found；缺 path 400 invalid_request；
 *   非法路径/symlink/非普通文件 400 invalid_asset_path；不支持扩展名 422 asset_unsupported_type；失败不审计
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import { adminOf, serverOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const API = '/api/assets/code'
const LIST_PATH = '/api/assets/code/files'
const ASSETS = '@epscheduler/plugin-assets'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const BACKFILL = '@epscheduler/plugin-backfill'
const SCHEDULER = '@epscheduler/plugin-scheduler'

let editor: TestAccount
let viewer: TestAccount
let operator: TestAccount
let editorBearer: ApiClient

beforeAll(async () => {
  editor = await createAccount(admin(), 'editor')
  viewer = await createAccount(admin(), 'viewer')
  operator = await createAccount(admin(), 'operator')
  editorBearer = editor.client.withBearer()
}, 30_000)

function personalRoot(client: ApiClient): string {
  const uid = client.user?.id
  expect(uid, '客户端登录后应有 user.id').toBeTruthy()
  return join(serverOf(ctx).dataDir, 'assets', 'users', String(uid))
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function putAsset(client: ApiClient, path: string, content: string, expectedSha256: string | null = null, opts: Parameters<ApiClient['put']>[2] = {}): Promise<any> {
  const res = await client.put(API, { path, content, expectedSha256 }, opts)
  expect(res.status, `PUT ${path}：${describeResponse(res)}`).toBe(200)
  return res.body
}

async function getAsset(client: ApiClient, path: string, opts: Parameters<ApiClient['get']>[1] = {}): Promise<any> {
  return client.get(`${API}?path=${encodeURIComponent(path)}`, opts)
}

async function listFiles(client: ApiClient): Promise<any[]> {
  const res = await client.get(LIST_PATH)
  expect(res.status, `GET ${LIST_PATH}：${describeResponse(res)}`).toBe(200)
  expect(Object.keys(res.body)).toEqual(['items'])
  expect(Array.isArray(res.body.items)).toBe(true)
  return res.body.items
}

async function deleteAsset(client: ApiClient, path: string, opts: Parameters<ApiClient['delete']>[1] = {}): Promise<any> {
  return client.delete(`${API}?path=${encodeURIComponent(path)}`, opts)
}

async function readAudits(): Promise<any[]> {
  const all: any[] = []
  for (let page = 1; page <= 20; page++) {
    const res = await admin().get(`/api/system/audits?page=${page}&size=100`)
    expect(res.status, `audits page ${page}：${describeResponse(res)}`).toBe(200)
    all.push(...res.body.items)
    if (all.length >= res.body.total || res.body.items.length === 0) break
  }
  return all
}

describe('个人代码资源列表 / 删除 / 审计（task-108）', () => {
  it('列表只含自己的文件：递归受支持扩展名（大小写不敏感）、码点升序、UTF-8 bytes、ISO modifiedAt、无 content/sha；raw 非代码与 symlink 文件/目录忽略；修改更新 bytes/modifiedAt；非代码 PUT 拒绝；DELETE 204 空 body + asset.delete 审计；缺 path/非法路径/不支持扩展名/缺失 404/ symlink 400 均不删目标', async () => {
    expect(await listFiles(admin())).toEqual([])

    const contentA = "print('你好')\n"
    const contentB = "export default async () => ({ ok: true })\n"
    const contentC = "const x: number = 1\n"
    const contentUpper = "print('upper')\n"
    await putAsset(admin(), 'jobs/zt.py', contentA)
    await putAsset(admin(), 'jobs/sub/a.mjs', contentB)
    await putAsset(admin(), 'scripts/c.ts', contentC)
    await putAsset(admin(), 'jobs/UPPER.PY', contentUpper)

    // 直接在管理员个人根落盘：非代码文件 / symlink 文件 / symlink 目录（含 .py 后缀链接）不应进入列表或导致崩溃
    const root = personalRoot(admin())
    mkdirSync(join(root, 'notes'), { recursive: true })
    writeFileSync(join(root, 'notes', 'readme.md'), '# non-code\n')
    writeFileSync(join(root, 'jobs', 'ignored.txt'), 'not code\n')
    writeFileSync(join(root, 'scripts', 'ignored.json'), '{}\n')
    symlinkSync(join(root, 'jobs', 'zt.py'), join(root, 'jobs', 'link.py'))
    symlinkSync(join(root, 'jobs'), join(root, 'linked_jobs'), 'dir')

    const items = await listFiles(admin())
    const expectedOrder = ['jobs/UPPER.PY', 'jobs/sub/a.mjs', 'jobs/zt.py', 'scripts/c.ts']
    expect(items.map((i: any) => i.path)).toEqual(expectedOrder)
    for (const excluded of ['notes/readme.md', 'jobs/ignored.txt', 'scripts/ignored.json', 'jobs/link.py', 'linked_jobs/zt.py']) {
      expect(items.map((i: any) => i.path), `列表不应包含 ${excluded}`).not.toContain(excluded)
    }
    for (const item of items) {
      expect(Object.keys(item).sort(), '列表项仅 path/bytes/modifiedAt 三键（无 content/sha）').toEqual(['bytes', 'modifiedAt', 'path'])
      expect(Number.isInteger(item.bytes)).toBe(true)
      expect(item.bytes).toBeGreaterThan(0)
      expect(typeof item.modifiedAt).toBe('string')
      expect(Number.isNaN(Date.parse(item.modifiedAt)), `modifiedAt 应可解析 ISO：${item.modifiedAt}`).toBe(false)
      expect(item.content).toBeUndefined()
      expect(item.sha256).toBeUndefined()
      expect(item.sha).toBeUndefined()
    }
    const byPath = Object.fromEntries(items.map((i: any) => [i.path, i]))
    expect(byPath['jobs/zt.py'].bytes, 'bytes 为 UTF-8 字节数（含中文）').toBe(Buffer.byteLength(contentA, 'utf8'))
    expect(byPath['jobs/sub/a.mjs'].bytes).toBe(Buffer.byteLength(contentB, 'utf8'))
    expect(byPath['scripts/c.ts'].bytes).toBe(Buffer.byteLength(contentC, 'utf8'))
    expect(byPath['jobs/UPPER.PY'].bytes).toBe(Buffer.byteLength(contentUpper, 'utf8'))

    // 修改文件：带旧 sha 覆盖后 bytes 与 modifiedAt 更新、排序不变
    const before = byPath['jobs/zt.py']
    const newContent = "print('修改后的内容')\nprint('more')\n"
    await new Promise((r) => setTimeout(r, 15))
    await putAsset(admin(), 'jobs/zt.py', newContent, sha256(contentA))
    const afterItems = await listFiles(admin())
    expect(afterItems.map((i: any) => i.path)).toEqual(expectedOrder)
    const after = afterItems.find((i: any) => i.path === 'jobs/zt.py')
    expect(after.bytes).toBe(Buffer.byteLength(newContent, 'utf8'))
    expect(after.bytes).not.toBe(before.bytes)
    expect(Date.parse(after.modifiedAt)).toBeGreaterThanOrEqual(Date.parse(before.modifiedAt))

    // 非代码扩展名 PUT 拒绝且不进入列表
    const bad = await admin().put(API, { path: 'notes/new.md', content: '# doc', expectedSha256: null })
    expect(bad.status, `非代码扩展名 PUT 应拒绝：${describeResponse(bad)}`).toBe(422)
    expect(bad.body.error.code).toBe('asset_unsupported_type')
    expect((await listFiles(admin())).map((i: any) => i.path)).toEqual(expectedOrder)

    // DELETE 边界：缺 path 400 invalid_request；非法路径/symlink 400 invalid_asset_path；不支持扩展名 422；不存在 404 asset_not_found
    expectErr(await admin().delete(API), 400, 'invalid_request', 'DELETE 缺 path')
    expectErr(await deleteAsset(admin(), '../escape.py'), 400, 'invalid_asset_path', 'DELETE 路径穿越')
    expectErr(await deleteAsset(admin(), 'jobs\\evil.py'), 400, 'invalid_asset_path', 'DELETE 反斜杠')
    expectErr(await deleteAsset(admin(), 'notes/readme.md'), 422, 'asset_unsupported_type', 'DELETE 非代码扩展名')
    expectErr(await deleteAsset(admin(), 'jobs/does_not_exist.py'), 404, 'asset_not_found', 'DELETE 不存在')
    // symlink 文件：400 invalid_asset_path，不删链接/目标，目标仍可读
    expectErr(await deleteAsset(admin(), 'jobs/link.py'), 400, 'invalid_asset_path', 'DELETE symlink 文件')
    expect((await getAsset(admin(), 'jobs/zt.py')).status, 'symlink 目标文件仍可读').toBe(200)
    // symlink 目录内路径：400 invalid_asset_path，不删外部/目标目录文件
    expectErr(await deleteAsset(admin(), 'linked_jobs/zt.py'), 400, 'invalid_asset_path', 'DELETE 经 symlink 目录')
    expect((await getAsset(admin(), 'jobs/zt.py')).status).toBe(200)

    // 成功删除：204 无 body；GET 404；列表移除；写 asset.delete 审计（actor/target/details{path}）
    const beforeDeleteAudits = (await readAudits()).filter((a) => a.action === 'asset.delete' && a.target === 'jobs/UPPER.PY').length
    const del = await deleteAsset(admin(), 'jobs/UPPER.PY')
    expect(del.status, `DELETE 正常文件：${describeResponse(del)}`).toBe(204)
    expect(del.text, 'DELETE 204 应为空 body').toBe('')
    expectErr(await getAsset(admin(), 'jobs/UPPER.PY'), 404, 'asset_not_found', '删除后 GET')
    expect((await listFiles(admin())).map((i: any) => i.path)).toEqual(['jobs/sub/a.mjs', 'jobs/zt.py', 'scripts/c.ts'])
    const audits = (await readAudits()).filter((a) => a.action === 'asset.delete' && a.target === 'jobs/UPPER.PY')
    expect(audits.length, '成功 DELETE 应新增一条 asset.delete 审计').toBe(beforeDeleteAudits + 1)
    const lastDelete = audits.at(-1)
    expect(lastDelete.actor).toBe(admin().user!.username)
    expect(lastDelete.details).toEqual({ path: 'jobs/UPPER.PY' })
    expect(typeof lastDelete.ip).toBe('string')
    // 失败 DELETE 不审计
    const failedBefore = (await readAudits()).filter((a) => a.action === 'asset.delete').length
    await deleteAsset(admin(), 'jobs/never_existed.py')
    expect((await readAudits()).filter((a) => a.action === 'asset.delete').length).toBe(failedBefore)
  }, 30_000)

  it('权限与跨用户隔离：匿名 401；editor/viewer/operator/admin 均可自有 CRUD（cap read）；同逻辑路径各自独立；跨用户 GET/DELETE 404 asset_not_found 且不泄漏/不改；admin 也不能读/改/删他人；带他人 sha PUT 409 不覆盖；cookie DELETE 缺/错 CSRF 403；Bearer 免 CSRF', async () => {
    const accounts: Array<[string, TestAccount]> = [
      ['admin', { id: admin().user!.id, username: admin().user!.username, password: '', role: 'admin', client: admin() }],
      ['editor', editor],
      ['viewer', viewer],
      ['operator', operator],
    ]
    const shared = 'jobs/shared_108.py'
    const secretContents: Record<string, string> = {}
    for (const [role, acct] of accounts) {
      const content = `def run(params):\n    return {"owner": "${role}", "marker": "SECRET_${role.toUpperCase()}_108"}\n`
      secretContents[role] = content
      expect((await putAsset(acct.client, shared, content)).created, `${role} 创建自己的 ${shared}`).toBe(true)
      expect((await getAsset(acct.client, shared)).body.content, `${role} 读取自己的 ${shared}`).toBe(content)
      expect((await listFiles(acct.client)).map((i: any) => i.path), `${role} 列表含自己的 ${shared}`).toContain(shared)
    }
    // 各自 unique 文件只出现在各自列表
    const uniques: Record<string, string> = {}
    for (const [role, acct] of accounts) {
      const p = `jobs/only_${role}_108.py`
      uniques[role] = p
      await putAsset(acct.client, p, `def run(params):\n    return {"only": "${role}", "secret": "ONLY_${role.toUpperCase()}_108"}\n`)
    }
    for (const [role, acct] of accounts) {
      const paths = (await listFiles(acct.client)).map((i: any) => i.path)
      expect(paths, `${role} 列表应含自己的 unique`).toContain(uniques[role])
      for (const [other, otherPath] of Object.entries(uniques)) {
        if (other !== role) expect(paths, `${role} 列表不应含 ${other} 的文件`).not.toContain(otherPath)
      }
    }
    // 跨用户 GET：404 asset_not_found，不泄漏内容；admin 也不能读 viewer/editor 的文件
    for (const [viewerRole, acct] of accounts) {
      for (const [targetRole, targetPath] of Object.entries(uniques)) {
        if (targetRole === viewerRole) continue
        const res = await getAsset(acct.client, targetPath)
        expectErr(res, 404, 'asset_not_found', `${viewerRole} GET ${targetRole} 文件`)
        expect(res.text, '错误响应不得泄漏他人内容/marker').not.toContain(`ONLY_${targetRole.toUpperCase()}_108`)
      }
    }
    // 路径技巧 users/<other>/... 也只在自己根解析：admin 访问 viewer 前缀路径 404
    const viewerFileAbs = join(personalRoot(viewer.client), 'jobs', 'only_viewer_108.py')
    const trickPath = `users/${viewer.id}/jobs/only_viewer_108.py`
    expectErr(await getAsset(admin(), trickPath), 404, 'asset_not_found', 'admin 经 users/<other> 路径读 viewer 文件')
    expectErr(await getAsset(editor.client, trickPath), 404, 'asset_not_found', 'editor 经 users/<other> 路径读 viewer 文件')

    // 跨用户 PUT：带他人 sha 但自己无该文件 → 409 asset_conflict（missing），不覆盖他人
    const viewerContent = secretContents['viewer']
    const viewerHash = sha256(viewerContent)
    const adminConflict = await admin().put(API, { path: shared, content: 'def run(params):\n    return {"owner": "admin-hacked"}\n', expectedSha256: viewerHash })
    expectErr(adminConflict, 409, 'asset_conflict', 'admin 带 viewer sha 覆盖 shared（自己无文件）')
    expect(adminConflict.body.error.details?.reason ?? adminConflict.body.error.details, '冲突应含 reason 指示（缺失/不匹配）').toMatch(/missing|sha_mismatch/)
    expect((await getAsset(viewer.client, shared)).body.content, 'viewer 文件不被 admin 覆盖').toBe(viewerContent)
    // admin 已拥有自己的 shared（初始 loop 创建，内容 role=admin）；用自己当前 sha 可更新自己的独立版本，不影响 viewer
    const adminInitial = secretContents['admin']
    expect((await getAsset(admin(), shared)).body.content).toBe(adminInitial)
    const adminOwn = 'def run(params):\n    return {"owner": "admin-own", "marker": "SECRET_ADMIN_OWN"}\n'
    const adminUpdated = expectOkUpdate(await admin().put(API, { path: shared, content: adminOwn, expectedSha256: sha256(adminInitial) }), 'admin 更新自己的 shared')
    expect(adminUpdated.created).toBe(false)
    expect((await getAsset(admin(), shared)).body.content).toBe(adminOwn)
    expect((await getAsset(viewer.client, shared)).body.content).toBe(viewerContent)
    const viewerSharedAbs = join(personalRoot(viewer.client), 'jobs', 'shared_108.py')
    expect(readFileSync(viewerSharedAbs, 'utf8')).toBe(viewerContent)

    // 跨用户 DELETE：admin 不能删除 viewer/editor 的 unique 文件；同逻辑路径只删自己的，他人保留
    for (const [targetRole, targetPath] of Object.entries(uniques)) {
      if (targetRole === 'admin') continue
      expectErr(await deleteAsset(admin(), targetPath), 404, 'asset_not_found', `admin DELETE ${targetRole} 文件`)
      expect((await getAsset((accounts.find(([r]) => r === targetRole)![1]).client, targetPath)).status, `${targetRole} 文件仍在`).toBe(200)
    }
    // viewer 可自己删除；删除后 admin/editor 仍不受影响
    const viewerDel = await deleteAsset(viewer.client, shared)
    expect(viewerDel.status, `viewer DELETE 自己的 ${shared}：${describeResponse(viewerDel)}`).toBe(204)
    expectErr(await getAsset(viewer.client, shared), 404, 'asset_not_found', 'viewer 删除后 GET')
    expect((await getAsset(admin(), shared)).body.content).toBe(adminOwn)
    expect((await getAsset(editor.client, shared)).body.content).toBe(secretContents['editor'])

    // 匿名：GET/PUT/DELETE/列表全 401
    const anon = admin().anonymous()
    expectErr(await getAsset(anon, shared), 401, 'unauthenticated', '匿名 GET')
    expectErr(await anon.put(API, { path: 'jobs/anon_108.py', content: 'x\n', expectedSha256: null }), 401, 'unauthenticated', '匿名 PUT')
    expectErr(await deleteAsset(anon, 'jobs/only_admin_108.py'), 401, 'unauthenticated', '匿名 DELETE')
    expectErr(await anon.get(LIST_PATH), 401, 'unauthenticated', '匿名 list')

    // cookie DELETE/PUT 缺/错 CSRF → 403 且不改；正确 CSRF → 204/200；Bearer 免 CSRF
    const csrfPath = 'jobs/csrf_108.py'
    await putAsset(viewer.client, csrfPath, 'def run(params):\n    return {"csrf": 1}\n')
    const noCsrf = await deleteAsset(viewer.client, csrfPath, { csrf: false })
    expect(noCsrf.status, `DELETE 缺 CSRF：${describeResponse(noCsrf)}`).toBe(403)
    expect(errorShapeOk(noCsrf.body)).toBe(true)
    expect((await getAsset(viewer.client, csrfPath)).status, '缺 CSRF 删除失败文件仍在').toBe(200)
    const badCsrf = await deleteAsset(viewer.client, csrfPath, { csrf: 'wrong-token' })
    expect(badCsrf.status).toBe(403)
    expect((await getAsset(viewer.client, csrfPath)).status).toBe(200)
    const goodCsrf = await deleteAsset(viewer.client, csrfPath)
    expect(goodCsrf.status, `DELETE 正确 CSRF：${describeResponse(goodCsrf)}`).toBe(204)
    expectErr(await getAsset(viewer.client, csrfPath), 404, 'asset_not_found', '正确 CSRF 删除后')

    // Bearer 免 CSRF：editor bearer 创建 + 删除
    const bearerPath = 'jobs/bearer_108.py'
    expect((await putAsset(editorBearer, bearerPath, 'def run(params):\n    return {"bearer": true}\n')).created).toBe(true)
    const bearerDel = await deleteAsset(editorBearer, bearerPath)
    expect(bearerDel.status, `Bearer DELETE 免 CSRF：${describeResponse(bearerDel)}`).toBe(204)
    expectErr(await getAsset(editorBearer, bearerPath), 404, 'asset_not_found', 'Bearer 删除后')

    // operator 也可自有 CRUD（cap read）
    const opPath = 'jobs/operator_108.py'
    expect((await putAsset(operator.client, opPath, 'def run(params):\n    return {"op": true}\n')).created).toBe(true)
    expect((await getAsset(operator.client, opPath)).status).toBe(200)
    expect((await listFiles(operator.client)).map((i: any) => i.path)).toContain(opPath)
    expect((await deleteAsset(operator.client, opPath)).status).toBe(204)
    expectErr(await getAsset(operator.client, opPath), 404, 'asset_not_found', 'operator 删除后')
  }, 40_000)

  it('组件/插件门控：api:assets 禁用（先停依赖组件 web:files 与 jobs web:job-editor）→ admin/viewer 的 GET/PUT/list/DELETE 均 404；恢复后数据仍在；assets 插件按依赖链停用 → 404；恢复后仍在', async () => {
    const p = 'jobs/gate_108.py'
    await putAsset(admin(), p, 'def run(params):\n    return {"gate": true}\n')
    let jobEditorDisabled = false
    let filesWebDisabled = false
    let assetsComponentDisabled = false
    let assetsPluginDisabled = false
    try {
      // web:files 启用时 api:assets 被 web:files + web:job-editor 依赖（顺序按 plugin→component）
      const blocked = await admin().post('/api/plugins/components/disable', { name: ASSETS, component: 'api:assets' })
      expectErr(blocked, 409, 'plugin.component_required_by', 'web:files 启用时 api:assets 被阻止')
      expect(blocked.body.error.details.dependents).toEqual([
        { plugin: ASSETS, component: 'web:files' },
        { plugin: JOBS, component: 'web:job-editor' },
      ])

      expect((await admin().post('/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      jobEditorDisabled = true
      expect((await admin().post('/api/plugins/components/disable', { name: ASSETS, component: 'web:files' })).status).toBe(200)
      filesWebDisabled = true
      expect((await admin().post('/api/plugins/components/disable', { name: ASSETS, component: 'api:assets' })).status).toBe(200)
      assetsComponentDisabled = true

      for (const [label, client] of [['admin', admin()], ['viewer', viewer.client]] as const) {
        expectErr(await client.get(LIST_PATH), 404, 'not_found', `${label} list api:assets 禁用`)
        expectErr(await getAsset(client, p), 404, 'not_found', `${label} GET api:assets 禁用`)
        expectErr(await client.put(API, { path: `${p}.x.py`, content: 'x\n', expectedSha256: null }), 404, 'not_found', `${label} PUT api:assets 禁用`)
        expectErr(await deleteAsset(client, p), 404, 'not_found', `${label} DELETE api:assets 禁用`)
      }
      // 恢复 api:assets → web:files → jobs web:job-editor；数据仍在
      expect((await admin().post('/api/plugins/components/enable', { name: ASSETS, component: 'api:assets' })).status).toBe(200)
      assetsComponentDisabled = false
      expect((await admin().post('/api/plugins/components/enable', { name: ASSETS, component: 'web:files' })).status).toBe(200)
      filesWebDisabled = false
      expect((await admin().post('/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      jobEditorDisabled = false
      expect((await getAsset(admin(), p)).status).toBe(200)

      // assets 插件停用（按依赖链先停 scheduler→backfill→runs→jobs）→ 404；恢复后文件仍在
      for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS, ASSETS]) {
        expect((await admin().post('/api/plugins/disable', { name })).status, `停用 ${name}`).toBe(200)
      }
      assetsPluginDisabled = true
      expectErr(await admin().get(LIST_PATH), 404, 'not_found', 'assets 插件停用后 list')
      expectErr(await getAsset(admin(), p), 404, 'not_found', 'assets 插件停用后 GET')
      expectErr(await deleteAsset(admin(), p), 404, 'not_found', 'assets 插件停用后 DELETE')
      for (const name of [ASSETS, JOBS, RUNS, BACKFILL, SCHEDULER]) {
        expect((await admin().post('/api/plugins/enable', { name })).status, `启用 ${name}`).toBe(200)
      }
      assetsPluginDisabled = false
      expect((await listFiles(admin())).map((i: any) => i.path)).toContain(p)
    } finally {
      if (assetsComponentDisabled) {
        try { await admin().post('/api/plugins/components/enable', { name: ASSETS, component: 'api:assets' }) } catch { /* ignore */ }
      }
      if (filesWebDisabled) {
        try { await admin().post('/api/plugins/components/enable', { name: ASSETS, component: 'web:files' }) } catch { /* ignore */ }
      }
      if (jobEditorDisabled) {
        try { await admin().post('/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' }) } catch { /* ignore */ }
      }
      if (assetsPluginDisabled) {
        for (const name of [ASSETS, JOBS, RUNS, BACKFILL, SCHEDULER]) {
          try { await admin().post('/api/plugins/enable', { name }) } catch { /* ignore */ }
        }
      }
    }
  }, 40_000)
})

function expectOkUpdate(res: any, label: string): any {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(200)
  return res.body
}

function expectErr(res: any, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}
