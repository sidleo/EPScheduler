/** Timezone-aware calendar helpers (storage is always UTC ISO; timezone applies to scheduling and built-in date variables). */

export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date())
    return true
  } catch {
    return false
  }
}

export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>()

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = partsFormatterCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
    partsFormatterCache.set(tz, f)
  }
  return f
}

export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts = partsFormatter(tz).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0'
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: weekdayMap[get('weekday')] ?? 0,
  }
}

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0')
}

/** Offset of `tz` relative to UTC at instant `date`, in milliseconds (local - utc). */
export function timezoneOffsetMs(tz: string, date: Date): number {
  const p = zonedParts(date, tz)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

/**
 * Convert a wall-clock time in `tz` to a UTC Date. Handles DST by fixed-point iteration.
 * Out-of-range calendar dates roll over like `Date.UTC` does.
 */
export function zonedTimeToUtc(
  tz: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second)
  let ts = guess
  for (let i = 0; i < 3; i++) {
    const offset = timezoneOffsetMs(tz, new Date(ts))
    const next = guess - offset
    if (next === ts) break
    ts = next
  }
  return new Date(ts)
}

/**
 * Parse a schedule date string into a UTC instant.
 * `YYYY-MM-DD` is midnight in `tz`; strings with an explicit offset/`Z` are taken as-is;
 * other `YYYY-MM-DDTHH:mm[:ss]` wall-clock values are interpreted in `tz`.
 */
export function parseScheduleDate(input: string, tz: string): Date | null {
  if (typeof input !== 'string') return null
  const s = input.trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m) return zonedTimeToUtc(tz, Number(m[1]), Number(m[2]), Number(m[3]))
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (m) {
    return zonedTimeToUtc(tz, Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0'))
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

export interface BuiltinDateVars {
  date: string
  sdate: string
  yesterday: string
  edate: string
  today_dash: string
  yyyymm: string
  yyyy: string
  mm: string
  dd: string
}

/** Calendar-derived built-in variables evaluated at `now` in `tz`. */
export function builtinDateVars(now: Date, tz: string): BuiltinDateVars {
  const p = zonedParts(now, tz)
  const ymd = (y: number, m: number, d: number) => `${pad(y, 4)}${pad(m)}${pad(d)}`
  const todayUtcCalendar = Date.UTC(p.year, p.month - 1, p.day)
  const yest = new Date(todayUtcCalendar - 86400000)
  const first = Date.UTC(p.year, p.month - 1, 1)
  const last = Date.UTC(p.year, p.month, 0)
  const yParts = zonedParts(yest, 'UTC') // calendar arithmetic in UTC to avoid DST issues
  const firstParts = zonedParts(new Date(first), 'UTC')
  const lastParts = zonedParts(new Date(last), 'UTC')
  return {
    date: ymd(p.year, p.month, p.day),
    sdate: ymd(firstParts.year, firstParts.month, firstParts.day),
    yesterday: ymd(yParts.year, yParts.month, yParts.day),
    edate: ymd(lastParts.year, lastParts.month, lastParts.day),
    today_dash: `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`,
    yyyymm: `${pad(p.year, 4)}${pad(p.month)}`,
    yyyy: pad(p.year, 4),
    mm: pad(p.month),
    dd: pad(p.day),
  }
}
