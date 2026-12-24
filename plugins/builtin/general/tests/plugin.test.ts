import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import type { NodeDefinition } from '@epscheduler/sdk'
import generalPlugin, {
  definitions,
  inject,
  name,
  PLUGIN_META,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  codeNode,
  codeOutputsFromConfig,
  scriptNode,
} from '../src/index.js'
import { MANIFEST, makeHost } from './helpers.js'

const EXPECTED_CODES = [
  'general.noop',
  'general.condition',
  'general.glue',
  'general.http_request',
  'general.code',
  'general.script',
  'general.command',
  'general.file_list',
  'general.file_read',
  'general.file_write',
  'general.rows_transform',
  'general.job_call',
  'general.foreach',
]

const EXPECTED_CATALOG = [
  { code: 'general.noop', displayName: '空操作' },
  { code: 'general.condition', displayName: '条件判断' },
  { code: 'general.glue', displayName: '字段映射' },
  { code: 'general.http_request', displayName: 'HTTP 请求' },
  { code: 'general.code', displayName: '代码' },
  { code: 'general.script', displayName: '脚本' },
  { code: 'general.command', displayName: '命令' },
  { code: 'general.file_list', displayName: '列出文件' },
  { code: 'general.file_read', displayName: '读取文件' },
  { code: 'general.file_write', displayName: '写入文件' },
  { code: 'general.rows_transform', displayName: '表格行变换' },
  { code: 'general.job_call', displayName: '调用作业' },
  { code: 'general.foreach', displayName: '遍历调用作业' },
]

describe('general node pack', () => {
  it('declares the expected package identity, inject and static catalog', () => {
    expect(name).toBe('general')
    expect(inject).toEqual(['nodes'])
    expect(PLUGIN_NAME).toBe('@epscheduler/plugin-general')
    expect(PLUGIN_VERSION).toBe('1.2.2')
    expect(MANIFEST.name).toBe(PLUGIN_NAME)
    expect(MANIFEST.version).toBe(PLUGIN_VERSION)
    expect(MANIFEST.engines.epscheduler).toBe('>=1.0.0 <2')
    expect(MANIFEST.epscheduler.apiVersion).toBe(1)
    expect(MANIFEST.dependencies).toBeUndefined()
    expect(definitions.map((definition) => definition.code)).toEqual(EXPECTED_CODES)
    expect(MANIFEST.epscheduler.nodes).toEqual(EXPECTED_CATALOG)
    expect(definitions.map((definition) => ({ code: definition.code, displayName: definition.displayName }))).toEqual(EXPECTED_CATALOG)
    const description = String(MANIFEST.epscheduler.description)
    expect(description).toContain('Python')
    expect(description).toContain('JavaScript')
    expect(description).toContain('TypeScript')
  })

  it('exposes multi-language code/script nodes with the agreed schema', () => {
    const expectedLanguage = {
      type: 'string',
      enum: ['python', 'javascript', 'typescript'],
      default: 'python',
      title: '语言',
      'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
    }
    const expectedRuntime = {
      type: 'string',
      default: '',
      title: '运行环境',
      'x-widget': 'runtime-environment',
    }

    expect(codeNode.code).toBe('general.code')
    expect(codeNode.displayName).toBe('代码')
    expect(codeNode.category).toBe('general')
    expect(codeNode.version).toBe('1.2.2')
    expect(codeNode.configSchema.title).toBe('代码节点配置')
    expect(Object.keys(codeNode.configSchema.properties as Record<string, unknown>)).toEqual([
      'language',
      'runtime',
      'module_path',
      'entry',
      'params',
      'output_keys',
      'pass_context',
      'timeout_seconds',
      'test_mode',
    ])
    const codeProps = codeNode.configSchema.properties as Record<string, any>
    expect(codeProps.language).toMatchObject(expectedLanguage)
    expect(codeProps.language.description).toContain('按所选语言运行')
    expect(codeProps.runtime).toMatchObject(expectedRuntime)
    expect(codeProps.runtime.description).toBe(
      '留空使用该语言的默认运行环境；可选择管理员配置的运行环境（如 Python 虚拟环境或指定 Node.js）',
    )
    expect(codeProps.module_path.description).toContain('.py')
    expect(codeProps.module_path.description).toContain('.js/.mjs/.cjs')
    expect(codeProps.module_path.description).toContain('.ts/.mts/.cts')
    expect(codeNode.description).toContain('Python')
    expect(codeNode.description).toContain('JavaScript')
    expect(codeNode.description).toContain('TypeScript')
    expect(codeNode.docs).toContain('## 代码（general.code）')
    expect(codeNode.docs).toContain('--experimental-transform-types')
    expect(codeNode.docs).toContain('tsconfig path alias')
    expect(codeOutputsFromConfig({ module_path: 'a.py', entry: 'main', output_keys: ['x'] })).toEqual(['rows_affected', '_result', 'x'])

    expect(scriptNode.code).toBe('general.script')
    expect(scriptNode.displayName).toBe('脚本')
    expect(scriptNode.category).toBe('general')
    expect(scriptNode.version).toBe('1.2.2')
    expect(scriptNode.configSchema.title).toBe('脚本节点配置')
    expect(Object.keys(scriptNode.configSchema.properties as Record<string, unknown>)).toEqual([
      'language',
      'runtime',
      'path',
      'args',
      'pass_params_env',
      'params_env_keys',
      'timeout_seconds',
      'parse_stdout_json',
      'test_mode',
    ])
    const scriptProps = scriptNode.configSchema.properties as Record<string, any>
    expect(scriptProps.language).toMatchObject(expectedLanguage)
    expect(scriptProps.runtime).toMatchObject(expectedRuntime)
    expect(scriptProps.python).toBeUndefined()
    expect(scriptProps.path.description).toContain('.py')
    expect(scriptProps.path.description).toContain('.js/.mjs/.cjs')
    expect(scriptProps.path.description).toContain('.ts/.mts/.cts')
    expect(scriptNode.description).toContain('Python')
    expect(scriptNode.description).toContain('JavaScript')
    expect(scriptNode.description).toContain('TypeScript')
    expect(scriptNode.docs).toContain('## 脚本（general.script）')
    expect(scriptNode.docs).toContain('stripTypeScriptTypes')
    expect(scriptNode.docs).toContain('--check')
    expect(scriptNode.docs).toContain('tsconfig path alias')
    expect(definitions.find((definition) => definition.code === 'general.command')!.displayName).toBe('命令')
  })

  it('passes the plugin-tooling contract checks, registers all nodes and disposes cleanly', async () => {
    const host = await makeHost()
    expect(host.contractIssues).toEqual([])
    expect([...host.definitions.keys()]).toEqual(EXPECTED_CODES)
    await host.dispose()
    expect(host.definitions.size).toBe(0)
    expect(host.contractIssues).toEqual([])
  })

  it('adds concise x-help tooltips for key fields while preserving full technical descriptions', () => {
    const byCode = new Map(definitions.map((definition) => [definition.code, definition]))
    const propsOf = (code: string) =>
      (byCode.get(code)!.configSchema.properties ?? {}) as Record<string, any>
    const expectedHelpFields: Record<string, string[]> = {
      'general.code': ['language', 'runtime', 'module_path', 'entry', 'params', 'output_keys', 'pass_context', 'timeout_seconds', 'test_mode'],
      'general.script': ['language', 'runtime', 'path', 'args', 'pass_params_env', 'timeout_seconds', 'parse_stdout_json', 'test_mode'],
      'general.http_request': ['method', 'url', 'headers', 'query', 'body', 'raw_body', 'timeout_seconds', 'max_response_bytes', 'expect_status', 'parse_json', 'test_method'],
      'general.command': ['command', 'shell', 'allow_shell_injection', 'cwd', 'env', 'timeout_seconds', 'parse_stdout_json', 'test_mode'],
      'general.condition': ['key', 'rules', 'default_branch', 'selector', 'compare', 'branches', 'defaultBranch', 'defaultOutput'],
      'general.glue': ['rename', 'extract', 'template', 'cast', 'keep_only'],
      'general.noop': ['sleep_seconds', 'output'],
    }
    for (const [code, fields] of Object.entries(expectedHelpFields)) {
      const props = propsOf(code)
      for (const field of fields) {
        const help = props[field]?.['x-help']
        expect(typeof help, `${code}.${field} x-help`).toBe('string')
        expect(help.trim(), `${code}.${field} x-help non-empty`).not.toBe('')
        expect([...help].length, `${code}.${field} x-help length`).toBeLessThanOrEqual(60)
        expect(help, `${code}.${field} x-help single line`).not.toContain('\n')
        expect(typeof props[field].description, `${code}.${field} description`).toBe('string')
        expect(props[field].description, `${code}.${field} description differs`).not.toBe(help)
      }
    }
    // Full technical descriptions are retained for agents/API/CLI.
    expect(propsOf('general.code').module_path.description).toContain('.ts/.mts/.cts')
    expect(propsOf('general.code').test_mode.description).toContain('模块顶层代码会被执行')
    expect(propsOf('general.script').path.description).toContain('.mts/.cts')
    expect(propsOf('general.http_request').headers.description).toContain('Authorization')
    expect(propsOf('general.command').command.description).toContain('shlex')
    expect(propsOf('general.condition').key.description).toContain('A._result.status')
    expect(propsOf('general.glue').rename.description).toContain('{ 新键: 旧键 }')
    expect(propsOf('general.noop').output.description).toContain('JSON 对象')
    // Actionable hints include concrete formats/examples from the readability audit.
    expect(propsOf('general.code').module_path['x-help']).toContain('jobs/etl.py')
    expect(propsOf('general.code').params['x-help']).toContain('键值对')
    expect(propsOf('general.http_request').url['x-help']).toContain('https://api.example.com/orders')
    expect(propsOf('general.http_request').headers['x-help']).toContain('X-Client')
    expect(propsOf('general.command').command['x-help']).toContain('echo hello')
    expect(propsOf('general.condition').rules['x-help']).toContain('"op":"eq"')
    expect(propsOf('general.glue').extract['x-help']).toContain('data.rows')
    expect(propsOf('general.glue').rename['x-help']).toContain('"new_name":"old_name"')
    // Every x-help anywhere in the schemas is concise and backed by a full description.
    const collect = (value: unknown, out: Array<{ help: string; description?: unknown }>): void => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item, out)
        return
      }
      if (typeof value !== 'object' || value === null) return
      const record = value as Record<string, unknown>
      if ('x-help' in record) out.push({ help: record['x-help'] as string, description: record.description })
      for (const nested of Object.values(record)) collect(nested, out)
    }
    for (const definition of definitions) {
      const collected: Array<{ help: string; description?: unknown }> = []
      collect(definition.configSchema, collected)
      for (const item of collected) {
        expect(typeof item.help, definition.code).toBe('string')
        expect([...item.help].length, definition.code).toBeLessThanOrEqual(60)
        expect(item.help.trim(), definition.code).not.toBe('')
        expect(item.help, definition.code).not.toContain('\n')
        expect(typeof item.description, definition.code).toBe('string')
      }
    }
  })

  it('registers legacy output declarations and plugin metadata on every node', async () => {
    const host = await makeHost()
    const expectedOutputs: Record<string, string[]> = {
      'general.code': ['rows_affected', '_result'],
      'general.condition': ['_branch', '_value'],
      'general.http_request': ['status', 'body', 'json', 'url', 'elapsed_ms', 'request_id', 'log_id'],
      'general.script': ['returncode', 'stdout', 'stderr', 'json'],
      'general.command': ['returncode', 'stdout', 'stderr', 'success', 'elapsed_ms'],
    }
    for (const definition of definitions) {
      expect(definition.plugin, definition.code).toEqual({ name: PLUGIN_NAME, version: PLUGIN_VERSION })
      expect(definition.plugin, definition.code).toEqual(PLUGIN_META)
      expect(definition.configSchema.type, definition.code).toBe('object')
      expect(definition.configSchema.additionalProperties, definition.code).toBe(false)
      if (expectedOutputs[definition.code]) {
        const outputs = definition.outputs ?? definition.outputsFromConfig?.({})
        expect(outputs, definition.code).toEqual(expectedOutputs[definition.code])
      }
      expect(definition.docs, definition.code).toContain('general.')
    }
    // Dynamic outputs.
    expect(host.definitions.get('general.noop')!.outputsFromConfig!({ output: { a: 1, b: 2 } })).toEqual(['a', 'b'])
    expect(host.definitions.get('general.noop')!.outputsFromConfig!({ message: 'hi' })).toEqual(['value'])
    expect(host.definitions.get('general.noop')!.outputsFromConfig!({ output: [1, 2] })).toEqual(['value'])
    expect(host.definitions.get('general.glue')!.outputsFromConfig!({ keep_only: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(host.definitions.get('general.glue')!.outputsFromConfig!({ extract: { x: 'params.x' }, cast: { y: 'int' } })).toEqual(['x', 'y'])
    expect(host.definitions.get('general.code')!.outputsFromConfig!({ module_path: 'a.py', entry: 'main', output_keys: ['extra'] })).toEqual(['rows_affected', '_result', 'extra'])
    expect(host.definitions.get('general.command')!.outputsFromConfig!({ parse_stdout_json: true })).toEqual(['returncode', 'stdout', 'stderr', 'success', 'elapsed_ms', 'json'])
    await host.dispose()
  })

  it('loads as a real Cordis plugin and removes registrations on fiber disposal', async () => {
    const registered = new Map<string, NodeDefinition<any, any>>()
    const nodes = {
      register(definition: NodeDefinition<any, any>): () => void {
        if (registered.has(definition.code)) throw new Error(`duplicate ${definition.code}`)
        registered.set(definition.code, definition)
        return () => {
          registered.delete(definition.code)
        }
      },
      unregister(code: string) {
        registered.delete(code)
      },
      has: (code: string) => registered.has(code),
      get: (code: string) => registered.get(code),
      getInfo: () => undefined,
      list: () => [...registered.values()],
      listInfo: () => [],
      onChange: () => () => {},
    }
    const root = new Context()
    const hostFiber = root.plugin({ name: 'test-host', apply(ctx: any) { ctx.provide('nodes', nodes) } })
    await hostFiber.settle()
    const fiber = root.plugin(generalPlugin as any)
    await fiber.settle()
    expect([...registered.keys()]).toEqual(EXPECTED_CODES)
    await fiber.dispose()
    expect(registered.size).toBe(0)
    await hostFiber.dispose()
  })

  it('does not register node code duplicates and stays compatible with a registry disposing twice', async () => {
    const host = await makeHost()
    const dispose = host.ctx.nodes.register({ ...host.definitions.get('general.noop')!, code: 'test.extra' })
    expect(host.ctx.nodes.has('test.extra')).toBe(true)
    dispose()
    dispose()
    expect(host.ctx.nodes.has('test.extra')).toBe(false)
    await host.dispose()
  })
})
