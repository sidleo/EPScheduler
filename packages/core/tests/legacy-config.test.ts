import { describe, expect, it } from 'vitest'
import { stringify as stringifyYaml } from 'yaml'
import {
  Audit,
  Db,
  Graph,
  Jobs,
  NodeRegistry,
  normalizeDraftStrict,
  sanitizeDraft,
  type NodeDefinition,
} from '../src/index.js'

const PROVIDER = '@epscheduler/plugin-general'

/** Post-language/runtime registry: general.code + general.script with language/runtime configs and NO legacy `python` field. */
function setup(): { db: Db; nodes: NodeRegistry; graph: Graph; jobs: Jobs; dispose: () => void } {
  const db = new Db(':memory:')
  const audit = new Audit(db)
  const nodes = new NodeRegistry()
  const graph = new Graph(nodes)
  const defs: NodeDefinition[] = [
    {
      code: 'general.noop',
      category: 'general',
      displayName: 'Noop',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: () => ({ message: 'noop' }),
    },
    {
      code: 'general.code',
      category: 'general',
      displayName: 'Code',
      configSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          language: { type: 'string', enum: ['python', 'javascript', 'typescript'] },
          runtime: { type: 'string' },
        },
      },
      sideEffects: true,
      execute: () => ({ value: 'code' }),
    },
    {
      code: 'general.script',
      category: 'general',
      displayName: 'Script',
      configSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string' },
          language: { type: 'string', enum: ['python', 'javascript', 'typescript'] },
          runtime: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
        },
      },
      sideEffects: true,
      execute: () => ({ value: 'script' }),
    },
  ]
  for (const d of defs) nodes.register(d, { plugin: { name: PROVIDER, version: '1.0.0' } })
  const jobs = new Jobs({ db, graph, nodes, audit, hostVersion: '1.0.0' })
  return { db, nodes, graph, jobs, dispose: () => db.close() }
}

function legacyYaml(code: string): string {
  return stringifyYaml({
    schema_version: 1,
    generator: 'EPScheduler',
    jobs: [
      {
        schema_version: 1,
        job: {
          code,
          name: '旧脚本配置作业',
          group_name: '迁移',
          tags: ['legacy'],
          description: 'synthetic legacy config',
          enabled: true,
          retry_num: 0,
          run_timeout_seconds: 0,
          node_timeout_seconds: 0,
          schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
          concurrency: { policy: 'skip', queue_limit: 1, max_parallel_nodes: 2 },
          default_params: { region: 'east' },
        },
        graph: {
          nodes: [
            {
              node_key: 'code_node',
              type_code: 'general.code',
              title: '代码',
              config: { code: 'console.log(1)', language: 'javascript', runtime: '/usr/local/bin/node' },
            },
            {
              node_key: 'script_python',
              type_code: 'general.script',
              title: '旧脚本',
              config: { path: 'jobs/script.py', python: '/opt/venv/bin/python', args: ['--flag', 'x'] },
            },
            {
              node_key: 'script_both',
              type_code: 'general.script',
              title: '两者都有',
              config: { path: 'jobs/both.py', python: '/old/python', runtime: '/new/python' },
            },
            {
              node_key: 'script_runtime_only',
              type_code: 'general.script',
              title: '新配置',
              config: { path: 'jobs/rt.py', runtime: '/usr/bin/python3.11', language: 'python' },
            },
            {
              node_key: 'noop_node',
              type_code: 'general.noop',
              title: '收尾',
              config: { message: 'done' },
            },
          ],
          edges: [
            { from_node_key: 'code_node', to_node_key: 'script_python', condition: null },
            { from_node_key: 'script_python', to_node_key: 'script_both', condition: null },
            { from_node_key: 'script_both', to_node_key: 'script_runtime_only', condition: null },
            { from_node_key: 'script_runtime_only', to_node_key: 'noop_node', condition: null },
          ],
          hooks: [
            {
              event: 'on_failure',
              action: { type_code: 'general.script', config: { path: 'jobs/hook.py', python: '/opt/hooks/python' }, timeout_seconds: 5 },
            },
            {
              event: 'on_success',
              action: { type_code: 'general.script', config: { path: 'jobs/hook2.py', runtime: '/keep/python', python: '/drop/python' }, timeout_seconds: 5 },
            },
          ],
        },
      },
    ],
  })
}

describe('legacy import config compatibility: general.script python -> runtime', () => {
  it('maps python to runtime on legacy nodes and hooks (nodes/hooks, runtime precedence), leaving codes and other fields unchanged', async () => {
    const c = setup()
    try {
      const yaml = legacyYaml('legacy-config-job')
      const preview = await c.jobs.previewImport(yaml)
      expect(preview.ok, JSON.stringify(preview.issues)).toBe(true)
      expect(preview.issues.filter((i) => i.level === 'error')).toEqual([])
      const def = preview.definition!
      // Node type codes are preserved verbatim (no code aliasing).
      expect(def.graph.nodes.map((n) => n.typeCode)).toEqual([
        'general.code',
        'general.script',
        'general.script',
        'general.script',
        'general.noop',
      ])
      expect(def.graph.hooks.map((h) => h.typeCode)).toEqual(['general.script', 'general.script'])
      expect(JSON.stringify(def)).not.toContain('general.python_code')
      expect(JSON.stringify(def)).not.toContain('general.python_script')

      const byKey = new Map(def.graph.nodes.map((n) => [n.nodeKey, n]))
      const codeCfg = byKey.get('code_node')!.config as Record<string, unknown>
      expect(codeCfg).toEqual({ code: 'console.log(1)', language: 'javascript', runtime: '/usr/local/bin/node' })

      const pyCfg = byKey.get('script_python')!.config as Record<string, unknown>
      expect(pyCfg).toEqual({ path: 'jobs/script.py', runtime: '/opt/venv/bin/python', args: ['--flag', 'x'] })
      expect('python' in pyCfg).toBe(false)
      expect('language' in pyCfg).toBe(false) // default language (python) is implied, never written

      const bothCfg = byKey.get('script_both')!.config as Record<string, unknown>
      expect(bothCfg).toEqual({ path: 'jobs/both.py', runtime: '/new/python' }) // existing runtime wins, python dropped
      expect('python' in bothCfg).toBe(false)

      const rtCfg = byKey.get('script_runtime_only')!.config as Record<string, unknown>
      expect(rtCfg).toEqual({ path: 'jobs/rt.py', runtime: '/usr/bin/python3.11', language: 'python' })
      expect('python' in rtCfg).toBe(false)

      expect(byKey.get('noop_node')!.config).toEqual({ message: 'done' })
      expect(byKey.get('script_python')).toMatchObject({ nodeKey: 'script_python', title: '旧脚本' })

      expect(def.graph.hooks[0]).toEqual({
        event: 'on_failure',
        typeCode: 'general.script',
        config: { path: 'jobs/hook.py', runtime: '/opt/hooks/python' },
      })
      expect(def.graph.hooks[1]).toEqual({
        event: 'on_success',
        typeCode: 'general.script',
        config: { path: 'jobs/hook2.py', runtime: '/keep/python' },
      })
      for (const hook of def.graph.hooks) expect('python' in hook.config).toBe(false)

      // apply → draft keeps the normalised config + original codes, validates and publishes with provider pins.
      const applied: any = await c.jobs.applyImport(yaml, 'admin')
      expect(applied.code).toBe('legacy-config-job')
      expect(applied.enabled).toBe(false)
      expect(applied.revisionNo).toBe(1)
      expect(applied.draft.graph.nodes.map((n: any) => n.typeCode)).toEqual([
        'general.code',
        'general.script',
        'general.script',
        'general.script',
        'general.noop',
      ])
      const draftByKey = new Map(applied.draft.graph.nodes.map((n: any) => [n.nodeKey, n]))
      expect((draftByKey.get('script_python') as any).config).toEqual({ path: 'jobs/script.py', runtime: '/opt/venv/bin/python', args: ['--flag', 'x'] })
      expect((draftByKey.get('script_both') as any).config).toEqual({ path: 'jobs/both.py', runtime: '/new/python' })
      expect((applied.draft.graph.hooks[0] as any).config).toEqual({ path: 'jobs/hook.py', runtime: '/opt/hooks/python' })
      expect((applied.draft.graph.hooks[1] as any).config).toEqual({ path: 'jobs/hook2.py', runtime: '/keep/python' })
      expect(JSON.stringify(applied.draft)).not.toContain('"python":')

      const validation = await c.jobs.validate('legacy-config-job')
      expect(validation.ok, JSON.stringify(validation.issues)).toBe(true)
      expect(validation.issues.filter((i) => i.level === 'error')).toEqual([])

      const rev1 = c.jobs.getRevision('legacy-config-job', 1)!
      expect(rev1.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
      expect(JSON.stringify(rev1.definition)).not.toContain('"python":')
      const rev2 = await c.jobs.publish('legacy-config-job', 'after config normalisation', 'admin')
      expect(rev2.revNo).toBe(2)
      expect(rev2.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
      const exported = c.jobs.exportYaml('legacy-config-job')
      expect(exported.yaml).toContain('runtime: /opt/venv/bin/python')
      expect(exported.yaml).not.toContain('python:') // key absent; "python:" would only match a legacy field or value ending in colon
      expect(exported.yaml).toContain('language: javascript')
    } finally {
      c.dispose()
    }
  })

  it('normalises residual python fields in flat v1 exports for general.script nodes and hooks only', async () => {
    const c = setup()
    try {
      const draft = sanitizeDraft({
        name: '扁平 v1 旧脚本配置',
        description: 'flat export with residual legacy python field',
        group: '迁移',
        tags: [],
        owner: 'admin',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 2 },
        defaultParams: {},
        retryNum: 0,
        nodeTimeoutSeconds: 0,
        runTimeoutSeconds: 0,
        graph: {
          nodes: [
            {
              nodeKey: 'flat_script',
              typeCode: 'general.script',
              config: { path: 'flat/script.py', python: '/flat/python', args: [] },
            },
            {
              nodeKey: 'flat_both',
              typeCode: 'general.script',
              config: { path: 'flat/both.py', python: '/flat/old', runtime: '/flat/new' },
            },
            {
              nodeKey: 'flat_code',
              typeCode: 'general.code',
              config: { language: 'typescript', runtime: '/usr/local/bin/node', code: 'let x: number = 1' },
            },
          ],
          edges: [{ fromNodeKey: 'flat_script', toNodeKey: 'flat_both' }, { fromNodeKey: 'flat_both', toNodeKey: 'flat_code' }],
          hooks: [
            { event: 'on_failure', typeCode: 'general.script', config: { path: 'flat/hook.py', python: '/flat/hook/python' } },
            { event: 'on_success', typeCode: 'general.code', config: { language: 'javascript', code: 'console.log("ok")' } },
          ],
        },
      }).draft
      const yaml = stringifyYaml({ code: 'flat-legacy-config', ...draft })

      const preview = await c.jobs.previewImport(yaml)
      expect(preview.ok, JSON.stringify(preview.issues)).toBe(true)
      const def = preview.definition!
      expect(def.graph.nodes.map((n) => n.typeCode)).toEqual(['general.script', 'general.script', 'general.code'])
      expect(def.graph.nodes[0]!.config).toEqual({ path: 'flat/script.py', runtime: '/flat/python', args: [] })
      expect(def.graph.nodes[1]!.config).toEqual({ path: 'flat/both.py', runtime: '/flat/new' })
      expect(def.graph.nodes[2]!.config).toEqual({ language: 'typescript', runtime: '/usr/local/bin/node', code: 'let x: number = 1' })
      expect(def.graph.hooks[0]!.config).toEqual({ path: 'flat/hook.py', runtime: '/flat/hook/python' })
      expect(def.graph.hooks[1]!.config).toEqual({ language: 'javascript', code: 'console.log("ok")' })
      expect(JSON.stringify(def)).not.toContain('"python":')

      const applied: any = await c.jobs.applyImport(yaml, 'admin')
      expect(applied.code).toBe('flat-legacy-config')
      expect(applied.draft.graph.nodes[0].config).toEqual({ path: 'flat/script.py', runtime: '/flat/python', args: [] })
      expect(applied.draft.graph.nodes[1].config).toEqual({ path: 'flat/both.py', runtime: '/flat/new' })
      expect(applied.draft.graph.hooks[0].config).toEqual({ path: 'flat/hook.py', runtime: '/flat/hook/python' })
      const validation = await c.jobs.validate('flat-legacy-config')
      expect(validation.ok, JSON.stringify(validation.issues)).toBe(true)
      const rev = await c.jobs.publish('flat-legacy-config', 'flat publish', 'admin')
      expect(rev.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
    } finally {
      c.dispose()
    }
  })

  it('does not rewrite legacy python fields outside import: new drafts with python fail node schema validation', async () => {
    const c = setup()
    try {
      await c.jobs.create({ code: 'direct-config', name: 'direct config' }, 'admin')
      // PUT/saveDraft stores the draft verbatim (the legacy `python` key is NOT renamed outside import).
      const saved = await c.jobs.saveDraft(
        'direct-config',
        normalizeDraftStrict({
          name: 'direct config',
          schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
          graph: {
            nodes: [
              { nodeKey: 'old_script', typeCode: 'general.script', config: { path: 'jobs/x.py', python: '/usr/bin/python3' } },
              { nodeKey: 'old_code', typeCode: 'general.code', config: { code: 'print(1)', python: '/usr/bin/python3' } },
              { nodeKey: 'noop', typeCode: 'general.noop', config: {} },
            ],
            edges: [],
            hooks: [{ event: 'on_success', typeCode: 'general.script', config: { path: 'jobs/hook.py', python: '/usr/bin/python3' } }],
          },
        }),
        'admin',
      )
      expect((saved.draft.graph.nodes[0]!.config as any).python).toBe('/usr/bin/python3')
      expect((saved.draft.graph.nodes[0]!.config as any).runtime).toBeUndefined()

      const validation = await c.jobs.validate('direct-config')
      expect(validation.ok).toBe(false)
      const configErrors = validation.issues.filter((i) => i.code === 'config_invalid')
      expect(configErrors.length).toBeGreaterThanOrEqual(3)
      expect(configErrors.some((i) => i.nodeKey === 'old_script' && i.message.includes('python') && i.message.includes('is not allowed'))).toBe(true)
      expect(configErrors.some((i) => i.nodeKey === 'old_code' && i.message.includes('python'))).toBe(true)
      expect(configErrors.some((i) => i.scope === 'hook' && i.message.includes('python'))).toBe(true)
      // Not an unknown node type — the codes are valid; only the config schema rejects the stale field.
      expect(validation.issues.some((i) => i.code === 'node_type_unknown')).toBe(false)
      expect(validation.issues.some((i) => i.code === 'hook_type_unknown')).toBe(false)

      // Explicit draft body passed to validate() is not normalised either.
      const explicit = await c.jobs.validate('direct-config', sanitizeDraft({
        name: 'explicit',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        graph: { nodes: [{ nodeKey: 's', typeCode: 'general.script', config: { path: 'x.py', python: '/usr/bin/python3' } }], edges: [], hooks: [] },
      }).draft)
      expect(explicit.ok).toBe(false)
      expect(explicit.issues.some((i) => i.code === 'config_invalid' && i.message.includes('python'))).toBe(true)

      await expect(c.jobs.publish('direct-config', 'nope', 'admin')).rejects.toMatchObject({ status: 422, code: 'validation_failed' })

      // A new-style draft using language/runtime (and omitting language → python default) validates and publishes.
      const good = await c.jobs.saveDraft(
        'direct-config',
        sanitizeDraft({
          name: 'direct good',
          schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
          graph: {
            nodes: [
              { nodeKey: 'py_script', typeCode: 'general.script', config: { path: 'jobs/x.py', runtime: '/usr/bin/python3.11' } },
              { nodeKey: 'js_script', typeCode: 'general.script', config: { path: 'jobs/x.mjs', language: 'javascript', runtime: '/usr/local/bin/node' } },
              { nodeKey: 'ts_code', typeCode: 'general.code', config: { code: 'const x: number = 1', language: 'typescript' } },
              { nodeKey: 'noop', typeCode: 'general.noop', config: {} },
            ],
            edges: [],
            hooks: [],
          },
        }).draft,
        'admin',
      )
      expect((good.draft.graph.nodes[0]!.config as any).language).toBeUndefined()
      const okValidation = await c.jobs.validate('direct-config')
      expect(okValidation.ok, JSON.stringify(okValidation.issues)).toBe(true)
      const rev = await c.jobs.publish('direct-config', 'good', 'admin')
      expect(rev.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
    } finally {
      c.dispose()
    }
  })
})
