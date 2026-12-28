import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Runtime-Identity-Pass-2026!'
const ROLE_PASS = 'Runtime-Role-Pass-2026!'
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
  userId: number
  username: string
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; user: { id: number; username: string } }
  return { token: body.accessToken, userId: body.user.id, username: body.user.username }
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

async function putFile(creds: Creds, baseUrl: string, path: string, content: string): Promise<void> {
  const res = await api(baseUrl, creds.token, 'PUT', '/api/assets/code', { path, content, expectedSha256: null })
  expect(res.status, `${creds.username} ${path}: ${JSON.stringify(res.body)}`).toBe(200)
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitRun(baseUrl: string, token: string, seq: number, code = 'identity-job'): Promise<any> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const res = await api(baseUrl, token, 'GET', `/api/runs/${code}/${seq}`)
    if (res.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(String(res.body.status))) return res.body
    if (Date.now() > deadline) throw new Error(`run ${code}/${seq} did not finish: ${JSON.stringify(res.body)}`)
    await delay(30)
  }
}

const nodeStdout = (detail: any, nodeKey: string): string => {
  const node = detail.nodes.find((n: any) => n.nodeKey === nodeKey)
  return String(node?.output?.stdout ?? '')
}

describe('per-user runtime assets identity (test initiator, real revision publisher, hooks)', () => {
  const dataDir = tempDir('eps-runtime-user-assets-')
  const hookResult = join(dataDir, 'hook-result.txt')
  const writeHookSource = (marker: string): string => `require('node:fs').writeFileSync(${JSON.stringify(hookResult)}, ${JSON.stringify(marker)})\n`
  let server: RunningServer
  let admin: Creds
  let alice: Creds
  let bob: Creds

  const draft = (): any => ({
    name: 'Identity job',
    description: '',
    group: '',
    tags: [],
    owner: 'alice',
    schedule: { kind: 'cron', cron: '* * * * *', timezone: 'UTC', misfireGraceSeconds: 60, coalesce: true },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: {
      nodes: [{ nodeKey: 'script', typeCode: 'general.script', title: 'script', config: { path: 'jobs/who.js', language: 'javascript', test_mode: 'run' } }],
      edges: [],
      hooks: [
        {
          event: 'on_success',
          typeCode: 'general.script',
          title: 'hook',
          config: { path: 'hooks/done.js', language: 'javascript', test_mode: 'run' },
        },
      ],
    },
  })

  const run = async (creds: Creds, mode: 'test' | 'real'): Promise<any> => {
    const started = await api(server.url, creds.token, 'POST', '/api/jobs/identity-job/runs', { mode, params: {} })
    expect(started.status, JSON.stringify(started.body)).toBe(201)
    return waitRun(server.url, admin.token, started.body.runSeq)
  }

  it('uses initiator personal files for test runs, revision publisher files for real runs (even triggered by others/scheduler), and the same identity for hooks', async () => {
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      admin = await login(server.url, 'admin', ADMIN_PASS)
      const userIds: Record<string, number> = {}
      for (const [username, role] of [
        ['alice', 'editor'],
        ['bob', 'operator'],
        ['nofile-op', 'operator'],
      ] as const) {
        const created = await api(server.url, admin.token, 'POST', '/api/users', {
          username,
          displayName: username,
          password: ROLE_PASS,
          role,
        })
        expect(created.status, JSON.stringify(created.body)).toBe(201)
        userIds[username] = created.body.id
      }
      alice = await login(server.url, 'alice', ROLE_PASS)
      bob = await login(server.url, 'bob', ROLE_PASS)
      // Distinct personal files at the same logical paths.
      await putFile(alice, server.url, 'jobs/who.js', 'console.log("ALICE_NODE")\n')
      await putFile(alice, server.url, 'hooks/done.js', writeHookSource('ALICE_HOOK'))
      await putFile(bob, server.url, 'jobs/who.js', 'console.log("BOB_NODE")\n')
      await putFile(bob, server.url, 'hooks/done.js', writeHookSource('BOB_HOOK'))
      await putFile(admin, server.url, 'jobs/who.js', 'console.log("ADMIN_NODE")\n')
      await putFile(admin, server.url, 'hooks/done.js', writeHookSource('ADMIN_HOOK'))

      // Admin creates, alice edits/publishes → revision publisher is alice.
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code: 'identity-job', name: 'Identity job' })).status).toBe(201)
      const grant = await api(server.url, admin.token, 'PUT', '/api/jobs/identity-job/access', {
        authorizedUserIds: [userIds.alice!, userIds.bob!, userIds['nofile-op']!],
      })
      expect(grant.status, JSON.stringify(grant.body)).toBe(200)
      expect((await api(server.url, alice.token, 'PUT', '/api/jobs/identity-job', draft())).status).toBe(200)
      const validation = await api(server.url, alice.token, 'POST', '/api/jobs/identity-job/validate', {})
      expect(validation.status, JSON.stringify(validation.body)).toBe(200)
      expect(validation.body.ok, JSON.stringify(validation.body.issues)).toBe(true)
      const published = await api(server.url, alice.token, 'POST', '/api/jobs/identity-job/publish', {})
      expect(published.status, JSON.stringify(published.body)).toBe(200)
      expect(published.body.createdBy).toBe('alice')

      // Test run as bob (operator) uses BOB's personal node + hook files, never the publisher's.
      const bobTest = await run(bob, 'test')
      expect(bobTest.status, JSON.stringify(bobTest)).toBe('success')
      expect(bobTest.mode).toBe('test')
      expect(nodeStdout(bobTest, 'script')).toContain('BOB_NODE')
      expect(nodeStdout(bobTest, 'script')).not.toContain('ALICE_NODE')
      // Hooks run only in real mode; a test run must not execute job hooks.
      expect(bobTest.nodes.some((n: any) => n.nodeKey === 'hook:0')).toBe(false)
      expect(existsSync(hookResult)).toBe(false)

      // Test run as alice uses ALICE's files.
      const aliceTest = await run(alice, 'test')
      expect(aliceTest.status, JSON.stringify(aliceTest)).toBe('success')
      expect(nodeStdout(aliceTest, 'script')).toContain('ALICE_NODE')

      // Test run as admin uses ADMIN's files.
      const adminTest = await run(admin, 'test')
      expect(adminTest.status, JSON.stringify(adminTest)).toBe('success')
      expect(nodeStdout(adminTest, 'script')).toContain('ADMIN_NODE')

      // Real run triggered by bob (not the publisher) acts as revision publisher alice for node AND hook.
      const bobReal = await run(bob, 'real')
      expect(bobReal.status, JSON.stringify(bobReal)).toBe('success')
      expect(bobReal.mode).toBe('real')
      expect(bobReal.triggerType).toBe('manual_real')
      expect(nodeStdout(bobReal, 'script')).toContain('ALICE_NODE')
      expect(nodeStdout(bobReal, 'script')).not.toContain('BOB_NODE')
      expect(readFileSync(hookResult, 'utf8')).toBe('ALICE_HOOK')

      // Real run triggered by admin also acts as revision publisher alice (not admin).
      rmSync(hookResult, { force: true })
      const adminReal = await run(admin, 'real')
      expect(adminReal.status, JSON.stringify(adminReal)).toBe('success')
      expect(nodeStdout(adminReal, 'script')).toContain('ALICE_NODE')
      expect(nodeStdout(adminReal, 'script')).not.toContain('ADMIN_NODE')
      // Hook executes as the revision publisher (alice), not as the admin who triggered the run.
      expect(readFileSync(hookResult, 'utf8')).toBe('ALICE_HOOK')

      // A different user's test run with no personal file fails safely; it never falls back to the publisher's/legacy file.
      const nofile = await login(server.url, 'nofile-op', ROLE_PASS)
      const nofileTest = await run(nofile, 'test')
      expect(nofileTest.status).toBe('failed')
      const failedNode = nofileTest.nodes.find((n: any) => n.nodeKey === 'script')
      expect(failedNode.status).toBe('failed')
      expect(String(failedNode.error)).toMatch(/not found|asset_not_found|找不到/i)
      expect(JSON.stringify(nofileTest)).not.toContain('ALICE_NODE')
      expect(JSON.stringify(nofileTest)).not.toContain('BOB_NODE')
      expect(nofileTest.nodes.some((n: any) => n.nodeKey === 'hook:0')).toBe(false)

      // Scheduler-triggered real run (actor=scheduler, no user) still acts as the revision publisher alice.
      rmSync(hookResult, { force: true })
      const enabled = await api(server.url, admin.token, 'POST', '/api/jobs/identity-job/enable', {})
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
      server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 1000).toISOString(), 'identity-job'])
      await server.ctx.scheduler.tick(new Date())
      // Locate the cron-triggered run via the runs list (manual runs above used manual_test/manual_real).
      let cronRun: any
      const deadline = Date.now() + 8000
      for (;;) {
        const runs = await api(server.url, admin.token, 'GET', '/api/runs?jobCode=identity-job&size=100')
        cronRun = runs.body.items.find((r: any) => r.triggerType === 'cron' && r.mode === 'real')
        if (cronRun) break
        if (Date.now() > deadline) throw new Error(`no cron run fired: ${JSON.stringify(runs.body)}`)
        await delay(30)
      }
      const cronDone = await waitRun(server.url, admin.token, cronRun.runSeq)
      expect(cronDone.status, JSON.stringify(cronDone)).toBe('success')
      expect(nodeStdout(cronDone, 'script')).toContain('ALICE_NODE')
      expect(nodeStdout(cronDone, 'script')).not.toContain('ADMIN_NODE')
      expect(readFileSync(hookResult, 'utf8')).toBe('ALICE_HOOK')

      // Unknown/non-user revision publisher → effective identity is undefined: userAssets is safely
      // unavailable and must NEVER fall back to a personal file, the legacy base root, or the actor's file.
      rmSync(hookResult, { force: true })
      server.ctx.db.run("UPDATE job_revisions SET created_by = 'ghost-actor' WHERE job_code = 'identity-job'")
      const ghostReal = await run(bob, 'real')
      expect(ghostReal.status, JSON.stringify(ghostReal)).toBe('failed')
      const ghostNode = ghostReal.nodes.find((n: any) => n.nodeKey === 'script')
      expect(ghostNode.status).toBe('failed')
      expect(String(ghostNode.error)).toMatch(/asset_owner_unavailable|unavailable|not found/i)
      expect(JSON.stringify(ghostReal)).not.toContain('ALICE_NODE')
      expect(JSON.stringify(ghostReal)).not.toContain('BOB_NODE')
      expect(JSON.stringify(ghostReal)).not.toContain('ADMIN_NODE')
      expect(existsSync(hookResult)).toBe(false)
    } finally {
      await server.close()
    }
  }, 60_000)
})
