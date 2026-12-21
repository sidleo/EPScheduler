import { Cron } from 'croner'

/** Cron 快捷预设（按常用运行时间；用户在「Cron 表达式」中始终可直接编辑）。 */
export const CRON_PRESETS: Array<{ value: string; label: string }> = [
  { value: '0 2 * * *', label: '每天 02:00' },
  { value: '0 8 * * *', label: '每天 08:00' },
  { value: '30 7 * * 1-5', label: '工作日 07:30' },
  { value: '0 6 * * 1', label: '每周一 06:00' },
  { value: '0 9 * * 1-5', label: '工作日 09:00' },
  { value: '0 * * * *', label: '每小时整点' },
]

export const DEFAULT_CRON_TIMEZONE = 'Asia/Shanghai'

export interface CronValidationResult {
  valid: boolean
  /** 人类可读的错误（为空表示合法） */
  error: string | null
  fieldCount: number
}

/** 校验时区是否为可用的 IANA 时区名称（浏览器 Intl 判断，与后端校验互相独立）。 */
export function isValidTimezone(timezone: string): boolean {
  const value = timezone.trim()
  if (!value) return false
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: value }).format(new Date(0))
    return true
  } catch {
    return false
  }
}

/**
 * 校验 Cron 表达式（5 段：分 时 日 月 周；或 6 段含秒，与后端 croner 一致）：
 * - 先检查段数为 5 或 6（给出具体段数提示）；
 * - 再用 croner 解析语法/取值范围（不创建定时器，仅校验）；
 * - 错误文案面向普通用户，不回显底层异常堆栈。
 */
export function validateCronExpression(expression: string, timezone = DEFAULT_CRON_TIMEZONE): CronValidationResult {
  const trimmed = expression.trim()
  const fieldCount = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0
  if (!trimmed) {
    return { valid: false, fieldCount: 0, error: '请填写 Cron 表达式。' }
  }
  // 与后端/croner 保持一致：支持标准 5 段（分 时 日 月 周）与 6 段（秒 分 时 日 月 周）；
  // 其余段数直接拒绝，避免出现后端可接受但 Web 误拦截的合法表达式。
  if (fieldCount !== 5 && fieldCount !== 6) {
    return {
      valid: false,
      fieldCount,
      error: `需要 5 段（分 时 日 月 周）或 6 段（含秒），当前为 ${fieldCount} 段。`,
    }
  }
  const tz = timezone.trim() && isValidTimezone(timezone) ? timezone.trim() : DEFAULT_CRON_TIMEZONE
  try {
    new Cron(trimmed, { timezone: tz, paused: true })
    return { valid: true, error: null, fieldCount }
  } catch {
    return {
      valid: false,
      fieldCount: 5,
      error: 'Cron 表达式格式有误，请检查每个字段的写法（例如 0 8 * * *）。',
    }
  }
}

/** 按所选时区计算接下来 count 次运行时间（由 croner 处理时区与夏令时）；表达式/时区无效时返回 []。 */
export function previewCronRuns(
  expression: string,
  timezone: string,
  count = 3,
  from: Date = new Date(),
): Date[] {
  const trimmed = expression.trim()
  const tz = timezone.trim()
  if (!trimmed || !tz || !isValidTimezone(tz)) return []
  try {
    const job = new Cron(trimmed, { timezone: tz, paused: true })
    return job.nextRuns(count, from)
  } catch {
    return []
  }
}

/** 将运行时间按所选时区格式化为「YYYY-MM-DD 周X HH:mm」（不依赖运行机器本地时区）。 */
export function formatCronRunTime(date: Date, timezone: string): string {
  const tz = timezone.trim() || DEFAULT_CRON_TIMEZONE
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date)
    const byType: Record<string, string> = {}
    for (const part of parts) byType[part.type] = part.value
    return `${byType.year}-${byType.month}-${byType.day} ${byType.weekday ?? ''} ${byType.hour}:${byType.minute}`.trim()
  } catch {
    return date.toISOString()
  }
}
