import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildBundleTgz, buildRelease, echoNode } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Builtin-Plugins-Pass-2026!'
const BUILTIN = '@epscheduler/plugin-general'
const BUILTIN_GENERAL_VERSION = '1.2.2'
const BUILTIN_DESCRIPTION = '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点'
const GENERAL_CODES = [
  'general.code',
  'general.command',
  'general.condition',
  'general.file_list',
  'general.file_read',
  'general.file_write',
  'general.foreach',
  'general.glue',
  'general.http_request',
  'general.job_call',
  'general.noop',
  'general.rows_transform',
  'general.script',
]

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
}

async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return { token: ((await res.json()) as { accessToken: string }).accessToken }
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

describe('built-in plugins: listing, metadata and read-only protection', () => {
  const dataDir = tempDir('eps-builtin-plugins-')
  let server: RunningServer
  let admin: Creds

  const start = async (dir = dataDir, loadGeneral?: boolean): Promise<RunningServer> =>
    startServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      ...(loadGeneral === undefined ? {} : { loadGeneral }),
      onLog: () => undefined,
    })

  const installBundle = async (release: ReturnType<typeof buildRelease>, packageName = release.plugins[0]!.spec.name) => {
    const resolved = await api(server.url, admin.token, 'POST', '/api/plugins/resolve-bundle', { path: release.dir })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    const candidate = resolved.body.plugins.find((p: any) => p.name === packageName)
    expect(candidate).toBeTruthy()
    return api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: release.dir,
      package: packageName,
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
    })
  }

  beforeAll(async () => {
    server = await start()
    admin = await login(server.url)
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('lists the built-in general plugin first with full metadata and no DB rows', async () => {
    const res = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(res.status).toBe(200)
    expect(res.body.items).toHaveLength(12)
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
    expect(res.body.items[0]).toMatchObject({ builtin: true, canDisable: false, requires: [] })
    expect(res.body.items[1]).toMatchObject({ name: '@epscheduler/plugin-nodes', builtin: true, canDisable: false, requires: [] })
    expect(res.body.items[7]).toMatchObject({ name: '@epscheduler/plugin-scheduler', requires: ['jobs', 'runs'] })
    expect(res.body.items[5]).toMatchObject({ name: '@epscheduler/plugin-backfill', requires: ['jobs', 'runs'] })
    expect(res.body.items[6]).toMatchObject({ name: '@epscheduler/plugin-alerts', requires: [] })
    expect(res.body.items[10]).toMatchObject({ name: '@epscheduler/plugin-settings', canDisable: false, requires: [], components: [{ id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] }] })
    const info = res.body.items[0]
    expect(info).toMatchObject({
      name: BUILTIN,
      version: BUILTIN_GENERAL_VERSION,
      activeVersion: BUILTIN_GENERAL_VERSION,
      installedVersions: [BUILTIN_GENERAL_VERSION],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '通用节点',
      description: BUILTIN_DESCRIPTION,
      source: null,
      permissions: ['subprocess', 'network'],
      builtin: true,
      canDisable: false,
    })
    expect(Number.isNaN(Date.parse(info.installedAt))).toBe(false)
    expect(Object.keys(info).sort()).toEqual([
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
    // Node catalog entries are derived from the loaded general nodes (codes + displayNames match /api/nodetypes).
    expect(info.nodes.map((n: any) => n.code).sort()).toEqual(GENERAL_CODES)
    const nodeTypes = await api(server.url, admin.token, 'GET', '/api/nodetypes')
    for (const node of info.nodes) {
      const registered = nodeTypes.body.items.find((n: any) => n.code === node.code)
      expect(registered, node.code).toBeTruthy()
      expect(node.displayName).toBe(registered.displayName)
    }

    // Built-ins are purely in-memory: no plugins/plugin_versions rows, even after repeated listing.
    await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
    expect(server.ctx.plugins.get(BUILTIN)).toMatchObject({ name: BUILTIN, builtin: true, canDisable: false, enabled: true, status: 'active' })
    expect(server.ctx.plugins.get('@nope/missing')).toBeUndefined()

    // Returned objects/arrays are defensive copies: mutating them cannot corrupt the registry.
    info.permissions.push('evil')
    info.nodes.push({ code: 'evil.node', displayName: 'Evil' })
    const again = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(again.body.items[0].permissions).toEqual(['subprocess', 'network'])
    expect(again.body.items[0].nodes.map((n: any) => n.code).sort()).toEqual(GENERAL_CODES)
  })

  it('rejects enable/disable/rollback/remove on the built-in plugin with 409 plugin.builtin_readonly and leaves it untouched', async () => {
    const before = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items
    for (const [action, body] of [
      ['enable', { name: BUILTIN }],
      ['disable', { name: BUILTIN }],
      ['rollback', { name: BUILTIN, version: BUILTIN_GENERAL_VERSION }],
      ['remove', { name: BUILTIN }],
    ] as const) {
      const res = await api(server.url, admin.token, 'POST', `/api/plugins/${action}`, body)
      expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(409)
      expect(res.body.error.code).toBe('plugin.builtin_readonly')
      expect(res.body.error.message).toBe('内置插件不能启用、停用、切换版本或卸载')
    }
    const after = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(after.body.items).toEqual(before)
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
    expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(200)
    expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.command')).status).toBe(200)
  })

  it('keeps external plugins fully operable and marks them builtin:false / canDisable:true after the built-in entry', async () => {
    const v1 = buildRelease(
      [{ name: '@builtin-test/ext', version: '1.0.0', nodes: [echoNode('bitext.echo', 'Builtin Test Echo')] }],
      { release: 'ext.1' },
    )
    const installed = await installBundle(v1)
    expect(installed.status, JSON.stringify(installed.body)).toBe(200)
    expect(installed.body).toMatchObject({ name: '@builtin-test/ext', version: '1.0.0', builtin: false, canDisable: true })

    const listed = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(listed.body.items.map((p: any) => p.name)).toEqual([
      BUILTIN,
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
      '@builtin-test/ext',
    ])
    expect(listed.body.items[0]).toMatchObject({ builtin: true, canDisable: false })
    expect(listed.body.items.at(-1)).toMatchObject({ name: '@builtin-test/ext', builtin: false, canDisable: true, enabled: true, status: 'active', activeVersion: '1.0.0' })

    // Registering a built-in with the same name as an installed external plugin is rejected.
    let reserved: any
    try {
      server.ctx.plugins.registerBuiltin({
        name: '@builtin-test/ext',
        version: '1.0.0',
        displayName: 'Ext Builtin',
        description: '',
        permissions: [],
        nodes: [],
      })
    } catch (err) {
      reserved = err
    }
    expect(reserved).toBeTruthy()
    expect(reserved.status).toBe(409)
    expect(reserved.code).toBe('plugin.builtin_name_reserved')

    // External plugins keep their normal lifecycle: install v2, rollback, disable/enable, remove.
    const v2 = buildRelease(
      [{ name: '@builtin-test/ext', version: '2.0.0', nodes: [echoNode('bitext.echo', 'Builtin Test Echo')] }],
      { release: 'ext.2' },
    )
    const installed2 = await installBundle(v2)
    expect(installed2.status, JSON.stringify(installed2.body)).toBe(200)
    expect(installed2.body).toMatchObject({ activeVersion: '1.0.0', installedVersions: ['1.0.0', '2.0.0'], builtin: false, canDisable: true })

    const rolled = await api(server.url, admin.token, 'POST', '/api/plugins/rollback', { name: '@builtin-test/ext', version: '2.0.0' })
    expect(rolled.status).toBe(200)
    expect(rolled.body.activeVersion).toBe('2.0.0')
    const disabled = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: '@builtin-test/ext' })
    expect(disabled.status).toBe(200)
    expect(disabled.body).toMatchObject({ enabled: false, status: 'disabled', builtin: false, canDisable: true })
    const enabled = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: '@builtin-test/ext' })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({ enabled: true, status: 'active', activeVersion: '2.0.0' })
    const removed = await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: '@builtin-test/ext' })
    expect(removed.status).toBe(204)
    expect((await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.map((p: any) => p.name)).toEqual([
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
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
  })

  it('rejects installing or uploading an external package with a built-in name (409 plugin.builtin_name_reserved)', async () => {
    const hijack = buildRelease([{ name: BUILTIN, version: '9.9.9', nodes: [] }], { release: 'hijack.1' })

    const resolved = await api(server.url, admin.token, 'POST', '/api/plugins/resolve-bundle', { path: hijack.dir })
    expect(resolved.status).toBe(200)
    expect(resolved.body.plugins.map((p: any) => p.name)).toContain(BUILTIN)
    const candidate = resolved.body.plugins.find((p: any) => p.name === BUILTIN)
    const install = await api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: hijack.dir,
      package: BUILTIN,
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
    })
    expect(install.status, JSON.stringify(install.body)).toBe(409)
    expect(install.body.error.code).toBe('plugin.builtin_name_reserved')

    // Upload path is rejected the same way.
    const tgz = buildBundleTgz(hijack)
    const uploadRes = await fetch(`${server.url}/api/plugins/resolve-upload?filename=hijack.tgz`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.token}`, 'content-type': 'application/gzip' },
      body: readFileSync(tgz),
    })
    expect(uploadRes.status, await uploadRes.clone().text()).toBe(200)
    const uploaded = (await uploadRes.json()) as any
    const uploadInstall = await api(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId: uploaded.uploadId,
      package: BUILTIN,
      confirm: true,
      expected: { commit: uploaded.release.commit, sha256: uploaded.plugins[0].sha256 },
    })
    expect(uploadInstall.status, JSON.stringify(uploadInstall.body)).toBe(409)
    expect(uploadInstall.body.error.code).toBe('plugin.builtin_name_reserved')

    // The built-in entry and node catalog are unchanged; nothing reserved was written to the DB.
    const list = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(list.body.items).toHaveLength(12)
    expect(list.body.items[0]).toMatchObject({ name: BUILTIN, version: BUILTIN_GENERAL_VERSION, builtin: true, canDisable: false, enabled: true, status: 'active' })
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
    expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
    expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(200)
  })

  it('validates registerBuiltin input, rejects duplicate built-in registration and allows enable/disable on custom canDisable built-ins', async () => {
    expect(() => server.ctx.plugins.registerBuiltin({} as any)).toThrow(/Invalid built-in plugin definition/)
    let duplicate: any
    try {
      server.ctx.plugins.registerBuiltin({
        name: BUILTIN,
        version: '1.0.0',
        displayName: 'Duplicate',
        description: '',
        permissions: [],
        nodes: [],
      })
    } catch (err) {
      duplicate = err
    }
    expect(duplicate.status).toBe(409)
    expect(duplicate.code).toBe('plugin.builtin_conflict')

    const extra = server.ctx.plugins.registerBuiltin({
      name: '@test/extra-builtin',
      version: '2.3.4',
      displayName: 'Extra Builtin',
      description: 'extra metadata',
      permissions: ['network'],
      nodes: [{ code: 'extra.node', displayName: 'Extra Node' }],
      canDisable: true,
    })
    expect(extra).toMatchObject({
      name: '@test/extra-builtin',
      version: '2.3.4',
      activeVersion: '2.3.4',
      installedVersions: ['2.3.4'],
      enabled: true,
      status: 'active',
      error: null,
      displayName: 'Extra Builtin',
      description: 'extra metadata',
      permissions: ['network'],
      nodes: [{ code: 'extra.node', displayName: 'Extra Node' }],
      source: null,
      builtin: true,
      canDisable: true,
    })
    const listed = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(listed.body.items.map((p: any) => p.name)).toEqual([
      BUILTIN,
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
      '@test/extra-builtin',
    ])
    expect(server.ctx.plugins.get('@test/extra-builtin')).toMatchObject({ name: '@test/extra-builtin', builtin: true, canDisable: true })
    // A canDisable built-in can be disabled/enabled in memory (no DB row); rollback/remove stay read-only.
    const disabled = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: '@test/extra-builtin' })
    expect(disabled.status).toBe(200)
    expect(disabled.body).toMatchObject({ enabled: false, status: 'disabled', builtin: true, canDisable: true })
    const enabled = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: '@test/extra-builtin' })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({ enabled: true, status: 'active', builtin: true, canDisable: true })
    for (const [action, body] of [
      ['rollback', { name: '@test/extra-builtin', version: '2.3.4' }],
      ['remove', { name: '@test/extra-builtin' }],
    ] as const) {
      const res = await api(server.url, admin.token, 'POST', `/api/plugins/${action}`, body)
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('plugin.builtin_readonly')
    }
    expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
  })

  it('omits the general built-in when the general pack is not loaded (loadGeneral:false) but still lists kernel built-ins', async () => {
    const bare = await start(tempDir('eps-builtin-plugins-bare-'), false)
    try {
      const creds = await login(bare.url)
      const res = await api(bare.url, creds.token, 'GET', '/api/plugins')
      expect(res.status).toBe(200)
      expect(res.body.items.map((p: any) => p.name)).toEqual([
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
      expect(res.body.items.find((p: any) => p.name === '@epscheduler/plugin-admin')).toMatchObject({ builtin: true, canDisable: true, enabled: true, status: 'active' })
      expect(res.body.items.find((p: any) => p.name === '@epscheduler/plugin-nodes')).toMatchObject({ builtin: true, canDisable: false, enabled: true, status: 'active' })
      expect(bare.ctx.plugins.get(BUILTIN)).toBeUndefined()
      expect((await api(bare.url, creds.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(404)
    } finally {
      await bare.close()
    }
  })
})
