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
  type NodeExecutionContext,
  type RunDetail,
} from '../src/index.js'

const PROVIDER = '@unit/subjob-provider'

interface Ctx {
  db: Db
  events: Events
  audit: Audit
  nodes: NodeRegistry
  graph: Graph
  runner: Runner
  counters: Record<string, any>
  hookCalls: any[]
  eventsLog: Array<{ tag: string; phase: 'start' | 'end'; at: number }>
  eventLog: Array<{ event: string; data: any }>
  userIds: Record<string, number>
  dispose: () => void
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function setup(options: { dbFile?: string; seedUsers?: boolean } = {}): Ctx {
  const db = new Db(options.dbFile ?? ':memory:')
  const events = new Events()
  const audit = new Audit(db)
  const nodes = new NodeRegistry()
  const graph = new Graph(nodes)
  const processes = new Processes()
  const secrets = new Secrets()
  const tmp = mkdtempSync(join(tmpdir(), 'eps-subjobs-unit-'))
  const assets = new Assets(tmp)
  const counters: Record<string, any> = {}
  const hookCalls: any[] = []
  const eventsLog: Ctx['eventsLog'] = []
  const eventLog: Ctx['eventLog'] = []
  events.subscribe((event, data) => {
    eventLog.push({ event, data })
  })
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
    cancelledGraceMs: 1000,
  })

  const now = nowIso()
  const userIds: Record<string, number> = {}
  if (options.seedUsers !== false) {
    for (const username of ['initiator', 'parentpub', 'childpub']) {
      db.run(
        "INSERT INTO users (username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, 'x', 'user', 1, ?, ?)",
        [username, username, now, now],
      )
      userIds[username] = Number(db.get<{ id: number }>('SELECT id FROM users WHERE username = ?', [username])!.id)
    }
  }

  const defs: any[] = [
    {
      code: 's.echo',
      category: 'unit',
      displayName: 'Echo',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any) => ({ value: input.config.value ?? null }),
    },
    {
      code: 's.who',
      category: 'unit',
      displayName: 'Who',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (_input: any, ctx: NodeExecutionContext) => ({
        value: { userId: ctx.userId ?? null, mode: ctx.mode, trigger: ctx.variables.trigger_type },
      }),
    },
    {
      code: 's.call',
      category: 'unit',
      displayName: 'Call subjob',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: async (input: any, ctx: NodeExecutionContext) => {
        const result = await ctx.subjobs!.call({
          jobCode: String(input.config.target),
          params: input.config.params,
          timeoutSeconds: input.config.timeoutSeconds,
        })
        return { value: result }
      },
    },
    {
      code: 's.slow',
      category: 'unit',
      displayName: 'Slow',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: async (input: any, ctx: NodeExecutionContext) => {
        const tag = String(input.config.tag ?? ctx.nodeKey)
        eventsLog.push({ tag, phase: 'start', at: Date.now() })
        try {
          await sleep(Number(input.config.ms ?? 50), ctx.signal)
        } finally {
          eventsLog.push({ tag, phase: 'end', at: Date.now() })
        }
        return { value: tag }
      },
    },
    {
      code: 's.fail',
      category: 'unit',
      displayName: 'Fail',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any) => {
        throw new Error(String(input.config.message ?? 'boom'))
      },
    },
    {
      code: 's.late',
      category: 'unit',
      displayName: 'Late call',
      configSchema: { type: 'object' },
      sideEffects: false,
      // Deliberately ignores ctx.signal (like a third-party library call that cannot be aborted),
      // then tries to start a subjob after the parent node attempt has already timed out / been cancelled.
      execute: async (input: any, ctx: NodeExecutionContext) => {
        await new Promise((resolve) => setTimeout(resolve, Number(input.config.ms ?? 180)))
        try {
          await ctx.subjobs!.call({ jobCode: String(input.config.target) })
          counters.late = 'resolved'
        } catch (err: any) {
          counters.late = err?.code ?? err?.message ?? String(err)
        }
        return { value: 'late-done' }
      },
    },
    {
      code: 's.detach',
      category: 'unit',
      displayName: 'Detached call',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any, ctx: NodeExecutionContext) => {
        setTimeout(() => {
          void ctx.subjobs!
            .call({ jobCode: String(input.config.target) })
            .then(() => {
              counters.detached = 'resolved'
            })
            .catch((err: any) => {
              counters.detached = err?.code ?? err?.message ?? String(err)
            })
        }, 20)
        return { value: 'scheduled' }
      },
    },
    {
      code: 's.validateSlow',
      category: 'unit',
      displayName: 'Slow validation',
      configSchema: { type: 'object' },
      sideEffects: false,
      validate: async () => {
        counters.validateStarted = (counters.validateStarted ?? 0) + 1
        await sleep(160)
        return []
      },
      execute: (input: any) => ({ value: input.config.value ?? 'validated' }),
    },
    {
      code: 's.hookcall',
      category: 'unit',
      displayName: 'Hook call subjob',
      configSchema: { type: 'object' },
      sideEffects: true,
      execute: async (input: any, ctx: NodeExecutionContext) => {
        const result = await ctx.subjobs!.call({ jobCode: String(input.config.target) })
        hookCalls.push(result)
        return { value: result }
      },
    },
  ]
  for (const def of defs) nodes.register(def, { plugin: { name: PROVIDER, version: '1.0.0' } })

  return {
    db,
    events,
    audit,
    nodes,
    graph,
    runner,
    counters,
    hookCalls,
    eventsLog,
    eventLog,
    userIds,
    dispose: () => {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

function draft(overrides: Record<string, any> = {}): any {
  return sanitizeDraft({
    name: 'subjobs test',
    schedule: { kind: 'manual', timezone: 'UTC' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }).draft
}

function storeJob(
  c: Ctx,
  code: string,
  d: any,
  opts: { revision?: boolean; createdBy?: string } = {},
): void {
  const now = nowIso()
  c.db.run(
    'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
    [code, JSON.stringify(d), now, now],
  )
  if (opts.revision !== false) {
    c.db.run(
      'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
      [code, 'fixture', JSON.stringify(d), '1.0.0', JSON.stringify({ [PROVIDER]: { version: '1.0.0' } }), now, opts.createdBy ?? 'tester'],
    )
  }
}

function callJob(target: string, extra: Record<string, any> = {}): any {
  return draft({ graph: { nodes: [{ nodeKey: 'call', typeCode: 's.call', config: { target, ...extra } }], edges: [], hooks: [] } })
}

async function waitTerminal(c: Ctx, code: string, seq: number, timeoutMs = 5000): Promise<RunDetail> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = c.runner.getRun(code, seq)!
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run
    if (Date.now() > deadline) throw new Error(`run ${code}/${seq} did not finish: ${run.status}`)
    await sleep(10)
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function runStartAudit(c: Ctx, jobCode: string, runSeq: number): { actor: string | null; details: any } {
  const rows = c.db.all<{ actor: string | null; details: string }>(
    "SELECT actor, details FROM audits WHERE action = 'run.start' AND target = ? ORDER BY id",
    [`${jobCode}/${runSeq}`],
  )
  expect(rows.length).toBe(1)
  return { actor: rows[0]!.actor, details: JSON.parse(rows[0]!.details) }
}

function stopAudits(c: Ctx, jobCode: string, runSeq: number): Array<{ actor: string | null; action: string; details: any }> {
  return c.db
    .all<{ actor: string | null; action: string; details: string }>(
      "SELECT actor, action, details FROM audits WHERE target = ? AND action IN ('run.stop', 'run.stop_failed') ORDER BY id",
      [`${jobCode}/${runSeq}`],
    )
    .map((r) => ({ actor: r.actor, action: r.action, details: JSON.parse(r.details) }))
}

describe('runner: subjob guards', () => {
  it('rejects mutual and self cycles and reports the stable error code', async () => {
    const c = setup()
    try {
      storeJob(c, 'cyc-a', callJob('cyc-b'))
      storeJob(c, 'cyc-b', callJob('cyc-a'))
      const a = await c.runner.startRun({ jobCode: 'cyc-a', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const ar = await waitTerminal(c, 'cyc-a', a.runSeq)
      expect(ar.status).toBe('failed')
      expect(ar.error).toContain('Subjob cycle detected: cyc-a -> cyc-b -> cyc-a')
      expect(ar.error).toContain('subjob_cycle')
      const b = c.runner.listRuns({ jobCode: 'cyc-b' }).items
      expect(b).toHaveLength(1)
      expect(c.runner.getRun('cyc-b', b[0]!.runSeq)!.error).toContain('subjob_cycle')

      storeJob(c, 'self-call', callJob('self-call'))
      const s = await c.runner.startRun({ jobCode: 'self-call', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const sr = await waitTerminal(c, 'self-call', s.runSeq)
      expect(sr.status).toBe('failed')
      expect(sr.error).toContain('self-call -> self-call')
      expect(sr.error).toContain('subjob_cycle')
      expect(c.runner.listRuns({ jobCode: 'self-call' }).total).toBe(1)
    } finally {
      c.dispose()
    }
  })

  it('allows 8 nested subjob levels and rejects the 9th with subjob_depth_exceeded', async () => {
    const c = setup()
    try {
      for (let i = 0; i < 10; i++) storeJob(c, `depth-${i}`, callJob(`depth-${i + 1}`))
      const start = await c.runner.startRun({ jobCode: 'depth-0', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const root = await waitTerminal(c, 'depth-0', start.runSeq, 8000)
      expect(root.status).toBe('failed')
      expect(root.error).toContain('subjob_depth_exceeded')
      for (let i = 1; i <= 8; i++) {
        expect(c.runner.listRuns({ jobCode: `depth-${i}` }).total, `depth-${i} created`).toBe(1)
      }
      expect(c.runner.listRuns({ jobCode: 'depth-9' }).total).toBe(0)
      const d8 = c.runner.getRun('depth-8', 1)!
      expect(d8.error).toContain('Subjob nesting depth exceeds 8')
      expect(d8.error).toContain('subjob_depth_exceeded')
    } finally {
      c.dispose()
    }
  })
})

describe('runner: subjob results and terminal states', () => {
  it('returns child node outputs keyed by nodeKey on success', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'child-ok',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'a', typeCode: 's.echo', config: { value: 'A' } },
              { nodeKey: 'b', typeCode: 's.echo', config: { value: 'B' } },
            ],
            edges: [],
            hooks: [],
          },
        }),
      )
      storeJob(c, 'parent-ok', callJob('child-ok'))
      const start = await c.runner.startRun({ jobCode: 'parent-ok', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const parent = await waitTerminal(c, 'parent-ok', start.runSeq)
      expect(parent.status).toBe('success')
      const result = parent.nodes.find((n) => n.nodeKey === 'call')!.output as any
      expect(result).toEqual({
        value: { jobCode: 'child-ok', runSeq: 1, status: 'success', outputs: { a: { value: 'A' }, b: { value: 'B' } } },
      })
    } finally {
      c.dispose()
    }
  })

  it('propagates failed, cancelled and interrupted child runs with stable codes', async () => {
    const c = setup()
    try {
      // failed child
      storeJob(c, 'child-fail', draft({ graph: { nodes: [{ nodeKey: 'bad', typeCode: 's.fail', config: { message: 'child boom' } }], edges: [], hooks: [] } }))
      storeJob(c, 'parent-fail', callJob('child-fail'))
      const pf = await c.runner.startRun({ jobCode: 'parent-fail', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const pfr = await waitTerminal(c, 'parent-fail', pf.runSeq)
      expect(pfr.status).toBe('failed')
      expect(pfr.error).toContain('child-fail/1 failed')
      expect(pfr.error).toContain('child boom')
      expect(pfr.error).toContain('subjob_failed')

      // child cancelled externally while the parent waits
      storeJob(c, 'child-cancel', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 2000, tag: 'C' } }], edges: [], hooks: [] } }))
      storeJob(c, 'parent-cancel', callJob('child-cancel'))
      const pc = await c.runner.startRun({ jobCode: 'parent-cancel', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await waitFor(() => c.runner.listRuns({ jobCode: 'child-cancel' }).items[0]?.status === 'running', 2000, 'child-cancel running')
      const ccSeq = c.runner.listRuns({ jobCode: 'child-cancel' }).items[0]!.runSeq
      await c.runner.stopRun('child-cancel', ccSeq)
      const pcr = await waitTerminal(c, 'parent-cancel', pc.runSeq)
      expect(pcr.status).toBe('failed')
      expect(pcr.error).toContain('child-cancel/1 cancelled')
      expect(pcr.error).toContain('subjob_cancelled')
      expect(c.runner.getRun('child-cancel', ccSeq)!.status).toBe('cancelled')

      // interrupted child (simulates a run marked interrupted after a restart while the parent polls)
      storeJob(c, 'child-int', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 400, tag: 'I' } }], edges: [], hooks: [] } }))
      storeJob(c, 'parent-int', callJob('child-int'))
      const pi = await c.runner.startRun({ jobCode: 'parent-int', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await waitFor(() => c.runner.listRuns({ jobCode: 'child-int' }).items[0]?.status === 'running', 2000, 'child-int running')
      c.db.run("UPDATE runs SET status = 'interrupted', error = 'Interrupted by server restart' WHERE job_code = 'child-int' AND run_seq = 1")
      const pir = await waitTerminal(c, 'parent-int', pi.runSeq)
      expect(pir.status).toBe('failed')
      expect(pir.error).toContain('child-int/1 interrupted')
      expect(pir.error).toContain('subjob_interrupted')
      await sleep(450)
      await c.runner.whenIdle()
    } finally {
      c.dispose()
    }
  })
})

describe('runner: subjob identity, triggers and audit provenance', () => {
  it('inherits mode/trigger/actor, keeps child publisher identity in real mode, and records parent links in audits and events', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'id-child',
        draft({ graph: { nodes: [{ nodeKey: 'who', typeCode: 's.who', config: {} }], edges: [], hooks: [] } }),
        { createdBy: 'childpub' },
      )
      storeJob(
        c,
        'id-parent',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'who', typeCode: 's.who', config: {} },
              { nodeKey: 'call', typeCode: 's.call', config: { target: 'id-child' } },
            ],
            edges: [],
            hooks: [],
          },
        }),
        { createdBy: 'parentpub' },
      )

      // Test channel: initiator identity, manual_test trigger, child inherits both.
      const t = await c.runner.startRun({ jobCode: 'id-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const tr = await waitTerminal(c, 'id-parent', t.runSeq)
      expect(tr.status).toBe('success')
      expect((tr.nodes.find((n) => n.nodeKey === 'who')!.output as any).value).toEqual({
        userId: c.userIds.initiator,
        mode: 'test',
        trigger: 'manual_test',
      })
      const tc = c.runner.getRun('id-child', 1)!
      expect(tc.mode).toBe('test')
      expect(tc.triggerType).toBe('manual_test')
      expect((tc.nodes[0]!.output as any).value).toEqual({ userId: c.userIds.initiator, mode: 'test', trigger: 'manual_test' })
      const tAudit = runStartAudit(c, 'id-child', 1)
      expect(tAudit.actor).toBe('initiator')
      expect(tAudit.details).toMatchObject({
        triggerType: 'manual_test',
        mode: 'test',
        revisionNo: null,
        parentJobCode: 'id-parent',
        parentRunSeq: t.runSeq,
        parentNodeKey: 'call',
      })
      const tEvents = c.eventLog.filter((e) => e.event === 'run.updated' && e.data?.jobCode === 'id-child')
      expect(tEvents.length).toBeGreaterThan(0)
      expect(tEvents[tEvents.length - 1]!.data).toMatchObject({
        parentJobCode: 'id-parent',
        parentRunSeq: t.runSeq,
        parentNodeKey: 'call',
      })

      // Real channel: cron-triggered parent with actor=scheduler; child keeps cron trigger and actor,
      // executes as the child revision publisher (childpub), while the parent acts as parentpub.
      const r = await c.runner.startRun({ jobCode: 'id-parent', mode: 'real', triggerType: 'cron', actor: 'scheduler' })
      const rr = await waitTerminal(c, 'id-parent', r.runSeq)
      expect(rr.status).toBe('success')
      expect(rr.triggerType).toBe('cron')
      expect((rr.nodes.find((n) => n.nodeKey === 'who')!.output as any).value).toEqual({
        userId: c.userIds.parentpub,
        mode: 'real',
        trigger: 'cron',
      })
      const rc = c.runner.getRun('id-child', 2)!
      expect(rc.mode).toBe('real')
      expect(rc.triggerType).toBe('cron')
      expect(rc.revisionNo).toBe(1)
      expect((rc.nodes[0]!.output as any).value).toEqual({ userId: c.userIds.childpub, mode: 'real', trigger: 'cron' })
      const rAudit = runStartAudit(c, 'id-child', 2)
      expect(rAudit.actor).toBe('scheduler')
      expect(rAudit.details).toMatchObject({
        triggerType: 'cron',
        mode: 'real',
        revisionNo: 1,
        parentJobCode: 'id-parent',
        parentRunSeq: r.runSeq,
        parentNodeKey: 'call',
      })
      const finishAudit = c.db.get<{ details: string }>(
        "SELECT details FROM audits WHERE action = 'run.finish' AND target = ? ORDER BY id DESC LIMIT 1",
        ['id-child/2'],
      )!
      expect(JSON.parse(finishAudit.details)).toMatchObject({
        parentJobCode: 'id-parent',
        parentRunSeq: r.runSeq,
        parentNodeKey: 'call',
      })
      const rEvents = c.eventLog.filter((e) => e.event === 'run.updated' && e.data?.jobCode === 'id-child' && e.data?.runSeq === 2)
      expect(rEvents.length).toBeGreaterThan(0)
      expect(rEvents[rEvents.length - 1]!.data).toMatchObject({
        parentJobCode: 'id-parent',
        parentRunSeq: r.runSeq,
        parentNodeKey: 'call',
      })
    } finally {
      c.dispose()
    }
  })
})

describe('runner: subjob cancellation and timeouts', () => {
  it('cancels a running child with traceable runner audit, and never creates a child after cancel or a settled attempt', async () => {
    const c = setup()
    try {
      // Running child is cancelled when the parent is cancelled.
      storeJob(c, 'cancel-child', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 2000, tag: 'CC' } }], edges: [], hooks: [] } }))
      storeJob(c, 'cancel-parent', callJob('cancel-child'))
      const p = await c.runner.startRun({ jobCode: 'cancel-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await waitFor(() => c.runner.listRuns({ jobCode: 'cancel-child' }).items[0]?.status === 'running', 2000, 'cancel-child running')
      await c.runner.stopRun('cancel-parent', p.runSeq)
      const pr = await waitTerminal(c, 'cancel-parent', p.runSeq)
      expect(pr.status).toBe('cancelled')
      await waitFor(() => c.runner.getRun('cancel-child', 1)?.status === 'cancelled', 2000, 'cancel-child cancelled')
      const stops = stopAudits(c, 'cancel-child', 1)
      expect(stops).toHaveLength(1)
      expect(stops[0]!.actor).toBe('runner')
      expect(stops[0]!.details).toMatchObject({
        reason: 'parent_cancelled',
        parentJobCode: 'cancel-parent',
        parentRunSeq: p.runSeq,
        parentNodeKey: 'call',
      })
      // The parent's own stop audit stays a user action.
      expect(stopAudits(c, 'cancel-parent', p.runSeq)[0]!.actor).toBe('user')

      // Node ignores the signal; cancelled before it calls subjobs -> no child run is created.
      storeJob(c, 'late-child', draft({ graph: { nodes: [{ nodeKey: 'e', typeCode: 's.echo', config: { value: 'x' } }], edges: [], hooks: [] } }))
      storeJob(c, 'late-parent', draft({ graph: { nodes: [{ nodeKey: 'n', typeCode: 's.late', config: { ms: 180, target: 'late-child' } }], edges: [], hooks: [] } }))
      const late = await c.runner.startRun({ jobCode: 'late-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await sleep(40)
      await c.runner.stopRun('late-parent', late.runSeq)
      expect((await waitTerminal(c, 'late-parent', late.runSeq)).status).toBe('cancelled')
      await waitFor(() => c.counters.late !== undefined, 1500, 'late call settled')
      expect(String(c.counters.late)).toMatch(/subjob_parent_(inactive|aborted)/)
      expect(c.runner.listRuns({ jobCode: 'late-child' }).total).toBe(0)

      // Successful attempt finished; a detached call made after the attempt settled is rejected.
      storeJob(c, 'detach-child', draft({ graph: { nodes: [{ nodeKey: 'e', typeCode: 's.echo', config: {} }], edges: [], hooks: [] } }))
      storeJob(c, 'detach-parent', draft({ graph: { nodes: [{ nodeKey: 'n', typeCode: 's.detach', config: { target: 'detach-child' } }], edges: [], hooks: [] } }))
      const detach = await c.runner.startRun({ jobCode: 'detach-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      expect((await waitTerminal(c, 'detach-parent', detach.runSeq)).status).toBe('success')
      await waitFor(() => c.counters.detached !== undefined, 1500, 'detached call settled')
      expect(String(c.counters.detached)).toMatch(/subjob_parent_(inactive|aborted)/)
      expect(c.runner.listRuns({ jobCode: 'detach-child' }).total).toBe(0)

      // Parent cancelled while the child's draft validation is still awaiting: no run is inserted.
      storeJob(c, 'v-child', draft({ graph: { nodes: [{ nodeKey: 'v', typeCode: 's.validateSlow', config: {} }], edges: [], hooks: [] } }))
      storeJob(c, 'v-parent', callJob('v-child'))
      const v = await c.runner.startRun({ jobCode: 'v-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await waitFor(() => c.counters.validateStarted !== undefined, 1500, 'child validation started')
      await c.runner.stopRun('v-parent', v.runSeq)
      expect((await waitTerminal(c, 'v-parent', v.runSeq)).status).toBe('cancelled')
      await sleep(220)
      expect(c.runner.listRuns({ jobCode: 'v-child' }).total).toBe(0)
    } finally {
      c.dispose()
    }
  })

  it('stops the child on parent node timeout and on subjob timeout, recording the stop reason', async () => {
    const c = setup()
    try {
      // Parent node timeout
      storeJob(c, 'nt-child', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 2000, tag: 'NT' } }], edges: [], hooks: [] } }))
      storeJob(
        c,
        'nt-parent',
        draft({
          nodeTimeoutSeconds: 0.25,
          graph: { nodes: [{ nodeKey: 'call', typeCode: 's.call', config: { target: 'nt-child' } }], edges: [], hooks: [] },
        }),
      )
      const nt = await c.runner.startRun({ jobCode: 'nt-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const ntr = await waitTerminal(c, 'nt-parent', nt.runSeq)
      expect(ntr.status).toBe('failed')
      expect(ntr.error).toContain('timed out after 0.25s')
      await waitFor(() => c.runner.getRun('nt-child', 1)?.status === 'cancelled', 2000, 'nt-child cancelled')
      const ntStops = stopAudits(c, 'nt-child', 1)
      expect(ntStops).toHaveLength(1)
      expect(ntStops[0]!.actor).toBe('runner')
      expect(ntStops[0]!.details.reason).toBe('parent_timeout')

      // Subjob wait timeout
      storeJob(c, 'st-child', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 2000, tag: 'ST' } }], edges: [], hooks: [] } }))
      storeJob(c, 'st-parent', callJob('st-child', { timeoutSeconds: 0.15 }))
      const st = await c.runner.startRun({ jobCode: 'st-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const str = await waitTerminal(c, 'st-parent', st.runSeq)
      expect(str.status).toBe('failed')
      expect(str.error).toContain('等待超时')
      expect(str.error).toContain('subjob_timeout')
      await waitFor(() => c.runner.getRun('st-child', 1)?.status === 'cancelled', 2000, 'st-child cancelled')
      const stStops = stopAudits(c, 'st-child', 1)
      expect(stStops).toHaveLength(1)
      expect(stStops[0]!.actor).toBe('runner')
      expect(stStops[0]!.details).toMatchObject({ reason: 'subjob_timeout', parentJobCode: 'st-parent', parentRunSeq: st.runSeq, parentNodeKey: 'call' })
      expect(c.runner.getRun('st-child', 1)!.error).toContain('timed out')
    } finally {
      c.dispose()
    }
  })
})

describe('runner: resource locks with synchronous subjobs', () => {
  it('lets descendants re-enter keys held by ancestors while sibling nodes still serialize', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'res-child',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'n1', typeCode: 's.slow', resource: { lock: 'x' }, config: { ms: 70, tag: 'R1' } },
              { nodeKey: 'n2', typeCode: 's.slow', resource: { lock: 'x' }, config: { ms: 70, tag: 'R2' } },
            ],
            edges: [],
            hooks: [],
          },
        }),
      )
      storeJob(
        c,
        'res-parent',
        draft({
          nodeTimeoutSeconds: 2,
          graph: {
            nodes: [{ nodeKey: 'call', typeCode: 's.call', resource: { lock: 'x' }, config: { target: 'res-child' } }],
            edges: [],
            hooks: [],
          },
        }),
      )
      const startedAt = Date.now()
      const p = await c.runner.startRun({ jobCode: 'res-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const pr = await waitTerminal(c, 'res-parent', p.runSeq, 4000)
      expect(pr.status).toBe('success')
      expect(Date.now() - startedAt).toBeLessThan(1500)
      const child = c.runner.getRun('res-child', 1)!
      expect(child.status).toBe('success')

      // The two child nodes share the inherited key: they must serialize with each other.
      const intervals = ['R1', 'R2'].map((tag) => {
        const start = c.eventsLog.find((e) => e.tag === tag && e.phase === 'start')!
        const end = c.eventsLog.find((e) => e.tag === tag && e.phase === 'end')!
        return { tag, start: start.at, end: end.at }
      })
      intervals.sort((a, b) => a.start - b.start)
      expect(intervals[1]!.start).toBeGreaterThanOrEqual(intervals[0]!.end - 5)
    } finally {
      c.dispose()
    }
  })

  it('never lets a later run bypass a holder when a queued waiter is aborted', async () => {
    const c = setup()
    try {
      const make = (tag: string, ms: number) =>
        draft({
          graph: {
            nodes: [{ nodeKey: 'n', typeCode: 's.slow', resource: { lock: 'g' }, config: { ms, tag } }],
            edges: [],
            hooks: [],
          },
        })
      storeJob(c, 'res-a', make('GA', 260))
      storeJob(c, 'res-b', make('GB', 40))
      storeJob(c, 'res-c', make('GC', 40))
      const a = await c.runner.startRun({ jobCode: 'res-a', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await waitFor(() => c.eventsLog.some((e) => e.tag === 'GA' && e.phase === 'start'), 1000, 'GA start')
      const b = await c.runner.startRun({ jobCode: 'res-b', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      await sleep(60)
      // B is waiting on GA's lock; cancel it, then start C which also needs the same key.
      await c.runner.stopRun('res-b', b.runSeq)
      expect(c.runner.getRun('res-b', b.runSeq)!.status).toBe('cancelled')
      const cc = await c.runner.startRun({ jobCode: 'res-c', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const [ar, cr] = await Promise.all([waitTerminal(c, 'res-a', a.runSeq), waitTerminal(c, 'res-c', cc.runSeq)])
      expect(ar.status).toBe('success')
      expect(cr.status).toBe('success')
      const gaEnd = c.eventsLog.find((e) => e.tag === 'GA' && e.phase === 'end')!.at
      const gcStart = c.eventsLog.find((e) => e.tag === 'GC' && e.phase === 'start')!.at
      expect(gcStart).toBeGreaterThanOrEqual(gaEnd - 5)
      expect(c.eventsLog.some((e) => e.tag === 'GB' && e.phase === 'start')).toBe(false)
    } finally {
      c.dispose()
    }
  })
})

describe('runner: queue policy with synchronous subjobs', () => {
  it('fails fast with subjob_target_busy instead of queueing mutually calling jobs', async () => {
    const c = setup()
    try {
      const job = (target: string) =>
        draft({
          concurrency: { policy: 'queue', queueLimit: 2, maxParallelNodes: 4 },
          graph: {
            nodes: [
              { nodeKey: 'start', typeCode: 's.slow', config: { ms: 140, tag: 'start' } },
              { nodeKey: 'call', typeCode: 's.call', config: { target, timeoutSeconds: 1 } },
            ],
            edges: [{ fromNodeKey: 'start', toNodeKey: 'call' }],
            hooks: [],
          },
        })
      storeJob(c, 'queue-a', job('queue-b'))
      storeJob(c, 'queue-b', job('queue-a'))
      const t0 = Date.now()
      const a = await c.runner.startRun({ jobCode: 'queue-a', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const b = await c.runner.startRun({ jobCode: 'queue-b', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      expect(a.status).toBe('running')
      expect(b.status).toBe('running')
      const [ar, br] = await Promise.all([waitTerminal(c, 'queue-a', a.runSeq, 3000), waitTerminal(c, 'queue-b', b.runSeq, 3000)])
      expect(Date.now() - t0).toBeLessThan(900)
      expect(ar.status).toBe('failed')
      expect(br.status).toBe('failed')
      // One caller observes the busy target (subjob_target_busy); the other may run after the first
      // root failed and then be stopped by the cycle guard. Neither waits in the queue.
      expect(String(ar.error) + String(br.error)).toContain('subjob_target_busy')
      expect(ar.error).toMatch(/subjob_target_busy|subjob_cycle/)
      expect(br.error).toMatch(/subjob_target_busy|subjob_cycle/)
      // No queued child runs were left behind.
      expect(c.runner.listRuns({ jobCode: 'queue-a' }).total).toBeLessThanOrEqual(2)
      expect(c.runner.listRuns({ jobCode: 'queue-b' }).total).toBeLessThanOrEqual(2)
      expect(c.db.all("SELECT * FROM runs WHERE status = 'pending'")).toHaveLength(0)
      for (const jobCode of ['queue-a', 'queue-b']) {
        for (const run of c.runner.listRuns({ jobCode }).items) expect(run.status).not.toBe('pending')
      }
    } finally {
      c.dispose()
    }
  })

  it('rejects a synchronous subjob call to a busy queue-policy job immediately', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'busy-target',
        draft({
          concurrency: { policy: 'queue', queueLimit: 2, maxParallelNodes: 4 },
          graph: { nodes: [{ nodeKey: 'slow', typeCode: 's.slow', config: { ms: 600, tag: 'busy' } }], edges: [], hooks: [] },
        }),
      )
      storeJob(c, 'busy-caller', callJob('busy-target', { timeoutSeconds: 2 }))
      const target = await c.runner.startRun({ jobCode: 'busy-target', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      expect(target.status).toBe('running')
      const t0 = Date.now()
      const caller = await c.runner.startRun({ jobCode: 'busy-caller', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const result = await waitTerminal(c, 'busy-caller', caller.runSeq, 3000)
      expect(result.status).toBe('failed')
      expect(result.error).toContain('subjob_target_busy')
      expect(Date.now() - t0).toBeLessThan(500)
      // The target's run was not queued behind itself.
      expect(c.runner.listRuns({ jobCode: 'busy-target' }).total).toBe(1)
      await c.runner.stopRun('busy-target', target.runSeq)
    } finally {
      c.dispose()
    }
  })
})

describe('runner: hooks can call subjobs', () => {
  it('injects subjobs into hook context with parent provenance on the child run', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'hook-child',
        draft({ graph: { nodes: [{ nodeKey: 'who', typeCode: 's.who', config: {} }], edges: [], hooks: [] } }),
        { createdBy: 'childpub' },
      )
      storeJob(
        c,
        'hook-parent',
        draft({
          graph: {
            nodes: [{ nodeKey: 'ok', typeCode: 's.echo', config: { value: 'ok' } }],
            edges: [],
            hooks: [{ event: 'on_success', typeCode: 's.hookcall', config: { target: 'hook-child' } }],
          },
        }),
        { createdBy: 'parentpub' },
      )
      const p = await c.runner.startRun({ jobCode: 'hook-parent', mode: 'real', triggerType: 'webhook', actor: 'webhook' })
      const pr = await waitTerminal(c, 'hook-parent', p.runSeq, 4000)
      expect(pr.status).toBe('success')
      expect(c.hookCalls).toHaveLength(1)
      expect(c.hookCalls[0]).toMatchObject({ jobCode: 'hook-child', runSeq: 1, status: 'success' })
      const child = c.runner.getRun('hook-child', 1)!
      expect(child.status).toBe('success')
      expect(child.mode).toBe('real')
      expect(child.triggerType).toBe('webhook')
      expect((child.nodes[0]!.output as any).value).toEqual({ userId: c.userIds.childpub, mode: 'real', trigger: 'webhook' })
      const audit = runStartAudit(c, 'hook-child', 1)
      expect(audit.actor).toBe('webhook')
      expect(audit.details).toMatchObject({
        triggerType: 'webhook',
        parentJobCode: 'hook-parent',
        parentRunSeq: p.runSeq,
        parentNodeKey: 'hook:0',
      })
      const events = c.eventLog.filter((e) => e.event === 'run.updated' && e.data?.jobCode === 'hook-child')
      expect(events.length).toBeGreaterThan(0)
      expect(events[events.length - 1]!.data).toMatchObject({
        parentJobCode: 'hook-parent',
        parentRunSeq: p.runSeq,
        parentNodeKey: 'hook:0',
      })
    } finally {
      c.dispose()
    }
  })
})

describe('runner: persisted subjob parent provenance', () => {
  it('persists parent fields, survives run cleanup, and filters by parent / rootOnly', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'persist-child',
        draft({ graph: { nodes: [{ nodeKey: 'echo', typeCode: 's.echo', config: { value: 'kid' } }], edges: [], hooks: [] } }),
      )
      storeJob(
        c,
        'persist-parent',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'call', typeCode: 's.call', config: { target: 'persist-child' } },
              { nodeKey: 'who', typeCode: 's.who', config: {} },
            ],
            edges: [],
            hooks: [],
          },
        }),
      )
      const p = await c.runner.startRun({ jobCode: 'persist-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const pr = await waitTerminal(c, 'persist-parent', p.runSeq)
      expect(pr.status).toBe('success')
      // Direct root run of the same child job: runSeq 2 has no parent.
      const r = await c.runner.startRun({ jobCode: 'persist-child', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const rr = await waitTerminal(c, 'persist-child', r.runSeq)
      expect(rr.status).toBe('success')
      await c.runner.whenIdle()

      for (const root of [p, r]) {
        expect(root.parentJobCode).toBeNull()
        expect(root.parentRunSeq).toBeNull()
        expect(root.parentNodeKey).toBeNull()
      }
      const child = c.runner.getRun('persist-child', 1)!
      expect(child.status).toBe('success')
      expect(child.parentJobCode).toBe('persist-parent')
      expect(child.parentRunSeq).toBe(p.runSeq)
      expect(child.parentNodeKey).toBe('call')
      expect(child.nodes.find((n) => n.nodeKey === 'echo')!.output).toEqual({ value: 'kid' })
      const rootChild = c.runner.getRun('persist-child', 2)!
      expect(rootChild.parentJobCode).toBeNull()
      expect(rootChild.parentRunSeq).toBeNull()
      expect(rootChild.parentNodeKey).toBeNull()

      const allChild = c.runner.listRuns({ jobCode: 'persist-child' })
      expect(allChild.total).toBe(2)
      expect(allChild.items.find((i) => i.runSeq === 1)).toMatchObject({
        jobCode: 'persist-child',
        runSeq: 1,
        parentJobCode: 'persist-parent',
        parentRunSeq: p.runSeq,
        parentNodeKey: 'call',
      })
      expect(allChild.items.find((i) => i.runSeq === 2)).toMatchObject({
        jobCode: 'persist-child',
        runSeq: 2,
        parentJobCode: null,
        parentRunSeq: null,
        parentNodeKey: null,
      })

      const byParent = c.runner.listRuns({ parentJobCode: 'persist-parent', parentRunSeq: p.runSeq })
      expect(byParent.total).toBe(1)
      expect(byParent.items[0]).toMatchObject({
        jobCode: 'persist-child',
        runSeq: 1,
        parentJobCode: 'persist-parent',
        parentRunSeq: p.runSeq,
        parentNodeKey: 'call',
      })
      expect(c.runner.listRuns({ parentJobCode: 'persist-parent', parentRunSeq: 999 }).total).toBe(0)
      expect(c.runner.listRuns({ parentJobCode: 'persist-parent', parentRunSeq: p.runSeq, jobCode: 'persist-parent' }).total).toBe(0)

      const roots = c.runner.listRuns({ rootOnly: true })
      const rootKeys = roots.items.map((i) => `${i.jobCode}/${i.runSeq}`)
      expect(rootKeys).toEqual(expect.arrayContaining(['persist-parent/1', 'persist-child/2']))
      expect(rootKeys).not.toContain('persist-child/1')
      expect(roots.items.every((i) => i.parentJobCode === null)).toBe(true)
      expect(c.runner.listRuns({ rootOnly: true, jobCode: 'persist-child' }).items.map((i) => i.runSeq)).toEqual([2])
      expect(c.runner.listRuns({ rootOnly: true, page: 1, size: 1 }).items).toHaveLength(1)

      // Query validation: paired parent filter, positive run seq, no rootOnly conflict.
      expect(() => c.runner.listRuns({ parentJobCode: 'persist-parent' })).toThrow(/parentJobCode and parentRunSeq must be provided together/)
      expect(() => c.runner.listRuns({ parentRunSeq: 1 })).toThrow(/parentJobCode and parentRunSeq must be provided together/)
      expect(() => c.runner.listRuns({ parentJobCode: '', parentRunSeq: 1 })).toThrow(/parentJobCode must be a non-empty string/)
      expect(() => c.runner.listRuns({ parentJobCode: 'persist-parent', parentRunSeq: 0 })).toThrow(/parentRunSeq must be a positive integer/)
      expect(() => c.runner.listRuns({ rootOnly: true, parentJobCode: 'persist-parent', parentRunSeq: 1 })).toThrow(/rootOnly cannot be combined/)
    } finally {
      c.dispose()
    }
  })

  it('keeps parent provenance after closing and reopening the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-subjobs-reopen-'))
    const dbFile = join(dir, 'eps.db')
    const c = setup({ dbFile })
    let closed = false
    try {
      storeJob(
        c,
        'reopen-child',
        draft({ graph: { nodes: [{ nodeKey: 'echo', typeCode: 's.echo', config: { value: 'persisted' } }], edges: [], hooks: [] } }),
      )
      storeJob(c, 'reopen-parent', callJob('reopen-child'))
      const p = await c.runner.startRun({ jobCode: 'reopen-parent', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      expect((await waitTerminal(c, 'reopen-parent', p.runSeq)).status).toBe('success')
      await c.runner.whenIdle()
      const before = c.runner.getRun('reopen-child', 1)!
      expect(before.parentJobCode).toBe('reopen-parent')
      expect(before.parentRunSeq).toBe(p.runSeq)
      expect(before.parentNodeKey).toBe('call')
      c.dispose()
      closed = true

      const reopened = setup({ dbFile, seedUsers: false })
      try {
        const parent = reopened.runner.getRun('reopen-parent', 1)!
        expect(parent.status).toBe('success')
        expect(parent.parentJobCode).toBeNull()
        expect(parent.parentRunSeq).toBeNull()
        expect(parent.parentNodeKey).toBeNull()
        const child = reopened.runner.getRun('reopen-child', 1)!
        expect(child.status).toBe('success')
        expect(child.parentJobCode).toBe('reopen-parent')
        expect(child.parentRunSeq).toBe(1)
        expect(child.parentNodeKey).toBe('call')
        expect(child.nodes[0]!.output).toEqual({ value: 'persisted' })
        const byParent = reopened.runner.listRuns({ parentJobCode: 'reopen-parent', parentRunSeq: 1 })
        expect(byParent.total).toBe(1)
        expect(byParent.items[0]).toMatchObject({
          jobCode: 'reopen-child',
          runSeq: 1,
          parentJobCode: 'reopen-parent',
          parentRunSeq: 1,
          parentNodeKey: 'call',
        })
        const roots = reopened.runner.listRuns({ rootOnly: true })
        expect(roots.total).toBe(1)
        expect(roots.items[0]).toMatchObject({
          jobCode: 'reopen-parent',
          runSeq: 1,
          parentJobCode: null,
          parentRunSeq: null,
          parentNodeKey: null,
        })
      } finally {
        reopened.dispose()
      }
    } finally {
      if (!closed) c.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
