import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import {
  Assets,
  Audit,
  Backfill,
  Db,
  Events,
  Graph,
  Jobs,
  NodeRegistry,
  Processes,
  Runner,
  Secrets,
  checkReference,
  maskSecretParams,
  maskSecretsInText,
  normalizeDraftStrict,
  normalizeForComparison,
  nowIso,
  sanitizeDraft,
  secretLogValues,
  stableStringify,
  validateVariableValues,
  type NodeExecutionContext,
  type RunDetail,
} from '../src/index.js'

const PROVIDER = '@unit/vars-provider'

interface Ctx {
  db: Db
  audit: Audit
  events: Events
  nodes: NodeRegistry
  graph: Graph
  jobs: Jobs
  runner: Runner
  counters: Record<string, any>
  eventLog: Array<{ event: string; data: any }>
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
  const tmp = mkdtempSync(join(tmpdir(), 'eps-vars-unit-'))
  const counters: Record<string, any> = { received: [] }
  const eventLog: Ctx['eventLog'] = []
  events.subscribe((event, data) => eventLog.push({ event, data }))
  const defs: any[] = [
    {
      code: 'v.pure',
      category: 'unit',
      displayName: 'Pure',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (_input: any, ctx: NodeExecutionContext) => ({ value: { params: ctx.params, userId: ctx.userId ?? null } }),
    },
    {
      code: 'v.flaky',
      category: 'unit',
      displayName: 'Flaky',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (_input: any, ctx: NodeExecutionContext) => {
        if (ctx.params.fail === true) throw new Error('boom')
        return { value: 'ok' }
      },
    },
    {
      code: 'v.log',
      category: 'unit',
      displayName: 'Log',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (_input: any, ctx: NodeExecutionContext) => {
        const p = ctx.params
        counters.received.push(p)
        ctx.logger.info(`apiKey=${String(p.apiKey)} pin=${String(p.pin)} visible=${String(p.visible)}`)
        ctx.logger.log('normal-log')
        return { value: 'logged' }
      },
    },
  ]
  for (const def of defs) nodes.register(def, { plugin: { name: PROVIDER, version: '1.0.0' } })
  const jobs = new Jobs({ db, graph, nodes, audit, hostVersion: '1.0.0' })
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
  return {
    db,
    audit,
    events,
    nodes,
    graph,
    jobs,
    runner,
    counters,
    eventLog,
    dispose: () => {
      db.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

function rawDraft(overrides: Record<string, any> = {}): any {
  return {
    name: 'variables test',
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'UTC' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [{ nodeKey: 'a', typeCode: 'v.pure', config: {} }], edges: [], hooks: [] },
    ...overrides,
  }
}

function storeJob(c: Ctx, code: string, draft: any, opts: { revision?: boolean; createdBy?: string } = {}): void {
  const now = nowIso()
  c.db.run(
    'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 0, NULL, NULL, ?, ?)',
    [code, JSON.stringify(draft), now, now],
  )
  if (opts.revision !== false) {
    c.db.run(
      'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
      [code, 'fixture', JSON.stringify(draft), '1.0.0', JSON.stringify({ [PROVIDER]: { version: '1.0.0' } }), now, opts.createdBy ?? 'admin'],
    )
  }
}

function setDraft(c: Ctx, code: string, draft: any): void {
  c.db.run('UPDATE jobs SET draft_json = ?, updated_at = ? WHERE code = ?', [JSON.stringify(draft), nowIso(), code])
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

function issueCodes(issues: Array<{ code: string }>): string[] {
  return issues.map((i) => i.code)
}

describe('job variableDefs: normalization and legacy compatibility', () => {
  it('defaults to [], cleans known fields, and never makes legacy drafts/revisions dirty', async () => {
    const c = setup()
    try {
      const { draft, errors } = sanitizeDraft(
        rawDraft({
          variableDefs: [
            { key: 'apiKey', type: 'string', extra: 'dropped' },
            { key: 'retries', type: 'number', required: true, secret: true, description: 'retry count' },
          ],
        }),
      )
      expect(errors).toEqual([])
      expect(draft.variableDefs).toEqual([
        { key: 'apiKey', type: 'string', required: false, secret: false },
        { key: 'retries', type: 'number', required: true, secret: true, description: 'retry count' },
      ])
      // Old stored draft/revision without variableDefs normalizes identically to explicit [].
      const oldDraft = rawDraft({
        defaultParams: { deploy: true, send_card: false, use_yesterday: true, region: 'east' },
      })
      expect(normalizeForComparison(oldDraft).variableDefs).toEqual([])
      expect(stableStringify(normalizeForComparison(oldDraft))).toBe(
        stableStringify(normalizeForComparison({ ...oldDraft, variableDefs: [] })),
      )
      expect(normalizeDraftStrict(oldDraft).variableDefs).toEqual([])

      // Raw legacy job row: draft and revision both lack variableDefs -> not dirty; legacy params still validate.
      const legacy = rawDraft({
        defaultParams: { deploy: true, send_card: false, use_yesterday: true, region: 'east' },
      })
      storeJob(c, 'legacy-job', legacy)
      const detail = c.jobs.get('legacy-job')!
      expect(detail.draft.variableDefs).toEqual([])
      expect(detail.revisionDirty).toBe(false)
      expect((await c.jobs.validate('legacy-job')).ok).toBe(true)

      // Saving the normalized legacy draft keeps it clean; adding defs makes the draft dirty until published.
      c.jobs.saveDraft('legacy-job', detail.draft, 'admin')
      expect(c.jobs.get('legacy-job')!.draft.variableDefs).toEqual([])
      expect(c.jobs.get('legacy-job')!.revisionDirty).toBe(false)
      c.jobs.saveDraft(
        'legacy-job',
        { ...detail.draft, variableDefs: [{ key: 'region', type: 'string', required: false, secret: false }] },
        'admin',
      )
      const dirty = c.jobs.get('legacy-job')!
      expect(dirty.revisionDirty).toBe(true)
      const published = await c.jobs.publish('legacy-job', 'add defs', 'admin')
      expect(published.definition.variableDefs).toEqual([{ key: 'region', type: 'string', required: false, secret: false }])
      expect(c.jobs.get('legacy-job')!.revisionDirty).toBe(false)
    } finally {
      c.dispose()
    }
  })

  it('round-trips variableDefs through YAML export/import', async () => {
    const c = setup()
    try {
      const draft = rawDraft({
        defaultParams: { apiKey: 'secret-default', retries: 3 },
        variableDefs: [
          { key: 'apiKey', type: 'string', required: true, secret: true, description: 'API key' },
          { key: 'retries', type: 'number', required: false, secret: false },
          { key: 'flags', type: 'json', required: false, secret: false },
        ],
      })
      storeJob(c, 'yaml-vars', draft)
      const exported = c.jobs.exportYaml('yaml-vars')
      expect(exported.yaml).toContain('variableDefs:')
      expect(exported.yaml).toContain('apiKey')
      const doc = parseYaml(exported.yaml) as any
      doc.code = 'yaml-vars-copy'
      const yaml = stringifyYaml(doc)
      const preview = await c.jobs.previewImport(yaml)
      expect(preview.ok, JSON.stringify(preview.issues)).toBe(true)
      expect(preview.definition!.variableDefs).toEqual(draft.variableDefs)
      const applied: any = await c.jobs.applyImport(yaml, 'admin')
      expect(applied.code).toBe('yaml-vars-copy')
      expect(applied.draft.variableDefs).toEqual(draft.variableDefs)
      expect((await c.jobs.validate('yaml-vars-copy')).ok).toBe(true)

      // Legacy YAML export without variableDefs still imports with [].
      const oldExport = stringifyYaml({ ...rawDraft({ code: 'flat-old', defaultParams: { deploy: true } }) })
      const oldPreview = await c.jobs.previewImport(oldExport)
      expect(oldPreview.ok, JSON.stringify(oldPreview.issues)).toBe(true)
      expect(oldPreview.definition!.variableDefs).toEqual([])
    } finally {
      c.dispose()
    }
  })
})

describe('job variableDefs: graph validation', () => {
  const baseNode = [{ nodeKey: 'a', typeCode: 'v.pure', config: {} }]

  async function validate(c: Ctx, overrides: Record<string, any> = {}): Promise<Array<{ code: string; field?: string; message: string; scope?: string; level: string }>> {
    const draft = sanitizeDraft(rawDraft({ graph: { nodes: baseNode, edges: [], hooks: [] }, ...overrides })).draft
    const res = await c.graph.validate(draft)
    return res.issues.filter((i) => i.level === 'error') as any
  }

  it('accepts valid definitions, defaults matching types, declared keys without defaults and legacy defaultParams', async () => {
    const c = setup()
    try {
      const issues = await validate(c, {
        defaultParams: {
          deploy: true,
          send_card: false,
          use_yesterday: true,
          region: 'east',
          token: 'abc',
          count: 0,
          enabled: false,
          payload: null,
          cfg: { a: [1, 2] },
        },
        variableDefs: [
          { key: 'token', type: 'string', required: true, secret: true, description: 'api token' },
          { key: 'count', type: 'number' },
          { key: 'enabled', type: 'boolean' },
          { key: 'payload', type: 'json' },
          { key: 'cfg', type: 'json' },
          { key: 'declaredOnly', type: 'string', required: false },
          { key: 'declaredJson', type: 'json', required: true },
          { key: '_private', type: 'string' },
        ],
      })
      expect(issues).toEqual([])
    } finally {
      c.dispose()
    }
  })

  it('reports invalid shapes, keys, duplicates, conflicts, metadata types and default mismatches with clear fields', async () => {
    const c = setup()
    try {
      // variableDefs must be an array (raw value preserved by sanitizeDraft for validation).
      let issues = await validate(c, { variableDefs: 'nope' })
      expect(issues.find((i) => i.code === 'invalid_variable_defs')).toMatchObject({ field: 'variableDefs', scope: 'graph' })

      issues = await validate(c, { variableDefs: [null, 'x', 7] })
      expect(issues.filter((i) => i.code === 'invalid_variable_def')).toHaveLength(3)
      expect(issues.map((i) => i.field)).toEqual(expect.arrayContaining(['variableDefs[0]', 'variableDefs[1]', 'variableDefs[2]']))

      // Invalid keys.
      issues = await validate(c, {
        variableDefs: [
          { key: '1bad', type: 'string' },
          { key: 'has-dash', type: 'string' },
          { key: 'has space', type: 'string' },
          { key: '', type: 'string' },
        ],
      })
      const keyIssues = issues.filter((i) => i.code === 'invalid_variable_key')
      expect(keyIssues).toHaveLength(4)
      expect(keyIssues[0]!.field).toBe('variableDefs[0].key')
      expect(keyIssues[0]!.message).toContain('1bad')

      // Duplicate keys.
      issues = await validate(c, {
        variableDefs: [
          { key: 'dup', type: 'string' },
          { key: 'dup', type: 'number' },
        ],
      })
      expect(issues.find((i) => i.code === 'duplicate_variable_key')).toMatchObject({ field: 'variableDefs[1].key' })

      // Conflicts: built-in variable, reserved names and node keys.
      issues = await validate(c, {
        variableDefs: [
          { key: 'date', type: 'string' },
          { key: 'now', type: 'string' },
          { key: 'params', type: 'string' },
          { key: 'run', type: 'string' },
          { key: '_eps', type: 'string' },
          { key: 'a', type: 'string' },
        ],
      })
      const conflicts = issues.filter((i) => i.code === 'reserved_variable_key')
      expect(conflicts).toHaveLength(6)
      expect(conflicts.map((i) => i.field)).toEqual(expect.arrayContaining(['variableDefs[0].key', 'variableDefs[5].key']))
      expect(conflicts.find((i) => i.field === 'variableDefs[5].key')!.message).toContain('node key')

      // Type and metadata field types.
      issues = await validate(c, {
        variableDefs: [
          { key: 'x', type: 'integer' },
          { key: 'y', type: 'string', required: 'yes', secret: 1, description: 5 },
        ],
      })
      expect(issues.map((i) => i.code)).toEqual(
        expect.arrayContaining([
          'invalid_variable_type',
          'invalid_variable_required',
          'invalid_variable_secret',
          'invalid_variable_description',
        ]),
      )
      expect(issues.find((i) => i.code === 'invalid_variable_type')!.field).toBe('variableDefs[0].type')
      expect(issues.find((i) => i.code === 'invalid_variable_required')!.field).toBe('variableDefs[1].required')
      expect(issues.find((i) => i.code === 'invalid_variable_secret')!.field).toBe('variableDefs[1].secret')
      expect(issues.find((i) => i.code === 'invalid_variable_description')!.field).toBe('variableDefs[1].description')

      // Default value type mismatches (strict types, finite number; json accepts null/objects/arrays).
      issues = await validate(c, {
        defaultParams: { s: 5, n: null, n2: '5', b: 1, b2: 'true', j: null, j2: { ok: true } },
        variableDefs: [
          { key: 's', type: 'string' },
          { key: 'n', type: 'number' },
          { key: 'n2', type: 'number' },
          { key: 'b', type: 'boolean' },
          { key: 'b2', type: 'boolean' },
          { key: 'j', type: 'json' },
          { key: 'j2', type: 'json' },
        ],
      })
      const defaults = issues.filter((i) => i.code === 'invalid_variable_default')
      expect(defaults.map((i) => i.field)).toEqual(['defaultParams.s', 'defaultParams.n', 'defaultParams.n2', 'defaultParams.b', 'defaultParams.b2'])
      for (const issue of defaults) {
        expect(issue.message).toContain('must match type')
        expect(issue.scope).toBe('graph')
      }
      expect(issues.some((i) => i.field === 'defaultParams.j')).toBe(false)
      expect(issues.some((i) => i.field === 'defaultParams.j2')).toBe(false)

      // Publishing/saving validation rejects invalid variableDefs.
      storeJob(c, 'bad-default', rawDraft({ defaultParams: { n: 'not-a-number' }, variableDefs: [{ key: 'n', type: 'number' }] }))
      const validation = await c.jobs.validate('bad-default')
      expect(validation.ok).toBe(false)
      expect(validation.issues.some((i) => i.code === 'invalid_variable_default')).toBe(true)
      await expect(c.jobs.publish('bad-default', 'v1', 'admin')).rejects.toMatchObject({ status: 422, code: 'validation_failed' })
    } finally {
      c.dispose()
    }
  })

  it('treats variableDefs keys without defaults as defined for references, but still rejects undeclared references', async () => {
    const c = setup()
    try {
      const okDraft = sanitizeDraft(
        rawDraft({
          variableDefs: [
            { key: 'token', type: 'string' },
            { key: 'nested', type: 'json' },
          ],
          graph: {
            nodes: [
              { nodeKey: 'a', typeCode: 'v.pure', config: { msg: '${params.token} ${token} ${params.nested.deep}' } },
              { nodeKey: 'b', typeCode: 'v.pure', config: { msg: '${params.token}' } },
            ],
            edges: [{ fromNodeKey: 'a', toNodeKey: 'b', condition: '${params.token} == "ok"' }],
            hooks: [{ event: 'on_success', typeCode: 'v.pure', config: { msg: '${params.token}' } }],
          },
        }),
      ).draft
      const ok = await c.graph.validate(okDraft)
      expect(ok.ok, JSON.stringify(ok.issues.filter((i) => i.level === 'error'))).toBe(true)

      const unknownDraft = sanitizeDraft(
        rawDraft({
          variableDefs: [{ key: 'token', type: 'string' }],
          graph: {
            nodes: [
              { nodeKey: 'a', typeCode: 'v.pure', config: { msg: '${params.unknown} ${ghost}' } },
              { nodeKey: 'b', typeCode: 'v.pure', config: { msg: '${params.missing.deep}' } },
            ],
            edges: [],
            hooks: [],
          },
        }),
      ).draft
      const unknown = await c.graph.validate(unknownDraft)
      expect(unknown.ok).toBe(false)
      const unknownIssues = unknown.issues.filter((i) => i.code === 'unknown_variable')
      expect(unknownIssues.length).toBeGreaterThanOrEqual(2)
      expect(unknownIssues.map((i) => i.message).join('\n')).toMatch(/unknown|missing/)

      // Direct checkReference supports declaredParams as an array or Set.
      for (const declaredParams of [['token'], new Set(['token'])]) {
        expect(checkReference('params.token', { allNodeKeys: new Set(), allowedNodes: null, defaultParams: {}, declaredParams }).ok).toBe(true)
        expect(checkReference('token', { allNodeKeys: new Set(), allowedNodes: null, defaultParams: {}, declaredParams }).ok).toBe(true)
        expect(checkReference('params.other', { allNodeKeys: new Set(), allowedNodes: null, defaultParams: {}, declaredParams }).ok).toBe(false)
      }
      // A declared key that also has a defaultParams entry still uses normal nested lookup.
      expect(
        checkReference('params.cfg.deep', {
          allNodeKeys: new Set(),
          allowedNodes: null,
          defaultParams: { cfg: null },
          declaredParams: new Set(['cfg']),
        }).ok,
      ).toBe(false)
    } finally {
      c.dispose()
    }
  })
})

describe('job variableDefs: runtime validation', () => {
  it('rejects missing required values and type mismatches with 422 before creating a run or audit', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'run-missing',
        rawDraft({
          variableDefs: [
            { key: 'apiKey', type: 'string', required: true },
            { key: 'retries', type: 'number' },
          ],
        }),
      )
      await expect(c.runner.startRun({ jobCode: 'run-missing', mode: 'test', triggerType: 'manual_test', actor: 'admin' })).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'apiKey', reason: 'missing' }] },
      })
      try {
        await c.runner.startRun({ jobCode: 'run-missing', mode: 'test', triggerType: 'manual_test', actor: 'admin' })
      } catch (err: any) {
        expect(err.message).toContain('apiKey')
      }
      expect(c.runner.listRuns({ jobCode: 'run-missing' }).total).toBe(0)
      expect(c.db.all("SELECT * FROM audits WHERE action = 'run.start' AND target LIKE 'run-missing/%'")).toHaveLength(0)

      storeJob(
        c,
        'run-types',
        rawDraft({
          variableDefs: [
            { key: 's', type: 'string' },
            { key: 'n', type: 'number' },
            { key: 'b', type: 'boolean' },
            { key: 'j', type: 'json' },
          ],
        }),
      )
      const badCases: Array<[Record<string, unknown>, string]> = [
        [{ s: 5 }, 's'],
        [{ s: null }, 's'],
        [{ n: '5' }, 'n'],
        [{ n: null }, 'n'],
        [{ n: Number.NaN }, 'n'],
        [{ n: Number.POSITIVE_INFINITY }, 'n'],
        [{ b: 1 }, 'b'],
        [{ b: 'true' }, 'b'],
      ]
      for (const [params, key] of badCases) {
        let thrown: any
        try {
          await c.runner.startRun({ jobCode: 'run-types', mode: 'test', triggerType: 'manual_test', actor: 'admin', params })
        } catch (err) {
          thrown = err
        }
        expect(thrown, JSON.stringify(params)).toBeTruthy()
        expect(thrown.status).toBe(422)
        expect(thrown.code).toBe('variable_validation_failed')
        expect(thrown.message).toContain(key)
        expect(thrown.details.variables).toEqual([{ key, reason: 'invalid_type' }])
      }
      expect(c.runner.listRuns({ jobCode: 'run-types' }).total).toBe(0)

      // Valid values: string/number/boolean/json (null, object, array) plus defaults and runtime overrides.
      const defaults = { s: 'default', n: 1, b: true, j: { nested: [1] } }
      storeJob(
        c,
        'run-valid',
        rawDraft({
          defaultParams: defaults,
          variableDefs: [
            { key: 's', type: 'string', required: true },
            { key: 'n', type: 'number', required: true },
            { key: 'b', type: 'boolean', required: true },
            { key: 'j', type: 'json', required: true },
          ],
        }),
      )
      const fromDefaults = await c.runner.startRun({ jobCode: 'run-valid', mode: 'test', triggerType: 'manual_test', actor: 'admin' })
      const d1 = await waitTerminal(c, 'run-valid', fromDefaults.runSeq)
      expect(d1.status).toBe('success')
      expect(d1.params).toEqual(defaults)
      expect((d1.nodes[0]!.output as any).value.params).toEqual(defaults)

      const override = { s: 'override', n: 2.5, b: false, j: null }
      const fromOverride = await c.runner.startRun({ jobCode: 'run-valid', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: override })
      const d2 = await waitTerminal(c, 'run-valid', fromOverride.runSeq)
      expect(d2.status).toBe('success')
      expect(d2.params).toEqual(override)
      expect((d2.nodes[0]!.output as any).value.params).toEqual(override)

      const arrayJson = await c.runner.startRun({ jobCode: 'run-valid', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: { j: [1, 'two', true] } })
      const d3 = await waitTerminal(c, 'run-valid', arrayJson.runSeq)
      expect(d3.status).toBe('success')
      expect(d3.params).toEqual({ ...defaults, j: [1, 'two', true] })

      // Legacy job without variableDefs keeps working with its defaultParams.
      storeJob(c, 'run-legacy', rawDraft({ defaultParams: { deploy: true, send_card: false, use_yesterday: true } }))
      const legacy = await c.runner.startRun({ jobCode: 'run-legacy', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: { extra: 'ok' } })
      const dl = await waitTerminal(c, 'run-legacy', legacy.runSeq)
      expect(dl.status).toBe('success')
      expect(dl.params).toEqual({ deploy: true, send_card: false, use_yesterday: true, extra: 'ok' })

      // Helper sanity.
      expect(validateVariableValues([{ key: 'x', type: 'string', required: true }], {})).toEqual([{ key: 'x', reason: 'missing' }])
      expect(validateVariableValues([{ key: 'x', type: 'number', required: true }], { x: 3 })).toEqual([])
    } finally {
      c.dispose()
    }
  })

  it('enforces variableDefs on retryFailed and rerunFromNode', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'run-retry',
        rawDraft({ graph: { nodes: [{ nodeKey: 'a', typeCode: 'v.flaky', config: {} }], edges: [], hooks: [] } }),
      )
      const first = await c.runner.startRun({
        jobCode: 'run-retry',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { fail: true },
      })
      const done = await waitTerminal(c, 'run-retry', first.runSeq)
      expect(done.status).toBe('failed')

      setDraft(
        c,
        'run-retry',
        rawDraft({
          variableDefs: [{ key: 'token', type: 'string', required: true }],
          graph: { nodes: [{ nodeKey: 'a', typeCode: 'v.flaky', config: {} }], edges: [], hooks: [] },
        }),
      )
      await expect(c.runner.retryFailed('run-retry', first.runSeq, 'admin')).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'token', reason: 'missing' }] },
      })
      await expect(c.runner.rerunFromNode('run-retry', first.runSeq, 'a', {}, 'admin')).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
      })
      expect(c.runner.listRuns({ jobCode: 'run-retry' }).total).toBe(1)
      expect(c.db.all("SELECT * FROM audits WHERE action IN ('run.retry', 'run.rerun')")).toHaveLength(0)

      // Supplying the variable via rerun overrides satisfies validation and creates the run.
      const rerun = await c.runner.rerunFromNode('run-retry', first.runSeq, 'a', { params: { token: 'ok', fail: false } }, 'admin')
      const rerunDone = await waitTerminal(c, 'run-retry', rerun.runSeq)
      expect(rerunDone.status).toBe('success')
      expect(rerunDone.params).toEqual({ fail: false, token: 'ok' })
      expect(c.runner.listRuns({ jobCode: 'run-retry' }).total).toBe(2)
    } finally {
      c.dispose()
    }
  })
})

describe('job variableDefs: secret masking', () => {
  it('masks secret values in getRun/params, logs, SSE log events, getNodeLog and run.start audit while executing with raw params', async () => {
    const c = setup()
    try {
      const draft = rawDraft({
        defaultParams: { apiKey: 'default-secret-key', pin: 123456, visible: 'default-visible' },
        variableDefs: [
          { key: 'apiKey', type: 'string', secret: true },
          { key: 'pin', type: 'number', secret: true },
          { key: 'visible', type: 'string' },
        ],
        graph: { nodes: [{ nodeKey: 'log', typeCode: 'v.log', config: {} }], edges: [], hooks: [] },
      })
      storeJob(c, 'secret-job', draft)

      // Run 1 uses non-secret overrides for the secrets; handler receives raw values.
      const started = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { apiKey: 's3cr3t-value', pin: 424242, visible: 'normal-value' },
      })
      expect(started.params).toEqual({ apiKey: '***', pin: '***', visible: 'normal-value' })
      const run1 = await waitTerminal(c, 'secret-job', 1)
      expect(run1.status).toBe('success')
      expect(run1.params).toEqual({ apiKey: '***', pin: '***', visible: 'normal-value' })
      expect(c.counters.received[0]).toEqual({ apiKey: 's3cr3t-value', pin: 424242, visible: 'normal-value' })
      // Raw params remain in storage for internal execution / retry.
      const rawStored = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'secret-job' AND run_seq = 1")!.params_json)
      expect(rawStored).toEqual({ apiKey: 's3cr3t-value', pin: 424242, visible: 'normal-value' })

      const logText = c.runner.getNodeLog('secret-job', 1, 'log')
      expect(logText).toContain('apiKey=***')
      expect(logText).toContain('pin=***')
      expect(logText).toContain('visible=normal-value')
      expect(logText).toContain('normal-log')
      expect(logText).not.toContain('s3cr3t-value')
      expect(logText).not.toContain('424242')
      expect(logText).not.toContain('123456')
      expect(logText).not.toContain('default-secret-key')
      expect(run1.nodes[0]!.logs.join('\n')).toBe(logText)
      const logEvents = c.eventLog.filter((e) => e.event === 'log' && e.data?.jobCode === 'secret-job' && e.data?.runSeq === 1)
      expect(logEvents.length).toBeGreaterThan(0)
      for (const ev of logEvents) {
        expect(ev.data.line).not.toContain('s3cr3t-value')
        expect(ev.data.line).not.toContain('424242')
      }
      const audit = c.db.get<{ details: string }>(
        "SELECT details FROM audits WHERE action = 'run.start' AND target = 'secret-job/1' ORDER BY id DESC LIMIT 1",
      )!
      const auditParams = JSON.parse(audit.details).params
      expect(auditParams.pin).toBe('***')
      expect(['***', '[REDACTED]']).toContain(auditParams.apiKey)
      expect(auditParams.visible).toBe('normal-value')
      expect(audit.details).not.toContain('s3cr3t-value')
      expect(audit.details).not.toContain('424242')

      // Run 2 has a different secret; a non-secret param containing run 1's secret is not touched.
      const run2Start = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { apiKey: 'other-secret', pin: 777, visible: 's3cr3t-value' },
      })
      await waitTerminal(c, 'secret-job', run2Start.runSeq)
      const run2 = c.runner.getRun('secret-job', run2Start.runSeq)!
      expect(run2.params).toEqual({ apiKey: '***', pin: '***', visible: 's3cr3t-value' })
      const run2Logs = c.runner.getNodeLog('secret-job', run2Start.runSeq, 'log')
      expect(run2Logs).not.toContain('other-secret')
      expect(run2Logs).toContain('visible=s3cr3t-value')
      expect(run2Logs).not.toContain('pin=777')

      // Run 3 uses default secret values: masked in reads/logs, raw during execution.
      const run3Start = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { visible: 'third-visible' },
      })
      await waitTerminal(c, 'secret-job', run3Start.runSeq)
      const run3 = c.runner.getRun('secret-job', run3Start.runSeq)!
      expect(run3.params).toEqual({ apiKey: '***', pin: '***', visible: 'third-visible' })
      expect(c.counters.received[2]).toEqual({ apiKey: 'default-secret-key', pin: 123456, visible: 'third-visible' })
      const run3Logs = c.runner.getNodeLog('secret-job', run3Start.runSeq, 'log')
      expect(run3Logs).not.toContain('default-secret-key')
      expect(run3Logs).not.toContain('123456')
      expect(run3Logs).toContain('visible=third-visible')

      // Run 4: an empty-string secret is masked in reads/log-safe paths but not treated as a global replace.
      const run4Start = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { apiKey: '', pin: 424242, visible: 'visible-empty' },
      })
      await waitTerminal(c, 'secret-job', run4Start.runSeq)
      const run4 = c.runner.getRun('secret-job', run4Start.runSeq)!
      expect(run4.params).toEqual({ apiKey: '***', pin: '***', visible: 'visible-empty' })
      const run4Logs = c.runner.getNodeLog('secret-job', run4Start.runSeq, 'log')
      expect(run4Logs).toContain('apiKey=')
      expect(run4Logs).toContain('visible=visible-empty')
      expect(run4Logs).not.toContain('424242')

      // Helpers exposed for other modules.
      const defs = [
        { key: 'apiKey', type: 'string', secret: true },
        { key: 'pin', type: 'number', secret: true },
        { key: 'visible', type: 'string' },
      ]
      expect(maskSecretParams(defs, { apiKey: 'a', visible: 'v' })).toEqual({ apiKey: '***', visible: 'v' })
      expect(maskSecretParams(defs, { visible: 'v' })).toEqual({ visible: 'v' })
      expect(secretLogValues(defs, { apiKey: '', pin: 42, visible: 'v' })).toEqual(['42'])
      expect(maskSecretsInText('x a y ab', ['a', 'ab'])).toBe('x *** y ***')
    } finally {
      c.dispose()
    }
  })

  it('masks backfill record params on the service API while executing items with raw params', async () => {
    const c = setup()
    try {
      const draft = rawDraft({
        defaultParams: { visible: 'bf-visible' },
        variableDefs: [
          { key: 'apiKey', type: 'string', secret: true, required: true },
          { key: 'pin', type: 'number', secret: true },
          { key: 'visible', type: 'string' },
        ],
        graph: { nodes: [{ nodeKey: 'log', typeCode: 'v.log', config: {} }], edges: [], hooks: [] },
      })
      storeJob(c, 'bf-secret', draft, { createdBy: 'admin' })
      const backfill = new Backfill({ db: c.db, jobs: c.jobs, runner: c.runner, audit: c.audit })
      const record = await backfill.create(
        'bf-secret',
        { dates: ['2025-01-01'], slots: ['10:16'], params: { apiKey: 'bf-secret-token', pin: 9876 }, skipExisting: false },
        'admin',
      )
      expect(record.params).toEqual({ apiKey: '***', pin: '***' })
      await backfill.whenDone(record.id)
      expect(record.status).toBe('completed')
      expect(record.items[0]).toMatchObject({ date: '2025-01-01', slot: '10:16', status: 'success' })
      expect(record.params).toEqual({ apiKey: '***', pin: '***' })
      expect(backfill.get(record.id)!.params).toEqual({ apiKey: '***', pin: '***' })
      // Execution received the raw secret values.
      const received = c.counters.received[0]
      expect(received.apiKey).toBe('bf-secret-token')
      expect(received.pin).toBe(9876)
      expect(received.visible).toBe('bf-visible')
      const seq = record.items[0]!.runSeq!
      const run = c.runner.getRun('bf-secret', seq)!
      expect(run.params).toMatchObject({ apiKey: '***', pin: '***', visible: 'bf-visible' })
      const raw = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'bf-secret' AND run_seq = ?", [seq])!.params_json)
      expect(raw).toMatchObject({ apiKey: 'bf-secret-token', pin: 9876 })
      const logs = c.runner.getNodeLog('bf-secret', seq, 'log')
      expect(logs).not.toContain('bf-secret-token')
      expect(logs).not.toContain('9876')
      expect(logs).toContain('visible=bf-visible')
      const audit = c.db.get<{ details: string }>("SELECT details FROM audits WHERE action = 'backfill.start' ORDER BY id DESC LIMIT 1")!
      expect(audit.details).not.toContain('bf-secret-token')
      expect(audit.details).not.toContain('9876')
    } finally {
      c.dispose()
    }
  })
})
