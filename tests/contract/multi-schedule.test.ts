/**
 * 多组排期 HTTP 契约：schedules 数组输入/输出、旧 schedule 别名兼容与跨排期校验。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createJob, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

describe('多组排期', () => {
  it('接受 schedules 数组并在草稿/摘要返回 schedules 与兼容别名 schedule', async () => {
    const code = uniqueCode('multi-sched')
    await createJob(admin(), code)
    const cronA = { kind: 'cron', cron: '10 10 1 * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: true }
    const cronB = { kind: 'cron', cron: '10 10 * * 1', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: true }
    const draft = singleNoopDraft({ schedules: [cronA, cronB] })
    const put = await admin().put(`/api/jobs/${code}`, draft)
    expect(put.status, describeResponse(put)).toBe(200)
    expect(put.body.draft.schedules).toEqual([cronA, cronB])
    expect(put.body.draft.schedule).toEqual(cronA)
    expect(put.body.schedules).toEqual([cronA, cronB])

    const validated = await admin().post(`/api/jobs/${code}/validate`, draft)
    expect(validated.status, describeResponse(validated)).toBe(200)
    expect(validated.body.ok, JSON.stringify(validated.body.issues)).toBe(true)
    expect((await admin().post(`/api/jobs/${code}/publish`, { message: 'multi' })).status).toBe(200)
    const enabled = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(enabled.status, describeResponse(enabled)).toBe(200)
    expect(typeof enabled.body.nextRunAt).toBe('string')
    expect(enabled.body.schedules).toEqual([cronA, cronB])

    const list = await admin().get(`/api/jobs?page=1&size=100&search=${code}`)
    expect(list.status, describeResponse(list)).toBe(200)
    const row = list.body.items.find((item: any) => item.code === code)
    expect(row.schedules).toEqual([cronA, cronB])
    expect(row.schedule).toEqual(cronA)
    await admin().post(`/api/jobs/${code}/disable`, {})
  })

  it('旧单排期 schedule 输入归一化为 schedules，并在响应中保留别名', async () => {
    const code = uniqueCode('legacy-sched')
    await createJob(admin(), code)
    const cron = { kind: 'cron', cron: '0 8 * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: true }
    const legacyDraft = singleNoopDraft({ schedule: cron })
    expect((legacyDraft as any).schedules).toBeUndefined()
    const put = await admin().put(`/api/jobs/${code}`, legacyDraft)
    expect(put.status, describeResponse(put)).toBe(200)
    expect(put.body.draft.schedules).toEqual([cron])
    expect(put.body.draft.schedule).toEqual(cron)
    expect(put.body.schedules).toEqual([cron])
  })

  it('拒绝空排期、manual 混用、时区不一致与非法 Cron', async () => {
    const code = uniqueCode('multi-invalid')
    await createJob(admin(), code)
    const valid = { kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: true }
    const cases: Array<{ name: string; schedules: any[]; code: string }> = [
      { name: '空排期', schedules: [], code: 'invalid_draft' },
      { name: 'manual 混用', schedules: [{ kind: 'manual', timezone: 'Asia/Shanghai' }, valid], code: 'manual_schedule_combination' },
      { name: '时区不一致', schedules: [valid, { ...valid, timezone: 'UTC' }], code: 'schedule_timezone_mismatch' },
      { name: '非法 Cron', schedules: [valid, { ...valid, cron: 'not a cron' }], code: 'invalid_cron' },
    ]
    for (const item of cases) {
      const draft = singleNoopDraft({ schedules: item.schedules })
      const res = await admin().post(`/api/jobs/${code}/validate`, draft)
      expect(res.status, `${item.name}: ${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${item.name} 应校验失败：${res.text}`).toBe(false)
      expect(
        (res.body.issues ?? []).some((issue: any) => issue.level === 'error' && issue.code === item.code),
        `${item.name}: ${res.text}`,
      ).toBe(true)
    }
  })
})
