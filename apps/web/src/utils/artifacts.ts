import type { NodeRun } from '../api/types'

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
  /** 是否来自 output.artifacts 声明（未声明的常见 URL 字段为 false） */
  declared: boolean
  /** 声明条目显式携带 nodeKey 时的重跑目标；否则 null（不显示重跑按钮） */
  rerunNodeKey: string | null
}

const COMMON_URL_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'report_url', label: '报表' },
  { key: 'portal_report_url', label: '门户报表' },
  { key: 'url', label: '链接' },
]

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

/**
 * 从运行各节点的 output 中提取产物：
 * 1) output.artifacts（[{ name, url, kind?, description?, nodeKey? }]，url 仅 http/https）；
 * 2) 常见 URL 字段 report_url / portal_report_url / url（仅 http/https）。
 * 同一节点内相同 URL 只保留一条（声明的 artifacts 条目优先）。
 */
export function extractRunArtifacts(
  nodes: ReadonlyArray<Pick<NodeRun, 'nodeKey' | 'title' | 'output'>> | null | undefined,
): RunArtifact[] {
  const result: RunArtifact[] = []
  const seen = new Set<string>()
  for (const node of nodes ?? []) {
    const output = asRecord(node.output)
    if (!output) continue
    const nodeTitle = nonEmptyString(node.title) ?? node.nodeKey
    const push = (artifact: RunArtifact): void => {
      const key = `${node.nodeKey}|${artifact.url}`
      if (seen.has(key)) return
      seen.add(key)
      result.push(artifact)
    }
    if (Array.isArray(output.artifacts)) {
      output.artifacts.forEach((raw, index) => {
        const entry = asRecord(raw)
        if (!entry) return
        const url = entry.url
        if (!isHttpUrl(url)) return
        const kind = nonEmptyString(entry.kind)
        const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.title) ?? kind ?? `产物 ${index + 1}`
        push({
          id: `${node.nodeKey}|declared|${index}|${url.trim()}`,
          name,
          url: url.trim(),
          kind,
          description: nonEmptyString(entry.description),
          nodeKey: node.nodeKey,
          nodeTitle,
          declared: true,
          rerunNodeKey: nonEmptyString(entry.nodeKey),
        })
      })
    }
    for (const field of COMMON_URL_FIELDS) {
      const url = output[field.key]
      if (!isHttpUrl(url)) continue
      push({
        id: `${node.nodeKey}|${field.key}|${url.trim()}`,
        name: field.label,
        url: url.trim(),
        kind: null,
        description: null,
        nodeKey: node.nodeKey,
        nodeTitle,
        declared: false,
        rerunNodeKey: null,
      })
    }
  }
  return result
}
