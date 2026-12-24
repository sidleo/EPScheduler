import type { NodeArtifactRerun, NodeRun } from '../api/types'

export interface RunArtifact {
  /** 在当前运行产物列表中稳定唯一（节点 + 归一后的 URL） */
  id: string
  name: string
  url: string
  kind: string | null
  description: string | null
  /** 产出该产物的节点 */
  nodeKey: string
  nodeTitle: string
  /** 显式声明的重跑动作（nodeKey + 可选 params）；未声明时为 null */
  rerun: NodeArtifactRerun | null
}

/** 仅接受 http/https 绝对地址（拒绝 javascript:、data: 与相对路径）。 */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!/^https?:\/\//i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function parseArtifactRerun(value: unknown): NodeArtifactRerun | null {
  const record = asRecord(value)
  if (!record) return null
  const nodeKey = nonEmptyString(record.nodeKey)
  if (!nodeKey) return null
  if (record.params !== undefined && record.params !== null) {
    const params = asRecord(record.params)
    if (params) return { nodeKey, params }
  }
  return { nodeKey }
}

/**
 * 从运行各节点的 output 中提取显式产物：
 * 只读取 output.artifacts 数组，条目形状 `{ name, url, kind?, description?, rerun?: { nodeKey, params? } }`；
 * 仅接受 http/https url，丢弃不合法条目与重复 URL（按收集顺序先到先得）。
 * 不猜测未声明的旧 URL 字段。
 */
export function extractRunArtifacts(
  nodes: ReadonlyArray<Pick<NodeRun, 'nodeKey' | 'title' | 'output'>> | null | undefined,
): RunArtifact[] {
  const result: RunArtifact[] = []
  const seenUrls = new Set<string>()
  for (const node of nodes ?? []) {
    const output = asRecord(node.output)
    if (!output || !Array.isArray(output.artifacts)) continue
    const nodeTitle = nonEmptyString(node.title) ?? node.nodeKey
    output.artifacts.forEach((raw, index) => {
      const entry = asRecord(raw)
      if (!entry) return
      const url = entry.url
      if (!isHttpUrl(url)) return
      const name = nonEmptyString(entry.name)
      // 显式契约要求 name 与 url 均为非空字符串；不合法条目直接丢弃
      if (!name) return
      const normalizedUrl = url.trim()
      if (seenUrls.has(normalizedUrl)) return
      seenUrls.add(normalizedUrl)
      result.push({
        id: `${node.nodeKey}|artifact|${index}|${normalizedUrl}`,
        name,
        url: normalizedUrl,
        kind: nonEmptyString(entry.kind),
        description: nonEmptyString(entry.description),
        nodeKey: node.nodeKey,
        nodeTitle,
        rerun: parseArtifactRerun(entry.rerun),
      })
    })
  }
  return result
}
