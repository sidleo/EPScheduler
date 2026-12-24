import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Backfill-Persist-Pass-2026!'

async function login(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string }
  return body.accessToken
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('backfill persistence across server restarts (HTTP API + SQLite)', () => {
  let dir: string
  let server: RunningServer | undefined
  let url = ''
  let token = ''
  let completedRecord: any

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'eps-backfill-server-'))
  }, 30_000)

  afterAll(async () => {
    if (server) await server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function start(): Promise<void> {
    server = await startServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    url = server.url
    token = await login(url)
  }

  it('persists a completed batch + items, exposes completion audits, and restores via API after restart', async () => {
    await start()
    const code = 'bf-persist-http'
    let res = await api(url, token, 'POST', '/api/jobs', { code, name: 'Backfill Persist HTTP' })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const draft = {
      name: 'Backfill Persist HTTP', description: '', group: '', tags: [], owner: 'admin',
      schedule: { kind: 'manual', timezone: 'UTC' },
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
      defaultParams: {}, retryNum: 0, nodeTimeoutSeconds: 0, runTimeoutSeconds: 0,
      graph: { nodes: [{ nodeKey: 'n', typeCode: 'general.noop', title: 'Noop', config: { message: 'bf' } }], edges: [], hooks: [] },
    }
    res = await api(url, token, 'PUT', `/api/jobs/${code}`, draft)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    res = await api(url, token, 'POST', `/api/jobs/${code}/publish`, { message: 'v1' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)

    res = await api(url, token, 'POST', `/api/jobs/${code}/backfill`, {
      dates: ['2025-01-01', '2025-01-02'],
      slots: ['09:30'],
      params: { label: 'bf-{{date}}' },
      skipExisting: false,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const id = res.body.id as string
    let record = res.body
    for (let i = 0; i < 150 && record.status === 'running'; i++) {
      await sleep(30)
      res = await api(url, token, 'GET', `/api/backfills/${id}`)
      expect(res.status).toBe(200)
      record = res.body
    }
    expect(record.status, JSON.stringify(record)).toBe('completed')
    expect(record.items.map((i: any) => i.status)).toEqual(['success', 'success'])
    expect(record.items.every((i: any) => typeof i.runSeq === 'number')).toBe(true)
    expect(record.params).toEqual({ label: 'bf-{{date}}' })
    // Old API shape (keys and types) is unchanged by persistence.
    expect(Object.keys(record).sort()).toEqual([
      'actor', 'createdAt', 'dates', 'finishedAt', 'id', 'items', 'jobCode', 'params', 'skipExisting', 'slots', 'startedAt', 'status',
    ])
    expect(record).toMatchObject({ jobCode: code, actor: 'admin', dates: ['2025-01-01', '2025-01-02'], slots: ['09:30'], skipExisting: false })
    completedRecord = record

    // Persisted rows + audits over HTTP.
    const db = server!.ctx.db
    expect(db.get('SELECT status FROM backfill_records WHERE id = ?', [id])).toEqual({ status: 'completed' })
    expect(db.all('SELECT status FROM backfill_items WHERE backfill_id = ? ORDER BY item_index', [id]).map((r: any) => r.status)).toEqual(['success', 'success'])
    const finishAudit = await api(url, token, 'GET', `/api/system/audits?action=backfill.finish&size=20`)
    expect(finishAudit.status).toBe(200)
    const finishRow = finishAudit.body.items.find((a: any) => a.target === id)
    expect(finishRow).toMatchObject({ actor: 'admin', action: 'backfill.finish', target: id })
    expect(finishRow.details).toMatchObject({ backfillId: id, jobCode: code, status: 'completed', itemCount: 2, successCount: 2, failedCount: 0, cancelledCount: 0 })
    const completeAudit = await api(url, token, 'GET', `/api/system/audits?action=backfill.complete&size=20`)
    expect(completeAudit.body.items.some((a: any) => a.target === id)).toBe(true)

    // Simulate a crash leftover: an old running record/items that a graceful shutdown never touched.
    const now = new Date().toISOString()
    db.run(
      `INSERT INTO backfill_records (id, job_code, status, actor, dates_json, slots_json, params_json, skip_existing, created_at, started_at, finished_at)
       VALUES ('bf-server-crashed', ?, 'running', 'admin', ?, ?, ?, 1, ?, ?, NULL)`,
      [code, JSON.stringify(['2025-01-03']), JSON.stringify(['09:30', '18:20']), JSON.stringify({ label: 'crashed' }), now, now],
    )
    db.run(
      `INSERT INTO backfill_items (backfill_id, item_index, date, slot, status, existing_run_seq, reason, run_seq, error, started_at, finished_at)
       VALUES ('bf-server-crashed', 0, '2025-01-03', '09:30', 'running', NULL, NULL, 99, NULL, ?, NULL)`,
      [now],
    )
    db.run(
      `INSERT INTO backfill_items (backfill_id, item_index, date, slot, status, existing_run_seq, reason, run_seq, error, started_at, finished_at)
       VALUES ('bf-server-crashed', 1, '2025-01-03', '18:20', 'pending', NULL, NULL, NULL, NULL, NULL, NULL)`,
    )
    const runsBefore = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM runs WHERE job_code = ?', [code])!.c
    expect(runsBefore).toBe(2)
    await server!.close()
    server = undefined

    // Restart on the same dataDir: completed record items/fields restored; crashed batch marked failed, no auto-resume.
    await start()
    res = await api(url, token, 'GET', '/api/backfills')
    expect(res.status).toBe(200)
    expect(res.body.items.map((r: any) => r.id)).toEqual(expect.arrayContaining([completedRecord.id, 'bf-server-crashed']))
    expect(res.body.items.find((r: any) => r.id === completedRecord.id)).toEqual(completedRecord)
    res = await api(url, token, 'GET', `/api/backfills/${completedRecord.id}`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual(completedRecord)

    res = await api(url, token, 'GET', '/api/backfills/bf-server-crashed')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: 'bf-server-crashed', jobCode: code, status: 'failed', actor: 'admin' })
    expect(res.body.finishedAt).toBeTruthy()
    expect(res.body.items[0]).toMatchObject({ slot: '09:30', status: 'failed', error: 'Interrupted by server restart', runSeq: 99 })
    expect(res.body.items[1]).toMatchObject({ slot: '18:20', status: 'cancelled', error: 'Interrupted by server restart' })
    expect(Object.keys(res.body).sort()).toEqual([
      'actor', 'createdAt', 'dates', 'finishedAt', 'id', 'items', 'jobCode', 'params', 'skipExisting', 'slots', 'startedAt', 'status',
    ])
    expect(server!.ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM runs WHERE job_code = ?', [code])!.c).toBe(2)
    const recoveredAudit = await api(url, token, 'GET', '/api/system/audits?action=backfill.finish&size=20')
    const recoveredRow = recoveredAudit.body.items.find((a: any) => a.target === 'bf-server-crashed')
    expect(recoveredRow).toMatchObject({ actor: 'system', action: 'backfill.finish', target: 'bf-server-crashed' })
    expect(recoveredRow.details).toMatchObject({ status: 'failed', interrupted: true, reason: 'Interrupted by server restart', itemCount: 2, failedCount: 1, cancelledCount: 1 })
    const failedAudit = await api(url, token, 'GET', '/api/system/audits?action=backfill.failed&size=20')
    expect(failedAudit.body.items.some((a: any) => a.target === 'bf-server-crashed')).toBe(true)
  }, 40_000)
})
