import type { RunStatus } from '../api/types'

export type RerunParamsResult =
  | { ok: true; params: Record<string, unknown> | undefined }
  | { ok: false; error: string }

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
    return { ok: false, error: '参数覆盖必须是 JSON 对象，例如 {"force_resend": true}。' }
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

/** 产物条目预填的重跑参数（通知节点强制重发）。 */
export const ARTIFACT_RERUN_PARAMS_TEXT = '{\n  "force_resend": true\n}'
