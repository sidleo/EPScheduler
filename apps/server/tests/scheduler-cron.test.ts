import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Cron-Pass-2026!'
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

function cronDraft(name: string, cron: string, timezone = 'Asia/Shanghai'): any {
  return {
    name,
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'cron', cron, timezone, misfireGraceSeconds: 60, coalesce: true },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [{ nodeKey: 'noop', typeCode: 'general.noop', title: 'Noop', config: { message: 'cron tick' } }], edges: [], hooks: [] },
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitRun(baseUrl: string, token: string, code: string, seq: number): Promise<any> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const res = await api(baseUrl, token, 'GET', `/api/runs/${code}/${seq}`)
    if (res.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(String(res.body.status))) return res.body
    if (Date.now() > deadline) throw new Error(`run ${code}/${seq} did not finish: ${JSON.stringify(res.body)}`)
    await delay(25)
  }
}

/** Next instant strictly after now whose UTC+offsetHours wall clock is 09:00:00 (no DST in the test zones). */
function nextNineAm(nowMs: number, offsetHours: number): number {
  const local = new Date(nowMs + offsetHours * 3600_000)
  let target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 9, 0, 0) - offsetHours * 3600_000
  while (target <= nowMs) target += 24 * 3600_000
  return target
}

describe('cron scheduler integration', () => {
  it('enables a 5-field every-minute cron job with nextRunAt, fires a real cron run through scheduler.tick, advances nextRunAt, and respects timezone', async () => {
    const dir = tempDir('eps-cron-fire-')
    const server = await startServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const admin = await login(server.url)
      const code = 'cron-every-minute'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Cron every minute' })).status).toBe(201)
      const draft = cronDraft(code, '* * * * *', 'Asia/Shanghai')
      expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, draft)).status).toBe(200)
      const validated = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/validate`, draft)
      expect(validated.status, JSON.stringify(validated.body)).toBe(200)
      expect(validated.body.ok, JSON.stringify(validated.body.issues)).toBe(true)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
      const enabled = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/enable`, {})
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
      expect(enabled.body.enabled).toBe(true)
      const nextMs = Date.parse(enabled.body.nextRunAt)
      expect(Number.isFinite(nextMs)).toBe(true)
      const afterEnable = Date.now()
      expect(nextMs % 60_000).toBe(0)
      expect(nextMs).toBeGreaterThan(afterEnable)
      expect(nextMs - afterEnable).toBeLessThanOrEqual(61_000)
      expect((await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}`)).body.total).toBe(0)

      // Make the persisted occurrence due and tick: transactional claim fires a real run via the scheduler.
      const dueIso = new Date(Date.now() - 1000).toISOString()
      server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [dueIso, code])
      await server.ctx.scheduler.tick(new Date())
      const runs = await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}&size=50`)
      expect(runs.body.total, JSON.stringify(runs.body.items)).toBe(1)
      const fired = runs.body.items[0]
      expect(fired).toMatchObject({ jobCode: code, triggerType: 'cron', mode: 'real' })
      const done = await waitRun(server.url, admin.token, code, fired.runSeq)
      expect(done.status).toBe('success')
      expect(done.mode).toBe('real')

      // nextRunAt advances to the next minute-aligned occurrence after the tick.
      const afterTick = await api(server.url, admin.token, 'GET', `/api/jobs/${code}`)
      const advancedMs = Date.parse(afterTick.body.nextRunAt)
      expect(Number.isFinite(advancedMs)).toBe(true)
      expect(advancedMs % 60_000).toBe(0)
      expect(advancedMs).toBeGreaterThan(Date.now())
      expect(advancedMs).toBeLessThanOrEqual(Date.now() + 61_000)
      // Another immediate tick sees a future nextRunAt and does not duplicate the occurrence.
      await server.ctx.scheduler.tick(new Date())
      expect((await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}&size=50`)).body.total).toBe(1)

      // Timezone-aware cron: 09:00 daily in Pacific/Kiritimati (UTC+14) computes the correct UTC instant and fires.
      const tzCode = 'cron-tz-kiritimati'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code: tzCode, name: 'Cron timezone' })).status).toBe(201)
      const tzDraft = cronDraft(tzCode, '0 9 * * *', 'Pacific/Kiritimati')
      expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${tzCode}`, tzDraft)).status).toBe(200)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${tzCode}/validate`, tzDraft)).body.ok).toBe(true)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${tzCode}/publish`, {})).status).toBe(200)
      const tzEnabled = await api(server.url, admin.token, 'POST', `/api/jobs/${tzCode}/enable`, {})
      expect(tzEnabled.status, JSON.stringify(tzEnabled.body)).toBe(200)
      const tzNextMs = Date.parse(tzEnabled.body.nextRunAt)
      expect(tzNextMs).toBe(nextNineAm(Date.now() - 1000, 14))
      server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 1000).toISOString(), tzCode])
      await server.ctx.scheduler.tick(new Date())
      const tzRuns = await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${tzCode}&size=50`)
      expect(tzRuns.body.total).toBe(1)
      expect(tzRuns.body.items[0]).toMatchObject({ jobCode: tzCode, triggerType: 'cron', mode: 'real' })
      const tzDone = await waitRun(server.url, admin.token, tzCode, tzRuns.body.items[0].runSeq)
      expect(tzDone.status).toBe('success')
      const tzAfter = await api(server.url, admin.token, 'GET', `/api/jobs/${tzCode}`)
      expect(Date.parse(tzAfter.body.nextRunAt)).toBe(nextNineAm(Date.now() - 1000, 14))
    } finally {
      await server.close()
    }
  }, 30_000)

  it('rejects invalid cron syntax at validate and enable (422 validation_failed with invalid_cron issues, state unchanged)', async () => {
    const dir = tempDir('eps-cron-invalid-')
    const server = await startServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const admin = await login(server.url)
      for (const [index, expr] of ['* * *', '99 99 * * *', '0 0 0 9 * * *'].entries()) {
        const code = `cron-invalid-${index}`
        expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Bad cron' })).status).toBe(201)
        const draft = cronDraft(code, expr)
        expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, draft)).status, `PUT ${expr}`).toBe(200)
        const validated = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/validate`, draft)
        expect(validated.status, JSON.stringify(validated.body)).toBe(200)
        expect(validated.body.ok, `validate ${expr}: ${JSON.stringify(validated.body)}`).toBe(false)
        const validateIssues = validated.body.issues.filter((i: any) => i.level === 'error' && i.code === 'invalid_cron')
        expect(validateIssues.length, `validate issue ${expr}: ${JSON.stringify(validated.body.issues)}`).toBeGreaterThan(0)
        expect(validateIssues[0]).toMatchObject({ scope: 'schedule', field: 'cron' })

        // Enabling an invalid draft is rejected before the enabled flag/next_run_at are persisted.
        const enabled = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/enable`, {})
        expect(enabled.status, `enable ${expr}: ${JSON.stringify(enabled.body)}`).toBe(422)
        expect(enabled.body.error.code).toBe('validation_failed')
        expect(enabled.body.error.details.issues.some((i: any) => i.level === 'error' && i.code === 'invalid_cron')).toBe(true)
        const detail = await api(server.url, admin.token, 'GET', `/api/jobs/${code}`)
        expect(detail.body.enabled).toBe(false)
        expect(detail.body.nextRunAt).toBeNull()
        expect((await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}`)).body.total).toBe(0)
      }
    } finally {
      await server.close()
    }
  }, 30_000)
})
