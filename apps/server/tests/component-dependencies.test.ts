import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'ComponentDeps-Pass-2026!'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const BACKFILL = '@epscheduler/plugin-backfill'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const CATALOG = '@epscheduler/plugin-catalog'
const ASSETS = '@epscheduler/plugin-assets'
const ADMIN = '@epscheduler/plugin-admin'
const GENERAL = '@epscheduler/plugin-general'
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

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function noopDraft(code: string, nodeConfig: Record<string, unknown> = { message: 'hello' }): any {
  return {
    name: code,
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [{ nodeKey: 'noop', typeCode: 'general.noop', title: 'Noop', config: nodeConfig }], edges: [], hooks: [] },
  }
}

async function waitRun(baseUrl: string, token: string, code: string, seq: number, until: (status: string) => boolean): Promise<any> {
  const deadline = Date.now() + 8000
  for (;;) {
    const res = await api(baseUrl, token, 'GET', `/api/runs/${code}/${seq}`)
    if (res.status === 200 && until(String(res.body.status))) return res.body
    if (Date.now() > deadline) throw new Error(`run ${code}/${seq} did not reach expected status: ${JSON.stringify(res.body)}`)
    await delay(30)
  }
}

describe('component dependency validation and plugin-level component dependencies', () => {
  it('enforces component_required_by/dependency_unavailable and plugin-level required_by/dependency_unavailable with recovery workflows', async () => {
    const dir = tempDir('eps-compdeps-flow-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)

      // --- plugin-level disable: other active plugins' enabled components requiring target plugin components ---
      const blockCatalog = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: CATALOG })
      expect(blockCatalog.status).toBe(409)
      expect(blockCatalog.body.error.code).toBe('plugin.required_by')
      expect(blockCatalog.body.error.details).toMatchObject({ name: CATALOG, id: 'catalog' })
      expect(blockCatalog.body.error.details.dependents).toEqual([])
      expect(blockCatalog.body.error.details.componentDependents).toEqual([{ plugin: JOBS, component: 'web:job-editor' }])
      expect(blockCatalog.body.error.message).toContain(JOBS)

      const blockAssets = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: ASSETS })
      expect(blockAssets.status).toBe(409)
      expect(blockAssets.body.error.code).toBe('plugin.required_by')
      expect(blockAssets.body.error.details.dependents).toEqual(expect.arrayContaining([JOBS, RUNS]))
      expect(blockAssets.body.error.details.componentDependents).toEqual([{ plugin: JOBS, component: 'web:job-editor' }])

      // admin has no dependents → disabling it is allowed; settings shell is decoupled from admin.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: ADMIN })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: ADMIN })).status).toBe(200)

      // --- component disable dependents (same-plugin included) and enable dependency check ---
      const blockEditor = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })
      expect(blockEditor.status).toBe(200) // disabling web:job-editor itself has no dependents
      // With web:job-editor disabled, catalog plugin can be disabled (jobs web:jobs only needs api:jobs).
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: CATALOG })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes')).status).toBe(404)
      // Re-enabling web:job-editor while api:catalog missing fails with missing ['api:catalog'].
      const missingEditor = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })
      expect(missingEditor.status).toBe(409)
      expect(missingEditor.body.error.code).toBe('plugin.component_dependency_unavailable')
      expect(missingEditor.body.error.details).toEqual({ name: JOBS, component: 'web:job-editor', missing: ['api:catalog'] })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: CATALOG })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)

      // Component api:jobs requires dependent static web components; same-plugin dependents are listed.
      const blockJobsApi = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'api:jobs' })
      expect(blockJobsApi.status).toBe(409)
      expect(blockJobsApi.body.error.code).toBe('plugin.component_required_by')
      expect(blockJobsApi.body.error.details.dependents).toEqual([
        { plugin: JOBS, component: 'web:job-editor' },
        { plugin: JOBS, component: 'web:jobs' },
      ])
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'web:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'api:jobs' })).status).toBe(200)
      const enableWebJobsFirst = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:jobs' })
      expect(enableWebJobsFirst.status).toBe(409)
      expect(enableWebJobsFirst.body.error.code).toBe('plugin.component_dependency_unavailable')
      expect(enableWebJobsFirst.body.error.details).toEqual({ name: JOBS, component: 'web:jobs', missing: ['api:jobs'] })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'api:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:jobs' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)

      // --- plugin-level enable: jobs enabled component requires api:catalog from a disabled plugin ---
      for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS]) {
        expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name })).status, `disable ${name}`).toBe(200)
      }
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: CATALOG })).status).toBe(200)
      const jobsMissingCatalog = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: JOBS })
      expect(jobsMissingCatalog.status).toBe(409)
      expect(jobsMissingCatalog.body.error.code).toBe('plugin.dependency_unavailable')
      expect(jobsMissingCatalog.body.error.message).toContain('api:catalog')
      expect(jobsMissingCatalog.body.error.details).toMatchObject({
        name: JOBS,
        requires: ['nodes', 'assets'],
        missing: ['api:catalog'],
      })
      expect(jobsMissingCatalog.body.error.details.componentMissing).toEqual([
        { component: 'web:job-editor', requires: ['api:assets', 'api:catalog', 'api:jobs'], missing: ['api:catalog'] },
      ])
      // Failed enable rolled back: jobs stays disabled, no routes/services leaked.
      const jobsState = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === JOBS)
      expect(jobsState).toMatchObject({ enabled: false, status: 'disabled' })
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((server.ctx as any).get('jobs')).toBeUndefined()
      // Recovery: enable catalog first, then jobs, then runs/backfill/scheduler.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: CATALOG })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: JOBS })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: RUNS })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: BACKFILL })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: SCHEDULER })).status).toBe(200)

      // --- workflow: disable the page component while jobs is active, then disable jobs/catalog, then enable jobs ---
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS]) {
        expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name })).status).toBe(200)
      }
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: CATALOG })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: JOBS })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: RUNS })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: BACKFILL })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: SCHEDULER })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: CATALOG })).status).toBe(200)
      // While jobs is disabled, component toggles are still rejected with plugin.disabled.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: SCHEDULER })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: BACKFILL })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: RUNS })).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: JOBS })).status).toBe(200)
      const toggleDisabledParent = await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })
      expect(toggleDisabledParent.status).toBe(409)
      expect(toggleDisabledParent.body.error.code).toBe('plugin.disabled')
    } finally {
      await server.close()
    }
  }, 40_000)
})

describe('node component in-use protection', () => {
  it('blocks disabling nodes referenced by any published revision (even if job disabled); unused nodes can be disabled and re-enabled', async () => {
    const dir = tempDir('eps-node-inuse-published-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      // Unused node can be disabled and re-enabled.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: GENERAL, component: 'node:general.condition' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.condition')).status).toBe(404)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: GENERAL, component: 'node:general.condition' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.condition')).status).toBe(200)

      // Published revision references general.noop; disabling the job keeps its published revisions.
      const code = 'node-inuse-job'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Node in use' })).status).toBe(201)
      expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, noopDraft(code))).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${code}/disable`, {})).status).toBe(200)

      const blocked = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: GENERAL, component: 'node:general.noop' })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error.code).toBe('plugin.component_in_use')
      expect(blocked.body.error.details).toEqual({
        name: GENERAL,
        component: 'node:general.noop',
        code: 'general.noop',
        jobs: [code],
        runs: [],
      })
      expect(blocked.body.error.message).toContain('general.noop')
      // Node stays enabled/available after the rejected disable.
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === GENERAL).components.find((c: any) => c.id === 'node:general.noop')).toMatchObject({ enabled: true })
    } finally {
      await server.close()
    }
  }, 30_000)

  it('blocks disabling a node while a pending/running test run uses it, and allows it once the run is terminal without published revisions', async () => {
    const dir = tempDir('eps-node-inuse-running-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      const code = 'node-running-job'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Node running' })).status).toBe(201)
      expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, noopDraft(code, { message: 'slow', sleep_seconds: 5 }))).status).toBe(200)
      const run = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'test', params: {} })
      expect(run.status, JSON.stringify(run.body)).toBe(201)
      const seq = run.body.runSeq
      await waitRun(server.url, admin.token, code, seq, (status) => status === 'running')
      const blocked = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: GENERAL, component: 'node:general.noop' })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error.code).toBe('plugin.component_in_use')
      expect(blocked.body.error.details).toEqual({
        name: GENERAL,
        component: 'node:general.noop',
        code: 'general.noop',
        jobs: [],
        runs: [`${code}/${seq}`],
      })
      // Stop the run; once terminal and without any published revision, the node can be disabled.
      const stopped = await api(server.url, admin.token, 'POST', `/api/runs/${code}/${seq}/stop`, {})
      expect([200, 409]).toContain(stopped.status)
      await waitRun(server.url, admin.token, code, seq, (status) => ['success', 'failed', 'cancelled', 'interrupted'].includes(status))
      const allowed = await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: GENERAL, component: 'node:general.noop' })
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(404)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: GENERAL, component: 'node:general.noop' })).status).toBe(200)
      expect((await api(server.url, admin.token, 'GET', '/api/nodetypes/general.noop')).status).toBe(200)
    } finally {
      await server.close()
    }
  }, 30_000)
})
