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

const PROVIDER = '@unit/rerun-provider'

interface Ctx {
  db: Db
  events: Events
  audit: Audit
  nodes: NodeRegistry
  graph: Graph
  runner: Runner
  counters: Record<string, any>
  calls: Record<string, Array<Record<string, unknown>>>
  dispose: () => void
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function setup(): Ctx {
  const db = new Db(':memory:')
  const events = new Events()
  const audit = new Audit(db)
  const nodes = new NodeRegistry()
  const graph = new Graph(nodes)
  const tmp = mkdtempSync(join(tmpdir(), 'eps-rerun-unit-'))
  const runner = new Runner({
    db,
    nodes,
    graph,
    events,
    audit,
    process: new Processes(),
    secrets: new Secrets(),
    assets: new Assets(tmp),
    hostVersion: '1.0.0',
    cancelledGraceMs: 1000,
  })
  const counters: Record<string, any> = {}
  const calls: Record<string, Array<Record<string, unknown>>> = {}
  const now = nowIso()
  for (const username of ['initiator', 'publisher']) {
    db.run(
      "INSERT INTO users (username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, 'x', 'user', 1, ?, ?)",
      [username, username, now, now],
    )
  }
  const defs: any[] = [
    {
      code: 'r.work',
      category: 'unit',
      displayName: 'Work',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any, ctx: NodeExecutionContext) => {
        const tag = String(input.config.tag ?? ctx.nodeKey)
        counters[tag] = (counters[tag] ?? 0) + 1
        ;(calls[tag] ??= []).push({ params: ctx.params })
        const failUntil = Number(input.config.failUntil ?? 0)
        if (counters[tag]! <= failUntil) throw new Error(`${tag} boom`)
        return { value: `${tag}:${counters[tag]}`, data: { calls: counters[tag] } }
      },
    },
    {
      code: 'r.slow',
      category: 'unit',
      displayName: 'Slow',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: async (_input: any, ctx: NodeExecutionContext) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 400)
          const onAbort = () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }
          ctx.signal.addEventListener('abort', onAbort, { once: true })
        })
        return { value: 'slow' }
      },
    },
    {
      code: 'r.who',
      category: 'unit',
      displayName: 'Who',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (_input: any, ctx: NodeExecutionContext) => {
        const tag = String(_input.config.tag ?? ctx.nodeKey)
        counters[tag] = (counters[tag] ?? 0) + 1
        ;(calls[tag] ??= []).push({ params: ctx.params })
        return { value: { userId: ctx.userId ?? null, params: ctx.params, trigger: ctx.variables.trigger_type } }
      },
    },
    {
      code: 'r.side',
      category: 'unit',
      displayName: 'Side',
      configSchema: { type: 'object' },
      sideEffects: true,
      dryRun: () => ({ ok: true, output: { dryRun: true } }),
      execute: (_input: any, ctx: NodeExecutionContext) => {
        counters.sideExec = (counters.sideExec ?? 0) + 1
        return { value: { exec: counters.sideExec, userId: ctx.userId ?? null } }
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
    calls,
    dispose: () => {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

function draft(overrides: Record<string, any> = {}): any {
  return sanitizeDraft({
    name: 'rerun test',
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

function storeJob(c: Ctx, code: string, d: any, opts: { createdBy?: string } = {}): void {
  const now = nowIso()
  c.db.run(
    'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
    [code, JSON.stringify(d), now, now],
  )
  c.db.run(
    'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
    [code, 'fixture', JSON.stringify(d), '1.0.0', JSON.stringify({ [PROVIDER]: { version: '1.0.0' } }), now, opts.createdBy ?? 'publisher'],
  )
}

function saveDraft(c: Ctx, code: string, d: any): void {
  c.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(d), nowIso(), code])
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

function rerunAudit(c: Ctx, target: string): { actor: string | null; details: any } {
  const row = c.db.get<{ actor: string | null; details: string }>(
    "SELECT actor, details FROM audits WHERE action = 'run.rerun' AND target = ? ORDER BY id DESC LIMIT 1",
    [target],
  )
  expect(row).toBeTruthy()
  return { actor: row!.actor, details: JSON.parse(row!.details) }
}

describe('runner: rerunFromNode', () => {
  it('scope=downstream reruns the target and descendants, reuses upstream outputs and merges params', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'rerun-down',
        draft({
          defaultParams: { a: 1 },
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'root' } },
              { nodeKey: 'mid', typeCode: 'r.work', config: { tag: 'mid', failUntil: 1 } },
              { nodeKey: 'side', typeCode: 'r.work', config: { tag: 'side' } },
              { nodeKey: 'leaf', typeCode: 'r.work', config: { tag: 'leaf' } },
            ],
            edges: [
              { fromNodeKey: 'root', toNodeKey: 'mid' },
              { fromNodeKey: 'mid', toNodeKey: 'side' },
              { fromNodeKey: 'side', toNodeKey: 'leaf' },
            ],
            hooks: [],
          },
        }),
      )
      const first = await c.runner.startRun({ jobCode: 'rerun-down', mode: 'test', triggerType: 'manual_test', actor: 'initiator', params: { b: 2 } })
      const failed = await waitTerminal(c, 'rerun-down', first.runSeq)
      expect(failed.status).toBe('failed')
      expect(c.counters.root).toBe(1)
      expect(c.counters.mid).toBe(1)
      expect(c.counters.side ?? 0).toBe(0)
      expect(c.counters.leaf ?? 0).toBe(0)
      const rootOutput = failed.nodes.find((n) => n.nodeKey === 'root')!.output

      const rerun = await c.runner.rerunFromNode('rerun-down', first.runSeq, 'mid', { scope: 'downstream', params: { force_resend: true } }, 'initiator')
      expect(rerun.mode).toBe('test')
      expect(rerun.triggerType).toBe('retry')
      expect(rerun.parentJobCode).toBeNull()
      const done = await waitTerminal(c, 'rerun-down', rerun.runSeq)
      expect(done.status).toBe('success')
      expect(c.counters.root).toBe(1) // reused, not executed
      expect(c.counters.mid).toBe(2) // target executes again (2nd call succeeds)
      expect(c.counters.side).toBe(1)
      expect(c.counters.leaf).toBe(1)
      expect(done.nodes.find((n) => n.nodeKey === 'root')!.output).toEqual(rootOutput)
      // Params merged: defaultParams <- previous run params <- override.
      expect(c.calls.mid![1]).toEqual({ params: { a: 1, b: 2, force_resend: true } })
      expect(done.params).toEqual({ a: 1, b: 2, force_resend: true })
      const audit = rerunAudit(c, `rerun-down/${rerun.runSeq}`)
      expect(audit.actor).toBe('initiator')
      expect(audit.details).toMatchObject({
        jobCode: 'rerun-down',
        fromRunSeq: first.runSeq,
        runSeq: rerun.runSeq,
        nodeKey: 'mid',
        scope: 'downstream',
        mode: 'test',
        paramsOverride: ['force_resend'],
      })
    } finally {
      c.dispose()
    }
  })

  it('scope=node reruns only the target and preserves other nodes (success and skipped/failed outcomes)', async () => {
    const c = setup()
    try {
      // Successful prior run.
      storeJob(
        c,
        'rerun-node-ok',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'nroot' } },
              { nodeKey: 'mid', typeCode: 'r.work', config: { tag: 'nmid' } },
              { nodeKey: 'leaf', typeCode: 'r.work', config: { tag: 'nleaf' } },
            ],
            edges: [
              { fromNodeKey: 'root', toNodeKey: 'mid' },
              { fromNodeKey: 'mid', toNodeKey: 'leaf' },
            ],
            hooks: [],
          },
        }),
      )
      const first = await c.runner.startRun({ jobCode: 'rerun-node-ok', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const ok = await waitTerminal(c, 'rerun-node-ok', first.runSeq)
      expect(ok.status).toBe('success')
      const rerun = await c.runner.rerunFromNode('rerun-node-ok', first.runSeq, 'mid', { scope: 'node' }, 'initiator')
      const done = await waitTerminal(c, 'rerun-node-ok', rerun.runSeq)
      expect(done.status).toBe('success')
      expect(c.counters.nroot).toBe(1)
      expect(c.counters.nmid).toBe(2)
      expect(c.counters.nleaf).toBe(1) // downstream not rerun
      expect(done.nodes.find((n) => n.nodeKey === 'leaf')!.output).toEqual(ok.nodes.find((n) => n.nodeKey === 'leaf')!.output)

      // Failed prior run with skipped downstream: scope=node keeps the downstream skipped.
      storeJob(
        c,
        'rerun-node-fail',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'froot' } },
              { nodeKey: 'mid', typeCode: 'r.work', config: { tag: 'fmid', failUntil: 1 } },
              { nodeKey: 'leaf', typeCode: 'r.work', config: { tag: 'fleaf' } },
            ],
            edges: [
              { fromNodeKey: 'root', toNodeKey: 'mid' },
              { fromNodeKey: 'mid', toNodeKey: 'leaf' },
            ],
            hooks: [],
          },
        }),
      )
      const f = await c.runner.startRun({ jobCode: 'rerun-node-fail', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const failed = await waitTerminal(c, 'rerun-node-fail', f.runSeq)
      expect(failed.status).toBe('failed')
      expect(failed.nodes.find((n) => n.nodeKey === 'leaf')!.status).toBe('skipped')
      const rerunFail = await c.runner.rerunFromNode('rerun-node-fail', f.runSeq, 'mid', { scope: 'node' }, 'initiator')
      const doneFail = await waitTerminal(c, 'rerun-node-fail', rerunFail.runSeq)
      expect(doneFail.status).toBe('success')
      expect(c.counters.froot).toBe(1)
      expect(c.counters.fmid).toBe(2)
      expect(c.counters.fleaf ?? 0).toBe(0)
      const leaf = doneFail.nodes.find((n) => n.nodeKey === 'leaf')!
      expect(leaf.status).toBe('skipped')
      expect(leaf.error).toContain('upstream')
      expect(rerunAudit(c, `rerun-node-fail/${rerunFail.runSeq}`).details.scope).toBe('node')
    } finally {
      c.dispose()
    }
  })

  it('overrides prior params and keeps test/real execution identity & side-effect semantics', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'rerun-params',
        draft({ defaultParams: { keep: 'yes', who: 'default' }, graph: { nodes: [{ nodeKey: 'n', typeCode: 'r.who', config: { tag: 'who' } }], edges: [], hooks: [] } }),
      )
      const start = await c.runner.startRun({ jobCode: 'rerun-params', mode: 'test', triggerType: 'manual_test', actor: 'initiator', params: { who: 'first' } })
      const prior = await waitTerminal(c, 'rerun-params', start.runSeq)
      expect(prior.status).toBe('success')
      const rerun = await c.runner.rerunFromNode('rerun-params', prior.runSeq, 'n', { params: { who: 'second', extra: 7 } }, 'initiator')
      const done = await waitTerminal(c, 'rerun-params', rerun.runSeq)
      expect(done.status).toBe('success')
      expect(done.params).toEqual({ keep: 'yes', who: 'second', extra: 7 })
      expect((done.nodes[0]!.output as any).value).toEqual({ userId: expect.any(Number), params: { keep: 'yes', who: 'second', extra: 7 }, trigger: 'retry' })
      expect((done.nodes[0]!.output as any).value.userId).toBe(c.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'initiator'")!.id)
      expect(rerunAudit(c, `rerun-params/${rerun.runSeq}`).details.paramsOverride).toEqual(['who', 'extra'])

      // Real mode: side-effecting node executes for real; identity is the revision publisher; reuse works.
      storeJob(
        c,
        'rerun-real',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'rroot' } },
              { nodeKey: 'side', typeCode: 'r.side', config: {} },
              { nodeKey: 'leaf', typeCode: 'r.work', config: { tag: 'rleaf' } },
            ],
            edges: [
              { fromNodeKey: 'root', toNodeKey: 'side' },
              { fromNodeKey: 'side', toNodeKey: 'leaf' },
            ],
            hooks: [],
          },
        }),
        { createdBy: 'publisher' },
      )
      const realStart = await c.runner.startRun({ jobCode: 'rerun-real', mode: 'real', triggerType: 'manual_real', actor: 'publisher' })
      const realDone = await waitTerminal(c, 'rerun-real', realStart.runSeq)
      expect(realDone.status).toBe('success')
      expect(c.counters.sideExec).toBe(1)
      const realRerun = await c.runner.rerunFromNode('rerun-real', realDone.runSeq, 'side', { scope: 'node' }, 'initiator')
      expect(realRerun.mode).toBe('real')
      expect(realRerun.revisionNo).toBe(1)
      expect(realRerun.triggerType).toBe('retry')
      const realRerunDone = await waitTerminal(c, 'rerun-real', realRerun.runSeq)
      expect(realRerunDone.status).toBe('success')
      expect(c.counters.sideExec).toBe(2)
      const publisherId = c.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'publisher'")!.id
      expect((realRerunDone.nodes.find((n) => n.nodeKey === 'side')!.output as any).value).toEqual({ exec: 2, userId: publisherId })
      expect(c.counters.rroot).toBe(1)
      expect(c.counters.rleaf).toBe(1)
      expect(rerunAudit(c, `rerun-real/${realRerun.runSeq}`).actor).toBe('initiator')

      // Draft dirty blocks real reruns with the same code as retry-failed.
      const changed = draft({
        graph: {
          nodes: [
            { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'rroot2' } },
            { nodeKey: 'side', typeCode: 'r.side', config: {} },
            { nodeKey: 'leaf', typeCode: 'r.work', config: { tag: 'rleaf2' } },
          ],
          edges: [
            { fromNodeKey: 'root', toNodeKey: 'side' },
            { fromNodeKey: 'side', toNodeKey: 'leaf' },
          ],
          hooks: [],
        },
      })
      saveDraft(c, 'rerun-real', changed)
      await expect(c.runner.rerunFromNode('rerun-real', realDone.runSeq, 'side', { scope: 'node' }, 'initiator')).rejects.toMatchObject({
        status: 409,
        code: 'revision_dirty',
      })

      // Test mode reruns of side-effecting nodes use dryRun, not execute.
      storeJob(c, 'rerun-test-side', draft({ graph: { nodes: [{ nodeKey: 'side', typeCode: 'r.side', config: {} }], edges: [], hooks: [] } }))
      const ts = await c.runner.startRun({ jobCode: 'rerun-test-side', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const tsDone = await waitTerminal(c, 'rerun-test-side', ts.runSeq)
      const before = c.counters.sideExec ?? 0
      const tsRerun = await c.runner.rerunFromNode('rerun-test-side', tsDone.runSeq, 'side', { scope: 'node' }, 'initiator')
      const tsRerunDone = await waitTerminal(c, 'rerun-test-side', tsRerun.runSeq)
      expect(tsRerunDone.status).toBe('success')
      expect(c.counters.sideExec ?? 0).toBe(before)
      expect(tsRerunDone.nodes[0]!.output).toEqual({ dryRun: true })
    } finally {
      c.dispose()
    }
  })

  it('validates inputs/terminal state and falls back to a fresh run when the definition changed', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'rerun-validate',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'a', typeCode: 'r.work', config: { tag: 'va' } },
              { nodeKey: 'b', typeCode: 'r.work', config: { tag: 'vb' } },
            ],
            edges: [{ fromNodeKey: 'a', toNodeKey: 'b' }],
            hooks: [],
          },
        }),
      )
      const start = await c.runner.startRun({ jobCode: 'rerun-validate', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const done = await waitTerminal(c, 'rerun-validate', start.runSeq)
      expect(done.status).toBe('success')
      await expect(c.runner.rerunFromNode('missing-job', 1, 'a')).rejects.toMatchObject({ status: 404, code: 'run_not_found' })
      await expect(c.runner.rerunFromNode('rerun-validate', 99, 'a')).rejects.toMatchObject({ status: 404, code: 'run_not_found' })
      await expect(c.runner.rerunFromNode('rerun-validate', start.runSeq, '')).rejects.toMatchObject({ status: 400, code: 'invalid_request' })
      await expect(c.runner.rerunFromNode('rerun-validate', start.runSeq, 'nope')).rejects.toMatchObject({ status: 404, code: 'node_not_found' })
      await expect(
        c.runner.rerunFromNode('rerun-validate', start.runSeq, 'a', { scope: 'bogus' as any }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' })
      await expect(
        c.runner.rerunFromNode('rerun-validate', start.runSeq, 'a', { params: [] as any }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' })

      // Pending/running runs are rejected with 409 conflict.
      storeJob(c, 'rerun-running', draft({ graph: { nodes: [{ nodeKey: 'slow', typeCode: 'r.slow', config: {} }], edges: [], hooks: [] } }))
      const running = await c.runner.startRun({ jobCode: 'rerun-running', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      expect(running.status).toBe('running')
      await expect(c.runner.rerunFromNode('rerun-running', running.runSeq, 'slow')).rejects.toMatchObject({ status: 409, code: 'conflict' })
      await c.runner.stopRun('rerun-running', running.runSeq)

      // Definition changed -> no reuse; every node runs fresh.
      const changed = draft({
        graph: {
          nodes: [
            { nodeKey: 'a', typeCode: 'r.work', config: { tag: 'va2' } },
            { nodeKey: 'b', typeCode: 'r.work', config: { tag: 'vb2' } },
          ],
          edges: [{ fromNodeKey: 'a', toNodeKey: 'b' }],
          hooks: [],
        },
      })
      saveDraft(c, 'rerun-validate', changed)
      const fresh = await c.runner.rerunFromNode('rerun-validate', start.runSeq, 'a', { scope: 'node' }, 'initiator')
      const freshDone = await waitTerminal(c, 'rerun-validate', fresh.runSeq)
      expect(freshDone.status).toBe('success')
      expect(c.counters.va2).toBe(1)
      expect(c.counters.vb2).toBe(1)
    } finally {
      c.dispose()
    }
  })

  it('startRun accepts triggerType=backfill', async () => {
    const c = setup()
    try {
      storeJob(c, 'trigger-backfill', draft({ graph: { nodes: [{ nodeKey: 'n', typeCode: 'r.work', config: { tag: 'bf' } }], edges: [], hooks: [] } }))
      const run = await c.runner.startRun({ jobCode: 'trigger-backfill', mode: 'real', triggerType: 'backfill', actor: 'publisher', params: { date: '20260101' } })
      const done = await waitTerminal(c, 'trigger-backfill', run.runSeq)
      expect(done.status).toBe('success')
      expect(done.triggerType).toBe('backfill')
      expect(done.params).toEqual({ date: '20260101' })
    } finally {
      c.dispose()
    }
  })
})
