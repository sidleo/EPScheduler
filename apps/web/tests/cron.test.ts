import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CRON_TIMEZONE,
  formatCronRunTime,
  isValidTimezone,
  previewCronRuns,
  validateCronExpression,
} from '../src/utils/cron'

describe('Cron 表达式校验（与后端 croner 5/6 段口径一致）', () => {
  it('接受标准 5 段与可选 6 段（含秒）表达式', () => {
    expect(validateCronExpression('0 8 * * *')).toEqual({ valid: true, error: null, fieldCount: 5 })
    expect(validateCronExpression('30 7 * * 1-5')).toMatchObject({ valid: true, fieldCount: 5 })
    expect(validateCronExpression('0 0 8 * * *')).toMatchObject({ valid: true, fieldCount: 6 })
    expect(validateCronExpression('* * * * * *')).toMatchObject({ valid: true, fieldCount: 6 })
    // 多余空白/首尾空白不影响段数判断
    expect(validateCronExpression('  0   8 * * *  ')).toMatchObject({ valid: true, fieldCount: 5 })
  })

  it('空表达式/段数错误（4 段、7 段）给出人类可读错误', () => {
    expect(validateCronExpression('   ')).toMatchObject({ valid: false, error: '请填写 Cron 表达式。', fieldCount: 0 })
    const four = validateCronExpression('0 8 * *')
    expect(four.valid).toBe(false)
    expect(four.fieldCount).toBe(4)
    expect(four.error).toBe('需要 5 段（分 时 日 月 周）或 6 段（含秒），当前为 4 段。')
    const seven = validateCronExpression('0 0 8 * * * *')
    expect(seven).toMatchObject({ valid: false, fieldCount: 7 })
    expect(seven.error).toBe('需要 5 段（分 时 日 月 周）或 6 段（含秒），当前为 7 段。')
  })

  it('5/6 段但语法/取值越界由 croner 拒绝，并返回不泄漏底层异常的提示', () => {
    for (const bad of ['61 8 * * *', '0 25 * * *', '0 8 * * 9', '0 8 * * mon-fri-bad']) {
      const result = validateCronExpression(bad)
      expect(result.valid).toBe(false)
      expect(result.fieldCount).toBe(5)
      expect(result.error).toBe('Cron 表达式格式有误，请检查每个字段的写法（例如 0 8 * * *）。')
    }
    expect(validateCronExpression('0 8 99 * *').valid).toBe(false)
    // 非法时区不用于语法校验的崩溃（回退默认时区校验语法）；时区本身由 isValidTimezone 单独校验
    expect(validateCronExpression('0 8 * * *', 'Mars/Olympus').valid).toBe(true)
  })

  it('isValidTimezone：常见 IANA 时区有效，空/非法返回 false', () => {
    expect(isValidTimezone('Asia/Shanghai')).toBe(true)
    expect(isValidTimezone('UTC')).toBe(true)
    expect(isValidTimezone('America/New_York')).toBe(true)
    expect(isValidTimezone('')).toBe(false)
    expect(isValidTimezone('   ')).toBe(false)
    expect(isValidTimezone('Mars/Olympus')).toBe(false)
    expect(isValidTimezone('Not/AZone')).toBe(false)
  })
})

describe('Cron 未来运行时间预览（按所选时区，croner + Intl）', () => {
  it('5 段表达式按所选时区计算未来 3 次运行时间', () => {
    const from = new Date('2026-12-23T00:00:00Z')
    const shanghai = previewCronRuns('0 8 * * *', 'Asia/Shanghai', 3, from)
    expect(shanghai.map((d) => d.toISOString())).toEqual([
      '2026-12-24T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
      '2026-12-26T00:00:00.000Z',
    ])
    const utc = previewCronRuns('0 8 * * *', 'UTC', 3, from)
    expect(utc.map((d) => d.toISOString())).toEqual([
      '2026-12-23T08:00:00.000Z',
      '2026-12-24T08:00:00.000Z',
      '2026-12-25T08:00:00.000Z',
    ])
  })

  it('6 段（含秒）表达式正确预览秒级运行时间', () => {
    const from = new Date('2026-12-23T00:00:00Z')
    const runs = previewCronRuns('* * * * * *', 'UTC', 3, from)
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2026-12-23T00:00:01.000Z',
      '2026-12-23T00:00:02.000Z',
      '2026-12-23T00:00:03.000Z',
    ])
  })

  it('无效表达式/时区返回空数组，不抛异常', () => {
    expect(previewCronRuns('bad', 'UTC', 3)).toEqual([])
    expect(previewCronRuns('', 'UTC', 3)).toEqual([])
    expect(previewCronRuns('0 8 * * *', '', 3)).toEqual([])
    expect(previewCronRuns('0 8 * * *', 'Mars/Olympus', 3)).toEqual([])
    expect(previewCronRuns('0 8 * * * 2026', 'UTC', 3)).toEqual([])
  })

  it('夏令时切换时区（America/New_York）：预览仍按该时区正确推进且不抛异常', () => {
    // 2027-03-14 美国东部夏令时开始；选取切换前后查看 croner 能稳定给出 3 次有效运行
    const from = new Date('2027-03-13T06:00:00Z')
    const runs = previewCronRuns('30 2 * * *', 'America/New_York', 3, from)
    expect(runs).toHaveLength(3)
    for (const run of runs) {
      expect(run.getTime()).toBeGreaterThan(from.getTime())
      const formatted = formatCronRunTime(run, 'America/New_York')
      expect(formatted).toMatch(/^2027-03-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/)
    }
    expect(runs[0].getTime()).toBeLessThan(runs[1].getTime())
    expect(runs[1].getTime()).toBeLessThan(runs[2].getTime())
  })

  it('formatCronRunTime 按所选时区输出 YYYY-MM-DD 周X HH:mm（不依赖运行机器本地时区）', () => {
    const instant = new Date('2027-01-01T00:00:00Z')
    expect(formatCronRunTime(instant, 'UTC')).toBe('2027-01-01 周五 00:00')
    expect(formatCronRunTime(instant, 'Asia/Shanghai')).toBe('2027-01-01 周五 08:00')
    expect(formatCronRunTime(instant, 'America/New_York')).toBe('2026-12-31 周四 19:00')
    // 非法时区回退 ISO，保证不抛
    expect(formatCronRunTime(instant, 'Mars/Olympus')).toBe('2027-01-01T00:00:00.000Z')
    expect(DEFAULT_CRON_TIMEZONE).toBe('Asia/Shanghai')
  })
})
