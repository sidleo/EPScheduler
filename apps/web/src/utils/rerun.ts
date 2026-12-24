import type { NodeArtifactRerun, RunStatus } from '../api/types'

export type RerunParamsResult =
  | { ok: true; params: Record<string, unknown> | undefined }
  | { ok: false; error: string }

/** 参数覆盖输入的中性占位示例（不绑定任何业务节点参数）。 */
export const RERUN_PARAMS_PLACEHOLDER = '{"param": "value"}'

/** 解析「参数覆盖（JSON，可选）」：留空表示不覆盖；只接受 JSON 对象。 */
export function parseRerunParamsOverride(text: string): RerunParamsResult {
  const trimmed = text.trim()
  if (!trimmed) return { ok: true, params: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '参数覆盖不是合法的 JSON，请检查括号、引号与逗号。' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `参数覆盖必须是 JSON 对象，例如 ${RERUN_PARAMS_PLACEHOLDER}。` }
  }
  return { ok: true, params: parsed as Record<string, unknown> }
}

/** 仅可操作角色且运行已结束（非 pending/running）时可重跑。 */
export function canRerunTerminalRun(
  status: RunStatus | null | undefined,
  canRun: boolean,
): boolean {
  if (!canRun || !status) return false
  return status !== 'pending' && status !== 'running'
}

/** 把显式 artifact.rerun.params 格式化为弹窗预填文本；未提供参数时留空。 */
export function formatArtifactRerunParams(rerun: Pick<NodeArtifactRerun, 'params'> | null | undefined): string {
  if (!rerun || rerun.params === undefined) return ''
  try {
    return JSON.stringify(rerun.params, null, 2)
  } catch {
    return ''
  }
}

/** 节点复用徽标文案：`复用自 #N`；兼容旧响应缺 reusedFromRunSeq 时给出保守说明。 */
export function reusedNodeLabel(
  node: { reused?: boolean; reusedFromRunSeq?: number | null } | null | undefined,
): string | null {
  if (!node?.reused) return null
  const seq = node.reusedFromRunSeq
  if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 1) return `复用自 #${seq}`
  return '复用自历史节点'
}
