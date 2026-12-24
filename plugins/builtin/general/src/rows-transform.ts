import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, isPlainObject } from './util.js'
import { rowColumns } from './files.js'

type CastType = 'string' | 'number' | 'boolean' | 'date'
type FilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'not_empty' | 'in'

interface RowFilter { column: string; op: FilterOp; value?: unknown }
interface SortSpec { column: string; desc?: boolean }

interface RowsTransformConfig {
  rows?: unknown
  select?: string[]
  rename?: Record<string, string>
  cast?: Record<string, CastType>
  filter?: RowFilter[]
  sort?: SortSpec[]
  dedupe_by?: string[]
  limit?: number
  timezone?: string
  preview_limit?: number
}

function defaultTimeZone(): string {
  return process.env.EPS_TIMEZONE || 'Asia/Shanghai'
}

export function isValidTimeZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(); return true } catch { return false }
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  const out: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(ms))) if (part.type !== 'literal') out[part.type] = Number(part.value)
  return { year: out.year!, month: out.month!, day: out.day!, hour: out.hour!, minute: out.minute!, second: out.second! }
}

function validDateTimeParts(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): boolean {
  if (![year, month, day, hour, minute, second, ms].every(Number.isInteger)) return false
  if (year < 1000 || year > 9999) return false
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 || ms < 0 || ms > 999) return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second && date.getUTCMilliseconds() === ms
}

function utcTimestamp(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  return date.getTime()
}

/** Convert a local wall-clock date (YYYY-MM-DD[ HH:mm:ss]) to UTC milliseconds in the given IANA timezone. */
function zonedTimestamp(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number, timeZone: string): number | null {
  if (!isValidTimeZone(timeZone)) return null
  if (!validDateTimeParts(year, month, day, hour, minute, second, ms)) return null
  const utcGuess = utcTimestamp(year, month, day, hour, minute, second, ms)
  let timestamp = utcGuess
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = zonedParts(utcGuess, timeZone)
    const asUtc = utcTimestamp(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second, ms)
    timestamp = utcGuess - (asUtc - utcGuess)
  }
  const check = zonedParts(timestamp, timeZone)
  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== hour || check.minute !== minute || check.second !== second) return null
  return timestamp
}

function parseOffsetMilliseconds(zone: string): number | null {
  if (zone === 'Z' || zone === 'z') return 0
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(zone)
  if (!match) return null
  const hours = Number(match[2])
  const minutes = Number(match[3])
  if (hours > 23 || minutes > 59) return null
  return (match[1] === '+' ? 1 : -1) * (hours * 60 + minutes) * 60000
}

export function parseDateValue(value: unknown, timeZone: string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`无法转换为日期: ${String(value)}`)
    let ms: number
    if (Math.abs(value) >= 1e12) ms = Math.trunc(value)
    else if (Math.abs(value) >= 1e6) ms = Math.trunc(value * 1000)
    else throw new Error(`数字时间戳过小或单位不明确（支持 Unix 秒约 1e6–1e12 或毫秒 ≥1e12）: ${value}`)
    const date = new Date(ms)
    const year = date.getUTCFullYear()
    if (Number.isNaN(date.getTime()) || year < 1970 || year > 9999) {
      throw new Error(`数字时间戳超出支持范围（1970–9999 年；毫秒需 ≥1e12，秒需在 1e6–1e12）: ${value}`)
    }
    return ms
  }
  if (typeof value !== 'string') throw new Error(`无法转换为日期: ${JSON.stringify(value)}`)
  const text = value.trim()
  if (text === '') throw new Error(`无法转换为日期: ${JSON.stringify(value)}`)
  let m = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(text) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(text)
  if (m) {
    const result = zonedTimestamp(+m[1]!, +m[2]!, +m[3]!, 0, 0, 0, 0, timeZone)
    if (result !== null) return result
    throw new Error(`日期无效或无法按 ${timeZone} 解析: ${JSON.stringify(value)}`)
  }
  m = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (m) {
    const year = +m[1]!
    const month = +m[2]!
    const day = +m[3]!
    const hour = +m[4]!
    const minute = +m[5]!
    const second = m[6] === undefined ? 0 : +m[6]
    const msText = m[7] ?? ''
    const ms = msText === '' ? 0 : Number(`${msText}000`.slice(0, 3))
    const zone = m[8]
    if (zone === undefined) {
      const result = zonedTimestamp(year, month, day, hour, minute, second, ms, timeZone)
      if (result !== null) return result
      throw new Error(`日期时间无效或无法按 ${timeZone} 解析（含夏令时跳过的时间）: ${JSON.stringify(value)}`)
    }
    const offset = parseOffsetMilliseconds(zone)
    if (offset === null || !validDateTimeParts(year, month, day, hour, minute, second, ms)) {
      throw new Error(`日期时间无效: ${JSON.stringify(value)}`)
    }
    return utcTimestamp(year, month, day, hour, minute, second, ms) - offset
  }
  throw new Error(`无法转换为日期: ${JSON.stringify(value)}`)
}

export function rowsFromConfig(raw: unknown): Array<Record<string, unknown>> {
  let value = raw
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') throw new Error('rows 不能为空；请用模板引用上游结果集，例如 ${query.data.rows}')
    try { value = JSON.parse(text) } catch { throw new Error('rows 需要是对象数组：请用模板引用上游结果集（如 ${query.data.rows}）或传入 JSON 数组') }
  }
  if (!Array.isArray(value)) throw new Error('rows 必须是对象数组，例如 ${query.data.rows}')
  return value.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`rows[${index}] 不是对象`)
    return { ...item }
  })
}

export function castValue(value: unknown, type: CastType, timeZone = defaultTimeZone()): unknown {
  if (value === null || value === undefined) return null
  if (type === 'string') return typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'boolean') return value ? 1 : 0
    const text = String(value).replace(/,/g, '').trim()
    const number = Number(text)
    if (text === '' || !Number.isFinite(number)) throw new Error(`无法转换为数字: ${JSON.stringify(value)}`)
    return number
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    const text = String(value).trim().toLowerCase()
    if (['true', '1', 'yes', 'y', '是'].includes(text)) return true
    if (['false', '0', 'no', 'n', '否', ''].includes(text)) return false
    throw new Error(`无法转换为布尔值: ${JSON.stringify(value)}`)
  }
  if (type === 'date') return parseDateValue(value, timeZone)
  throw new Error(`不支持的转换类型: ${String(type)}`)
}

export function applyRowsTransform(inputRows: Array<Record<string, unknown>>, config: RowsTransformConfig): { rows: Array<Record<string, unknown>>; columns: string[]; rowcount: number } {
  const timeZone = config.timezone?.trim() || defaultTimeZone()
  if (!isValidTimeZone(timeZone)) throw new Error(`timezone 不是合法时区: ${timeZone}`)
  const original = inputRows.map((row) => ({ ...row }))
  let rows = original.map((row) => ({ ...row }))
  const inputColumns = rowColumns(original)
  let columns = [...inputColumns]
  const select = Array.isArray(config.select) && config.select.length > 0 ? config.select : undefined
  const rename = isPlainObject(config.rename) ? config.rename : {}
  const cast = isPlainObject(config.cast) ? config.cast : {}
  // 1) filter 使用原始列名；先校验缺列、op 与 value 形状，避免静默过滤/跳过
  for (const condition of config.filter ?? []) {
    if (!isPlainObject(condition) || typeof condition.column !== 'string' || condition.column.trim() === '' || typeof condition.op !== 'string') throw new Error('filter 项格式错误')
    if (!FILTER_OPS.includes(condition.op as FilterOp)) throw new Error(`不支持的 filter.op: ${String(condition.op)}`)
    if (inputColumns.length > 0 && !inputColumns.includes(condition.column)) throw new Error(`filter 包含不存在的列: ${condition.column}`)
    if (condition.op === 'in' && !Array.isArray(condition.value)) throw new Error(`filter 的 in 运算要求 value 是数组（列: ${condition.column}）`)
    const value = condition.value
    rows = rows.filter((row, rowIndex) => {
      const left = row[condition.column]
      const right = value
      const compare = (): boolean => {
        switch (condition.op) {
          case 'eq': return left === right || (left !== null && left !== undefined && right !== null && right !== undefined && String(left) === String(right))
          case 'ne': return !(left === right || (left !== null && left !== undefined && right !== null && right !== undefined && String(left) === String(right)))
          case 'gt': return (left as any) > (right as any)
          case 'gte': return (left as any) >= (right as any)
          case 'lt': return (left as any) < (right as any)
          case 'lte': return (left as any) <= (right as any)
          case 'contains': return String(left ?? '').includes(String(right ?? ''))
          case 'not_empty': return left !== null && left !== undefined && String(left).trim() !== ''
          case 'in': return Array.isArray(right) && right.some((item) => item === left || String(item) === String(left))
          default: throw new Error(`不支持的 filter.op: ${String(condition.op)}`)
        }
      }
      try { return compare() } catch (error) { throw new Error(`第 ${rowIndex + 1} 行过滤失败: ${errorMessage(error)}`) }
    })
  }
  // 2) select（原始列名）
  if (select) {
    const missing = inputColumns.length > 0
      ? select.filter((col) => !inputColumns.includes(col))
      : []
    if (missing.length > 0) throw new Error(`select 包含不存在的列: ${missing.join(', ')}`)
    if (rows.length > 0) {
      const missingInRows = select.filter((col) => rows.some((row) => !(col in row)))
      if (missingInRows.length > 0) throw new Error(`select 包含不存在的列: ${missingInRows.join(', ')}`)
    }
    rows = rows.map((row) => { const next: Record<string, unknown> = {}; for (const col of select) next[col] = row[col] ?? null; return next })
    columns = [...new Set(select)]
  }
  // 3) rename
  if (Object.keys(rename).length > 0) {
    for (const [from, to] of Object.entries(rename)) {
      if (typeof to !== 'string' || to === '') throw new Error(`rename.${from} 必须是非空字符串`)
    }
    const mapped = columns.map((col) => Object.prototype.hasOwnProperty.call(rename, col) ? rename[col]! : col)
    const duplicate = mapped.find((col, index) => mapped.indexOf(col) !== index)
    if (duplicate !== undefined) throw new Error(`rename 后列名冲突: ${duplicate}`)
    rows = rows.map((row) => {
      const next: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) {
        if (key in rename) {
          const target = rename[key]!
          if (target in next) throw new Error(`rename 后列名冲突: ${target}`)
          next[target] = value
        } else {
          if (key in next) throw new Error(`rename 后列名冲突: ${key}`)
          next[key] = value
        }
      }
      return next
    })
    columns = [...new Set(mapped)]
  }
  // 4) cast（rename 后列名）
  for (const [column, type] of Object.entries(cast)) {
    if (!['string', 'number', 'boolean', 'date'].includes(type)) throw new Error(`cast.${column} 类型不支持: ${String(type)}`)
    if (columns.length > 0 && !columns.includes(column)) throw new Error(`cast 包含不存在的列: ${column}`)
    rows = rows.map((row, index) => {
      try { return { ...row, [column]: castValue(row[column], type as CastType, timeZone) } }
      catch (error) { throw new Error(`第 ${index + 1} 行列 ${column} 转换失败: ${errorMessage(error)}`) }
    })
  }
  // 5) sort（稳定排序）
  for (const spec of [...(config.sort ?? [])].reverse()) {
    if (!isPlainObject(spec) || typeof spec.column !== 'string' || spec.column.trim() === '') throw new Error('sort 项需要 { column, desc? }')
    if (columns.length > 0 && !columns.includes(spec.column)) throw new Error(`sort 包含不存在的列: ${spec.column}`)
    const column = spec.column
    const desc = spec.desc === true
    rows = rows.map((row, index) => ({ row, index })).sort((a, b) => {
      const av = a.row[column]
      const bv = b.row[column]
      const an = av === null || av === undefined || av === ''
      const bn = bv === null || bv === undefined || bv === ''
      if (an && bn) return a.index - b.index
      if (an) return 1
      if (bn) return -1
      let order: number
      if (typeof av === 'number' && typeof bv === 'number') order = av - bv
      else if (typeof av === 'boolean' && typeof bv === 'boolean') order = Number(av) - Number(bv)
      else order = String(av).localeCompare(String(bv))
      return desc ? -order : order
    }).map((entry) => entry.row)
  }
  // 6) dedupe_by
  if (Array.isArray(config.dedupe_by) && config.dedupe_by.length > 0) {
    for (const col of config.dedupe_by) {
      if (typeof col !== 'string' || col.trim() === '') throw new Error('dedupe_by 必须是非空字符串数组')
      if (columns.length > 0 && !columns.includes(col)) throw new Error(`dedupe_by 包含不存在的列: ${col}`)
    }
    const seen = new Set<string>()
    rows = rows.filter((row) => {
      const key = JSON.stringify(config.dedupe_by!.map((col) => row[col] ?? null))
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }
  // 7) limit
  if (config.limit !== undefined) {
    if (!Number.isInteger(config.limit) || config.limit < 0) throw new Error('limit 必须是非负整数')
    rows = rows.slice(0, config.limit)
  }
  return { rows, columns, rowcount: rows.length }
}

const CONFIG_SCHEMA = {
  type: 'object', additionalProperties: false, title: '行变换配置', required: ['rows'],
  properties: {
    rows: { type: ['string', 'array'], format: 'textarea', items: { type: 'object' }, title: '输入行数组', description: '上游对象数组模板（例如 ${query.data.rows}）或合法 JSON 数组；每行必须是对象', 'x-help': '上游 rows 模板，如 ${query.data.rows}；解析后须为对象数组。', placeholder: '${query.data.rows}' },
    select: { type: 'array', items: { type: 'string' }, default: [], title: '选择/排序列', description: '只保留并按此顺序输出这些列（作用于原始列名，先于 rename）；为空保留全部列', 'x-help': '只保留这些列并按此顺序；留空保留全部。' },
    rename: { type: 'object', additionalProperties: { type: 'string' }, default: {}, title: '列重命名', description: '{ 旧列名: 新列名 }；重命名后列冲突会报错', 'x-help': '{ "旧列": "新列" } 映射；重命名后不能重名。' },
    cast: { type: 'object', additionalProperties: { type: 'string', enum: ['string', 'number', 'boolean', 'date'] }, default: {}, title: '类型转换', description: '{ 列名: string|number|boolean|date }；null 保持 null；date 输出毫秒时间戳，支持 YYYY-MM-DD、YYYY-MM-DD HH:mm[:ss[.SSS]] 以及带 Z/±HH:mm 偏移的 ISO 时间，无时区输入按 timezone 解析；数字时间戳 ≥1e12 按毫秒、1e6–1e12 按秒（1970–9999 年），其他或非法日期直接报错', 'x-help': 'date 输出毫秒时间戳；支持带毫秒、Z/偏移与配置时区。' },
    filter: { type: 'array', items: { type: 'object' }, default: [], title: '行过滤条件', description: '按 AND 组合的条件数组：[{ column, op, value? }]；op 支持 eq/ne/gt/gte/lt/lte/contains/not_empty/in；缺列、未知 op 或 in 的 value 非数组会报错', 'x-help': 'AND 条件：[{column,op,value}]；op 如 eq/ne/gt/contains/in。' },
    sort: { type: 'array', items: { type: 'object' }, default: [], title: '排序', description: '排序数组：[{ column, desc? }]；支持多列，稳定排序，空值排最后', 'x-help': '[{column, desc}] 多列稳定排序；空值最后。' },
    dedupe_by: { type: 'array', items: { type: 'string' }, default: [], title: '去重键', description: '按这些列的值去重，保留首次出现的行；为空不去重', 'x-help': '按这些列去重，保留首次出现；留空不去重。' },
    limit: { type: 'integer', minimum: 0, title: '最多保留行数', description: '变换完成后截断到前 N 行（0 表示空结果）；省略不限制', 'x-help': '最终最多保留多少行；省略不限制。' },
    timezone: { type: 'string', default: 'Asia/Shanghai', title: '日期转换时区', description: 'cast 为 date 时把无时区日期字符串按此 IANA 时区解释；默认 Asia/Shanghai', 'x-help': 'date 转换的 IANA 时区，默认 Asia/Shanghai。' },
    preview_limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, title: '测试预览行数', description: '测试通道返回前 N 行预览（默认 20）；纯计算节点不截断真实测试输出', 'x-help': '测试通道预览提示使用，最多 200；默认 20。' },
  },
} as const

const FILTER_OPS: FilterOp[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_empty', 'in']

export const rowsTransformNode: NodeDefinition<RowsTransformConfig, any> = {
  code: 'general.rows_transform', category: CATEGORY, displayName: '表格行变换', description: '对对象数组 rows 做过滤、选列、重命名、类型转换、排序、去重与截断，输出标准 { rows, columns, rowcount }；纯计算节点',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: false,
  outputs: ['rows', 'columns', 'rowcount'], configSchema: CONFIG_SCHEMA as unknown as Record<string, unknown>,
  docs: ['## 表格行变换（general.rows_transform）', '', '输入 `rows`（对象数组，模板如 `${query.data.rows}`），输出标准 `{ rows: 对象数组, columns: 列名数组, rowcount: 行数 }`；即使过滤后为空或 `limit=0`，`columns` 仍保留推导出的列名。处理顺序固定：`filter` → `select` → `rename` → `cast` → `sort` → `dedupe_by` → `limit`。', '', '- `filter`：AND 条件 `{ column, op, value? }`，op 支持 `eq/ne/gt/gte/lt/lte/contains/not_empty/in`；`eq/ne` 对非空值按字符串宽松比较，`in` 的 value 必须是数组；缺列、未知 op、非法 value 形状会在过滤前报错。', '- `select`：按原始列名保留并排序；`rename`：`{ 旧列: 新列 }`，重名报错；`cast`：`string|number|boolean|date`，null 保持 null，date 转毫秒时间戳并按 `timezone`（默认 `EPS_TIMEZONE` 或 `Asia/Shanghai`）解释无时区输入。date 支持 `YYYY-MM-DD`、`YYYY-MM-DD HH:mm[:ss[.SSS]]`、`T` 分隔及带 `Z`/`±HH:mm` 偏移的 ISO 时间；严格校验日历日期与夏令时跳过时间，非法直接报错。数字时间戳 `≥1e12` 按毫秒，`1e6–1e12` 按秒（有效范围 1970–9999 年），歧义或越界直接报错。', '- `sort`：多列稳定排序、空值排最后；`dedupe_by` 保留首次出现；`limit` 为 0 返回空结果。', '- 缺失/非法列（filter/select/rename/cast/sort/dedupe_by）、类型转换失败会抛错并指出列或行号，不静默跳过。', '- 纯计算节点（`sideEffects: false`）：测试通道执行真实变换并返回完整结果。', '- 不做 join、聚合或任意表达式；复杂逻辑用 `general.code`。'].join('\n'),
  validate(config: RowsTransformConfig) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-rows-transform-config', message, nodeKey: 'general.rows_transform', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    const rows = config.rows
    if (typeof rows === 'string') { if (rows.trim() === '') push('rows 不能为空', 'rows') }
    else if (Array.isArray(rows)) { if (rows.some((item) => !isPlainObject(item))) push('rows 的每一项必须是对象', 'rows') }
    else push('rows 必须是对象数组模板或数组', 'rows')
    for (const key of ['select', 'dedupe_by'] as const) if (config[key] !== undefined && (!Array.isArray(config[key]) || config[key]!.some((v) => typeof v !== 'string' || v === ''))) push(`${key} 必须是非空字符串数组`, key)
    if (config.rename !== undefined && (!isPlainObject(config.rename) || Object.values(config.rename).some((v) => typeof v !== 'string' || v === ''))) push('rename 必须是 { 旧列: 新列 } 字符串映射', 'rename')
    if (config.cast !== undefined && (!isPlainObject(config.cast) || Object.values(config.cast).some((v) => !['string', 'number', 'boolean', 'date'].includes(String(v))))) push('cast 的值必须是 string/number/boolean/date', 'cast')
    if (config.filter !== undefined && (!Array.isArray(config.filter) || config.filter.some((item) => !isPlainObject(item) || typeof item.column !== 'string' || !FILTER_OPS.includes(item.op as FilterOp)))) push('filter 每项需为 { column, op, value? } 且 op 合法', 'filter')
    if (config.sort !== undefined && (!Array.isArray(config.sort) || config.sort.some((item) => !isPlainObject(item) || typeof item.column !== 'string'))) push('sort 每项需为 { column, desc? }', 'sort')
    if (config.limit !== undefined && (!Number.isInteger(config.limit) || config.limit < 0)) push('limit 必须是非负整数', 'limit')
    if (config.timezone !== undefined && (typeof config.timezone !== 'string' || !isValidTimeZone(config.timezone.trim() || defaultTimeZone()))) push('timezone 必须是合法的 IANA 时区名', 'timezone')
    if (config.preview_limit !== undefined && (!Number.isInteger(config.preview_limit) || config.preview_limit < 1 || config.preview_limit > 200)) push('preview_limit 必须是 1–200 的整数', 'preview_limit')
    return issues
  },
  async dryRun(config): Promise<DryRunResult> {
    try {
      const rows = rowsFromConfig(config.rows)
      const result = applyRowsTransform(rows, config)
      const limit = config.preview_limit ?? 20
      const preview = { dryRun: true, rowcount: result.rowcount, columns: result.columns, sample: result.rows.slice(0, limit) }
      return { ok: true, output: result, preview }
    } catch (error) { return { ok: false, message: errorMessage(error) } }
  },
  async execute(input) {
    const config = input.config ?? ({} as RowsTransformConfig)
    return applyRowsTransform(rowsFromConfig(config.rows), config)
  },
}
