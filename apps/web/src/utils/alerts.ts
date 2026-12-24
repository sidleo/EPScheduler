import type { AlertAck, AlertEntry, AlertSourceInfo, AlertsResponse } from '../api/types'

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function normalizeSources(value: unknown): AlertSourceInfo[] {
  if (!Array.isArray(value)) return []
  const sources: AlertSourceInfo[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!id) continue
    const label = typeof record.label === 'string' && record.label.trim() !== '' ? record.label.trim() : id
    sources.push({
      id,
      label,
      available: record.available === true,
      lastTickAt: normalizeTimestamp(record.lastTickAt),
      stale: record.stale === true,
    })
  }
  return sources
}

/**
 * 归一化 GET /api/alerts 响应：
 * - 旧版/缺字段时回退为空数组、空 acked、lastTickAt=null、stale=false、source=''、sources=[]；
 * - 新版保留 lastTickAt / stale / source / sources（sources 逐项过滤缺少 id 的脏条目）。
 */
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
    lastTickAt: normalizeTimestamp(input?.lastTickAt),
    stale: input?.stale === true,
    source: typeof input?.source === 'string' ? input.source.trim() : '',
    sources: normalizeSources(input?.sources),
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

/** 告警 kind 的中文标签（覆盖 watchdog 实际 kind 与旧 kind；未知 kind 原样展示）。 */
export const ALERT_KIND_LABEL: Record<string, string> = {
  slot: '档位告警',
  drift: '配置漂移',
  api: '接口/监控异常',
  missed_schedule: '漏跑',
  run_failed: '运行失败',
  run_interrupted: '运行中断',
  node_failed: '节点失败',
  watchdog: '监控异常',
}

export type AlertTone = 'neutral' | 'info' | 'success' | 'danger' | 'warning'

export function alertKindLabel(kind: string | null | undefined): string {
  const key = typeof kind === 'string' ? kind.trim() : ''
  if (!key) return '告警'
  return ALERT_KIND_LABEL[key] ?? key
}

export function alertKindTone(kind: string | null | undefined): AlertTone {
  const key = typeof kind === 'string' ? kind.trim() : ''
  if (key === 'run_failed' || key === 'node_failed' || key === 'api') return 'danger'
  if (key === 'missed_schedule' || key === 'watchdog' || key === 'slot' || key === 'drift') return 'warning'
  if (key === 'run_interrupted') return 'info'
  return 'neutral'
}

/** 告警数据来源的展示名：优先 sources 中的 label，其次按内置 provider id 回退。 */
export function alertSourceLabel(
  data: Pick<AlertsResponse, 'source' | 'sources'> | null | undefined,
): string {
  const source = typeof data?.source === 'string' ? data.source.trim() : ''
  if (!source) return ''
  const found = data?.sources?.find((item) => item.id === source)
  if (found && found.label) return found.label
  if (source === 'watchdogFile') return 'Watchdog 状态文件'
  if (source === 'aggregate') return '多源聚合'
  if (source === 'none') return '无可用监控源'
  return source
}
