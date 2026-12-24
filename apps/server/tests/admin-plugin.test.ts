import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Admin-Plugin-Pass-2026!'
const ADMIN_PLUGIN = '@epscheduler/plugin-admin'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

interface Creds {
  token: string
  csrf: string
  cookie: string
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; csrfToken: string }
  const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
  const cookie = (setCookies ?? []).map((c) => c.split(';')[0]).join('; ')
  return { token: body.accessToken, csrf: body.csrfToken, cookie }
}

async function api(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed: any = undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed }
}

async function rawApi(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed: any = undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed }
}

function authHeaders(creds: Creds): Record<string, string> {
  return { authorization: `Bearer ${creds.token}` }
}

describe('built-in admin functional plugin: lifecycle, host routes and kernel shell', () => {
  const dataDir = tempDir('eps-admin-data-')
  let server: RunningServer
  let admin: Creds
  let viewer: Creds
  let editor: Creds
  let createdUserId = 0

  beforeAll(async () => {
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    admin = await login(server.url, 'admin', ADMIN_PASS)
    for (const [username, role] of [
      ['admin-viewer', 'viewer'],
      ['admin-editor', 'editor'],
    ] as const) {
      const res = await api(server.url, admin.token, 'POST', '/api/users', {
        username,
        displayName: username,
        password: 'Role-Pass-2026!',
        role,
      })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      if (username === 'admin-viewer') createdUserId = res.body.id
    }
    viewer = await login(server.url, 'admin-viewer', 'Role-Pass-2026!')
    editor = await login(server.url, 'admin-editor', 'Role-Pass-2026!')
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('lists admin as an in-memory built-in functional plugin with stable metadata and no DB rows', async () => {
    const res = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(res.status).toBe(200)
    const adminEntry = res.body.items.find((p: any) => p.name === ADMIN_PLUGIN)
    expect(adminEntry).toMatchObject({
      name: ADMIN_PLUGIN,
      version: '1.0.0',
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '系统管理',
      description: '用户管理与审计查询',
      source: null,
      permissions: [],
      nodes: [],
      builtin: true,
      canDisable: true,
      requires: [],
    })
    expect(Object.keys(adminEntry).sort()).toEqual([
      'activeVersion',
      'builtin',
      'canDisable',
      'components',
      'description',
      'displayName',
      'enabled',
      'error',
      'installedAt',
      'installedVersions',
      'name',
      'nodes',
      'permissions',
      'requires',
      'source',
      'status',
      'version',
    ])
    expect(Number.isNaN(Date.parse(adminEntry.installedAt))).toBe(false)
    // general stays read-only; existing kernel Cordis plugins are shown as builtin metadata entries.
    expect(res.body.items[0]).toMatchObject({ name: '@epscheduler/plugin-general', builtin: true, canDisable: false })
    expect(res.body.items.map((p: any) => p.name)).toEqual([
      '@epscheduler/plugin-general',
      '@epscheduler/plugin-nodes',
      '@epscheduler/plugin-assets',
      '@epscheduler/plugin-jobs',
      '@epscheduler/plugin-runs',
      '@epscheduler/plugin-backfill',
      '@epscheduler/plugin-alerts',
      '@epscheduler/plugin-scheduler',
      '@epscheduler/plugin-catalog',
      '@epscheduler/plugin-plugins',
      '@epscheduler/plugin-settings',
      '@epscheduler/plugin-admin',
    ])
    expect(adminEntry.components).toEqual([
      { id: 'api:audits', type: 'api', label: 'API audits', enabled: true, canDisable: true, requires: [] },
      { id: 'api:users', type: 'api', label: 'API users', enabled: true, canDisable: true, requires: [] },
    ])
    expect(res.body.items.find((p: any) => p.name === '@epscheduler/plugin-nodes')).toMatchObject({
      builtin: true,
      canDisable: false,
      enabled: true,
      status: 'active',
      version: '1.0.0',
      displayName: '节点注册表',
      permissions: [],
      nodes: [],
      source: null,
      error: null,
      requires: [],
    })
    // No builtin rows were written to the plugin store (neither plugins nor plugin_versions).
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
    expect(server.ctx.plugins.get(ADMIN_PLUGIN)).toMatchObject({ builtin: true, canDisable: true, enabled: true, status: 'active' })
  })

  it('serves users and audit APIs with the original RBAC, CSRF, validation and audit behaviour while enabled', async () => {
    // Anonymous → 401; viewer/editor → 403 forbidden; admin → 200.
    expect((await fetch(`${server.url}/api/users`)).status).toBe(401)
    for (const creds of [viewer, editor]) {
      const res = await api(server.url, creds.token, 'GET', '/api/users')
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('forbidden')
    }
    const listed = await api(server.url, admin.token, 'GET', '/api/users')
    expect(listed.status).toBe(200)
    expect(listed.body.items.some((u: any) => u.username === 'admin')).toBe(true)
    expect(listed.body.items.some((u: any) => u.username === 'admin-viewer')).toBe(true)

    // POST validation: non-object body and missing password are rejected like before; audit failures are not recorded.
    const badBody = await api(server.url, admin.token, 'POST', '/api/users', ['not', 'an', 'object'])
    expect(badBody.status).toBe(400)
    expect(badBody.body.error.code).toBe('invalid_request')

    // Cookie-authenticated writes require CSRF; Bearer is exempt.
    const noCsrf = await rawApi(server.url, 'POST', '/api/users', { cookie: admin.cookie }, {
      username: 'admin-csrf-user',
      displayName: 'CSRF User',
      password: 'Csrf-Pass-2026!',
      role: 'viewer',
    })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const wrongCsrf = await rawApi(server.url, 'POST', '/api/users', { cookie: admin.cookie, 'x-csrf-token': 'wrong' }, {
      username: 'admin-csrf-user',
      displayName: 'CSRF User',
      password: 'Csrf-Pass-2026!',
      role: 'viewer',
    })
    expect(wrongCsrf.status).toBe(403)
    expect(wrongCsrf.body.error.code).toBe('csrf_failed')
    const cookieCreated = await rawApi(server.url, 'POST', '/api/users', { cookie: admin.cookie, 'x-csrf-token': admin.csrf }, {
      username: 'admin-csrf-user',
      displayName: 'CSRF User',
      password: 'Csrf-Pass-2026!',
      role: 'viewer',
    })
    expect(cookieCreated.status, JSON.stringify(cookieCreated.body)).toBe(201)
    expect(cookieCreated.body).toMatchObject({ username: 'admin-csrf-user', displayName: 'CSRF User', role: 'viewer', active: true })
    expect(cookieCreated.body).not.toHaveProperty('passwordHash')
    expect(cookieCreated.body).not.toHaveProperty('password')

    // Bearer POST → 201 (no CSRF header needed), PATCH → 200, DELETE → 204.
    const created = await api(server.url, admin.token, 'POST', '/api/users', {
      username: 'admin-bearer-user',
      displayName: 'Bearer User',
      password: 'Bearer-Pass-2026!',
      role: 'viewer',
      active: true,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const patched = await api(server.url, admin.token, 'PATCH', `/api/users/${created.body.id}`, {
      displayName: 'Bearer User Updated',
      role: 'editor',
    })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body).toMatchObject({ id: created.body.id, displayName: 'Bearer User Updated', role: 'editor' })
    // Invalid id validation is preserved (400 invalid_request).
    const badId = await api(server.url, admin.token, 'PATCH', '/api/users/not-a-number', { displayName: 'x' })
    expect(badId.status).toBe(400)
    expect(badId.body.error.code).toBe('invalid_request')

    // Audit query route: admin-only, CSRF-free for GET, filtering/pagination preserved.
    expect((await fetch(`${server.url}/api/system/audits`)).status).toBe(401)
    expect((await api(server.url, viewer.token, 'GET', '/api/system/audits')).status).toBe(403)
    const audits = await api(server.url, admin.token, 'GET', '/api/system/audits?page=1&size=10')
    expect(audits.status).toBe(200)
    expect(audits.body).toMatchObject({ page: 1, size: 10 })
    expect(Array.isArray(audits.body.items)).toBe(true)
    const createAudit = audits.body.items.find((a: any) => a.action === 'user.create' && a.target === 'admin-bearer-user')
    expect(createAudit).toMatchObject({ actor: 'admin', action: 'user.create', target: 'admin-bearer-user' })
    expect(createAudit.details).toMatchObject({ userId: created.body.id, username: 'admin-bearer-user', role: 'viewer' })
    const updateAudit = audits.body.items.find((a: any) => a.action === 'user.update' && a.target === 'admin-bearer-user')
    expect(updateAudit).toBeTruthy()
    expect(updateAudit.details).toMatchObject({ userId: created.body.id, changed: ['displayName', 'role'] })
    // Cookie GET does not need CSRF.
    const cookieAudits = await rawApi(server.url, 'GET', '/api/system/audits', { cookie: admin.cookie })
    expect(cookieAudits.status).toBe(200)
    // Queries with invalid pagination still return 400 invalid_request.
    expect((await api(server.url, admin.token, 'GET', '/api/system/audits?page=0')).status).toBe(400)
    expect((await api(server.url, admin.token, 'GET', '/api/system/audits?action=user.create&actor=admin')).body.items.every((a: any) => a.action === 'user.create' && a.actor === 'admin')).toBe(true)

    // Delete via cookie without CSRF fails; with CSRF succeeds and records user.delete.
    const noCsrfDelete = await rawApi(server.url, 'DELETE', `/api/users/${created.body.id}`, { cookie: admin.cookie })
    expect(noCsrfDelete.status).toBe(403)
    expect(noCsrfDelete.body.error.code).toBe('csrf_failed')
    const deleted = await rawApi(server.url, 'DELETE', `/api/users/${created.body.id}`, { cookie: admin.cookie, 'x-csrf-token': admin.csrf })
    expect(deleted.status).toBe(204)
    expect(deleted.body).toBeUndefined()
    expect((await api(server.url, admin.token, 'GET', '/api/users')).body.items.some((u: any) => u.username === 'admin-bearer-user')).toBe(false)
    const afterDelete = await api(server.url, admin.token, 'GET', '/api/system/audits?action=user.delete&size=10')
    const deleteAudit = afterDelete.body.items.find((a: any) => a.target === 'admin-bearer-user')
    expect(deleteAudit).toMatchObject({ actor: 'admin', action: 'user.delete', target: 'admin-bearer-user' })
    expect(deleteAudit.details).toMatchObject({ userId: created.body.id, username: 'admin-bearer-user' })
    // The earlier viewer user remains.
    expect(createdUserId).toBeGreaterThan(0)
    expect((await api(server.url, admin.token, 'GET', '/api/users')).body.items.some((u: any) => u.id === createdUserId)).toBe(true)
  })

  it('disabling admin makes users/audits routes 404 immediately while kernel shell, jobs and plugins stay healthy', async () => {
    const disabled = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: ADMIN_PLUGIN })
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200)
    expect(disabled.body).toMatchObject({
      name: ADMIN_PLUGIN,
      version: '1.0.0',
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      enabled: false,
      status: 'disabled',
      error: null,
      builtin: true,
      canDisable: true,
    })
    // Plugin list is a kernel route: still readable, admin shows disabled so the plugin page can re-enable it.
    const list = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(list.status).toBe(200)
    expect(list.body.items.find((p: any) => p.name === ADMIN_PLUGIN)).toMatchObject({ enabled: false, status: 'disabled', canDisable: true, builtin: true })
    expect(list.body.items.find((p: any) => p.name === '@epscheduler/plugin-general')).toMatchObject({ enabled: true, status: 'active', canDisable: false })
    const settingsEntry = list.body.items.find((p: any) => p.name === '@epscheduler/plugin-settings')
    expect(settingsEntry).toMatchObject({ enabled: true, status: 'active', canDisable: false, displayName: '设置', requires: [] })
    expect(settingsEntry.components).toEqual([{ id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] }])
    // No DB records for builtins were created by disabling.
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])

    // Every admin host route is gone: 404 not_found for admin, other roles and anonymous (route lookup precedes auth).
    for (const [method, path, body] of [
      ['GET', '/api/users', undefined],
      ['POST', '/api/users', { username: 'x', password: 'y', role: 'viewer' }],
      ['PATCH', `/api/users/${createdUserId}`, { displayName: 'x' }],
      ['DELETE', `/api/users/${createdUserId}`, undefined],
      ['GET', '/api/system/audits', undefined],
    ] as const) {
      const authed = await api(server.url, admin.token, method, path, body)
      expect(authed.status, `admin ${method} ${path}`).toBe(404)
      expect(authed.body.error.code).toBe('not_found')
      const anon = await rawApi(server.url, method, path, {}, body)
      expect(anon.status, `anon ${method} ${path}`).toBe(404)
      expect(anon.body.error.code).toBe('not_found')
    }
    const viewerUsers = await api(server.url, viewer.token, 'GET', '/api/users')
    expect(viewerUsers.status).toBe(404)
    expect(viewerUsers.body.error.code).toBe('not_found')

    // Kernel shell stays available: health, auth/me, system info/stats, extension UI/commands.
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
    const me = await api(server.url, admin.token, 'GET', '/api/auth/me')
    expect(me.status).toBe(200)
    expect(me.body.user.username).toBe('admin')
    expect(typeof me.body.csrfToken).toBe('string')
    const info = await api(server.url, viewer.token, 'GET', '/api/system/info')
    expect(info.status).toBe(200)
    for (const key of ['version', 'node', 'cordis', 'uptimeSeconds', 'plugins', 'nodes']) expect(info.body).toHaveProperty(key)
    // general/nodes/assets/jobs/runs/backfill/alerts/scheduler/catalog/plugins/settings stay active while admin is disabled
    expect(info.body.plugins).toBe(11)
    const statsAdmin = await api(server.url, admin.token, 'GET', '/api/system/stats')
    expect(statsAdmin.status).toBe(200)
    expect(statsAdmin.body).toMatchObject({ jobs: 0, enabledJobs: 0, runs: 0, plugins: 0 })
    expect(typeof statsAdmin.body.users).toBe('number')
    const statsViewer = await api(server.url, viewer.token, 'GET', '/api/system/stats')
    expect(statsViewer.status).toBe(200)
    expect(statsViewer.body).not.toHaveProperty('users')
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/ui')).status).toBe(200)
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/commands')).status).toBe(200)

    // Jobs/nodes/plugins routes keep working with admin disabled.
    expect((await api(server.url, viewer.token, 'GET', '/api/jobs')).status).toBe(200)
    expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)
    expect((await api(server.url, admin.token, 'GET', '/api/plugins')).status).toBe(200)
    const createdJob = await api(server.url, editor.token, 'POST', '/api/jobs', { code: 'admin-disabled-job', name: 'Job while admin disabled' })
    expect(createdJob.status, JSON.stringify(createdJob.body)).toBe(201)
    expect((await api(server.url, editor.token, 'GET', '/api/jobs')).body.items.some((j: any) => j.code === 'admin-disabled-job')).toBe(true)

    // Builtins: general/metadata remain readonly; admin rollback/remove are still readonly; same-name install reserved.
    for (const name of ['@epscheduler/plugin-general', '@epscheduler/plugin-nodes', '@epscheduler/plugin-plugins']) {
      for (const action of ['enable', 'disable', 'rollback', 'remove']) {
        const res = await api(server.url, admin.token, 'POST', `/api/plugins/${action}`, { name, version: '1.0.0' })
        expect(res.status, `${action} ${name}`).toBe(409)
        expect(res.body.error.code).toBe('plugin.builtin_readonly')
        expect(res.body.error.message).toBe('内置插件不能启用、停用、切换版本或卸载')
      }
    }
    for (const action of ['rollback', 'remove']) {
      const res = await api(server.url, admin.token, 'POST', `/api/plugins/${action}`, { name: ADMIN_PLUGIN, version: '0.0.0' })
      expect(res.status, `${action} ${ADMIN_PLUGIN}`).toBe(409)
      expect(res.body.error.code).toBe('plugin.builtin_readonly')
    }
    // Lifecycle audit entry recorded for the disable action.
    expect(server.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM audits WHERE action = 'plugin.disable' AND target = ?", [ADMIN_PLUGIN])!.c).toBeGreaterThanOrEqual(1)
  })

  it('re-enabling admin restores the routes with existing sessions, data and CSRF/RBAC/audit behaviour', async () => {
    const enabled = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: ADMIN_PLUGIN })
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
    expect(enabled.body).toMatchObject({ name: ADMIN_PLUGIN, enabled: true, status: 'active', builtin: true, canDisable: true, error: null })
    const list = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(list.body.items.find((p: any) => p.name === ADMIN_PLUGIN)).toMatchObject({ enabled: true, status: 'active' })
    // Existing users and sessions did not get lost during the disable/enable cycle.
    const users = await api(server.url, admin.token, 'GET', '/api/users')
    expect(users.status).toBe(200)
    expect(users.body.items.some((u: any) => u.username === 'admin-viewer')).toBe(true)
    const viaOldViewerSession = await api(server.url, viewer.token, 'GET', '/api/auth/me')
    expect(viaOldViewerSession.status).toBe(200)
    expect(viaOldViewerSession.body.user.username).toBe('admin-viewer')
    expect((await api(server.url, viewer.token, 'GET', '/api/users')).status).toBe(403)
    // Cookie write CSRF enforcement is restored too.
    const noCsrf = await rawApi(server.url, 'POST', '/api/users', { cookie: admin.cookie }, {
      username: 'admin-after-enable',
      displayName: 'After Enable',
      password: 'After-Pass-2026!',
      role: 'viewer',
    })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const withCsrf = await rawApi(server.url, 'POST', '/api/users', { cookie: admin.cookie, 'x-csrf-token': admin.csrf }, {
      username: 'admin-after-enable',
      displayName: 'After Enable',
      password: 'After-Pass-2026!',
      role: 'viewer',
    })
    expect(withCsrf.status, JSON.stringify(withCsrf.body)).toBe(201)
    const audits = await api(server.url, admin.token, 'GET', '/api/system/audits?action=plugin.enable&size=10')
    expect(audits.status).toBe(200)
    expect(audits.body.items.some((a: any) => a.target === ADMIN_PLUGIN)).toBe(true)
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
  })

  it('rejects host-route registration from external owners and invalid host route definitions', async () => {
    const ext = server.ctx.extensions
    const external = { name: '@unit/plugin-external', version: '1.0.0', id: 'unit-external', dir: dataDir, dataDir, builtin: false }
    ext.claimOwner(external, false)
    let rejected: any
    try {
      ext.registerHostRoute(external, { method: 'GET', url: '/api/evil', capability: 'read', handler: () => ({ ok: true }) })
    } catch (err) {
      rejected = err
    }
    expect(rejected.status).toBe(422)
    expect(rejected.code).toBe('plugin.extension_invalid')
    expect(String(rejected.message)).toMatch(/built-in/i)
    // An external owner cannot self-promote by forging builtin:true on the same claimed name.
    let forged: any
    try {
      ext.registerHostRoute({ ...external, builtin: true }, { method: 'GET', url: '/api/evil', capability: 'read', handler: () => ({ ok: true }) })
    } catch (err) {
      forged = err
    }
    expect(forged.status).toBe(422)
    ext.clearOwner(external.name)
    // Direct builtin owner: invalid urls/methods/capabilities and duplicate host routes are rejected.
    const builtin = { name: '@unit/plugin-builtin', version: '1.0.0', id: 'unit-builtin', dir: dataDir, dataDir, builtin: true }
    for (const route of [
      { url: '/users', handler: () => null },
      { url: '/api/users/*', handler: () => null },
      { url: '/api/users', method: 'HEAD', handler: () => null },
      { url: '/api/users', capability: 'root', handler: () => null },
      { url: '/api/users', handler: 'nope' },
    ]) {
      expect(() => ext.registerHostRoute(builtin, route as any)).toThrow()
    }
    expect(() => ext.registerHostRoute(builtin, { method: 'GET', url: '/api/unit/thing', handler: () => null })).not.toThrow()
    expect(() => ext.registerHostRoute(builtin, { method: 'GET', url: '/api/unit/thing', capability: 'read', handler: () => null })).toThrow(/already registered/)
    expect(ext.matchHostRoute('GET', '/api/unit/thing')?.params).toEqual({})
    ext.clearOwner(builtin.name)
    expect(ext.matchHostRoute('GET', '/api/unit/thing')).toBeUndefined()
  })
})

describe('builtin enable state persists across restarts without writing plugin store rows', () => {
  it('restores admin disabled after restart and can be re-enabled without builtin plugins/plugin_versions rows', async () => {
    const dataDir = tempDir('eps-admin-restart-')
    const opts = {
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    }
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await startServer(opts)
      const admin = await login(first.url, 'admin', ADMIN_PASS)
      const disabled = await api(first.url, admin.token, 'POST', '/api/plugins/disable', { name: ADMIN_PLUGIN })
      expect(disabled.status).toBe(200)
      expect(disabled.body).toMatchObject({ enabled: false, status: 'disabled' })
      expect(first.ctx.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM plugins WHERE name = ?", [ADMIN_PLUGIN])!.c).toBe(0)
      await first.close()
      first = undefined

      second = await startServer(opts)
      const admin2 = await login(second.url, 'admin', ADMIN_PASS)
      const list = await api(second.url, admin2.token, 'GET', '/api/plugins')
      expect(list.body.items.find((p: any) => p.name === ADMIN_PLUGIN)).toMatchObject({ enabled: false, status: 'disabled', builtin: true, canDisable: true })
      expect((await api(second.url, admin2.token, 'GET', '/api/users')).status).toBe(404)
      expect((await api(second.url, admin2.token, 'GET', '/api/system/audits')).status).toBe(404)
      expect(second.ctx.db.all('SELECT name FROM plugins')).toEqual([])
      expect(second.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
      expect(second.ctx.db.get<{ enabled: number }>('SELECT enabled FROM builtin_plugin_state WHERE name = ?', [ADMIN_PLUGIN])).toEqual({ enabled: 0 })
      const enabled = await api(second.url, admin2.token, 'POST', '/api/plugins/enable', { name: ADMIN_PLUGIN })
      expect(enabled.status).toBe(200)
      expect(enabled.body).toMatchObject({ enabled: true, status: 'active' })
      expect((await api(second.url, admin2.token, 'GET', '/api/users')).status).toBe(200)
      expect((await api(second.url, admin2.token, 'GET', '/api/users')).body.items.some((u: any) => u.username === 'admin')).toBe(true)
      expect(second.ctx.db.get<{ enabled: number }>('SELECT enabled FROM builtin_plugin_state WHERE name = ?', [ADMIN_PLUGIN])).toEqual({ enabled: 1 })
      expect(second.ctx.db.all('SELECT name FROM plugins')).toEqual([])
      expect(second.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 30_000)
})
