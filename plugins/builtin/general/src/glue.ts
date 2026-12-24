import type { Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, hasOwn, isPlainObject } from './util.js'

export type CastType = 'int' | 'float' | 'str' | 'bool' | 'json'
const CAST_TYPES: CastType[] = ['int', 'float', 'str', 'bool', 'json']

export interface GlueConfig {
  rename?: Record<string, string>
  extract?: Record<string, string>
  template?: Record<string, unknown>
  cast?: Record<string, CastType | string>
  keep_only?: string[]
}

const TRUE_STRINGS = new Set(['true', '1', 'yes', 'y', '是', 'on'])
const FALSE_STRINGS = new Set(['false', '0', 'no', 'n', '否', 'off', ''])

export function castValue(type: string, value: unknown): unknown {
  const target = type.trim().toLowerCase()
  switch (target) {
    case 'int': {
      if (value === null || value === undefined) return null
      const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : typeof value === 'boolean' ? (value ? 1 : 0) : Number.NaN
      if (!Number.isFinite(numeric)) throw new Error(`cast int 失败: ${JSON.stringify(value)}`)
      return Math.trunc(numeric)
    }
    case 'float': {
      if (value === null || value === undefined) return null
      const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : typeof value === 'boolean' ? (value ? 1 : 0) : Number.NaN
      if (!Number.isFinite(numeric)) throw new Error(`cast float 失败: ${JSON.stringify(value)}`)
      return numeric
    }
    case 'str': {
      if (value === null || value === undefined) return ''
      if (typeof value === 'string') return value
      if (typeof value === 'object') {
        try {
          return JSON.stringify(value)
        } catch {
          return String(value)
        }
      }
      return String(value)
    }
    case 'bool': {
      if (typeof value === 'boolean') return value
      if (typeof value === 'number') return value !== 0
      if (typeof value === 'string') {
        const text = value.trim().toLowerCase()
        if (TRUE_STRINGS.has(text)) return true
        if (FALSE_STRINGS.has(text)) return false
        throw new Error(`cast bool 失败: ${JSON.stringify(value)}（仅支持 true/false/1/0/yes/no/y/n/是/否/on/off/空串）`)
      }
      return Boolean(value)
    }
    case 'json': {
      if (typeof value === 'string') {
        try {
          return JSON.parse(value)
        } catch (error) {
          throw new Error(`cast json 失败: ${errorMessage(error)}`)
        }
      }
      return value === undefined ? null : value
    }
    default:
      throw new Error(`不支持的 cast 类型: ${String(type)}`)
  }
}

export function glueOutputsFromConfig(config: unknown): string[] {
  const typed = (config ?? {}) as GlueConfig
  if (Array.isArray(typed.keep_only) && typed.keep_only.length > 0) {
    return [...new Set(typed.keep_only.filter((key): key is string => typeof key === 'string' && key !== ''))]
  }
  const keys = new Set<string>()
  for (const map of [typed.rename, typed.extract, typed.template, typed.cast]) {
    if (isPlainObject(map)) for (const key of Object.keys(map)) keys.add(key)
  }
  return [...keys]
}

export const glueNode: NodeDefinition<GlueConfig, Record<string, unknown>> = {
  code: 'general.glue',
  category: CATEGORY,
  displayName: '字段映射',
  description: '字段映射节点：对上游与参数构成的扁平 scope 做重命名、提取、类型转换、模板与字段白名单过滤（不是多分支 join；表格行变换用 general.rows_transform）',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: glueOutputsFromConfig,
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '字段映射配置',
    properties: {
      rename: {
        type: 'object',
        additionalProperties: { type: 'string' },
        title: '重命名',
        description: '{ 新键: 旧键 }：从当前输出（初始为原 scope）取旧键的值写入新键（新键覆盖同名项）',
        'x-help': '字段改名（JSON），如 {"new_name":"old_name"}。',
      },
      extract: {
        type: 'object',
        additionalProperties: { type: 'string' },
        title: '提取',
        description: '{ 输出键: 点路径 }：从变量 scope 按点路径取值（支持数组下标）；若原 scope 已存在同名键，则保留 scope 的值',
        'x-help': '从上游取出指定字段输出，如 data.rows（点路径）。',
      },
      template: {
        type: 'object',
        title: '模板',
        description: '{ 输出键: 模板字符串 }：用运行时变量 scope 渲染 ${...} 模板后写入输出键（非字符串值原样写入）',
        'x-help': '用 ${data.name} 这类模板拼出输出字段的值。',
      },
      cast: {
        type: 'object',
        additionalProperties: { type: 'string' },
        title: '类型转换',
        description: '{ 输出键: int|float|str|bool|json }：对当前输出（或 scope）中该键的值做转换，转换失败会抛错；bool 字符串仅接受 true/false/1/0/yes/no/y/n/是/否/on/off/空串（忽略大小写与首尾空白），其他字符串报错',
        'x-help': '字段类型转换：可选 int、float、str、bool、json。',
      },
      keep_only: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        title: '字段白名单',
        description: '只保留这些输出键（按白名单顺序），最后应用',
        'x-help': '可选：只保留这些字段并按顺序输出，如 ["env","count"]。',
      },
    },
  },
  docs: [
    '## 字段映射（general.glue）',
    '',
    '兼容旧版配置字段：`rename`、`extract`、`template`、`cast`、`keep_only`（均可选）。',
    '',
    '输入是运行时扁平 scope（`input.variables`：包含 `params` 与上游节点命名空间，以及内置变量）。处理顺序：',
    '1. 以原 scope 的浅拷贝作为输出。',
    '2. `rename: { 新键: 旧键 }`：取当前输出（或 scope）中旧键的值写入新键，原键仍保留（可用 `keep_only` 过滤）。',
    '3. `extract: { 输出键: 点路径 }`：从 scope 按点路径取值（`params.x`、`A._result.rows`、`A.data.items.0.name`）；若原 scope 已有同名键则保留 scope 中的值（scope 覆盖 extract 同名键）；路径不存在时输出 null。',
    '4. `cast: { 输出键: 类型 }`：支持 `int`（截断取整）、`float`、`str`、`bool`（"true/1/yes/y/是/on" 为真，"false/0/no/n/否/off/空串" 为假，其他字符串直接报错）、`json`（字符串解析为 JSON）；null/undefined 的 int/float 保持 null，转换失败抛错。',
    '5. `template: { 输出键: 模板 }`：用 scope 渲染 `${...}` 模板（如 `"${params.env}-${A._result.id}"`）；非字符串值原样写入。',
    '6. `keep_only: [键...]`：最后按白名单过滤输出。',
    '',
    '节点输出就是整理后的对象本身（不包一层 data/value）；未配置任何变换时原样返回 scope。`outputsFromConfig` 在配置了 `keep_only` 时返回白名单键，否则返回显式声明的输出键（运行时还会包含原 scope 的字段）。',
    '',
    '纯计算节点（`sideEffects: false`）：测试通道正常执行并返回真实结果。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-glue-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    for (const field of ['rename', 'extract', 'template', 'cast'] as const) {
      const map = config[field]
      if (map === undefined) continue
      if (!isPlainObject(map)) {
        push(`${field} 必须是对象`, field)
        continue
      }
      for (const [key, value] of Object.entries(map)) {
        if (field === 'rename' || field === 'extract') {
          if (typeof value !== 'string' || value.trim() === '') push(`${field}.${key} 必须是非空字符串`, `${field}.${key}`)
        } else if (field === 'cast') {
          if (typeof value !== 'string' || !CAST_TYPES.includes(value.trim().toLowerCase() as CastType)) {
            push(`cast.${key} 必须是 ${CAST_TYPES.join('/')} 之一`, `cast.${key}`)
          }
        }
      }
    }
    if (config.keep_only !== undefined) {
      if (!Array.isArray(config.keep_only) || config.keep_only.some((key) => typeof key !== 'string' || key.trim() === '')) {
        push('keep_only 必须是非空字符串数组', 'keep_only')
      }
    }
    return issues
  },
  execute(input, ctx) {
    const config = input.config ?? {}
    const scope: Record<string, unknown> = { ...(input.variables ?? {}) }
    const out: Record<string, unknown> = { ...scope }

    if (isPlainObject(config.rename)) {
      for (const [newKey, oldKey] of Object.entries(config.rename)) {
        if (typeof oldKey !== 'string') continue
        let value: unknown
        if (hasOwn(out, oldKey)) value = out[oldKey]
        else value = input.resolveVariable(oldKey)
        out[newKey] = value === undefined ? null : value
      }
    }

    if (isPlainObject(config.extract)) {
      for (const [key, path] of Object.entries(config.extract)) {
        if (typeof path !== 'string') continue
        if (hasOwn(scope, key)) {
          out[key] = scope[key]
          continue
        }
        const value = input.resolveVariable(path)
        out[key] = value === undefined ? null : value
      }
    }

    if (isPlainObject(config.cast)) {
      for (const [key, type] of Object.entries(config.cast)) {
        if (typeof type !== 'string') continue
        const value = hasOwn(out, key) ? out[key] : input.resolveVariable(key)
        out[key] = castValue(type, value)
      }
    }

    if (isPlainObject(config.template)) {
      for (const [key, template] of Object.entries(config.template)) {
        out[key] = typeof template === 'string' ? input.interpolate(template) : template
      }
    }

    let result: Record<string, unknown> = out
    if (Array.isArray(config.keep_only)) {
      const filtered: Record<string, unknown> = {}
      for (const key of config.keep_only) {
        if (typeof key === 'string' && hasOwn(out, key)) filtered[key] = out[key]
      }
      result = filtered
    }
    ctx.logger.info(`glue 输出 ${Object.keys(result).length} 个字段`)
    return result
  },
}
