import type { Issue } from '../api/types'
import { isPlainObject } from './format'

export type JsonSchema = Record<string, unknown>

export type SchemaFieldKind =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'enum'
  | 'array'
  | 'object'
  | 'unknown'

export function cloneJson<T>(value: T): T {
  if (value === undefined || value === null) return value
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value)
    } catch {
      /* 回退到 JSON 复制 */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T
}

export function getSchemaObject(schema: unknown): JsonSchema {
  return isPlainObject(schema) ? schema : {}
}

export function getSchemaProperties(schema: unknown): Array<[string, JsonSchema]> {
  const root = getSchemaObject(schema)
  const props = root.properties
  if (!isPlainObject(props)) return []
  return Object.entries(props).map(([key, val]) => [key, getSchemaObject(val)])
}

export function getRequiredFields(schema: unknown): string[] {
  const root = getSchemaObject(schema)
  if (!Array.isArray(root.required)) return []
  return root.required.filter((item): item is string => typeof item === 'string')
}

export function getFieldKind(prop: JsonSchema): SchemaFieldKind {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return 'enum'
  let type = prop.type
  if (Array.isArray(type)) {
    type = type.find((t) => t !== 'null') ?? type[0]
  }
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean') return type
  if (type === 'array') return 'array'
  if (type === 'object' || isPlainObject(prop.properties)) return 'object'
  return 'unknown'
}

/** 仅复制 schema 中显式声明的 default 值，未声明的字段保持未设置，让后端默认值生效。 */
export function buildDefaultConfig(schema: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, prop] of getSchemaProperties(schema)) {
    if (Object.prototype.hasOwnProperty.call(prop, 'default')) {
      result[key] = cloneJson(prop.default)
    }
  }
  return result
}

export function isTextareaField(prop: JsonSchema): boolean {
  const format = typeof prop.format === 'string' ? prop.format : ''
  const widget =
    typeof prop.widget === 'string'
      ? prop.widget
      : typeof prop['x-widget'] === 'string'
        ? (prop['x-widget'] as string)
        : typeof prop['ui:widget'] === 'string'
          ? (prop['ui:widget'] as string)
          : ''
  return format === 'textarea' || format === 'multiline' || widget === 'textarea' || widget === 'textArea'
}

export function isPasswordField(prop: JsonSchema): boolean {
  const format = typeof prop.format === 'string' ? prop.format : ''
  return format === 'password' || prop.writeOnly === true
}

/** 将服务端 issue.field 匹配到 schema 属性名（支持 config.x / graph.nodes[0].config.x 等路径）。 */
export function fieldMatchesKey(field: string | undefined, key: string): boolean {
  if (!field) return false
  const tokens = field
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean)
  return tokens.includes(key)
}

export function issuesForField(issues: Issue[] | undefined, key: string): Issue[] {
  if (!issues) return []
  return issues.filter((issue) => fieldMatchesKey(issue.field, key))
}

export function describeDefault(prop: JsonSchema): string | null {
  if (!Object.prototype.hasOwnProperty.call(prop, 'default')) return null
  const value = prop.default
  if (value === null || value === '') return '默认值为空'
  if (typeof value === 'string') return `默认值：${enumOptionLabel(prop, value)}`
  if (typeof value === 'number' || typeof value === 'boolean') return `默认值：${String(value)}`
  return `默认值：${JSON.stringify(value)}`
}

export function schemaFieldLabel(key: string, prop: JsonSchema): string {
  return typeof prop.title === 'string' && prop.title.trim() ? prop.title : key
}

export const SCHEDULE_CRON_HINT = '5 段 cron：分 时 日 月 周，例如 0 8 * * * 表示每天 08:00'

/** enum 选项的显示名：若 schema 带 x-enum-labels 对象（如 {python:'Python'}）则用映射值，否则回退为原始值。 */
export function enumOptionLabel(prop: JsonSchema, value: unknown): string {
  const labels = prop['x-enum-labels']
  if (isPlainObject(labels) && typeof value === 'string' && typeof labels[value] === 'string' && labels[value].trim()) {
    return labels[value]
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function enumOptions(prop: JsonSchema): Array<{ value: string | number; label: string }> {
  const items = Array.isArray(prop.enum) ? prop.enum : []
  return items.map((item) => ({
    value: item as string | number,
    label: enumOptionLabel(prop, item),
  }))
}

/** 运行环境选择器：字段名为 runtime，或 schema 声明 x-widget: 'runtime-environment'。 */
export function isRuntimeEnvironmentField(name: string, prop: JsonSchema): boolean {
  return prop['x-widget'] === 'runtime-environment' || name === 'runtime'
}

/**
 * 把一个字段的修改合并进节点配置（SchemaForm 统一入口）：
 * - next === undefined 表示移除该字段；
 * - 修改 language 时，同时把运行环境字段（resetKey）重置为默认环境 ''，避免沿用旧语言的运行环境。
 */
export function applySchemaFieldChange(
  config: Record<string, unknown>,
  key: string,
  next: unknown,
  options?: { resetKey?: string | null },
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...config }
  if (next === undefined) delete copy[key]
  else copy[key] = next
  if (key === 'language' && options?.resetKey && options.resetKey !== key) {
    copy[options.resetKey] = ''
  }
  return copy
}

export function defaultArrayItemValue(items: JsonSchema, kind: SchemaFieldKind): unknown {
  if (Object.prototype.hasOwnProperty.call(items, 'default')) return cloneJson(items.default)
  if (kind === 'number' || kind === 'integer') return 0
  if (kind === 'boolean') return false
  if (kind === 'enum' && Array.isArray(items.enum) && items.enum.length > 0) return items.enum[0]
  return ''
}

/** 数组字段「添加一项」：对象项按字段默认值生成，基础项取类型默认值。 */
export function appendArrayItem(list: readonly unknown[], itemsSchema: unknown): unknown[] {
  const items = getSchemaObject(itemsSchema)
  const kind = getFieldKind(items)
  if (kind === 'object') return [...list, buildDefaultConfig(items)]
  return [...list, defaultArrayItemValue(items, kind)]
}

/** JSON Schema 扩展：x-hidden: true 的兼容字段不渲染，但其值保留在配置中、校验错误仍会上报。 */
export function isHiddenSchemaField(prop: JsonSchema): boolean {
  return prop['x-hidden'] === true
}

/** JSON Schema 扩展：x-widget: 'remote-select' 使用由 x-options-url 提供选项的通用远程下拉。 */
export function isRemoteSelectWidget(prop: JsonSchema): boolean {
  return prop['x-widget'] === 'remote-select'
}

function nonEmptyStringExtension(prop: JsonSchema, key: string): string | undefined {
  const value = prop[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** x-options-url：选项接口地址（同源相对路径；由控件校验安全性后 GET） */
export function remoteSelectOptionsUrl(prop: JsonSchema): string | undefined {
  return nonEmptyStringExtension(prop, 'x-options-url')
}

export function remoteSelectEmptyText(prop: JsonSchema): string | undefined {
  return nonEmptyStringExtension(prop, 'x-empty-text')
}

export function remoteSelectEmptyLink(prop: JsonSchema): string | undefined {
  return nonEmptyStringExtension(prop, 'x-empty-link')
}

export function remoteSelectEmptyLinkLabel(prop: JsonSchema): string | undefined {
  return nonEmptyStringExtension(prop, 'x-empty-link-label')
}

/**
 * 节点配置字段的人工提示（SchemaForm 使用）：
 * - 仅采用 schema 作者显式提供的 `x-help`（非空字符串），显示在 label 旁 info 图标的 hover/focus Tooltip；
 * - `description` 是插件/agent 的 API 文档，**不内联、也不放入 Tooltip**；`default` 不再内联成段落；
 * - 必填星号、单位、校验错误与加载状态仍按控件自身展示。
 */
export function schemaFieldHelp(prop: Record<string, unknown>): string | null {
  const xHelp = prop['x-help']
  if (typeof xHelp === 'string' && xHelp.trim()) return xHelp.trim()
  return null
}
