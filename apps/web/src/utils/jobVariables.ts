import type { JobDraft, JobVariableDef, JobVariableType } from '../api/types'

export const VARIABLE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 与运行时保留的内置变量/命名空间冲突的变量名（服务端会报 reserved_variable_key）。 */
export const BUILTIN_VARIABLE_NAMES: readonly string[] = [
  'date',
  'sdate',
  'yesterday',
  'edate',
  'today_dash',
  'yyyymm',
  'yyyy',
  'mm',
  'dd',
  'now',
  'ts',
  'job_code',
  'run_seq',
  'trigger_type',
]

export const RESERVED_VARIABLE_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_VARIABLE_NAMES,
  'params',
  'run',
  '_eps',
])

export const VARIABLE_TYPE_LABEL: Record<JobVariableType, string> = {
  string: '字符串',
  number: '数字',
  boolean: '布尔',
  json: 'JSON',
}

export const VARIABLE_TYPE_OPTIONS: Array<{ value: JobVariableType; label: string }> = [
  { value: 'string', label: '字符串' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '布尔' },
  { value: 'json', label: 'JSON' },
]

export function isValidVariableKey(key: string): boolean {
  return VARIABLE_KEY_PATTERN.test(key)
}

/** 旧 defaultParams 无 def 时按值推断类型；对象/数组/null 归为 JSON。 */
export function inferVariableType(value: unknown): JobVariableType {
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return 'json'
}

export function defaultValueForType(type: JobVariableType): unknown {
  switch (type) {
    case 'string':
      return ''
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'json':
    default:
      return null
  }
}

/** 运行时类型校验：number 必须有限、boolean/string 严格匹配、json 接受任意 JSON 值（含 null）。 */
export function isValueOfVariableType(type: JobVariableType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'json':
    default:
      return value !== undefined
  }
}

export interface JobVariableRow {
  key: string
  type: JobVariableType
  required: boolean
  secret: boolean
  /** 密钥引用（空字符串表示不使用密钥引用）；非空时即为敏感变量且不能设默认值 */
  secretRef: string
  description: string
  /** 是否设置默认值（false 时不写入 defaultParams） */
  hasDefault: boolean
  /** 默认值；hasDefault=false 时为 undefined */
  value: unknown
  /** 是否已有/将写入 variableDefs 元数据（旧 defaultParams 未编辑时为 false） */
  declared: boolean
}

export interface VariableRowError {
  key?: string
  value?: string
  secretRef?: string
}

export interface VariableValidationOptions {
  /** 保留名（内置变量/params/run/_eps + 当前图中节点键） */
  reservedKeys?: Iterable<string>
}

function cloneVariableValue(value: unknown): unknown {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') return value
  try {
    return JSON.parse(JSON.stringify(value)) as unknown
  } catch {
    return value
  }
}

export function isJobVariableType(value: unknown): value is JobVariableType {
  return value === 'string' || value === 'number' || value === 'boolean' || value === 'json'
}

/**
 * 由草稿推导变量行：
 * - variableDefs 中的条目按声明顺序优先展示（允许声明但无默认值）；
 * - defaultParams 中未声明的旧 key 追加在后，按值推断类型，标记 declared=false；
 * - 未识别的/嵌套的旧值原样保留在行 value 中（json 保留对象/数组）。
 */
export function buildVariableRows(draft: Pick<JobDraft, 'defaultParams' | 'variableDefs'>): JobVariableRow[] {
  const defaults = draft.defaultParams && typeof draft.defaultParams === 'object' ? draft.defaultParams : {}
  const defs = Array.isArray(draft.variableDefs) ? draft.variableDefs : []
  const declaredKeys = new Set<string>()
  const rows: JobVariableRow[] = []
  for (const raw of defs) {
    if (!raw || typeof raw !== 'object') continue
    const def = raw as Partial<JobVariableDef>
    const key = typeof def.key === 'string' ? def.key : ''
    if (key) declaredKeys.add(key)
    const hasDefault = Object.prototype.hasOwnProperty.call(defaults, key) && defaults[key] !== undefined
    const value = hasDefault ? defaults[key] : undefined
    const type: JobVariableType = isJobVariableType(def.type) ? def.type : hasDefault ? inferVariableType(value) : 'string'
    const secretRef = typeof def.secretRef === 'string' ? def.secretRef : ''
    const secret = Boolean(def.secret) || secretRef !== ''
    rows.push({
      key,
      type,
      required: Boolean(def.required),
      secret,
      secretRef,
      description: typeof def.description === 'string' ? def.description : '',
      hasDefault,
      value: cloneVariableValue(value),
      declared: true,
    })
  }
  for (const key of Object.keys(defaults)) {
    if (declaredKeys.has(key)) continue
    const value = defaults[key]
    if (value === undefined) continue
    rows.push({
      key,
      type: inferVariableType(value),
      required: false,
      secret: false,
      secretRef: '',
      description: '',
      hasDefault: true,
      value: cloneVariableValue(value),
      declared: false,
    })
  }
  return rows
}

export function newVariableRow(): JobVariableRow {
  return {
    key: '',
    type: 'string',
    required: false,
    secret: false,
    secretRef: '',
    description: '',
    hasDefault: true,
    value: '',
    declared: true,
  }
}

/**
 * 校验变量行：key 格式、重复、保留名冲突以及默认值类型。
 * 未声明的旧 defaultParams 行允许保留（不写 defs），但 key 重复/格式仍会提示。
 */
export function validateVariableRows(
  rows: JobVariableRow[],
  options: VariableValidationOptions = {},
): Record<number, VariableRowError> {
  const errors: Record<number, VariableRowError> = {}
  const counts = new Map<string, number>()
  for (const row of rows) {
    const key = row.key
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const reserved = new Set<string>(RESERVED_VARIABLE_NAMES)
  if (options.reservedKeys) {
    for (const key of options.reservedKeys) reserved.add(key)
  }
  rows.forEach((row, index) => {
    const rowError: VariableRowError = {}
    const key = row.key
    const hasSecretRef = row.secretRef !== ''
    // 仅对已声明（variableDefs 中已有或用户已编辑/新增）的行校验 key 规则；
    // 未声明的旧 defaultParams 行保持兼容（服务端也允许任意旧 key）。
    if (row.declared) {
      if (key === '') {
        rowError.key = '变量名不能为空'
      } else if (!isValidVariableKey(key)) {
        rowError.key = '变量名需以字母或下划线开头，仅包含字母、数字、下划线'
      } else if ((counts.get(key) ?? 0) > 1) {
        rowError.key = `变量名「${key}」重复`
      } else if (reserved.has(key)) {
        rowError.key = `变量名「${key}」与内置变量或节点键冲突`
      }
      if (row.secret && !hasSecretRef) {
        rowError.secretRef = '敏感变量必须填写密钥引用（secretRef）'
      } else if (hasSecretRef) {
        const formatError = secretRefFormatError(row.secretRef)
        if (formatError) rowError.secretRef = formatError
        else if (row.type !== 'string') rowError.secretRef = '密钥引用变量仅支持字符串（string）类型'
      }
      if (row.secret || hasSecretRef) {
        if (row.hasDefault) rowError.value = '密钥引用变量不能设置默认值'
      } else if (row.hasDefault && !isValueOfVariableType(row.type, row.value)) {
        rowError.value =
          row.type === 'json'
            ? '默认值需为合法 JSON'
            : `默认值需为${VARIABLE_TYPE_LABEL[row.type]}类型`
      }
    } else if (row.hasDefault && !isValueOfVariableType(row.type, row.value)) {
      rowError.value =
        row.type === 'json'
          ? '默认值需为合法 JSON'
          : `默认值需为${VARIABLE_TYPE_LABEL[row.type]}类型`
    }
    if (rowError.key || rowError.value || rowError.secretRef) errors[index] = rowError
  })
  return errors
}

export interface SerializedJobVariables {
  defaultParams: Record<string, unknown>
  variableDefs: JobVariableDef[]
}

/**
 * 序列化变量行：defaultParams 存值（未设默认则不写该 key）；variableDefs 存元数据。
 * 仅 declared 的行写入 variableDefs —— 旧 defaultParams 未编辑时保持“无 def”的兼容形态，
 * 用户编辑/新增后才写 defs。空 description 省略。
 */
export function serializeJobVariables(rows: JobVariableRow[]): SerializedJobVariables {
  const defaultParams: Record<string, unknown> = {}
  const variableDefs: JobVariableDef[] = []
  for (const row of rows) {
    if (row.key === '') continue
    const secretRef = row.secretRef
    const secret = row.secret || secretRef !== ''
    // 密钥引用/敏感变量绝不写入 defaultParams（即使旧草稿残留了默认值）
    if (row.hasDefault && !secret) defaultParams[row.key] = cloneVariableValue(row.value)
    if (!row.declared) continue
    const def: JobVariableDef = {
      key: row.key,
      type: row.type,
      required: row.required,
      secret,
    }
    if (secretRef !== '') def.secretRef = secretRef
    const description = row.description.trim()
    if (description) def.description = description
    variableDefs.push(def)
  }
  return { defaultParams, variableDefs }
}

/** 确保旧草稿/旧 mock 响应带上 variableDefs 数组，同时不改变已有 defaultParams 值。 */
export function withJobVariableDefaults<T extends JobDraft>(draft: T): T {
  return {
    ...draft,
    defaultParams:
      draft.defaultParams && typeof draft.defaultParams === 'object' && !Array.isArray(draft.defaultParams)
        ? draft.defaultParams
        : {},
    variableDefs: Array.isArray(draft.variableDefs) ? draft.variableDefs : [],
  }
}

/** 密钥引用格式错误（用于前端提示）；null 表示格式合法。 */
export function secretRefFormatError(ref: string): string | null {
  if (ref === '') return '密钥引用不能为空'
  if (/\s/.test(ref) || /[\x00-\x1f\x7f]/.test(ref)) return '密钥引用不能包含空白或控制字符'
  return null
}

/** 声明了 secretRef 的变量 key（按声明顺序去重）。 */
/**
 * 归一化 variableDefs 元数据（与后端 normalize 对齐）：仅保留已知字段；secretRef 存在时 secret 强制 true；
 * 非法值保留给 validate 报 issue。供 mock 草稿保存/读取复用。
 */
export function normalizeJobVariableDefs(raw: unknown): JobVariableDef[] {
  if (!Array.isArray(raw)) return []
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry as unknown as JobVariableDef
    }
    const e = entry as Record<string, unknown>
    const cleaned: Record<string, unknown> = {}
    if (e.key !== undefined) cleaned.key = e.key
    if (e.type !== undefined) cleaned.type = e.type
    cleaned.required = e.required === undefined ? false : e.required
    cleaned.secret = e.secretRef !== undefined ? true : e.secret === undefined ? false : e.secret
    if (e.description !== undefined) cleaned.description = e.description
    if (e.secretRef !== undefined) cleaned.secretRef = e.secretRef
    return cleaned as unknown as JobVariableDef
  })
}

/** secretRef 变量条目（key + 非空 secretRef）；供 mock 注入标记/校验复用。 */
export function secretRefVariableEntries(
  defs: JobVariableDef[] | undefined | null,
): Array<{ key: string; secretRef: string }> {
  if (!Array.isArray(defs)) return []
  const entries: Array<{ key: string; secretRef: string }> = []
  for (const raw of defs) {
    if (!raw || typeof raw !== 'object') continue
    const def = raw as unknown as Record<string, unknown>
    if (typeof def.key !== 'string' || def.key === '') continue
    if (typeof def.secretRef !== 'string' || def.secretRef === '') continue
    entries.push({ key: def.key, secretRef: def.secretRef })
  }
  return entries
}

export function secretRefVariableKeys(defs: JobVariableDef[] | undefined | null): string[] {
  if (!Array.isArray(defs)) return []
  const keys: string[] = []
  const seen = new Set<string>()
  for (const def of defs) {
    if (!def || typeof def.key !== 'string' || def.key === '') continue
    if (typeof def.secretRef !== 'string' || def.secretRef === '') continue
    if (seen.has(def.key)) continue
    seen.add(def.key)
    keys.push(def.key)
  }
  return keys
}

/** 所有敏感变量 key（secret=true 或带 secretRef），用于运行响应/记录掩码。 */
export function secretVariableKeys(defs: JobVariableDef[] | undefined | null): string[] {
  if (!Array.isArray(defs)) return []
  const keys: string[] = []
  const seen = new Set<string>()
  for (const def of defs) {
    if (!def) continue
    const hasSecretRef = typeof def.secretRef === 'string' && def.secretRef !== ''
    if (def.secret !== true && !hasSecretRef) continue
    if (typeof def.key !== 'string' || def.key === '') continue
    if (seen.has(def.key)) continue
    seen.add(def.key)
    keys.push(def.key)
  }
  return keys
}

/** 运行响应/记录掩码：敏感变量（含 secretRef）存在时替换为 ***；不添加缺失 key。 */
export function maskSecretParams(
  params: Record<string, unknown>,
  defs: JobVariableDef[] | undefined | null,
): Record<string, unknown> {
  const secretKeys = new Set(secretVariableKeys(defs))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    out[key] = secretKeys.has(key) && value !== undefined ? '***' : value
  }
  return out
}

/** 移除密钥引用变量 key（RunModal 预填/显示时不回显这些变量）。 */
export function stripSecretRefParams(
  params: Record<string, unknown>,
  defs: JobVariableDef[] | undefined | null,
): Record<string, unknown> {
  const refKeys = new Set(secretRefVariableKeys(defs))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (refKeys.has(key)) continue
    out[key] = value
  }
  return out
}

/**
 * RunModal 默认参数预填：secretRef 变量不回显（直接移除）；仍兼容的旧 secret=true 值
 * 显示为 ***（不暴露明文）。
 */
export function prepareRunParamsForDisplay(
  params: Record<string, unknown>,
  defs: JobVariableDef[] | undefined | null,
): Record<string, unknown> {
  const refKeys = new Set(secretRefVariableKeys(defs))
  const legacySecretKeys = new Set(
    (defs ?? [])
      .filter((def) => def && def.secret === true && !(typeof def.secretRef === 'string' && def.secretRef !== ''))
      .map((def) => def.key),
  )
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (refKeys.has(key)) continue
    out[key] = legacySecretKeys.has(key) && value !== undefined ? '***' : value
  }
  return out
}

/** 当前编辑的 params 里是否出现 secretRef 变量同名 key（不允许运行时覆盖）。 */
export function findSecretRefOverrides(
  params: Record<string, unknown>,
  defs: JobVariableDef[] | undefined | null,
): string[] {
  const refKeys = secretRefVariableKeys(defs)
  return refKeys.filter((key) => Object.prototype.hasOwnProperty.call(params, key))
}

/**
 * 运行时提交：secretRef 变量永不提交（由服务端密钥注入，后端也会拒绝 override）；
 * 旧 secret=true 变量仍为 *** 时省略该 key（让后端用 defaultParams 原值），手动改值则提交原值；
 * 非敏感变量全部原样提交。
 */
export function submitParamsWithSecretMask(
  params: Record<string, unknown>,
  defs: JobVariableDef[] | undefined | null,
): Record<string, unknown> {
  const refKeys = new Set(secretRefVariableKeys(defs))
  const secretKeys = new Set(secretVariableKeys(defs))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (refKeys.has(key)) continue
    if (secretKeys.has(key) && value === '***') continue
    out[key] = value
  }
  return out
}

/** 非敏感变量的默认值预览（用于变量选择器展示；敏感变量禁止调用/展示）。 */
export function previewVariableDefault(value: unknown): string {
  let text: string
  if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value) ?? String(value)
    } catch {
      text = String(value)
    }
  }
  return text.length > 36 ? `${text.slice(0, 36)}…` : text
}
