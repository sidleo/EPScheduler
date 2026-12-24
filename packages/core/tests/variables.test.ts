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
  secrets: Secrets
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
        ctx.logger.info(`apiKey=${String(p.apiKey)} pin=${String(p.pin)} clientSecret=${String(p.clientSecret)} visible=${String(p.visible)}`)
        ctx.logger.log('normal-log')
        return { value: 'logged' }
      },
    },
    {
      code: 'v.secretflaky',
      category: 'unit',
      displayName: 'Secret Flaky',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: (input: any, ctx: NodeExecutionContext) => {
        const p = ctx.params
        counters.received.push(p)
        counters.flakyCalls = (counters.flakyCalls ?? 0) + 1
        ctx.logger.info(`secret=${String(p.apiKey)} visible=${String(p.visible)}`)
        const failUntil = Number(input.config?.failUntil ?? 0)
        if (counters.flakyCalls <= failUntil) throw new Error('boom')
        return { value: p.apiKey }
      },
    },
  ]
  for (const def of defs) nodes.register(def, { plugin: { name: PROVIDER, version: '1.0.0' } })
  const jobs = new Jobs({ db, graph, nodes, audit, hostVersion: '1.0.0' })
  const secrets = new Secrets()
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
    secrets,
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
            { key: 'apiKey', type: 'string', secretRef: 'vault/api-key', extra: 'dropped' },
            { key: 'retries', type: 'number', required: true, description: 'retry count' },
          ],
        }),
      )
      expect(errors).toEqual([])
      expect(draft.variableDefs).toEqual([
        { key: 'apiKey', type: 'string', required: false, secret: true, secretRef: 'vault/api-key' },
        { key: 'retries', type: 'number', required: true, secret: false, description: 'retry count' },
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
      await c.jobs.saveDraft('legacy-job', detail.draft, 'admin')
      expect(c.jobs.get('legacy-job')!.draft.variableDefs).toEqual([])
      expect(c.jobs.get('legacy-job')!.revisionDirty).toBe(false)
      await c.jobs.saveDraft(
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
      const draft = sanitizeDraft(
        rawDraft({
          defaultParams: { retries: 3 },
          variableDefs: [
            { key: 'apiKey', type: 'string', required: true, secretRef: 'yaml/api-key', description: 'API key' },
            { key: 'retries', type: 'number', required: false, secret: false },
            { key: 'flags', type: 'json', required: false, secret: false },
          ],
        }),
      ).draft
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
          count: 0,
          enabled: false,
          payload: null,
          cfg: { a: [1, 2] },
        },
        variableDefs: [
          { key: 'token', type: 'string', required: true, secretRef: 'api/token', description: 'api token' },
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

      // secretRef rules: secret=true requires a ref; refs must be non-empty tag-free strings on type=string.
      issues = await validate(c, {
        variableDefs: [
          { key: 'legacySecret', type: 'string', secret: true },
          { key: 'emptyRef', type: 'string', secretRef: '' },
          { key: 'spaceRef', type: 'string', secretRef: 'bad ref' },
          { key: 'controlRef', type: 'string', secretRef: 'bad\u0007ref' },
          { key: 'numberRef', type: 'string', secretRef: 5 },
          { key: 'typedRef', type: 'number', secretRef: 'vault/n' },
        ],
      })
      const secretRefIssues = issues.filter((i) => i.code === 'invalid_variable_secret_ref' || i.code === 'missing_variable_secret_ref')
      expect(issues.some((i) => i.code === 'missing_variable_secret_ref' && i.field === 'variableDefs[0].secretRef')).toBe(true)
      expect(issues.filter((i) => i.code === 'invalid_variable_secret_ref')).toHaveLength(5)
      for (const index of [1, 2, 3, 4, 5]) {
        expect(secretRefIssues.some((i) => i.field === `variableDefs[${index}].secretRef`)).toBe(true)
      }

      // A secretRef variable must not have a plaintext default in defaultParams.
      issues = await validate(c, {
        defaultParams: { token: 'plaintext-default', other: 'ok' },
        variableDefs: [
          { key: 'token', type: 'string', secretRef: 'vault/token' },
          { key: 'other', type: 'string' },
        ],
      })
      expect(issues.filter((i) => i.code === 'secret_variable_default_not_allowed')).toHaveLength(1)
      expect(issues.find((i) => i.code === 'secret_variable_default_not_allowed')).toMatchObject({
        field: 'defaultParams.token',
        scope: 'graph',
      })
      expect(issues.some((i) => i.code === 'invalid_variable_default')).toBe(false)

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

describe('job variableDefs: secretRef credentials', () => {
  it('resolves via ctx.secrets, persists only markers, masks reads/logs/SSE/audit, and rotates on new runs', async () => {
    const c = setup()
    try {
      const draft = sanitizeDraft(
        rawDraft({
          defaultParams: { visible: 'default-visible' },
          variableDefs: [
            { key: 'apiKey', type: 'string', required: true, secretRef: 'vault/api-key' },
            { key: 'clientSecret', type: 'string', secretRef: 'secret://vault/client-secret' },
            { key: 'visible', type: 'string' },
          ],
          graph: { nodes: [{ nodeKey: 'log', typeCode: 'v.log', config: {} }], edges: [], hooks: [] },
        }),
      ).draft
      expect(draft.variableDefs![0]).toMatchObject({ key: 'apiKey', type: 'string', required: true, secret: true, secretRef: 'vault/api-key' })
      expect(draft.variableDefs![1]).toMatchObject({ key: 'clientSecret', type: 'string', secret: true, secretRef: 'secret://vault/client-secret' })
      storeJob(c, 'secret-job', draft)
      c.secrets.set('vault/api-key', 's3cr3t-value')
      c.secrets.set('vault/client-secret', 'client-secret-value')

      const started = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { visible: 'normal-value' },
      })
      expect(started.params).toEqual({ visible: 'normal-value', apiKey: '***', clientSecret: '***' })
      expect(JSON.stringify(started.params)).not.toContain('secret://')
      const run1 = await waitTerminal(c, 'secret-job', 1)
      expect(run1.status).toBe('success')
      expect(run1.params).toEqual({ visible: 'normal-value', apiKey: '***', clientSecret: '***' })
      // Execution receives raw resolved values.
      expect(c.counters.received[0]).toEqual({ visible: 'normal-value', apiKey: 's3cr3t-value', clientSecret: 'client-secret-value' })
      // Persisted params_json only contain references, never plaintext.
      const rawStored = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'secret-job' AND run_seq = 1")!.params_json)
      expect(rawStored).toEqual({
        visible: 'normal-value',
        apiKey: 'secret://vault/api-key',
        clientSecret: 'secret://vault/client-secret',
      })
      expect(JSON.stringify(rawStored)).not.toContain('s3cr3t-value')
      expect(JSON.stringify(rawStored)).not.toContain('client-secret-value')

      const logText = c.runner.getNodeLog('secret-job', 1, 'log')
      expect(logText).toContain('apiKey=***')
      expect(logText).toContain('clientSecret=***')
      expect(logText).toContain('visible=normal-value')
      expect(logText).toContain('normal-log')
      expect(logText).not.toContain('s3cr3t-value')
      expect(logText).not.toContain('client-secret-value')
      expect(run1.nodes[0]!.logs.join('\n')).toBe(logText)
      const logEvents = c.eventLog.filter((e) => e.event === 'log' && e.data?.jobCode === 'secret-job' && e.data?.runSeq === 1)
      expect(logEvents.length).toBeGreaterThan(0)
      for (const ev of logEvents) {
        expect(ev.data.line).not.toContain('s3cr3t-value')
        expect(ev.data.line).not.toContain('client-secret-value')
      }
      const audit = c.db.get<{ details: string }>(
        "SELECT details FROM audits WHERE action = 'run.start' AND target = 'secret-job/1' ORDER BY id DESC LIMIT 1",
      )!
      const auditParams = JSON.parse(audit.details).params
      expect(auditParams.apiKey).not.toBe('s3cr3t-value')
      expect(auditParams.clientSecret).not.toBe('client-secret-value')
      expect(auditParams.visible).toBe('normal-value')
      expect(audit.details).not.toContain('s3cr3t-value')
      expect(audit.details).not.toContain('client-secret-value')
      expect(audit.details).not.toContain('secret://')

      // Rotation: a new run resolves the current secret value (persisted markers are not trusted).
      c.secrets.set('vault/api-key', 'rotated-secret')
      const run2Start = await c.runner.startRun({
        jobCode: 'secret-job',
        mode: 'test',
        triggerType: 'manual_test',
        actor: 'admin',
        params: { visible: 'second-visible' },
      })
      await waitTerminal(c, 'secret-job', run2Start.runSeq)
      expect(c.counters.received[1].apiKey).toBe('rotated-secret')
      expect(c.runner.getRun('secret-job', run2Start.runSeq)!.params).toMatchObject({ apiKey: '***', clientSecret: '***', visible: 'second-visible' })
      const run2Logs = c.runner.getNodeLog('secret-job', run2Start.runSeq, 'log')
      expect(run2Logs).not.toContain('rotated-secret')
      expect(run2Logs).toContain('apiKey=***')

      // User overrides for a secretRef variable are rejected for plaintext, mask, and marker values.
      const beforeRuns = c.runner.listRuns({ jobCode: 'secret-job' }).total
      for (const attempt of ['plain-value', '***', 'secret://vault/api-key']) {
        let thrown: any
        try {
          await c.runner.startRun({
            jobCode: 'secret-job',
            mode: 'test',
            triggerType: 'manual_test',
            actor: 'admin',
            params: { apiKey: attempt },
          })
        } catch (err) {
          thrown = err
        }
        expect(thrown, attempt).toBeTruthy()
        expect(thrown.status).toBe(422)
        expect(thrown.code).toBe('variable_validation_failed')
        expect(thrown.message).toContain('apiKey')
        expect(thrown.details.variables).toEqual([{ key: 'apiKey', reason: 'override_not_allowed' }])
      }
      expect(c.runner.listRuns({ jobCode: 'secret-job' }).total).toBe(beforeRuns)
      expect(c.db.all("SELECT * FROM audits WHERE action = 'run.start' AND target LIKE 'secret-job/3%'")).toHaveLength(0)

      // Missing referenced secret -> 422 secret_unavailable, regardless of required, with no run/audit.
      storeJob(
        c,
        'secret-missing',
        sanitizeDraft(
          rawDraft({
            variableDefs: [{ key: 'missingKey', type: 'string', required: false, secretRef: 'vault/not-configured' }],
            graph: { nodes: [{ nodeKey: 'log', typeCode: 'v.log', config: {} }], edges: [], hooks: [] },
          }),
        ).draft,
      )
      await expect(
        c.runner.startRun({ jobCode: 'secret-missing', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: {} }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'missingKey', reason: 'secret_unavailable' }] },
      })
      expect(c.runner.listRuns({ jobCode: 'secret-missing' }).total).toBe(0)
      expect(c.db.all("SELECT * FROM audits WHERE action = 'run.start' AND target LIKE 'secret-missing/%'")).toHaveLength(0)

      // Helper behavior with secretRef definitions.
      const defs = [
        { key: 'apiKey', type: 'string', secretRef: 'vault/api-key' },
        { key: 'visible', type: 'string' },
      ]
      expect(maskSecretParams(defs, { apiKey: '***', visible: 'v' })).toEqual({ apiKey: '***', visible: 'v' })
      expect(maskSecretParams(defs, { visible: 'v' })).toEqual({ visible: 'v' })
      expect(secretLogValues(defs, { apiKey: 'actual-secret', visible: 'v' })).toEqual(['actual-secret'])
      expect(maskSecretsInText('x a y ab', ['a', 'ab'])).toBe('x *** y ***')
      expect(validateVariableValues([{ key: 'x', type: 'number', required: true }], { x: 3 })).toEqual([])
    } finally {
      c.dispose()
    }
  })

  it('resolves secretRef on retry/rerun, ignores persisted markers, and rejects overrides or unavailable rotations', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'secret-retry',
        sanitizeDraft(
          rawDraft({
            defaultParams: { visible: 'v0' },
            variableDefs: [
              { key: 'apiKey', type: 'string', required: true, secretRef: 'vault/rotate' },
              { key: 'visible', type: 'string' },
            ],
            graph: { nodes: [{ nodeKey: 'n', typeCode: 'v.secretflaky', config: { failUntil: 1 } }], edges: [], hooks: [] },
          }),
        ).draft,
      )
      c.secrets.set('vault/rotate', 'first-secret')
      const first = await c.runner.startRun({ jobCode: 'secret-retry', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: { visible: 'one' } })
      const failed = await waitTerminal(c, 'secret-retry', first.runSeq)
      expect(failed.status).toBe('failed')
      expect(c.counters.received[0].apiKey).toBe('first-secret')
      expect(c.runner.getRun('secret-retry', first.runSeq)!.params).toMatchObject({ apiKey: '***', visible: 'one' })
      const failedRaw = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'secret-retry' AND run_seq = ?", [first.runSeq])!.params_json)
      expect(failedRaw).toMatchObject({ apiKey: 'secret://vault/rotate', visible: 'one' })
      expect(c.runner.getNodeLog('secret-retry', first.runSeq, 'n')).not.toContain('first-secret')

      c.secrets.set('vault/rotate', 'rotated-secret')
      const retry = await c.runner.retryFailed('secret-retry', first.runSeq, 'admin')
      expect(retry.triggerType).toBe('retry')
      expect(retry.rerunOf).toBeNull()
      const retryDone = await waitTerminal(c, 'secret-retry', retry.runSeq)
      expect(retryDone.status).toBe('success')
      expect(c.counters.received[1].apiKey).toBe('rotated-secret')
      expect(retryDone.params).toMatchObject({ apiKey: '***', visible: 'one' })
      const retryRaw = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'secret-retry' AND run_seq = ?", [retry.runSeq])!.params_json)
      expect(retryRaw).toMatchObject({ apiKey: 'secret://vault/rotate', visible: 'one' })
      expect(JSON.stringify(retryRaw)).not.toContain('rotated-secret')
      const retryLogs = c.runner.getNodeLog('secret-retry', retry.runSeq, 'n')
      expect(retryLogs).not.toContain('rotated-secret')
      expect(retryLogs).toContain('secret=***')

      // Rerun with a non-secret override resolves the rotated secret and keeps only the marker persisted.
      const rerun = await c.runner.rerunFromNode('secret-retry', retry.runSeq, 'n', { params: { visible: 'two' } }, 'admin')
      const rerunDone = await waitTerminal(c, 'secret-retry', rerun.runSeq)
      expect(rerunDone.status).toBe('success')
      expect(rerunDone.triggerType).toBe('rerun')
      expect(c.counters.received[2].apiKey).toBe('rotated-secret')
      expect(rerunDone.params).toMatchObject({ apiKey: '***', visible: 'two' })
      expect(rerunDone.nodes[0]).toMatchObject({ reused: false, reusedFromRunSeq: null })
      const rerunRaw = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'secret-retry' AND run_seq = ?", [rerun.runSeq])!.params_json)
      expect(rerunRaw).toMatchObject({ apiKey: 'secret://vault/rotate', visible: 'two' })
      expect(JSON.stringify(rerunRaw)).not.toContain('rotated-secret')

      // Explicit overrides of the secretRef key are rejected on start and rerun.
      await expect(
        c.runner.rerunFromNode('secret-retry', retry.runSeq, 'n', { params: { apiKey: 'plain' } }, 'admin'),
      ).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'apiKey', reason: 'override_not_allowed' }] },
      })
      await expect(
        c.runner.startRun({ jobCode: 'secret-retry', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: { apiKey: 'plain' } }),
      ).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'apiKey', reason: 'override_not_allowed' }] },
      })

      // Once the referenced secret is removed, retry/rerun/start fail with secret_unavailable and create no run.
      const beforeTotal = c.runner.listRuns({ jobCode: 'secret-retry' }).total
      c.secrets.delete('vault/rotate')
      await expect(c.runner.rerunFromNode('secret-retry', rerun.runSeq, 'n', {}, 'admin')).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'apiKey', reason: 'secret_unavailable' }] },
      })
      await expect(c.runner.startRun({ jobCode: 'secret-retry', mode: 'test', triggerType: 'manual_test', actor: 'admin', params: {} })).rejects.toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'apiKey', reason: 'secret_unavailable' }] },
      })
      expect(c.runner.listRuns({ jobCode: 'secret-retry' }).total).toBe(beforeTotal)
    } finally {
      c.dispose()
    }
  })

  it('masks secretRef variables in backfill records/responses while executing with resolved values and no plaintext overrides', async () => {
    const c = setup()
    try {
      storeJob(
        c,
        'bf-secret',
        sanitizeDraft(
          rawDraft({
            defaultParams: { visible: 'default-visible' },
            variableDefs: [
              { key: 'apiKey', type: 'string', required: true, secretRef: 'vault/bf-secret' },
              { key: 'visible', type: 'string' },
            ],
            graph: { nodes: [{ nodeKey: 'log', typeCode: 'v.log', config: {} }], edges: [], hooks: [] },
          }),
        ).draft,
        { createdBy: 'admin' },
      )
      c.secrets.set('vault/bf-secret', 'bf-resolved-secret')
      const backfill = new Backfill({ db: c.db, jobs: c.jobs, runner: c.runner, audit: c.audit })
      const record = await backfill.create(
        'bf-secret',
        { dates: ['2025-01-01'], slots: ['10:16'], params: { visible: 'bf-visible' }, skipExisting: false },
        'admin',
      )
      expect(record.params).toEqual({ visible: 'bf-visible' })
      await backfill.whenDone(record.id)
      expect(record.status).toBe('completed')
      expect(record.items[0]).toMatchObject({ date: '2025-01-01', slot: '10:16', status: 'success' })
      expect(record.params).toEqual({ visible: 'bf-visible' })
      expect(backfill.get(record.id)!.params).toEqual({ visible: 'bf-visible' })
      expect(c.counters.received[0]).toMatchObject({ apiKey: 'bf-resolved-secret', visible: 'bf-visible' })
      const seq = record.items[0]!.runSeq!
      const run = c.runner.getRun('bf-secret', seq)!
      expect(run.params).toMatchObject({ apiKey: '***', visible: 'bf-visible' })
      expect(run.params.batch).toEqual({ date: '2025-01-01', dateCompact: '20250101', slot: '10:16', slotCompact: '1016', runTs: '202501011016' })
      const raw = JSON.parse(c.db.get<{ params_json: string }>("SELECT params_json FROM runs WHERE job_code = 'bf-secret' AND run_seq = ?", [seq])!.params_json)
      expect(raw).toMatchObject({ apiKey: 'secret://vault/bf-secret', visible: 'bf-visible' })
      expect(JSON.stringify(raw)).not.toContain('bf-resolved-secret')
      const logs = c.runner.getNodeLog('bf-secret', seq, 'log')
      expect(logs).not.toContain('bf-resolved-secret')
      expect(logs).toContain('apiKey=***')
      expect(logs).toContain('visible=bf-visible')
      const allAudit = c.db.all<{ details: string }>('SELECT details FROM audits')
      for (const row of allAudit) {
        expect(row.details).not.toContain('bf-resolved-secret')
        expect(row.details).not.toContain('bf-secret-token')
      }

      // A backfill custom params attempt to supply the secretRef key is masked on the record and rejected per item.
      const bad = await backfill.create(
        'bf-secret',
        { dates: ['2025-01-01'], slots: ['10:16'], params: { apiKey: 'leak-token', visible: 'x' }, skipExisting: false },
        'admin',
      )
      expect(bad.params).toEqual({ apiKey: '***', visible: 'x' })
      await backfill.whenDone(bad.id)
      expect(bad.status).toBe('failed')
      expect(bad.items[0]!.status).toBe('failed')
      expect(bad.items[0]!.error).toContain('override_not_allowed')
      expect(JSON.stringify(bad)).not.toContain('leak-token')
      const auditsAfter = c.db.all<{ details: string }>('SELECT details FROM audits')
      for (const row of auditsAfter) expect(row.details).not.toContain('leak-token')

      // Backfill persistence stores only the masked public params snapshot; raw/secret values never reach SQLite.
      const goodPersisted = JSON.parse(
        c.db.get<{ params_json: string }>('SELECT params_json FROM backfill_records WHERE id = ?', [record.id])!.params_json,
      )
      expect(goodPersisted).toEqual({ visible: 'bf-visible' })
      expect(goodPersisted).not.toHaveProperty('apiKey')
      const badPersisted = JSON.parse(
        c.db.get<{ params_json: string }>('SELECT params_json FROM backfill_records WHERE id = ?', [bad.id])!.params_json,
      )
      expect(badPersisted).toEqual({ apiKey: '***', visible: 'x' })
      const allPersisted = JSON.stringify({
        records: c.db.all('SELECT * FROM backfill_records'),
        items: c.db.all('SELECT * FROM backfill_items'),
      })
      for (const forbidden of ['bf-resolved-secret', 'leak-token', 'bf-secret-token', 'secret://vault/bf-secret']) {
        expect(allPersisted).not.toContain(forbidden)
      }
      // Completion/failure audits only carry ids/statuses/counts, never param values.
      const finishRows = c.db.all<{ action: string; details: string }>("SELECT action, details FROM audits WHERE action IN ('backfill.finish', 'backfill.complete', 'backfill.failed')")
      expect(finishRows.length).toBeGreaterThanOrEqual(4)
      for (const row of finishRows) {
        expect(row.details).not.toContain('bf-resolved-secret')
        expect(row.details).not.toContain('leak-token')
        expect(row.details).not.toContain('bf-visible')
      }
    } finally {
      c.dispose()
    }
  })
})
