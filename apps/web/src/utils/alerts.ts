import type { AlertAck, AlertEntry, AlertsResponse } from '../api/types'

/** 归一化 GET /api/alerts 响应：旧版/缺字段时回退为空数组与空 acked。 */
export function normalizeAlertsResponse(input: Partial<AlertsResponse> | null | undefined): AlertsResponse {
  const acked: Record<string, AlertAck> = {}
  if (input?.acked && typeof input.acked === 'object' && !Array.isArray(input.acked)) {
    for (const [key, value] of Object.entries(input.acked)) {
      if (value && typeof value === 'object' && typeof value.by === 'string' && typeof value.at === 'string') {
        acked[key] = { by: value.by, at: value.at }
      }
    }
  }
  const entries = (value: unknown): AlertEntry[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is AlertEntry =>
            Boolean(item) && typeof item === 'object' && typeof (item as AlertEntry).key === 'string',
        )
      : []
  return {
    available: input?.available === true,
    active: entries(input?.active),
    history: entries(input?.history),
    acked,
  }
}

export function alertAckOf(
  acked: Record<string, AlertAck> | null | undefined,
  key: string,
): AlertAck | null {
  if (!acked || !key) return null
  const ack = acked[key]
  return ack && typeof ack.by === 'string' && typeof ack.at === 'string' ? ack : null
}

/** 告警关联的运行详情路径；缺少 job 或合法 runSeq 时返回 null。 */
export function alertRunPath(alert: Pick<AlertEntry, 'job' | 'runSeq'> | null | undefined): string | null {
  if (!alert) return null
  const job = typeof alert.job === 'string' ? alert.job.trim() : ''
  const runSeq = alert.runSeq
  if (!job || typeof runSeq !== 'number' || !Number.isInteger(runSeq) || runSeq < 1) return null
  return `/runs/${encodeURIComponent(job)}/${runSeq}`
}
