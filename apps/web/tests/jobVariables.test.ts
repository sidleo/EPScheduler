import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { JobDraft, JobVariableDef } from '../src/api/types'
import {
  getMockJobDetailForTesting,
  startMockRunForTesting,
  updateMockJobDraftForTesting,
  validateMockJobForTesting,
} from '../src/api/mock'
import {
  buildVariableRows,
  defaultValueForType,
  inferVariableType,
  isValidVariableKey,
  maskSecretParams,
  newVariableRow,
  secretVariableKeys,
  serializeJobVariables,
  submitParamsWithSecretMask,
  validateVariableRows,
  withJobVariableDefaults,
  type JobVariableRow,
} from '../src/utils/jobVariables'
import { buildVariableGroups, insertTemplateAtCursor } from '../src/utils/variables'

function baseDraft(patch: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'variable-test',
    description: '',
    group: '',
    tags: [],
    owner: 'admin',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 1, maxParallelNodes: 4 },
    defaultParams: {},
    variableDefs: [],
    retryNum: 0,
    nodeTimeoutSeconds: 300,
    runTimeoutSeconds: 3600,
    graph: { nodes: [], edges: [], hooks: [] },
    ...patch,
  }
}

const SOURCE_DEFS: JobVariableDef[] = [
  { key: 'api_key', type: 'string', required: true, secret: true, description: '接口密钥' },
  { key: 'threshold', type: 'number', required: false, secret: false },
  { key: 'enabled', type: 'boolean', required: false, secret: false },
  { key: 'config', type: 'json', required: false, secret: false, description: '复杂配置' },
  { key: 'runtime_only', type: 'number', required: true, secret: false },
]

const SOURCE_DEFAULTS: Record<string, unknown> = {
  api_key: 'plain-secret',
  threshold: 12.5,
  enabled: true,
  config: { nested: { list: [1, 2, { a: 'b' }] } },
  legacy: 'keep',
  legacy_config: { arr: [1, 2] },
  legacy_raw: { x: 1 },
}

describe('作业变量行模型：旧 defaultParams 兼容与序列化', () => {
  it('buildVariableRows：variableDefs 优先并按声明顺序展示（含无默认值），旧 defaultParams 追加且按值推断类型', () => {
    const rows = buildVariableRows(
      baseDraft({ defaultParams: SOURCE_DEFAULTS, variableDefs: SOURCE_DEFS }),
    )
    expect(rows.map((row) => row.key)).toEqual([
      'api_key',
      'threshold',
      'enabled',
      'config',
      'runtime_only',
      'legacy',
      'legacy_config',
      'legacy_raw',
    ])
    expect(rows[0]).toMatchObject({
      key: 'api_key',
      type: 'string',
      required: true,
      secret: true,
      description: '接口密钥',
      hasDefault: true,
      value: 'plain-secret',
      declared: true,
    })
    expect(rows[1]).toMatchObject({ type: 'number', hasDefault: true, value: 12.5, declared: true })
    expect(rows[2]).toMatchObject({ type: 'boolean', value: true })
    expect(rows[3]).toMatchObject({
      type: 'json',
      description: '复杂配置',
      value: { nested: { list: [1, 2, { a: 'b' }] } },
    })
    expect(rows[4]).toMatchObject({
      key: 'runtime_only',
      type: 'number',
      required: true,
      hasDefault: false,
      value: undefined,
      declared: true,
    })
    expect(rows[5]).toMatchObject({
      key: 'legacy',
      type: 'string',
      required: false,
      secret: false,
      description: '',
      hasDefault: true,
      value: 'keep',
      declared: false,
    })
    expect(rows[6]).toMatchObject({
      key: 'legacy_config',
      type: 'json',
      value: { arr: [1, 2] },
      declared: false,
    })
    expect(rows[7]).toMatchObject({ key: 'legacy_raw', type: 'json', value: { x: 1 }, declared: false })

    // 旧草稿没有 variableDefs 字段时也能正常推导
    const legacyOnly = baseDraft({ defaultParams: { sdate: '2026-01-01', nested: { flag: true } } })
    delete legacyOnly.variableDefs
    const legacyRows = buildVariableRows(legacyOnly)
    expect(legacyRows.map((row) => `${row.key}:${row.type}:${row.declared}`)).toEqual([
      'sdate:string:false',
      'nested:json:false',
    ])
  })

  it('类型推断/默认值与 key 校验；必填允许不设默认值；非法 key、重复、保留名与默认值类型不匹配会提示', () => {
    expect(inferVariableType('x')).toBe('string')
    expect(inferVariableType(42)).toBe('number')
    expect(inferVariableType(false)).toBe('boolean')
    expect(inferVariableType(null)).toBe('json')
    expect(inferVariableType([1])).toBe('json')
    expect(inferVariableType({ a: 1 })).toBe('json')
    expect(defaultValueForType('string')).toBe('')
    expect(defaultValueForType('number')).toBe(0)
    expect(defaultValueForType('boolean')).toBe(false)
    expect(defaultValueForType('json')).toBeNull()
    expect(isValidVariableKey('api_key')).toBe(true)
    expect(isValidVariableKey('_private2')).toBe(true)
    expect(isValidVariableKey('1abc')).toBe(false)
    expect(isValidVariableKey('bad-key')).toBe(false)
    expect(isValidVariableKey('')).toBe(false)

    const rows: JobVariableRow[] = [
      { ...newVariableRow(), key: '' },
      { ...newVariableRow(), key: 'bad-key' },
      { ...newVariableRow(), key: 'dup' },
      { ...newVariableRow(), key: 'dup' },
      { ...newVariableRow(), key: 'date' },
      { ...newVariableRow(), key: 'node_a' },
      { ...newVariableRow(), key: 'num', type: 'number', value: '5' },
      { ...newVariableRow(), key: 'missing', type: 'json', required: true, hasDefault: false, value: undefined },
      { ...newVariableRow(), key: 'ok', type: 'json', value: { a: [1, 2] } },
      { ...newVariableRow(), key: 'legacy_reserved', type: 'string', value: 'x', declared: false },
      { ...newVariableRow(), key: 'legacy-key', type: 'string', value: 'x', declared: false },
    ]
    const errors = validateVariableRows(rows, { reservedKeys: ['node_a'] })
    expect(errors[0]?.key).toContain('不能为空')
    expect(errors[1]?.key).toContain('字母或下划线')
    expect(errors[2]?.key).toContain('重复')
    expect(errors[3]?.key).toContain('重复')
    expect(errors[4]?.key).toContain('内置变量')
    expect(errors[5]?.key).toContain('节点键')
    expect(errors[6]?.value).toContain('数字')
    expect(errors[7]).toBeUndefined()
    expect(errors[8]).toBeUndefined()
    // 未声明的旧 key 不写 defs，因此不与保留名冲突
    expect(errors[9]).toBeUndefined()
    expect(errors[10]).toBeUndefined()
  })

  it('serializeJobVariables：值写 defaultParams、元数据写 variableDefs；未设默认省略、空说明省略、嵌套 JSON 与未编辑旧参数不丢失', () => {
    const rows = buildVariableRows(
      baseDraft({ defaultParams: SOURCE_DEFAULTS, variableDefs: SOURCE_DEFS }),
    )
    const edited = rows.map((row) => {
      if (row.key === 'threshold') return { ...row, value: 99, declared: true }
      if (row.key === 'legacy') {
        return { ...row, key: 'legacy_renamed', description: '旧参数已编辑', declared: true }
      }
      if (row.key === 'legacy_config') return null // 删除旧参数
      return row
    }).filter((row): row is JobVariableRow => row !== null)
    const next: JobVariableRow[] = [
      ...edited,
      {
        ...newVariableRow(),
        key: 'nested_new',
        type: 'json',
        value: { a: [1, { b: true }] },
        description: '   ',
      },
      {
        ...newVariableRow(),
        key: 'no_default',
        type: 'number',
        required: true,
        secret: true,
        hasDefault: false,
        value: undefined,
        description: '运行时数字',
      },
    ]
    const serialized = serializeJobVariables(next)
    expect(serialized.defaultParams).toEqual({
      api_key: 'plain-secret',
      threshold: 99,
      enabled: true,
      config: { nested: { list: [1, 2, { a: 'b' }] } },
      legacy_renamed: 'keep',
      legacy_raw: { x: 1 },
      nested_new: { a: [1, { b: true }] },
    })
    expect('legacy_config' in serialized.defaultParams).toBe(false)
    expect('runtime_only' in serialized.defaultParams).toBe(false)
    expect('no_default' in serialized.defaultParams).toBe(false)
    // 未编辑的 legacy_raw 不写 defs，但值保留
    expect(serialized.variableDefs.some((def) => def.key === 'legacy_raw')).toBe(false)
    expect(serialized.variableDefs).toEqual(
      expect.arrayContaining([
        { key: 'api_key', type: 'string', required: true, secret: true, description: '接口密钥' },
        { key: 'threshold', type: 'number', required: false, secret: false },
        { key: 'runtime_only', type: 'number', required: true, secret: false },
        { key: 'legacy_renamed', type: 'string', required: false, secret: false, description: '旧参数已编辑' },
        { key: 'nested_new', type: 'json', required: false, secret: false },
        { key: 'no_default', type: 'number', required: true, secret: true, description: '运行时数字' },
      ]),
    )
    expect(serialized.variableDefs.find((def) => def.key === 'nested_new')).not.toHaveProperty('description')
    // 空 key 的新行不写入草稿
    expect(serializeJobVariables([{ ...newVariableRow(), key: '' }])).toEqual({
      defaultParams: {},
      variableDefs: [],
    })
    // 再次从草稿恢复：嵌套值与元数据保持
    const restored = buildVariableRows(
      baseDraft({ defaultParams: serialized.defaultParams, variableDefs: serialized.variableDefs }),
    )
    expect(restored.find((row) => row.key === 'nested_new')).toMatchObject({
      type: 'json',
      value: { a: [1, { b: true }] },
    })
    expect(restored.find((row) => row.key === 'no_default')).toMatchObject({
      hasDefault: false,
      required: true,
      secret: true,
    })
    expect(restored.find((row) => row.key === 'runtime_only')).toMatchObject({ hasDefault: false })
  })

  it('withJobVariableDefaults 为旧草稿补 variableDefs: []，保留 defaultParams 与嵌套值', () => {
    const legacy = baseDraft({ defaultParams: { nested: { list: [1, 2] }, flag: true } })
    delete legacy.variableDefs
    const normalized = withJobVariableDefaults(legacy)
    expect(normalized.variableDefs).toEqual([])
    expect(normalized.defaultParams).toEqual({ nested: { list: [1, 2] }, flag: true })
    expect(legacy.variableDefs).toBeUndefined()
    expect(withJobVariableDefaults(baseDraft({ variableDefs: SOURCE_DEFS })).variableDefs).toEqual(SOURCE_DEFS)
  })
})

describe('变量选择器：包含无默认值的声明、类型/说明/敏感标记且不泄露敏感默认值', () => {
  it('buildVariableGroups 的 params 组按 variableDefs 顺序并补充旧 defaultParams，保留 ${params.key}/${key} 语法', () => {
    const draft = baseDraft({
      defaultParams: {
        api_key: 'top-secret-value',
        legacy_text: 'plain',
        legacy_config: { a: [1, 2] },
      },
      variableDefs: [
        { key: 'api_key', type: 'string', required: true, secret: true, description: '接口密钥' },
        { key: 'runtime_only', type: 'number', required: true, description: '运行时数量' },
        { key: 'nested_declared', type: 'json', description: '嵌套配置' },
      ],
    })
    const groups = buildVariableGroups(draft, 'target', [])
    const paramsGroup = groups.find((group) => group.id === 'params')!
    expect(paramsGroup.label).toBe('作业变量')
    expect(paramsGroup.tag).toBe('作业变量')
    expect(paramsGroup.options.map((option) => option.ref)).toEqual([
      'params',
      'params.api_key',
      'params.runtime_only',
      'params.nested_declared',
      'params.legacy_text',
      'params.legacy_config',
    ])
    const secretOption = paramsGroup.options.find((option) => option.ref === 'params.api_key')!
    expect(secretOption).toMatchObject({
      label: 'api_key',
      type: 'string',
      required: true,
      secret: true,
      hasDefault: true,
      description: '接口密钥',
    })
    expect(secretOption.hint).not.toContain('top-secret-value')
    expect(JSON.stringify(paramsGroup)).not.toContain('top-secret-value')

    const noDefault = paramsGroup.options.find((option) => option.ref === 'params.runtime_only')!
    expect(noDefault).toMatchObject({
      type: 'number',
      required: true,
      secret: false,
      hasDefault: false,
      description: '运行时数量',
    })
    expect(noDefault.hint).toContain('无默认值')
    expect(paramsGroup.options.find((option) => option.ref === 'params.nested_declared')).toMatchObject({
      type: 'json',
      required: false,
      secret: false,
      hasDefault: false,
      description: '嵌套配置',
    })
    expect(paramsGroup.options.find((option) => option.ref === 'params.legacy_text')).toMatchObject({
      type: 'string',
      hasDefault: true,
      hint: '默认值：plain',
    })
    const legacyConfig = paramsGroup.options.find((option) => option.ref === 'params.legacy_config')!
    expect(legacyConfig).toMatchObject({ type: 'json', hasDefault: true })
    expect(legacyConfig.hint).toContain('默认值')
    expect(legacyConfig.hint).toContain('"a":[1,2]')

    // 插入语法不变
    expect(insertTemplateAtCursor('x', { start: 1, end: 1 }, 'params.runtime_only').value).toBe(
      'x${params.runtime_only}',
    )
    expect(insertTemplateAtCursor('x', { start: 1, end: 1 }, 'runtime_only').value).toBe('x${runtime_only}')
  })

  it('仅声明无默认值的变量也会出现（无旧 defaultParams 时）', () => {
    const draft = baseDraft({
      defaultParams: {},
      variableDefs: [{ key: 'only_declared', type: 'json', required: true, secret: false, description: '无默认声明' }],
    })
    const paramsGroup = buildVariableGroups(draft, 'target', []).find((group) => group.id === 'params')
    expect(paramsGroup?.options.map((option) => option.ref)).toEqual(['params', 'params.only_declared'])
    expect(paramsGroup?.options[1]).toMatchObject({ hasDefault: false, type: 'json', required: true })
  })
})

describe('RunModal 敏感值掩码与省略提交', () => {
  const defs: JobVariableDef[] = [
    { key: 'api_key', type: 'string', required: true, secret: true },
    { key: 'secret_json', type: 'json', secret: true },
    { key: 'region', type: 'string' },
    { key: 'token_absent', type: 'string', secret: true },
  ]

  it('maskSecretParams 只替换存在的敏感 key 为 ***，不添加缺失 key、不修改原对象', () => {
    const initial = {
      api_key: 'plain-key',
      region: 'east',
      secret_json: { token: 'nested-secret' },
      ordinary: 'visible',
    }
    const masked = maskSecretParams(initial, defs)
    expect(masked).toEqual({
      api_key: '***',
      region: 'east',
      secret_json: '***',
      ordinary: 'visible',
    })
    expect(masked).not.toHaveProperty('token_absent')
    expect(JSON.stringify(masked)).not.toContain('plain-key')
    expect(JSON.stringify(masked)).not.toContain('nested-secret')
    expect(initial.api_key).toBe('plain-key')
    expect(initial.secret_json).toEqual({ token: 'nested-secret' })
    expect(secretVariableKeys(defs)).toEqual(['api_key', 'secret_json', 'token_absent'])
    expect(maskSecretParams({ api_key: '' }, defs)).toEqual({ api_key: '***' })
  })

  it('submitParamsWithSecretMask：未改的 *** 省略；手动改值按原值提交；非敏感变量即使为 *** 也保留', () => {
    const initial = { api_key: 'plain-key', region: 'east', secret_json: { token: 'nested-secret' } }
    const masked = maskSecretParams(initial, defs)
    // 未修改：敏感 key 全部省略，提交给后端由 defaultParams 生效
    expect(submitParamsWithSecretMask(masked, defs)).toEqual({ region: 'east' })
    // 手动输入新值（字符串 / 数字等）按原值提交
    expect(submitParamsWithSecretMask({ ...masked, api_key: 'new-key' }, defs)).toEqual({
      region: 'east',
      api_key: 'new-key',
    })
    expect(submitParamsWithSecretMask({ ...masked, api_key: '' }, defs)).toEqual({
      region: 'east',
      api_key: '',
    })
    expect(submitParamsWithSecretMask({ ...masked, api_key: 12345 }, defs)).toEqual({
      region: 'east',
      api_key: 12345,
    })
    // 手动删除敏感 key 也视为省略
    const { api_key: _removed, ...withoutApiKey } = masked
    expect(submitParamsWithSecretMask(withoutApiKey, defs)).toEqual({ region: 'east' })
    // 非敏感变量的字面量 *** 不应被吞掉
    expect(submitParamsWithSecretMask({ api_key: '***', region: '***' }, defs)).toEqual({ region: '***' })
    expect(submitParamsWithSecretMask(masked, undefined)).toEqual(masked)
  })
})

describe('mock 作业变量支持：草稿持久化、validate 与 startRun 基础校验/掩码', () => {
  const defs: JobVariableDef[] = [
    { key: 'api_key', type: 'string', required: true, secret: true, description: '接口密钥' },
    { key: 'threshold', type: 'number', required: false, secret: false },
    { key: 'legacy_cfg', type: 'json', required: false, secret: false },
    { key: 'runtime_note', type: 'string', required: true, secret: false },
  ]

  it('保存/读取 draft 保留 variableDefs 与嵌套 defaultParams；validate 报告冲突/重复/非法默认值；startRun 校验必填与类型并掩码敏感值', () => {
    const original = getMockJobDetailForTesting('webhook-sync').draft
    try {
      const saved = updateMockJobDraftForTesting('webhook-sync', {
        defaultParams: {
          api_key: 'plain-secret',
          threshold: 3,
          legacy_cfg: { nested: [1, 2] },
          untouched_legacy: { keep: true },
        },
        variableDefs: defs,
      })
      expect(saved.draft.defaultParams).toEqual({
        api_key: 'plain-secret',
        threshold: 3,
        legacy_cfg: { nested: [1, 2] },
        untouched_legacy: { keep: true },
      })
      expect(saved.draft.variableDefs?.map((def) => def.key)).toEqual([
        'api_key',
        'threshold',
        'legacy_cfg',
        'runtime_note',
      ])
      // 合法草稿（required 可无默认）不产生变量错误
      expect(validateMockJobForTesting('webhook-sync').filter((issue) => issue.field?.startsWith('variableDefs') || issue.field?.startsWith('defaultParams.'))).toEqual([])

      const issues = validateMockJobForTesting('webhook-sync', {
        defaultParams: {
          api_key: 'x',
          threshold: 'not-a-number',
          cfg_bad: 'text',
          duplicate_ok: 1,
        },
        variableDefs: [
          { key: 'api_key', type: 'string', required: true, secret: true },
          { key: 'bad-key', type: 'string' },
          { key: 'api_key', type: 'number' },
          { key: 'date', type: 'string' },
          { key: 'threshold', type: 'number' },
          { key: 'cfg_bad', type: 'boolean' },
          { key: original.graph.nodes[0]!.nodeKey, type: 'string' },
        ],
      })
      const byCode = (code: string) => issues.filter((issue) => issue.code === code)
      expect(byCode('invalid_variable_key')).toHaveLength(1)
      expect(byCode('duplicate_variable_key')).toHaveLength(1)
      expect(byCode('reserved_variable_key').map((issue) => issue.field)).toEqual([
        'variableDefs[3].key',
        'variableDefs[6].key',
      ])
      expect(byCode('invalid_variable_default').map((issue) => issue.field)).toEqual([
        'defaultParams.api_key',
        'defaultParams.threshold',
        'defaultParams.cfg_bad',
      ])

      // startRun（test 模式）：缺少必填 runtime_note → 422 variable_validation_failed
      expect(() => startMockRunForTesting('webhook-sync')).toThrow(/runtime_note/)
      let error: unknown
      try {
        startMockRunForTesting('webhook-sync')
      } catch (err) {
        error = err
      }
      expect(error).toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'runtime_note', reason: 'missing' }] },
      })

      // 类型不匹配 → 422
      expect(() =>
        startMockRunForTesting('webhook-sync', { params: { runtime_note: 'x', threshold: '3' } }),
      ).toThrow(/threshold/)

      // 合法运行：defaultParams 合并（包括未声明旧参数与嵌套 JSON），敏感值在 RunDetail 中掩码为 ***
      const run = startMockRunForTesting('webhook-sync', {
        mode: 'test',
        params: { runtime_note: 'hello' },
      })
      expect(run.triggerType).toBe('manual_test')
      expect(run.params).toMatchObject({
        api_key: '***',
        threshold: 3,
        legacy_cfg: { nested: [1, 2] },
        untouched_legacy: { keep: true },
        runtime_note: 'hello',
      })
      expect(JSON.stringify(run.params)).not.toContain('plain-secret')

      // 显式传入新密钥时也只在详情响应中显示 ***；未传 api_key 时沿用默认值（上面已验证）
      const overrideRun = startMockRunForTesting('webhook-sync', {
        mode: 'test',
        params: { runtime_note: 'hello', api_key: 'override-secret', threshold: 8 },
      })
      expect(overrideRun.params).toMatchObject({ api_key: '***', threshold: 8, runtime_note: 'hello' })
      expect(JSON.stringify(overrideRun.params)).not.toContain('override-secret')
    } finally {
      updateMockJobDraftForTesting('webhook-sync', original)
    }
  })
})

describe('Web UI 接线（JobSettingsForm / RunModal / JobEditorPage）', () => {
  const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

  it('JobSettingsForm 提供作业变量行式控件、旧参数兼容标记与 secret 密码框，并接入表单非法校验', () => {
    const settings = read('../src/pages/editor/JobSettingsForm.tsx')
    expect(settings).toContain('作业变量')
    expect(settings).toContain('settings-add-variable')
    expect(settings).toContain('settings-variable-row-${index}')
    expect(settings).toContain('settings-variable-key-${index}')
    expect(settings).toContain('settings-variable-type-${index}')
    expect(settings).toContain('settings-variable-default-${index}')
    expect(settings).toContain('settings-variable-no-default-${index}')
    expect(settings).toContain('settings-variable-required-${index}')
    expect(settings).toContain('settings-variable-secret-${index}')
    expect(settings).toContain('settings-variable-description-${index}')
    expect(settings).toContain('settings-variable-remove-${index}')
    expect(settings).toContain('不设默认值')
    expect(settings).toContain('旧参数')
    expect(settings).toContain('Input.Password')
    expect(settings).toContain("reportInvalid('jobVariables'")
    expect(settings).not.toContain('运行参数（高级）')
  })

  it('JobEditorPage 保留 variableDefs 并传递敏感定义；RunModal 使用掩码/省略提交', () => {
    const editor = read('../src/pages/JobEditorPage.tsx')
    expect(editor).toContain('variableDefs: []')
    expect(editor).toContain('withJobVariableDefaults')
    expect(editor).toContain('initialVariableDefs={draft.variableDefs}')
    expect(editor).toContain("'variableDefs'")
    const runModal = read('../src/components/RunModal.tsx')
    expect(runModal).toContain('maskSecretParams')
    expect(runModal).toContain('submitParamsWithSecretMask')
    expect(runModal).toContain('initialVariableDefs')
    expect(runModal).toContain('run-secret-mask-hint')
    expect(runModal).toContain('***')
  })
})
