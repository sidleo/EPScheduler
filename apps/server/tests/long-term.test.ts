import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Long-Term-Pass-2026!'

let server: RunningServer | undefined
let url = ''
let token = ''
let viewer: { token: string }
let editor: { token: string }
let operator: { token: string }
let extDir = ''
let owner: any
let ext: any

async function login(username = 'admin', password = ADMIN_PASS): Promise<{ token: string }> {
  const res = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const text = await res.text()
  expect(res.status, text).toBe(200)
  const parsed = JSON.parse(text) as { accessToken?: string }
  return { token: parsed.accessToken! }
}

async function api(authToken: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { ...(authToken ? { authorization: `Bearer ${authToken}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('long-term backend: extension slots/page roles, runs filters, root triggers/secrets', () => {
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-long-term-'))
    extDir = dir
    mkdirSync(join(dir, 'web'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@long/plugin-slots', version: '1.0.0', epscheduler: { displayName: 'Long Slots Plugin' } }))
    writeFileSync(join(dir, 'web', 'index.html'), '<html><body>slot page</body></html>')
    writeFileSync(join(dir, 'web', 'all.html'), '<html><body>all roles</body></html>')
    server = await startServer({
      dataDir: join(dir, 'data'),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    url = server.url
    token = (await login()).token
    for (const [username, role] of [
      ['lt-viewer', 'viewer'],
      ['lt-editor', 'editor'],
      ['lt-operator', 'operator'],
    ] as const) {
      const created = await api(token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }
    viewer = await login('lt-viewer', 'Role-Pass-2026!')
    editor = await login('lt-editor', 'Role-Pass-2026!')
    operator = await login('lt-operator', 'Role-Pass-2026!')
  }, 30_000)

  afterAll(async () => {
    try { await server?.close() } catch { /* ignore */ }
    if (extDir) rmSync(extDir, { recursive: true, force: true })
  })

  it('registers page roles + slots with validation, role filtering, component/plugin cleanup and /api/ext/slots metadata', async () => {
    ext = (server as any).ctx.extensions
    owner = { name: '@long/plugin-slots', version: '1.0.0', id: 'slotsdemo', dir: extDir, dataDir: join(extDir, 'data'), builtin: false }
    ext.claimOwner(owner, false)
    ext.registerWebPage(owner, { id: 'panel', label: 'Panel', title: 'Panel Title', entry: 'index.html', roles: ['admin', 'editor'] })
    ext.registerWebPage(owner, { id: 'all', label: 'All Roles', entry: 'all.html' })

    const disposeApprove = ext.registerSlot(owner, {
      id: 'approve',
      slot: 'run.detail.actions',
      title: ' Approve ',
      description: ' Do it ',
      pageId: 'panel',
      roles: ['admin'],
    })
    const disposeRender = ext.registerSlot(owner, { id: 'render', slot: 'run.artifact.renderer', pageId: 'panel' })
    const disposeSettings = ext.registerSlot(owner, { id: 'settings', slot: 'job.settings.sections' })
    expect(ext.listWebPages().map((p: any) => p.id).sort()).toEqual(['all', 'panel'])
    expect(ext.listWebPages().find((p: any) => p.id === 'panel')!.roles).toEqual(['admin', 'editor'])
    expect(ext.listWebPages().find((p: any) => p.id === 'all')!.roles).toEqual([])

    // Validation: unknown slot / unknown page / bad pageId / bad roles / duplicate id / bad id / missing owner.
    const expectInvalid = (fn: () => unknown, label: string): void => {
      let thrown: any
      try { fn() } catch (err) { thrown = err }
      expect(thrown, label).toBeTruthy()
      expect(thrown.status, label).toBe(422)
      expect(thrown.code, label).toBe('plugin.extension_invalid')
    }
    expectInvalid(() => ext.registerSlot(owner, { id: 'badkind', slot: 'run.unknown' }), 'unknown slot kind')
    expectInvalid(() => ext.registerSlot(owner, { id: 'badpage', slot: 'run.detail.actions', pageId: 'missing-page' }), 'unknown page')
    expectInvalid(() => ext.registerSlot(owner, { id: 'badid', slot: 'run.detail.actions', pageId: 'Bad Page' }), 'bad pageId format')
    expectInvalid(() => ext.registerSlot(owner, { id: 'Bad Id', slot: 'run.detail.actions' }), 'bad slot id')
    expectInvalid(() => ext.registerSlot(owner, { id: 'badrole', slot: 'run.detail.actions', roles: ['owner'] }), 'bad slot role')
    expectInvalid(() => ext.registerSlot(owner, { id: 'badroles', slot: 'run.detail.actions', roles: 'admin' as any }), 'non-array roles')
    expectInvalid(() => ext.registerWebPage(owner, { id: 'badpageroles', label: 'Bad', entry: 'index.html', roles: ['owner'] as any }), 'bad page role')
    expectInvalid(() => ext.registerSlot(undefined as any, { id: 'noowner', slot: 'run.detail.actions' }), 'missing owner')
    let duplicate: any
    try { ext.registerSlot(owner, { id: 'approve', slot: 'run.detail.actions' }) } catch (err) { duplicate = err }
    expect(duplicate).toMatchObject({ status: 409, code: 'plugin.extension_conflict' })
    // Disposer is idempotent and removes only that contribution.
    const tempDispose = ext.registerSlot(owner, { id: 'temp', slot: 'job.settings.sections' })
    tempDispose(); tempDispose()
    expect(ext.listSlots().some((s: any) => s.id === 'temp')).toBe(false)

    // A builtin owner can also register slots (owner validation only; no host-route entitlement involved).
    const builtinOwner = { name: '@unit/plugin-builtin-slots', version: '1.0.0', id: 'builtin-slots', dir: extDir, dataDir: join(extDir, 'data'), builtin: true }
    ext.claimOwner(builtinOwner, true)
    ext.registerSlot(builtinOwner, { id: 'builtinslot', slot: 'job.settings.sections' })
    expect(ext.listSlots('viewer').some((s: any) => s.pluginId === 'builtin-slots' && s.id === 'builtinslot')).toBe(true)
    ext.clearOwner(builtinOwner.name)

    // Anonymous 401 for all three read routes.
    for (const path of ['/api/ext/ui', '/api/ext/pages', '/api/ext/slots']) {
      expect((await api(null, 'GET', path)).status, `anon ${path}`).toBe(401)
    }
    // Pages API: /api/ext/pages mirrors /api/ext/ui; role filtering is server-side and roles are exposed.
    const adminUi = await api(token, 'GET', '/api/ext/ui')
    const adminPages = await api(token, 'GET', '/api/ext/pages')
    expect(adminUi.status).toBe(200)
    expect(adminPages.body).toEqual(adminUi.body)
    expect(adminUi.body.items.map((p: any) => p.id).sort()).toEqual(['all', 'panel'])
    expect(adminUi.body.items.find((p: any) => p.id === 'panel')).toMatchObject({ roles: ['admin', 'editor'], path: '/ext/slotsdemo/panel' })
    expect(Object.keys(adminUi.body.items.find((p: any) => p.id === 'panel')).sort()).toEqual([
      'id', 'label', 'path', 'pluginDisplayName', 'pluginId', 'pluginName', 'pluginVersion', 'roles', 'title', 'url',
    ])
    const viewerUi = await api(viewer.token, 'GET', '/api/ext/ui')
    expect(viewerUi.body.items.map((p: any) => p.id)).toEqual(['all'])
    expect(viewerUi.body.items[0].roles).toEqual([])
    expect((await api(viewer.token, 'GET', '/api/ext/pages')).body.items.map((p: any) => p.id)).toEqual(['all'])
    expect((await api(editor.token, 'GET', '/api/ext/ui')).body.items.map((p: any) => p.id).sort()).toEqual(['all', 'panel'])
    expect((await api(operator.token, 'GET', '/api/ext/ui')).body.items.map((p: any) => p.id)).toEqual(['all'])

    // Slots API: exact metadata + canonical ordering; visibility requires slot.roles AND referenced page.roles.
    const expectedApprove = {
      pluginId: 'slotsdemo',
      pluginName: '@long/plugin-slots',
      pluginVersion: '1.0.0',
      pluginDisplayName: 'Long Slots Plugin',
      id: 'approve',
      slot: 'run.detail.actions',
      title: 'Approve',
      description: 'Do it',
      pageId: 'panel',
      pagePath: '/ext/slotsdemo/panel',
      roles: ['admin'],
    }
    const expectedRender = {
      pluginId: 'slotsdemo', pluginName: '@long/plugin-slots', pluginVersion: '1.0.0', pluginDisplayName: 'Long Slots Plugin',
      id: 'render', slot: 'run.artifact.renderer', title: '', description: '', pageId: 'panel', pagePath: '/ext/slotsdemo/panel', roles: [],
    }
    const expectedSettings = {
      pluginId: 'slotsdemo', pluginName: '@long/plugin-slots', pluginVersion: '1.0.0', pluginDisplayName: 'Long Slots Plugin',
      id: 'settings', slot: 'job.settings.sections', title: '', description: '', pageId: null, pagePath: null, roles: [],
    }
    let slots = await api(token, 'GET', '/api/ext/slots')
    expect(slots.status).toBe(200)
    expect(slots.body.items).toEqual([expectedApprove, expectedRender, expectedSettings])
    expect((await api(editor.token, 'GET', '/api/ext/slots')).body.items.map((s: any) => s.id)).toEqual(['render', 'settings'])
    expect((await api(viewer.token, 'GET', '/api/ext/slots')).body.items.map((s: any) => s.id)).toEqual(['settings'])
    expect((await api(operator.token, 'GET', '/api/ext/slots')).body.items.map((s: any) => s.id)).toEqual(['settings'])

    // Component gating: disabling the referenced page's component removes its slots (and the page) immediately.
    ext.setDisabledComponents(owner.name, ['web:panel'])
    expect((await api(token, 'GET', '/api/ext/ui')).body.items.map((p: any) => p.id)).toEqual(['all'])
    expect((await api(token, 'GET', '/api/ext/slots')).body.items.map((s: any) => s.id)).toEqual(['settings'])
    ext.setDisabledComponents(owner.name, [])
    expect((await api(token, 'GET', '/api/ext/slots')).body.items.map((s: any) => s.id)).toEqual(['approve', 'render', 'settings'])

    // Disposing the referenced page hides dependent slots; standalone slots remain.
    const disposeAll = ext.registerWebPage(owner, { id: 'extra', label: 'Extra', entry: 'all.html' })
    const disposeExtraSlot = ext.registerSlot(owner, { id: 'extraslot', slot: 'run.detail.actions', pageId: 'extra' })
    expect((await api(token, 'GET', '/api/ext/slots')).body.items.some((s: any) => s.id === 'extraslot')).toBe(true)
    disposeAll()
    expect((await api(token, 'GET', '/api/ext/slots')).body.items.some((s: any) => s.id === 'extraslot')).toBe(false)
    expect((await api(token, 'GET', '/api/ext/slots')).body.items.some((s: any) => s.id === 'settings')).toBe(true)
    disposeExtraSlot()

    // Clearing the owner (plugin disabled/uninstalled) removes all its pages and slots.
    ext.clearOwner(owner.name)
    expect((await api(token, 'GET', '/api/ext/ui')).body.items).toEqual([])
    expect((await api(token, 'GET', '/api/ext/slots')).body.items).toEqual([])
    disposeApprove(); disposeRender(); disposeSettings()
  })

  it('filters GET /api/runs by status + triggerType/trigger_type (single values, validation, aliases) and runs accept triggerType plugin', async () => {
    const code = 'filter-http-job'
    let res = await api(token, 'POST', '/api/jobs', { code, name: 'Filter Job' })
    expect(res.status).toBe(201)
    const viewerMe = await api(viewer.token, 'GET', '/api/auth/me')
    expect(viewerMe.status).toBe(200)
    const grant = await api(token, 'PUT', `/api/jobs/${code}/access`, {
      authorizedUserIds: [viewerMe.body.user.id],
    })
    expect(grant.status, JSON.stringify(grant.body)).toBe(200)
    const draft = {
      name: 'Filter Job', description: '', group: '', tags: [],
      schedule: { kind: 'manual', timezone: 'UTC' },
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 2 },
      defaultParams: {}, retryNum: 0, nodeTimeoutSeconds: 0, runTimeoutSeconds: 0,
      graph: { nodes: [{ nodeKey: 'n', typeCode: 'general.noop', title: 'Noop', config: {} }], edges: [], hooks: [] },
    }
    res = await api(token, 'PUT', `/api/jobs/${code}`, draft)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    res = await api(token, 'POST', `/api/jobs/${code}/publish`, { message: 'v1' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const db = (server as any).ctx.db
    const now = new Date().toISOString()
    const insertRun = (seq: number, status: string, trigger: string, parentJob: string | null = null, parentSeq: number | null = null): void => {
      db.run(
        `INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at, started_at, finished_at, duration_ms, error, parent_job_code, parent_run_seq, parent_node_key)
         VALUES (?, ?, 1, 'real', ?, ?, '{}', '{}', '{}', '1.0.0', ?, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
        [code, seq, trigger, status, now, parentJob, parentSeq],
      )
    }
    insertRun(1, 'success', 'cron')
    insertRun(2, 'failed', 'webhook')
    insertRun(3, 'success', 'plugin')
    insertRun(4, 'failed', 'plugin')
    insertRun(5, 'running', 'cron', code, 1)
    insertRun(6, 'pending', 'manual_test')
    const listSeqs = async (query: string): Promise<number[]> => {
      const r = await api(viewer.token, 'GET', `/api/runs?jobCode=${code}${query}`)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      return r.body.items.map((x: any) => x.runSeq).sort((a: number, b: number) => a - b)
    }
    expect(await listSeqs('')).toEqual([1, 2, 3, 4, 5, 6])
    expect(await listSeqs('&status=failed')).toEqual([2, 4])
    expect(await listSeqs('&status=success')).toEqual([1, 3])
    expect(await listSeqs('&triggerType=plugin')).toEqual([3, 4])
    expect(await listSeqs('&trigger_type=plugin')).toEqual([3, 4])
    expect(await listSeqs('&trigger_type=cron')).toEqual([1, 5])
    expect(await listSeqs('&status=failed&triggerType=plugin')).toEqual([4])
    expect(await listSeqs('&triggerType=plugin&trigger_type=cron')).toEqual([3, 4]) // triggerType wins when both supplied
    expect(await listSeqs('&status=&triggerType=')).toEqual([1, 2, 3, 4, 5, 6]) // empty = no filter
    expect(await listSeqs('&rootOnly=true&status=success')).toEqual([1, 3])
    expect(await listSeqs(`&parentJobCode=${code}&parentRunSeq=1&triggerType=cron`)).toEqual([5])
    expect(await listSeqs('&rootOnly=true&status=failed&triggerType=plugin')).toEqual([4])
    const combined = await api(viewer.token, 'GET', `/api/runs?jobCode=${code}&status=failed&triggerType=plugin&page=1&size=1`)
    expect(combined.body).toMatchObject({ total: 1, page: 1, size: 1 })
    for (const query of [
      '&status=bogus',
      '&status=success,failed',
      '&status=success&status=failed',
      '&triggerType=bogus',
      '&trigger_type=bogus',
      '&triggerType=plugin&triggerType=cron',
      `&rootOnly=true&parentJobCode=${code}&parentRunSeq=1`,
    ]) {
      const bad = await api(viewer.token, 'GET', `/api/runs?jobCode=${code}${query}`)
      expect(bad.status, query).toBe(400)
      expect(bad.body.error.code, query).toBe('invalid_request')
    }

    // Plugin-triggered real run via runner.startRun: accepted and filtered by triggerType=plugin.
    const started = await (server as any).ctx.get('runner').startRun({ jobCode: code, mode: 'real', triggerType: 'plugin', actor: 'admin' })
    expect(started.triggerType).toBe('plugin')
    let terminal: any
    for (let i = 0; i < 400; i++) {
      terminal = (server as any).ctx.get('runner').getRun(code, started.runSeq)
      if (terminal && ['success', 'failed', 'cancelled', 'interrupted'].includes(terminal.status)) break
      await sleep(10)
    }
    expect(terminal.status, JSON.stringify(terminal)).toBe('success')
    expect(await listSeqs('&triggerType=plugin')).toEqual([3, 4, started.runSeq].sort((a, b) => a - b))
    expect(await listSeqs('&status=failed&triggerType=plugin')).toEqual([4])
  })

  it('boots ctx.triggers/ctx.secrets at the app root (non-disableable, not a builtin), stops trigger providers in reverse order on close, and tolerates runs being disabled', async () => {
    const s = server as RunningServer
    const triggers = (s.ctx as any).get('triggers')
    const secrets = (s.ctx as any).get('secrets')
    expect(triggers).toBeTruthy()
    expect(triggers.started).toBe(true)
    expect(typeof triggers.registerProvider).toBe('function')
    expect(typeof triggers.list).toBe('function')
    const plugins = await api(token, 'GET', '/api/plugins')
    expect(plugins.body.items).toHaveLength(12)
    expect(plugins.body.items.some((p: any) => /trigger/i.test(p.name))).toBe(false)

    const events: string[] = []
    const disposeOne = triggers.registerProvider({
      id: 'lt-trigger-one',
      label: 'Trigger One',
      description: 'test provider',
      start: () => events.push('start:one'),
      stop: () => events.push('stop:one'),
    })
    const disposeTwo = triggers.registerProvider({
      id: 'lt-trigger-two',
      start: async () => { events.push('start:two') },
      stop: async () => { events.push('stop:two') },
    })
    await sleep(10)
    expect(events).toEqual(['start:one', 'start:two'])
    expect(triggers.list()).toEqual([
      { id: 'lt-trigger-one', label: 'Trigger One', description: 'test provider' },
      { id: 'lt-trigger-two' },
    ])
    const dup = (() => { try { triggers.registerProvider({ id: 'lt-trigger-one' }) } catch (e) { return e as any } })()
    expect(dup).toMatchObject({ status: 409, code: 'trigger_provider_conflict' })
    const bad = (() => { try { triggers.registerProvider({ id: '' }) } catch (e) { return e as any } })()
    expect(bad).toMatchObject({ status: 400, code: 'invalid_request' })
    const disposeTemp = triggers.registerProvider({ id: 'lt-trigger-temp', start: () => events.push('start:temp'), stop: () => events.push('stop:temp') })
    disposeTemp(); disposeTemp()
    expect(events.filter((e) => e === 'stop:temp')).toHaveLength(1)

    // Secret provider SPI via root ctx.secrets + precedence/disposer.
    const disposeSecret = secrets.registerProvider({ id: 'lt-vault', label: 'Long Vault', get: (name: string) => (name === 'lt/key' ? 'provider-secret' : undefined) })
    expect(secrets.listProviders()).toEqual([{ id: 'lt-vault', label: 'Long Vault' }])
    expect(secrets.get('secret://lt/key')).toBe('provider-secret')
    expect(secrets.require('lt/key')).toBe('provider-secret')
    secrets.set('lt/key', 'override-secret')
    expect(secrets.get('lt/key')).toBe('override-secret')
    secrets.delete('lt/key')
    expect(secrets.get('lt/key')).toBe('provider-secret')
    disposeSecret()
    expect(secrets.get('lt/key')).toBeUndefined()

    // Disabling all business plugins that require runs (scheduler, backfill, runs) leaves root runtime services intact.
    for (const name of ['@epscheduler/plugin-scheduler', '@epscheduler/plugin-backfill', '@epscheduler/plugin-runs']) {
      const off = await api(token, 'POST', '/api/plugins/disable', { name })
      expect(off.status, JSON.stringify(off.body)).toBe(200)
    }
    expect((s.ctx as any).get('triggers')).toBe(triggers)
    expect((s.ctx as any).get('secrets')).toBe(secrets)
    expect((s.ctx as any).get('process')).toBeTruthy()
    expect(triggers.list().map((p: any) => p.id)).toEqual(['lt-trigger-one', 'lt-trigger-two'])

    // Graceful app close stops providers in reverse registration order; disposers remain safe afterwards.
    await s.close()
    server = undefined
    expect(events.filter((e) => e.startsWith('stop:'))).toEqual(['stop:temp', 'stop:two', 'stop:one'])
    disposeOne(); disposeTwo()
    expect(events.filter((e) => e.startsWith('stop:'))).toEqual(['stop:temp', 'stop:two', 'stop:one'])
  })
})
