import { describe, expect, it } from 'vitest'
import {
  buildDefaultConfig,
  describeDefault,
  fieldMatchesKey,
  getFieldKind,
  getRequiredFields,
  getSchemaProperties,
  isPasswordField,
  isTextareaField,
  issuesForField,
  schemaFieldLabel,
} from '../src/utils/schema'

const schema = {
  type: 'object',
  required: ['url', 'timeout'],
  properties: {
    url: { type: 'string', title: '请求地址', description: '完整 URL' },
    timeout: { type: 'integer', title: '超时时间', default: 30, minimum: 1 },
    method: { type: 'string', title: '方法', enum: ['GET', 'POST'], default: 'GET' },
    body: { type: 'string', title: '请求体', format: 'textarea' },
    headers: { type: 'object', title: '请求头', properties: { 'x-key': { type: 'string' } } },
    tags: { type: 'array', title: '标签', items: { type: 'string' }, default: ['a', 'b'] },
    secret: { type: 'string', format: 'password', writeOnly: true },
    nullable: { type: ['number', 'null'], title: '可空数字' },
    nested: { type: 'object', title: '自由对象' },
  },
}

describe('schema 解析', () => {
  it('properties 保持声明顺序并带出 required', () => {
    const props = getSchemaProperties(schema)
    expect(props.map(([key]) => key)).toEqual([
      'url',
      'timeout',
      'method',
      'body',
      'headers',
      'tags',
      'secret',
      'nullable',
      'nested',
    ])
    expect(getRequiredFields(schema)).toEqual(['url', 'timeout'])
  })

  it('buildDefaultConfig 只复制显式 default 并做深拷贝', () => {
    const config = buildDefaultConfig(schema)
    expect(config).toEqual({ timeout: 30, method: 'GET', tags: ['a', 'b'] })
    ;(config.tags as string[]).push('c')
    const again = buildDefaultConfig(schema)
    expect(again.tags).toEqual(['a', 'b'])
  })

  it('getFieldKind 识别 enum / 类型数组 / object / array', () => {
    const props = Object.fromEntries(getSchemaProperties(schema))
    expect(getFieldKind(props.url)).toBe('string')
    expect(getFieldKind(props.timeout)).toBe('integer')
    expect(getFieldKind(props.method)).toBe('enum')
    expect(getFieldKind(props.headers)).toBe('object')
    expect(getFieldKind(props.nested)).toBe('object')
    expect(getFieldKind(props.tags)).toBe('array')
    expect(getFieldKind(props.nullable)).toBe('number')
    expect(getFieldKind({})).toBe('unknown')
  })

  it('textarea / password / label / default 提示按 schema 输出', () => {
    const props = Object.fromEntries(getSchemaProperties(schema))
    expect(isTextareaField(props.body)).toBe(true)
    expect(isTextareaField(props.url)).toBe(false)
    expect(isPasswordField(props.secret)).toBe(true)
    expect(isPasswordField(props.url)).toBe(false)
    expect(schemaFieldLabel('url', props.url)).toBe('请求地址')
    expect(schemaFieldLabel('custom', {})).toBe('custom')
    expect(describeDefault(props.timeout)).toBe('默认值：30')
    expect(describeDefault(props.url)).toBeNull()
  })

  it('服务端字段路径映射到 schema 属性', () => {
    expect(fieldMatchesKey('config.url', 'url')).toBe(true)
    expect(fieldMatchesKey('graph.nodes[0].config.timeout', 'timeout')).toBe(true)
    expect(fieldMatchesKey('config.timeoutMs', 'timeout')).toBe(false)
    expect(fieldMatchesKey(undefined, 'url')).toBe(false)
    const issues = [
      { level: 'error' as const, code: 'required', message: '缺少必填配置项「请求地址」', field: 'config.url' },
      { level: 'error' as const, code: 'x', message: '其它问题', field: 'config.timeout' },
    ]
    expect(issuesForField(issues, 'url').map((i) => i.message)).toEqual(['缺少必填配置项「请求地址」'])
  })
})

describe('enum 显示名与运行环境字段', () => {
  it('x-enum-labels 是对象时用它作为选项 label，否则回退原始值', async () => {
    const { enumOptionLabel, enumOptions } = await import('../src/utils/schema')
    const language = {
      type: 'string',
      title: '语言',
      enum: ['python', 'javascript', 'typescript'],
      'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
    }
    expect(enumOptions(language)).toEqual([
      { value: 'python', label: 'Python' },
      { value: 'javascript', label: 'JavaScript' },
      { value: 'typescript', label: 'TypeScript' },
    ])
    expect(enumOptions({ type: 'string', enum: ['GET', 'POST'] })).toEqual([
      { value: 'GET', label: 'GET' },
      { value: 'POST', label: 'POST' },
    ])
    expect(enumOptionLabel({ enum: ['a'], 'x-enum-labels': { a: '  ' } }, 'a')).toBe('a')
    expect(enumOptionLabel({ enum: ['a'], 'x-enum-labels': 'not-an-object' }, 'a')).toBe('a')
    expect(enumOptionLabel({ enum: [1] }, 1)).toBe('1')
    expect(
      describeDefault({
        type: 'string',
        enum: ['python', 'javascript', 'typescript'],
        default: 'python',
        'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
      }),
    ).toBe('默认值：Python')
  })

  it('runtime 字段按名称或 x-widget 识别', async () => {
    const { isRuntimeEnvironmentField } = await import('../src/utils/schema')
    expect(isRuntimeEnvironmentField('runtime', { type: 'string' })).toBe(true)
    expect(isRuntimeEnvironmentField('env', { type: 'string', 'x-widget': 'runtime-environment' })).toBe(true)
    expect(isRuntimeEnvironmentField('language', { type: 'string' })).toBe(false)
    expect(isRuntimeEnvironmentField('python', { type: 'string' })).toBe(false)
  })
})

describe('字段修改与语言切换重置运行环境', () => {
  const envs = {
    python: [
      { label: '默认 Python', value: '', command: 'python3', isDefault: true },
      { label: 'Python 3.12', value: '/usr/bin/python3.12', command: '/usr/bin/python3.12', isDefault: false },
    ],
    node: [
      { label: '默认 Node.js', value: '', command: 'node', isDefault: true },
      { label: 'Node.js 24', value: '/usr/local/bin/node', command: '/usr/local/bin/node', isDefault: false },
    ],
  }

  it('先选非空自定义 runtime → 切换语言 → runtime 重置为 ""，新语言默认项出现且旧值不再可用', async () => {
    const { applySchemaFieldChange } = await import('../src/utils/schema')
    const { isRuntimeValueAvailable, runtimeOptionsForLanguage } = await import('../src/utils/runtimeEnvs')
    const original = { language: 'python', runtime: '/usr/bin/python3.12', module_path: 'jobs/etl.py', pass_context: true }
    // 选择自定义 Python 运行环境（非空）
    const withCustom = applySchemaFieldChange(original, 'runtime', '/usr/bin/python3.12', { resetKey: 'runtime' })
    expect(withCustom.runtime).toBe('/usr/bin/python3.12')
    expect(withCustom.language).toBe('python')
    // 切换语言为 JavaScript：runtime 归空，其余配置保留，原对象不被修改
    const switched = applySchemaFieldChange(withCustom, 'language', 'javascript', { resetKey: 'runtime' })
    expect(switched).toEqual({ language: 'javascript', runtime: '', module_path: 'jobs/etl.py', pass_context: true })
    expect(original.runtime).toBe('/usr/bin/python3.12')
    // 新语言下拉首项为 Node 默认环境，空值（默认环境）可用；旧的自定义 Python 值不在 Node 列表
    expect(runtimeOptionsForLanguage(envs, switched.language, switched.runtime)).toEqual([
      { value: '', label: '默认 Node.js（node）' },
      { value: '/usr/local/bin/node', label: 'Node.js 24（/usr/local/bin/node）' },
    ])
    expect(isRuntimeValueAvailable(envs, switched.language, switched.runtime)).toBe(true)
    expect(isRuntimeValueAvailable(envs, switched.language, withCustom.runtime)).toBe(false)
    // 切换为 TypeScript 同样归空并展示默认 Node.js
    const ts = applySchemaFieldChange({ ...switched, runtime: '/usr/local/bin/node' }, 'language', 'typescript', { resetKey: 'runtime' })
    expect(ts.runtime).toBe('')
    expect(runtimeOptionsForLanguage(envs, ts.language, ts.runtime)[0]).toEqual({ value: '', label: '默认 Node.js（node）' })
    // 其他字段变化不会清空已选 runtime
    const otherChanged = applySchemaFieldChange({ ...withCustom, runtime: '/usr/local/bin/node' }, 'module_path', 'jobs/other.js', { resetKey: 'runtime' })
    expect(otherChanged.runtime).toBe('/usr/local/bin/node')
    expect(otherChanged.module_path).toBe('jobs/other.js')
    // 清空语言（undefined）同样重置 runtime 并移除 language
    const cleared = applySchemaFieldChange(withCustom, 'language', undefined, { resetKey: 'runtime' })
    expect(cleared.language).toBeUndefined()
    expect(cleared.runtime).toBe('')
  })

  it('没有运行环境字段时不额外写入 runtime，选中默认项仍写入 ""', async () => {
    const { applySchemaFieldChange } = await import('../src/utils/schema')
    const noRuntime = applySchemaFieldChange({ language: 'python' }, 'language', 'javascript', { resetKey: null })
    expect(noRuntime).toEqual({ language: 'javascript' })
    expect('runtime' in noRuntime).toBe(false)
    const chosenDefault = applySchemaFieldChange({ language: 'python', runtime: '/usr/bin/python3.12' }, 'runtime', '', { resetKey: 'runtime' })
    expect(chosenDefault.runtime).toBe('')
    // runtime 自身变化不触发额外的 language 重置
    const runtimeOnly = applySchemaFieldChange({ language: 'python', runtime: '/usr/bin/python3.12' }, 'runtime', '/usr/local/bin/node', { resetKey: 'runtime' })
    expect(runtimeOnly).toEqual({ language: 'python', runtime: '/usr/local/bin/node' })
  })
})

describe('JSON Schema 扩展：x-hidden 与 remote-select', () => {
  it('x-hidden 只识别布尔 true（字符串 "true" 不算隐藏）', async () => {
    const { isHiddenSchemaField } = await import('../src/utils/schema')
    expect(isHiddenSchemaField({ type: 'string', 'x-hidden': true })).toBe(true)
    expect(isHiddenSchemaField({ type: 'string', 'x-hidden': false })).toBe(false)
    expect(isHiddenSchemaField({ type: 'string', 'x-hidden': 'true' })).toBe(false)
    expect(isHiddenSchemaField({ type: 'string' })).toBe(false)
  })

  it('remote-select widget 只识别 x-widget: "remote-select"，旧的 user-account 不再生效', async () => {
    const { isRemoteSelectWidget } = await import('../src/utils/schema')
    expect(isRemoteSelectWidget({ type: 'string', 'x-widget': 'remote-select' })).toBe(true)
    expect(isRemoteSelectWidget({ type: 'string', 'x-widget': 'user-account' })).toBe(false)
    expect(isRemoteSelectWidget({ type: 'string', 'x-widget': 'runtime-environment' })).toBe(false)
    expect(isRemoteSelectWidget({ type: 'string' })).toBe(false)
    expect(isRemoteSelectWidget({ type: 'string', 'x-widget': 'REMOTE-SELECT' })).toBe(false)
  })

  it('remote-select 扩展属性：x-options-url / x-empty-text / x-empty-link / x-empty-link-label 去首尾空格，空白或非字符串视为未声明', async () => {
    const {
      remoteSelectOptionsUrl,
      remoteSelectEmptyText,
      remoteSelectEmptyLink,
      remoteSelectEmptyLinkLabel,
    } = await import('../src/utils/schema')
    const prop = {
      type: 'string',
      'x-widget': 'remote-select',
      'x-options-url': ' /api/ext/api/demo/options ',
      'x-empty-text': ' 还没有可选项 ',
      'x-empty-link': ' /ext/demo/settings ',
      'x-empty-link-label': ' 去设置 ',
    }
    expect(remoteSelectOptionsUrl(prop)).toBe('/api/ext/api/demo/options')
    expect(remoteSelectEmptyText(prop)).toBe('还没有可选项')
    expect(remoteSelectEmptyLink(prop)).toBe('/ext/demo/settings')
    expect(remoteSelectEmptyLinkLabel(prop)).toBe('去设置')
    expect(remoteSelectOptionsUrl({ type: 'string' })).toBeUndefined()
    expect(remoteSelectOptionsUrl({ type: 'string', 'x-options-url': '   ' })).toBeUndefined()
    expect(remoteSelectOptionsUrl({ type: 'string', 'x-options-url': 123 })).toBeUndefined()
    expect(remoteSelectEmptyText({ type: 'string', 'x-empty-text': null })).toBeUndefined()
    expect(remoteSelectEmptyLink({ type: 'string', 'x-empty-link': '' })).toBeUndefined()
    expect(remoteSelectEmptyLinkLabel({ type: 'string', 'x-empty-link-label': ['x'] })).toBeUndefined()
  })
})
