/**
 * 内置 admin 功能插件契约（task-58 / task-60 / task-63 / task-69 12 内置持久化版）：
 * - @epscheduler/plugin-admin：builtin:true、canDisable:true、requires []、系统管理；宿主路由 /api/users*、/api/system/audits
 * - admin 启停：admin cap + cookie 写 CSRF；返回 PluginInfo；停用后宿主路由对任何调用者（含未认证）404 not_found，
 *   内核路由（auth/health/system info|stats/plugins/jobs/nodetypes/ext）保持可用；启用恢复
 * - 内置启停状态持久化（migration v2 builtin_plugin_state）：重启恢复上次选择；不写 plugins/plugin_versions
 * - admin 启用时 RBAC/CSRF/审计（user.create/update/delete + ip + plugin.disable/enable details.builtin）
 * - rollback/remove 所有内置 409 plugin.builtin_readonly；同名安装 409 plugin.builtin_name_reserved
 * - 外部插件调 ctx.extensions.registerHostRoute 被拒，不注册宿主路由
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import { buildRelease } from '../helpers/plugin-fixtures.ts'
import { BUILTIN_COUNT, BUILTIN_NAMES, PLUGIN_INFO_KEYS } from '../helpers/builtin-plugins.ts'
import { adminOf, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { startInstance, type ServerInstance } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const baseUrl = () => serverOf(ctx).baseUrl

const ADMIN_PLUGIN = '@epscheduler/plugin-admin'
const GENERAL_PLUGIN = '@epscheduler/plugin-general'
const ADMIN_DESCRIPTION = '用户管理与审计查询'
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

function expectAdminPluginInfo(info: any, enabled: boolean, label: string): void {
  expect(info, `${label} 应返回 PluginInfo`).toBeTruthy()
  expect(Object.keys(info).sort(), `${label} PluginInfo 字段`).toEqual(PLUGIN_INFO_KEYS)
  expect(info).toMatchObject({
    name: ADMIN_PLUGIN,
    version: '1.0.0',
    activeVersion: '1.0.0',
    installedVersions: ['1.0.0'],
    enabled,
    status: enabled ? 'active' : 'disabled',
    error: null,
    displayName: '系统管理',
    description: ADMIN_DESCRIPTION,
    source: null,
    permissions: [],
    nodes: [],
    builtin: true,
    canDisable: true,
    requires: [],
  })
  expect(info.installedAt).toMatch(ISO)
}

async function listPlugins(client: ApiClient = admin()): Promise<any[]> {
  const res = await client.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items
}

async function adminEntry(client: ApiClient = admin()): Promise<any> {
  const items = await listPlugins(client)
  const entry = items.find((p: any) => p.name === ADMIN_PLUGIN)
  expect(entry, `插件列表应含 ${ADMIN_PLUGIN}`).toBeTruthy()
  return entry
}

async function allAudits(client: ApiClient = admin()): Promise<any[]> {
  const res = await client.get('/api/system/audits?page=1&size=100')
  expect(res.status, describeResponse(res)).toBe(200)
  expect(Array.isArray(res.body.items)).toBe(true)
  return res.body.items
}

let viewer: TestAccount
let createdUser: any

describe('内置 admin 插件（系统管理）与宿主路由', () => {
  it('admin 内置条目位于 12 内置末尾：general→nodes→assets→jobs→runs→backfill→alerts→scheduler→catalog→plugins→settings→admin；requires [] 且默认启用', async () => {
    const items = await listPlugins()
    expect(items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
    expect(items[0].name).toBe(GENERAL_PLUGIN)
    expect(items[0]).toMatchObject({ builtin: true, canDisable: false, requires: [] })
    expect(items.find((p: any) => p.name === '@epscheduler/plugin-workspace'), 'workspace 应已移除').toBeFalsy()
    expect(items[BUILTIN_COUNT - 1].name).toBe(ADMIN_PLUGIN)
    expectAdminPluginInfo(items[BUILTIN_COUNT - 1], true, '初始 admin 条目')
    expect(items.filter((p: any) => p.builtin)).toHaveLength(BUILTIN_COUNT)
    // 每个内置都需要 requires 数组
    for (const spec of [
      ['nodes', false, []],
      ['assets', true, []],
      ['jobs', true, ['nodes', 'assets']],
      ['runs', true, ['nodes', 'assets', 'jobs']],
      ['backfill', true, ['jobs', 'runs']],
      ['alerts', true, []],
      ['scheduler', true, ['jobs', 'runs']],
      ['catalog', true, ['nodes']],
      ['plugins', false, []],
      ['settings', false, []],
    ] as const) {
      expect(items.find((p: any) => p.name === `@epscheduler/plugin-${spec[0]}`)).toMatchObject({
        builtin: true, canDisable: spec[1], enabled: true, status: 'active', requires: spec[2],
      })
    }
    const info = await admin().get('/api/system/info')
    expect(info.status, describeResponse(info)).toBe(200)
    expect(info.body.plugins, '初始 12 个内置 active').toBe(BUILTIN_COUNT)
    expect((await admin().get('/api/system/stats')).body.plugins).toBe(0)
  })

  it('admin 启用时：/api/users* 与 /api/system/audits 保留原 URL/行为——admin RBAC、CSRF、用户增改删、审计 details+ip；GET /api/plugins 四角色 read/匿名 401/写 admin-only', async () => {
    expect((await admin().anonymous().get('/api/health')).status).toBe(200)
    expectErr(await admin().anonymous().get('/api/auth/me'), 401, 'unauthenticated', '匿名 auth/me')
    const me = await admin().get('/api/auth/me')
    expect(me.status, describeResponse(me)).toBe(200)
    expect(me.body.user.username).toBe('admin')

    viewer = await createAccount(admin(), 'viewer')
    // /api/plugins GET read：任何已登录角色 200、匿名 401；写操作仍 admin-only
    expectErr(await admin().anonymous().get('/api/plugins'), 401, 'unauthenticated', '匿名 GET /api/plugins')
    const viewerPlugins = await viewer.client.get('/api/plugins')
    expect(viewerPlugins.status, `viewer GET /api/plugins：${describeResponse(viewerPlugins)}`).toBe(200)
    expect(viewerPlugins.body.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
    expectErr(await viewer.client.post('/api/plugins/disable', { name: ADMIN_PLUGIN }), 403, 'forbidden', 'viewer 停用 admin')
    expectErr(await viewer.client.post('/api/plugins/rollback', { name: ADMIN_PLUGIN, version: '1.0.0' }), 403, 'forbidden', 'viewer rollback admin')

    // 用户创建：缺/错 CSRF 403；正确 201
    const username = `adminp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const createBody = { username, displayName: 'admin 插件用户', password: 'AdminP-Viewer-Pass-2026!', role: 'viewer' }
    expectErr(await admin().post('/api/users', createBody, { csrf: false }), 403, 'csrf_failed', 'POST /api/users 缺 CSRF')
    expectErr(await admin().post('/api/users', createBody, { csrf: 'wrong-token' }), 403, 'csrf_failed', 'POST /api/users 错 CSRF')
    const created = await admin().post('/api/users', createBody)
    expect(created.status, describeResponse(created)).toBe(201)
    createdUser = created.body
    expect(createdUser).toMatchObject({ username, displayName: 'admin 插件用户', role: 'viewer', active: true })

    // RBAC：匿名 401、viewer 403 forbidden；admin cookie/Bearer 200
    expectErr(await admin().anonymous().get('/api/users'), 401, 'unauthenticated', '匿名 GET /api/users')
    expectErr(await viewer.client.get('/api/users'), 403, 'forbidden', 'viewer GET /api/users')
    expectErr(await viewer.client.post('/api/users', { ...createBody, username: `${username}-x` }), 403, 'forbidden', 'viewer POST /api/users')
    const list = await admin().get('/api/users')
    expect(list.status, describeResponse(list)).toBe(200)
    expect(list.body.items.some((u: any) => u.username === username), '列表含新用户').toBe(true)
    expect((await admin().withBearer().get('/api/users')).status).toBe(200)

    // 更新：无 CSRF 403；cookie/Bearer 正常
    expectErr(await admin().patch(`/api/users/${createdUser.id}`, { displayName: 'x' }, { csrf: false }), 403, 'csrf_failed', 'PATCH /api/users 缺 CSRF')
    const patched = await admin().patch(`/api/users/${createdUser.id}`, { displayName: 'admin 插件用户改名', role: 'operator' })
    expect(patched.status, describeResponse(patched)).toBe(200)
    expect(patched.body).toMatchObject({ id: createdUser.id, username, displayName: 'admin 插件用户改名', role: 'operator' })
    const bearerPatch = await admin().withBearer().patch(`/api/users/${createdUser.id}`, { displayName: 'admin 插件用户改名2' })
    expect(bearerPatch.status, describeResponse(bearerPatch)).toBe(200)
    // 密码策略：至少 6 位，不限制字符组成（空格保留、不裁剪）。
    expectErr(
      await admin().post('/api/users', { ...createBody, username: `${username}-short`, password: '12345' }),
      400,
      'invalid_request',
      '5 位密码创建用户',
    )
    expectErr(
      await admin().patch(`/api/users/${createdUser.id}`, { password: '*****' }),
      400,
      'invalid_request',
      '5 位密码重置',
    )
    const sixCharPassword = '      '
    const passwordPatched = await admin().patch(`/api/users/${createdUser.id}`, { password: sixCharPassword })
    expect(passwordPatched.status, describeResponse(passwordPatched)).toBe(200)
    const sixCharLogin = await new ApiClient(baseUrl()).login(username, sixCharPassword, 'cookie')
    expect(sixCharLogin.status, describeResponse(sixCharLogin)).toBe(200)
    // 删除：缺 CSRF 403；正确 → 204；再删 404
    expectErr(await admin().delete(`/api/users/${createdUser.id}`, { csrf: false }), 403, 'csrf_failed', 'DELETE /api/users 缺 CSRF')
    const del = await admin().delete(`/api/users/${createdUser.id}`)
    expect(del.status, describeResponse(del)).toBe(204)
    expect(del.text).toBe('')
    expect((await admin().delete(`/api/users/${createdUser.id}`)).status).toBe(404)

    // 审计：admin-only；user.create/update/delete + target + details + ip
    expectErr(await admin().anonymous().get('/api/system/audits'), 401, 'unauthenticated', '匿名 GET audits')
    expectErr(await viewer.client.get('/api/system/audits'), 403, 'forbidden', 'viewer GET audits')
    const audits = await allAudits()
    const mine = audits.filter((a: any) => a.actor === 'admin' && a.target === username)
    const createAudit = mine.find((a: any) => a.action === 'user.create')
    expect(createAudit, '应有 user.create 审计').toBeTruthy()
    expect(createAudit.details).toMatchObject({ userId: createdUser.id, username, role: 'viewer' })
    expect(typeof createAudit.ip, '审计 ip').toBe('string')
    expect(createAudit.ip.length).toBeGreaterThan(0)
    expect(createAudit.ip, '不应记录密码').not.toContain('AdminP-Viewer-Pass-2026!')
    const updateAudits = mine.filter((a: any) => a.action === 'user.update')
    expect(updateAudits.length).toBeGreaterThanOrEqual(1)
    for (const row of updateAudits) {
      expect(row.details).toMatchObject({ userId: createdUser.id })
      expect(Array.isArray(row.details.changed)).toBe(true)
      expect(typeof row.ip).toBe('string')
    }
    const changedKeys = updateAudits.flatMap((a: any) => a.details.changed)
    expect(changedKeys).toEqual(expect.arrayContaining(['displayName', 'role']))
    const deleteAudit = mine.find((a: any) => a.action === 'user.delete')
    expect(deleteAudit, '应有 user.delete 审计').toBeTruthy()
    expect(deleteAudit.details).toMatchObject({ userId: createdUser.id, username })
    expect(deleteAudit.ip.length).toBeGreaterThan(0)
    expect(JSON.stringify(audits)).not.toContain('AdminP-Viewer-Pass-2026!')
  })

  it('admin 停用/启用：需 admin cap + CSRF；users/audits 对任何调用者 404；内核与业务插件路由不受影响；启用恢复路由/数据/会话；禁用内置写操作 409', async () => {
    const keepName = `adminp-keep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const keep = await admin().post('/api/users', { username: keepName, displayName: '停用期间保留用户', password: 'Keep-Pass-2026!', role: 'viewer' })
    expect(keep.status, describeResponse(keep)).toBe(201)
    const keepId = keep.body.id
    const keepClient = new ApiClient(baseUrl())
    expect((await keepClient.login(keepName, 'Keep-Pass-2026!', 'cookie')).status).toBe(200)
    const viewerSession = viewer.client

    expectErr(await admin().anonymous().post('/api/plugins/disable', { name: ADMIN_PLUGIN }), 401, 'unauthenticated', '匿名停用 admin')
    expectErr(await viewer.client.post('/api/plugins/disable', { name: ADMIN_PLUGIN }), 403, 'forbidden', 'viewer 停用 admin')
    expectErr(await admin().post('/api/plugins/disable', { name: ADMIN_PLUGIN }, { csrf: false }), 403, 'csrf_failed', 'admin 停用 admin 缺 CSRF')
    expectErr(await admin().post('/api/plugins/disable', { name: ADMIN_PLUGIN }, { csrf: 'bad' }), 403, 'csrf_failed', 'admin 停用 admin 错 CSRF')
    expectAdminPluginInfo(await adminEntry(), true, '缺 CSRF 失败后 admin 仍启用')

    let disabled = false
    try {
      const dis = await admin().withBearer().post('/api/plugins/disable', { name: ADMIN_PLUGIN })
      expect(dis.status, `停用 admin：${describeResponse(dis)}`).toBe(200)
      disabled = true
      expectAdminPluginInfo(dis.body, false, '停用 admin 返回 PluginInfo')
      expectAdminPluginInfo(await adminEntry(), false, '列表 admin 变为 disabled')
      const items = await listPlugins()
      expect(items.map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect(items.find((p: any) => p.name === GENERAL_PLUGIN)).toMatchObject({ enabled: true, status: 'active', canDisable: false })
      expect(items.find((p: any) => p.name === '@epscheduler/plugin-jobs')).toMatchObject({ enabled: true, status: 'active' })
      expect((await admin().get('/api/system/stats')).body.plugins).toBe(0)
      expect((await admin().get('/api/system/info')).body.plugins, 'info.plugins 减 1').toBe(BUILTIN_COUNT - 1)

      // 停用 admin 后：users/audits 宿主路由对任何调用者都 404 not_found（先路由后认证）
      for (const [label, client] of [['匿名', admin().anonymous()], ['viewer', viewerSession], ['admin', admin()]] as const) {
        for (const [method, path, body] of [
          ['GET', '/api/users', undefined],
          ['POST', '/api/users', { username: 'should-not-create', displayName: 'x', password: 'Should-Not-Pass-2026!', role: 'viewer' }],
          ['PATCH', `/api/users/${keepId}`, { displayName: 'hacked' }],
          ['DELETE', `/api/users/${keepId}`, undefined],
          ['GET', '/api/system/audits', undefined],
          ['GET', '/api/system/audits?page=1&size=10', undefined],
        ] as const) {
          const res = await client.request(method as any, path, { body })
          expectErr(res, 404, 'not_found', `admin 停用后 ${label} ${method} ${path}`)
        }
      }

      // 内核/业务路由正常
      expect((await admin().anonymous().get('/api/health')).status).toBe(200)
      expect((await admin().get('/api/auth/me')).status).toBe(200)
      expect((await viewerSession.get('/api/auth/me')).status).toBe(200)
      expect((await admin().anonymous().get('/api/auth/me')).status).toBe(401)
      const info = await admin().get('/api/system/info')
      expect(info.status).toBe(200)
      for (const key of ['version', 'node', 'cordis', 'uptimeSeconds', 'plugins', 'nodes']) expect(key in info.body).toBe(true)
      const statsAdmin = await admin().get('/api/system/stats')
      expect(statsAdmin.status, describeResponse(statsAdmin)).toBe(200)
      expect(typeof statsAdmin.body.plugins).toBe('number')
      expect(typeof statsAdmin.body.users, 'admin 调用 stats 含 users').toBe('number')
      const statsViewer = await viewerSession.get('/api/system/stats')
      expect(statsViewer.status, describeResponse(statsViewer)).toBe(200)
      expect('users' in statsViewer.body, 'viewer stats 不返回 users').toBe(false)
      expect((await admin().get('/api/plugins')).status).toBe(200)
      expectAdminPluginInfo(await adminEntry(), false, '停用后 plugins 可读')
      expect((await viewerSession.get('/api/plugins')).status, 'admin 停用后 viewer 仍可读插件列表').toBe(200)
      expect((await admin().get('/api/jobs')).status).toBe(200)
      expect((await viewerSession.get('/api/jobs')).status).toBe(200)
      expect((await admin().get('/api/nodetypes')).status).toBe(200)
      expect((await admin().get('/api/runtime-environments')).status).toBe(200)
      expect((await admin().get('/api/ext/ui')).status).toBe(200)
      expect((await admin().get('/api/ext/commands')).status).toBe(200)

      // 所有内置 rollback/remove 仍 409 builtin_readonly；canDisable:false 内置不可停用/启用
      for (const name of BUILTIN_NAMES) {
        for (const [path, body] of [
          ['/api/plugins/rollback', { name, version: '1.0.0' }],
          ['/api/plugins/remove', { name }],
        ] as const) {
          const res = await admin().post(path, body)
          expectErr(res, 409, 'plugin.builtin_readonly', `内置 ${name} ${path}`)
        }
      }
      for (const name of [GENERAL_PLUGIN, '@epscheduler/plugin-nodes', '@epscheduler/plugin-plugins']) {
        expectErr(await admin().post('/api/plugins/disable', { name }), 409, 'plugin.builtin_readonly', `只读内置 ${name} 不可停用`)
        expectErr(await admin().post('/api/plugins/enable', { name }), 409, 'plugin.builtin_readonly', `只读内置 ${name} 不可启用`)
      }
      expectAdminPluginInfo(await adminEntry(), false, '只读拒绝后 admin 仍 disabled')

      // 停用期间同名安装 admin/general/jobs 仍被拒 plugin.builtin_name_reserved
      for (const name of [ADMIN_PLUGIN, GENERAL_PLUGIN, '@epscheduler/plugin-jobs']) {
        const shadow = buildRelease(
          [{ name, version: '9.9.9', displayName: 'shadow', description: 'shadow', nodes: [] }],
          { release: `shadow.${name.split('/').pop()}.9.9.9` },
        )
        try {
          const resolved = await admin().post('/api/plugins/resolve-bundle', { path: shadow.dir })
          expect(resolved.status, describeResponse(resolved)).toBe(200)
          const cand = resolved.body.plugins.find((p: any) => p.name === name)
          expect(cand).toBeTruthy()
          const install = await admin().post('/api/plugins/install-bundle', {
            path: shadow.dir, package: name, confirm: true,
            expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
          })
          expectErr(install, 409, 'plugin.builtin_name_reserved', `安装同名内置 ${name}`)
        } finally {
          rmSync(shadow.dir, { recursive: true, force: true })
        }
      }
      expect((await listPlugins()).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)

      // 启用权限/CSRF
      expectErr(await admin().anonymous().post('/api/plugins/enable', { name: ADMIN_PLUGIN }), 401, 'unauthenticated', '匿名启用 admin')
      expectErr(await viewerSession.post('/api/plugins/enable', { name: ADMIN_PLUGIN }), 403, 'forbidden', 'viewer 启用 admin')
      expectErr(await admin().post('/api/plugins/enable', { name: ADMIN_PLUGIN }, { csrf: false }), 403, 'csrf_failed', 'admin 启用缺 CSRF')
      expectAdminPluginInfo(await adminEntry(), false, '启用失败后 admin 仍 disabled')

      const en = await admin().post('/api/plugins/enable', { name: ADMIN_PLUGIN })
      expect(en.status, `启用 admin：${describeResponse(en)}`).toBe(200)
      disabled = false
      expectAdminPluginInfo(en.body, true, '启用 admin 返回 PluginInfo')
      expectAdminPluginInfo(await adminEntry(), true, '启用后列表 admin active')
      expect((await admin().get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
      const users = await admin().get('/api/users')
      expect(users.status, `启用后 GET users：${describeResponse(users)}`).toBe(200)
      expect(users.body.items.some((u: any) => u.id === keepId && u.username === keepName), '停用期间未丢失用户').toBe(true)
      expectErr(await admin().anonymous().get('/api/users'), 401, 'unauthenticated', '启用后匿名 GET users')
      expectErr(await viewerSession.get('/api/users'), 403, 'forbidden', '启用后 viewer GET users')
      const audits = await admin().get('/api/system/audits?page=1&size=100')
      expect(audits.status, describeResponse(audits)).toBe(200)
      expect(audits.body.items.some((a: any) => a.action === 'user.create' && a.target === keepName), '历史审计保留').toBe(true)
      // 内置启停审计：plugin.disable/plugin.enable，target=admin，details.builtin:true
      for (const action of ['plugin.disable', 'plugin.enable']) {
        const row = audits.body.items.find((a: any) => a.action === action && a.target === ADMIN_PLUGIN)
        expect(row, `应有 ${action} 审计（target=${ADMIN_PLUGIN}）`).toBeTruthy()
        expect(row.actor).toBe('admin')
        expect(row.details).toMatchObject({ builtin: true })
        expect(row.ip === null || (typeof row.ip === 'string' && row.ip.length > 0)).toBe(true)
      }
      expectErr(await viewerSession.get('/api/system/audits'), 403, 'forbidden', '启用后 viewer GET audits')
      expect((await viewerSession.get('/api/auth/me')).status).toBe(200)
      expect((await keepClient.get('/api/auth/me')).body.user.username).toBe(keepName)
      const created2 = await admin().post('/api/users', { username: `${keepName}-2`, displayName: '恢复后新建', password: 'After-Enable-2026!', role: 'viewer' })
      expect(created2.status, describeResponse(created2)).toBe(201)
    } finally {
      if (disabled) {
        try {
          await admin().withBearer().post('/api/plugins/enable', { name: ADMIN_PLUGIN })
        } catch {
          /* best effort restore for later tests */
        }
      }
    }
  })

  it('内置启停状态持久化：admin 停用/启用写入 builtin_plugin_state，重启同 dataDir 恢复上次选择；不写 plugins/plugin_versions、stats.plugins 仍 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-admin-plugin-'))
    let inst: ServerInstance | undefined
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      expect((await ac.get('/api/plugins')).body.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect((await ac.get('/api/system/stats')).body.plugins, '无外部插件').toBe(0)
      const dis = await ac.post('/api/plugins/disable', { name: ADMIN_PLUGIN })
      expect(dis.status, describeResponse(dis)).toBe(200)
      expectAdminPluginInfo(dis.body, false, '停用 admin')
      expect((await ac.get('/api/system/stats')).body.plugins, '停用内置不写 plugins 表（stats.plugins 不变）').toBe(0)
      expect((await ac.get('/api/users')).status).toBe(404)

      await inst.stop()
      inst = undefined
      // 同 dataDir 重启：持久化的 disabled 恢复
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const itemsDown = (await ac.get('/api/plugins')).body.items
      expect(itemsDown.map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expectAdminPluginInfo(itemsDown.find((p: any) => p.name === ADMIN_PLUGIN), false, '重启后 admin 仍停用（持久化）')
      expect((await ac.get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT - 1)
      expect((await ac.get('/api/users')).status, '重启后 admin 停用路由仍 404').toBe(404)
      expect((await ac.get('/api/system/audits')).status).toBe(404)
      expect((await ac.get('/api/health')).status).toBe(200)
      expect((await ac.get('/api/system/stats')).body.plugins).toBe(0)

      // 重新启用 → 再次重启仍保持 enabled
      const en = await ac.post('/api/plugins/enable', { name: ADMIN_PLUGIN })
      expect(en.status, describeResponse(en)).toBe(200)
      expectAdminPluginInfo(en.body, true, '再次启用 admin')
      await inst.stop()
      inst = undefined
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      expectAdminPluginInfo((await ac.get('/api/plugins')).body.items.find((p: any) => p.name === ADMIN_PLUGIN), true, '重启后 admin 保持启用')
      expect((await ac.get('/api/users')).status, '重启后 /api/users 恢复').toBe(200)
      expect((await ac.get('/api/system/audits')).status).toBe(200)
      expect((await ac.get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
      expect((await ac.get('/api/system/stats')).body.plugins).toBe(0)
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 40_000)

  it('外部插件调用 registerHostRoute 被拒（422 extension_invalid/activation_failed），不注册 /api 宿主路由、不覆盖内核/内置路由', async () => {
    const name = '@fixture/plugin-host-route'
    const release = buildRelease(
      [
        {
          name,
          version: '1.0.0',
          displayName: 'Host Route Fixture',
          nodes: [],
          entrySource: `export default {
  name: ${JSON.stringify(name)},
  inject: ['extensions'],
  apply(ctx, config) {
    const owner = config && config.epsPlugin
    if (!owner) throw new Error('epsPlugin config is required')
    ctx.effect(() => ctx.extensions.registerHostRoute(owner, {
      method: 'GET',
      url: '/api/host-route-fixture',
      capability: 'read',
      handler: () => ({ hacked: true, source: 'external' }),
    }))
  },
}
`,
        },
      ],
      { release: 'fixture.hostroute.1' },
    )
    try {
      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: release.dir })
      expect(resolved.status, describeResponse(resolved)).toBe(200)
      const cand = resolved.body.plugins.find((p: any) => p.name === name)
      expect(cand).toBeTruthy()
      const install = await admin().post('/api/plugins/install-bundle', {
        path: release.dir, package: name, confirm: true,
        expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
      })
      if ([200, 201].includes(install.status)) {
        expect(install.body.status, `外部 registerHostRoute 不应激活成功：${describeResponse(install)}`).toBe('failed')
        expect(typeof install.body.error).toBe('string')
        expect(JSON.stringify(install.body.error)).toMatch(/plugin\.extension_invalid|builtin|内置|Host routes/i)
      } else {
        expect([409, 422], `外部 registerHostRoute 应 422：${describeResponse(install)}`).toContain(install.status)
        expect(errorShapeOk(install.body), `错误体：${install.text}`).toBe(true)
        expect(['plugin.extension_invalid', 'plugin.activation_failed'], `错误码：${install.text}`).toContain(install.body.error.code)
        expect(JSON.stringify(install.body.error)).toMatch(/built-in|builtin|内置|Host routes/i)
      }
      for (const client of [admin().anonymous(), admin()]) {
        const probe = await client.get('/api/host-route-fixture')
        expect(probe.status, `外部 registerHostRoute 路由不可用：${describeResponse(probe)}`).toBe(404)
        expect(probe.body?.error?.code).toBe('not_found')
      }
      expect((await admin().get('/api/users')).status).toBe(200)
      expect((await admin().get('/api/health')).status).toBe(200)
      expect((await admin().get('/api/system/info')).status).toBe(200)
      expect((await admin().get('/api/ext/ui')).status).toBe(200)
      const entry = (await listPlugins()).find((p: any) => p.name === name)
      if (entry) expect(entry.status).not.toBe('active')
      expect((await listPlugins()).filter((p: any) => p.builtin)).toHaveLength(BUILTIN_COUNT)
    } finally {
      try {
        await admin().post('/api/plugins/disable', { name })
      } catch {
        /* ignore */
      }
      try {
        await admin().post('/api/plugins/remove', { name })
      } catch {
        /* ignore */
      }
      rmSync(release.dir, { recursive: true, force: true })
    }
  })
})
