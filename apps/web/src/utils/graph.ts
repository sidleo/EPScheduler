import type { EdgeSpec, Issue, JobDraft, NodeSpec, NodeTypeInfo } from '../api/types'
import { buildDefaultConfig } from './schema'

export const NODE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/

export function edgeKey(from: string, to: string): string {
  return `${from}=>${to}`
}

export function deriveNodeBaseKey(typeCode: string): string {
  const last = typeCode.split('.').pop() ?? 'node'
  let base = last.replace(/[^A-Za-z0-9_]/g, '_')
  if (!/^[A-Za-z_]/.test(base)) base = `n_${base}`
  return base || 'node'
}

export function uniqueNodeKey(typeCode: string, nodes: Pick<NodeSpec, 'nodeKey'>[]): string {
  const base = deriveNodeBaseKey(typeCode)
  const existing = new Set(nodes.map((n) => n.nodeKey))
  if (!existing.has(base)) return base
  let i = 2
  while (existing.has(`${base}_${i}`)) i += 1
  return `${base}_${i}`
}

export function nextAutoPosition(index: number): { x: number; y: number } {
  const col = index % 3
  const row = Math.floor(index / 3)
  return { x: 56 + col * 264, y: 48 + row * 148 }
}

export function createNodeFromType(
  type: NodeTypeInfo,
  nodes: Pick<NodeSpec, 'nodeKey'>[],
): NodeSpec {
  return {
    nodeKey: uniqueNodeKey(type.code, nodes),
    typeCode: type.code,
    config: buildDefaultConfig(type.configSchema),
    pos: nextAutoPosition(nodes.length),
  }
}

export type EdgeValidation = { ok: true } | { ok: false; message: string }

/**
 * 校验新增连线：非自环、两端存在、不重复、不形成有向环。
 * ignoreEdgeKey 可用于编辑已有连线时排除自身。
 */
export function validateNewEdge(
  nodes: Pick<NodeSpec, 'nodeKey'>[],
  edges: Pick<EdgeSpec, 'fromNodeKey' | 'toNodeKey'>[],
  from: string,
  to: string,
  ignoreEdgeKey?: string,
): EdgeValidation {
  if (!from || !to) return { ok: false, message: '请选择起点和终点节点' }
  if (from === to) return { ok: false, message: '不能将节点连接到自身' }
  const keys = new Set(nodes.map((n) => n.nodeKey))
  if (!keys.has(from) || !keys.has(to)) return { ok: false, message: '起点或终点节点不存在' }
  const others = ignoreEdgeKey ? edges.filter((e) => edgeKey(e.fromNodeKey, e.toNodeKey) !== ignoreEdgeKey) : edges
  if (others.some((e) => e.fromNodeKey === from && e.toNodeKey === to)) {
    return { ok: false, message: '这两个节点之间已存在连线' }
  }
  // 从 to 出发若能到达 from，则新增 from→to 会形成环
  const adjacency = new Map<string, string[]>()
  for (const edge of others) {
    const list = adjacency.get(edge.fromNodeKey) ?? []
    list.push(edge.toNodeKey)
    adjacency.set(edge.fromNodeKey, list)
  }
  const stack = [to]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (current === from) return { ok: false, message: '这条连线会让流程首尾相连形成循环，请调整起点或终点' }
    if (visited.has(current)) continue
    visited.add(current)
    for (const next of adjacency.get(current) ?? []) stack.push(next)
  }
  return { ok: true }
}

export function addEdgeToGraph(
  graph: JobDraft['graph'],
  from: string,
  to: string,
  condition?: string | null,
): JobDraft['graph'] {
  const cleaned = condition && condition.trim() ? condition.trim() : null
  return {
    ...graph,
    edges: [...graph.edges, { fromNodeKey: from, toNodeKey: to, condition: cleaned }],
  }
}

export function updateEdgeInGraph(
  graph: JobDraft['graph'],
  from: string,
  to: string,
  condition: string | null,
): JobDraft['graph'] {
  const cleaned = condition && condition.trim() ? condition.trim() : null
  return {
    ...graph,
    edges: graph.edges.map((e) =>
      e.fromNodeKey === from && e.toNodeKey === to ? { ...e, condition: cleaned } : e,
    ),
  }
}

export function removeEdgeFromGraph(
  graph: JobDraft['graph'],
  from: string,
  to: string,
): JobDraft['graph'] {
  return {
    ...graph,
    edges: graph.edges.filter((e) => !(e.fromNodeKey === from && e.toNodeKey === to)),
  }
}

export function removeNodeFromGraph(graph: JobDraft['graph'], nodeKey: string): JobDraft['graph'] {
  return {
    nodes: graph.nodes.filter((n) => n.nodeKey !== nodeKey),
    edges: graph.edges.filter((e) => e.fromNodeKey !== nodeKey && e.toNodeKey !== nodeKey),
    hooks: graph.hooks,
  }
}

export function renameNodeInGraph(
  graph: JobDraft['graph'],
  oldKey: string,
  newKey: string,
): JobDraft['graph'] {
  return {
    nodes: graph.nodes.map((n) => (n.nodeKey === oldKey ? { ...n, nodeKey: newKey } : n)),
    edges: graph.edges.map((e) => ({
      ...e,
      fromNodeKey: e.fromNodeKey === oldKey ? newKey : e.fromNodeKey,
      toNodeKey: e.toNodeKey === oldKey ? newKey : e.toNodeKey,
    })),
    hooks: graph.hooks,
  }
}

export interface NodeIssueCount {
  errors: number
  warnings: number
}

export function countIssuesByNode(issues: Issue[] | null | undefined): Record<string, NodeIssueCount> {
  const result: Record<string, NodeIssueCount> = {}
  if (!issues) return result
  for (const issue of issues) {
    if (!issue.nodeKey) continue
    const entry = result[issue.nodeKey] ?? { errors: 0, warnings: 0 }
    if (issue.level === 'error') entry.errors += 1
    else entry.warnings += 1
    result[issue.nodeKey] = entry
  }
  return result
}

export function countIssueLevels(issues: Issue[] | null | undefined): { errors: number; warnings: number } {
  let errors = 0
  let warnings = 0
  for (const issue of issues ?? []) {
    if (issue.level === 'error') errors += 1
    else warnings += 1
  }
  return { errors, warnings }
}

/** 为缺少 pos 的节点补全网格坐标；已有 pos 保持不变。 */
export function ensureNodePositions(
  nodes: Pick<NodeSpec, 'nodeKey' | 'pos'>[],
): Map<string, { x: number; y: number }> {
  const result = new Map<string, { x: number; y: number }>()
  nodes.forEach((node, index) => {
    const pos = node.pos && Number.isFinite(node.pos.x) && Number.isFinite(node.pos.y)
      ? node.pos
      : nextAutoPosition(index)
    result.set(node.nodeKey, pos)
  })
  return result
}

/** 有向图拓扑序（Kahn）；若存在环则把剩余节点按原顺序追加，保证 mock/展示不丢节点。 */
export function topologicalOrder(nodes: Pick<NodeSpec, 'nodeKey'>[], edges: Pick<EdgeSpec, 'fromNodeKey' | 'toNodeKey'>[]): string[] {
  const keys = nodes.map((n) => n.nodeKey)
  const known = new Set(keys)
  const indegree = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const key of keys) {
    indegree.set(key, 0)
    outgoing.set(key, [])
  }
  for (const edge of edges) {
    if (!known.has(edge.fromNodeKey) || !known.has(edge.toNodeKey)) continue
    outgoing.get(edge.fromNodeKey)?.push(edge.toNodeKey)
    indegree.set(edge.toNodeKey, (indegree.get(edge.toNodeKey) ?? 0) + 1)
  }
  const queue = keys.filter((key) => (indegree.get(key) ?? 0) === 0)
  const ordered: string[] = []
  while (queue.length > 0) {
    const current = queue.shift() as string
    ordered.push(current)
    for (const next of outgoing.get(current) ?? []) {
      const deg = (indegree.get(next) ?? 0) - 1
      indegree.set(next, deg)
      if (deg === 0) queue.push(next)
    }
  }
  for (const key of keys) {
    if (!ordered.includes(key)) ordered.push(key)
  }
  return ordered
}
