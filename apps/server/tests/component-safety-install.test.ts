import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'SafetyInstall-Pass-2026!'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

async function login(baseUrl: string): Promise<{ token: string }> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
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

async function install(baseUrl: string, token: string, release: ReturnType<typeof buildRelease>, pkg: string): Promise<{ status: number; body: any }> {
  const resolved = await api(baseUrl, token, 'POST', '/api/plugins/resolve-bundle', { path: release.dir })
  expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
  const candidate = resolved.body.plugins.find((p: any) => p.name === pkg)
  expect(candidate).toBeTruthy()
  return api(baseUrl, token, 'POST', '/api/plugins/install-bundle', {
    path: release.dir,
    package: pkg,
    confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
  })
}

const PAGE_ENTRY = (requires?: string[]): string => `
export default {
  name: 'safety-page',
  inject: ['extensions'],
  apply(ctx, config) {
    const owner = config.epsPlugin
    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'home', label: '${requires ? '依赖页' : '普通页'}', entry: 'index.html'${requires ? `, componentRequires: ${JSON.stringify(requires)}` : ''} }))
  },
}
`
const EMPTY_ENTRY = `export default { name: 'safety-empty', apply() {} }\n`
const EXTRA = { 'web/index.html': '<html><body>safety</body></html>' }

describe('F-1: dependency validation on install, rollback and init recovery', () => {
  it('rejects a first install whose component requires a missing dependency, leaves a failed record without active state/extensions, and allows removing it', async () => {
    const dir = tempDir('eps-safety-install-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      const pkg = '@dep/plugin-missing'
      const release = buildRelease(
        [{ name: pkg, version: '1.0.0', displayName: 'Missing Dep Plugin', nodes: [], entrySource: PAGE_ENTRY(['api:missing']), extraFiles: EXTRA }],
        { release: 'missing.1' },
      )
      const res = await install(server.url, admin.token, release, pkg)
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('plugin.dependency_unavailable')
      expect(res.body.error.details).toEqual({
        name: pkg,
        requires: [],
        missing: ['api:missing'],
        componentMissing: [{ component: 'web:home', requires: ['api:missing'], missing: ['api:missing'] }],
      })
      // Failed install record is retained for diagnostics but inactive; no extension page is exposed.
      const entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry).toMatchObject({ enabled: false, status: 'failed' })
      expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'missing')).toBe(false)
      expect((server.ctx as any).get('extensions').inferComponents(pkg).length).toBe(0)
      // Remove failed record → no leftover plugin / version / component state rows.
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: pkg })).status).toBe(204)
      expect((await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.some((p: any) => p.name === pkg)).toBe(false)
      expect(server.ctx.db.all('SELECT name FROM plugins')).toEqual([])
      expect(server.ctx.db.all('SELECT plugin_name FROM plugin_component_state')).toEqual([])
    } finally {
      await server.close()
    }
  }, 30_000)

  it('rejects a first install whose manifest plugin requires is missing', async () => {
    const dir = tempDir('eps-safety-manifest-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      const pkg = '@dep/plugin-manifest-req'
      const release = buildRelease(
        [
          {
            name: pkg,
            version: '1.0.0',
            displayName: 'Manifest Req Plugin',
            nodes: [],
            entrySource: EMPTY_ENTRY,
            packageJsonOverrides: {
              epscheduler: {
                apiVersion: 1,
                displayName: 'Manifest Req Plugin',
                description: 'requires missing plugin id',
                permissions: [],
                nodes: [],
                requires: ['missing-plugin-id'],
              },
            },
          },
        ],
        { release: 'manifestreq.1' },
      )
      const res = await install(server.url, admin.token, release, pkg)
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('plugin.dependency_unavailable')
      expect(res.body.error.details).toMatchObject({ name: pkg, requires: ['missing-plugin-id'], missing: ['missing-plugin-id'] })
      const entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry).toMatchObject({ enabled: false, status: 'failed' })
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: pkg })).status).toBe(204)
    } finally {
      await server.close()
    }
  }, 30_000)

  it('rejects a rollback whose target version has an unsatisfied component dependency and restores the previous active version', async () => {
    const dir = tempDir('eps-safety-rollback-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      const pkg = '@dep/plugin-rollback'
      const v1 = buildRelease([{ name: pkg, version: '1.0.0', displayName: 'Rollback Plugin', nodes: [], entrySource: PAGE_ENTRY(), extraFiles: EXTRA }], { release: 'rollback.1' })
      const v2 = buildRelease(
        [{ name: pkg, version: '2.0.0', displayName: 'Rollback Plugin', nodes: [], entrySource: PAGE_ENTRY(['api:missing']), extraFiles: EXTRA }],
        { release: 'rollback.2' },
      )
      expect((await install(server.url, admin.token, v1, pkg)).status).toBe(200)
      const installed2 = await install(server.url, admin.token, v2, pkg)
      expect(installed2.status, JSON.stringify(installed2.body)).toBe(200)
      expect(installed2.body).toMatchObject({ activeVersion: '1.0.0', installedVersions: ['1.0.0', '2.0.0'] })
      const rollback = await api(server.url, admin.token, 'POST', '/api/plugins/rollback', { name: pkg, version: '2.0.0' })
      expect(rollback.status, JSON.stringify(rollback.body)).toBe(409)
      expect(rollback.body.error.code).toBe('plugin.dependency_unavailable')
      expect(rollback.body.error.details).toEqual({
        name: pkg,
        requires: [],
        missing: ['api:missing'],
        componentMissing: [{ component: 'web:home', requires: ['api:missing'], missing: ['api:missing'] }],
      })
      // Previous active version is restored; the bad version is not active and its page is not exposed.
      const entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
      const pages = (await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.filter((p: any) => p.pluginId === 'rollback')
      expect(pages.map((p: any) => p.id)).toEqual(['home'])
      expect(pages[0].label).toBe('普通页')
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: pkg })).status).toBe(204)
    } finally {
      await server.close()
    }
  }, 30_000)

  it('fails a persisted external plugin on startup when its enabled component requires a component from a disabled builtin (no active illusion)', async () => {
    const dir = tempDir('eps-safety-init-')
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dir)
      let admin = await login(first.url)
      const pkg = '@dep/plugin-init-dep'
      const release = buildRelease(
        [{ name: pkg, version: '1.0.0', displayName: 'Init Dependency Plugin', nodes: [], entrySource: PAGE_ENTRY(['api:jobs']), extraFiles: EXTRA }],
        { release: 'initdep.1' },
      )
      const installed = await install(first.url, admin.token, release, pkg)
      expect(installed.status, JSON.stringify(installed.body)).toBe(200)
      expect(installed.body.status).toBe('active')
      await first.close()
      first = undefined

      // Simulate legacy/inconsistent state: builtin jobs (and its dependents) disabled while external plugin
      // stays enabled and still requires api:jobs.
      const raw = new DatabaseSync(join(dir, 'eps.db'))
      try {
        for (const name of [JOBS, RUNS, SCHEDULER]) {
          raw.prepare(
            "INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, 0, '2026-01-01T00:00:00.000Z') ON CONFLICT(name) DO UPDATE SET enabled = 0",
          ).run(name)
        }
      } finally {
        raw.close()
      }

      second = await start(dir)
      admin = await login(second.url)
      const list = await api(second.url, admin.token, 'GET', '/api/plugins')
      const entry = list.body.items.find((p: any) => p.name === pkg)
      expect(entry).toMatchObject({ enabled: false, status: 'failed' })
      expect(String(entry.error)).toContain('api:jobs')
      expect((await api(second.url, admin.token, 'GET', '/api/jobs')).status).toBe(404)
      expect((await api(second.url, admin.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'init-dep')).toBe(false)
      expect(list.body.items.find((p: any) => p.name === JOBS)).toMatchObject({ enabled: false, status: 'disabled' })
      expect((await api(second.url, admin.token, 'POST', '/api/plugins/remove', { name: pkg })).status).toBe(204)
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 40_000)
})

describe('F-2: active plugin inferred component cache replaces ghost entries with an empty inference set', () => {
  it('rollback/upgrade from a plugin version with a web page to a version with zero extension contributions removes the old component', async () => {
    const dir = tempDir('eps-safety-ghost-')
    const server = await start(dir)
    try {
      const admin = await login(server.url)
      const pkg = '@ghost/plugin-ghost'
      const v1 = buildRelease([{ name: pkg, version: '1.0.0', displayName: 'Ghost Plugin', nodes: [], entrySource: PAGE_ENTRY(), extraFiles: EXTRA }], { release: 'ghost.1' })
      const v2 = buildRelease([{ name: pkg, version: '2.0.0', displayName: 'Ghost Plugin', nodes: [], entrySource: EMPTY_ENTRY }], { release: 'ghost.2' })
      expect((await install(server.url, admin.token, v1, pkg)).status).toBe(200)
      let entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry.components.map((c: any) => c.id)).toEqual(['web:home'])
      expect((await install(server.url, admin.token, v2, pkg)).status).toBe(200)
      // Rollback to v2: active version has no web/api/cli contributions → components must be [] (no ghost web:home).
      const rolled = await api(server.url, admin.token, 'POST', '/api/plugins/rollback', { name: pkg, version: '2.0.0' })
      expect(rolled.status, JSON.stringify(rolled.body)).toBe(200)
      expect(rolled.body.activeVersion).toBe('2.0.0')
      entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry.components).toEqual([])
      expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'ghost')).toBe(false)
      // Roll back to v1: fresh registrations restore the component metadata.
      const back = await api(server.url, admin.token, 'POST', '/api/plugins/rollback', { name: pkg, version: '1.0.0' })
      expect(back.status, JSON.stringify(back.body)).toBe(200)
      entry = (await api(server.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === pkg)
      expect(entry.components.map((c: any) => c.id)).toEqual(['web:home'])
      expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'ghost')).toBe(true)
      expect((await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: pkg })).status).toBe(204)
    } finally {
      await server.close()
    }
  }, 30_000)
})

describe('G-1/G-2 init consistency refinements', () => {
  it('G-1: restores reverse-ordered multi-level external dependencies across retry rounds', async () => {
    const dir = tempDir('eps-safety-chain-')
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dir)
      let admin = await login(first.url)
      const mk = (id: string, requires?: string[]) =>
        buildRelease(
          [
            {
              name: `@chain/plugin-${id}`,
              version: '1.0.0',
              displayName: `Chain ${id}`,
              nodes: [],
              entrySource: EMPTY_ENTRY,
              packageJsonOverrides: {
                epscheduler: {
                  apiVersion: 1,
                  displayName: `Chain ${id}`,
                  description: 'dependency chain plugin',
                  permissions: [],
                  nodes: [],
                  ...(requires ? { requires } : {}),
                },
              },
            },
          ],
          { release: `chain.${id}` },
        )
      // Install in dependency order: c (no deps), b requires c, a requires b.
      expect((await install(first.url, admin.token, mk('c'), '@chain/plugin-c')).status).toBe(200)
      expect((await install(first.url, admin.token, mk('b', ['c']), '@chain/plugin-b')).status).toBe(200)
      expect((await install(first.url, admin.token, mk('a', ['b']), '@chain/plugin-a')).status).toBe(200)
      await first.close()
      first = undefined
      // Force startup row order to A,B,C (reverse dependency order) by negating SQLite rowids.
      const raw = new DatabaseSync(join(dir, 'eps.db'))
      try {
        raw.exec('UPDATE plugins SET rowid = -rowid')
      } finally {
        raw.close()
      }
      second = await start(dir)
      admin = await login(second.url)
      const items = (await api(second.url, admin.token, 'GET', '/api/plugins')).body.items
      for (const id of ['a', 'b', 'c']) {
        expect(items.find((p: any) => p.name === `@chain/plugin-${id}`), `chain ${id}`).toMatchObject({ enabled: true, status: 'active' })
      }
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 30_000)

  it('G-2: auto-disables a persisted-enabled builtin component when its dependency is missing at startup', async () => {
    const dir = tempDir('eps-safety-builtin-component-')
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    try {
      first = await start(dir)
      await first.close()
      first = undefined
      // Simulate inconsistent legacy state: catalog builtin plugin disabled while jobs web:job-editor
      // remains persisted-enabled (normal API cannot produce this because required_by blocks it).
      const raw = new DatabaseSync(join(dir, 'eps.db'))
      try {
        raw.prepare("INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES ('@epscheduler/plugin-catalog', 0, '2026-01-01T00:00:00.000Z')").run()
      } finally {
        raw.close()
      }
      second = await start(dir)
      const admin = await login(second.url)
      const list = (await api(second.url, admin.token, 'GET', '/api/plugins')).body.items
      expect(list.find((p: any) => p.name === '@epscheduler/plugin-catalog')).toMatchObject({ enabled: false, status: 'disabled' })
      const jobs = list.find((p: any) => p.name === JOBS)
      expect(jobs).toMatchObject({ enabled: true, status: 'active' })
      expect(jobs.components.find((c: any) => c.id === 'web:job-editor')).toMatchObject({ enabled: false })
      expect(jobs.components.find((c: any) => c.id === 'web:jobs')).toMatchObject({ enabled: true })
      expect(second.ctx.db.get<{ enabled: number }>('SELECT enabled FROM plugin_component_state WHERE plugin_name = ? AND component_id = ?', [JOBS, 'web:job-editor'])).toEqual({ enabled: 0 })
      expect((await api(second.url, admin.token, 'GET', '/api/nodetypes')).status).toBe(404)
      expect((await api(second.url, admin.token, 'GET', '/api/jobs')).status).toBe(200)
      // Recovering the dependency does not auto-re-enable the component; user explicitly enables it.
      expect((await api(second.url, admin.token, 'POST', '/api/plugins/enable', { name: '@epscheduler/plugin-catalog' })).status).toBe(200)
      expect((await api(second.url, admin.token, 'GET', '/api/nodetypes')).status).toBe(200)
      expect((await api(second.url, admin.token, 'GET', '/api/plugins')).body.items.find((p: any) => p.name === JOBS).components.find((c: any) => c.id === 'web:job-editor')).toMatchObject({ enabled: false })
      expect((await api(second.url, admin.token, 'POST', '/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
    } finally {
      if (first) await first.close()
      if (second) await second.close()
    }
  }, 30_000)
})
