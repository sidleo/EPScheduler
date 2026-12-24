import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Split-Builtins-Pass-2026!'
const NAMES = {
  general: '@epscheduler/plugin-general',
  nodes: '@epscheduler/plugin-nodes',
  assets: '@epscheduler/plugin-assets',
  jobs: '@epscheduler/plugin-jobs',
  runs: '@epscheduler/plugin-runs',
  backfill: '@epscheduler/plugin-backfill',
  alerts: '@epscheduler/plugin-alerts',
  scheduler: '@epscheduler/plugin-scheduler',
  catalog: '@epscheduler/plugin-catalog',
  plugins: '@epscheduler/plugin-plugins',
  settings: '@epscheduler/plugin-settings',
  admin: '@epscheduler/plugin-admin',
} as const
const ALL_BUILTINS = [NAMES.general, NAMES.nodes, NAMES.assets, NAMES.jobs, NAMES.runs, NAMES.backfill, NAMES.alerts, NAMES.scheduler, NAMES.catalog, NAMES.plugins, NAMES.settings, NAMES.admin]
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<{ token: string }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return { token: ((await res.json()) as { accessToken: string }).accessToken }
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

const EXTERNAL_JOBS = '@acme/plugin-jobs'
const EXTERNAL_JOBS_ENTRY = `
export default {
  name: 'acme-jobs-replacement',
  inject: ['extensions'],
  apply(ctx, config) {
    const owner = config.epsPlugin
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { method: 'GET', path: '/replacement', handler: () => ({ replacement: true, pluginId: owner.id }) }))
    ctx.effect(() => ctx.extensions.registerCliCommand(owner, { name: 'replacement', summary: 'replacement command', handler: () => ({ ok: true }) }))
  },
}
`

async function installRelease(baseUrl: string, token: string, release: ReturnType<typeof buildRelease>, pkg: string): Promise<{ status: number; body: any }> {
  const resolved = await api(baseUrl, token, 'POST', '/api/plugins/resolve-bundle', { path: release.dir })
  expect(resolved.status).toBe(200)
  const candidate = resolved.body.plugins.find((p: any) => p.name === pkg)
  expect(candidate).toBeTruthy()
  return api(baseUrl, token, 'POST', '/api/plugins/install-bundle', {
    path: release.dir,
    package: pkg,
    confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
  })
}

describe('split built-in plugins: dependency validation, route groups and recovery', () => {
  const dataDir = tempDir('eps-split-deps-')
  let server: RunningServer
  let admin: { token: string }
  let editor: { token: string }
  let viewer: { token: string }

  it('lists twelve builtins with requires, enforces required_by/dependency_unavailable and toggles route groups', async () => {
    server = await start(dataDir)
    try {
      admin = await login(server.url)
      for (const [username, role] of [
        ['split-editor', 'editor'],
        ['split-viewer', 'viewer'],
      ] as const) {
        const created = await api(server.url, admin.token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })
        expect(created.status, JSON.stringify(created.body)).toBe(201)
      }
      editor = await login(server.url, 'split-editor', 'Role-Pass-2026!')
      viewer = await login(server.url, 'split-viewer', 'Role-Pass-2026!')

      const list = await api(server.url, admin.token, 'GET', '/api/plugins')
      expect(list.status).toBe(200)
      expect(list.body.items.map((p: any) => p.name)).toEqual(ALL_BUILTINS)
      const byName = (name: string) => list.body.items.find((p: any) => p.name === name)
      expect(byName(NAMES.general)).toMatchObject({ builtin: true, canDisable: false, requires: [] })
      expect(byName(NAMES.nodes)).toMatchObject({ builtin: true, canDisable: false, requires: [], displayName: '节点注册表' })
      expect(byName(NAMES.assets)).toMatchObject({ builtin: true, canDisable: true, requires: [], displayName: '代码资源' })
      expect(byName(NAMES.jobs)).toMatchObject({ builtin: true, canDisable: true, requires: ['nodes', 'assets'], displayName: '作业管理' })
      expect(byName(NAMES.runs)).toMatchObject({ builtin: true, canDisable: true, requires: ['nodes', 'assets', 'jobs'], displayName: '运行与历史' })
      expect(byName(NAMES.backfill)).toMatchObject({ builtin: true, canDisable: true, requires: ['jobs', 'runs'], displayName: '批量运行' })
      expect(byName(NAMES.alerts)).toMatchObject({ builtin: true, canDisable: true, requires: [], displayName: '告警中心' })
      expect(byName(NAMES.scheduler)).toMatchObject({ builtin: true, canDisable: true, requires: ['jobs', 'runs'], displayName: '调度器' })
      expect(byName(NAMES.catalog)).toMatchObject({ builtin: true, canDisable: true, requires: ['nodes'], displayName: '节点目录' })
      expect(byName(NAMES.plugins)).toMatchObject({ builtin: true, canDisable: false, requires: [], displayName: '插件管理' })
      expect(byName(NAMES.settings)).toMatchObject({ builtin: true, canDisable: false, requires: [], displayName: '设置' })
      expect(byName(NAMES.admin)).toMatchObject({ builtin: true, canDisable: true, requires: [], displayName: '系统管理' })
      expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
      expect(server.ctx.db.all('SELECT name FROM plugin_versions')).toEqual([])
      const info = await api(server.url, viewer.token, 'GET', '/api/system/info')
      expect(info.body.plugins).toBe(12)

      // All business groups are served while their builtins are enabled.
      expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/runtime-environments')).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/runs')).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/assets/code?path=x.js')).status).toBe(404)
      expect((await api(server.url, viewer.token, 'GET', '/api/assets/code?path=x.js')).body.error.code).toBe('asset_not_found')

      // Readonly builtins cannot be disabled through the API.
      for (const name of [NAMES.general, NAMES.nodes, NAMES.plugins]) {
        for (const action of ['enable', 'disable', 'rollback', 'remove']) {
          const res = await api(server.url, admin.token, 'POST', `/api/plugins/${action}`, { name, version: '1.0.0' })
          expect(res.status, `${action} ${name}`).toBe(409)
          expect(res.body.error.code).toBe('plugin.builtin_readonly')
        }
      }
      // Active dependents block disabling; error lists dependent names without cascading.
      const jobsBlocked = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.jobs })
      expect(jobsBlocked.status).toBe(409)
      expect(jobsBlocked.body.error.code).toBe('plugin.required_by')
      expect(jobsBlocked.body.error.details).toMatchObject({ name: NAMES.jobs, id: 'jobs' })
      expect(jobsBlocked.body.error.details.dependents).toEqual(expect.arrayContaining([NAMES.runs, NAMES.backfill, NAMES.scheduler]))
      const runsBlocked = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.runs })
      expect(runsBlocked.status).toBe(409)
      expect(runsBlocked.body.error.code).toBe('plugin.required_by')
      expect(runsBlocked.body.error.details.dependents).toEqual(expect.arrayContaining([NAMES.backfill, NAMES.scheduler]))
      const assetsBlocked = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.assets })
      expect(assetsBlocked.status).toBe(409)
      expect(assetsBlocked.body.error.code).toBe('plugin.required_by')
      expect(assetsBlocked.body.error.details.dependents).toEqual(expect.arrayContaining([NAMES.jobs, NAMES.runs]))
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)

      // Disable scheduler first: independent, has no dependents.
      const offScheduler = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.scheduler })
      expect(offScheduler.status, JSON.stringify(offScheduler.body)).toBe(200)
      expect(offScheduler.body).toMatchObject({ enabled: false, status: 'disabled', requires: ['jobs', 'runs'] })
      expect((server.ctx as any).get('scheduler')).toBeUndefined()

      // Disable backfill independently: its routes 404 while runs/jobs keep working; backfill service is gone.
      const offBackfill = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.backfill })
      expect(offBackfill.status, JSON.stringify(offBackfill.body)).toBe(200)
      for (const [method, path, body] of [
        ['POST', '/api/jobs/any/backfill/plan', {}],
        ['POST', '/api/jobs/any/backfill', {}],
        ['GET', '/api/backfills', undefined],
      ] as const) {
        const res = await api(server.url, admin.token, method, path, body)
        expect(res.status, `${method} ${path}`).toBe(404)
        expect(res.body.error.code).toBe('not_found')
      }
      expect((server.ctx as any).get('backfill')).toBeUndefined()
      expect((await api(server.url, admin.token, 'GET', '/api/runs')).status).toBe(200)

      // Disable runs: its routes 404 while jobs/catalog routes keep working; runner service is gone.
      const offRuns = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.runs })
      expect(offRuns.status).toBe(200)
      for (const [method, path, body] of [
        ['GET', '/api/runs', undefined],
        ['POST', '/api/jobs/any/runs', { mode: 'test' }],
        ['GET', '/api/runs/any/1', undefined],
      ] as const) {
        const res = await api(server.url, admin.token, method, path, body)
        expect(res.status, `${method} ${path}`).toBe(404)
        expect(res.body.error.code).toBe('not_found')
      }
      expect((server.ctx as any).get('runner')).toBeUndefined()
      expect((await api(server.url, viewer.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/system/info')).status).toBe(200)

      // Disable jobs: all jobs/transfer/webhook routes 404, jobs/graph services gone; catalog still works.
      const offJobs = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.jobs })
      expect(offJobs.status).toBe(200)
      for (const [method, path, body] of [
        ['GET', '/api/jobs', undefined],
        ['GET', '/api/jobs/some-job', undefined],
        ['POST', '/api/transfer/import/preview', { yaml: 'x' }],
        ['POST', '/webhook/any-token', {}],
        ['POST', '/api/webhooks/any-token', {}],
        ['POST', '/api/hooks/any-token', {}],
      ] as const) {
        const res = await api(server.url, admin.token, method, path, body)
        expect(res.status, `${method} ${path}`).toBe(404)
        expect(res.body.error.code).toBe('not_found')
      }
      expect((server.ctx as any).get('jobs')).toBeUndefined()
      expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)

      // Assets can now be disabled; its routes disappear while catalog still works.
      const offAssets = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.assets })
      expect(offAssets.status).toBe(200)
      expect((await api(server.url, editor.token, 'GET', '/api/assets/code?path=x.js')).status).toBe(404)
      expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)

      // Catalog can be disabled independently of nodes; its routes 404 but node service remains for others.
      const offCatalog = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: NAMES.catalog })
      expect(offCatalog.status).toBe(200)
      for (const path of ['/api/nodetypes', '/api/nodetypes/general.noop', '/api/runtime-environments']) {
        const res = await api(server.url, admin.token, 'GET', path)
        expect(res.status, path).toBe(404)
        expect(res.body.error.code).toBe('not_found')
      }
      expect((server.ctx as any).get('nodes')).toBeTruthy()

      // Enabling a builtin with missing requirements → 409 dependency_unavailable details.missing.
      const missing = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })
      expect(missing.status).toBe(409)
      expect(missing.body.error.code).toBe('plugin.dependency_unavailable')
      expect(missing.body.error.details).toMatchObject({ name: NAMES.jobs, requires: ['nodes', 'assets'], missing: ['assets'] })
      expect((await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === NAMES.jobs)).toMatchObject({ enabled: false, status: 'disabled' })

      // Enable in dependency order; each group's routes/services recover.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.assets })).status).toBe(200)
      expect((await api(server.url, editor.token, 'GET', '/api/assets/code?path=x.js')).status).toBe(404) // route restored, file just absent
      // jobs web:job-editor is still enabled and requires api:catalog (from the disabled catalog plugin).
      const jobsMissingComponent = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })
      expect(jobsMissingComponent.status).toBe(409)
      expect(jobsMissingComponent.body.error.code).toBe('plugin.dependency_unavailable')
      expect(jobsMissingComponent.body.error.details).toMatchObject({ name: NAMES.jobs, missing: ['api:catalog'] })
      expect(jobsMissingComponent.body.error.details.componentMissing).toEqual([
        { component: 'web:job-editor', requires: ['api:assets', 'api:catalog', 'api:jobs'], missing: ['api:catalog'] },
      ])
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.catalog })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.runs })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/runs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.backfill })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/backfills')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: NAMES.scheduler })).status).toBe(200)
      expect((server.ctx as any).get('scheduler')).toBeTruthy()
      expect((await api(server.url, viewer.token, 'GET', '/api/nodetypes')).status).toBe(200)
      expect((await api(server.url, viewer.token, 'GET', '/api/runtime-environments')).status).toBe(200)
      const finalInfo = await api(server.url, viewer.token, 'GET', '/api/system/info')
      expect(finalInfo.body.plugins).toBe(12)
    } finally {
      await server.close()
    }
  }, 30_000)
})

describe('builtin state persistence and same-id external replacement', () => {
  it('persists disabled jobs and lets an external @acme/plugin-jobs replace it across restart, then restores the builtin', async () => {
    const dataDir = tempDir('eps-split-replace-')
    const release = buildRelease(
      [{ name: EXTERNAL_JOBS, version: '1.0.0', displayName: 'Acme Jobs', nodes: [], entrySource: EXTERNAL_JOBS_ENTRY, permissions: [] }],
      { release: 'replace.jobs.1' },
    )
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dataDir)
      let creds = await login(first.url)
      // Disable dependents then jobs (persisted).
      for (const name of [NAMES.scheduler, NAMES.backfill, NAMES.runs, NAMES.jobs]) {
        const res = await api(first.url, creds.token, 'POST', '/api/plugins/disable', { name })
        expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200)
      }
      const installed = await installRelease(first.url, creds.token, release, EXTERNAL_JOBS)
      expect(installed.status, JSON.stringify(installed.body)).toBe(200)
      expect(installed.body).toMatchObject({ name: EXTERNAL_JOBS, version: '1.0.0', enabled: true, status: 'active', builtin: false })
      const list1 = await api(first.url, creds.token, 'GET', '/api/plugins')
      expect(list1.body.items.map((p: any) => p.name)).toEqual([...ALL_BUILTINS, EXTERNAL_JOBS])
      expect(list1.body.items.find((p: any) => p.name === NAMES.jobs)).toMatchObject({ enabled: false, status: 'disabled', builtin: true, requires: ['nodes', 'assets'] })
      expect(list1.body.items.find((p: any) => p.name === EXTERNAL_JOBS)).toMatchObject({ enabled: true, status: 'active', builtin: false, requires: [] })
      // Replacement is active on id "jobs": its ext API/CLI work, original builtin routes and extension pages are gone.
      const extApi = await api(first.url, creds.token, 'GET', '/api/ext/api/jobs/replacement')
      expect(extApi.status, JSON.stringify(extApi.body)).toBe(200)
      expect(extApi.body).toEqual({ replacement: true, pluginId: 'jobs' })
      expect((await api(first.url, creds.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(first.url, creds.token, 'GET', '/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'jobs' && c.name === 'replacement')).toBe(true)
      expect(first.ctx.db.get<{ enabled: number }>('SELECT enabled FROM builtin_plugin_state WHERE name = ?', [NAMES.jobs])).toEqual({ enabled: 0 })
      expect(first.ctx.db.all('SELECT name FROM plugins')).toEqual([{ name: EXTERNAL_JOBS }])
      // Builtin id is still reserved on enable while the replacement is active.
      const conflict = await api(first.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })
      expect(conflict.status).toBe(409)
      expect(conflict.body.error.code).toBe('plugin.extension_id_conflict')
      expect(conflict.body.error.message).toMatch(/jobs/)
      expect((await api(first.url, creds.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === NAMES.jobs)).toMatchObject({ enabled: false, status: 'disabled' })
      await first.close()
      first = undefined

      // Restart: builtin disabled state persists, external replacement restored and active.
      second = await start(dataDir)
      creds = await login(second.url)
      const list2 = await api(second.url, creds.token, 'GET', '/api/plugins')
      expect(list2.body.items.map((p: any) => p.name)).toEqual([...ALL_BUILTINS, EXTERNAL_JOBS])
      expect(list2.body.items.find((p: any) => p.name === NAMES.jobs)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(list2.body.items.find((p: any) => p.name === NAMES.runs)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(list2.body.items.find((p: any) => p.name === NAMES.backfill)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(list2.body.items.find((p: any) => p.name === NAMES.scheduler)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(list2.body.items.find((p: any) => p.name === NAMES.assets)).toMatchObject({ enabled: true, status: 'active' })
      expect(list2.body.items.find((p: any) => p.name === EXTERNAL_JOBS)).toMatchObject({ enabled: true, status: 'active', builtin: false })
      expect((await api(second.url, creds.token, 'GET', '/api/ext/api/jobs/replacement')).body).toEqual({ replacement: true, pluginId: 'jobs' })
      expect((await api(second.url, creds.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(second.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })).status).toBe(409)
      // Enabling a dependent still requires its dependency (runs needs jobs; jobs id is provided by active external → runs may try, but scheduler requires runs).
      expect(second.ctx.db.get<{ enabled: number }>('SELECT enabled FROM builtin_plugin_state WHERE name = ?', [NAMES.jobs])).toEqual({ enabled: 0 })

      // Remove the external replacement; the builtin can now be re-enabled in dependency order.
      const removed = await api(second.url, creds.token, 'POST', '/api/plugins/remove', { name: EXTERNAL_JOBS })
      expect(removed.status, JSON.stringify(removed.body)).toBe(204)
      expect((await api(second.url, creds.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(second.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })).status).toBe(200)
      expect((await api(second.url, creds.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(second.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.runs })).status).toBe(200)
      expect((await api(second.url, creds.token, 'GET', '/api/runs')).status).toBe(200)
      expect((await api(second.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.backfill })).status).toBe(200)
      expect((await api(second.url, creds.token, 'GET', '/api/backfills')).status).toBe(200)
      expect((await api(second.url, creds.token, 'POST', '/api/plugins/enable', { name: NAMES.scheduler })).status).toBe(200)
      expect((serverService(second, 'scheduler'))).toBeTruthy()
      expect(second.ctx.db.get<{ enabled: number }>('SELECT enabled FROM builtin_plugin_state WHERE name = ?', [NAMES.jobs])).toEqual({ enabled: 1 })
      expect(second.ctx.db.all('SELECT name FROM plugins')).toEqual([])

      // Installing an external package with the same derived id while the builtin is enabled → 409 extension_id_conflict.
      const conflictInstall = await installRelease(second.url, creds.token, release, EXTERNAL_JOBS)
      expect(conflictInstall.status, JSON.stringify(conflictInstall.body)).toBe(409)
      expect(conflictInstall.body.error.code).toBe('plugin.extension_id_conflict')
      expect(conflictInstall.body.error.message).toMatch(/Plugin id "jobs" is already in use/)
      expect((await api(second.url, creds.token, 'GET', '/api/jobs')).status).toBe(200)
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 40_000)
})

describe('inconsistent persisted builtin states are normalised on restart (F-1)', () => {
  it('marks a pending builtin with still-missing dependencies as failed instead of active, and does not count it active', async () => {
    const dataDir = tempDir('eps-split-inconsistent-')
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dataDir)
      const creds = await login(first.url)
      // Simulate a manually corrupted/inconsistent state: jobs persisted enabled but assets disabled,
      // with runs/scheduler disabled (normal API cannot produce this due to required_by checks).
      first.ctx.db.run("INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, 1, '2026-01-01T00:00:00.000Z') ON CONFLICT(name) DO UPDATE SET enabled = 1", [NAMES.jobs])
      first.ctx.db.run("INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, 0, '2026-01-01T00:00:00.000Z') ON CONFLICT(name) DO UPDATE SET enabled = 0", [NAMES.assets])
      for (const n of [NAMES.scheduler, NAMES.backfill, NAMES.runs]) {
        first.ctx.db.run("INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, 0, '2026-01-01T00:00:00.000Z') ON CONFLICT(name) DO UPDATE SET enabled = 0", [n])
      }
      void creds
      await first.close()
      first = undefined

      second = await start(dataDir)
      const c2 = await login(second.url)
      const list = await api(second.url, c2.token, 'GET', '/api/plugins')
      const jobs = list.body.items.find((p: any) => p.name === NAMES.jobs)
      expect(jobs).toMatchObject({ enabled: false, status: 'failed' })
      expect(String(jobs.error)).toMatch(/Missing dependencies: assets/)
      expect((await api(second.url, c2.token, 'GET', '/api/jobs')).status).toBe(404)
      const info = await api(second.url, c2.token, 'GET', '/api/system/info')
      // Active builtins: general, nodes, alerts, catalog, plugins, settings, admin = 7 (jobs/backfill failed, assets/runs/scheduler disabled).
      expect(info.body.plugins).toBe(7)
      // Enabling still fails cleanly while the dependency is missing.
      const denied = await api(second.url, c2.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })
      expect(denied.status).toBe(409)
      expect(denied.body.error.code).toBe('plugin.dependency_unavailable')
      expect(denied.body.error.details.missing).toEqual(['assets'])
      // Recover by enabling the dependency first.
      expect((await api(second.url, c2.token, 'POST', '/api/plugins/enable', { name: NAMES.assets })).status).toBe(200)
      expect((await api(second.url, c2.token, 'POST', '/api/plugins/enable', { name: NAMES.jobs })).status).toBe(200)
      expect((await api(second.url, c2.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(second.url, c2.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === NAMES.jobs)).toMatchObject({ enabled: true, status: 'active' })
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 30_000)
})

function serverService(server: RunningServer, name: string): unknown {
  try {
    return (server.ctx as unknown as { get?: (n: string) => unknown }).get?.(name)
  } catch {
    return undefined
  }
}
