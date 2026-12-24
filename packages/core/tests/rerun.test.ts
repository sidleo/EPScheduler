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
      expect(rerun.triggerType).toBe('rerun')
      expect(rerun.rerunOf).toEqual({ jobCode: 'rerun-down', runSeq: first.runSeq, nodeKey: 'mid', scope: 'downstream' })
      expect(rerun.parentJobCode).toBeNull()
      const done = await waitTerminal(c, 'rerun-down', rerun.runSeq)
      expect(done.status).toBe('success')
      expect(c.counters.root).toBe(1) // reused, not executed
      expect(done.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: first.runSeq })
      expect(done.nodes.find((n) => n.nodeKey === 'mid')).toMatchObject({ reused: false, reusedFromRunSeq: null })
      expect(done.nodes.find((n) => n.nodeKey === 'leaf')).toMatchObject({ reused: false, reusedFromRunSeq: null })
      expect(failed.rerunOf).toBeNull()
      expect(failed.nodes.every((n) => n.reused === false && n.reusedFromRunSeq === null)).toBe(true)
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
      expect(done.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: first.runSeq })
      expect(done.nodes.find((n) => n.nodeKey === 'leaf')).toMatchObject({ reused: true, reusedFromRunSeq: first.runSeq })
      expect(done.nodes.find((n) => n.nodeKey === 'mid')).toMatchObject({ reused: false, reusedFromRunSeq: null })
      expect(done.rerunOf).toEqual({ jobCode: 'rerun-node-ok', runSeq: first.runSeq, nodeKey: 'mid', scope: 'node' })
      expect(done.nodes.find((n) => n.nodeKey === 'root')!.startedAt).toBe(ok.nodes.find((n) => n.nodeKey === 'root')!.startedAt)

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
      expect(leaf).toMatchObject({ reused: true, reusedFromRunSeq: f.runSeq })
      expect(doneFail.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: f.runSeq })
      expect(doneFail.nodes.find((n) => n.nodeKey === 'mid')).toMatchObject({ reused: false, reusedFromRunSeq: null })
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
      expect((done.nodes[0]!.output as any).value).toEqual({ userId: expect.any(Number), params: { keep: 'yes', who: 'second', extra: 7 }, trigger: 'rerun' })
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
      expect(realRerun.triggerType).toBe('rerun')
      const realRerunDone = await waitTerminal(c, 'rerun-real', realRerun.runSeq)
      expect(realRerunDone.status).toBe('success')
      expect(c.counters.sideExec).toBe(2)
      const publisherId = c.db.get<{ id: number }>("SELECT id FROM users WHERE username = 'publisher'")!.id
      expect((realRerunDone.nodes.find((n) => n.nodeKey === 'side')!.output as any).value).toEqual({ exec: 2, userId: publisherId })
      expect(c.counters.rroot).toBe(1)
      expect(c.counters.rleaf).toBe(1)
      expect(realRerunDone.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: realDone.runSeq })
      expect(realRerunDone.nodes.find((n) => n.nodeKey === 'leaf')).toMatchObject({ reused: true, reusedFromRunSeq: realDone.runSeq })
      expect(realRerunDone.nodes.find((n) => n.nodeKey === 'side')).toMatchObject({ reused: false, reusedFromRunSeq: null })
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
      expect(freshDone.nodes.every((n) => n.reused === false && n.reusedFromRunSeq === null)).toBe(true)
      expect(freshDone.rerunOf).toEqual({ jobCode: 'rerun-validate', runSeq: start.runSeq, nodeKey: 'a', scope: 'node' })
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

  it('falls back to a fresh graph when an override changes params referenced by reused nodes (and keeps reuse otherwise)', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'rerun-ref',
        draft({
          defaultParams: { p: 'one', unused: 'u' },
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'r-${params.p}' } },
              { nodeKey: 'mid', typeCode: 'r.who', config: { tag: 'm' } },
              { nodeKey: 'leaf', typeCode: 'r.who', config: { tag: 'l' } },
            ],
            edges: [
              { fromNodeKey: 'root', toNodeKey: 'mid' },
              { fromNodeKey: 'mid', toNodeKey: 'leaf' },
            ],
            hooks: [],
          },
        }),
      )
      const first = await c.runner.startRun({ jobCode: 'rerun-ref', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const firstDone = await waitTerminal(c, 'rerun-ref', first.runSeq)
      expect(firstDone.status).toBe('success')
      expect(c.counters['r-one']).toBe(1)
      expect(c.counters.m).toBe(1)
      expect(c.counters.l).toBe(1)

      // Override p is referenced by reused root -> whole graph runs fresh.
      const freshRerun = await c.runner.rerunFromNode('rerun-ref', first.runSeq, 'mid', { scope: 'downstream', params: { p: 'two', unused: 'v' } }, 'initiator')
      const freshDone = await waitTerminal(c, 'rerun-ref', freshRerun.runSeq)
      expect(freshDone.status).toBe('success')
      expect(c.counters['r-two']).toBe(1)
      expect(c.counters.m).toBe(2)
      expect(c.counters.l).toBe(2)
      expect(c.counters['r-one']).toBe(1)
      expect(freshDone.params).toEqual({ p: 'two', unused: 'v' })
      expect(freshDone.nodes.every((n) => n.reused === false && n.reusedFromRunSeq === null)).toBe(true)
      expect(freshDone.rerunOf).toEqual({ jobCode: 'rerun-ref', runSeq: first.runSeq, nodeKey: 'mid', scope: 'downstream' })

      // Override unused does not affect reused root's config reference (${params.p}) -> root is reused.
      const reuseRerun = await c.runner.rerunFromNode('rerun-ref', first.runSeq, 'mid', { scope: 'downstream', params: { unused: 'w' } }, 'initiator')
      const reuseDone = await waitTerminal(c, 'rerun-ref', reuseRerun.runSeq)
      expect(reuseDone.status).toBe('success')
      expect(c.counters['r-one']).toBe(1) // not executed again
      expect(c.counters.m).toBe(3)
      expect(c.counters.l).toBe(3)
      expect(reuseDone.params).toEqual({ p: 'one', unused: 'w' })
      expect(reuseDone.nodes.find((n) => n.nodeKey === 'root')).toEqual(
        expect.objectContaining({ reused: true, reusedFromRunSeq: first.runSeq, status: 'success' }),
      )
      expect(reuseDone.nodes.find((n) => n.nodeKey === 'mid')).toMatchObject({ reused: false, reusedFromRunSeq: null })
      expect(reuseDone.nodes.find((n) => n.nodeKey === 'leaf')).toMatchObject({ reused: false, reusedFromRunSeq: null })

      // Bare ${p} reference in a reused node is detected too.
      storeJob(
        c,
        'rerun-bareref',
        draft({
          defaultParams: { p: 'one' },
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'bar-${p}' } },
              { nodeKey: 'mid', typeCode: 'r.work', config: { tag: 'barmid' } },
            ],
            edges: [{ fromNodeKey: 'root', toNodeKey: 'mid' }],
            hooks: [],
          },
        }),
      )
      const bf = await c.runner.startRun({ jobCode: 'rerun-bareref', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const bfDone = await waitTerminal(c, 'rerun-bareref', bf.runSeq)
      expect(bfDone.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: false })
      const bareRerun = await c.runner.rerunFromNode('rerun-bareref', bf.runSeq, 'mid', { params: { p: 'two' } }, 'initiator')
      const bareDone = await waitTerminal(c, 'rerun-bareref', bareRerun.runSeq)
      expect(bareDone.status).toBe('success')
      expect(c.counters['bar-two']).toBe(1)
      expect(bareDone.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: false, reusedFromRunSeq: null })
    } finally {
      c.dispose()
    }
  })

  it('requires equal plugin pins and hostVersion for node reuse', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'rerun-pins',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'pinroot' } },
              { nodeKey: 'mid', typeCode: 'r.work', config: { tag: 'pinmid' } },
            ],
            edges: [{ fromNodeKey: 'root', toNodeKey: 'mid' }],
            hooks: [],
          },
        }),
      )
      const first = await c.runner.startRun({ jobCode: 'rerun-pins', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const firstDone = await waitTerminal(c, 'rerun-pins', first.runSeq)
      expect(firstDone.status).toBe('success')
      expect(c.counters.pinroot).toBe(1)
      expect(c.counters.pinmid).toBe(1)

      // Pins differ -> no reuse; root and mid both execute fresh.
      c.db.run('UPDATE runs SET plugin_pins_json = ? WHERE job_code = ? AND run_seq = ?', [
        JSON.stringify({ [PROVIDER]: { version: '9.9.9' } }),
        'rerun-pins',
        first.runSeq,
      ])
      const pinRerun = await c.runner.rerunFromNode('rerun-pins', first.runSeq, 'mid', {}, 'initiator')
      const pinDone = await waitTerminal(c, 'rerun-pins', pinRerun.runSeq)
      expect(pinDone.status).toBe('success')
      expect(c.counters.pinroot).toBe(2)
      expect(c.counters.pinmid).toBe(2)
      expect(pinDone.nodes.every((n) => n.reused === false && n.reusedFromRunSeq === null)).toBe(true)

      // Host version differs -> no reuse.
      c.db.run('UPDATE runs SET host_version = ? WHERE job_code = ? AND run_seq = ?', ['0.0.1', 'rerun-pins', pinRerun.runSeq])
      const hostRerun = await c.runner.rerunFromNode('rerun-pins', pinRerun.runSeq, 'mid', {}, 'initiator')
      const hostDone = await waitTerminal(c, 'rerun-pins', hostRerun.runSeq)
      expect(hostDone.status).toBe('success')
      expect(c.counters.pinroot).toBe(3)
      expect(c.counters.pinmid).toBe(3)
      expect(hostDone.nodes.every((n) => n.reused === false && n.reusedFromRunSeq === null)).toBe(true)

      // Matching pins + host -> reuse works again.
      c.db.run('UPDATE runs SET host_version = ?, plugin_pins_json = ? WHERE job_code = ? AND run_seq = ?', ['1.0.0', '{}', 'rerun-pins', first.runSeq])
      const okFromFirst = await c.runner.rerunFromNode('rerun-pins', first.runSeq, 'mid', {}, 'initiator')
      const okDone = await waitTerminal(c, 'rerun-pins', okFromFirst.runSeq)
      expect(okDone.status).toBe('success')
      expect(c.counters.pinroot).toBe(3)
      expect(c.counters.pinmid).toBe(4)
      expect(okDone.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: first.runSeq })
    } finally {
      c.dispose()
    }
  })

  it('keeps retryFailed as triggerType=retry, marks reused nodes, and rejects new runs after shutdown', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'retry-semantics',
        draft({
          graph: {
            nodes: [
              { nodeKey: 'root', typeCode: 'r.work', config: { tag: 'troot' } },
              { nodeKey: 'flaky', typeCode: 'r.work', config: { tag: 'tflaky', failUntil: 1 } },
            ],
            edges: [{ fromNodeKey: 'root', toNodeKey: 'flaky' }],
            hooks: [],
          },
        }),
      )
      const first = await c.runner.startRun({ jobCode: 'retry-semantics', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })
      const failed = await waitTerminal(c, 'retry-semantics', first.runSeq)
      expect(failed.status).toBe('failed')
      const retry = await c.runner.retryFailed('retry-semantics', first.runSeq, 'initiator')
      expect(retry.triggerType).toBe('retry')
      expect(retry.rerunOf).toBeNull()
      const retryDone = await waitTerminal(c, 'retry-semantics', retry.runSeq)
      expect(retryDone.status).toBe('success')
      expect(c.counters.troot).toBe(1) // reused, not executed
      expect(c.counters.tflaky).toBe(2) // retried
      expect(retryDone.nodes.find((n) => n.nodeKey === 'root')).toMatchObject({ reused: true, reusedFromRunSeq: first.runSeq })
      expect(retryDone.nodes.find((n) => n.nodeKey === 'flaky')).toMatchObject({ reused: false, reusedFromRunSeq: null })
      const retryAudit = c.db.get<{ details: string }>(
        "SELECT details FROM audits WHERE action = 'run.retry' AND target = ? ORDER BY id DESC LIMIT 1",
        [`retry-semantics/${retry.runSeq}`],
      )
      expect(retryAudit).toBeTruthy()

      await c.runner.shutdown(100)
      await expect(c.runner.startRun({ jobCode: 'retry-semantics', mode: 'test', triggerType: 'manual_test', actor: 'initiator' })).rejects.toMatchObject({
        status: 503,
        code: 'runner_shutdown',
      })
      await expect(c.runner.retryFailed('retry-semantics', first.runSeq, 'initiator')).rejects.toMatchObject({ status: 503, code: 'runner_shutdown' })
      await expect(c.runner.rerunFromNode('retry-semantics', first.runSeq, 'root', {}, 'initiator')).rejects.toMatchObject({
        status: 503,
        code: 'runner_shutdown',
      })
    } finally {
      c.dispose()
    }
  })
})
