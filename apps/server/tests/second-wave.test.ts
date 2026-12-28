import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Second-Wave-Pass-2026!'
const ADMIN = '@epscheduler/plugin-admin'
const RUNS = '@epscheduler/plugin-runs'
const JOBS = '@epscheduler/plugin-jobs'
const BACKFILL = '@epscheduler/plugin-backfill'
const ALERTS = '@epscheduler/plugin-alerts'
const SETTINGS = '@epscheduler/plugin-settings'
const ALL_BUILTINS = [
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
]

let root: string
let dataDir: string
let stateFile: string
let server: RunningServer
let admin: { token: string }
let viewer: { token: string }
let editor: { token: string }
let operator: { token: string }
const savedEnv: Record<string, string | undefined> = {}

async function login(username = 'admin', password = ADMIN_PASS): Promise<{ token: string }> {
  const res = await fetch(`${server.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const text = await res.text()
  expect(res.status, text).toBe(200)
  const parsed = JSON.parse(text) as { accessToken?: string; token?: string }
  return { token: (parsed.accessToken ?? parsed.token)! }
}

async function api(token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${server.url}${path}`, {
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

describe('second wave: alert provider/API, independent backfill/alerts, settings shell', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'eps-second-wave-'))
    dataDir = join(root, 'data')
    stateFile = join(root, 'watchdog', 'state.json')
    savedEnv.EPS_WATCHDOG_STATE_FILE = process.env.EPS_WATCHDOG_STATE_FILE
    process.env.EPS_WATCHDOG_STATE_FILE = stateFile
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    admin = await login()
    for (const [username, role] of [
      ['wave-viewer', 'viewer'],
      ['wave-editor', 'editor'],
      ['wave-operator', 'operator'],
    ] as const) {
      const created = await api(admin.token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }
    viewer = await login('wave-viewer', 'Role-Pass-2026!')
    editor = await login('wave-editor', 'Role-Pass-2026!')
    operator = await login('wave-operator', 'Role-Pass-2026!')
  }, 30_000)

  afterAll(async () => {
    await server.close()
    if (savedEnv.EPS_WATCHDOG_STATE_FILE === undefined) delete process.env.EPS_WATCHDOG_STATE_FILE
    else process.env.EPS_WATCHDOG_STATE_FILE = savedEnv.EPS_WATCHDOG_STATE_FILE
    rmSync(root, { recursive: true, force: true })
  })

  it('lists 12 builtins in order with exact metadata/components; settings shell is metadata-only and admin has no web component', async () => {
    const res = await api(admin.token, 'GET', '/api/plugins')
    expect(res.status).toBe(200)
    expect(res.body.items.map((p: any) => p.name)).toEqual(ALL_BUILTINS)
    const byName = new Map<string, any>(res.body.items.map((p: any) => [p.name, p]))
    expect(byName.get(BACKFILL)).toMatchObject({
      builtin: true,
      enabled: true,
      status: 'active',
      canDisable: true,
      displayName: '批量运行',
      requires: ['jobs', 'runs'],
    })
    expect(byName.get(BACKFILL).components.map((c: any) => [c.id, c.type, c.label, c.requires])).toEqual([
      ['web:batch-runs', 'web', '批量运行', ['api:backfill']],
      ['api:backfill', 'api', 'API backfill', []],
    ])
    expect(byName.get(ALERTS)).toMatchObject({ builtin: true, enabled: true, status: 'active', canDisable: true, displayName: '告警中心', requires: [] })
    expect(byName.get(ALERTS).components.map((c: any) => [c.id, c.type, c.label, c.requires])).toEqual([
      ['node:alerts.notify', 'node', '告警', ['api:alerts']],
      ['web:alerts', 'web', '告警中心', ['api:alerts']],
      ['api:alerts', 'api', 'API alerts', []],
    ])
    expect(byName.get(SETTINGS)).toMatchObject({ builtin: true, enabled: true, status: 'active', canDisable: false, displayName: '设置', requires: [], permissions: [], nodes: [] })
    expect(byName.get(SETTINGS).components).toEqual([
      { id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] },
    ])
    expect(byName.get(RUNS).components.map((c: any) => c.id)).toEqual(['web:run-detail', 'web:runs', 'api:runs'])
    expect(byName.get(ADMIN)).toMatchObject({ displayName: '系统管理', description: '用户管理与审计查询', canDisable: true, requires: [] })
    expect(byName.get(ADMIN).components).toEqual([
      { id: 'api:audits', type: 'api', label: 'API audits', enabled: true, canDisable: true, requires: [] },
      { id: 'api:users', type: 'api', label: 'API users', enabled: true, canDisable: true, requires: [] },
    ])
    expect(byName.get(ADMIN).components.some((c: any) => c.id === 'web:system')).toBe(false)
    // Dependencies are enforced: jobs/runs cannot be disabled while backfill requires them; alerts/settings do not depend on jobs/runs.
    const blockRuns = await api(admin.token, 'POST', '/api/plugins/disable', { name: RUNS })
    expect(blockRuns.status).toBe(409)
    expect(blockRuns.body.error.code).toBe('plugin.required_by')
    expect(blockRuns.body.error.details.dependents).toEqual(expect.arrayContaining([BACKFILL]))
    const blockAlerts = await api(admin.token, 'POST', '/api/plugins/disable', { name: ALERTS })
    expect(blockAlerts.status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/alerts')).status).toBe(404)
    expect((await api(admin.token, 'GET', '/api/runs')).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/enable', { name: ALERTS })).status).toBe(200)
  })

  it('serves /api/alerts with backwards-compatible fields + freshness/kind, provider aggregation, ack audit and permissions', async () => {
    expect((await api(null, 'GET', '/api/alerts')).status).toBe(401)
    // No watchdog state file yet: unavailable is a normal, stable aggregate response.
    let res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      available: false,
      active: [],
      history: [],
      acked: {},
      lastTickAt: null,
      stale: false,
      source: 'watchdogFile',
      sources: [{ id: 'watchdogFile', label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
    })

    // Alerts are visible to users who can access the referenced job.
    const viewerMe = await api(viewer.token, 'GET', '/api/auth/me')
    const operatorMe = await api(operator.token, 'GET', '/api/auth/me')
    const editorMe = await api(editor.token, 'GET', '/api/auth/me')
    expect((await api(admin.token, 'POST', '/api/jobs', { code: 'job-a', name: 'Alert target' })).status).toBe(201)
    const grant = await api(admin.token, 'PUT', '/api/jobs/job-a/access', {
      authorizedUserIds: [viewerMe.body.user.id, operatorMe.body.user.id, editorMe.body.user.id],
    })
    expect(grant.status, JSON.stringify(grant.body)).toBe(200)

    // State file with kind + extra fields and an old tick -> active/history preserved, stale true.
    mkdirSync(join(root, 'watchdog'), { recursive: true })
    const slotEntry = {
      key: 'slot:job-a:2025-01-01:10:16', kind: 'slot', job: 'job-a', slot: '10:16', issue: 'no run detected',
      firstAt: '2025-01-01T02:16:00.000Z', lastAt: '2025-01-01T02:21:00.000Z', runSeq: null, extra: { deep: 1 },
    }
    const historyEntry = { ...slotEntry, key: 'hist:drift:1', kind: 'drift', resolvedAt: '2025-01-01T03:00:00.000Z', resolution: 'backfill' }
    const hiddenEntry = { ...slotEntry, key: 'slot:job-hidden:2025-01-01:10:16', job: 'job-hidden' }
    const hiddenHistory = { ...historyEntry, key: 'hist:job-hidden:1', job: 'job-hidden' }
    const oldTick = new Date(Date.now() - 200_000).toISOString()
    writeFileSync(stateFile, JSON.stringify({ alerts: [slotEntry, hiddenEntry], history: [historyEntry, hiddenHistory], lastTickAt: oldTick }), 'utf8')
    res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ available: true, active: [slotEntry], history: [historyEntry], acked: {}, lastTickAt: oldTick, stale: true, source: 'watchdogFile' })
    expect(res.body.active.map((a: any) => a.key)).not.toContain(hiddenEntry.key)
    const adminAlerts = await api(admin.token, 'GET', '/api/alerts')
    expect(adminAlerts.body.active.map((a: any) => a.key)).toContain(hiddenEntry.key)
    expect(adminAlerts.body.history.map((a: any) => a.key)).toContain(hiddenHistory.key)
    expect(res.body.history.map((a: any) => a.key)).not.toContain(hiddenHistory.key)
    expect(res.body.active[0].kind).toBe('slot')
    expect(res.body.history[0].kind).toBe('drift')
    expect(res.body.active[0].extra).toEqual({ deep: 1 })

    const freshTick = new Date().toISOString()
    writeFileSync(stateFile, JSON.stringify({ alerts: [slotEntry, hiddenEntry], history: [], lastTickAt: freshTick }), 'utf8')
    res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.body).toMatchObject({ available: true, lastTickAt: freshTick, stale: false })

    // Ack: viewer forbidden; editor/operator can ack (run capability); audit alert.ack; default acks.json written.
    const ackPath = `/api/alerts/${encodeURIComponent(slotEntry.key)}/ack`
    expect((await api(viewer.token, 'POST', ackPath, {})).status).toBe(403)
    expect((await api(null, 'POST', ackPath, {})).status).toBe(401)
    res = await api(operator.token, 'POST', ackPath, {})
    expect(res.status).toBe(200)
    expect((await api(operator.token, 'POST', `/api/alerts/${encodeURIComponent(hiddenEntry.key)}/ack`, {})).status).toBe(404)
    const unknownAck = await api(operator.token, 'POST', '/api/alerts/unknown-alert-key/ack', {})
    expect(unknownAck.status).toBe(404)
    expect(unknownAck.body.error.code).toBe('alert_not_found')
    expect(res.body.key).toBe(slotEntry.key)
    expect(res.body.ack.by).toBe('wave-operator')
    expect(res.body.ack.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const acksFile = join(root, 'watchdog', 'acks.json')
    expect(existsSync(acksFile)).toBe(true)
    expect(JSON.parse(readFileSync(acksFile, 'utf8'))[slotEntry.key]).toEqual(res.body.ack)
    const acksFileAfterAck = join(root, 'watchdog', 'acks.json')
    const acksData = JSON.parse(readFileSync(acksFileAfterAck, 'utf8'))
    acksData[hiddenEntry.key] = { by: 'wave-operator', at: new Date().toISOString() }
    writeFileSync(acksFileAfterAck, JSON.stringify(acksData), 'utf8')
    res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.body.acked[slotEntry.key]).toEqual({ by: 'wave-operator', at: expect.any(String) })
    expect(res.body.acked).not.toHaveProperty(hiddenEntry.key)
    const adminAlertsAfterAck = await api(admin.token, 'GET', '/api/alerts')
    expect(adminAlertsAfterAck.body.acked).toHaveProperty(hiddenEntry.key)
    const audits = await api(admin.token, 'GET', '/api/system/audits?action=alert.ack&size=10')
    expect(audits.status).toBe(200)
    expect(audits.body.items[0]).toMatchObject({ actor: 'wave-operator', action: 'alert.ack', target: slotEntry.key })
    expect(audits.body.items[0].details).toMatchObject({ key: slotEntry.key, by: 'wave-operator', at: res.body.acked[slotEntry.key].at })

    // Custom provider through ctx.alerts: register, aggregate, query by provider, custom ack, dispose.
    const alertsService = (server.ctx as any).get('alerts')
    expect(typeof alertsService?.registerProvider).toBe('function')
    const recent = new Date().toISOString()
    const customEntry = { ...slotEntry, key: 'custom:key', kind: 'api', issue: 'custom provider alert' }
    const ackCalls: Array<[string, string]> = []
    const dispose = alertsService.registerProvider({
      id: 'custom',
      label: 'Custom source',
      read: () => ({ available: true, active: [customEntry], history: [], acked: {}, lastTickAt: recent, stale: false }),
      ack: (key: string, by: string) => {
        ackCalls.push([key, by])
        return { by: `custom:${by}`, at: recent }
      },
    })
    res = await api(viewer.token, 'GET', '/api/alerts?provider=custom')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ available: true, active: [customEntry], source: 'custom', lastTickAt: recent, stale: false })
    expect(res.body.sources).toEqual([{ id: 'custom', label: 'Custom source', available: true, lastTickAt: recent, stale: false }])
    res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.body).toMatchObject({ available: true, source: 'aggregate' })
    expect(res.body.active.map((e: any) => e.key).sort()).toEqual(['custom:key', slotEntry.key].sort())
    expect(res.body.sources.map((s: any) => s.id)).toEqual(['watchdogFile', 'custom'])
    res = await api(editor.token, 'POST', `/api/alerts/${encodeURIComponent('custom:key')}/ack`, {})
    expect(res.status).toBe(200)
    expect(res.body.ack).toEqual({ by: 'custom:wave-editor', at: recent })
    expect(ackCalls).toEqual([['custom:key', 'wave-editor']])
    dispose()
    dispose()
    res = await api(viewer.token, 'GET', '/api/alerts?provider=custom')
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('alert_provider_not_found')
    res = await api(viewer.token, 'GET', '/api/alerts')
    expect(res.body.source).toBe('watchdogFile')
    expect(res.body.active.every((e: any) => e.key !== 'custom:key')).toBe(true)
  })

  it('disables backfill and alerts independently (plugin routes 404, other features stay healthy) and gates api:* components', async () => {
    // Backfill plugin off: batch routes 404, runs/jobs keep working; on restores.
    expect((await api(admin.token, 'POST', '/api/plugins/disable', { name: BACKFILL })).status).toBe(200)
    for (const [method, path, body] of [
      ['GET', '/api/backfills', undefined],
      ['POST', '/api/jobs/any/backfill/plan', {}],
      ['POST', '/api/jobs/any/backfill', {}],
    ] as const) {
      const res = await api(admin.token, method, path, body)
      expect(res.status, `${method} ${path}`).toBe(404)
      expect(res.body.error.code).toBe('not_found')
    }
    expect((await api(viewer.token, 'GET', '/api/runs')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/jobs')).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/enable', { name: BACKFILL })).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/backfills')).status).toBe(200)

    // Backfill components: web:batch-runs depends on api:backfill; gating api:backfill removes batch routes only.
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: BACKFILL, component: 'api:backfill' })).status).toBe(409)
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: BACKFILL, component: 'web:batch-runs' })).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: BACKFILL, component: 'api:backfill' })).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/backfills')).status).toBe(404)
    expect((await api(admin.token, 'POST', '/api/jobs/any/backfill/plan', {})).status).toBe(404)
    expect((await api(viewer.token, 'GET', '/api/runs')).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/enable', { name: BACKFILL, component: 'api:backfill' })).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/enable', { name: BACKFILL, component: 'web:batch-runs' })).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/backfills')).status).toBe(200)

    // Alerts components: node:alerts.notify and web:alerts require api:alerts; gate the node, then web, then api.
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: ALERTS, component: 'api:alerts' })).status).toBe(409)
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: ALERTS, component: 'node:alerts.notify' })).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/nodetypes')).body.items.some((n: any) => n.code === 'alerts.notify')).toBe(false)
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: ALERTS, component: 'web:alerts' })).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/disable', { name: ALERTS, component: 'api:alerts' })).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/alerts')).status).toBe(404)
    expect((await api(admin.token, 'POST', '/api/alerts/key/ack', {})).status).toBe(404)
    expect((await api(viewer.token, 'GET', '/api/jobs')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/backfills')).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/enable', { name: ALERTS, component: 'api:alerts' })).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/enable', { name: ALERTS, component: 'node:alerts.notify' })).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/components/enable', { name: ALERTS, component: 'web:alerts' })).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/nodetypes')).body.items.some((n: any) => n.code === 'alerts.notify')).toBe(true)
    expect((await api(viewer.token, 'GET', '/api/alerts')).status).toBe(200)

    // Alerts plugin off removes ctx.alerts; runs/backfill still work; re-enable restores it.
    expect((await api(admin.token, 'POST', '/api/plugins/disable', { name: ALERTS })).status).toBe(200)
    expect((server.ctx as any).get('alerts')).toBeUndefined()
    expect((await api(viewer.token, 'GET', '/api/alerts')).status).toBe(404)
    expect((await api(viewer.token, 'GET', '/api/runs')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/backfills')).status).toBe(200)
    expect((await api(admin.token, 'POST', '/api/plugins/enable', { name: ALERTS })).status).toBe(200)
    expect(typeof (server.ctx as any).get('alerts')?.registerProvider).toBe('function')
    expect((await api(viewer.token, 'GET', '/api/alerts')).status).toBe(200)
  })

  it('decouples the settings shell from admin: admin disable removes only users/audits APIs; settings metadata stays and is read-only', async () => {
    // Settings plugin and web:settings are read-only.
    let res = await api(admin.token, 'POST', '/api/plugins/disable', { name: SETTINGS })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('plugin.builtin_readonly')
    res = await api(admin.token, 'POST', '/api/plugins/components/disable', { name: SETTINGS, component: 'web:settings' })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('plugin.component_readonly')

    // Admin disable succeeds and removes /api/users + /api/system/audits only.
    res = await api(admin.token, 'POST', '/api/plugins/disable', { name: ADMIN })
    expect(res.status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/users')).status).toBe(404)
    expect((await api(admin.token, 'GET', '/api/system/audits')).status).toBe(404)

    const list = await api(viewer.token, 'GET', '/api/plugins')
    const settingsEntry = list.body.items.find((p: any) => p.name === SETTINGS)
    expect(settingsEntry).toMatchObject({ enabled: true, status: 'active', canDisable: false })
    expect(settingsEntry.components).toEqual([{ id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] }])
    expect(list.body.items.find((p: any) => p.name === ADMIN)).toMatchObject({ enabled: false, status: 'disabled' })

    // Kernel system routes remain readable by every authenticated role while admin is disabled.
    for (const creds of [admin, viewer, editor, operator]) {
      const info = await api(creds.token, 'GET', '/api/system/info')
      expect(info.status).toBe(200)
      expect(info.body.plugins).toBe(11)
      for (const key of ['version', 'node', 'cordis', 'uptimeSeconds', 'plugins', 'nodes']) expect(info.body).toHaveProperty(key)
      const stats = await api(creds.token, 'GET', '/api/system/stats')
      expect(stats.status).toBe(200)
      if (creds === admin) expect(typeof stats.body.users).toBe('number')
      else expect(stats.body).not.toHaveProperty('users')
    }
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
    expect((await api(null, 'GET', '/api/system/info')).status).toBe(401)
    expect((await api(viewer.token, 'GET', '/api/ext/settings')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/runs')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/backfills')).status).toBe(200)
    expect((await api(viewer.token, 'GET', '/api/alerts')).status).toBe(200)

    // Re-enable admin restores users/audits without touching settings.
    expect((await api(admin.token, 'POST', '/api/plugins/enable', { name: ADMIN })).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/users')).status).toBe(200)
    expect((await api(admin.token, 'GET', '/api/system/audits')).status).toBe(200)
  })
})
