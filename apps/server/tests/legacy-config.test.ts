import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify as stringifyYaml } from 'yaml'
import { startServer, type RunningServer } from '../src/app.js'
import type { NodeDefinition } from '@epscheduler/sdk'

const ADMIN_PASS = 'Legacy-Config-Pass-2026!'
const PROVIDER = '@epscheduler/plugin-general'

const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

async function login(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return ((await res.json()) as { accessToken: string }).accessToken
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

function baseDraft(overrides: Record<string, any> = {}): any {
  return {
    name: 'api legacy config job',
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }
}

const legacyYaml = (code: string): string =>
  [
    'schema_version: 1',
    'generator: EPScheduler',
    'jobs:',
    '- schema_version: 1',
    '  job:',
    `    code: ${code}`,
    '    name: API 旧脚本配置导入',
    '    group_name: 迁移',
    '    tags: [legacy]',
    '    description: synthetic',
    '    enabled: true',
    '    retry_num: 0',
    '    run_timeout_seconds: 0',
    '    node_timeout_seconds: 0',
    '    dependencies: []',
    '    schedule:',
    '      kind: manual',
    '      timezone: Asia/Shanghai',
    '    concurrency:',
    '      policy: skip',
    '      queue_limit: 1',
    '      max_parallel_nodes: 1',
    '    default_params: {}',
    '  graph:',
    '    nodes:',
    '    - node_key: code_node',
    '      type_code: general.code',
    '      title: 代码',
    '      config:',
    '        code: "console.log(1)"',
    '        language: javascript',
    '        runtime: /usr/local/bin/node',
    '      pos: { x: 80, y: 100 }',
    '    - node_key: script_node',
    '      type_code: general.script',
    '      title: 脚本',
    '      config:',
    '        path: jobs/script.py',
    '        python: /opt/venv/bin/python',
    '        args: ["--flag"]',
    '      pos: { x: 300, y: 100 }',
    '    - node_key: script_both',
    '      type_code: general.script',
    '      title: 双字段',
    '      config:',
    '        path: jobs/both.py',
    '        python: /old/python',
    '        runtime: /new/python',
    '    - node_key: noop_node',
    '      type_code: general.noop',
    '      title: 收尾',
    '      config: { message: done }',
    '    edges:',
    '    - from_node_key: code_node',
    '      to_node_key: script_node',
    '      condition: null',
    '    - from_node_key: script_node',
    '      to_node_key: script_both',
    '      condition: null',
    '    - from_node_key: script_both',
    '      to_node_key: noop_node',
    '      condition: null',
    '    hooks:',
    '    - event: on_failure',
    '      action:',
    '        type_code: general.script',
    '        config: { path: jobs/hook.py, python: /opt/hooks/python }',
    '        timeout_seconds: 5',
    '    - event: on_success',
    '      action:',
    '        type_code: general.script',
    '        config: { path: jobs/hook2.py, runtime: /keep/python, python: /drop/python }',
    '        timeout_seconds: 5',
  ].join('\n')

describe('HTTP API: legacy general.script python -> runtime config compat', () => {
  let server: RunningServer
  let token: string

  beforeAll(async () => {
    server = await startServer({
      dataDir: tempDir('eps-legacy-config-data-'),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      loadGeneral: false,
      onLog: () => undefined,
    })
    token = await login(server.url)
    // Post-language/runtime general nodes: general.code / general.script with language+runtime and NO python property.
    const defs: NodeDefinition[] = [
      { code: 'general.noop', category: 'general', displayName: 'Noop', configSchema: { type: 'object' }, sideEffects: false, execute: () => ({ message: 'noop' }) },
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
        execute: () => ({ ok: true }),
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
        execute: () => ({ ok: true }),
      },
    ]
    for (const d of defs) server.ctx.nodes.register(d, { plugin: { name: PROVIDER, version: '1.0.0' } })
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('imports legacy YAML python fields as runtime for general.script nodes/hooks, validates and publishes with provider pins', async () => {
    const yaml = legacyYaml('api-legacy-config')
    const preview = await api(server.url, token, 'POST', '/api/transfer/import/preview', { yaml })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body.ok, JSON.stringify(preview.body.issues)).toBe(true)
    const def = preview.body.definition
    // Node type codes stay general.code / general.script (no renaming).
    expect(def.graph.nodes.map((n: any) => n.typeCode)).toEqual(['general.code', 'general.script', 'general.script', 'general.noop'])
    expect(def.graph.hooks.map((h: any) => h.typeCode)).toEqual(['general.script', 'general.script'])
    expect(JSON.stringify(def)).not.toContain('general.python_code')
    expect(JSON.stringify(def)).not.toContain('general.python_script')
    const byKey = new Map<string, any>(def.graph.nodes.map((n: any) => [n.nodeKey, n]))
    expect(byKey.get('code_node').config).toEqual({ code: 'console.log(1)', language: 'javascript', runtime: '/usr/local/bin/node' })
    expect(byKey.get('script_node').config).toEqual({ path: 'jobs/script.py', runtime: '/opt/venv/bin/python', args: ['--flag'] })
    expect(byKey.get('script_both').config).toEqual({ path: 'jobs/both.py', runtime: '/new/python' })
    expect('python' in byKey.get('script_node').config).toBe(false)
    expect('language' in byKey.get('script_node').config).toBe(false)
    expect(def.graph.hooks[0]).toEqual({ event: 'on_failure', typeCode: 'general.script', config: { path: 'jobs/hook.py', runtime: '/opt/hooks/python' } })
    expect(def.graph.hooks[1]).toEqual({ event: 'on_success', typeCode: 'general.script', config: { path: 'jobs/hook2.py', runtime: '/keep/python' } })
    expect(JSON.stringify(def)).not.toContain('"python":')

    const apply = await api(server.url, token, 'POST', '/api/transfer/import/apply', { yaml })
    expect(apply.status, JSON.stringify(apply.body)).toBe(201)
    expect(apply.body.enabled).toBe(false)
    expect(apply.body.draft.graph.nodes.map((n: any) => n.typeCode)).toEqual(['general.code', 'general.script', 'general.script', 'general.noop'])
    const appliedByKey = new Map<string, any>(apply.body.draft.graph.nodes.map((n: any) => [n.nodeKey, n]))
    expect(appliedByKey.get('script_node').config).toEqual({ path: 'jobs/script.py', runtime: '/opt/venv/bin/python', args: ['--flag'] })
    expect(appliedByKey.get('script_both').config).toEqual({ path: 'jobs/both.py', runtime: '/new/python' })
    expect(apply.body.draft.graph.hooks[0].config).toEqual({ path: 'jobs/hook.py', runtime: '/opt/hooks/python' })
    expect(apply.body.draft.graph.hooks[1].config).toEqual({ path: 'jobs/hook2.py', runtime: '/keep/python' })
    expect(JSON.stringify(apply.body.draft)).not.toContain('"python":')

    const validate = await api(server.url, token, 'POST', '/api/jobs/api-legacy-config/validate', {})
    expect(validate.status).toBe(200)
    expect(validate.body.ok, JSON.stringify(validate.body.issues)).toBe(true)
    expect(validate.body.issues.filter((i: any) => i.level === 'error')).toEqual([])

    const publish = await api(server.url, token, 'POST', '/api/jobs/api-legacy-config/publish', { message: 'normalised publish' })
    expect(publish.status, JSON.stringify(publish.body)).toBe(200)
    // applyImport created revision 1; publish creates revision 2.
    expect(publish.body.revNo).toBe(2)
    expect(publish.body.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
    expect(publish.body.definition.graph.nodes.map((n: any) => n.typeCode)).toEqual(['general.code', 'general.script', 'general.script', 'general.noop'])
    expect(JSON.stringify(publish.body.definition)).not.toContain('"python":')
  })

  it('normalises residual python fields in flat v1 exports', async () => {
    const draft = baseDraft({
      name: 'flat v1 old script config',
      graph: {
        nodes: [
          { nodeKey: 'flat_script', typeCode: 'general.script', config: { path: 'jobs/flat.py', python: '/flat/python', args: [] } },
          { nodeKey: 'flat_code', typeCode: 'general.code', config: { code: 'console.log(2)', language: 'javascript' } },
          { nodeKey: 'flat_noop', typeCode: 'general.noop', config: { message: 'ok' } },
        ],
        edges: [{ fromNodeKey: 'flat_script', toNodeKey: 'flat_code' }, { fromNodeKey: 'flat_code', toNodeKey: 'flat_noop' }],
        hooks: [{ event: 'on_failure', typeCode: 'general.script', config: { path: 'jobs/flat-hook.py', python: '/flat/hook/python' } }],
      },
    })
    const yaml = stringifyYaml({ code: 'api-flat-legacy-config', ...draft })
    const preview = await api(server.url, token, 'POST', '/api/transfer/import/preview', { yaml })
    expect(preview.status).toBe(200)
    expect(preview.body.ok, JSON.stringify(preview.body.issues)).toBe(true)
    expect(preview.body.definition.graph.nodes.map((n: any) => n.typeCode)).toEqual(['general.script', 'general.code', 'general.noop'])
    expect(preview.body.definition.graph.nodes[0].config).toEqual({ path: 'jobs/flat.py', runtime: '/flat/python', args: [] })
    expect(preview.body.definition.graph.hooks[0].config).toEqual({ path: 'jobs/flat-hook.py', runtime: '/flat/hook/python' })
    expect(JSON.stringify(preview.body.definition)).not.toContain('"python":')

    const apply = await api(server.url, token, 'POST', '/api/transfer/import/apply', { yaml })
    expect(apply.status, JSON.stringify(apply.body)).toBe(201)
    expect(apply.body.draft.graph.nodes[0].config).toEqual({ path: 'jobs/flat.py', runtime: '/flat/python', args: [] })
    expect(apply.body.draft.graph.hooks[0].config).toEqual({ path: 'jobs/flat-hook.py', runtime: '/flat/hook/python' })
    const validate = await api(server.url, token, 'POST', '/api/jobs/api-flat-legacy-config/validate', {})
    expect(validate.body.ok, JSON.stringify(validate.body.issues)).toBe(true)
    const publish = await api(server.url, token, 'POST', '/api/jobs/api-flat-legacy-config/publish', {})
    expect(publish.status).toBe(200)
    expect(publish.body.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
  })

  it('rejects new drafts (PUT/validate/publish) that still carry the legacy python field, while runtime/language pass', async () => {
    const code = 'api-direct-config'
    expect((await api(server.url, token, 'POST', '/api/jobs', { code, name: 'direct config' })).status).toBe(201)
    const badDraft = baseDraft({
      name: 'direct with python',
      graph: {
        nodes: [
          { nodeKey: 'old_script', typeCode: 'general.script', config: { path: 'jobs/x.py', python: '/usr/bin/python3' } },
          { nodeKey: 'old_code', typeCode: 'general.code', config: { code: 'print(1)', python: '/usr/bin/python3' } },
          { nodeKey: 'ok_noop', typeCode: 'general.noop', config: { message: 'ok' } },
        ],
        edges: [{ fromNodeKey: 'old_script', toNodeKey: 'ok_noop' }],
        hooks: [{ event: 'on_success', typeCode: 'general.script', config: { path: 'jobs/hook.py', python: '/usr/bin/python3' } }],
      },
    })
    const put = await api(server.url, token, 'PUT', `/api/jobs/${code}`, badDraft)
    expect(put.status).toBe(200)
    // PUT stores the draft verbatim: no import-style aliasing outside import.
    expect(put.body.draft.graph.nodes[0].config).toEqual({ path: 'jobs/x.py', python: '/usr/bin/python3' })

    const validate = await api(server.url, token, 'POST', `/api/jobs/${code}/validate`, {})
    expect(validate.status).toBe(200)
    expect(validate.body.ok).toBe(false)
    const configErrors = validate.body.issues.filter((i: any) => i.code === 'config_invalid')
    expect(configErrors.some((i: any) => i.nodeKey === 'old_script' && i.message.includes('python') && i.message.includes('is not allowed'))).toBe(true)
    expect(configErrors.some((i: any) => i.nodeKey === 'old_code' && i.message.includes('python'))).toBe(true)
    expect(configErrors.some((i: any) => i.scope === 'hook' && i.message.includes('python'))).toBe(true)
    // Codes are valid node types — only the config schema rejects the stale field.
    expect(validate.body.issues.some((i: any) => i.code === 'node_type_unknown')).toBe(false)
    expect(validate.body.issues.some((i: any) => i.code === 'hook_type_unknown')).toBe(false)

    // Explicit draft body is validated without normalisation too.
    const explicit = await api(server.url, token, 'POST', `/api/jobs/${code}/validate`, baseDraft({
      name: 'explicit python',
      graph: { nodes: [{ nodeKey: 's', typeCode: 'general.script', config: { path: 'x.py', python: '/usr/bin/python3' } }], edges: [], hooks: [] },
    }))
    expect(explicit.status).toBe(200)
    expect(explicit.body.ok).toBe(false)
    expect(explicit.body.issues.some((i: any) => i.code === 'config_invalid' && i.message.includes('python'))).toBe(true)

    const publishBad = await api(server.url, token, 'POST', `/api/jobs/${code}/publish`, {})
    expect(publishBad.status).toBe(422)
    expect(publishBad.body.error.code).toBe('validation_failed')
    expect((await api(server.url, token, 'GET', `/api/jobs/${code}/revisions`)).body.items).toEqual([])

    // Same draft with runtime/language (and omitted language meaning python) validates and publishes.
    const goodDraft = baseDraft({
      name: 'direct good',
      graph: {
        nodes: [
          { nodeKey: 'py_script', typeCode: 'general.script', config: { path: 'jobs/x.py', runtime: '/usr/bin/python3.11', args: ['--x'] } },
          { nodeKey: 'js_code', typeCode: 'general.code', config: { code: 'console.log(1)', language: 'javascript', runtime: '/usr/local/bin/node' } },
          { nodeKey: 'ts_code', typeCode: 'general.code', config: { code: 'const n: number = 1', language: 'typescript' } },
          { nodeKey: 'ok_noop', typeCode: 'general.noop', config: {} },
        ],
        edges: [{ fromNodeKey: 'py_script', toNodeKey: 'js_code' }, { fromNodeKey: 'js_code', toNodeKey: 'ts_code' }, { fromNodeKey: 'ts_code', toNodeKey: 'ok_noop' }],
        hooks: [{ event: 'on_success', typeCode: 'general.script', config: { path: 'jobs/hook.js', language: 'javascript', runtime: '/usr/local/bin/node' } }],
      },
    })
    expect((await api(server.url, token, 'PUT', `/api/jobs/${code}`, goodDraft)).status).toBe(200)
    const validateGood = await api(server.url, token, 'POST', `/api/jobs/${code}/validate`, {})
    expect(validateGood.status).toBe(200)
    expect(validateGood.body.ok, JSON.stringify(validateGood.body.issues)).toBe(true)
    const publishGood = await api(server.url, token, 'POST', `/api/jobs/${code}/publish`, { message: 'new config' })
    expect(publishGood.status, JSON.stringify(publishGood.body)).toBe(200)
    expect(publishGood.body.revNo).toBe(1)
    expect(publishGood.body.pluginPins).toEqual({ [PROVIDER]: { version: '1.0.0' } })
    expect(publishGood.body.definition.graph.nodes[0].config.language).toBeUndefined()
  })
})
