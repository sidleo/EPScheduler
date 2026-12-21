import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease, echoNode } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Regression-Admin-Pass-1!'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { accessToken: string }).accessToken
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

function baseDraft(overrides: Record<string, any> = {}): any {
  return {
    name: 'regression job',
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }
}

async function waitRun(baseUrl: string, token: string, code: string, seq: number, timeoutMs = 8000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = await api(baseUrl, token, 'GET', `/api/runs/${code}/${seq}`)
    if (res.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(res.body.status)) return res.body
    if (Date.now() > deadline) throw new Error(`run timeout: ${JSON.stringify(res.body)}`)
    await sleep(30)
  }
}

describe('reviewer regressions: hostile bundles, activation timeout, commit verification, grace=0, weak tokens, dir collision', () => {
  it('malicious offline bundle .tgz with a symlink is rejected (HTTP 422) and the server keeps running', async () => {
    const server = await startServer({
      dataDir: tempDir('eps-reg-bad-'),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      activationTimeoutMs: 300,
      onLog: () => undefined,
    })
    try {
      const token = await login(server.url)
      const staging = tempDir('eps-reg-evil-')
      const index = {
        format: 1,
        release: 'evil.1',
        commit: 'c'.repeat(40),
        plugins: [
          {
            name: '@evil/link',
            version: '1.0.0',
            tarball: 'evil-link-1.0.0.tgz',
            sha256: 'd'.repeat(64),
            engines: { epscheduler: '>=1.0.0 <2' },
            apiVersion: 1,
            permissions: [],
            nodes: [],
          },
        ],
      }
      writeFileSync(join(staging, 'eps-plugins.json'), JSON.stringify(index))
      writeFileSync(join(staging, 'evil-link-1.0.0.tgz'), 'not-a-real-tarball')
      symlinkSync('/etc/passwd', join(staging, 'package-link'))
      const bundleFile = join(tempDir('eps-reg-evilbundle-'), 'evil.tgz')
      execFileSync('tar', ['-czf', bundleFile, '-C', staging, 'eps-plugins.json', 'evil-link-1.0.0.tgz', 'package-link'], { stdio: 'ignore' })

      const res = await api(server.url, token, 'POST', '/api/plugins/install-bundle', {
        path: bundleFile,
        package: '@evil/link',
        confirm: true,
        expected: { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) },
      })
      expect(res.status, JSON.stringify(res.body)).toBe(422)
      expect(res.body.error.code).toBe('plugin.invalid_package')
      expect(res.body.error.message).toMatch(/links and devices are not allowed|unsupported type/i)
      // The process survived and still answers.
      const health = await fetch(`${server.url}/api/health`)
      expect(health.status).toBe(200)
      expect((await api(server.url, token, 'GET', '/api/plugins')).body.items.filter((p: any) => !p.builtin)).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('a plugin pending on a missing injected service fails after the activation timeout; host stays healthy', async () => {
    const server = await startServer({
      dataDir: tempDir('eps-reg-pending-'),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      activationTimeoutMs: 350,
      onLog: () => undefined,
    })
    try {
      const token = await login(server.url)
      const release = buildRelease(
        [
          {
            name: '@slow/pending',
            version: '1.0.0',
            nodes: [],
            entrySource: "export default { name: 'pending', inject: ['definitelyMissingService'], apply() {} }\n",
          },
        ],
        { release: 'pending.1' },
      )
      const started = Date.now()
      const res = await api(server.url, token, 'POST', '/api/plugins/install-bundle', {
        path: release.dir,
        package: '@slow/pending',
        confirm: true,
        expected: { commit: release.index.commit, sha256: release.plugins[0]!.sha256 },
      })
      expect(res.status, JSON.stringify(res.body)).toBe(422)
      expect(res.body.error.code).toBe('plugin.activation_failed')
      expect(res.body.error.message).toMatch(/timed out/)
      expect(res.body.error.message).toContain('definitelyMissingService')
      expect(Date.now() - started).toBeLessThan(5000)
      const list = await api(server.url, token, 'GET', '/api/plugins')
      const info = list.body.items.find((p: any) => p.name === '@slow/pending')
      expect(info).toMatchObject({ enabled: false, status: 'failed', activeVersion: null })
      expect(info.error).toMatch(/timed out/)
      expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
    } finally {
      await server.close()
    }
  })

  it('verifies the release tag commit through the commits API and rejects a mismatching index commit', async () => {
    const release = buildRelease([{ name: '@acme/demo', version: '1.0.0', nodes: [echoNode('acmedemo.echo')] }], { release: 'v1' })
    const tarballBytes = readFileSync(release.plugins[0]!.tarballPath)
    const indexWithCommit = (commit: string) => JSON.stringify({ ...release.index, commit })
    const tarball = release.plugins[0]!.tarball
    const apiBase = 'https://api.github.com'
    const makeFetcher = (commitFromApi: string) => async (url: string): Promise<Response> => {
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.includes('/repos/acme/') && url.endsWith('/releases/latest')) {
        return json({
          tag_name: 'v1',
          target_commitish: 'main', // branch name, not a commit -> only the commits API can verify
          assets: [
            { name: 'eps-plugins.json', url: `${apiBase}/repos/acme/demo/releases/assets/1`, browser_download_url: 'https://github.com/acme/demo/releases/download/v1/eps-plugins.json' },
            { name: tarball, url: `${apiBase}/repos/acme/demo/releases/assets/2`, browser_download_url: `https://github.com/acme/demo/releases/download/v1/${tarball}` },
          ],
        })
      }
      if (url.endsWith('/releases/assets/1')) return json(JSON.parse(indexWithCommit('a'.repeat(40))))
      if (url.endsWith('/releases/assets/2')) return new Response(tarballBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      if (url.includes('/commits/v1')) return json({ sha: commitFromApi })
      if (url.endsWith('/repos/acme/demo')) return json({ full_name: 'acme/demo' })
      return new Response('{}', { status: 404 })
    }

    const mismatch = await startServer({
      dataDir: tempDir('eps-reg-commit-mismatch-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      fetcher: makeFetcher('b'.repeat(40)) as any,
      onLog: () => undefined,
    })
    try {
      const token = await login(mismatch.url)
      const res = await api(mismatch.url, token, 'POST', '/api/plugins/resolve', { url: 'https://github.com/acme/demo' })
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('plugin.release_mismatch')
      expect(res.body.error.details).toMatchObject({ tagCommit: 'b'.repeat(40), indexCommit: 'a'.repeat(40) })
      expect((await api(mismatch.url, token, 'GET', '/api/plugins')).body.items.filter((p: any) => !p.builtin)).toEqual([])
    } finally {
      await mismatch.close()
    }

    const ok = await startServer({
      dataDir: tempDir('eps-reg-commit-ok-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      fetcher: makeFetcher('a'.repeat(40)) as any,
      onLog: () => undefined,
    })
    try {
      const token = await login(ok.url)
      const res = await api(ok.url, token, 'POST', '/api/plugins/resolve', { url: 'https://github.com/acme/demo' })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.release.commit).toBe('a'.repeat(40))
      const install = await api(ok.url, token, 'POST', '/api/plugins/install', {
        url: 'https://github.com/acme/demo',
        package: '@acme/demo',
        confirm: true,
        expected: { commit: 'a'.repeat(40), sha256: release.plugins[0]!.sha256 },
      })
      expect(install.status, JSON.stringify(install.body)).toBe(200)
      expect(install.body).toMatchObject({ name: '@acme/demo', activeVersion: '1.0.0', status: 'active' })
    } finally {
      await ok.close()
    }
  })

  it('fires grace=0 & coalesce=false schedules within one tick, and only misfires when later than one tick', async () => {
    const server = await startServer({
      dataDir: tempDir('eps-reg-grace-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true, // manual tick() calls with tickMs=1000 tolerance
      onLog: () => undefined,
    })
    try {
      const token = await login(server.url)
      const code = 'reg-grace-zero'
      await api(server.url, token, 'POST', '/api/jobs', { code, name: 'grace zero' })
      const put = await api(server.url, token, 'PUT', `/api/jobs/${code}`, baseDraft({
        schedule: { kind: 'interval', intervalSeconds: 60, timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false },
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'x' } }], edges: [], hooks: [] },
      }))
      expect(put.status).toBe(200)
      expect(put.body.draft.schedule).toMatchObject({ misfireGraceSeconds: 0, coalesce: false })
      expect((await api(server.url, token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
      expect((await api(server.url, token, 'POST', `/api/jobs/${code}/enable`, {})).status).toBe(200)

      // Slightly late (200ms < one 1000ms tick): must fire, not silently skip.
      server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 200).toISOString(), code])
      await server.ctx.scheduler.tick(new Date())
      const runs = await api(server.url, token, 'GET', `/api/runs?jobCode=${code}`)
      expect(runs.body.total).toBe(1)
      expect(runs.body.items[0].triggerType).toBe('cron')
      expect(runs.body.items[0].mode).toBe('real')
      const finished = await waitRun(server.url, token, code, runs.body.items[0].runSeq)
      expect(finished.status).toBe('success')
      const after = await api(server.url, token, 'GET', `/api/jobs/${code}`)
      expect(Date.parse(after.body.nextRunAt)).toBeGreaterThan(Date.now())

      // Truly stale (5s > one tick, grace 0, coalesce false): skipped and nextRunAt advanced.
      server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 5000).toISOString(), code])
      await server.ctx.scheduler.tick(new Date())
      const runsAfter = await api(server.url, token, 'GET', `/api/runs?jobCode=${code}`)
      expect(runsAfter.body.total).toBe(1)
      const jobAfter = await api(server.url, token, 'GET', `/api/jobs/${code}`)
      expect(Date.parse(jobAfter.body.nextRunAt)).toBeGreaterThan(Date.now())
      // Audit records the skip.
      const audits = await api(server.url, token, 'GET', '/api/system/audits?size=100')
      expect(audits.body.items.some((a: any) => a.action === 'schedule.skipped' && a.details?.reason === 'misfire_skipped')).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('keeps legacy short webhook tokens for cutover with a warning + audit record; new v1 drafts default grace/coalesce to 86340/true', async () => {
    const server = await startServer({
      dataDir: tempDir('eps-reg-token-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const token = await login(server.url)
      const yamlWith = (webhookToken: string) =>
        [
          'jobs:',
          '- job:',
          '    code: reg-legacy-token',
          '    name: weak token job',
          '    enabled: false',
          `    webhook_token: "${webhookToken}"`,
          '    schedule: { kind: manual, timezone: UTC }',
          '    concurrency: { policy: allow, queue_limit: 0, max_parallel_nodes: 1 }',
          '  graph:',
          '    nodes:',
          '    - node_key: n1',
          '      type_code: general.noop',
          '      config: {}',
        ].join('\n')
      // Short legacy token: accepted for cutover compatibility (warning only), old URL keeps working.
      const weak = await api(server.url, token, 'POST', '/api/transfer/import/preview', { yaml: yamlWith('123') })
      expect(weak.status).toBe(200)
      expect(weak.body.ok).toBe(true)
      const warning = weak.body.issues.find((i: any) => i.code === 'legacy_webhook_token_weak')
      expect(warning).toBeTruthy()
      expect(warning.level).toBe('warning')
      expect(JSON.stringify(weak.body)).not.toContain('"123"')
      const apply = await api(server.url, token, 'POST', '/api/transfer/import/apply', { yaml: yamlWith('123') })
      expect(apply.status, JSON.stringify(apply.body)).toBe(201)
      expect(apply.body.enabled).toBe(false)
      expect(apply.body.webhookConfigured).toBe(true)
      const wh = await fetch(`${server.url}/webhook/123`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(wh.status).toBe(201)
      // Audit records which jobs imported a weak legacy token, without storing the token value.
      const audits = await api(server.url, token, 'GET', '/api/system/audits?size=100')
      const importAudit = audits.body.items.find((a: any) => a.action === 'job.import' && a.details?.codes?.includes('reg-legacy-token'))
      expect(importAudit).toBeTruthy()
      expect(importAudit.details.weakLegacyTokens).toEqual(['reg-legacy-token'])
      expect(JSON.stringify(importAudit)).not.toContain('"123"')

      // A 20-char legacy token is also kept with the same warning (public migration fixtures are 21-25 chars).
      const medium = await api(server.url, token, 'POST', '/api/transfer/import/preview', { yaml: yamlWith('legacy-token-abc-12345').replace('reg-legacy-token', 'reg-legacy-token-2') })
      expect(medium.status).toBe(200)
      expect(medium.body.ok).toBe(true)
      expect(medium.body.issues.some((i: any) => i.code === 'legacy_webhook_token_weak' && i.level === 'warning')).toBe(true)

      // v1 draft normalization defaults for cron/interval when omitted: grace 86340, coalesce true.
      const code = 'reg-schedule-defaults'
      await api(server.url, token, 'POST', '/api/jobs', { code, name: 'defaults' })
      const put = await api(server.url, token, 'PUT', `/api/jobs/${code}`, baseDraft({
        schedule: { kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' },
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }], edges: [], hooks: [] },
      }))
      expect(put.status, JSON.stringify(put.body)).toBe(200)
      expect(put.body.draft.schedule).toEqual({ kind: 'cron', cron: '0 9 * * *', timezone: 'UTC', misfireGraceSeconds: 86340, coalesce: true })
      const interval = await api(server.url, token, 'PUT', `/api/jobs/${code}`, baseDraft({
        schedule: { kind: 'interval', intervalSeconds: 60, timezone: 'UTC' },
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: {} }], edges: [], hooks: [] },
      }))
      expect(interval.status, JSON.stringify(interval.body)).toBe(200)
      expect(interval.body.draft.schedule).toEqual({ kind: 'interval', intervalSeconds: 60, timezone: 'UTC', misfireGraceSeconds: 86340, coalesce: true })
    } finally {
      await server.close()
    }
  })

  it('EPS_TRUST_PROXY defaults off, honours X-Forwarded-For when enabled, and successful login clears the IP failure bucket', async () => {
    const rawLogin = (baseUrl: string, username: string, password: string, xff?: string) =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(xff ? { 'x-forwarded-for': xff } : {}) },
        body: JSON.stringify({ username, password }),
      })
    const savedEnv = process.env.EPS_TRUST_PROXY
    delete process.env.EPS_TRUST_PROXY
    const plain = await startServer({
      dataDir: tempDir('eps-reg-proxy-off-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const failed = await rawLogin(plain.url, 'proxy-nobody', 'wrong-password', '203.0.113.9')
      expect(failed.status).toBe(401)
      const token = await login(plain.url)
      const audits = await api(plain.url, token, 'GET', '/api/system/audits?size=50&action=auth.login.failure')
      expect(audits.body.items.length).toBeGreaterThan(0)
      // Default (trustProxy=false): X-Forwarded-For is ignored, the socket address is recorded.
      expect(audits.body.items[0].ip).toBe('127.0.0.1')
    } finally {
      await plain.close()
    }

    process.env.EPS_TRUST_PROXY = '1'
    const trusted = await startServer({
      dataDir: tempDir('eps-reg-proxy-on-'),
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const CLIENT_IP = '203.0.113.9'
      // 19 failures across distinct usernames from one client IP stay under the 20-failure IP threshold.
      for (let i = 0; i < 19; i++) {
        const r = await rawLogin(trusted.url, `ghost-${i}`, 'wrong-password', CLIENT_IP)
        expect(r.status).toBe(401)
      }
      // A successful login clears both the username bucket and the caller's IP bucket.
      const adminRes = await rawLogin(trusted.url, 'admin', ADMIN_PASS, CLIENT_IP)
      expect(adminRes.status).toBe(200)
      const adminToken = ((await adminRes.json()) as { accessToken: string }).accessToken
      for (let i = 0; i < 13; i++) {
        const r = await rawLogin(trusted.url, `ghost-after-${i}`, 'wrong-password', CLIENT_IP)
        expect(r.status).toBe(401)
      }
      // Audit records the forwarded client IP, not the proxy socket address.
      const audits = await api(trusted.url, adminToken, 'GET', '/api/system/audits?size=200&action=auth.login.failure')
      expect(audits.body.items.length).toBeGreaterThanOrEqual(19 + 13)
      expect(audits.body.items.every((a: any) => a.ip === CLIENT_IP)).toBe(true)

      // The IP bucket still throttles at 20 failures for another address (21st attempt -> 429).
      const OTHER_IP = '198.51.100.7'
      for (let i = 0; i < 20; i++) {
        const r = await rawLogin(trusted.url, `burst-${i}`, 'wrong-password', OTHER_IP)
        expect(r.status).toBe(401)
      }
      const blocked = await rawLogin(trusted.url, 'burst-final', 'wrong-password', OTHER_IP)
      expect(blocked.status).toBe(429)
      expect(((await blocked.json()) as any).error.code).toBe('too_many_attempts')
    } finally {
      delete process.env.EPS_TRUST_PROXY
      if (savedEnv !== undefined) process.env.EPS_TRUST_PROXY = savedEnv
      await trusted.close()
    }
  })

  it('package directories do not collide for scoped vs plain names and both restore after restart', async () => {
    const dataDir = tempDir('eps-reg-collision-')
    const relA = buildRelease([{ name: '@col/dup', version: '1.0.0', nodes: [echoNode('coldup.scoped', 'Scoped')] }], { release: 'col.1' })
    const relB = buildRelease([{ name: 'col__dup', version: '1.0.0', nodes: [echoNode('coldup.plain', 'Plain')] }], { release: 'col.2' })
    let server: RunningServer = await startServer({
      dataDir,
      port: 0,
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      let token = await login(server.url)
      for (const [release, pkg] of [
        [relA, '@col/dup'],
        [relB, 'col__dup'],
      ] as const) {
        const res = await api(server.url, token, 'POST', '/api/plugins/install-bundle', {
          path: release.dir,
          package: pkg,
          confirm: true,
          expected: { commit: release.index.commit, sha256: release.plugins[0]!.sha256 },
        })
        expect(res.status, JSON.stringify(res.body)).toBe(200)
        expect(res.body).toMatchObject({ name: pkg, activeVersion: '1.0.0', status: 'active', enabled: true })
      }
      expect((await api(server.url, token, 'GET', '/api/nodetypes/coldup.scoped')).status).toBe(200)
      expect((await api(server.url, token, 'GET', '/api/nodetypes/coldup.plain')).status).toBe(200)

      await server.close()
      server = await startServer({
        dataDir,
        port: 0,
        adminUsername: 'admin',
        adminPassword: ADMIN_PASS,
        schedulerDisabled: true,
        onLog: () => undefined,
      })
      token = await login(server.url)
      const list = await api(server.url, token, 'GET', '/api/plugins')
      const byName = new Map(list.body.items.map((p: any) => [p.name, p]))
      expect(byName.get('@col/dup')).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
      expect(byName.get('col__dup')).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
      expect(byName.get('@col/dup').error).toBeNull()
      expect(byName.get('col__dup').error).toBeNull()
      expect((await api(server.url, token, 'GET', '/api/nodetypes/coldup.scoped')).status).toBe(200)
      expect((await api(server.url, token, 'GET', '/api/nodetypes/coldup.plain')).status).toBe(200)
    } finally {
      await server.close()
    }
  })
})
