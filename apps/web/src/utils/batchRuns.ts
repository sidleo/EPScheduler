import type {
  Backfill,
  BackfillItem,
  BackfillItemStatus,
  ScheduleSpec,
} from '../api/types'
import { previewCronRuns } from './cron'

export const BACKFILL_MAX_DATES = 31
export const BACKFILL_MAX_SLOTS = 12

export const BACKFILL_ITEM_TERMINAL: readonly BackfillItemStatus[] = [
  'success',
  'failed',
  'skipped',
  'invalid',
  'cancelled',
]

export const BACKFILL_ITEM_STATUS_LABEL: Record<string, string> = {
  pending: '等待中',
  running: '运行中',
  success: '成功',
  failed: '失败',
  skipped: '已跳过',
  invalid: '无效',
  cancelled: '已取消',
}

export const BACKFILL_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

export function backfillItemStatusLabel(status: string): string {
  return BACKFILL_ITEM_STATUS_LABEL[status] ?? status
}

export function backfillStatusLabel(status: string): string {
  return BACKFILL_STATUS_LABEL[status] ?? status
}

export const BACKFILL_REASON_LABEL: Record<string, string> = {
  invalid_date: '日期格式无效',
  future_date: '不能补未来日期',
  invalid_slot: '档位格式无效',
}

export function backfillReasonLabel(reason: string | null | undefined): string {
  if (!reason) return '—'
  return BACKFILL_REASON_LABEL[reason] ?? reason
}

/** 旧 `/backfill` 深链兼容：重定向到 `/batch-runs` 并保留查询参数与 hash。 */
export function legacyBackfillRedirectTarget(search = '', hash = ''): string {
  const safeSearch = search.startsWith('?') ? search : search ? `?${search}` : ''
  const safeHash = hash.startsWith('#') ? hash : hash ? `#${hash}` : ''
  return `/batch-runs${safeSearch}${safeHash}`
}

/** 严格校验 YYYY-MM-DD 且为真实日历日期。 */
export function isValidBackfillDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/** 严格校验 HH:MM（00:00–23:59）。 */
export function isValidBackfillSlot(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

export function localDateString(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 按指定 IANA 时区计算「今天」的 YYYY-MM-DD；时区无效时回退运行环境本地日期。 */
export function todayInTimezone(timezone: string | null | undefined, now: Date = new Date()): string {
  const tz = typeof timezone === 'string' ? timezone.trim() : ''
  if (!tz) return localDateString(now)
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now)
    const year = parts.find((part) => part.type === 'year')?.value
    const month = parts.find((part) => part.type === 'month')?.value
    const day = parts.find((part) => part.type === 'day')?.value
    if (year && month && day) return `${year}-${month}-${day}`
  } catch {
    /* 时区无效时回退本地日期 */
  }
  return localDateString(now)
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** 解析逗号/空白分隔的日期列表（去重并保持输入顺序；最多 31 个）。 */
export function parseBackfillDateList(input: string): ParseResult<string[]> {
  const tokens = input
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  const dates: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (!isValidBackfillDate(token)) {
      return { ok: false, error: `日期格式无效：「${token}」应为 YYYY-MM-DD（如 2026-12-24）。` }
    }
    if (!seen.has(token)) {
      seen.add(token)
      dates.push(token)
    }
  }
  if (dates.length === 0) return { ok: false, error: '请至少填写一个日期。' }
  if (dates.length > BACKFILL_MAX_DATES) {
    return { ok: false, error: `一次最多补 ${BACKFILL_MAX_DATES} 个日期，当前为 ${dates.length} 个。` }
  }
  return { ok: true, value: dates }
}

/** 把日期范围 [start, end] 展开为逐日日期（包含两端；最多 31 天）。 */
export function expandBackfillDateRange(start: string, end: string): ParseResult<string[]> {
  if (!isValidBackfillDate(start)) return { ok: false, error: '开始日期格式无效，应为 YYYY-MM-DD。' }
  if (!isValidBackfillDate(end)) return { ok: false, error: '结束日期格式无效，应为 YYYY-MM-DD。' }
  if (start > end) return { ok: false, error: '结束日期不能早于开始日期。' }
  const dates: string[] = []
  const [y, m, d] = start.split('-').map(Number)
  const cursor = new Date(Date.UTC(y, m - 1, d))
  for (;;) {
    const current = `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}-${String(cursor.getUTCDate()).padStart(2, '0')}`
    dates.push(current)
    if (dates.length > BACKFILL_MAX_DATES) {
      return { ok: false, error: `日期范围最多 ${BACKFILL_MAX_DATES} 天，请缩短范围或改用日期列表。` }
    }
    if (current === end) break
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return { ok: true, value: dates }
}

/** 归一化档位（支持逗号分隔文本，去重保序；格式 HH:MM；最多 12 个）。 */
export function normalizeBackfillSlots(input: string | readonly string[]): ParseResult<string[]> {
  const rawTokens = (Array.isArray(input) ? input : String(input).split(/[,，\s]+/))
    .flatMap((item) => String(item).split(/[,，\s]+/))
    .map((item) => item.trim())
    .filter(Boolean)
  const slots: string[] = []
  const seen = new Set<string>()
  for (const token of rawTokens) {
    if (!isValidBackfillSlot(token)) {
      return { ok: false, error: `档位格式无效：「${token}」应为 HH:MM（00:00–23:59，如 10:16）。` }
    }
    if (!seen.has(token)) {
      seen.add(token)
      slots.push(token)
    }
  }
  if (slots.length === 0) return { ok: false, error: '请至少填写一个档位（HH:MM）。' }
  if (slots.length > BACKFILL_MAX_SLOTS) {
    return { ok: false, error: `一次最多 ${BACKFILL_MAX_SLOTS} 个档位，当前为 ${slots.length} 个。` }
  }
  return { ok: true, value: slots }
}

/** 从作业的 cron 调度推断默认档位（按时区取接下来若干次运行时间的 HH:MM，去重排序）。 */
export function inferSlotsFromSchedule(
  schedule: ScheduleSpec | null | undefined,
  from: Date = new Date(),
): string[] {
  if (!schedule || schedule.kind !== 'cron') return []
  const timezone = schedule.timezone?.trim() || 'Asia/Shanghai'
  const runs = previewCronRuns(schedule.cron, timezone, 12, from)
  const slots = new Set<string>()
  for (const run of runs) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(run)
      const hour = parts.find((part) => part.type === 'hour')?.value
      const minute = parts.find((part) => part.type === 'minute')?.value
      if (hour && minute) slots.add(`${hour}:${minute}`)
    } catch {
      /* 忽略无效时区 */
    }
  }
  return [...slots].sort().slice(0, BACKFILL_MAX_SLOTS)
}

/** 解析自定义参数 JSON（空输入表示不覆盖；非对象报错）。 */
export function parseBackfillParams(input: string): ParseResult<Record<string, unknown> | undefined> {
  const trimmed = input.trim()
  if (!trimmed) return { ok: true, value: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '自定义参数不是合法的 JSON，请检查括号、引号与逗号。' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '自定义参数必须是 JSON 对象，例如 {"flag": true}。' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

function replacePlaceholders(value: unknown, tokens: Record<string, string>): unknown {
  if (typeof value === 'string') {
    let output = value
    const pattern = /\{\{\s*(date|date_compact|slot|slot_compact|run_ts)\s*\}\}/g
    for (let i = 0; i < 10; i += 1) {
      const next = output.replace(pattern, (_match, name: string) => tokens[name] ?? '')
      if (next === output) break
      output = next
    }
    return output
  }
  if (Array.isArray(value)) return value.map((item) => replacePlaceholders(item, tokens))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        replacePlaceholders(item, tokens),
      ]),
    )
  }
  return value
}

/**
 * 生成某一批量运行项的运行参数：注入 params.batch = { date, dateCompact, slot, slotCompact, runTs }，
 * 再浅合并自定义参数（自定义参数可覆盖 batch 或其它键），并递归替换自定义参数中的占位符。
 */
export function buildBackfillRunParams(
  custom: Record<string, unknown> | undefined,
  date: string,
  slot: string,
): Record<string, unknown> {
  const dateCompact = date.replace(/-/g, '')
  const slotCompact = slot.replace(':', '')
  const runTs = `${dateCompact}${slotCompact}`
  const base: Record<string, unknown> = {
    batch: {
      date,
      dateCompact,
      slot,
      slotCompact,
      runTs,
    },
  }
  if (!custom) return base
  const tokens: Record<string, string> = {
    date,
    date_compact: dateCompact,
    slot,
    slot_compact: slotCompact,
    run_ts: runTs,
  }
  const resolved = replacePlaceholders(custom, tokens)
  return { ...base, ...(resolved as Record<string, unknown>) }
}

export function isBackfillItemTerminal(status: string): boolean {
  return (BACKFILL_ITEM_TERMINAL as readonly string[]).includes(status)
}

/** 全部项已进入终态，或记录状态本身已不在 pending/running 时视为可停止轮询。 */
export function isBackfillTerminal(
  backfill: Pick<Backfill, 'status' | 'items'> | null | undefined,
): boolean {
  if (!backfill) return true
  if (backfill.status !== 'running') return true
  if (backfill.items.length > 0 && backfill.items.every((item) => isBackfillItemTerminal(item.status))) {
    return true
  }
  return false
}

export interface BackfillProgress {
  total: number
  pending: number
  running: number
  success: number
  failed: number
  skipped: number
  invalid: number
  cancelled: number
  done: number
}

export function backfillProgress(items: readonly BackfillItem[] | null | undefined): BackfillProgress {
  const progress: BackfillProgress = {
    total: 0,
    pending: 0,
    running: 0,
    success: 0,
    failed: 0,
    skipped: 0,
    invalid: 0,
    cancelled: 0,
    done: 0,
  }
  for (const item of items ?? []) {
    progress.total += 1
    switch (item.status) {
      case 'pending':
        progress.pending += 1
        break
      case 'running':
        progress.running += 1
        break
      case 'success':
        progress.success += 1
        break
      case 'failed':
        progress.failed += 1
        break
      case 'skipped':
        progress.skipped += 1
        break
      case 'invalid':
        progress.invalid += 1
        break
      case 'cancelled':
        progress.cancelled += 1
        break
      default:
        break
    }
    if (isBackfillItemTerminal(item.status)) progress.done += 1
  }
  return progress
}
