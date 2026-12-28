import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Assets,
  Audit,
  Db,
  Events,
  Graph,
  NodeRegistry,
  Processes,
  Runner,
  Secrets,
  nowIso,
  sanitizeDraft,
  type NodeDefinition,
  type NodeExecutionContext,
  type RunDetail,
} from '../src/index.js'

const PROVIDER = '@unit/provider'

interface Ctx {
  db: Db
  events: Events
  audit: Audit
  nodes: NodeRegistry
  graph: Graph
  runner: Runner
  counters: Record<string, number>
  hookCalls: string[]
  alertCalls: Array<{ mode: string; nodeKey: string; label: string; info: any }>
  resourceEvents: Array<{ key: string; phase: 'start' | 'end'; at: number }>
  dispose: () => void
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function setup(): Ctx {
  const db = new Db(':memory:')
  const events = new Events()
  const audit = new Audit(db)
  const nodes = new NodeRegistry()
  const graph = new Graph(nodes)
  const processes = new Processes()
  const secrets = new Secrets()
  const tmp = mkdtempSync(join(tmpdir(), 'eps-runner-unit-'))
  const assets = new Assets(tmp)
  const counters: Record<string, number> = {}
  const hookCalls: string[] = []
  const alertCalls: Ctx['alertCalls'] = []
  const resourceEvents: Ctx['resourceEvents'] = []
  const runner = new Runner({
    db,
    nodes,
    graph,
    events,
    audit,
    process: processes,
    secrets,
    assets,
    hostVersion: '1.0.0',
    cancelledGraceMs: 2000,
  })

  const defs: NodeDefinition[] = [
    {
      code: 'r.echo',
      category: 'unit',
      displayName: 'Echo',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any) => {
        const key = input.config.tag ?? 'default'
        counters[`echo:${key}`] = (counters[`echo:${key}`] ?? 0) + 1
        return { value: input.config.value ?? null, data: { tag: key } }
      },
    },
    {
      code: 'r.slow',
      category: 'unit',
      displayName: 'Slow',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: async (input: any, ctx: NodeExecutionContext) => {
        await sleep(Number(input.config.ms ?? 100), ctx.signal)
        return { value: 'done', data: { ms: input.config.ms } }
      },
    },
    {
      code: 'r.never',
      category: 'unit',
      displayName: 'Never',
      configSchema: { type: 'object' },
      sideEffects: false,
      // Deliberately ignores the AbortSignal: the runner must still settle via racing.
      execute: () => new Promise(() => undefined),
    },
    {
      code: 'r.fail',
      category: 'unit',
      displayName: 'Fail',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: () => {
        throw new Error('intentional boom')
      },
    },
    {
      code: 'r.flaky',
      category: 'unit',
      displayName: 'Flaky',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any) => {
        const key = input.config.tag ?? 'flaky'
        counters[key] = (counters[key] ?? 0) + 1
        const failTimes = Number(input.config.failTimes ?? 1)
        if (counters[key]! <= failTimes) throw new Error(`flaky failure #${counters[key]}`)
        return { value: `ok-${counters[key]}`, data: { calls: counters[key] } }
      },
    },
    {
      code: 'r.side',
      category: 'unit',
      displayName: 'Side effect',
      configSchema: { type: 'object' },
      sideEffects: true,
      dryRun: (config: any) => {
        if (config.dryOk === false) return { ok: false, message: 'dry run refused', logs: ['dry-fail-log'] }
        return { ok: true, output: { preview: config.preview ?? 'preview', value: 'dry' }, message: 'previewed', logs: [`dry-ok:${config.preview ?? 'preview'}`] }
      },
      execute: (input: any) => {
        counters.sideExec = (counters.sideExec ?? 0) + 1
        return { ok: true, value: input.config.preview ?? 'real' }
      },
    },
    {
      code: 'r.sideNoDry',
      category: 'unit',
      displayName: 'Side effect without dryRun',
      configSchema: { type: 'object' },
      sideEffects: true,
      execute: () => {
        counters.noDryExec = (counters.noDryExec ?? 0) + 1
        return { ok: true }
      },
    },
    {
      code: 'r.branch',
      category: 'unit',
      displayName: 'Branch',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any) => ({ branch: String(input.config.branch ?? 'yes'), data: { picked: input.config.branch } }),
    },
    {
      code: 'r.resource',
      category: 'unit',
      displayName: 'Resource',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: async (input: any, ctx: NodeExecutionContext) => {
        const key = String(input.config.key ?? 'a')
        const startedAt = new Date().toISOString()
        resourceEvents.push({ key, phase: 'start', at: Date.now() })
        await sleep(Number(input.config.ms ?? 80), ctx.signal)
        resourceEvents.push({ key, phase: 'end', at: Date.now() })
        return { value: key, data: { startedAt, finishedAt: new Date().toISOString() } }
      },
    },
    {
      code: 'r.hook',
      category: 'unit',
      displayName: 'Hook',
      configSchema: { type: 'object' },
      sideEffects: true,
      execute: (input: any, ctx: NodeExecutionContext) => {
        hookCalls.push(`${input.config.label ?? ctx.nodeKey}`)
        ctx.logger.info('hook executed')
        return { ok: true }
      },
    },
    {
      code: 'r.alerttest',
      category: 'unit',
      displayName: 'Alert test',
      configSchema: { type: 'object' },
      sideEffects: true,
      scopes: ['flow', 'hook'],
      runInTestMode: true,
      dryRun: () => {
        throw new Error('runInTestMode node must execute instead of dryRun in test mode')
      },
      execute: (input: any, ctx: NodeExecutionContext) => {
        alertCalls.push({
          mode: ctx.mode,
          nodeKey: ctx.nodeKey,
          label: String(input.config.label ?? ''),
          info: ctx.runInfo,
        })
        return { ok: true }
      },
    },
  ]
  for (const d of defs) nodes.register(d, { plugin: { name: PROVIDER, version: '1.0.0' } })

  return {
    db,
    events,
    audit,
    nodes,
    graph,
    runner,
    counters,
    hookCalls,
    alertCalls,
    resourceEvents,
    dispose: () => {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

function draft(overrides: Record<string, any> = {}): any {
  return sanitizeDraft({
    name: 'runner test',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }).draft
}

function storeJob(c: Ctx, code: string, d: any, opts: { revision?: boolean; pins?: Record<string, any>; hostVersion?: string } = {}): void {
  const now = nowIso()
  c.db.run(
    'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
    [code, JSON.stringify(d), now, now],
  )
  if (opts.revision !== false) {
    const pins = opts.pins ?? { [PROVIDER]: { version: '1.0.0' } }
    c.db.run(
      'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
      [code, 'fixture', JSON.stringify(d), opts.hostVersion ?? '1.0.0', JSON.stringify(pins), now, 'tester'],
    )
  }
}

async function waitTerminal(c: Ctx, code: string, seq: number, timeoutMs = 8000): Promise<RunDetail> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = c.runner.getRun(code, seq)!
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run
    if (Date.now() > deadline) throw new Error(`run ${code}/${seq} did not finish: ${JSON.stringify(run)}`)
    await sleep(15)
  }
}

describe('runner: DAG execution semantics', () => {
  it('test channel: pure nodes execute, side effects dryRun/skip, dryRun ok:false fails', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: {
          nodes: [
            { nodeKey: 'pure', typeCode: 'r.echo', config: { value: 'real-output', tag: 'pure' } },
            { nodeKey: 'preview', typeCode: 'r.side', config: { preview: 'would-send' } },
            { nodeKey: 'skip', typeCode: 'r.sideNoDry', config: {} },
          ],
          edges: [],
          hooks: [],
        },
      })
      storeJob(c, 'test-channel', d, { revision: false })
      const started = await c.runner.startRun({ jobCode: 'test-channel', mode: 'test', triggerType: 'manual_test' })
      const run = await waitTerminal(c, 'test-channel', started.runSeq)
      expect(run.status).toBe('success')
      expect(run.revisionNo).toBeNull()
      const byKey = new Map(run.nodes.map((n) => [n.nodeKey, n]))
      expect(byKey.get('pure')!.status).toBe('success')
      expect(byKey.get('pure')!.output).toEqual({ value: 'real-output', data: { tag: 'pure' } })
      expect(byKey.get('preview')!.status).toBe('success')
      expect(byKey.get('preview')!.output).toEqual({ preview: 'would-send', value: 'dry' })
      expect(byKey.get('preview')!.logs.join('\n')).toContain('dry-ok:would-send')
      expect(byKey.get('skip')!.status).toBe('skipped')
      expect(c.counters.sideExec ?? 0).toBe(0)
      expect(c.counters.noDryExec ?? 0).toBe(0)

      // dryRun ok:false fails the node (and the run), with logs from the dry run persisted.
      const failDraft = draft({
        graph: { nodes: [{ nodeKey: 'bad', typeCode: 'r.side', config: { dryOk: false } }], edges: [], hooks: [] },
      })
      storeJob(c, 'dry-fail', failDraft, { revision: false })
      const started2 = await c.runner.startRun({ jobCode: 'dry-fail', mode: 'test', triggerType: 'manual_test' })
      const failed = await waitTerminal(c, 'dry-fail', started2.runSeq)
      expect(failed.status).toBe('failed')
      expect(failed.nodes[0]!.status).toBe('failed')
      expect(failed.nodes[0]!.error).toContain('dry run refused')
      expect(failed.nodes[0]!.logs.join('\n')).toContain('dry-fail-log')
      // Real mode executes side-effecting nodes instead of dryRun.
      const started3 = await c.runner.startRun({ jobCode: 'test-channel', mode: 'test', triggerType: 'manual_test' })
      await waitTerminal(c, 'test-channel', started3.runSeq)
      const realDraft = draft({
        graph: { nodes: [{ nodeKey: 'real', typeCode: 'r.side', config: { preview: 'actual' } }], edges: [], hooks: [] },
      })
      storeJob(c, 'real-side', realDraft)
      const realStart = await c.runner.startRun({ jobCode: 'real-side', mode: 'real', triggerType: 'manual_real' })
      const realRun = await waitTerminal(c, 'real-side', realStart.runSeq)
      expect(realRun.status).toBe('success')
      expect(realRun.nodes[0]!.output).toEqual({ ok: true, value: 'actual' })
      expect(c.counters.sideExec).toBe(1)
    } finally {
      c.dispose()
    }
  })

  it('condition edges: bare branch labels and ${...} expressions gate branches, upstream failure skips downstream', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: {
          nodes: [
            { nodeKey: 'route', typeCode: 'r.branch', config: { branch: 'send' } },
            { nodeKey: 'sendNode', typeCode: 'r.echo', config: { tag: 'send' } },
            { nodeKey: 'skipNode', typeCode: 'r.echo', config: { tag: 'skip' } },
            { nodeKey: 'afterSkip', typeCode: 'r.echo', config: { tag: 'after' } },
            { nodeKey: 'exprYes', typeCode: 'r.echo', config: { tag: 'exprYes' } },
            { nodeKey: 'exprNo', typeCode: 'r.echo', config: { tag: 'exprNo' } },
          ],
          edges: [
            { fromNodeKey: 'route', toNodeKey: 'sendNode', condition: 'send' },
            { fromNodeKey: 'route', toNodeKey: 'skipNode', condition: 'skip-send' },
            { fromNodeKey: 'route', toNodeKey: 'exprYes', condition: '${route.branch} == "send"' },
            { fromNodeKey: 'route', toNodeKey: 'exprNo', condition: '${route.branch} != "send"' },
            { fromNodeKey: 'skipNode', toNodeKey: 'afterSkip' },
          ],
          hooks: [],
        },
      })
      storeJob(c, 'branches', d)
      const started = await c.runner.startRun({ jobCode: 'branches', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'branches', started.runSeq)
      expect(run.status).toBe('success')
      const st = Object.fromEntries(run.nodes.map((n) => [n.nodeKey, n.status]))
      expect(st).toEqual({ route: 'success', sendNode: 'success', skipNode: 'skipped', afterSkip: 'skipped', exprYes: 'success', exprNo: 'skipped' })
      expect(run.nodes.find((n) => n.nodeKey === 'skipNode')!.error).toContain('condition not met')
      expect(run.nodes.find((n) => n.nodeKey === 'afterSkip')!.error).toContain('upstream node "skipNode" was skipped')

      // Upstream failure skips downstream nodes.
      const failing = draft({
        graph: {
          nodes: [
            { nodeKey: 'bad', typeCode: 'r.fail', config: {} },
            { nodeKey: 'after', typeCode: 'r.echo', config: { tag: 'after' } },
          ],
          edges: [{ fromNodeKey: 'bad', toNodeKey: 'after' }],
          hooks: [],
        },
      })
      storeJob(c, 'upstream-fail', failing)
      const s2 = await c.runner.startRun({ jobCode: 'upstream-fail', mode: 'real', triggerType: 'manual_real' })
      const failed = await waitTerminal(c, 'upstream-fail', s2.runSeq)
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain('intentional boom')
      expect(failed.nodes.find((n) => n.nodeKey === 'after')!.status).toBe('skipped')
    } finally {
      c.dispose()
    }
  })

  it('retries failed attempts according to retryOverride and default retryNum', async () => {
    const c = setup()
    try {
      const d = draft({
        retryNum: 0,
        graph: { nodes: [{ nodeKey: 'flaky', typeCode: 'r.flaky', config: { tag: 'f1', failTimes: 2 }, retryOverride: 2, retryIntervalSeconds: 0 }], edges: [], hooks: [] },
      })
      storeJob(c, 'retry-ok', d)
      const s = await c.runner.startRun({ jobCode: 'retry-ok', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'retry-ok', s.runSeq)
      expect(run.status).toBe('success')
      expect(run.nodes[0]!.attempts).toBe(3)
      expect(run.nodes[0]!.output).toEqual({ value: 'ok-3', data: { calls: 3 } })
      expect(run.nodes[0]!.logs.filter((l) => l.includes('retrying in 0ms')).length).toBe(2)

      const always = draft({
        retryNum: 1,
        graph: { nodes: [{ nodeKey: 'flaky', typeCode: 'r.flaky', config: { tag: 'f2', failTimes: 99 }, retryIntervalSeconds: 0 }], edges: [], hooks: [] },
      })
      storeJob(c, 'retry-exhaust', always)
      const s2 = await c.runner.startRun({ jobCode: 'retry-exhaust', mode: 'real', triggerType: 'manual_real' })
      const failed = await waitTerminal(c, 'retry-exhaust', s2.runSeq)
      expect(failed.status).toBe('failed')
      expect(failed.nodes[0]!.status).toBe('failed')
      expect(failed.nodes[0]!.attempts).toBe(2) // job retryNum=1 -> 2 attempts
      expect(failed.nodes[0]!.error).toContain('flaky failure')
    } finally {
      c.dispose()
    }
  })

  it('enforces per-node and per-run timeouts even when node code ignores the abort signal', async () => {
    const c = setup()
    try {
      const nodeTimeout = draft({
        graph: {
          nodes: [
            { nodeKey: 'never', typeCode: 'r.never', config: {}, timeoutOverride: 0.08 },
            { nodeKey: 'after', typeCode: 'r.echo', config: { tag: 'after' } },
          ],
          edges: [{ fromNodeKey: 'never', toNodeKey: 'after' }],
          hooks: [],
        },
      })
      storeJob(c, 'node-timeout', nodeTimeout)
      const t0 = Date.now()
      const s = await c.runner.startRun({ jobCode: 'node-timeout', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'node-timeout', s.runSeq)
      expect(Date.now() - t0).toBeLessThan(3000)
      expect(run.status).toBe('failed')
      expect(run.nodes.find((n) => n.nodeKey === 'never')!.status).toBe('failed')
      expect(run.nodes.find((n) => n.nodeKey === 'never')!.error).toContain('timed out')
      expect(run.nodes.find((n) => n.nodeKey === 'after')!.status).toBe('skipped')

      const runTimeout = draft({
        runTimeoutSeconds: 0.08,
        graph: {
          nodes: [
            { nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 10000 } },
            { nodeKey: 'after', typeCode: 'r.echo', config: { tag: 'after' } },
          ],
          edges: [{ fromNodeKey: 'slow', toNodeKey: 'after' }],
          hooks: [],
        },
      })
      storeJob(c, 'run-timeout', runTimeout)
      const t1 = Date.now()
      const s2 = await c.runner.startRun({ jobCode: 'run-timeout', mode: 'real', triggerType: 'manual_real' })
      const failed = await waitTerminal(c, 'run-timeout', s2.runSeq)
      expect(Date.now() - t1).toBeLessThan(3000)
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain('timed out')
      expect(failed.nodes.every((n) => n.status !== 'success' && n.status !== 'running')).toBe(true)
    } finally {
      c.dispose()
    }
  })

  it('cancels running runs cooperatively and releases concurrency slots', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 10000 } }], edges: [], hooks: [] },
      })
      storeJob(c, 'cancel-me', d)
      const s = await c.runner.startRun({ jobCode: 'cancel-me', mode: 'real', triggerType: 'manual_real' })
      // wait until the node is actually running
      for (let i = 0; i < 200; i++) {
        const cur = c.runner.getRun('cancel-me', s.runSeq)!
        if (cur.nodes[0]!.status === 'running') break
        await sleep(10)
      }
      const stopped = await c.runner.stopRun('cancel-me', s.runSeq)
      expect(stopped.status).toBe('cancelled')
      expect(stopped.finishedAt).not.toBeNull()
      expect(stopped.nodes[0]!.status).toBe('cancelled')
      expect(stopped.nodes[0]!.error!.toLowerCase()).toContain('cancelled')
      await expect(c.runner.stopRun('cancel-me', s.runSeq)).rejects.toMatchObject({ code: 'conflict' })
      // Run again to prove no slot leaked.
      const s2 = await c.runner.startRun({ jobCode: 'cancel-me', mode: 'real', triggerType: 'manual_real' })
      await c.runner.stopRun('cancel-me', s2.runSeq)
      expect(c.runner.getRun('cancel-me', s2.runSeq)!.status).toBe('cancelled')
    } finally {
      c.dispose()
    }
  })

  it('serializes nodes sharing the same resource key across parallel branches', async () => {
    const c = setup()
    try {
      const d = draft({
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
        graph: {
          nodes: [
            { nodeKey: 'p1', typeCode: 'r.resource', config: { key: 'k1', ms: 120 }, resource: { warehouse: 'account-a' } },
            { nodeKey: 'p2', typeCode: 'r.resource', config: { key: 'k2', ms: 120 }, resource: { warehouse: 'account-a' } },
            { nodeKey: 'p3', typeCode: 'r.resource', config: { key: 'k3', ms: 120 }, resource: { warehouse: 'account-b' } },
          ],
          edges: [],
          hooks: [],
        },
      })
      storeJob(c, 'resource-gate', d)
      const s = await c.runner.startRun({ jobCode: 'resource-gate', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'resource-gate', s.runSeq)
      expect(run.status).toBe('success')
      const p1 = run.nodes.find((n) => n.nodeKey === 'p1')!
      const p2 = run.nodes.find((n) => n.nodeKey === 'p2')!
      // Same resource key => intervals must not overlap.
      const [first, second] = Date.parse(p1.startedAt!) <= Date.parse(p2.startedAt!) ? [p1, p2] : [p2, p1]
      expect(Date.parse(second.startedAt!)).toBeGreaterThanOrEqual(Date.parse(first.finishedAt!) - 2)
      // Different resource key can run concurrently with one of them (total elapsed < 3 * 120ms).
      const p3 = run.nodes.find((n) => n.nodeKey === 'p3')!
      expect(p3.status).toBe('success')
      const starts = c.resourceEvents.filter((e) => e.phase === 'start').map((e) => e.at).sort((a, b) => a - b)
      expect(starts[2]! - starts[0]!).toBeLessThan(480)
    } finally {
      c.dispose()
    }
  })

  it('respects maxParallelNodes concurrency', async () => {
    const c = setup()
    try {
      const nodes = Array.from({ length: 4 }, (_, i) => ({ nodeKey: `n${i}`, typeCode: 'r.resource', config: { key: `k${i}`, ms: 90 } }))
      const d = draft({ concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 2 }, graph: { nodes, edges: [], hooks: [] } })
      storeJob(c, 'parallel-limit', d)
      const s = await c.runner.startRun({ jobCode: 'parallel-limit', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'parallel-limit', s.runSeq)
      expect(run.status).toBe('success')
      const intervals = run.nodes
        .map((n) => ({ start: Date.parse(n.startedAt!), end: Date.parse(n.finishedAt!) }))
        .sort((a, b) => a.start - b.start)
      // No point in time is covered by more than 2 intervals.
      for (const probe of intervals) {
        const overlap = intervals.filter((i) => i.start <= probe.start + 5 && i.end > probe.start + 5).length
        expect(overlap).toBeLessThanOrEqual(2)
      }
    } finally {
      c.dispose()
    }
  })

  it('runs hooks only in real mode for the matching outcome; test mode never runs hooks', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: {
          nodes: [{ nodeKey: 'ok', typeCode: 'r.echo', config: { tag: 'ok' } }],
          edges: [],
          hooks: [
            { event: 'on_success', typeCode: 'r.hook', config: { label: 'success-hook' } },
            { event: 'on_failure', typeCode: 'r.hook', config: { label: 'failure-hook' } },
          ],
        },
      })
      storeJob(c, 'hooks-ok', d)
      const testStart = await c.runner.startRun({ jobCode: 'hooks-ok', mode: 'test', triggerType: 'manual_test' })
      expect((await waitTerminal(c, 'hooks-ok', testStart.runSeq)).status).toBe('success')
      expect(c.hookCalls).toEqual([])
      const realStart = await c.runner.startRun({ jobCode: 'hooks-ok', mode: 'real', triggerType: 'manual_real' })
      expect((await waitTerminal(c, 'hooks-ok', realStart.runSeq)).status).toBe('success')
      expect(c.hookCalls).toEqual(['success-hook'])

      const failing = draft({
        graph: {
          nodes: [{ nodeKey: 'bad', typeCode: 'r.fail', config: {} }],
          edges: [],
          hooks: [{ event: 'on_failure', typeCode: 'r.hook', config: { label: 'failure-hook' } }],
        },
      })
      storeJob(c, 'hooks-fail', failing)
      const s2 = await c.runner.startRun({ jobCode: 'hooks-fail', mode: 'real', triggerType: 'manual_real' })
      expect((await waitTerminal(c, 'hooks-fail', s2.runSeq)).status).toBe('failed')
      expect(c.hookCalls).toEqual(['success-hook', 'failure-hook'])
    } finally {
      c.dispose()
    }
  })

  it('runs opt-in alert nodes in test flow and test/real failure hooks with run summary', async () => {
    const c = setup()
    try {
      const flow = draft({
        graph: {
          nodes: [{ nodeKey: 'alert', typeCode: 'r.alerttest', title: '发送告警', config: { label: 'flow' } }],
          edges: [],
          hooks: [],
        },
      })
      storeJob(c, 'alert-flow', flow)
      expect((await waitTerminal(c, 'alert-flow', (await c.runner.startRun({ jobCode: 'alert-flow', mode: 'test', triggerType: 'manual_test' })).runSeq)).status).toBe('success')
      expect(c.alertCalls).toHaveLength(1)
      expect(c.alertCalls[0]).toMatchObject({
        mode: 'test',
        nodeKey: 'alert',
        label: 'flow',
        info: {
          jobCode: 'alert-flow',
          jobName: 'runner test',
          mode: 'test',
          triggerType: 'manual_test',
          source: { kind: 'node', nodeKey: 'alert', title: '发送告警', typeCode: 'r.alerttest' },
        },
      })
      expect(c.alertCalls[0]!.info.outcome).toBeUndefined()

      const failing = draft({
        graph: {
          nodes: [{ nodeKey: 'bad', typeCode: 'r.fail', config: {} }],
          edges: [],
          hooks: [{ event: 'on_failure', typeCode: 'r.alerttest', title: '发送失败告警', config: { label: 'hook' } }],
        },
      })
      storeJob(c, 'alert-hook', failing)
      const testRun = await c.runner.startRun({ jobCode: 'alert-hook', mode: 'test', triggerType: 'manual_test' })
      expect((await waitTerminal(c, 'alert-hook', testRun.runSeq)).status).toBe('failed')
      expect(c.alertCalls).toHaveLength(2)
      expect(c.alertCalls[1]).toMatchObject({
        mode: 'test',
        label: 'hook',
        info: {
          jobCode: 'alert-hook',
          mode: 'test',
          triggerType: 'manual_test',
          source: { kind: 'hook', event: 'on_failure', title: '发送失败告警', typeCode: 'r.alerttest' },
          outcome: { status: 'failed', failedNodes: [{ nodeKey: 'bad', title: 'Fail' }] },
        },
      })
      const realRun = await c.runner.startRun({ jobCode: 'alert-hook', mode: 'real', triggerType: 'manual_real' })
      expect((await waitTerminal(c, 'alert-hook', realRun.runSeq)).status).toBe('failed')
      expect(c.alertCalls).toHaveLength(3)
      expect(c.alertCalls[2]).toMatchObject({
        mode: 'real',
        label: 'hook',
        info: {
          triggerType: 'manual_real',
          outcome: { status: 'failed', failedNodes: [{ nodeKey: 'bad', title: 'Fail' }] },
        },
      })
    } finally {
      c.dispose()
    }
  })

  it('enforces flow scope at execution time for a hook-only node', async () => {
    const c = setup()
    try {
      c.nodes.register(
        {
          code: 'r.hookonly',
          category: 'unit',
          displayName: 'Hook only',
          configSchema: { type: 'object' },
          sideEffects: false,
          scopes: ['hook'],
          execute: () => ({ ok: true }),
        },
        { plugin: { name: PROVIDER, version: '1.0.0' } },
      )
      storeJob(c, 'scope-runtime', draft({ graph: { nodes: [{ nodeKey: 'h', typeCode: 'r.hookonly', config: {} }], edges: [], hooks: [] } }))
      const s = await c.runner.startRun({ jobCode: 'scope-runtime', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'scope-runtime', s.runSeq)
      expect(run.status).toBe('failed')
      expect(run.error).toContain('not allowed in the flow')
    } finally {
      c.dispose()
    }
  })

  it('retry-failed creates a new run, reuses succeeded nodes and keeps real revision/pins', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: {
          nodes: [
            { nodeKey: 'ok', typeCode: 'r.echo', config: { tag: 'ok' } },
            { nodeKey: 'flaky', typeCode: 'r.flaky', config: { tag: 'rf', failTimes: 1 }, retryOverride: 0 },
          ],
          edges: [{ fromNodeKey: 'ok', toNodeKey: 'flaky' }],
          hooks: [],
        },
      })
      storeJob(c, 'retry-failed', d)
      const first = await c.runner.startRun({ jobCode: 'retry-failed', mode: 'real', triggerType: 'manual_real' })
      const failed = await waitTerminal(c, 'retry-failed', first.runSeq)
      expect(failed.status).toBe('failed')
      expect(c.counters['echo:ok']).toBe(1)
      expect(c.counters['rf']).toBe(1)
      const retry = await c.runner.retryFailed('retry-failed', first.runSeq, 'tester')
      expect(retry.runSeq).not.toBe(first.runSeq)
      expect(retry.triggerType).toBe('retry')
      expect(retry.mode).toBe('real')
      expect(retry.revisionNo).toBe(1)
      const retried = await waitTerminal(c, 'retry-failed', retry.runSeq)
      expect(retried.status).toBe('success')
      expect(retried.triggerType).toBe('retry')
      expect(c.counters['echo:ok']).toBe(1) // succeeded node was reused, not re-executed
      expect(c.counters['rf']).toBe(2)
      expect(retried.nodes.find((n) => n.nodeKey === 'flaky')!.status).toBe('success')
      // The old run is untouched.
      expect(c.runner.getRun('retry-failed', first.runSeq)!.status).toBe('failed')
      await expect(c.runner.retryFailed('retry-failed', retry.runSeq, 'tester')).rejects.toMatchObject({ code: 'nothing_to_retry' })
    } finally {
      c.dispose()
    }
  })

  it('blocks real runs on provider pin mismatches/unavailable providers but ignores unrelated plugins', async () => {
    const c = setup()
    try {
      const d = draft({ graph: { nodes: [{ nodeKey: 'n1', typeCode: 'r.echo', config: {} }], edges: [], hooks: [] } })
      storeJob(c, 'pinned', d)
      // Simulate an unrelated plugin registering another node code.
      c.nodes.register({ code: 'other.node', category: 'x', displayName: 'Other', configSchema: { type: 'object' }, sideEffects: false, execute: () => ({}) }, { plugin: { name: '@unit/other', version: '9.9.9' } })
      const ok = await c.runner.startRun({ jobCode: 'pinned', mode: 'real', triggerType: 'manual_real' })
      expect((await waitTerminal(c, 'pinned', ok.runSeq)).status).toBe('success')

      // Provider version changes -> 409 plugin_version_mismatch
      c.nodes.unregister('r.echo')
      c.nodes.register({ code: 'r.echo', category: 'unit', displayName: 'Echo', configSchema: { type: 'object' }, sideEffects: false, execute: () => ({ value: 'v2' }) }, { plugin: { name: PROVIDER, version: '2.0.0' } })
      await expect(c.runner.startRun({ jobCode: 'pinned', mode: 'real', triggerType: 'manual_real' })).rejects.toMatchObject({ code: 'plugin_version_mismatch', status: 409 })
      // Disabled/unavailable provider -> 409 plugin_unavailable
      c.nodes.unregister('r.echo')
      await expect(c.runner.startRun({ jobCode: 'pinned', mode: 'real', triggerType: 'manual_real' })).rejects.toMatchObject({ code: 'plugin_unavailable', status: 409 })
      // Test runs are not blocked by pins.
      await expect(c.runner.startRun({ jobCode: 'pinned', mode: 'test', triggerType: 'manual_test' })).rejects.toMatchObject({ code: 'validation_failed' })
    } finally {
      c.dispose()
    }
  })

  it('queue policy queues one run, rejects overflow with queue_full and promotes the queued run after completion', async () => {
    const c = setup()
    try {
      const d = draft({
        concurrency: { policy: 'queue', queueLimit: 1, maxParallelNodes: 2 },
        graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 180 } }], edges: [], hooks: [] },
      })
      storeJob(c, 'queued', d)
      const a = await c.runner.startRun({ jobCode: 'queued', mode: 'real', triggerType: 'manual_real' })
      expect(a.status).toBe('running')
      const b = await c.runner.startRun({ jobCode: 'queued', mode: 'real', triggerType: 'manual_real' })
      expect(b.status).toBe('pending')
      await expect(c.runner.startRun({ jobCode: 'queued', mode: 'real', triggerType: 'manual_real' })).rejects.toMatchObject({ code: 'queue_full', status: 409 })
      const fa = await waitTerminal(c, 'queued', a.runSeq)
      const fb = await waitTerminal(c, 'queued', b.runSeq)
      expect(fa.status).toBe('success')
      expect(fb.status).toBe('success')
      expect(Date.parse(fb.startedAt!)).toBeGreaterThanOrEqual(Date.parse(fa.finishedAt!) - 5)
      expect(c.runner.listRuns({ jobCode: 'queued' }).total).toBe(2)

      // skip policy rejects while busy without creating a run record
      const skipDraft = draft({
        concurrency: { policy: 'skip', queueLimit: 0, maxParallelNodes: 1 },
        graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 150 } }], edges: [], hooks: [] },
      })
      storeJob(c, 'skipped', skipDraft)
      const s1 = await c.runner.startRun({ jobCode: 'skipped', mode: 'real', triggerType: 'manual_real' })
      await expect(c.runner.startRun({ jobCode: 'skipped', mode: 'real', triggerType: 'manual_real' })).rejects.toMatchObject({ code: 'job_busy', status: 409 })
      expect(c.runner.listRuns({ jobCode: 'skipped' }).total).toBe(1)
      expect((await waitTerminal(c, 'skipped', s1.runSeq)).status).toBe('success')
    } finally {
      c.dispose()
    }
  })

  it('recovers interrupted runs: pending/running -> interrupted with unfinished nodes cancelled', async () => {
    const c = setup()
    try {
      const d = draft({ graph: { nodes: [{ nodeKey: 'n1', typeCode: 'r.echo', config: {} }], edges: [], hooks: [] } })
      storeJob(c, 'crash', d)
      const now = nowIso()
      c.db.run(
        "INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at, started_at) VALUES ('crash', 1, 1, 'real', 'manual_real', 'running', '{}', ?, '{}', '1.0.0', ?, ?)",
        [JSON.stringify(d), now, now],
      )
      c.db.run(
        "INSERT INTO node_runs (job_code, run_seq, node_key, ordinal, type_code, title, status, attempts, logs_json) VALUES ('crash', 1, 'n1', 0, 'r.echo', 'Echo', 'running', 1, '[]')",
      )
      // also a pending queued run
      c.db.run(
        "INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at) VALUES ('crash', 2, 1, 'real', 'manual_real', 'pending', '{}', ?, '{}', '1.0.0', ?)",
        [JSON.stringify(d), now],
      )
      c.db.run(
        "INSERT INTO node_runs (job_code, run_seq, node_key, ordinal, type_code, title, status, attempts, logs_json) VALUES ('crash', 2, 'n1', 0, 'r.echo', 'Echo', 'pending', 0, '[]')",
      )
      expect(c.runner.recoverInterrupted()).toBe(2)
      const r1 = c.runner.getRun('crash', 1)!
      const r2 = c.runner.getRun('crash', 2)!
      expect(r1.status).toBe('interrupted')
      expect(r2.status).toBe('interrupted')
      expect(r1.nodes[0]!.status).toBe('cancelled')
      expect(r2.nodes[0]!.status).toBe('cancelled')
      expect(c.runner.recoverInterrupted()).toBe(0)
    } finally {
      c.dispose()
    }
  })
})


describe('runner: ordering & retry guards', () => {
  it('runs downstream nodes even when their upstream appears later in graph.nodes (non-topological array order)', async () => {
    const c = setup()
    try {
      const d = draft({
        graph: {
          nodes: [
            { nodeKey: 'downstream', typeCode: 'r.echo', config: { value: '${upstream.value}-suffix', tag: 'down' } },
            { nodeKey: 'upstream', typeCode: 'r.echo', config: { value: 'from-up', tag: 'up' } },
          ],
          edges: [{ fromNodeKey: 'upstream', toNodeKey: 'downstream' }],
          hooks: [],
        },
      })
      storeJob(c, 'reverse-order', d)
      const started = await c.runner.startRun({ jobCode: 'reverse-order', mode: 'real', triggerType: 'manual_real' })
      const run = await waitTerminal(c, 'reverse-order', started.runSeq)
      expect(run.status).toBe('success')
      const byKey = new Map(run.nodes.map((n) => [n.nodeKey, n]))
      expect(byKey.get('upstream')!.status).toBe('success')
      expect(byKey.get('downstream')!.status).toBe('success')
      expect(byKey.get('downstream')!.output).toEqual({ value: 'from-up-suffix', data: { tag: 'down' } })
      expect(c.counters['echo:down']).toBe(1)

      // Reverse + branch condition + retry: downstream of a later-ordered branch node still runs.
      const d2 = draft({
        retryNum: 1,
        graph: {
          nodes: [
            { nodeKey: 'afterYes', typeCode: 'r.echo', config: { tag: 'afterYes' } },
            { nodeKey: 'afterNo', typeCode: 'r.echo', config: { tag: 'afterNo' } },
            { nodeKey: 'flaky', typeCode: 'r.branch', config: { branch: 'yes' } },
          ],
          edges: [
            { fromNodeKey: 'flaky', toNodeKey: 'afterYes', condition: 'yes' },
            { fromNodeKey: 'flaky', toNodeKey: 'afterNo', condition: 'no' },
          ],
          hooks: [],
        },
      })
      storeJob(c, 'reverse-branch', d2)
      const s2 = await c.runner.startRun({ jobCode: 'reverse-branch', mode: 'real', triggerType: 'manual_real' })
      const run2 = await waitTerminal(c, 'reverse-branch', s2.runSeq)
      expect(run2.status).toBe('success')
      const st = Object.fromEntries(run2.nodes.map((n) => [n.nodeKey, n.status]))
      expect(st).toEqual({ afterYes: 'success', afterNo: 'skipped', flaky: 'success' })
    } finally {
      c.dispose()
    }
  })

  it('retry-failed refuses pending and running runs with 409 conflict', async () => {
    const c = setup()
    try {
      const slow = draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 3000 } }], edges: [], hooks: [] } })
      storeJob(c, 'retry-running', slow)
      const running = await c.runner.startRun({ jobCode: 'retry-running', mode: 'real', triggerType: 'manual_real' })
      await expect(c.runner.retryFailed('retry-running', running.runSeq, 'tester')).rejects.toMatchObject({ code: 'conflict', status: 409 })
      expect(c.runner.listRuns({ jobCode: 'retry-running' }).total).toBe(1)
      await c.runner.stopRun('retry-running', running.runSeq)

      const queued = draft({
        concurrency: { policy: 'queue', queueLimit: 1, maxParallelNodes: 1 },
        graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: { ms: 250 } }], edges: [], hooks: [] },
      })
      storeJob(c, 'retry-pending', queued)
      const a = await c.runner.startRun({ jobCode: 'retry-pending', mode: 'real', triggerType: 'manual_real' })
      const b = await c.runner.startRun({ jobCode: 'retry-pending', mode: 'real', triggerType: 'manual_real' })
      expect(b.status).toBe('pending')
      await expect(c.runner.retryFailed('retry-pending', b.runSeq, 'tester')).rejects.toMatchObject({ code: 'conflict', status: 409 })
      expect(c.runner.listRuns({ jobCode: 'retry-pending' }).total).toBe(2)
      await expect(c.runner.stopRun('retry-pending', b.runSeq)).resolves.toMatchObject({ status: 'cancelled' })
      await c.runner.stopRun('retry-pending', a.runSeq)
    } finally {
      c.dispose()
    }
  })
})
