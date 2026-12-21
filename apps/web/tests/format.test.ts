import { describe, expect, it } from 'vitest'
import {
  formatDuration,
  formatInterval,
  formatRelative,
  formatUptime,
  hasRole,
  parseJson,
  scheduleSummary,
} from '../src/utils/format'

describe('formatDuration', () => {
  it('按毫秒、秒、分钟、小时输出统一格式', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(undefined)).toBe('—')
    expect(formatDuration(350)).toBe('350ms')
    expect(formatDuration(1500)).toBe('1.5s')
    expect(formatDuration(65_000)).toBe('1m 05s')
    expect(formatDuration(3_780_000)).toBe('1h 03m')
  })
})

describe('formatUptime / formatInterval', () => {
  it('运行时长可读', () => {
    expect(formatUptime(0)).toBe('0 秒')
    expect(formatUptime(65)).toBe('1 分 5 秒')
    expect(formatUptime(90_000)).toBe('1 天 1 小时 0 分')
  })

  it('间隔按整分/小时/天展示', () => {
    expect(formatInterval(3600)).toBe('1 小时')
    expect(formatInterval(900)).toBe('15 分钟')
    expect(formatInterval(90)).toBe('90 秒')
    expect(formatInterval(0)).toBe('—')
  })
})

describe('formatRelative', () => {
  const now = Date.UTC(2026, 11, 21, 8, 0, 0)
  const ago = (ms: number): string => new Date(now - ms).toISOString()
  const later = (ms: number): string => new Date(now + ms).toISOString()

  it('相对时间按分钟/小时/天展示', () => {
    expect(formatRelative(ago(30_000), now)).toBe('刚刚')
    expect(formatRelative(ago(120_000), now)).toBe('2 分钟前')
    expect(formatRelative(ago(3 * 3_600_000), now)).toBe('3 小时前')
    expect(formatRelative(ago(2 * 86_400_000), now)).toBe('2 天前')
  })

  it('远期未来显示「N 天后」，远期过去回退为日期时间', () => {
    expect(formatRelative(later(10 * 86_400_000), now)).toBe('10 天后')
    expect(formatRelative(ago(10 * 86_400_000), now)).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  })

  it('空值返回占位符', () => {
    expect(formatRelative(null, now)).toBe('—')
  })
})

describe('hasRole', () => {
  it('按角色层级判断能力', () => {
    expect(hasRole('admin', 'editor')).toBe(true)
    expect(hasRole('editor', 'operator')).toBe(true)
    expect(hasRole('operator', 'editor')).toBe(false)
    expect(hasRole('viewer', 'viewer')).toBe(true)
    expect(hasRole(null, 'viewer')).toBe(false)
  })
})

describe('scheduleSummary / parseJson', () => {
  it('调度摘要覆盖四种类型', () => {
    expect(scheduleSummary({ kind: 'manual', timezone: 'Asia/Shanghai' })).toBe('手动运行')
    expect(
      scheduleSummary({ kind: 'cron', cron: '0 8 * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: true }),
    ).toBe('每天 08:00')
    expect(
      scheduleSummary({ kind: 'interval', intervalSeconds: 600, timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false }),
    ).toBe('每 10 分钟')
    expect(scheduleSummary({ kind: 'date', runDate: '2027-01-01', timezone: 'UTC' })).toBe('指定日期 2027-01-01')
  })

  it('定时规则翻译为常见运行计划', () => {
    expect(
      scheduleSummary({ kind: 'cron', cron: '30 7 * * 1-5', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: true }),
    ).toBe('工作日 07:30')
    expect(
      scheduleSummary({ kind: 'cron', cron: '0 6 * * 1', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: true }),
    ).toBe('每周一 06:00')
    expect(
      scheduleSummary({ kind: 'cron', cron: '*/15 * * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: true }),
    ).toBe('每 15 分钟')
    expect(
      scheduleSummary({ kind: 'cron', cron: 'complicated rule', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: true }),
    ).toBe('自定义定时')
  })

  it('parseJson 返回可辨别的成功/失败结果', () => {
    expect(parseJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    const bad = parseJson('{bad')
    expect(bad.ok).toBe(false)
  })
})
