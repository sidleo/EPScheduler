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
  Triggers,
  normalizeForComparison,
  triggersPlugin,
  nowIso,
  type NodeDefinition,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): void | Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(vars)) saved[key] = process.env[key]
  const restore = (): void => {
    for (const key of Object.keys(vars)) {
      const v = saved[key]
      if (v === undefined) delete process.env[key]
      else process.env[key] = v
    }
  }
  try {
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const result = fn()
    if (result && typeof (result as Promise<void>).then === 'function') {
      return (result as Promise<void>).finally(restore)
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

describe('SecretReader / SecretProvider', () => {
  it('resolves overrides > providers in registration order > env, with normalized names and CRUD', async () => {
    await withEnv({ EPS_SECRET_VAULT_KEY: 'env-value', EPS_SECRET_TEST_SHARED: 'env-shared' }, () => {
      const secrets = new Secrets()
      expect(secrets.get('vault/key')).toBe('env-value')
      expect(secrets.get('secret://vault/key')).toBe('env-value')
      expect(secrets.get('secret:vault/key')).toBe('env-value')
      expect(secrets.has('vault/key')).toBe(true)
      expect(secrets.require('vault/key')).toBe('env-value')

      const calls: string[] = []
      const disposeFirst = secrets.registerProvider({
        id: 'first',
        label: ' First Provider ',
        get: (name) => {
          calls.push(`first:${name}`)
          if (name === 'vault/key') return 'provider-first'
          if (name === 'test/shared') return undefined // fall through to next provider
          return undefined
        },
      })
      const disposeSecond = secrets.registerProvider({
        id: 'second',
        get: (name) => {
          calls.push(`second:${name}`)
          if (name === 'test/shared') return 'provider-second'
          return undefined
        },
      })
      expect(secrets.listProviders()).toEqual([{ id: 'first', label: 'First Provider' }, { id: 'second' }])
      // Providers receive the normalized name; first provider wins for vault/key.
      expect(secrets.get('secret://vault/key')).toBe('provider-first')
      expect(secrets.require('vault/key')).toBe('provider-first')
      expect(calls).toEqual(['first:vault/key', 'first:vault/key'])
      // Undefined from earlier providers falls through in registration order, then env.
      calls.length = 0
      expect(secrets.get('test/shared')).toBe('provider-second')
      expect(calls).toEqual(['first:test/shared', 'second:test/shared'])
      expect(secrets.get('not/found')).toBeUndefined()
      expect(secrets.has('not/found')).toBe(false)
      expect(() => secrets.require('not/found')).toThrow(/Secret "not\/found" is not configured/)
      expect(secrets.get('secret://')).toBeUndefined()

      // In-memory overrides beat providers and env; delete reveals providers again.
      secrets.set('secret://vault/key', 'override')
      expect(secrets.get('vault/key')).toBe('override')
      expect(secrets.has('vault/key')).toBe(true)
      expect(secrets.delete('secret://vault/key')).toBe(true)
      expect(secrets.delete('vault/key')).toBe(false)
      expect(secrets.get('vault/key')).toBe('provider-first')

      // Disposers remove only their own provider and are idempotent.
      disposeFirst()
      disposeFirst()
      expect(secrets.listProviders()).toEqual([{ id: 'second' }])
      expect(secrets.get('vault/key')).toBe('env-value')
      // A failing provider is skipped without breaking later providers/env resolution.
      const disposeBroken = secrets.registerProvider({
        id: 'broken',
        get: () => {
          throw new Error('provider failure')
        },
      })
      expect(secrets.get('test/shared')).toBe('provider-second')
      disposeBroken()
      disposeSecond()
      expect(secrets.listProviders()).toEqual([])
      expect(secrets.get('test/shared')).toBe('env-shared')
    })
  })

  it('validates providers, rejects duplicate ids with 409 and invalid definitions with 400, and supports idempotent disposers', () => {
    const secrets = new Secrets()
    expect(() => secrets.registerProvider(null as any)).toThrow()
    for (const bad of [
      {},
      { id: '' },
      { id: '   ' },
      { id: 3, get: () => undefined },
      { id: 'a', label: 5, get: () => undefined },
      { id: 'a', get: 'nope' },
      { id: 'a\u0000b', get: () => undefined },
    ] as any[]) {
      let thrown: any
      try {
        secrets.registerProvider(bad)
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeTruthy()
      expect(thrown.status).toBe(400)
      expect(thrown.code).toBe('invalid_request')
    }
    const dispose = secrets.registerProvider({ id: 'dup', get: () => 'v' })
    let thrown: any
    try {
      secrets.registerProvider({ id: 'dup', get: () => 'other' })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toMatchObject({ status: 409, code: 'secret_provider_conflict' })
    dispose()
    dispose()
    // Once disposed, the same id can be registered again.
    const dispose2 = secrets.registerProvider({ id: 'dup', get: () => 'v2' })
    expect(secrets.get('dup')).toBe('v2')
    dispose2()
    expect(secrets.listProviders()).toEqual([])
  })

  it('exposes a frozen read-only SecretReader facade to nodes and hooks (no set/delete or provider registration)', async () => {
    const secrets = new Secrets()
    secrets.set('vault/test', 'runtime-secret')
    const captured: Array<Record<string, unknown>> = []
    const inspect = (label: string, ctx: any): void => {
      captured.push({
        label,
        keys: Object.keys(ctx.secrets).sort(),
        frozen: Object.isFrozen(ctx.secrets),
        hasSet: 'set' in ctx.secrets,
        hasDelete: 'delete' in ctx.secrets,
        hasRegisterProvider: 'registerProvider' in ctx.secrets,
        get: ctx.secrets.get('secret://vault/test'),
        has: ctx.secrets.has('vault/test'),
        require: ctx.secrets.require('vault/test'),
      })
    }
    const db = new Db(':memory:')
    const tmp = mkdtempSync(join(tmpdir(), 'eps-secret-reader-'))
    try {
      const events = new Events()
      const audit = new Audit(db)
      const nodes = new NodeRegistry()
      const graph = new Graph(nodes)
      const runner = new Runner({
        db,
        nodes,
        graph,
        events,
        audit,
        process: new Processes(),
        secrets,
        assets: new Assets(tmp),
        hostVersion: '1.0.0',
        cancelledGraceMs: 2000,
      })
      const provider = '@unit/secret-reader'
      const defs: NodeDefinition[] = [
        {
          code: 'sr.node',
          category: 'unit',
          displayName: 'Secret Reader Node',
          configSchema: { type: 'object' },
          sideEffects: false,
          execute: (_input, ctx) => {
            inspect('node', ctx)
            return { value: 'ok' }
          },
        },
        {
          code: 'sr.hook',
          category: 'unit',
          displayName: 'Secret Reader Hook',
          configSchema: { type: 'object' },
          sideEffects: true,
          execute: (_input, ctx) => {
            inspect('hook', ctx)
            return { ok: true }
          },
        },
      ]
      for (const def of defs) nodes.register(def, { plugin: { name: provider, version: '1.0.0' } })
      const now = nowIso()
      const draft = normalizeForComparison({
        name: 'secret reader runtime',
        schedule: { kind: 'manual', timezone: 'UTC' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
        defaultParams: {},
        retryNum: 0,
        nodeTimeoutSeconds: 0,
        runTimeoutSeconds: 0,
        graph: {
          nodes: [{ nodeKey: 'n', typeCode: 'sr.node', title: 'Node', config: {} }],
          edges: [],
          hooks: [{ event: 'on_success', typeCode: 'sr.hook', config: {} }],
        },
      })
      db.run(
        'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
        ['sr-job', JSON.stringify(draft), now, now],
      )
      db.run(
        'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
        ['sr-job', 'fixture', JSON.stringify(draft), '1.0.0', JSON.stringify({ [provider]: { version: '1.0.0' } }), now, 'tester'],
      )
      const run = await runner.startRun({ jobCode: 'sr-job', mode: 'real', triggerType: 'plugin', actor: 'tester' })
      expect(run.triggerType).toBe('plugin')
      for (let i = 0; i < 400; i++) {
        const current = runner.getRun('sr-job', run.runSeq)!
        if (['success', 'failed', 'cancelled', 'interrupted'].includes(current.status)) {
          expect(current.status, JSON.stringify(current)).toBe('success')
          break
        }
        await sleep(10)
      }
      expect(captured.map((c) => c.label).sort()).toEqual(['hook', 'node'])
      for (const entry of captured) {
        expect(entry).toMatchObject({
          keys: ['get', 'has', 'require'],
          frozen: true,
          hasSet: false,
          hasDelete: false,
          hasRegisterProvider: false,
          get: 'runtime-secret',
          has: true,
          require: 'runtime-secret',
        })
      }
      expect(secrets.listProviders()).toEqual([])
    } finally {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('TriggerProvider SPI / ctx.triggers', () => {
  it('starts/stops providers around service lifecycle, preserves registration order, dedupes ids, and tolerates failures', async () => {
    const logLines: string[] = []
    const triggers = new Triggers({ log: (_level, message) => logLines.push(message) })
    const events: string[] = []
    const make = (id: string, opts: { start?: () => void; stop?: () => void; label?: string; description?: string } = {}) => ({
      id,
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ...(opts.description !== undefined ? { description: opts.description } : {}),
      ...(opts.start ? { start: opts.start } : {}),
      ...(opts.stop ? { stop: opts.stop } : {}),
    })

    // Registered while stopped: start is deferred until service.start().
    const disposeA = triggers.registerProvider(make('alpha', { label: ' Alpha ', description: ' first ', start: () => events.push('start:alpha'), stop: () => events.push('stop:alpha') }))
    expect(triggers.started).toBe(false)
    expect(events).toEqual([])
    expect(triggers.list()).toEqual([{ id: 'alpha', label: 'Alpha', description: 'first' }])

    await triggers.start()
    expect(triggers.started).toBe(true)
    expect(events).toEqual(['start:alpha'])

    // Registered while started: start runs immediately (label/description omitted when not given).
    const disposeB = triggers.registerProvider(make('beta', { start: () => events.push('start:beta'), stop: () => events.push('stop:beta') }))
    expect(events).toEqual(['start:alpha', 'start:beta'])
    expect(triggers.list()).toEqual([{ id: 'alpha', label: 'Alpha', description: 'first' }, { id: 'beta' }])

    // Third provider has a throwing start; lifecycle tolerates it and continues listing.
    const disposeFailingStart = triggers.registerProvider(make('bad-start', {
      start: () => {
        events.push('start:bad-start')
        throw new Error('boom-start')
      },
      stop: () => events.push('stop:bad-start'),
    }))
    expect(events).toContain('start:bad-start')

    // A provider whose stop fails must not prevent stopping earlier providers in reverse order.
    const disposeBadStop = triggers.registerProvider(make('bad-stop', {
      start: () => events.push('start:bad-stop'),
      stop: () => {
        events.push('stop:bad-stop')
        throw new Error('boom-stop')
      },
    }))
    expect(events).toContain('start:bad-stop')

    // Unregistering stops that provider exactly once and idempotently.
    disposeB()
    disposeB()
    expect(events.filter((e) => e === 'stop:beta')).toHaveLength(1)
    expect(triggers.list().map((p) => p.id)).toEqual(['alpha', 'bad-start', 'bad-stop'])
    disposeBadStop()
    disposeFailingStart()

    // stop() is idempotent and stops remaining providers; provider failures are logged and tolerated.
    const disposeFailStop = triggers.registerProvider(make('fail-stop', {
      start: () => events.push('start:fail-stop'),
      stop: () => {
        events.push('stop:fail-stop')
        throw new Error('stop failure')
      },
    }))
    await triggers.stop()
    expect(triggers.started).toBe(false)
    expect(events).toContain('stop:alpha')
    expect(events).toContain('stop:fail-stop')
    expect(logLines.some((l) => l.includes('fail-stop'))).toBe(true)
    const countAfterStop = events.length
    await triggers.stop()
    expect(events.length).toBe(countAfterStop)
    disposeFailStop()
    disposeA()

    // Duplicate ids -> 409 trigger_provider_conflict; invalid definitions -> 400 invalid_request.
    const disposeDup = triggers.registerProvider({ id: 'unique' })
    let thrown: any
    try {
      triggers.registerProvider({ id: 'unique' })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toMatchObject({ status: 409, code: 'trigger_provider_conflict' })
    for (const bad of [
      null,
      {},
      { id: '' },
      { id: '   ' },
      { id: 5 },
      { id: 'x', label: 1 },
      { id: 'x', description: 1 },
      { id: 'x', start: 'bad' },
      { id: 'x', stop: 'bad' },
    ] as any[]) {
      let err: any
      try {
        triggers.registerProvider(bad)
      } catch (e) {
        err = e
      }
      expect(err).toBeTruthy()
      expect(err.status).toBe(400)
      expect(err.code).toBe('invalid_request')
    }
    disposeDup()
  })

  it('triggersPlugin provides ctx.triggers, starts on mount and stops providers on dispose', async () => {
    const events: string[] = []
    let service: any
    const disposers: Array<() => void> = []
    const ctx = {
      provide: (_name: string, value: unknown) => {
        service = value
      },
      effect: (fn: () => unknown) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d as () => void)
      },
    }
    ;(triggersPlugin as any).apply(ctx, {})
    expect(service).toBeInstanceOf(Triggers)
    expect(service.started).toBe(true)
    const disposeProvider = service.registerProvider({
      id: 'plugin-provider',
      start: () => events.push('start'),
      stop: () => events.push('stop'),
    })
    expect(events).toEqual(['start'])
    for (const d of disposers) await d()
    expect(events).toEqual(['start', 'stop'])
    expect(service.started).toBe(false)
    disposeProvider()
    expect(events).toEqual(['start', 'stop'])
  })
})

describe('RunListQuery status/triggerType filters', () => {
  it('filters listRuns by status (single/array) and triggerType, validates values, and accepts plugin-triggered runs', async () => {
    const db = new Db(':memory:')
    const tmp = mkdtempSync(join(tmpdir(), 'eps-run-filters-'))
    try {
      const nodes = new NodeRegistry()
      nodes.register({
        code: 'rf.noop',
        category: 'unit',
        displayName: 'Noop',
        configSchema: { type: 'object' },
        sideEffects: false,
        execute: () => ({ value: 'ok' }),
      }, { plugin: { name: '@unit/rf', version: '1.0.0' } })
      const runner = new Runner({
        db,
        nodes,
        graph: new Graph(nodes),
        events: new Events(),
        audit: new Audit(db),
        process: new Processes(),
        secrets: new Secrets(),
        assets: new Assets(tmp),
        hostVersion: '1.0.0',
        cancelledGraceMs: 2000,
      })
      const now = nowIso()
      db.run(
        'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
        ['rf-job', '{}', now, now],
      )
      const insertRun = (runSeq: number, status: string, trigger: string, parentJob: string | null = null, parentSeq: number | null = null): void => {
        db.run(
          `INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at, started_at, finished_at, duration_ms, error, parent_job_code, parent_run_seq, parent_node_key)
           VALUES ('rf-job', ?, 1, 'real', ?, ?, '{}', '{}', '{}', '1.0.0', ?, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
          [runSeq, trigger, status, now, parentJob, parentSeq],
        )
      }
      insertRun(1, 'success', 'cron')
      insertRun(2, 'failed', 'webhook')
      insertRun(3, 'success', 'plugin')
      insertRun(4, 'failed', 'plugin')
      insertRun(5, 'running', 'cron', 'rf-job', 1)
      insertRun(6, 'pending', 'manual_test')

      const seqs = (query: any): number[] => runner.listRuns({ jobCode: 'rf-job', ...query }).items.map((r) => r.runSeq).sort((a, b) => a - b)
      expect(seqs({})).toEqual([1, 2, 3, 4, 5, 6])
      expect(seqs({ status: 'failed' })).toEqual([2, 4])
      expect(seqs({ status: ['success', 'pending'] })).toEqual([1, 3, 6])
      expect(seqs({ status: [] })).toEqual([1, 2, 3, 4, 5, 6])
      expect(seqs({ triggerType: 'plugin' })).toEqual([3, 4])
      expect(seqs({ triggerType: 'cron' })).toEqual([1, 5])
      expect(seqs({ status: ['success', 'failed'], triggerType: 'plugin' })).toEqual([3, 4])
      expect(seqs({ status: 'failed', triggerType: 'webhook' })).toEqual([2])
      expect(seqs({ rootOnly: true, status: 'success' })).toEqual([1, 3])
      expect(seqs({ parentJobCode: 'rf-job', parentRunSeq: 1, triggerType: 'cron' })).toEqual([5])
      expect(runner.listRuns({ jobCode: 'rf-job', status: ['success', 'failed'], triggerType: 'plugin', page: 1, size: 1 })).toMatchObject({ total: 2, page: 1, size: 1 })
      for (const bad of [
        { status: 'bogus' as any },
        { status: 'bogus,success' as any },
        { status: ['success', 'bogus'] as any },
        { status: 5 as any },
        { triggerType: 'bogus' as any },
        { triggerType: 5 as any },
      ]) {
        let err: any
        try {
          runner.listRuns({ jobCode: 'rf-job', ...bad })
        } catch (e) {
          err = e
        }
        expect(err, JSON.stringify(bad)).toBeTruthy()
        expect(err).toMatchObject({ status: 400, code: 'invalid_request' })
      }

      // A plugin-triggered real run is accepted by startRun and returned with triggerType='plugin'.
      const draft = normalizeForComparison({
        name: 'plugin trigger run',
        schedule: { kind: 'manual', timezone: 'UTC' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
        defaultParams: {},
        retryNum: 0,
        nodeTimeoutSeconds: 0,
        runTimeoutSeconds: 0,
        graph: { nodes: [{ nodeKey: 'n', typeCode: 'rf.noop', title: 'Noop', config: {} }], edges: [], hooks: [] },
      })
      const stamp = nowIso()
      db.run('UPDATE jobs SET draft_json = ? WHERE code = ?', [JSON.stringify(draft), 'rf-job'])
      db.run(
        'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
        ['rf-job', 'fixture', JSON.stringify(draft), '1.0.0', JSON.stringify({ '@unit/rf': { version: '1.0.0' } }), stamp, 'tester'],
      )
      const started = await runner.startRun({ jobCode: 'rf-job', mode: 'real', triggerType: 'plugin', actor: 'tester' })
      expect(started.triggerType).toBe('plugin')
      let terminal: any
      for (let i = 0; i < 400; i++) {
        terminal = runner.getRun('rf-job', started.runSeq)!
        if (['success', 'failed', 'cancelled', 'interrupted'].includes(terminal.status)) break
        await sleep(10)
      }
      expect(terminal.status).toBe('success')
      expect(runner.listRuns({ jobCode: 'rf-job', triggerType: 'plugin' }).items.map((r) => r.runSeq)).toContain(started.runSeq)
      expect(runner.listRuns({ jobCode: 'rf-job', status: 'failed', triggerType: 'plugin' }).items.map((r) => r.runSeq).sort((a, b) => a - b)).toEqual([4])
    } finally {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
