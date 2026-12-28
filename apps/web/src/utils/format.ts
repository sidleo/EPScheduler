import dayjs from 'dayjs'
import type {
  NodeStatus,
  PluginInfo,
  Role,
  RunMode,
  RunStatus,
  ScheduleSpec,
  TriggerType,
} from '../api/types'

export const DATE_TIME_FORMAT = 'YYYY-MM-DD HH:mm:ss'
export const DATE_MINUTE_FORMAT = 'YYYY-MM-DD HH:mm'

export function formatDateTime(iso: string | null | undefined, withSeconds = true): string {
  if (!iso) return '—'
  const d = dayjs(iso)
  if (!d.isValid()) return '—'
  return d.format(withSeconds ? DATE_TIME_FORMAT : DATE_MINUTE_FORMAT)
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—'
  if (ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return `${hours}h ${String(restMinutes).padStart(2, '0')}m`
}

export function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '—'
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s} 秒`
  const minutes = Math.floor(s / 60)
  if (minutes < 60) return `${minutes} 分 ${s % 60} 秒`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`
  const days = Math.floor(hours / 24)
  return `${days} 天 ${hours % 24} 小时 ${minutes % 60} 分`
}

export function formatRelative(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '—'
  const t = dayjs(iso)
  if (!t.isValid()) return '—'
  const diff = now - t.valueOf()
  const abs = Math.abs(diff)
  const suffix = diff >= 0 ? '前' : '后'
  if (abs < 45_000) return diff >= 0 ? '刚刚' : '即将'
  if (abs < 3_600_000) return `${Math.max(1, Math.round(abs / 60_000))} 分钟${suffix}`
  if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)} 小时${suffix}`
  if (abs < 7 * 86_400_000) return `${Math.round(abs / 86_400_000)} 天${suffix}`
  if (diff < 0) return `${Math.round(abs / 86_400_000)} 天后`
  return formatDateTime(iso, false)
}

export function shortSha(value: string | null | undefined, length = 10): string {
  if (!value) return '—'
  return value.length > length ? `${value.slice(0, length)}…` : value
}

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  pending: '等待中',
  running: '运行中',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

export const NODE_STATUS_LABEL: Record<NodeStatus, string> = {
  pending: '等待中',
  running: '运行中',
  success: '成功',
  failed: '失败',
  skipped: '已跳过',
  cancelled: '已取消',
}

export const RUN_STATUS_TONE: Record<RunStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  success: 'success',
  failed: 'danger',
  cancelled: 'neutral',
  interrupted: 'warning',
}

export const NODE_STATUS_TONE: Record<NodeStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  success: 'success',
  failed: 'danger',
  skipped: 'neutral',
  cancelled: 'neutral',
}

export type StatusTone = 'neutral' | 'info' | 'success' | 'danger' | 'warning' | 'primary'

export const PLUGIN_STATUS_LABEL: Record<PluginInfo['status'], string> = {
  active: '已启用',
  disabled: '已停用',
  failed: '启用失败',
}

export const ROLE_LABEL: Record<Role, string> = {
  admin: '管理员',
  editor: '编辑者',
  operator: '操作员',
  viewer: '查看者',
}

export const ROLE_DESCRIPTION: Record<Role, string> = {
  admin: '管理用户、插件与系统设置，拥有全部作业与运行权限',
  editor: '在可见作业中编辑、发布、启停作业，并可运行与停止作业',
  operator: '查看自己负责或被授权的作业，可运行、停止与重试作业',
  viewer: '只读查看自己负责或被授权的作业、运行与节点目录',
}

export const ROLE_ORDER: Record<Role, number> = {
  viewer: 0,
  operator: 1,
  editor: 2,
  admin: 3,
}

export function hasRole(userRole: Role | null | undefined, min: Role): boolean {
  if (!userRole) return false
  return ROLE_ORDER[userRole] >= ROLE_ORDER[min]
}

export const RUN_STATUS_VALUES: readonly RunStatus[] = [
  'pending',
  'running',
  'success',
  'failed',
  'cancelled',
  'interrupted',
]

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUS_VALUES as readonly string[]).includes(value)
}

export const TRIGGER_TYPE_LABEL: Record<TriggerType, string> = {
  manual_test: '手动 · 试运行',
  manual_real: '手动 · 正式运行',
  cron: '定时',
  webhook: '外部触发',
  retry: '失败后重试',
  rerun: '重跑',
  plugin: '插件触发',
  backfill: '批量运行',
}

export const TRIGGER_TYPE_VALUES: readonly TriggerType[] = [
  'manual_test',
  'manual_real',
  'cron',
  'webhook',
  'retry',
  'rerun',
  'backfill',
  'plugin',
]

export function isTriggerType(value: unknown): value is TriggerType {
  return typeof value === 'string' && (TRIGGER_TYPE_VALUES as readonly string[]).includes(value)
}

export const MODE_LABEL: Record<RunMode, string> = {
  test: '试运行',
  real: '正式运行',
}

export const SCHEDULE_KIND_LABEL: Record<ScheduleSpec['kind'], string> = {
  manual: '手动运行',
  cron: '定时规则',
  interval: '固定间隔',
  date: '指定日期',
}

export function formatInterval(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${seconds} 秒`
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 把常见的 5 段定时规则翻译成用户能直接读懂的计划描述（如「每天 02:00」「工作日 07:30」）。
 * 无法识别的规则返回 null，由界面回退为「自定义定时」，原始表达式仍保留在详细说明与技术信息中。
 */
export function describeCron(cron: string): string | null {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [min, hour, dom, mon, dow] = parts
  const everyMinutes = /^\*\/(\d+)$/.exec(min)
  if (everyMinutes && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${Number(everyMinutes[1])} 分钟`
  }
  const everyHours = /^\*\/(\d+)$/.exec(hour)
  if (everyHours && min === '0' && dom === '*' && mon === '*' && dow === '*') {
    return `每 ${Number(everyHours[1])} 小时`
  }
  const minute = Number(min)
  const hourNum = Number(hour)
  if (
    !Number.isInteger(minute) ||
    !Number.isInteger(hourNum) ||
    minute < 0 ||
    minute > 59 ||
    hourNum < 0 ||
    hourNum > 23
  ) {
    return null
  }
  if (dom !== '*' || mon !== '*') return null
  const time = `${pad2(hourNum)}:${pad2(minute)}`
  if (dow === '*') return `每天 ${time}`
  if (dow === '1-5') return `工作日 ${time}`
  if (/^[0-7]$/.test(dow)) return `每${WEEKDAY_NAMES[Number(dow) % 7]} ${time}`
  if (/^[0-7](,[0-7])+$/.test(dow)) {
    const days = dow
      .split(',')
      .map((d) => WEEKDAY_NAMES[Number(d) % 7].replace('周', ''))
      .join('、')
    return `每周${days} ${time}`
  }
  return null
}

export function scheduleSummary(schedule: ScheduleSpec | null | undefined): string {
  if (!schedule) return '—'
  switch (schedule.kind) {
    case 'manual':
      return '手动运行'
    case 'cron':
      return describeCron(schedule.cron) ?? '自定义定时'
    case 'interval':
      return `每 ${formatInterval(schedule.intervalSeconds)}`
    case 'date':
      return `指定日期 ${schedule.runDate}`
    default:
      return '—'
  }
}

export function scheduleDetail(schedule: ScheduleSpec | null | undefined): string {
  if (!schedule) return ''
  const tz = schedule.timezone ? `时区 ${schedule.timezone}` : ''
  if (schedule.kind === 'cron') {
    return `${tz}；高级：定时规则 ${schedule.cron}；服务恢复后 ${schedule.misfireGraceSeconds} 秒内仍会补跑；${schedule.coalesce ? '错过的多次运行只补一次' : '错过的运行都会依次补上'}`
  }
  if (schedule.kind === 'interval') {
    return `${tz}；服务恢复后 ${schedule.misfireGraceSeconds} 秒内仍会补跑；${schedule.coalesce ? '错过的多次运行只补一次' : '错过的运行都会依次补上'}`
  }
  return tz
}

export function schedulesSummary(schedules: ScheduleSpec[] | null | undefined): string {
  if (!schedules || schedules.length === 0) return '—'
  return schedules.map((schedule) => scheduleSummary(schedule)).join('；')
}

export function schedulesDetail(schedules: ScheduleSpec[] | null | undefined): string {
  if (!schedules || schedules.length === 0) return ''
  return schedules
    .map((schedule, index) => {
      const detail = scheduleDetail(schedule)
      return schedules.length > 1 ? `排期${index + 1}：${detail}` : detail
    })
    .join('；')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function formatJson(value: unknown): string {
  if (value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

export type ParseJsonResult = { ok: true; value: unknown } | { ok: false; error: string }

export function parseJson(text: string): ParseJsonResult {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'JSON 格式无效'
    return { ok: false, error: message }
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function pluralCount(n: number, unit: string): string {
  return `${n} ${unit}`
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  return '发生未知错误'
}

export function isRunActive(status: RunStatus | null | undefined): boolean {
  return status === 'pending' || status === 'running'
}

export function isNodeActive(status: NodeStatus | null | undefined): boolean {
  return status === 'pending' || status === 'running'
}
