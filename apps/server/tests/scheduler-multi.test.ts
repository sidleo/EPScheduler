import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/app.js'

const ADMIN_PASS = 'Multi-Pass-2026!'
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

function multiDraft(name: string, schedules: unknown[], extra: Record<string, unknown> = {}): any {
  return {
    name,
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedules,
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: { shared_param: 'shared-value' },
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [{ nodeKey: 'noop', typeCode: 'general.noop', title: 'Noop', config: { message: 'multi' } }], edges: [], hooks: [] },
    ...extra,
  }
}

function nextAt(nowMs: number, hour: number, minute: number, opts: { dayOfMonth?: number; weekday?: number }): number {
  const d = new Date(nowMs)
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, 0)
  for (let i = 0; i < 400; i += 1) {
    const dt = new Date(t)
    const dayOk = opts.dayOfMonth === undefined || dt.getUTCDate() === opts.dayOfMonth
    const weekdayOk = opts.weekday === undefined || dt.getUTCDay() === opts.weekday
    if (t > nowMs && dayOk && weekdayOk) return t
    t += 86_400_000
  }
  throw new Error('no next occurrence found')
}

describe('multi-schedule scheduler', () => {
  it('deduplicates identical trigger instants across schedules, shares defaultParams and advances every schedule', async () => {
    const dir = tempDir('eps-multi-dedupe-')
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
      const code = 'multi-dedupe'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Multi dedupe' })).status).toBe(201)
      const draft = multiDraft('Multi dedupe', [
        { kind: 'cron', cron: '* * * * *', timezone: 'UTC', misfireGraceSeconds: 60, coalesce: true },
        { kind: 'cron', cron: '* * * * *', timezone: 'UTC', misfireGraceSeconds: 60, coalesce: true, params: { shared_param: 'ignored' } },
      ])
      const saved = await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, draft)
      expect(saved.status, JSON.stringify(saved.body)).toBe(200)
      expect(saved.body.draft.schedules).toHaveLength(2)
      expect(saved.body.draft.schedule).toEqual(saved.body.draft.schedules[0])
      expect(saved.body.schedules).toHaveLength(2)
      // Unknown per-schedule fields are dropped: schedules never carry their own params.
      expect('params' in saved.body.draft.schedules[1]).toBe(false)

      const validated = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/validate`, draft)
      expect(validated.status, JSON.stringify(validated.body)).toBe(200)
      expect(validated.body.ok, JSON.stringify(validated.body.issues)).toBe(true)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
      const enabled = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/enable`, {})
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
      const dueMs = Date.parse(enabled.body.nextRunAt)
      expect(Number.isFinite(dueMs)).toBe(true)
      expect(dueMs % 60_000).toBe(0)

      // Both per-schedule states point at the same upcoming instant.
      const states = JSON.parse(String((server.ctx.db.get('SELECT schedule_states_json AS s FROM jobs WHERE code = ?', [code]) as any)?.s))
      expect(states).toHaveLength(2)
      expect(states[0].nextRunAt).toBe(enabled.body.nextRunAt)
      expect(states[1].nextRunAt).toBe(enabled.body.nextRunAt)

      // One tick at the shared instant fires exactly one run.
      await server.ctx.scheduler.tick(new Date(dueMs + 80))
      const runs = await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}&size=50`)
      expect(runs.body.total, JSON.stringify(runs.body.items)).toBe(1)
      const run = runs.body.items[0]
      expect(run).toMatchObject({ jobCode: code, triggerType: 'cron', mode: 'real' })
      const detail = await api(server.url, admin.token, 'GET', `/api/runs/${code}/${run.runSeq}`)
      expect(detail.body.params?.shared_param).toBe('shared-value')
      const finished = await waitRun(server.url, admin.token, code, run.runSeq)
      expect(finished.status).toBe('success')

      // Both schedules advanced to the next minute; another tick does not duplicate the shared instant.
      const after = await api(server.url, admin.token, 'GET', `/api/jobs/${code}`)
      expect(Date.parse(after.body.nextRunAt)).toBe(dueMs + 60_000)
      const statesAfter = JSON.parse(String((server.ctx.db.get('SELECT schedule_states_json AS s FROM jobs WHERE code = ?', [code]) as any)?.s))
      expect(statesAfter.map((s: any) => s.nextRunAt)).toEqual([after.body.nextRunAt, after.body.nextRunAt])
      await server.ctx.scheduler.tick(new Date(dueMs + 90))
      expect((await api(server.url, admin.token, 'GET', `/api/runs?jobCode=${code}&size=50`)).body.total).toBe(1)
    } finally {
      await server.close()
    }
  }, 30_000)

  it('uses the earliest next occurrence across schedules and rejects invalid combinations', async () => {
    const dir = tempDir('eps-multi-next-')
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
      const code = 'multi-next'
      expect((await api(server.url, admin.token, 'POST', '/api/jobs', { code, name: 'Multi next' })).status).toBe(201)
      const monthly = { kind: 'cron', cron: '0 9 1 * *', timezone: 'UTC', misfireGraceSeconds: 60, coalesce: true }
      const weekly = { kind: 'cron', cron: '0 9 * * 1', timezone: 'UTC', misfireGraceSeconds: 60, coalesce: true }
      const draft = multiDraft('Multi next', [monthly, weekly])
      expect((await api(server.url, admin.token, 'PUT', `/api/jobs/${code}`, draft)).status).toBe(200)
      const validated = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/validate`, draft)
      expect(validated.body.ok, JSON.stringify(validated.body.issues)).toBe(true)
      expect((await api(server.url, admin.token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
      const before = Date.now() - 1500
      const enabled = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/enable`, {})
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200)
      const expected = Math.min(nextAt(before, 9, 0, { dayOfMonth: 1 }), nextAt(before, 9, 0, { weekday: 1 }))
      expect(Math.abs(Date.parse(enabled.body.nextRunAt) - expected)).toBeLessThanOrEqual(1500)

      // Invalid combinations are rejected by validation.
      const invalidDrafts: Array<{ name: string; draft: any; code: string }> = [
        { name: 'empty schedules', draft: multiDraft('bad', []), code: 'invalid_draft' },
        {
          name: 'manual combined with cron',
          draft: multiDraft('bad', [{ kind: 'manual', timezone: 'UTC' }, weekly]),
          code: 'manual_schedule_combination',
        },
        {
          name: 'timezone mismatch',
          draft: multiDraft('bad', [weekly, { ...monthly, timezone: 'Asia/Shanghai' }]),
          code: 'schedule_timezone_mismatch',
        },
        {
          name: 'invalid cron in second schedule',
          draft: multiDraft('bad', [weekly, { ...monthly, cron: '99 99 * * *' }]),
          code: 'invalid_cron',
        },
      ]
      for (const item of invalidDrafts) {
        const res = await api(server.url, admin.token, 'POST', `/api/jobs/${code}/validate`, item.draft)
        expect(res.status, `${item.name}: ${JSON.stringify(res.body)}`).toBe(200)
        expect(res.body.ok, `${item.name} should be invalid: ${JSON.stringify(res.body)}`).toBe(false)
        expect(
          (res.body.issues ?? []).some((i: any) => i.level === 'error' && i.code === item.code),
          `${item.name}: ${JSON.stringify(res.body.issues)}`,
        ).toBe(true)
      }
    } finally {
      await server.close()
    }
  }, 30_000)
})
