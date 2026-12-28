import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease, echoNode } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Components-Pass-2026!'
const ACME = '@comp/plugin-acme'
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
  cookie: string
  csrf: string
}

async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; csrfToken: string }
  const cookies = (res.headers as any).getSetCookie?.() as string[] | undefined
  return { token: body.accessToken, csrf: body.csrfToken, cookie: (cookies ?? []).map((c) => c.split(';')[0]).join('; ') }
}

async function api(baseUrl: string, token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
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

async function rawApi(baseUrl: string, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> {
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

async function start(dir: string): Promise<RunningServer> {
  return startServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    adminUsername: 'admin',
    adminPassword: ADMIN_PASS,
    schedulerDisabled: true,
    onLog: () => undefined,
  })
}

const ACME_ENTRY = `
export default {
  name: 'acme-components',
  inject: ['nodes', 'extensions'],
  apply(ctx, config) {
    const owner = config.epsPlugin
    ctx.effect(() => ctx.nodes.register({
      code: 'acme.echo', category: 'fixture', displayName: 'Acme Echo', version: '1.0.0',
      configSchema: { type: 'object', properties: {}, additionalProperties: true },
      outputs: ['value', 'data'], sideEffects: false,
      async execute() { return { value: 'ok' } },
    }))
    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'accounts', label: '账户页面', entry: 'index.html' }))
    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'other', label: '其他页面', entry: 'index.html', componentRequires: ['api:reports'] }))
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'GET', path: '/accounts', handler: () => ({ accounts: true }) }))
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'GET', path: '/accounts/:id', handler: (c) => ({ id: c.params.id }) }))
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'POST', path: '/accounts', handler: () => ({ created: true }) }))
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'GET', path: '/alt', component: 'api:accounts', handler: () => ({ alt: true }) }))
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'GET', path: '/reports', handler: () => ({ reports: true }) }))
    ctx.effect(() => ctx.extensions.registerCliCommand(owner, { name: 'accounts', summary: '管理账户', handler: () => ({ cli: true }) }))
    ctx.effect(() => ctx.extensions.registerCliCommand(owner, { name: 'ping', handler: () => ({ pong: true }) }))
  },
}
`

function acmeRelease(): ReturnType<typeof buildRelease> {
  return buildRelease(
    [
      {
        name: ACME,
        version: '1.0.0',
        displayName: 'Acme Components',
        nodes: [{ code: 'acme.echo', displayName: 'Acme Echo' }],
        entrySource: ACME_ENTRY,
        extraFiles: { 'web/index.html': '<html><body>acme</body></html>' },
      },
    ],
    { release: 'acme.comp.1' },
  )
}

async function installAcme(baseUrl: string, token: string): Promise<void> {
  const release = acmeRelease()
  const resolved = await api(baseUrl, token, 'POST', '/api/plugins/resolve-bundle', { path: release.dir })
  expect(resolved.status).toBe(200)
  const candidate = resolved.body.plugins[0]
  const installed = await api(baseUrl, token, 'POST', '/api/plugins/install-bundle', {
    path: release.dir,
    package: ACME,
    confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
  })
  expect(installed.status, JSON.stringify(installed.body)).toBe(200)
}

function compsOf(info: any): any[] {
  return info.components
}
function compIds(info: any): string[] {
  return info.components.map((c: any) => c.id)
}

describe('plugin component metadata, toggles, gates and persistence', () => {
  const dataDir = tempDir('eps-components-')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds

  it('lists builtin and inferred external components in stable order with expected ids/types/labels', async () => {
    server = await start(dataDir)
    try {
      admin = await login(server.url)
      for (const [username, role] of [
        ['comp-editor', 'editor'],
        ['comp-viewer', 'viewer'],
      ] as const) {
        const created = await api(server.url, admin.token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })
        expect(created.status).toBe(201)
      }
      editor = await login(server.url, 'comp-editor', 'Role-Pass-2026!')
      viewer = await login(server.url, 'comp-viewer', 'Role-Pass-2026!')

      const list = await api(server.url, admin.token, 'GET', '/api/plugins')
      expect(list.status).toBe(200)
      const byName = new Map<string, any>(list.body.items.map((p: any) => [p.name, p]))
      // PluginInfo now has 17 keys including required components array.
      expect(Object.keys(byName.get('@epscheduler/plugin-general')!).sort()).toEqual([
        'activeVersion', 'builtin', 'canDisable', 'components', 'description', 'displayName', 'enabled', 'error',
        'installedAt', 'installedVersions', 'name', 'nodes', 'permissions', 'requires', 'source', 'status', 'version',
      ])
      expect(compIds(byName.get('@epscheduler/plugin-general')!)).toEqual([
        'node:general.code',
        'node:general.command',
        'node:general.condition',
        'node:general.file_list',
        'node:general.file_read',
        'node:general.file_write',
        'node:general.foreach',
        'node:general.glue',
        'node:general.http_request',
        'node:general.job_call',
        'node:general.noop',
        'node:general.rows_transform',
        'node:general.script',
      ])
      expect(byName.get('@epscheduler/plugin-general')!.components.every((c: any) => c.type === 'node' && c.enabled === true && c.canDisable === true && c.label.length > 0 && Array.isArray(c.requires) && c.requires.length === 0)).toBe(true)
      expect(compsOf(byName.get('@epscheduler/plugin-nodes')!)).toEqual([])
      expect(compsOf(byName.get('@epscheduler/plugin-scheduler')!)).toEqual([])
      expect(compsOf(byName.get('@epscheduler/plugin-assets')!)).toEqual([
        { id: 'web:files', type: 'web', label: '文件管理', enabled: true, canDisable: true, requires: ['api:assets'] },
        { id: 'api:assets', type: 'api', label: 'API assets', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-jobs')!)).toEqual([
        { id: 'web:job-editor', type: 'web', label: '在线编辑器', enabled: true, canDisable: true, requires: ['api:assets', 'api:catalog', 'api:jobs'] },
        { id: 'web:jobs', type: 'web', label: '作业列表', enabled: true, canDisable: true, requires: ['api:jobs'] },
        { id: 'api:jobs', type: 'api', label: 'API jobs', enabled: true, canDisable: true, requires: [] },
        { id: 'api:transfer', type: 'api', label: 'API transfer', enabled: true, canDisable: true, requires: [] },
        { id: 'api:webhooks', type: 'api', label: 'API webhooks', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-runs')!)).toEqual([
        { id: 'web:run-detail', type: 'web', label: '运行详情', enabled: true, canDisable: true, requires: ['api:runs'] },
        { id: 'web:runs', type: 'web', label: '运行历史', enabled: true, canDisable: true, requires: ['api:runs'] },
        { id: 'api:runs', type: 'api', label: 'API runs', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-backfill')!)).toEqual([
        { id: 'web:batch-runs', type: 'web', label: '批量运行', enabled: true, canDisable: true, requires: ['api:backfill'] },
        { id: 'api:backfill', type: 'api', label: 'API backfill', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-alerts')!)).toEqual([
        { id: 'node:alerts.notify', type: 'node', label: '告警', enabled: true, canDisable: true, requires: ['api:alerts'] },
        { id: 'web:alerts', type: 'web', label: '告警中心', enabled: true, canDisable: true, requires: ['api:alerts'] },
        { id: 'api:alerts', type: 'api', label: 'API alerts', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-settings')!)).toEqual([
        { id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-catalog')!)).toEqual([
        { id: 'web:catalog', type: 'web', label: '节点目录', enabled: true, canDisable: true, requires: ['api:catalog'] },
        { id: 'api:catalog', type: 'api', label: 'API catalog', enabled: true, canDisable: true, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-plugins')!)).toEqual([
        { id: 'web:plugins', type: 'web', label: '插件管理', enabled: true, canDisable: false, requires: [] },
      ])
      expect(compsOf(byName.get('@epscheduler/plugin-admin')!)).toEqual([
        { id: 'api:audits', type: 'api', label: 'API audits', enabled: true, canDisable: true, requires: [] },
        { id: 'api:users', type: 'api', label: 'API users', enabled: true, canDisable: true, requires: [] },
      ])
      for (const p of list.body.items) {
        expect(Array.isArray(p.components)).toBe(true)
        for (const c of p.components) {
          expect(Object.keys(c).sort()).toEqual(['canDisable', 'enabled', 'id', 'label', 'requires', 'type'])
        }
      }

      await installAcme(server.url, admin.token)
      const withExt = await api(server.url, viewer.token, 'GET', '/api/plugins')
      const ext = withExt.body.items.find((p: any) => p.name === ACME)
      expect(ext).toBeTruthy()
      expect(compsOf(ext)).toEqual([
        { id: 'node:acme.echo', type: 'node', label: 'Acme Echo', enabled: true, canDisable: true, requires: ['api:accounts', 'api:reports'] },
        { id: 'web:accounts', type: 'web', label: '账户页面', enabled: true, canDisable: true, requires: ['api:accounts'] },
        { id: 'web:other', type: 'web', label: '其他页面', enabled: true, canDisable: true, requires: ['api:reports'] },
        { id: 'api:accounts', type: 'api', label: 'API accounts', enabled: true, canDisable: true, requires: [] },
        { id: 'api:reports', type: 'api', label: 'API reports', enabled: true, canDisable: true, requires: [] },
        { id: 'cli:accounts', type: 'cli', label: '管理账户', enabled: true, canDisable: true, requires: [] },
        { id: 'cli:ping', type: 'cli', label: 'CLI ping', enabled: true, canDisable: true, requires: [] },
      ])
    } finally {
      await server.close()
    }
  }, 30_000)

})

describe('component API, gating, errors and persistence', () => {
  const dataDir = tempDir('eps-components-flow-')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds

  it('performs component toggles with RBAC/CSRF/audit, gating routes/pages/CLI/nodes and validation', async () => {
    server = await start(dataDir)
    try {
      admin = await login(server.url)
      for (const [username, role] of [
        ['comp-editor', 'editor'],
        ['comp-viewer', 'viewer'],
      ] as const) {
        expect((await api(server.url, admin.token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })).status).toBe(201)
      }
      editor = await login(server.url, 'comp-editor', 'Role-Pass-2026!')
      viewer = await login(server.url, 'comp-viewer', 'Role-Pass-2026!')
      await installAcme(server.url, admin.token)

      // Permissions/CSRF for the component toggle API.
      for (const creds of [editor, viewer]) {
        const res = await api(server.url, creds.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'web:accounts' })
        expect(res.status).toBe(403)
        expect(res.body.error.code).toBe('forbidden')
      }
      const anon = await api(server.url, null, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'web:accounts' })
      expect(anon.status).toBe(401)
      const noCsrf = await rawApi(server.url, 'POST', '/api/plugins/components/disable', { cookie: admin.cookie }, { name: ACME, component: 'web:accounts' })
      expect(noCsrf.status).toBe(403)
      expect(noCsrf.body.error.code).toBe('csrf_failed')
      const wrongCsrf = await rawApi(server.url, 'POST', '/api/plugins/components/disable', { cookie: admin.cookie, 'x-csrf-token': 'bad' }, { name: ACME, component: 'web:accounts' })
      expect(wrongCsrf.status).toBe(403)
      expect(wrongCsrf.body.error.code).toBe('csrf_failed')

      // Invalid requests.
      for (const body of [[], 'x', {}, { name: ACME }, { name: '  ', component: 'web:accounts' }, { name: ACME, component: 7 }, { name: ACME, component: '' }]) {
        const res = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(res.body.error.code).toBe('invalid_request')
      }
      const unknownPlugin = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@nope/plugin', component: 'api:x' })
      expect(unknownPlugin.status).toBe(404)
      expect(unknownPlugin.body.error.code).toBe('not_found')
      const unknownComp = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'api:none' })
      expect(unknownComp.status).toBe(404)
      expect(unknownComp.body.error.code).toBe('plugin.component_not_found')
      expect(unknownComp.body.error.details).toMatchObject({ name: ACME, component: 'api:none' })
      const readonly = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-plugins', component: 'web:plugins' })
      expect(readonly.status).toBe(409)
      expect(readonly.body.error.code).toBe('plugin.component_readonly')
      expect(readonly.body.error.details).toMatchObject({ name: '@epscheduler/plugin-plugins', component: 'web:plugins' })
      // Enabling a readonly component is a harmless no-op success.
      const readonlyEnable = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-plugins', component: 'web:plugins' })
      expect(readonlyEnable.status).toBe(200)
      expect(readonlyEnable.body.components.find((c: any) => c.id === 'web:plugins')).toMatchObject({ enabled: true, canDisable: false })
      // Disabled parent plugin rejects toggles with plugin.disabled (before component lookup).
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: '@epscheduler/plugin-admin' })).status).toBe(200)
      const disabledParent = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-admin', component: 'api:users' })
      expect(disabledParent.status).toBe(409)
      expect(disabledParent.body.error.code).toBe('plugin.disabled')
      const disabledParentUnknown = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-admin', component: 'api:nope' })
      expect(disabledParentUnknown.status).toBe(409)
      expect(disabledParentUnknown.body.error.code).toBe('plugin.disabled')
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: '@epscheduler/plugin-admin' })).status).toBe(200)

      // Cookie with correct CSRF succeeds; audit is written for plugin.component.disable/enable.
      const cookieDisabled = await rawApi(server.url, 'POST', '/api/plugins/components/disable', { cookie: admin.cookie, 'x-csrf-token': admin.csrf }, { name: ACME, component: 'web:accounts' })
      expect(cookieDisabled.status, JSON.stringify(cookieDisabled.body)).toBe(200)
      expect(cookieDisabled.body.components.find((c: any) => c.id === 'web:accounts')).toMatchObject({ enabled: false })
      let audits = await api(server.url, admin.token, 'GET', '/api/system/audits?action=plugin.component.disable&size=20')
      const disableAudit = audits.body.items.find((a: any) => a.target === ACME && a.details?.component === 'web:accounts')
      expect(disableAudit).toMatchObject({ actor: 'admin', action: 'plugin.component.disable', target: ACME })
      expect(disableAudit.details).toEqual({ component: 'web:accounts' })
      expect(typeof disableAudit.ip).toBe('string')
      expect(disableAudit.ip.length).toBeGreaterThan(0)

      // web gate: /api/ext/ui hides the page; other page stays; re-enable restores.
      let ui = await api(server.url, viewer.token, 'GET', '/api/ext/ui')
      expect(ui.body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'accounts')).toBe(false)
      expect(ui.body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'other')).toBe(true)
      const enWeb = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'web:accounts' })
      expect(enWeb.status).toBe(200)
      expect(enWeb.body.components.find((c: any) => c.id === 'web:accounts')).toMatchObject({ enabled: true })
      ui = await api(server.url, viewer.token, 'GET', '/api/ext/ui')
      expect(ui.body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'accounts')).toBe(true)
      audits = await api(server.url, admin.token, 'GET', '/api/system/audits?action=plugin.component.enable&size=20')
      const enableAudit = audits.body.items.find((a: any) => a.target === ACME && a.details?.component === 'web:accounts')
      expect(enableAudit).toMatchObject({ actor: 'admin', action: 'plugin.component.enable', target: ACME })
      expect(enableAudit.details).toEqual({ component: 'web:accounts' })

      // api gate: api:accounts cannot be disabled while web:accounts/node:acme.echo (enabled components) require it.
      const blockedAccounts = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'api:accounts' })
      expect(blockedAccounts.status).toBe(409)
      expect(blockedAccounts.body.error.code).toBe('plugin.component_required_by')
      expect(blockedAccounts.body.error.details).toMatchObject({
        name: ACME,
        component: 'api:accounts',
        dependents: [
          { plugin: ACME, component: 'node:acme.echo' },
          { plugin: ACME, component: 'web:accounts' },
        ],
      })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'web:accounts' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'node:acme.echo' })).status).toBe(200)
      const disApi = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'api:accounts' })
      expect(disApi.status).toBe(200)
      expect(disApi.body.components.find((c: any) => c.id === 'api:accounts')).toMatchObject({ enabled: false })
      for (const [method, path, body] of [
        ['GET', '/api/ext/api/acme/accounts', undefined],
        ['GET', '/api/ext/api/acme/accounts/42', undefined],
        ['POST', '/api/ext/api/acme/accounts', {}],
        ['GET', '/api/ext/api/acme/alt', undefined],
      ] as const) {
        const res = await api(server.url, admin.token, method, path, body)
        expect(res.status, `${method} ${path}`).toBe(404)
        expect(res.body.error.code).toBe('not_found')
      }
      expect((await api(server.url, admin.token, 'GET', '/api/ext/api/acme/reports')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'api:accounts' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'node:acme.echo' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'web:accounts' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/ext/api/acme/accounts/42')).body).toEqual({ id: '42' })
      expect((await api(server.url, admin.token, 'GET', '/api/ext/api/acme/alt')).body).toEqual({ alt: true })

      // cli gate: commands list hides entry and CLI POST returns 404; other command keeps working.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'cli:accounts' })).status).toBe(200)
      const cmds = await api(server.url, viewer.token, 'GET', '/api/ext/commands')
      expect(cmds.body.items.some((c: any) => c.pluginId === 'acme' && c.name === 'accounts')).toBe(false)
      expect(cmds.body.items.some((c: any) => c.pluginId === 'acme' && c.name === 'ping')).toBe(true)
      const cliOff = await api(server.url, admin.token, 'POST', '/api/ext/cli/acme/accounts', { args: [] })
      expect(cliOff.status).toBe(404)
      expect(cliOff.body.error.code).toBe('not_found')
      expect((await api(server.url, admin.token, 'POST', '/api/ext/cli/acme/ping', { args: [] })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'cli:accounts' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'acme' && c.name === 'accounts')).toBe(true)
      expect((await api(server.url, admin.token, 'POST', '/api/ext/cli/acme/accounts', { args: [] })).status).toBe(200)

      // node gate: NodeRegistry filters the disabled node; nodetypes hides it; validation reports node_type_unknown.
      const job = await api(server.url, admin.token, 'POST', '/api/jobs', { code: 'comp-node-job', name: 'Component Node Job' })
      expect(job.status).toBe(201)
      const draft = {
        name: 'Component Node Job', description: '', group: '', tags: [], owner: 'admin',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
        defaultParams: {}, retryNum: 0, nodeTimeoutSeconds: 0, runTimeoutSeconds: 0,
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'acme.echo', title: 'Echo', config: {} }], edges: [], hooks: [] },
      }
      expect((await api(server.url, admin.token, 'PUT', '/api/jobs/comp-node-job', draft)).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/jobs/comp-node-job/validate', {})).body.ok).toBe(true)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'node:acme.echo' })).status).toBe(200)
      const nodeTypes = await api(server.url, viewer.token, 'GET', '/api/nodetypes')
      expect(nodeTypes.body.items.some((n: any) => n.code === 'acme.echo')).toBe(false)
      expect(nodeTypes.body.items.some((n: any) => n.code === 'general.noop')).toBe(true)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/acme.echo')).status).toBe(404)
      const invalid = await api(server.url, admin.token, 'POST', '/api/jobs/comp-node-job/validate', {})
      expect(invalid.status).toBe(200)
      expect(invalid.body.ok).toBe(false)
      expect(invalid.body.issues.some((i: any) => i.code === 'node_type_unknown')).toBe(true)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'node:acme.echo' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/acme.echo')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/jobs/comp-node-job/validate', {})).body.ok).toBe(true)

      // Builtin component dependencies: api:jobs is required by both enabled static Web components of jobs.
      const blockedApiJobs = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'api:jobs' })
      expect(blockedApiJobs.status).toBe(409)
      expect(blockedApiJobs.body.error.code).toBe('plugin.component_required_by')
      expect(blockedApiJobs.body.error.details).toEqual({
        name: '@epscheduler/plugin-jobs',
        component: 'api:jobs',
        dependents: [
          { plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' },
          { plugin: '@epscheduler/plugin-jobs', component: 'web:jobs' },
        ],
      })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'web:jobs' })).status).toBe(200)
      // Builtin host-route groups are independent: api:jobs off leaves transfer/webhooks/runs/scheduler untouched.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'api:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(server.url, admin.token, 'GET', '/api/transfer/import/nope')).status).toBe(404) // no such route, but not a route-level JSON 404? below call is real
      const transferResp = await api(server.url, admin.token, 'POST', '/api/transfer/import/preview', {})
      expect(transferResp.status).toBe(400)
      expect(transferResp.body.error.code).toBe('invalid_request')
      const webhookResp = await api(server.url, admin.token, 'POST', '/api/webhooks/nope', {})
      expect(webhookResp.status).toBe(404)
      expect(webhookResp.body.error.message).toBe('Webhook not found')
      expect((await api(server.url, admin.token, 'GET', '/api/runs')).status).toBe(200)
      // Enabling web:jobs while its dependency api:jobs is disabled fails with dependency_unavailable.
      const webJobsMissing = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:jobs' })
      expect(webJobsMissing.status).toBe(409)
      expect(webJobsMissing.body.error.code).toBe('plugin.component_dependency_unavailable')
      expect(webJobsMissing.body.error.details).toEqual({ name: '@epscheduler/plugin-jobs', component: 'web:jobs', missing: ['api:jobs'] })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'api:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)

      // Builtin static web component toggle only affects PluginInfo (and Web UI), not host APIs/services.
      const webJobsOff = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'web:jobs' })
      expect(webJobsOff.status).toBe(200)
      expect(webJobsOff.body.components.find((c: any) => c.id === 'web:jobs')).toMatchObject({ enabled: false })
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:jobs' })).status).toBe(200)

      // Admin APIs are independently gateable; admin no longer has a web:system component and settings stay decoupled.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-admin', component: 'api:users' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/users')).status).toBe(404)
      expect((await api(server.url, admin.token, 'GET', '/api/system/audits')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-admin', component: 'api:audits' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/system/audits')).status).toBe(404)
      const settingsComponent = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items
        .find((p: any) => p.name === '@epscheduler/plugin-settings')?.components.find((c: any) => c.id === 'web:settings')
      expect(settingsComponent).toMatchObject({ enabled: true, canDisable: false })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-admin', component: 'api:users' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-admin', component: 'api:audits' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/users')).status).toBe(200)
      // Catalog component gate: web:catalog and jobs web:job-editor require api:catalog.
      const blockedCatalog = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-catalog', component: 'api:catalog' })
      expect(blockedCatalog.status).toBe(409)
      expect(blockedCatalog.body.error.code).toBe('plugin.component_required_by')
      expect(blockedCatalog.body.error.details.dependents).toEqual([
        { plugin: '@epscheduler/plugin-catalog', component: 'web:catalog' },
        { plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' },
      ])
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-catalog', component: 'web:catalog' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-catalog', component: 'api:catalog' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes')).status).toBe(404)
      expect((await api(server.url, admin.token, 'GET', '/api/runtime-environments')).status).toBe(404)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-catalog', component: 'api:catalog' })).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-catalog', component: 'web:catalog' })).status).toBe(200)
      // web:job-editor can only be re-enabled once api:catalog/api:assets/api:jobs are all enabled.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)
      // api:assets is required by assets web:files and jobs web:job-editor (sorted plugin→component).
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)
      const blockedAssets = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-assets', component: 'api:assets' })
      expect(blockedAssets.status).toBe(409)
      expect(blockedAssets.body.error.code).toBe('plugin.component_required_by')
      expect(blockedAssets.body.error.details).toEqual({
        name: '@epscheduler/plugin-assets',
        component: 'api:assets',
        dependents: [{ plugin: '@epscheduler/plugin-assets', component: 'web:files' }],
      })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-assets', component: 'web:files' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: '@epscheduler/plugin-assets', component: 'api:assets' })).status).toBe(200)
      expect((await api(server.url, editor.token, 'GET', '/api/assets/code?path=x.js')).status).toBe(404)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(409)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-assets', component: 'web:files' })).status).toBe(409)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-assets', component: 'api:assets' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-assets', component: 'web:files' })).status).toBe(200)
      expect((await api(server.url, editor.token, 'GET', '/api/assets/code?path=x.js')).status).toBe(404) // route restored (file absent)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: '@epscheduler/plugin-jobs', component: 'web:job-editor' })).status).toBe(200)

      // External parent plugin disabled: components remain listed (in-process metadata cache) with persisted state;
      // toggles rejected with plugin.disabled; re-enable applies persisted component states.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: ACME, component: 'web:accounts' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: ACME })).status).toBe(200)
      const parentOff = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === ACME)
      expect(parentOff).toMatchObject({ enabled: false, status: 'disabled' })
      expect(parentOff.components.find((c: any) => c.id === 'web:accounts')).toMatchObject({ enabled: false })
      expect(parentOff.components.some((c: any) => c.id === 'api:accounts')).toBe(true)
      const toggleOffParent = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'web:accounts' })
      expect(toggleOffParent.status).toBe(409)
      expect(toggleOffParent.body.error.code).toBe('plugin.disabled')
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: ACME })).status).toBe(200)
      const parentOn = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === ACME)
      expect(parentOn.components.find((c: any) => c.id === 'web:accounts')).toMatchObject({ enabled: false })
      expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'accounts')).toBe(false)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: ACME, component: 'web:accounts' })).status).toBe(200)
    } finally {
      await server.close()
    }
  }, 40_000)

  it('persists component states across restart and restores them when re-enabled', async () => {
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dataDir)
      const a = await login(first.url)
      // dataDir already has acme installed/active from previous test; disable a mix of components.
      for (const [name, component] of [
        [ACME, 'web:accounts'],
        [ACME, 'cli:ping'],
        [ACME, 'node:acme.echo'],
        ['@epscheduler/plugin-general', 'node:general.noop'],
        ['@epscheduler/plugin-jobs', 'web:job-editor'],
        ['@epscheduler/plugin-jobs', 'web:jobs'],
        ['@epscheduler/plugin-jobs', 'api:jobs'],
      ] as const) {
        const res = await api(first.url, a.token, 'POST', '/api/plugins/components/disable', { name, component })
        expect(res.status, `${name} ${component}: ${JSON.stringify(res.body)}`).toBe(200)
      }
      expect(first.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM schema_migrations')!.c).toBe(5)
      expect(first.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM plugin_component_state')!.c).toBeGreaterThanOrEqual(7)
      expect(first.ctx.db.get<{ enabled: number }>('SELECT enabled FROM plugin_component_state WHERE plugin_name = ? AND component_id = ?', ['@epscheduler/plugin-jobs', 'api:jobs'])).toEqual({ enabled: 0 })
      // Builtins never create rows in plugins/plugin_versions.
      expect(first.ctx.db.all('SELECT name FROM plugins')).toEqual([{ name: ACME }])
      await first.close()
      first = undefined

      second = await start(dataDir)
      const b = await login(second.url)
      const list = await api(second.url, b.token, 'GET', '/api/plugins')
      const byName = new Map<string, any>(list.body.items.map((p: any) => [p.name, p]))
      expect(byName.get(ACME)!.components.filter((c: any) => !c.enabled).map((c: any) => c.id)).toEqual(['node:acme.echo', 'web:accounts', 'cli:ping'].sort((x, y) => {
        const order: Record<string, number> = { node: 0, web: 1, api: 2, cli: 3 }
        const tx = x.split(':')[0]!
        const ty = y.split(':')[0]!
        return order[tx]! - order[ty]! || (x < y ? -1 : 1)
      }))
      expect(byName.get('@epscheduler/plugin-general')!.components.find((c: any) => c.id === 'node:general.noop')).toMatchObject({ enabled: false })
      expect(byName.get('@epscheduler/plugin-jobs')!.components.find((c: any) => c.id === 'api:jobs')).toMatchObject({ enabled: false })
      expect(byName.get('@epscheduler/plugin-jobs')!.components.find((c: any) => c.id === 'web:jobs')).toMatchObject({ enabled: false })
      expect(byName.get('@epscheduler/plugin-jobs')!.components.find((c: any) => c.id === 'web:job-editor')).toMatchObject({ enabled: false })
      // Gates active after restart.
      expect((await api(second.url, b.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(second.url, b.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(404)
      expect((await api(second.url, b.token, 'GET', '/api/nodetypes/acme.echo')).status).toBe(404)
      expect((await api(second.url, b.token, 'GET', '/api/nodetypes/general.code')).status).toBe(200)
      expect((await api(second.url, b.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'accounts')).toBe(false)
      expect((await api(second.url, b.token, 'GET', '/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'acme' && c.name === 'ping')).toBe(false)
      expect((await api(second.url, b.token, 'POST', '/api/ext/cli/acme/ping', {})).status).toBe(404)
      expect((await api(second.url, b.token, 'GET', '/api/users')).status).toBe(200)
      // Re-enable and verify immediate recovery.
      for (const [name, component] of [
        ['@epscheduler/plugin-jobs', 'api:jobs'],
        ['@epscheduler/plugin-jobs', 'web:jobs'],
        ['@epscheduler/plugin-jobs', 'web:job-editor'],
        [ACME, 'node:acme.echo'],
        [ACME, 'web:accounts'],
        [ACME, 'cli:ping'],
        ['@epscheduler/plugin-general', 'node:general.noop'],
      ] as const) {
        const res = await api(second.url, b.token, 'POST', '/api/plugins/components/enable', { name, component })
        expect(res.status, `${name} ${component}`).toBe(200)
      }
      expect((await api(second.url, b.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(second.url, b.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(200)
      expect((await api(second.url, b.token, 'GET', '/api/nodetypes/acme.echo')).status).toBe(200)
      expect((await api(second.url, b.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'acme' && p.id === 'accounts')).toBe(true)
      expect((await api(second.url, b.token, 'POST', '/api/ext/cli/acme/ping', {})).status).toBe(200)
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 40_000)
})
