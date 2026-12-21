/**
 * task-85 Cron 调度独立黑盒契约：
 * - 5 字段标准 cron（按作业时区计算 nextRunAt）/ 6 字段秒级可选接受；7 字段/越界/畸形 validate 报 invalid_cron；
 * - 启用（POST /api/jobs/:code/enable）校验草稿 schedule：非法 cron → 422 validation_failed（issues 含 invalid_cron），
 *   state 不变（保持 disabled、nextRunAt null）；恢复合法 cron 后可启用并计算 nextRunAt；禁用后 nextRunAt null。
 * 实际按 due 触发的 real 运行由 apps/server/tests/scheduler-cron.test.ts 覆盖；本文件为独立 API/校验契约。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer({ env: { EPS_SCHEDULER_TICK_MS: '100' } })
const admin = () => adminOf(ctx)

function cronSchedule(cron: string, timezone = 'Asia/Shanghai'): any {
  return { kind: 'cron', cron, timezone, misfireGraceSeconds: 60, coalesce: true }
}

function draft(schedule: any): JobDraft {
  return singleNoopDraft(
    { schedule, concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 } },
    { message: 'cron-contract' },
  )
}

function shanghaiParts(date: Date): { hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]))
  return { hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) }
}

describe('Cron 调度契约（validate / enable 校验 / nextRunAt）', () => {
  it('5 字段标准 cron 启用后按作业时区计算未来 nextRunAt（分钟/秒对齐）；6 字段秒级可选接受；非法 7 字段/越界/畸形 validate 返回 invalid_cron；禁用后 nextRunAt null', async () => {
    const code = uniqueCode('cron-valid')
    const schedule = cronSchedule('*/5 * * * *', 'Asia/Shanghai')
    const valid = draft(schedule)
    await createPublishedJob(admin(), code, valid)

    // 启用前 nextRunAt null；enable 校验通过并计算未来时间（分钟为 5 的倍数、秒为 0）
    const before = await admin().get(`/api/jobs/${code}`)
    expect(before.status, describeResponse(before)).toBe(200)
    expect(before.body.nextRunAt, '启用前 nextRunAt 为 null').toBeNull()
    const en = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(en.status, `启用合法 cron：${describeResponse(en)}`).toBe(200)
    expect(en.body.enabled).toBe(true)
    expect(typeof en.body.nextRunAt, `启用后应计算 nextRunAt：${en.text}`).toBe('string')
    const next = Date.parse(en.body.nextRunAt)
    expect(Number.isNaN(next)).toBe(false)
    expect(next).toBeGreaterThan(Date.now() - 5000)
    const parts = shanghaiParts(new Date(next))
    expect(parts.minute % 5, `nextRunAt 分钟应对齐 */5：${en.body.nextRunAt} (Asia/Shanghai ${parts.hour}:${parts.minute}:${parts.second})`).toBe(0)
    expect(parts.second, 'nextRunAt 秒应为 0').toBe(0)

    const dis = await admin().post(`/api/jobs/${code}/disable`, {})
    expect(dis.status, describeResponse(dis)).toBe(200)
    expect(dis.body.nextRunAt, '禁用后 nextRunAt 置空').toBeNull()

    // validate：5 字段 ok；6 字段（秒级可选）ok；7 字段 / 越界 / 畸形 → ok:false 且包含 invalid_cron
    for (const good of ['*/5 * * * *', '*/10 * * * * *']) {
      const res = await admin().post(`/api/jobs/${code}/validate`, draft(cronSchedule(good)))
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `合法 cron "${good}" 应校验通过：${res.text}`).toBe(true)
    }
    for (const bad of ['* * * * * * *', '61 * * * *', '* * *', '99 99 * * *', 'not a cron']) {
      const res = await admin().post(`/api/jobs/${code}/validate`, draft(cronSchedule(bad)))
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body.ok, `非法 cron "${bad}" 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.some((i: any) => i.code === 'invalid_cron'), `非法 cron "${bad}" 应有 invalid_cron issue：${res.text}`).toBe(true)
    }
  }, 30_000)

  it('enable 校验草稿 schedule：保存非法 cron 草稿后启用 → 422 validation_failed（issues 含 invalid_cron）、state 不变（disabled/nextRunAt null）；恢复合法草稿后可启用', async () => {
    const code = uniqueCode('cron-enable')
    const validDraft = draft(cronSchedule('*/5 * * * *'))
    await createPublishedJob(admin(), code, validDraft)
    const badDraft = draft(cronSchedule('61 * * * *'))
    const putBad = await admin().put(`/api/jobs/${code}`, badDraft)
    expect(putBad.status, `保存非法 cron 草稿：${describeResponse(putBad)}`).toBe(200)

    const badEnable = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(badEnable.status, `非法 cron 启用应 422：${describeResponse(badEnable)}`).toBe(422)
    expect(errorShapeOk(badEnable.body), `422 错误体：${badEnable.text}`).toBe(true)
    expect(badEnable.body.error.code, `错误码：${badEnable.text}`).toBe('validation_failed')
    const issues = badEnable.body.error.details?.issues ?? []
    expect(issues.some((i: any) => i.level === 'error' && i.code === 'invalid_cron'), `422 details.issues 应含 invalid_cron：${badEnable.text}`).toBe(true)
    // state 不变
    const afterBad = await admin().get(`/api/jobs/${code}`)
    expect(afterBad.status, describeResponse(afterBad)).toBe(200)
    expect(afterBad.body.enabled, '启用失败保持 disabled').toBe(false)
    expect(afterBad.body.status, '启用失败状态保持').not.toBe('active')
    expect(afterBad.body.nextRunAt, '启用失败 nextRunAt 保持 null').toBeNull()

    // 恢复合法草稿后启用成功
    const putGood = await admin().put(`/api/jobs/${code}`, validDraft)
    expect(putGood.status, describeResponse(putGood)).toBe(200)
    const goodEnable = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(goodEnable.status, `恢复合法 cron 后启用：${describeResponse(goodEnable)}`).toBe(200)
    expect(goodEnable.body.enabled).toBe(true)
    expect(typeof goodEnable.body.nextRunAt).toBe('string')
    expect((await admin().post(`/api/jobs/${code}/disable`, {})).status).toBe(200)
  }, 30_000)
})
