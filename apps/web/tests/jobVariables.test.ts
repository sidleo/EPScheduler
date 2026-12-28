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
  findSecretRefOverrides,
  inferVariableType,
  isValidVariableKey,
  maskSecretParams,
  newVariableRow,
  prepareRunParamsForDisplay,
  secretRefFormatError,
  secretRefVariableKeys,
  secretVariableKeys,
  serializeJobVariables,
  stripSecretRefParams,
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
    schedules: [{ kind: 'manual', timezone: 'Asia/Shanghai' }],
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
  { key: 'api_key', type: 'string', required: true, secret: true, secretRef: 'account_token', description: '接口密钥' },
  { key: 'threshold', type: 'number', required: false, secret: false },
  { key: 'enabled', type: 'boolean', required: false, secret: false },
  { key: 'config', type: 'json', required: false, secret: false, description: '复杂配置' },
  { key: 'runtime_only', type: 'number', required: true, secret: false },
]

const SOURCE_DEFAULTS: Record<string, unknown> = {
  threshold: 12.5,
  enabled: true,
  config: { nested: { list: [1, 2, { a: 'b' }] } },
  legacy: 'keep',
  legacy_config: { arr: [1, 2] },
  legacy_raw: { x: 1 },
}

describe('作业变量行模型：旧 defaultParams 兼容、secretRef 与序列化', () => {
  it('buildVariableRows：variableDefs 优先（secretRef 即敏感、无默认值），旧 defaultParams 追加并按值推断类型', () => {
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
      secretRef: 'account_token',
      description: '接口密钥',
      hasDefault: false,
      value: undefined,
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
      secret: false,
      secretRef: '',
      hasDefault: false,
      value: undefined,
      declared: true,
    })
    expect(rows[5]).toMatchObject({
      key: 'legacy',
      type: 'string',
      required: false,
      secret: false,
      secretRef: '',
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

    // 旧 secret:true 无 secretRef 不再静默兼容：保留 secret 标记并给出空 secretRef 供校验/填写
    const legacySecret = buildVariableRows(
      baseDraft({
        defaultParams: { old_secret: 'plain', threshold: 1 },
        variableDefs: [{ key: 'old_secret', type: 'string', secret: true }],
      }),
    )
    expect(legacySecret[0]).toMatchObject({ secret: true, secretRef: '', hasDefault: true, value: 'plain' })

    // secretRef 若与 defaultParams 同时存在（非法草稿）也要保留 hasDefault 供校验报错/清理
    const conflicting = buildVariableRows(
      baseDraft({
        defaultParams: { api_key: 'plain' },
        variableDefs: [{ key: 'api_key', type: 'string', secretRef: 'account_token' }],
      }),
    )
    expect(conflicting[0]).toMatchObject({ secret: true, secretRef: 'account_token', hasDefault: true, value: 'plain' })
  })

  it('类型推断/默认值与 key 校验；secretRef 规则、纯敏感阻止、默认值类型与保留名提示', () => {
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
    expect(secretRefFormatError('account_token')).toBeNull()
    expect(secretRefFormatError('secret://account_token')).toBeNull()
    expect(secretRefFormatError('')).toContain('不能为空')
    expect(secretRefFormatError('bad ref')).toContain('空白')
    expect(secretRefFormatError('a\u0001b')).toContain('控制字符')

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
      { ...newVariableRow(), key: 'legacy-key', type: 'string', value: 'x', declared: false },
      // secretRef 校验
      { ...newVariableRow(), key: 'no_ref', secret: true, hasDefault: false, value: undefined },
      { ...newVariableRow(), key: 'bad_ref', secret: true, secretRef: 'bad ref', hasDefault: false, value: undefined },
      { ...newVariableRow(), key: 'non_string_ref', type: 'number', secret: true, secretRef: 'account_token', hasDefault: false, value: undefined },
      { ...newVariableRow(), key: 'ref_with_default', type: 'string', secret: true, secretRef: 'account_token', hasDefault: true, value: 'plain' },
      { ...newVariableRow(), key: 'good_ref', type: 'string', secret: true, secretRef: 'secret://account_token', hasDefault: false, value: undefined, required: true },
    ]
    const errors = validateVariableRows(rows, { reservedKeys: ['node_a'] })
    expect(errors[0]?.key).toContain('不能为空')
    expect(errors[1]?.key).toContain('字母或下划线')
    expect(errors[2]?.key).toContain('重复')
    expect(errors[3]?.key).toContain('重复')
    expect(errors[4]?.key).toContain('内置变量')
    expect(errors[5]?.key).toContain('节点键')
    expect(errors[6]?.value).toContain('数字')
    expect(errors[7]).toBeUndefined() // required 允许无默认
    expect(errors[8]).toBeUndefined()
    expect(errors[9]).toBeUndefined() // 旧 defaultParams key 兼容
    expect(errors[10]?.secretRef).toContain('必须填写密钥引用')
    expect(errors[11]?.secretRef).toContain('空白')
    expect(errors[12]?.secretRef).toContain('字符串')
    expect(errors[13]?.secretRef).toBeUndefined()
    expect(errors[13]?.value).toContain('不能设置默认值')
    expect(errors[14]).toBeUndefined() // secretRef 变量允许 required 但无默认值（值来自密钥引用）
  })

  it('serializeJobVariables：secretRef 元数据、禁止写敏感默认值、未设默认省略、空说明省略、嵌套 JSON 与未编辑旧参数不丢失', () => {
    const rows = buildVariableRows(
      baseDraft({ defaultParams: SOURCE_DEFAULTS, variableDefs: SOURCE_DEFS }),
    )
    const edited = rows
      .map((row) => {
        if (row.key === 'threshold') return { ...row, value: 99, declared: true }
        if (row.key === 'legacy') {
          return { ...row, key: 'legacy_renamed', description: '旧参数已编辑', declared: true }
        }
        if (row.key === 'legacy_config') return null // 删除旧参数
        return row
      })
      .filter((row): row is JobVariableRow => row !== null)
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
        hasDefault: false,
        value: undefined,
        description: '运行时数字',
      },
      {
        ...newVariableRow(),
        key: 'ref_new',
        type: 'string',
        required: true,
        secret: true,
        secretRef: 'secret://ref_new',
        hasDefault: false,
        value: undefined,
        description: '密钥',
      },
    ]
    const serialized = serializeJobVariables(next)
    expect(serialized.defaultParams).toEqual({
      threshold: 99,
      enabled: true,
      config: { nested: { list: [1, 2, { a: 'b' }] } },
      legacy_renamed: 'keep',
      legacy_raw: { x: 1 },
      nested_new: { a: [1, { b: true }] },
    })
    expect('api_key' in serialized.defaultParams).toBe(false)
    expect('legacy_config' in serialized.defaultParams).toBe(false)
    expect('runtime_only' in serialized.defaultParams).toBe(false)
    expect('no_default' in serialized.defaultParams).toBe(false)
    expect('ref_new' in serialized.defaultParams).toBe(false)
    expect(serialized.variableDefs.some((def) => def.key === 'legacy_raw')).toBe(false)
    expect(serialized.variableDefs).toEqual(
      expect.arrayContaining([
        { key: 'api_key', type: 'string', required: true, secret: true, secretRef: 'account_token', description: '接口密钥' },
        { key: 'threshold', type: 'number', required: false, secret: false },
        { key: 'runtime_only', type: 'number', required: true, secret: false },
        { key: 'legacy_renamed', type: 'string', required: false, secret: false, description: '旧参数已编辑' },
        { key: 'nested_new', type: 'json', required: false, secret: false },
        { key: 'no_default', type: 'number', required: true, secret: false, description: '运行时数字' },
        { key: 'ref_new', type: 'string', required: true, secret: true, secretRef: 'secret://ref_new', description: '密钥' },
      ]),
    )
    expect(serialized.variableDefs.find((def) => def.key === 'nested_new')).not.toHaveProperty('description')
    expect(serialized.variableDefs.find((def) => def.key === 'api_key')).toMatchObject({
      secret: true,
      secretRef: 'account_token',
    })
    expect(serializeJobVariables([{ ...newVariableRow(), key: '' }])).toEqual({
      defaultParams: {},
      variableDefs: [],
    })

    // 旧敏感/密钥引用草稿里残留的明文默认值：即使用户只是编辑了其他变量，序列化也绝不写回 defaultParams
    const withLegacyPlain = buildVariableRows(
      baseDraft({
        defaultParams: { api_key: 'old-plain', legacy_secret: 'plain2', ok: 'v' },
        variableDefs: [
          { key: 'api_key', type: 'string', secretRef: 'account_token' },
          { key: 'legacy_secret', type: 'string', secret: true },
        ],
      }),
    )
    const cleaned = serializeJobVariables(withLegacyPlain)
    expect(cleaned.defaultParams).toEqual({ ok: 'v' })
    expect(cleaned.variableDefs).toEqual(
      expect.arrayContaining([
        { key: 'api_key', type: 'string', required: false, secret: true, secretRef: 'account_token' },
        { key: 'legacy_secret', type: 'string', required: false, secret: true },
      ]),
    )

    // 再次从草稿恢复：嵌套值与元数据保持
    const restored = buildVariableRows(
      baseDraft({ defaultParams: serialized.defaultParams, variableDefs: serialized.variableDefs }),
    )
    expect(restored.find((row) => row.key === 'nested_new')).toMatchObject({
      type: 'json',
      value: { a: [1, { b: true }] },
    })
    expect(restored.find((row) => row.key === 'no_default')).toMatchObject({ hasDefault: false, required: true })
    expect(restored.find((row) => row.key === 'api_key')).toMatchObject({
      secret: true,
      secretRef: 'account_token',
      hasDefault: false,
    })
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

describe('变量选择器：secretRef 标“密钥引用”并展示引用名，不泄露值/默认值', () => {
  it('buildVariableGroups 的 params 组包含 secretRef 声明与无默认声明，敏感项不回显默认值', () => {
    const draft = baseDraft({
      defaultParams: {
        // 即使旧草稿残留了明文默认值，敏感项也不得携带到选择器选项
        api_key: 'top-secret-value',
        legacy_text: 'plain',
        legacy_config: { a: [1, 2] },
      },
      variableDefs: [
        { key: 'api_key', type: 'string', required: true, secret: true, secretRef: 'account_token', description: '接口密钥' },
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
      secretRef: 'account_token',
      hasDefault: false,
      description: '接口密钥',
    })
    expect(secretOption.hint).toContain('密钥引用：account_token')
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
    expect(legacyConfig.hint).toContain('"a":[1,2]')

    // 插入语法不变
    expect(insertTemplateAtCursor('x', { start: 1, end: 1 }, 'params.runtime_only').value).toBe(
      'x${params.runtime_only}',
    )
    expect(insertTemplateAtCursor('x', { start: 1, end: 1 }, 'runtime_only').value).toBe('x${runtime_only}')
  })

  it('旧 secret:true 无 secretRef 项仍标敏感但不展示默认值/明文；仅声明无默认的变量也出现', () => {
    const draft = baseDraft({
      defaultParams: { old_secret: 'do-not-show' },
      variableDefs: [
        { key: 'old_secret', type: 'string', secret: true },
        { key: 'only_declared', type: 'json', required: true, secret: false, description: '无默认声明' },
      ],
    })
    const paramsGroup = buildVariableGroups(draft, 'target', []).find((group) => group.id === 'params')!
    expect(paramsGroup.options.map((option) => option.ref)).toEqual([
      'params',
      'params.old_secret',
      'params.only_declared',
    ])
    expect(paramsGroup.options[1]).toMatchObject({ secret: true, hasDefault: false })
    expect(paramsGroup.options[1]!.secretRef).toBeUndefined()
    expect(JSON.stringify(paramsGroup)).not.toContain('do-not-show')
    expect(paramsGroup.options[2]).toMatchObject({ hasDefault: false, type: 'json', required: true })
  })
})

describe('RunModal 敏感变量处理：secretRef 不回显/不可覆盖，旧 secret 掩码兼容', () => {
  const defs: JobVariableDef[] = [
    { key: 'api_key', type: 'string', required: true, secret: true, secretRef: 'account_token' },
    { key: 'secret_json', type: 'string', secret: true, secretRef: 'secret://nested_token' },
    { key: 'legacy_secret', type: 'string', secret: true },
    { key: 'region', type: 'string' },
    { key: 'token_absent', type: 'string', secretRef: 'absent_token' },
  ]

  it('secretRefVariableKeys/secretVariableKeys/格式校验', () => {
    expect(secretRefVariableKeys(defs)).toEqual(['api_key', 'secret_json', 'token_absent'])
    expect(secretVariableKeys(defs)).toEqual(['api_key', 'secret_json', 'legacy_secret', 'token_absent'])
    expect(secretRefVariableKeys(undefined)).toEqual([])
    expect(secretVariableKeys(null)).toEqual([])
  })

  it('prepareRunParamsForDisplay：secretRef 变量完全不显示；旧 secret 用 *** 掩码；不修改原对象', () => {
    const initial = {
      api_key: 'plain-key',
      secret_json: 'plain-json',
      legacy_secret: 'old-secret',
      region: 'east',
      ordinary: 'visible',
    }
    const displayed = prepareRunParamsForDisplay(initial, defs)
    expect(displayed).toEqual({
      legacy_secret: '***',
      region: 'east',
      ordinary: 'visible',
    })
    expect(displayed).not.toHaveProperty('api_key')
    expect(displayed).not.toHaveProperty('secret_json')
    expect(JSON.stringify(displayed)).not.toContain('plain-key')
    expect(JSON.stringify(displayed)).not.toContain('old-secret')
    expect(initial.api_key).toBe('plain-key')
    expect(stripSecretRefParams(initial, defs)).toEqual({
      legacy_secret: 'old-secret',
      region: 'east',
      ordinary: 'visible',
    })
    // 运行详情/记录掩码（mock/后端）：secretRef 与旧 secret 存在时均显示 ***
    expect(maskSecretParams(initial, defs)).toEqual({
      api_key: '***',
      secret_json: '***',
      legacy_secret: '***',
      region: 'east',
      ordinary: 'visible',
    })
  })

  it('findSecretRefOverrides / submitParamsWithSecretMask：secretRef 同名 key 一律不提交并由弹窗拦截；旧 secret 未改仍省略', () => {
    expect(findSecretRefOverrides({ region: 'east' }, defs)).toEqual([])
    expect(findSecretRefOverrides({ api_key: '***', region: 'east' }, defs)).toEqual(['api_key'])
    expect(findSecretRefOverrides({ api_key: 'new', secret_json: 'x', token_absent: '' }, defs)).toEqual([
      'api_key',
      'secret_json',
      'token_absent',
    ])
    expect(findSecretRefOverrides({ legacy_secret: 'anything' }, defs)).toEqual([])

    const params = {
      api_key: 'plain', // 即使调用方错误传入也不提交
      secret_json: '***',
      legacy_secret: '***',
      region: 'east',
    }
    expect(submitParamsWithSecretMask(params, defs)).toEqual({ region: 'east' })
    expect(submitParamsWithSecretMask({ ...params, legacy_secret: 'new-legacy' }, defs)).toEqual({
      region: 'east',
      legacy_secret: 'new-legacy',
    })
    // 非敏感变量的字面量 *** 不应被吞掉
    expect(submitParamsWithSecretMask({ api_key: '***', region: '***' }, defs)).toEqual({ region: '***' })
    expect(submitParamsWithSecretMask(params, undefined)).toEqual({
      api_key: 'plain',
      secret_json: '***',
      legacy_secret: '***',
      region: 'east',
    })
  })
})

describe('mock 作业变量 secretRef：草稿归一化、validate 与 startRun 运行时校验/掩码', () => {
  const defs: JobVariableDef[] = [
    { key: 'api_key', type: 'string', required: true, secret: true, secretRef: 'account_token', description: '接口密钥' },
    { key: 'threshold', type: 'number', required: false, secret: false },
    { key: 'legacy_cfg', type: 'json', required: false, secret: false },
    { key: 'runtime_note', type: 'string', required: true, secret: false },
  ]

  it('保存/读取 draft 保留 secretRef；validate 对齐 issue codes；startRun 校验缺失/覆盖/类型/不可用并掩码', () => {
    const original = getMockJobDetailForTesting('webhook-sync').draft
    try {
      const saved = updateMockJobDraftForTesting('webhook-sync', {
        defaultParams: {
          threshold: 3,
          legacy_cfg: { nested: [1, 2] },
          untouched_legacy: { keep: true },
        },
        variableDefs: defs,
      })
      expect(saved.draft.defaultParams).toEqual({
        threshold: 3,
        legacy_cfg: { nested: [1, 2] },
        untouched_legacy: { keep: true },
      })
      expect(saved.draft.variableDefs?.map((def) => `${def.key}:${def.secret}:${def.secretRef ?? ''}`)).toEqual([
        'api_key:true:account_token',
        'threshold:false:',
        'legacy_cfg:false:',
        'runtime_note:false:',
      ])
      expect('api_key' in saved.draft.defaultParams).toBe(false)
      // 合法草稿（secretRef 无默认；required 可无默认）不产生变量错误
      expect(
        validateMockJobForTesting('webhook-sync').filter(
          (issue) => issue.field?.startsWith('variableDefs') || issue.field?.startsWith('defaultParams.'),
        ),
      ).toEqual([])

      // validate 规则：旧 secret 无 ref、secretRef 空白/非法类型、密钥变量带默认值、重复与保留名
      const issues = validateMockJobForTesting('webhook-sync', {
        defaultParams: {
          api_key: 'plain',
          num_ref: 1,
          bad_ref_default: 'x',
          threshold: 'not-a-number',
          cfg_bad: 'text',
        },
        variableDefs: [
          { key: 'api_key', type: 'string', secret: true, secretRef: 'account_token' },
          { key: 'old_secret', type: 'string', secret: true },
          { key: 'bad_ref', type: 'string', secretRef: 'bad ref' },
          { key: 'empty_ref', type: 'string', secretRef: '' },
          { key: 'num_ref', type: 'number', secretRef: 'num_token' },
          { key: 'bad_ref_default', type: 'string', secretRef: 'default_token' },
          { key: 'bad-key', type: 'string' },
          { key: 'date', type: 'string' },
          { key: 'dup', type: 'string' },
          { key: 'dup', type: 'string' },
          { key: 'threshold', type: 'number' },
          { key: 'cfg_bad', type: 'boolean' },
          { key: original.graph.nodes[0]!.nodeKey, type: 'string' },
        ],
      })
      const byCode = (code: string) => issues.filter((issue) => issue.code === code)
      expect(byCode('secret_variable_default_not_allowed').map((issue) => issue.field)).toEqual([
        'defaultParams.api_key',
        'defaultParams.num_ref',
        'defaultParams.bad_ref_default',
      ])
      expect(byCode('missing_variable_secret_ref').map((issue) => issue.field)).toEqual([
        'variableDefs[1].secretRef',
      ])
      expect(byCode('invalid_variable_secret_ref').map((issue) => issue.field)).toEqual([
        'variableDefs[2].secretRef',
        'variableDefs[3].secretRef',
        'variableDefs[4].secretRef',
      ])
      expect(byCode('invalid_variable_key')).toHaveLength(1)
      expect(byCode('duplicate_variable_key')).toHaveLength(1)
      expect(byCode('reserved_variable_key').map((issue) => issue.field)).toEqual([
        'variableDefs[7].key',
        'variableDefs[12].key',
      ])
      expect(byCode('invalid_variable_default').map((issue) => issue.field)).toEqual([
        'defaultParams.threshold',
        'defaultParams.cfg_bad',
      ])

      // startRun（test 模式）：缺少必填 runtime_note → 422 missing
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
      expect(String((error as Error).message)).toContain('runtime_note')

      // 同名 secretRef key 出现在用户 params（即使 *** 或 secret://...）→ override_not_allowed
      for (const value of ['plain', '***', 'secret://account_token']) {
        let overrideError: unknown
        try {
          startMockRunForTesting('webhook-sync', {
            params: { runtime_note: 'x', api_key: value },
          })
        } catch (err) {
          overrideError = err
        }
        expect(overrideError).toMatchObject({
          status: 422,
          code: 'variable_validation_failed',
          details: { variables: [{ key: 'api_key', reason: 'override_not_allowed' }] },
        })
      }

      // 类型不匹配 → invalid_type
      expect(() =>
        startMockRunForTesting('webhook-sync', { params: { runtime_note: 'x', threshold: '3' } }),
      ).toThrow(/threshold/)

      // 合法运行：secretRef 变量不需要传，运行响应中显示 ***；普通变量/默认值/嵌套 JSON 正常
      const run = startMockRunForTesting('webhook-sync', {
        mode: 'test',
        params: { runtime_note: 'hello' },
      })
      expect(run.triggerType).toBe('manual_test')
      expect(run.rerunOf).toBeNull()
      expect(run.nodes.every((node) => node.reused === false && node.reusedFromRunSeq === null)).toBe(true)
      expect(run.params).toMatchObject({
        api_key: '***',
        threshold: 3,
        legacy_cfg: { nested: [1, 2] },
        untouched_legacy: { keep: true },
        runtime_note: 'hello',
      })
      expect(JSON.stringify(run.params)).not.toContain('account_token')
      expect(JSON.stringify(run.params)).not.toContain('plain')

      // 密钥引用不可用 → secret_unavailable
      updateMockJobDraftForTesting('webhook-sync', {
        variableDefs: defs.map((def) =>
          def.key === 'api_key' ? { ...def, secretRef: 'missing_account_token' } : def,
        ),
      })
      let unavailableError: unknown
      try {
        startMockRunForTesting('webhook-sync', { mode: 'test', params: { runtime_note: 'x' } })
      } catch (err) {
        unavailableError = err
      }
      expect(unavailableError).toMatchObject({
        status: 422,
        code: 'variable_validation_failed',
        details: { variables: [{ key: 'api_key', reason: 'secret_unavailable' }] },
      })
    } finally {
      updateMockJobDraftForTesting('webhook-sync', original)
    }
  })
})

describe('Web UI 接线（JobSettingsForm / RunModal / JobEditorPage / RunDetailPage / RunDag）', () => {
  const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

  it('JobSettingsForm 使用 secretRef 输入与密钥引用说明，不再有明文敏感默认值/密码框/旧敏感开关', () => {
    const settings = read('../src/features/job-editor/JobSettingsForm.tsx')
    expect(settings).toContain('作业变量')
    expect(settings).toContain('settings-add-variable')
    expect(settings).toContain('settings-variable-row-${index}')
    expect(settings).toContain('settings-variable-key-${index}')
    expect(settings).toContain('settings-variable-type-${index}')
    expect(settings).toContain('settings-variable-default-${index}')
    expect(settings).toContain('settings-variable-no-default-${index}')
    expect(settings).toContain('settings-variable-required-${index}')
    expect(settings).toContain('settings-variable-secret-ref-${index}')
    expect(settings).toContain('settings-variable-secret-ref-error-${index}')
    expect(settings).toContain('settings-variable-secret-hint-${index}')
    expect(settings).toContain('settings-variable-clear-secret-${index}')
    expect(settings).toContain('settings-variable-clear-secret-default-${index}')
    expect(settings).toContain('settings-variable-description-${index}')
    expect(settings).toContain('settings-variable-remove-${index}')
    expect(settings).toContain('密钥引用（secretRef）')
    expect(settings).toContain('服务端 secrets')
    expect(settings).toContain('不设默认值')
    expect(settings).toContain('旧参数')
    expect(settings).toContain('handleSecretRefChange')
    expect(settings).toContain("reportInvalid('jobVariables'")
    expect(settings).not.toContain('Input.Password')
    expect(settings).not.toContain('敏感（运行弹窗掩码显示）')
    expect(settings).not.toContain('运行参数（高级）')
  })

  it('JobEditorPage 保留 variableDefs 并传递定义；RunModal 使用 secretRef 不回显/不覆盖逻辑', () => {
    const editor = read('../src/pages/JobEditorPage.tsx')
    expect(editor).toContain('variableDefs: []')
    expect(editor).toContain('withJobVariableDefaults')
    expect(editor).toContain('initialVariableDefs={draft.variableDefs}')
    expect(editor).toContain("'variableDefs'")
    const runModal = read('../src/components/RunModal.tsx')
    expect(runModal).toContain('prepareRunParamsForDisplay')
    expect(runModal).toContain('submitParamsWithSecretMask')
    expect(runModal).toContain('secretRefVariableKeys')
    expect(runModal).toContain('findSecretRefOverrides')
    expect(runModal).toContain('initialVariableDefs')
    expect(runModal).toContain('run-secret-ref-hint')
    expect(runModal).toContain('run-secret-ref-error')
  })

  it('显式 artifacts/rerun 复用 UI 接线：RunDetailPage/RunDag/artifacts/rerun 无硬编码业务字段或参数', () => {
    const detail = read('../src/pages/RunDetailPage.tsx')
    expect(detail).toContain('extractRunArtifacts')
    expect(detail).toContain('formatArtifactRerunParams')
    expect(detail).toContain('artifact.rerun')
    expect(detail).toContain('run-reused-notice')
    expect(detail).toContain('run-node-reused-')
    expect(detail).toContain('run-rerun-of-link')
    expect(detail).toContain('reusedNodeLabel')
    expect(detail).not.toContain('force_resend')
    expect(detail).not.toContain('rerunNodeKey')
    expect(detail).not.toContain('ARTIFACT_RERUN_PARAMS_TEXT')
    const dag = read('../src/features/runs/RunDag.tsx')
    expect(dag).toContain('reusedNodeLabel')
    expect(dag).toContain('run-node__reused')
    const artifactsSrc = read('../src/utils/artifacts.ts')
    expect(artifactsSrc).not.toContain('report_url')
    expect(artifactsSrc).not.toContain('portal_report_url')
    expect(artifactsSrc).not.toContain('rerunNodeKey')
    const rerunSrc = read('../src/utils/rerun.ts')
    expect(rerunSrc).not.toContain('force_resend')
    expect(rerunSrc).toContain('artifact.rerun.params')
    const backfillSrc = read('../src/pages/BatchRunsPage.tsx')
    expect(backfillSrc).not.toContain('force_resend')
  })
})
