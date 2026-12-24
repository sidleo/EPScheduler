import type { EdgeSpec, JobDraft, JobVariableType, NodeSpec, NodeTypeInfo } from '../api/types'
import { inferVariableType, isValidVariableKey, previewVariableDefault } from './jobVariables'

export interface VariableOption {
  /** Reference without the surrounding `${...}`, e.g. `p0.data.date`. */
  ref: string
  label: string
  hint?: string
  /** 作业变量元数据（仅 params.* 选项携带；敏感变量不携带默认值预览） */
  type?: JobVariableType
  description?: string
  required?: boolean
  secret?: boolean
  /** 密钥引用名（敏感变量由服务端 secrets 注入；不携带/展示值） */
  secretRef?: string
  hasDefault?: boolean
}

export interface VariableGroup {
  id: string
  label: string
  tag?: string
  options: VariableOption[]
}

export interface TextSelection {
  start: number
  end: number
}

const SAFE_SEGMENT = /^[A-Za-z0-9_$-]+$/

/** Names the runtime exposes in every node scope (see packages/core/src/variables.ts). */
export const BUILTIN_VARIABLES: readonly VariableOption[] = [
  { ref: 'date', label: '当前日期（YYYYMMDD）' },
  { ref: 'sdate', label: '开始日期' },
  { ref: 'yesterday', label: '昨天' },
  { ref: 'edate', label: '结束日期' },
  { ref: 'today_dash', label: '今天（YYYY-MM-DD）' },
  { ref: 'yyyymm', label: '年月（YYYYMM）' },
  { ref: 'yyyy', label: '年' },
  { ref: 'mm', label: '月' },
  { ref: 'dd', label: '日' },
  { ref: 'now', label: '当前时间' },
  { ref: 'ts', label: '时间戳' },
  { ref: 'job_code', label: '作业代号' },
  { ref: 'run_seq', label: '运行序号' },
  { ref: 'trigger_type', label: '触发方式' },
]

/**
 * All upstream ancestors of `nodeKey`: nodes with a directed path to it.
 * Closest parents come first, then graph order; the node itself is excluded.
 */
export function ancestorNodeKeys(nodes: NodeSpec[], edges: EdgeSpec[], nodeKey: string): string[] {
  const nodeByKey = new Map(nodes.map((node) => [node.nodeKey, node]))
  if (!nodeByKey.has(nodeKey)) return []
  const predecessors = new Map<string, string[]>()
  for (const edge of edges) {
    if (!nodeByKey.has(edge.fromNodeKey) || !nodeByKey.has(edge.toNodeKey)) continue
    const list = predecessors.get(edge.toNodeKey) ?? []
    if (!list.includes(edge.fromNodeKey)) list.push(edge.fromNodeKey)
    predecessors.set(edge.toNodeKey, list)
  }
  const distance = new Map<string, number>()
  const queue: Array<{ key: string; distance: number }> = [{ key: nodeKey, distance: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const parent of predecessors.get(current.key) ?? []) {
      if (parent === nodeKey || distance.has(parent)) continue
      distance.set(parent, current.distance + 1)
      queue.push({ key: parent, distance: current.distance + 1 })
    }
  }
  const order = new Map(nodes.map((node, index) => [node.nodeKey, index]))
  return [...distance.keys()].sort((a, b) => {
    const byDistance = (distance.get(a) ?? 0) - (distance.get(b) ?? 0)
    if (byDistance !== 0) return byDistance
    return (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER)
  })
}

/** Declared output fields for a node: static type outputs plus dynamic `output_keys`. */
export function declaredNodeOutputs(node: NodeSpec | undefined, type: NodeTypeInfo | undefined): string[] {
  const fields: string[] = []
  for (const field of type?.outputs ?? []) {
    if (typeof field === 'string' && SAFE_SEGMENT.test(field)) fields.push(field)
  }
  const dynamic = node?.config?.output_keys
  if (Array.isArray(dynamic)) {
    for (const field of dynamic) {
      if (typeof field === 'string' && SAFE_SEGMENT.test(field)) fields.push(field)
    }
  }
  return [...new Set(fields)]
}

/**
 * Build the groups shown in the picker for one node:
 * upstream ancestor outputs, job params and built-in variables.
 */
export function buildVariableGroups(
  draft: JobDraft,
  nodeKey: string,
  nodeTypes: NodeTypeInfo[],
): VariableGroup[] {
  const groups: VariableGroup[] = []
  const nodes = draft.graph.nodes
  const nodeByKey = new Map(nodes.map((node) => [node.nodeKey, node]))
  const typeMap = new Map(nodeTypes.map((type) => [type.code, type]))

  for (const key of ancestorNodeKeys(nodes, draft.graph.edges, nodeKey)) {
    const node = nodeByKey.get(key)
    if (!node) continue
    const type = typeMap.get(node.typeCode)
    const title = (node.title ?? '').trim() || type?.displayName || node.typeCode
    const options: VariableOption[] = [{ ref: `${key}.data`, label: '整个输出' }]
    for (const field of declaredNodeOutputs(node, type)) {
      options.push({ ref: `${key}.data.${field}`, label: field })
    }
    groups.push({ id: `node:${key}`, label: `上游节点 · ${title}（${key}）`, options })
  }

  const defaults =
    draft.defaultParams && typeof draft.defaultParams === 'object' ? draft.defaultParams : {}
  const defs = Array.isArray(draft.variableDefs) ? draft.variableDefs : []
  const seenParamKeys = new Set<string>()
  const paramOptions: VariableOption[] = [{ ref: 'params', label: '全部作业参数' }]

  // 先按 variableDefs 声明顺序：声明但无默认值的变量也要出现在选择器中。
  for (const def of defs) {
    if (!def || typeof def.key !== 'string') continue
    const key = def.key
    if (!isValidVariableKey(key) || !SAFE_SEGMENT.test(key) || seenParamKeys.has(key)) continue
    seenParamKeys.add(key)
    const secretRef = typeof def.secretRef === 'string' && def.secretRef !== '' ? def.secretRef : undefined
    const secret = def.secret === true || secretRef !== undefined
    const hasDefault =
      !secret && Object.prototype.hasOwnProperty.call(defaults, key) && defaults[key] !== undefined
    const value = defaults[key]
    const type: JobVariableType =
      def.type === 'string' || def.type === 'number' || def.type === 'boolean' || def.type === 'json'
        ? def.type
        : hasDefault
          ? inferVariableType(value)
          : 'string'
    const description = typeof def.description === 'string' && def.description.trim() ? def.description.trim() : undefined
    paramOptions.push({
      ref: `params.${key}`,
      label: key,
      type,
      ...(description ? { description } : {}),
      required: def.required === true,
      secret,
      ...(secretRef ? { secretRef } : {}),
      hasDefault,
      hint: secret
        ? secretRef
          ? `密钥引用：${secretRef}`
          : '敏感变量（未配置密钥引用）'
        : hasDefault
          ? `默认值：${previewVariableDefault(value)}`
          : '无默认值，运行时传入',
    })
  }

  // 再补旧 defaultParams 中未声明的 key（按值推断类型）；不丢失嵌套 JSON 值。
  for (const key of Object.keys(defaults)) {
    if (!SAFE_SEGMENT.test(key) || seenParamKeys.has(key)) continue
    seenParamKeys.add(key)
    const value = defaults[key]
    if (value === undefined) continue
    paramOptions.push({
      ref: `params.${key}`,
      label: key,
      type: inferVariableType(value),
      required: false,
      secret: false,
      hasDefault: true,
      hint: `默认值：${previewVariableDefault(value)}`,
    })
  }

  if (paramOptions.length > 1) {
    groups.push({
      id: 'params',
      label: '作业变量',
      tag: '作业变量',
      options: paramOptions,
    })
  }

  groups.push({ id: 'builtin', label: '内置变量', options: BUILTIN_VARIABLES.map((item) => ({ ...item })) })
  return groups
}

/** True when `position` sits between the quotes of a JSON string literal. */
export function isInsideJsonString(text: string, position: number): boolean {
  const limit = Math.max(0, Math.min(position, text.length))
  let inString = false
  let escaped = false
  for (let index = 0; index < limit; index += 1) {
    const ch = text[index]
    if (!inString) {
      if (ch === '"') inString = true
      continue
    }
    if (escaped) {
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      inString = false
    }
  }
  return inString
}

/**
 * Insert `${ref}` at the selection. In JSON text mode, wrap it as a JSON
 * string literal unless the caret is already inside a string.
 */
export function insertTemplateAtCursor(
  value: string,
  selection: TextSelection,
  ref: string,
  mode: 'text' | 'json' = 'text',
): { value: string; cursor: number } {
  const text = value ?? ''
  const start = Math.max(0, Math.min(selection.start, text.length))
  const end = Math.max(start, Math.min(selection.end, text.length))
  const token = `\${${ref}}`
  const snippet = mode === 'json' && !isInsideJsonString(text, start) ? JSON.stringify(token) : token
  return {
    value: text.slice(0, start) + snippet + text.slice(end),
    cursor: start + snippet.length,
  }
}
