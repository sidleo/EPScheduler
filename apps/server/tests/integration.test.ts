import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildBundleTgz, buildRelease, echoNode, slowNode, type BuiltRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Integration-Admin-Pass-1!'

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

class Client {
  cookies = new Map<string, string>()
  csrf: string | null = null
  token: string | null = null
  user: any = null

  constructor(readonly baseUrl: string) {}

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async login(username: string, password: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    const body: any = await res.json().catch(() => null)
    if (res.status === 200) {
      this.token = body.accessToken
      this.csrf = body.csrfToken
      this.user = body.user
      const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
      for (const sc of setCookies ?? []) {
        const [pair] = sc.split(';')
        const idx = pair.indexOf('=')
        if (idx > 0) this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
      }
    }
    return { status: res.status, body }
  }

  async req(method: string, path: string, body?: unknown, opts: { auth?: 'bearer' | 'cookie' | 'none'; csrf?: boolean; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any; text: string }> {
    const auth = opts.auth ?? 'bearer'
    const headers: Record<string, string> = { accept: 'application/json', ...(opts.headers ?? {}) }
    if (auth === 'bearer' && this.token) headers.authorization = `Bearer ${this.token}`
    if (auth === 'cookie') {
      headers.cookie = this.cookieHeader()
      if (method !== 'GET' && opts.csrf !== false && this.csrf && !('x-csrf-token' in headers)) headers['x-csrf-token'] = this.csrf
    }
    let payload: string | undefined
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const res = await fetch(`${this.baseUrl}${path}`, { method, headers, body: payload })
    const text = await res.text()
    let parsed: any = undefined
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = text
    }
    return { status: res.status, body: parsed, text }
  }

  get(path: string, opts?: any) {
    return this.req('GET', path, undefined, opts)
  }
  post(path: string, body?: unknown, opts?: any) {
    return this.req('POST', path, body ?? {}, opts)
  }
  put(path: string, body?: unknown, opts?: any) {
    return this.req('PUT', path, body, opts)
  }
  del(path: string, opts?: any) {
    return this.req('DELETE', path, undefined, opts)
  }
}

function baseDraft(overrides: Record<string, any> = {}): any {
  return {
    name: 'integration job',
    description: 'synthetic',
    group: 'int',
    tags: ['int'],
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

async function waitRun(client: Client, code: string, seq: number, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = await client.get(`/api/runs/${code}/${seq}`)
    if (res.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(res.body.status)) return res.body
    if (Date.now() > deadline) throw new Error(`run did not finish: ${JSON.stringify(res.body)}`)
    await sleep(40)
  }
}

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(30)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const cleanupDirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true })
})

describe('server composition root & vertical flow', () => {
  let server: RunningServer
  let client: Client
  const dataDir = tempDir('eps-int-data-')

  beforeAll(async () => {
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    client = new Client(server.url)
    const login = await client.login('admin', ADMIN_PASS)
    expect(login.status).toBe(200)
    // Register in-process test nodes through the public registry seam, with provider metadata for revision pins.
    server.ctx.nodes.register(
      {
        code: 'int.resource',
        category: 'int',
        displayName: 'Resource worker',
        configSchema: { type: 'object' },
        sideEffects: false,
        execute: async (input: any, ctx: any) => {
          workerStarts.push({ key: input.config.key, at: Date.now() })
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, Number(input.config.ms ?? 100))
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(t)
              resolve()
            })
          })
          workerEnds.push({ key: input.config.key, at: Date.now() })
          return { value: input.config.key }
        },
      },
      { plugin: { name: '@int/nodes', version: '1.0.0' } },
    )
    server.ctx.nodes.register(
      {
        code: 'int.hook',
        category: 'int',
        displayName: 'Hook',
        configSchema: { type: 'object' },
        sideEffects: true,
        execute: (input: any) => {
          hookCalls.push(String(input.config.label))
          return { ok: true }
        },
      },
      { plugin: { name: '@int/nodes', version: '1.0.0' } },
    )
    server.ctx.nodes.register(
      {
        code: 'int.side',
        category: 'int',
        displayName: 'Side effect',
        configSchema: { type: 'object' },
        sideEffects: true,
        dryRun: (config: any) => ({ ok: true, output: { preview: config.preview ?? true }, message: 'preview only' }),
        execute: () => {
          sideExecutions++
          return { ok: true, executed: true }
        },
      },
      { plugin: { name: '@int/nodes', version: '1.0.0' } },
    )
  })

  afterAll(async () => {
    await server.close()
  })

  const workerStarts: Array<{ key: string; at: number }> = []
  const workerEnds: Array<{ key: string; at: number }> = []
  const hookCalls: string[] = []
  let sideExecutions = 0

  it('exposes health, system info, stats, general node catalog with provider metadata', async () => {
    const anon = new Client(server.url)
    const health = await anon.get('/api/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ status: 'ok', version: '1.0.0' })
    expect(health.body.uptimeSeconds).toBeGreaterThanOrEqual(0)

    const info = await client.get('/api/system/info')
    expect(info.status).toBe(200)
    expect(info.body.version).toBe('1.0.0')
    expect(info.body.node).toBe(process.version)
    expect(typeof info.body.cordis).toBe('string')
    expect(info.body.nodes).toBeGreaterThanOrEqual(13)

    const nodes = await client.get('/api/nodetypes')
    const noop = nodes.body.items.find((i: any) => i.code === 'general.noop')
    expect(noop).toMatchObject({ available: true, error: null })
    expect(noop.plugin).toMatchObject({ name: '@epscheduler/plugin-general', version: '1.2.2' })
    const single = await client.get('/api/nodetypes/general.noop')
    expect(single.status).toBe(200)
    expect((await client.get('/api/nodetypes/nope.nope')).status).toBe(404)
  })

  it('create -> draft -> validate -> test run -> publish -> real run -> enable -> interval scheduling -> disable', async () => {
    const code = 'int-flow'
    // bad request shapes
    expect((await client.post('/api/jobs', { code: 'bad code!', name: 'x' })).status).toBe(400)
    expect((await client.post('/api/jobs', { code, name: 'Flow job', description: 'flow' })).status).toBe(201)
    expect((await client.post('/api/jobs', { code, name: 'dup' })).status).toBe(409)

    const empty = await client.post(`/api/jobs/${code}/validate`, {})
    expect(empty.status).toBe(200)
    expect(empty.body.ok).toBe(false)
    expect(empty.body.issues.some((i: any) => i.code === 'empty_graph')).toBe(true)

    // graph-invalid but structurally valid draft can be saved; validate reports errors
    const draft = baseDraft({
      graph: {
        nodes: [
          { nodeKey: 'n1', typeCode: 'general.noop', title: 'first', config: { message: 'hello', output: { ok: true } } },
          { nodeKey: 'n2', typeCode: 'int.side', config: { preview: 'p' } },
        ],
        edges: [{ fromNodeKey: 'n1', toNodeKey: 'ghost' }],
        hooks: [],
      },
    })
    expect((await client.put(`/api/jobs/${code}`, draft)).status).toBe(200)
    const invalid = await client.post(`/api/jobs/${code}/validate`, {})
    expect(invalid.body.ok).toBe(false)
    // A branch label equal to a non-upstream node name is still allowed as a legacy label,
    // but upstream failure/skip logic applies. Replace with an unconditional valid draft.
    const validDraft = baseDraft({
      graph: {
        nodes: [
          { nodeKey: 'n1', typeCode: 'general.noop', title: 'first', config: { message: 'hello', output: { ok: true } } },
          { nodeKey: 'n2', typeCode: 'int.side', title: 'side', config: { preview: 'p' } },
        ],
        edges: [{ fromNodeKey: 'n1', toNodeKey: 'n2' }],
        hooks: [{ event: 'on_success', typeCode: 'int.hook', config: { label: 'flow-success' } }],
      },
    })
    const put = await client.put(`/api/jobs/${code}`, validDraft)
    expect(put.status).toBe(200)
    expect(put.body.revisionDirty).toBe(true)
    const validated = await client.post(`/api/jobs/${code}/validate`, {})
    expect(validated.body.ok, JSON.stringify(validated.body)).toBe(true)

    // test run: pure node executes, side-effecting node uses dryRun, hooks do not run
    const testRun = await client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: { who: 'tester' } })
    expect(testRun.status).toBe(201)
    expect(testRun.body.revisionNo).toBeNull()
    const tested = await waitRun(client, code, testRun.body.runSeq)
    expect(tested.status, JSON.stringify(tested)).toBe('success')
    expect(tested.mode).toBe('test')
    expect(tested.triggerType).toBe('manual_test')
    expect(tested.params).toMatchObject({ who: 'tester' })
    expect(tested.nodes.find((n: any) => n.nodeKey === 'n2').output).toEqual({ preview: 'p' })
    expect(sideExecutions).toBe(0)
    expect(hookCalls).toEqual([])

    // real run without a revision -> 409 revision_missing
    const missing = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('revision_missing')

    const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'v1' })
    expect(pub.status).toBe(200)
    expect(pub.body.revNo).toBe(1)
    expect(pub.body.hostVersion).toBe('1.0.0')
    expect(pub.body.pluginPins['@epscheduler/plugin-general']).toEqual({ version: '1.2.2' })
    expect(pub.body.pluginPins['@int/nodes']).toEqual({ version: '1.0.0' })

    const real = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(real.status).toBe(201)
    expect(real.body.revisionNo).toBe(1)
    const realDone = await waitRun(client, code, real.body.runSeq)
    expect(realDone.status).toBe('success')
    expect(sideExecutions).toBe(1) // real run executes the side-effecting node
    expect(hookCalls).toEqual(['flow-success'])
    // node log endpoint
    const log = await client.get(`/api/runs/${code}/${real.body.runSeq}/nodes/n1/log`)
    expect(log.status).toBe(200)
    expect(typeof log.body.text).toBe('string')
    expect(log.body.text.length).toBeGreaterThan(0)
    expect((await client.get(`/api/runs/${code}/${real.body.runSeq}/nodes/nope/log`)).status).toBe(404)

    // make draft dirty -> real refused, test still allowed
    const dirtyDraft = baseDraft({ name: 'Flow job v2', graph: validDraft.graph })
    expect((await client.put(`/api/jobs/${code}`, dirtyDraft)).status).toBe(200)
    const dirtyReal = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(dirtyReal.status).toBe(409)
    expect(dirtyReal.body.error.code).toBe('revision_dirty')
    expect((await client.post(`/api/jobs/${code}/runs`, { mode: 'test' })).status).toBe(201)
    expect((await client.post(`/api/jobs/${code}/publish`, {})).body.revNo).toBe(2)

    // enable manual job: no schedule
    const enManual = await client.post(`/api/jobs/${code}/enable`, {})
    expect(enManual.status).toBe(200)
    expect(enManual.body.nextRunAt).toBeNull()

    // interval schedule: enable computes nextRunAt; scheduler tick fires a real cron-triggered run
    const intervalDraft = baseDraft({
      name: 'Flow job interval',
      schedule: { kind: 'interval', intervalSeconds: 60, timezone: 'Asia/Shanghai', misfireGraceSeconds: 5, coalesce: false },
      graph: validDraft.graph,
    })
    expect((await client.put(`/api/jobs/${code}`, intervalDraft)).status).toBe(200)
    const pub3 = await client.post(`/api/jobs/${code}/publish`, {})
    expect(pub3.status).toBe(200)
    const dis = await client.post(`/api/jobs/${code}/disable`, {})
    expect(dis.body.nextRunAt).toBeNull()
    const en = await client.post(`/api/jobs/${code}/enable`, {})
    expect(typeof en.body.nextRunAt).toBe('string')
    const nextAt = Date.parse(en.body.nextRunAt)
    expect(nextAt).toBeGreaterThan(Date.now() + 50_000)
    expect(nextAt).toBeLessThan(Date.now() + 70_000)
    // Force the persisted schedule to be due, then tick the scheduler (transactional claim advances nextRunAt).
    const dueIso = new Date(Date.now() - 1000).toISOString()
    server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [dueIso, code])
    await server.ctx.scheduler.tick(new Date())
    const runs = await client.get(`/api/runs?jobCode=${code}&size=50`)
    const scheduled = runs.body.items.find((r: any) => r.triggerType === 'cron')
    expect(scheduled, JSON.stringify(runs.body.items)).toBeTruthy()
    const scheduledDone = await waitRun(client, code, scheduled.runSeq)
    expect(scheduledDone.status).toBe('success')
    expect(scheduledDone.mode).toBe('real')
    expect(scheduledDone.revisionNo).toBe(3)
    const afterTick = await client.get(`/api/jobs/${code}`)
    expect(Date.parse(afterTick.body.nextRunAt)).toBeGreaterThan(Date.now())
    // disabled job: scheduler does not fire even if next_run_at is stale
    expect((await client.post(`/api/jobs/${code}/disable`, {})).status).toBe(200)
    server.ctx.db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 1000).toISOString(), code])
    const before = (await client.get(`/api/runs?jobCode=${code}&size=100`)).body.total
    await server.ctx.scheduler.tick(new Date())
    expect((await client.get(`/api/runs?jobCode=${code}&size=100`)).body.total).toBe(before)
    // lastRun summary present
    const detail = await client.get(`/api/jobs/${code}`)
    expect(detail.body.lastRun).toBeTruthy()
    expect(detail.body.revisionNo).toBe(3)
  })

  it('scheduler misfire/coalesce and one-shot date schedules', async () => {
    const db = server.ctx.db
    // coalesce=false: misfire beyond grace is skipped and nextRunAt advances
    const skippedJob = 'int-misfire-skip'
    await client.post('/api/jobs', { code: skippedJob, name: 'misfire skip' })
    await client.put(`/api/jobs/${skippedJob}`, baseDraft({
      schedule: { kind: 'interval', intervalSeconds: 60, timezone: 'UTC', misfireGraceSeconds: 5, coalesce: false },
      graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'x' } }], edges: [], hooks: [] },
    }))
    await client.post(`/api/jobs/${skippedJob}/publish`, {})
    await client.post(`/api/jobs/${skippedJob}/enable`, {})
    db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 120_000).toISOString(), skippedJob])
    await server.ctx.scheduler.tick(new Date())
    expect((await client.get(`/api/runs?jobCode=${skippedJob}`)).body.total).toBe(0)
    const afterSkip = await client.get(`/api/jobs/${skippedJob}`)
    expect(Date.parse(afterSkip.body.nextRunAt)).toBeGreaterThan(Date.now())
    await client.post(`/api/jobs/${skippedJob}/disable`, {})

    // coalesce=true: misfire fires exactly once; nextRunAt advances beyond now
    const coalesceJob = 'int-misfire-coalesce'
    await client.post('/api/jobs', { code: coalesceJob, name: 'misfire coalesce' })
    await client.put(`/api/jobs/${coalesceJob}`, baseDraft({
      schedule: { kind: 'interval', intervalSeconds: 60, timezone: 'UTC', misfireGraceSeconds: 5, coalesce: true },
      graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'x' } }], edges: [], hooks: [] },
    }))
    await client.post(`/api/jobs/${coalesceJob}/publish`, {})
    await client.post(`/api/jobs/${coalesceJob}/enable`, {})
    db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 10 * 60_000).toISOString(), coalesceJob])
    await server.ctx.scheduler.tick(new Date())
    await server.ctx.scheduler.tick(new Date())
    const coalesceRuns = await client.get(`/api/runs?jobCode=${coalesceJob}`)
    expect(coalesceRuns.body.total).toBe(1)
    expect(coalesceRuns.body.items[0].triggerType).toBe('cron')
    const afterCoalesce = await client.get(`/api/jobs/${coalesceJob}`)
    expect(Date.parse(afterCoalesce.body.nextRunAt)).toBeGreaterThan(Date.now())
    await client.post(`/api/jobs/${coalesceJob}/disable`, {})

    // date schedule fires once and clears nextRunAt
    const dateJob = 'int-date'
    await client.post('/api/jobs', { code: dateJob, name: 'date job' })
    await client.put(`/api/jobs/${dateJob}`, baseDraft({
      schedule: { kind: 'date', runDate: '2030-01-01T00:00:00', timezone: 'Asia/Shanghai' },
      graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'x' } }], edges: [], hooks: [] },
    }))
    await client.post(`/api/jobs/${dateJob}/publish`, {})
    const enDate = await client.post(`/api/jobs/${dateJob}/enable`, {})
    expect(enDate.body.nextRunAt).toBe('2029-12-31T16:00:00.000Z')
    db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 1000).toISOString(), dateJob])
    await server.ctx.scheduler.tick(new Date())
    expect((await client.get(`/api/runs?jobCode=${dateJob}`)).body.total).toBe(1)
    expect((await client.get(`/api/jobs/${dateJob}`)).body.nextRunAt).toBeNull()
    await server.ctx.scheduler.tick(new Date())
    expect((await client.get(`/api/runs?jobCode=${dateJob}`)).body.total).toBe(1)
    await client.post(`/api/jobs/${dateJob}/disable`, {})
  })

  it('serializes resources across parallel nodes and runs hooks only for real runs', async () => {
    const code = 'int-resource'
    workerStarts.length = 0
    workerEnds.length = 0
    hookCalls.length = 0
    await client.post('/api/jobs', { code, name: 'resource job' })
    const draft = baseDraft({
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
      graph: {
        nodes: [
          { nodeKey: 'w1', typeCode: 'int.resource', config: { key: 'w1', ms: 120 }, resource: { warehouse: 'account-a' } },
          { nodeKey: 'w2', typeCode: 'int.resource', config: { key: 'w2', ms: 120 }, resource: { warehouse: 'account-a' } },
          { nodeKey: 'w3', typeCode: 'int.resource', config: { key: 'w3', ms: 120 }, resource: { warehouse: 'account-b' } },
        ],
        edges: [],
        hooks: [{ event: 'on_success', typeCode: 'int.hook', config: { label: 'res-success' } }],
      },
    })
    expect((await client.put(`/api/jobs/${code}`, draft)).status).toBe(200)
    expect((await client.post(`/api/jobs/${code}/publish`, {})).status).toBe(200)

    const testRun = await client.post(`/api/jobs/${code}/runs`, { mode: 'test' })
    expect(testRun.body.status === 'pending' || testRun.body.status === 'running').toBe(true)
    const tested = await waitRun(client, code, testRun.body.runSeq)
    expect(tested.status).toBe('success')
    expect(hookCalls).toEqual([])

    const real = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    const done = await waitRun(client, code, real.body.runSeq)
    expect(done.status).toBe('success')
    expect(hookCalls).toEqual(['res-success'])
    const byKey = new Map(done.nodes.map((n: any) => [n.nodeKey, n]))
    const w1 = byKey.get('w1') as any
    const w2 = byKey.get('w2') as any
    const [first, second] = Date.parse(w1.startedAt) <= Date.parse(w2.startedAt) ? [w1, w2] : [w2, w1]
    expect(Date.parse(second.startedAt)).toBeGreaterThanOrEqual(Date.parse(first.finishedAt) - 5)
    // w3 uses a different resource key: it overlaps with at least one of the serialized pair
    const w3 = byKey.get('w3') as any
    const overlaps = [w1, w2].some((w: any) => Date.parse(w3.startedAt) < Date.parse(w.finishedAt) && Date.parse(w3.finishedAt) > Date.parse(w.startedAt))
    expect(overlaps).toBe(true)
  })

  it('import: legacy enabled:true stays disabled; duplicate webhook tokens are preview errors; webhook works when disabled', async () => {
    const yamlSingle = [
      'schema_version: 1',
      'jobs:',
      '- schema_version: 1',
      '  job:',
      '    code: int-legacy',
      '    name: 导入合成作业',
      '    group_name: 迁移',
      '    tags: [legacy]',
      '    description: synthetic',
      '    enabled: true',
      '    retry_num: 0',
      '    run_timeout_seconds: 0',
      '    schedule:',
      '      kind: cron',
      '      cron: "0 9 * * *"',
      '      timezone: Asia/Shanghai',
      '      misfire_grace_seconds: 60',
      '      coalesce: true',
      '    concurrency:',
      '      policy: skip',
      '      queue_limit: 1',
      '      max_parallel_nodes: 1',
      '    default_params: {}',
      '    webhook_token: int-legacy-token',
      '  graph:',
      '    nodes:',
      '    - node_key: n1',
      '      type_code: general.noop',
      '      config: { message: hi }',
      '    edges: []',
      '    hooks: []',
    ].join('\n')
    const preview = await client.post('/api/transfer/import/preview', { yaml: yamlSingle })
    expect(preview.status).toBe(200)
    expect(preview.body.ok, preview.text).toBe(true)
    expect(preview.body.definition.code).toBe('int-legacy')
    expect(preview.body.definition.graph.nodes[0].resource).toBeUndefined()

    const apply = await client.post('/api/transfer/import/apply', { yaml: yamlSingle })
    expect(apply.status).toBe(201)
    expect(apply.body.enabled, 'imported jobs must start disabled even if legacy enabled=true').toBe(false)
    expect(apply.body.nextRunAt).toBeNull()
    expect(apply.body.webhookConfigured).toBe(true)
    expect(apply.body.webhookToken).toBeUndefined()
    // Legacy exports omit node_timeout_seconds: the legacy ORM default is 0 (no timeout), not the new-job default 300.
    expect(apply.body.draft.nodeTimeoutSeconds).toBe(0)
    // Newly created jobs still default to 300s node timeout.
    const fresh = await client.post('/api/jobs', { code: 'int-new-defaults', name: 'defaults' })
    expect(fresh.status).toBe(201)
    expect(fresh.body.draft.nodeTimeoutSeconds).toBe(300)

    // disabled job can still be triggered by its preserved legacy webhook token
    const anon = new Client(server.url)
    const wh = await anon.post('/webhook/int-legacy-token', { hello: 'world' })
    expect(wh.status).toBe(201)
    expect(wh.body.triggerType).toBe('webhook')
    expect(wh.body.revisionNo).toBe(1)
    expect(wh.body.params).toMatchObject({ hello: 'world' })
    expect((await waitRun(client, 'int-legacy', wh.body.runSeq)).status).toBe('success')
    // re-import of an existing code is refused and does not create a new revision
    const dup = await client.post('/api/transfer/import/apply', { yaml: yamlSingle })
    expect(dup.status).toBe(409)
    expect(dup.body.error.details.codes).toContain('int-legacy')
    // explicit enable computes the cron nextRunAt
    const enabled = await client.post('/api/jobs/int-legacy/enable', {})
    expect(enabled.status).toBe(200)
    expect(typeof enabled.body.nextRunAt).toBe('string')
    await client.post('/api/jobs/int-legacy/disable', {})
    // audit records legacyEnabled for the operator and import ran as the admin actor
    const audits = await client.get('/api/system/audits?size=100')
    const importAudit = audits.body.items.find((a: any) => a.action === 'job.import' && Array.isArray(a.details?.codes) && a.details.codes.includes('int-legacy'))
    expect(importAudit).toBeTruthy()
    expect(importAudit.details.legacyEnabled).toEqual(['int-legacy'])
    expect(importAudit.details.enabled).toEqual([])

    // duplicate webhook tokens within a batch are reported by preview and block apply
    const dupYaml = [
      'jobs:',
      '- job:',
      '    code: int-dup-a',
      '    name: A',
      '    enabled: false',
      '    webhook_token: shared-token-xyz',
      '    schedule: { kind: manual, timezone: UTC }',
      '    concurrency: { policy: allow, queue_limit: 0, max_parallel_nodes: 1 }',
      '  graph:',
      '    nodes:',
      '    - node_key: n1',
      '      type_code: general.noop',
      '      config: {}',
      '- job:',
      '    code: int-dup-b',
      '    name: B',
      '    enabled: true',
      '    webhook_token: shared-token-xyz',
      '    schedule: { kind: manual, timezone: UTC }',
      '    concurrency: { policy: allow, queue_limit: 0, max_parallel_nodes: 1 }',
      '  graph:',
      '    nodes:',
      '    - node_key: n1',
      '      type_code: general.noop',
      '      config: {}',
    ].join('\n')
    const dupPreview = await client.post('/api/transfer/import/preview', { yaml: dupYaml })
    expect(dupPreview.status).toBe(200)
    expect(dupPreview.body.ok).toBe(false)
    expect(dupPreview.body.jobs).toHaveLength(2)
    for (const j of dupPreview.body.jobs) {
      expect(j.ok).toBe(false)
      expect(j.issues.some((i: any) => i.code === 'duplicate_webhook_token')).toBe(true)
    }
    const dupApply = await client.post('/api/transfer/import/apply', { yaml: dupYaml })
    expect(dupApply.status).toBe(422)
    expect((await client.get('/api/jobs/int-dup-a')).status).toBe(404)
    expect((await client.get('/api/jobs/int-dup-b')).status).toBe(404)
  })

  it('CRUD guards: RBAC for viewer/operator, CSRF on cookie writes, user administration, audit redaction', async () => {
    const viewerName = 'int-viewer'
    const created = await client.post('/api/users', { username: viewerName, displayName: 'Viewer', password: 'Viewer-Pass-123!', role: 'viewer' })
    expect(created.status).toBe(201)
    expect(JSON.stringify(created.body)).not.toContain('password')
    // duplicate username / invalid role
    expect((await client.post('/api/users', { username: viewerName, password: 'Viewer-Pass-123!', role: 'viewer' })).status).toBe(409)
    expect((await client.post('/api/users', { username: 'bad-role', password: 'Viewer-Pass-123!', role: 'root' })).status).toBe(400)

    const viewer = new Client(server.url)
    expect((await viewer.login(viewerName, 'Viewer-Pass-123!')).status).toBe(200)
    expect((await viewer.get('/api/jobs')).status).toBe(200)
    expect((await viewer.post('/api/jobs', { code: 'nope', name: 'nope' })).status).toBe(403)
    expect((await viewer.get('/api/users')).status).toBe(403)
    expect((await viewer.get('/api/system/audits')).status).toBe(403)
    expect((await viewer.post('/api/plugins/resolve', { url: 'https://github.com/a/b' })).status).toBe(403)

    // Cookie writes require CSRF; Bearer writes do not.
    const noCsrf = await client.post('/api/jobs', { code: 'int-csrf', name: 'csrf' }, { auth: 'cookie', csrf: false })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const wrongCsrf = await client.req('POST', '/api/jobs', { code: 'int-csrf', name: 'csrf' }, { auth: 'cookie', headers: { 'x-csrf-token': 'wrong' } })
    expect(wrongCsrf.status).toBe(403)
    const okCsrf = await client.post('/api/jobs', { code: 'int-csrf', name: 'csrf' }, { auth: 'cookie' })
    expect(okCsrf.status).toBe(201)
    expect((await client.req('POST', '/api/jobs', { code: 'int-bearer', name: 'bearer' }, { auth: 'bearer' })).status).toBe(201)

    // Users: patch password revokes sessions; last admin protected; cannot delete self
    const viewerId = created.body.id
    expect((await client.req('PATCH', `/api/users/${viewerId}`, { password: 'Viewer-Pass-456!' })).status).toBe(200)
    expect((await viewer.get('/api/auth/me')).status).toBe(401)
    expect((await viewer.login(viewerName, 'Viewer-Pass-123!')).status).toBe(401)
    expect((await viewer.login(viewerName, 'Viewer-Pass-456!')).status).toBe(200)
    const adminId = client.user.id
    expect([400, 403, 409]).toContain((await client.req('PATCH', `/api/users/${adminId}`, { active: false })).status)
    expect([400, 403, 409]).toContain((await client.del(`/api/users/${adminId}`)).status)
    expect((await client.del(`/api/users/${viewerId}`)).status).toBe(204)
    expect((await client.del(`/api/users/${viewerId}`)).status).toBe(404)

    // Audit redaction: secrets in run params / job names must not appear in audits.
    await client.post('/api/jobs/int-dup-a', {}) // 404 harmless
    await client.post('/api/jobs', { code: 'int-secret', name: 'Secret job' })
    const secret = 'ghp_integrationalsecret0123456789'
    const res = await client.post('/api/jobs/int-secret/runs', { mode: 'test', params: { password: 'pw-secret-value', nested: { token: 'tok-secret', apiKey: secret }, keep: 1 } })
    expect(res.status).toBe(422) // empty graph draft fails validation before creating a run
    const audits = await client.get('/api/system/audits?size=200')
    const serialized = JSON.stringify(audits.body)
    expect(serialized).not.toContain('pw-secret-value')
    expect(serialized).not.toContain('tok-secret')
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('Viewer-Pass-123!')
    const actions = audits.body.items.map((a: any) => a.action)
    for (const expected of ['auth.login.success', 'auth.login.failure', 'user.create', 'user.update', 'user.delete', 'job.create', 'job.update', 'job.validate', 'job.publish', 'run.start', 'schedule.fire', 'job.import', 'webhook.trigger']) {
      expect(actions, `missing audit action ${expected}`).toContain(expected)
    }
    // non-admin cannot read stats.users
    const viewer2 = new Client(server.url)
    expect((await client.post('/api/users', { username: 'int-viewer2', displayName: 'Viewer 2', password: 'Viewer-Pass-789!', role: 'viewer' })).status).toBe(201)
    expect((await viewer2.login('int-viewer2', 'Viewer-Pass-789!')).status).toBe(200)
    const statsViewer = await viewer2.get('/api/system/stats')
    expect(statsViewer.status).toBe(200)
    expect(statsViewer.body.users).toBeUndefined()
    const statsAdmin = await client.get('/api/system/stats')
    expect(typeof statsAdmin.body.users).toBe('number')
  })

  it('serves the web console dist with SPA fallback when configured', async () => {
    const dist = tempDir('eps-webdist-')
    mkdirSync(join(dist, 'assets'), { recursive: true })
    writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root">console</div>')
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log("app")')
    const webServer = await startServer({ dataDir: tempDir('eps-int-web-'), port: 0, schedulerDisabled: true, webDist: dist, adminUsername: 'admin', adminPassword: ADMIN_PASS, onLog: () => undefined })
    try {
      const base = webServer.url
      const index = await fetch(`${base}/`)
      expect(index.status).toBe(200)
      expect(index.headers.get('content-type')).toContain('text/html')
      expect(await index.text()).toContain('console')
      const spa = await fetch(`${base}/jobs/some/deep/link`, { headers: { accept: 'text/html' } })
      expect(spa.status).toBe(200)
      expect(await spa.text()).toContain('console')
      const asset = await fetch(`${base}/assets/app.js`)
      expect(asset.status).toBe(200)
      expect(asset.headers.get('content-type')).toContain('javascript')
      const api404 = await fetch(`${base}/api/does-not-exist`, { headers: { accept: 'text/html' } })
      expect(api404.status).toBe(404)
      expect((await api404.json()).error.code).toBe('not_found')
      const traversal = await fetch(`${base}/..%2f..%2fetc%2fpasswd`, { headers: { accept: 'text/html' } })
      // falls back to index.html, never leaks files outside the dist
      expect(await traversal.text()).not.toContain('root:')
    } finally {
      await webServer.close()
    }
  })
})

describe('plugin manager end-to-end & restart with active plugin', () => {
  const dataDir = tempDir('eps-int-plugin-')
  const releaseDir = tempDir('eps-int-release-')
  const pluginName = '@int/plugin-alpha'
  let releaseV1: BuiltRelease
  let releaseV2: BuiltRelease
  let bundleTgz: string
  let server: RunningServer
  let client: Client

  beforeAll(async () => {
    releaseV1 = buildRelease(
      [
        {
          name: pluginName,
          version: '1.0.0',
          displayName: 'Int Alpha',
          nodes: [echoNode('intalpha.echo', 'Alpha echo'), slowNode('intalpha.slow', 'Alpha slow')],
        },
        { name: '@int/plugin-beta', version: '1.0.0', displayName: 'Int Beta', nodes: [echoNode('intbeta.echo', 'Beta echo')] },
      ],
      { dir: join(releaseDir, 'v1'), release: 'train.1' },
    )
    releaseV2 = buildRelease(
      [
        {
          name: pluginName,
          version: '2.0.0',
          displayName: 'Int Alpha v2',
          nodes: [echoNode('intalpha.echo', 'Alpha echo'), slowNode('intalpha.slow', 'Alpha slow')],
        },
      ],
      { dir: join(releaseDir, 'v2'), release: 'train.2' },
    )
    bundleTgz = buildBundleTgz(releaseV1, { wrapDir: 'bundle-root' })
    server = await startServer({ dataDir, port: 0, schedulerDisabled: true, adminUsername: 'admin', adminPassword: ADMIN_PASS, onLog: () => undefined })
    client = new Client(server.url)
    expect((await client.login('admin', ADMIN_PASS)).status).toBe(200)
  })

  afterAll(async () => {
    await server.close()
  })

  it('resolves an offline bundle (dir + tgz) and installs one selected package only', async () => {
    const resolveDir = await client.post('/api/plugins/resolve-bundle', { path: releaseV1.dir })
    expect(resolveDir.status, resolveDir.text).toBe(200)
    expect(resolveDir.body.release).toMatchObject({ tag: 'train.1', commit: releaseV1.index.commit, url: releaseV1.dir })
    expect(resolveDir.body.plugins.map((p: any) => p.name).sort()).toEqual(['@int/plugin-alpha', '@int/plugin-beta'])

    const resolveTgz = await client.post('/api/plugins/resolve-bundle', { path: bundleTgz })
    expect(resolveTgz.status, resolveTgz.text).toBe(200)
    expect(resolveTgz.body.release.commit).toBe(releaseV1.index.commit)
    expect(resolveTgz.body.plugins).toHaveLength(2)

    // Wrong expected.sha256 -> release_mismatch, nothing installed
    const wrongSha = await client.post('/api/plugins/install-bundle', {
      path: releaseV1.dir,
      package: pluginName,
      confirm: true,
      expected: { commit: releaseV1.index.commit, sha256: '0'.repeat(64) },
    })
    expect(wrongSha.status).toBe(409)
    expect(wrongSha.body.error.code).toBe('plugin.release_mismatch')
    // Wrong commit -> release_mismatch
    const wrongCommit = await client.post('/api/plugins/install-bundle', {
      path: releaseV1.dir,
      package: pluginName,
      confirm: true,
      expected: { commit: 'f'.repeat(40), sha256: releaseV1.plugins[0]!.sha256 },
    })
    expect(wrongCommit.status).toBe(409)
    expect(wrongCommit.body.error.code).toBe('plugin.release_mismatch')
    // Missing confirm -> 400
    expect((await client.post('/api/plugins/install-bundle', { path: releaseV1.dir, package: pluginName, expected: { commit: releaseV1.index.commit, sha256: releaseV1.plugins[0]!.sha256 } })).status).toBe(400)
    // Unknown package -> 404
    expect((await client.post('/api/plugins/install-bundle', { path: releaseV1.dir, package: '@nope/none', confirm: true, expected: { commit: releaseV1.index.commit, sha256: releaseV1.plugins[0]!.sha256 } })).status).toBe(404)
    expect((await client.get('/api/plugins')).body.items.filter((p: any) => !p.builtin)).toEqual([])

    // Tampered tarball: copy bundle, modify a tarball byte, index keeps old digest -> digest_mismatch
    const tampered = tempDir('eps-tampered-')
    for (const f of ['eps-plugins.json', releaseV1.plugins[0]!.tarball]) {
      writeFileSync(join(tampered, f), readFileSync(join(releaseV1.dir, f)))
    }
    writeFileSync(join(tampered, releaseV1.plugins[0]!.tarball), Buffer.concat([readFileSync(join(tampered, releaseV1.plugins[0]!.tarball)), Buffer.from('tamper')]))
    const digest = await client.post('/api/plugins/install-bundle', {
      path: tampered,
      package: pluginName,
      confirm: true,
      expected: { commit: releaseV1.index.commit, sha256: releaseV1.plugins[0]!.sha256 },
    })
    expect(digest.status).toBe(422)
    expect(digest.body.error.code).toBe('plugin.digest_mismatch')
    expect((await client.get('/api/plugins')).body.items.filter((p: any) => !p.builtin)).toEqual([])

    // Install only alpha from the directory bundle.
    const installed = await client.post('/api/plugins/install-bundle', {
      path: releaseV1.dir,
      package: pluginName,
      confirm: true,
      expected: { commit: releaseV1.index.commit, sha256: releaseV1.plugins[0]!.sha256 },
    })
    expect(installed.status, installed.text).toBe(200)
    expect(installed.body).toMatchObject({ name: pluginName, version: '1.0.0', activeVersion: '1.0.0', enabled: true, status: 'active', installedVersions: ['1.0.0'] })
    expect(installed.body.source.commit).toBe(releaseV1.index.commit)
    expect(installed.body.source.sha256).toBe(releaseV1.plugins[0]!.sha256)
    expect((await client.get('/api/plugins')).body.items.map((p: any) => p.name)).toEqual([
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
      pluginName,
    ])
    // Only alpha was installed: beta node is not registered.
    expect((await client.get('/api/nodetypes/intalpha.echo')).status).toBe(200)
    expect((await client.get('/api/nodetypes/intbeta.echo')).status).toBe(404)
    expect((await client.get('/api/nodetypes/intalpha.echo')).body.plugin).toEqual({ name: pluginName, version: '1.0.0' })
    // Installed versions are immutable: re-installing the same version is a 409 conflict, never an overwrite.
    const again = await client.post('/api/plugins/install-bundle', {
      path: releaseV1.dir,
      package: pluginName,
      confirm: true,
      expected: { commit: releaseV1.index.commit, sha256: releaseV1.plugins[0]!.sha256 },
    })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('plugin.already_installed')
    expect((await client.get('/api/plugins')).body.items.find((p: any) => p.name === pluginName).activeVersion).toBe('1.0.0')
  })

  it('pins provider versions on publish; installing a new version does not switch active; rollback/enable and pin checks', async () => {
    const code = 'int-plugin-job'
    await client.post('/api/jobs', { code, name: 'plugin job' })
    const draft = baseDraft({
      graph: {
        nodes: [{ nodeKey: 'e1', typeCode: 'intalpha.echo', config: { message: 'plugin says hi' } }],
        edges: [],
        hooks: [],
      },
    })
    expect((await client.put(`/api/jobs/${code}`, draft)).status).toBe(200)
    const pub = await client.post(`/api/jobs/${code}/publish`, {})
    expect(pub.status, pub.text).toBe(200)
    expect(pub.body.pluginPins[pluginName]).toEqual({ version: '1.0.0', sha256: releaseV1.plugins[0]!.sha256 })
    const run = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(run.status, run.text).toBe(201)
    const done = await waitRun(client, code, run.body.runSeq)
    expect(done.status).toBe('success')
    expect(done.nodes[0].output).toMatchObject({ value: 'plugin says hi', data: { echoed: true } })

    // Install v2: versioned directory added, active version stays 1.0.0 (no silent switch).
    const v2 = await client.post('/api/plugins/install-bundle', {
      path: releaseV2.dir,
      package: pluginName,
      confirm: true,
      expected: { commit: releaseV2.index.commit, sha256: releaseV2.plugins[0]!.sha256 },
    })
    expect(v2.status, v2.text).toBe(200)
    expect(v2.body.activeVersion).toBe('1.0.0')
    expect(v2.body.installedVersions).toEqual(['1.0.0', '2.0.0'])
    expect(v2.body.version).toBe('1.0.0')
    // job still runs on v1 pins
    expect((await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })).status).toBe(201)

    // Rollback switches to 2.0.0 -> pinned revision 1.0.0 refuses to run
    const rolled = await client.post('/api/plugins/rollback', { name: pluginName, version: '2.0.0' })
    expect(rolled.status, rolled.text).toBe(200)
    expect(rolled.body.activeVersion).toBe('2.0.0')
    expect(rolled.body.version).toBe('2.0.0')
    const mismatched = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(mismatched.status).toBe(409)
    expect(mismatched.body.error.code).toBe('plugin_version_mismatch')
    // test runs still work on the active version (draft has no pins)
    expect((await client.post(`/api/jobs/${code}/runs`, { mode: 'test' })).status).toBe(201)
    // rollback to a missing version -> 404
    const missing = await client.post('/api/plugins/rollback', { name: pluginName, version: '9.9.9' })
    expect(missing.status).toBe(404)
    // rollback to 1.0.0 makes the pinned revision runnable again
    const back = await client.post('/api/plugins/rollback', { name: pluginName, version: '1.0.0' })
    expect(back.status).toBe(200)
    const rerun = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(rerun.status).toBe(201)
    expect((await waitRun(client, code, rerun.body.runSeq)).status).toBe('success')
    // disable keeps activeVersion; enable re-activates the shown version
    const disabled = await client.post('/api/plugins/disable', { name: pluginName })
    expect(disabled.status).toBe(200)
    expect(disabled.body).toMatchObject({ enabled: false, status: 'disabled', activeVersion: '1.0.0', version: '1.0.0' })
    expect((await client.get('/api/nodetypes/intalpha.echo')).status).toBe(404)
    const blocked = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('plugin_unavailable')
    const enabled = await client.post('/api/plugins/enable', { name: pluginName })
    expect(enabled.status).toBe(200)
    expect(enabled.body).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
    expect((await client.get('/api/nodetypes/intalpha.echo')).status).toBe(200)
  })

  it('protects active runs from disable/remove and revisions from removal', async () => {
    const code = 'int-plugin-slow'
    await client.post('/api/jobs', { code, name: 'slow plugin job' })
    await client.put(`/api/jobs/${code}`, baseDraft({
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
      graph: { nodes: [{ nodeKey: 'slow', typeCode: 'intalpha.slow', config: { ms: 1500 } }], edges: [], hooks: [] },
    }))
    expect((await client.post(`/api/jobs/${code}/publish`, {})).status).toBe(200)
    const run = await client.post(`/api/jobs/${code}/runs`, { mode: 'real' })
    expect(run.status).toBe(201)
    await waitUntil(async () => {
      const cur = await client.get(`/api/runs/${code}/${run.body.runSeq}`)
      return cur.body.nodes[0]?.status === 'running'
    }, 5000, 'slow plugin node running')

    const disableWhileBusy = await client.post('/api/plugins/disable', { name: pluginName })
    expect(disableWhileBusy.status).toBe(409)
    expect(disableWhileBusy.body.error.code).toBe('plugin.active_runs')
    const rollbackWhileBusy = await client.post('/api/plugins/rollback', { name: pluginName, version: '2.0.0' })
    expect(rollbackWhileBusy.status).toBe(409)
    expect(rollbackWhileBusy.body.error.code).toBe('plugin.active_runs')
    const removeWhileBusy = await client.post('/api/plugins/remove', { name: pluginName })
    expect(removeWhileBusy.status).toBe(409)
    expect(removeWhileBusy.body.error.code).toBe('plugin.active_runs')

    // stop the run, then removal is still refused because published revisions pin the plugin
    const stopped = await client.post(`/api/runs/${code}/${run.body.runSeq}/stop`, {})
    expect(stopped.status).toBe(200)
    expect(stopped.body.status).toBe('cancelled')
    const removeReferenced = await client.post('/api/plugins/remove', { name: pluginName })
    expect(removeReferenced.status).toBe(409)
    expect(removeReferenced.body.error.code).toBe('plugin.referenced_by_revision')
    expect(removeReferenced.body.error.details.revisions.length).toBeGreaterThan(0)
  })

  it('offline bundle .tgz installs, failed activation is isolated, and active plugins restore after restart', async () => {
    // Install beta from the deterministic .tgz bundle (wrapped in a single directory).
    const betaIdx = releaseV1.plugins.findIndex((p) => p.spec.name === '@int/plugin-beta')
    const betaSha = releaseV1.plugins[betaIdx]!.sha256
    const beta = await client.post('/api/plugins/install-bundle', {
      path: bundleTgz,
      package: '@int/plugin-beta',
      confirm: true,
      expected: { commit: releaseV1.index.commit, sha256: betaSha },
    })
    expect(beta.status, beta.text).toBe(200)
    expect(beta.body).toMatchObject({ name: '@int/plugin-beta', activeVersion: '1.0.0', status: 'active' })
    expect((await client.get('/api/nodetypes/intbeta.echo')).status).toBe(200)

    // A plugin whose entry throws during activation is reported as plugin.activation_failed and does not break the host.
    const badRelease = buildRelease(
      [
        {
          name: '@int/plugin-broken',
          version: '1.0.0',
          entrySource: "export default { name: 'broken', inject: ['nodes'], apply() { throw new Error('boom during activation') } }\n",
        },
      ],
      { release: 'broken.1' },
    )
    const bad = await client.post('/api/plugins/install-bundle', {
      path: badRelease.dir,
      package: '@int/plugin-broken',
      confirm: true,
      expected: { commit: badRelease.index.commit, sha256: badRelease.plugins[0]!.sha256 },
    })
    expect(bad.status).toBe(422)
    expect(bad.body.error.code).toBe('plugin.activation_failed')
    const brokenInfo = await client.get('/api/plugins')
    const broken = brokenInfo.body.items.find((p: any) => p.name === '@int/plugin-broken')
    expect(broken).toMatchObject({ enabled: false, status: 'failed' })
    expect(broken.error).toContain('boom during activation')
    // host still healthy and alpha intact
    expect((await client.get('/api/health')).status).toBe(200)
    expect((await client.get('/api/plugins')).body.items.find((p: any) => p.name === pluginName).status).toBe('active')

    // Restart the server on the same data dir: active plugins must be restored, failed ones stay failed.
    await server.close()
    server = await startServer({ dataDir, port: 0, schedulerDisabled: true, adminUsername: 'admin', adminPassword: ADMIN_PASS, onLog: () => undefined })
    client = new Client(server.url)
    expect((await client.login('admin', ADMIN_PASS)).status).toBe(200)
    const list = await client.get('/api/plugins')
    const alpha = list.body.items.find((p: any) => p.name === pluginName)
    const betaAfter = list.body.items.find((p: any) => p.name === '@int/plugin-beta')
    const brokenAfter = list.body.items.find((p: any) => p.name === '@int/plugin-broken')
    expect(alpha).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
    expect(betaAfter).toMatchObject({ enabled: true, status: 'active' })
    expect(brokenAfter, JSON.stringify(brokenAfter)).toMatchObject({ enabled: false, status: 'failed' })
    expect((await client.get('/api/nodetypes/intalpha.echo')).status).toBe(200)
    expect((await client.get('/api/nodetypes/intbeta.echo')).status).toBe(200)
    // the server is still listening and healthy after activation waits
    expect((await client.get('/api/health')).body.status).toBe('ok')
  })
})
