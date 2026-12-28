import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import type { NodeDefinition } from '@epscheduler/sdk'

const ADMIN_PASS = 'Identity-Pass-2026!'
const PROVIDER = '@test/identity-mock'
const cleanup: string[] = []
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

interface Creds {
  userId: number
  token: string
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; user: { id: number } }
  return { userId: body.user.id, token: body.accessToken }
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

function draftFor(nodeTypeCode: string, allowUserId: number): any {
  return {
    name: 'Identity propagation',
    description: '',
    group: '',
    tags: [],
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: {
      nodes: [{ nodeKey: 'id_node', typeCode: nodeTypeCode, title: 'Identity', config: { allowUserId } }],
      edges: [],
      hooks: [],
    },
  }
}

describe('generic execution identity propagation (validate/publish/test/real userId) and removal of core accounts', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'eps-identity-'))
  cleanup.push(dataDir)
  let server: RunningServer
  let admin: Creds
  let alice: Creds
  let bob: Creds
  let operator: Creds

  beforeAll(async () => {
    delete process.env.EPS_ACCOUNTS_KEY
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      loadGeneral: false,
      onLog: () => undefined,
    })
    admin = await login(server.url, 'admin', ADMIN_PASS)
    for (const [username, role] of [
      ['id-alice', 'editor'],
      ['id-bob', 'editor'],
      ['id-op', 'operator'],
    ] as const) {
      const created = await api(server.url, admin.token, 'POST', '/api/users', {
        username,
        displayName: username,
        password: 'Role-Pass-2026!',
        role,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }
    alice = await login(server.url, 'id-alice', 'Role-Pass-2026!')
    bob = await login(server.url, 'id-bob', 'Role-Pass-2026!')
    operator = await login(server.url, 'id-op', 'Role-Pass-2026!')

    const guard: NodeDefinition = {
      code: 'test.identity_guard',
      category: 'test',
      displayName: 'Identity Guard',
      sideEffects: false,
      configSchema: {
        type: 'object',
        required: ['allowUserId'],
        properties: { allowUserId: { type: 'number' } },
        additionalProperties: false,
      },
      validate(config: any, ctx: any) {
        if (ctx.userId !== config.allowUserId) {
          return [
            {
              level: 'error' as const,
              code: 'identity_mismatch',
              message: 'Execution identity does not match allowUserId',
              field: 'allowUserId',
              scope: 'node' as const,
            },
          ]
        }
        return []
      },
      async execute(_input: any, ctx: any) {
        return { via: ctx.userId ?? null }
      },
    }
    const exec: NodeDefinition = {
      code: 'test.identity_exec',
      category: 'test',
      displayName: 'Identity Exec',
      sideEffects: false,
      configSchema: { type: 'object', properties: {}, additionalProperties: true },
      async execute(_input: any, ctx: any) {
        return { via: ctx.userId ?? null }
      },
    }
    server.ctx.nodes.register(guard, { plugin: { name: PROVIDER, version: '1.0.0' } })
    server.ctx.nodes.register(exec, { plugin: { name: PROVIDER, version: '1.0.0' } })
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  const waitRun = async (jobCode: string, runSeq: number): Promise<any> => {
    for (let i = 0; i < 400; i++) {
      const res = await api(server.url, admin.token, 'GET', `/api/runs/${jobCode}/${runSeq}`)
      if (res.status === 200 && TERMINAL.includes(res.body.status)) return res.body
      await delay(25)
    }
    throw new Error(`run ${jobCode}/${runSeq} did not finish`)
  }

  it('propagates actor userId to validate/publish, test runs as initiator and real runs as the revision publisher', async () => {
    const code = 'identity-guard-job'
    expect((await api(server.url, bob.token, 'POST', '/api/jobs', { code, name: 'identity' })).status).toBe(201)
    const grant = await api(server.url, bob.token, 'PUT', `/api/jobs/${code}/access`, {
      authorizedUserIds: [alice.userId, operator.userId],
    })
    expect(grant.status, JSON.stringify(grant.body)).toBe(200)
    const draft = draftFor('test.identity_guard', alice.userId)
    expect((await api(server.url, bob.token, 'PUT', `/api/jobs/${code}`, draft)).status).toBe(200)

    // Bob's validate sees bob's userId → plugin validator rejects the draft owned by alice's id.
    const bobValidate = await api(server.url, bob.token, 'POST', `/api/jobs/${code}/validate`, {})
    expect(bobValidate.status).toBe(200)
    expect(bobValidate.body.ok).toBe(false)
    expect(bobValidate.body.issues.some((i: any) => i.code === 'identity_mismatch' && i.nodeKey === 'id_node')).toBe(true)
    const bobPublish = await api(server.url, bob.token, 'POST', `/api/jobs/${code}/publish`, {})
    expect(bobPublish.status).toBe(422)
    expect(bobPublish.body.error.code).toBe('validation_failed')
    expect(bobPublish.body.error.details.issues.some((i: any) => i.code === 'identity_mismatch')).toBe(true)
    const bobTestRun = await api(server.url, bob.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(bobTestRun.status).toBe(422)
    expect(bobTestRun.body.error.code).toBe('validation_failed')

    // Alice's validate/publish/test run all use alice's userId.
    expect((await api(server.url, alice.token, 'POST', `/api/jobs/${code}/validate`, {})).body.ok).toBe(true)
    const published = await api(server.url, alice.token, 'POST', `/api/jobs/${code}/publish`, { message: 'alice publishes' })
    expect(published.status, JSON.stringify(published.body)).toBe(200)
    expect(published.body.createdBy).toBe('id-alice')
    const aliceTest = await api(server.url, alice.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(aliceTest.status, JSON.stringify(aliceTest.body)).toBe(201)
    const aliceTestDone = await waitRun(code, aliceTest.body.runSeq)
    expect(aliceTestDone.status).toBe('success')
    expect(aliceTestDone.nodes[0].output).toEqual({ via: alice.userId })

    // Real runs triggered by an operator, by Bob, or by the scheduler use the revision publisher's userId (Alice).
    const opReal = await api(server.url, operator.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(opReal.status, JSON.stringify(opReal.body)).toBe(201)
    const opRealDone = await waitRun(code, opReal.body.runSeq)
    expect(opRealDone.status).toBe('success')
    expect(opRealDone.nodes[0].output).toEqual({ via: alice.userId })

    const bobReal = await api(server.url, bob.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(bobReal.status).toBe(201)
    const bobRealDone = await waitRun(code, bobReal.body.runSeq)
    expect(bobRealDone.status).toBe('success')
    expect(bobRealDone.nodes[0].output).toEqual({ via: alice.userId })

    const scheduled = await server.ctx.runner.startRun({ jobCode: code, mode: 'real', triggerType: 'cron', params: {}, actor: 'scheduler' })
    const scheduledDone = await waitRun(code, scheduled.runSeq)
    expect(scheduledDone.status).toBe('success')
    expect(scheduledDone.nodes[0].output).toEqual({ via: alice.userId })
  })

  it('sets execution ctx.userId from the initiator for test runs and from the publisher for real runs, independent of validation', async () => {
    const code = 'identity-exec-job'
    expect((await api(server.url, bob.token, 'POST', '/api/jobs', { code, name: 'identity exec' })).status).toBe(201)
    const grant = await api(server.url, bob.token, 'PUT', `/api/jobs/${code}/access`, {
      authorizedUserIds: [alice.userId, operator.userId],
    })
    expect(grant.status, JSON.stringify(grant.body)).toBe(200)
    expect((await api(server.url, bob.token, 'PUT', `/api/jobs/${code}`, draftFor('test.identity_exec', 0))).status).toBe(200)

    // No plugin validator: Bob's test run starts and executes with Bob's identity.
    const bobTest = await api(server.url, bob.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(bobTest.status).toBe(201)
    const bobTestDone = await waitRun(code, bobTest.body.runSeq)
    expect(bobTestDone.status).toBe('success')
    expect(bobTestDone.nodes[0].output).toEqual({ via: bob.userId })

    // Alice publishes the draft; real runs (even triggered by Bob/operator/scheduler) execute as Alice.
    const aliceTest = await api(server.url, alice.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(aliceTest.status).toBe(201)
    expect((await waitRun(code, aliceTest.body.runSeq)).nodes[0].output).toEqual({ via: alice.userId })
    expect((await api(server.url, alice.token, 'POST', `/api/jobs/${code}/publish`, {})).status).toBe(200)
    const opReal = await api(server.url, operator.token, 'POST', `/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(opReal.status).toBe(201)
    const opDone = await waitRun(code, opReal.body.runSeq)
    expect(opDone.status).toBe('success')
    expect(opDone.nodes[0].output).toEqual({ via: alice.userId })
  })

  it('no longer exposes core account APIs, services, SDK fields or migrations', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/accounts', undefined],
      ['GET', '/api/accounts/providers', undefined],
      ['POST', '/api/accounts', { provider: 'example', name: 'x', username: 'u', password: 'p' }],
      ['PUT', '/api/accounts/acct_x', { name: 'x' }],
      ['DELETE', '/api/accounts/acct_x', undefined],
    ] as const) {
      const res = await api(server.url, admin.token, method, path, body)
      expect(res.status, `${method} ${path}`).toBe(404)
      expect(res.body.error.code).toBe('not_found')
    }
    expect((server.ctx as any).accounts).toBeUndefined()
    expect(server.ctx.db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='user_accounts'")).toEqual([])
    expect(server.ctx.db.all('SELECT version FROM schema_migrations')).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }])
    const me = await api(server.url, admin.token, 'GET', '/api/auth/me')
    expect(me.status).toBe(200)
    expect(me.body.user.username).toBe('admin')
    expect(typeof me.body.csrfToken).toBe('string')
  })
})
