/**
 * 时区换算辅助（只用于断言 nextRunAt 的期望值）。
 */
function partsInZone(epochMs: number, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const map: Record<string, string> = {}
  for (const p of fmt.formatToParts(new Date(epochMs))) map[p.type] = p.value
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  }
}

/** 把某时区的本地墙钟时间换算成 UTC 毫秒（处理 DST 偏移）。 */
export function zonedWallTimeToUtc(
  tz: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
): number {
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0)
  let guess = desiredAsUtc
  for (let i = 0; i < 4; i++) {
    const p = partsInZone(guess, tz)
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const offset = localAsUtc - guess
    const next = desiredAsUtc - offset
    if (next === guess) break
    guess = next
  }
  return guess
}

/** 首个严格晚于 now+minLeadMs 的“每年 1 月 1 日 00:00（tz 本地时间）”时刻。 */
export function nextJan1Midnight(tz: string, nowMs: number, minLeadMs = 500): number {
  const currentYear = partsInZone(nowMs, tz).year
  for (let y = currentYear; y <= currentYear + 2; y++) {
    const utc = zonedWallTimeToUtc(tz, y, 1, 1, 0, 0)
    if (utc > nowMs + minLeadMs) return utc
  }
  throw new Error('无法计算下一个 1 月 1 日')
}

/** 下一个每日 HH:MM（tz 本地时间）。 */
export function nextDailyAt(tz: string, hour: number, minute: number, nowMs: number, minLeadMs = 500): number {
  const p = partsInZone(nowMs, tz)
  for (let add = 0; add <= 3; add++) {
    const base = Date.UTC(p.year, p.month - 1, p.day + add, hour, minute, 0)
    const d = new Date(base)
    const utc = zonedWallTimeToUtc(tz, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute)
    if (utc > nowMs + minLeadMs) return utc
  }
  throw new Error('无法计算下一次每日时刻')
}
