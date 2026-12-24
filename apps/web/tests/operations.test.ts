import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import {
  ackMockAlertForTesting,
  cancelMockBackfillForTesting,
  getMockAlertsForTesting,
  getMockBackfillForTesting,
  getMockRunDetailForTesting,
  planMockBackfillForTesting,
  rerunMockRunForTesting,
  setMockAlertsAvailableForTesting,
  startMockBackfillForTesting,
} from '../src/api/mock'
import { BUILTIN_WEB_PLUGINS } from '../src/plugins/builtinRegistry'
import { alertAckOf, alertRunPath, normalizeAlertsResponse } from '../src/utils/alerts'
import { extractRunArtifacts, isHttpUrl } from '../src/utils/artifacts'
import {
  backfillProgress,
  backfillReasonLabel,
  buildBackfillRunParams,
  expandBackfillDateRange,
  inferSlotsFromSchedule,
  isBackfillTerminal,
  localDateString,
  normalizeBackfillSlots,
  parseBackfillDateList,
  parseBackfillParams,
  todayInTimezone,
  legacyBackfillRedirectTarget,
} from '../src/utils/backfill'
import { TRIGGER_TYPE_LABEL } from '../src/utils/format'
import {
  ARTIFACT_RERUN_PARAMS_TEXT,
  canRerunTerminalRun,
  parseRerunParamsOverride,
} from '../src/utils/rerun'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('运行产物提取（artifacts）', () => {
  it('仅接受 http/https；提取 output.artifacts 与常见 URL 字段，声明条目优先且只有声明条目带 nodeKey 才可重跑', () => {
    expect(isHttpUrl('https://example.com/a')).toBe(true)
    expect(isHttpUrl('http://example.com/a')).toBe(true)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('/relative/path')).toBe(false)
    expect(isHttpUrl('')).toBe(false)
    expect(isHttpUrl(123)).toBe(false)

    const artifacts = extractRunArtifacts([
      {
        nodeKey: 'notify',
        title: '发送通知',
        output: {
          artifacts: [
            {
              name: '日报卡片',
              url: 'https://example.com/report/card',
              kind: 'card',
              description: '每日经营日报',
              nodeKey: 'notify',
            },
            { url: 'javascript:alert(1)', name: '坏链接' },
            { url: '/relative', name: '相对地址' },
            { url: 'http://example.com/no-name', kind: 'pdf' },
            'invalid-entry',
          ],
          report_url: 'https://example.com/report.pdf',
          portal_report_url: 'ftp://example.com/portal',
          url: 'https://example.com/other',
        },
      },
      {
        nodeKey: 'export',
        title: '导出报表',
        output: {
          report_url: 'https://example.com/report.pdf',
          portal_report_url: 'https://example.com/portal',
          url: 'https://example.com/report.pdf',
        },
      },
      { nodeKey: 'empty', title: '空节点', output: null },
      { nodeKey: 'text', title: '文本输出', output: 'not-an-object' },
    ])

    expect(artifacts.map((item) => `${item.nodeKey}:${item.name}:${item.url}`)).toEqual([
      'notify:日报卡片:https://example.com/report/card',
      'notify:pdf:http://example.com/no-name',
      'notify:报表:https://example.com/report.pdf',
      'notify:链接:https://example.com/other',
      'export:报表:https://example.com/report.pdf',
      'export:门户报表:https://example.com/portal',
    ])
    const card = artifacts[0]!
    expect(card).toMatchObject({
      declared: true,
      kind: 'card',
      description: '每日经营日报',
      rerunNodeKey: 'notify',
      nodeTitle: '发送通知',
    })
    const pdf = artifacts[1]!
    expect(pdf.declared).toBe(true)
    expect(pdf.rerunNodeKey).toBeNull()
    // 常见 URL 字段不提供重跑目标
    expect(artifacts[2]).toMatchObject({ declared: false, rerunNodeKey: null, kind: null })
    expect(extractRunArtifacts([])).toEqual([])
    expect(extractRunArtifacts(null)).toEqual([])
  })
})

describe('重跑参数与权限（RunDetail 重跑弹窗逻辑）', () => {
  it('parseRerunParamsOverride：留空不覆盖；只接受 JSON 对象；非法 JSON / 数组 / null 给出明确错误', () => {
    expect(parseRerunParamsOverride('   ')).toEqual({ ok: true, params: undefined })
    expect(parseRerunParamsOverride('{"force_resend": true}')).toEqual({
      ok: true,
      params: { force_resend: true },
    })
    expect(parseRerunParamsOverride(ARTIFACT_RERUN_PARAMS_TEXT)).toEqual({
      ok: true,
      params: { force_resend: true },
    })
    expect(parseRerunParamsOverride('{bad')).toMatchObject({ ok: false, error: expect.stringContaining('JSON') })
    expect(parseRerunParamsOverride('[1,2]')).toMatchObject({ ok: false, error: expect.stringContaining('JSON 对象') })
    expect(parseRerunParamsOverride('null')).toMatchObject({ ok: false, error: expect.stringContaining('JSON 对象') })
    expect(parseRerunParamsOverride('"text"')).toMatchObject({ ok: false })
  })

  it('canRerunTerminalRun：需要操作员及以上角色且运行已到终态', () => {
    for (const status of ['success', 'failed', 'cancelled', 'interrupted'] as const) {
      expect(canRerunTerminalRun(status, true)).toBe(true)
      expect(canRerunTerminalRun(status, false)).toBe(false)
    }
    expect(canRerunTerminalRun('pending', true)).toBe(false)
    expect(canRerunTerminalRun('running', true)).toBe(false)
    expect(canRerunTerminalRun(null, true)).toBe(false)
  })
})

describe('批量运行工具（日期/档位/cron 推断/参数占位/终态）', () => {
  it('日期范围与日期列表校验：真实日历日期、去重保序、最多 31 个', () => {
    expect(expandBackfillDateRange('2026-12-22', '2026-12-24')).toEqual({
      ok: true,
      value: ['2026-12-22', '2026-12-23', '2026-12-24'],
    })
    expect(expandBackfillDateRange('2026-12-24', '2026-12-22')).toMatchObject({ ok: false })
    expect(expandBackfillDateRange('2026-02-30', '2026-03-01')).toMatchObject({ ok: false })
    expect(expandBackfillDateRange('2026-01-01', '2026-02-01')).toMatchObject({
      ok: false,
      error: expect.stringContaining('31'),
    })
    expect(parseBackfillDateList('2026-12-24, 2026-12-23 2026-12-24')).toEqual({
      ok: true,
      value: ['2026-12-24', '2026-12-23'],
    })
    expect(parseBackfillDateList('')).toMatchObject({ ok: false })
    expect(parseBackfillDateList('2026/12/24')).toMatchObject({ ok: false })
    expect(parseBackfillDateList('2026-13-01')).toMatchObject({ ok: false })
    expect(
      parseBackfillDateList(
        Array.from({ length: 32 }, (_, i) => {
          const day = new Date(Date.UTC(2026, 10, 1 + i))
          return `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`
        }).join(','),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('31') })
  })

  it('档位归一化：逗号/空白分隔、去重、非法与超数报错', () => {
    expect(normalizeBackfillSlots('10:16, 10:16，02:00')).toEqual({
      ok: true,
      value: ['10:16', '02:00'],
    })
    expect(normalizeBackfillSlots(['10:16', '10:16'])).toEqual({ ok: true, value: ['10:16'] })
    expect(normalizeBackfillSlots('25:00')).toMatchObject({ ok: false })
    expect(normalizeBackfillSlots('')).toMatchObject({ ok: false })
    expect(
      normalizeBackfillSlots(
        Array.from({ length: 13 }, (_, i) => `${String(i).padStart(2, '0')}:00`).join(','),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('12') })
  })

  it('从 cron 推断默认档位（含 10:16）；非 cron 返回空', () => {
    expect(
      inferSlotsFromSchedule({
        kind: 'cron',
        cron: '16 10 * * *',
        timezone: 'Asia/Shanghai',
        misfireGraceSeconds: 300,
        coalesce: true,
      }),
    ).toEqual(['10:16'])
    expect(
      inferSlotsFromSchedule({
        kind: 'cron',
        cron: '30 7 * * 1-5',
        timezone: 'Asia/Shanghai',
        misfireGraceSeconds: 300,
        coalesce: true,
      }),
    ).toEqual(['07:30'])
    expect(inferSlotsFromSchedule({ kind: 'manual', timezone: 'Asia/Shanghai' })).toEqual([])
    expect(inferSlotsFromSchedule(null)).toEqual([])
  })

  it('自定义参数 JSON 校验与批量运行项参数注入/占位符递归替换/自定义覆盖', () => {
    expect(parseBackfillParams('')).toEqual({ ok: true, value: undefined })
    expect(parseBackfillParams('{"force_resend": true}')).toEqual({
      ok: true,
      value: { force_resend: true },
    })
    expect(parseBackfillParams('[1]')).toMatchObject({ ok: false })
    expect(parseBackfillParams('{bad')).toMatchObject({ ok: false })

    expect(buildBackfillRunParams(undefined, '2026-12-24', '10:16')).toEqual({
      date: '20261224',
      run_hhmm: '1016',
      run_ts: '202612241016',
      run_date: '2026-12-24',
    })
    expect(
      buildBackfillRunParams(
        {
          label: '{{date}} {{ slot }} {{date_compact}} {{slot_compact}} {{run_ts}}',
          nested: { list: ['{{date}}', { slot: '{{slot}}' }] },
          region: '全部',
          run_hhmm: '0000',
        },
        '2026-12-24',
        '10:16',
      ),
    ).toEqual({
      date: '20261224',
      run_hhmm: '0000',
      run_ts: '202612241016',
      run_date: '2026-12-24',
      label: '2026-12-24 10:16 20261224 1016 202612241016',
      nested: { list: ['2026-12-24', { slot: '10:16' }] },
      region: '全部',
    })
    expect(backfillReasonLabel('invalid_date')).toBe('日期格式无效')
    expect(backfillReasonLabel('future_date')).toBe('不能补未来日期')
    expect(backfillReasonLabel('invalid_slot')).toBe('档位格式无效')
    expect(backfillReasonLabel(undefined)).toBe('—')
    expect(backfillReasonLabel('custom')).toBe('custom')
    expect(todayInTimezone('Asia/Shanghai', new Date('2026-12-23T16:30:00.000Z'))).toBe('2026-12-24')
  })

  it('终态判断与进度统计：全部项终态或整条记录非 running 时停止轮询', () => {
    expect(
      isBackfillTerminal({
        status: 'running',
        items: [{ date: '2026-12-24', slot: '10:16', status: 'running' }],
      }),
    ).toBe(false)
    expect(
      isBackfillTerminal({
        status: 'running',
        items: [
          { date: '2026-12-24', slot: '10:16', status: 'success' },
          { date: '2026-12-24', slot: '10:17', status: 'skipped' },
        ],
      }),
    ).toBe(true)
    expect(isBackfillTerminal({ status: 'completed', items: [] })).toBe(true)
    expect(isBackfillTerminal({ status: 'cancelled', items: [] })).toBe(true)
    expect(isBackfillTerminal({ status: 'failed', items: [] })).toBe(true)
    expect(isBackfillTerminal(null)).toBe(true)

    expect(
      backfillProgress([
        { date: '2026-12-24', slot: '10:16', status: 'success', runSeq: 5 },
        { date: '2026-12-24', slot: '10:17', status: 'failed', error: 'boom' },
        { date: '2026-12-24', slot: '10:18', status: 'skipped', existingRunSeq: 2 },
        { date: '2026-12-24', slot: '10:19', status: 'invalid', reason: 'future_date' },
        { date: '2026-12-24', slot: '10:20', status: 'pending' },
      ]),
    ).toEqual({
      total: 5,
      pending: 1,
      running: 0,
      success: 1,
      failed: 1,
      skipped: 1,
      invalid: 1,
      cancelled: 0,
      done: 4,
    })
  })
})

describe('mock 重跑（rerunFromNode）', () => {
  it('scope=node 仅重跑目标节点并复用其余成功节点；params 覆盖合并进新运行；triggerType=retry', () => {
    const before = getMockRunDetailForTesting('weekly-rollup', 1)!
    const rerun = rerunMockRunForTesting('weekly-rollup', 1, {
      nodeKey: 'rollup_weekly',
      scope: 'node',
      params: { force_resend: true },
    })
    expect(rerun.jobCode).toBe('weekly-rollup')
    expect(rerun.runSeq).toBeGreaterThan(1)
    expect(rerun.mode).toBe('real')
    expect(rerun.triggerType).toBe('retry')
    expect(rerun.revisionNo).toBe(4)
    expect(rerun.params).toMatchObject({ ...before.params, force_resend: true })
    const collect = rerun.nodes.find((node) => node.nodeKey === 'collect_weekly')!
    expect(collect.status).toBe('success')
    expect(collect.logs[0]).toContain('复用运行 #1')
    const exportNode = rerun.nodes.find((node) => node.nodeKey === 'export_weekly')!
    expect(exportNode.status).toBe('success')
    const target = rerun.nodes.find((node) => node.nodeKey === 'rollup_weekly')!
    expect(target.status).not.toBe('success')
  })

  it('scope=downstream / 默认 scope：目标与其后代重新执行，其他成功节点复用', () => {
    const rerun = rerunMockRunForTesting('weekly-rollup', 1, { nodeKey: 'rollup_weekly' })
    expect(rerun.nodes.find((node) => node.nodeKey === 'collect_weekly')!.status).toBe('success')
    expect(rerun.nodes.find((node) => node.nodeKey === 'collect_weekly')!.logs[0]).toContain('复用运行')
    expect(rerun.nodes.find((node) => node.nodeKey === 'rollup_weekly')!.logs[0]).not.toContain('复用运行')
    const downstream = rerun.nodes.find((node) => node.nodeKey === 'export_weekly')!
    expect(downstream.logs.join('\n')).not.toContain('复用运行')
  })

  it('校验 nodeKey/scope/终态；非终态运行不可重跑', () => {
    expect(() => rerunMockRunForTesting('weekly-rollup', 1, { nodeKey: 'missing' })).toThrow(/不存在/)
    expect(() => rerunMockRunForTesting('weekly-rollup', 1, { nodeKey: '' })).toThrow(/nodeKey/)
    expect(() =>
      rerunMockRunForTesting('weekly-rollup', 1, {
        nodeKey: 'rollup_weekly',
        scope: 'bad' as unknown as 'node',
      }),
    ).toThrow(/scope/)
    expect(() =>
      rerunMockRunForTesting('weekly-rollup', 1, {
        nodeKey: 'rollup_weekly',
        params: [] as unknown as Record<string, unknown>,
      }),
    ).toThrow(/params/)
    // live-watch #1 是运行中的长运行
    expect(() => rerunMockRunForTesting('live-watch', 1, { nodeKey: 'wait_callback' })).toThrow(/尚未结束/)
  })
})

describe('mock 批量运行（plan/start/get/cancel + 已有成功档跳过）', () => {
  it('计划顺序 date-major；invalid_date/future_date/invalid_slot 原因与 skipExisting 行为', () => {
    const items = planMockBackfillForTesting('weekly-rollup', {
      dates: ['2026-02-30', '2999-01-01', '2026-01-05'],
      slots: ['10:16', '25:00', '10:16'],
      skipExisting: true,
    })
    expect(items).toHaveLength(9)
    expect(items.map((item) => `${item.date}|${item.slot}|${item.status}`)).toEqual([
      '2026-02-30|10:16|invalid',
      '2026-02-30|25:00|invalid',
      '2026-02-30|10:16|invalid',
      '2999-01-01|10:16|invalid',
      '2999-01-01|25:00|invalid',
      '2999-01-01|10:16|invalid',
      '2026-01-05|10:16|pending',
      '2026-01-05|25:00|invalid',
      '2026-01-05|10:16|pending',
    ])
    expect(items[0]!.reason).toBe('invalid_date')
    expect(items[3]!.reason).toBe('future_date')
    expect(items[7]!.reason).toBe('invalid_slot')
  })

  it('开始批量运行后按时间推进 item 直到 completed 并生成运行；随后计划按 params.date/run_hhmm 跳过已有档，可取消', () => {
    const now = Date.now()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const today = localDateString(new Date(now))
    const started = startMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['12:34'],
      params: { force_resend: true, note: '{{date}} {{slot}}' },
      skipExisting: false,
    })
    expect(started).toMatchObject({
      jobCode: 'weekly-rollup',
      status: 'running',
      actor: 'admin',
      skipExisting: false,
    })
    expect(started.items[0]).toMatchObject({ date: today, slot: '12:34', status: 'pending' })

    // 计划阶段：尚为 pending（skipExisting=true 时不会被自身 pending 记录干扰）
    const planBefore = planMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['12:34'],
      skipExisting: true,
    })
    expect(planBefore[0]).toMatchObject({ status: 'pending' })

    vi.setSystemTime(now + 1500)
    const done = getMockBackfillForTesting(started.id)
    expect(done.status).toBe('completed')
    expect(done.items[0]).toMatchObject({ status: 'success' })
    expect(typeof done.items[0]!.runSeq).toBe('number')
    const run = getMockRunDetailForTesting('weekly-rollup', done.items[0]!.runSeq!)!
    expect(run.triggerType).toBe('backfill')
    expect(run.mode).toBe('real')
    expect(run.params).toMatchObject({
      date: today.replace(/-/g, ''),
      run_hhmm: '1234',
      run_ts: `${today.replace(/-/g, '')}1234`,
      run_date: today,
      force_resend: true,
      note: `${today} 12:34`,
    })

    const planAfter = planMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['12:34'],
      skipExisting: true,
    })
    expect(planAfter[0]).toMatchObject({
      status: 'skipped',
      existingRunSeq: done.items[0]!.runSeq,
    })
    const planAfterNoSkip = planMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['12:34'],
      skipExisting: false,
    })
    expect(planAfterNoSkip[0]).toMatchObject({ status: 'pending' })
    expect(planAfterNoSkip[0]!.existingRunSeq).toBeUndefined()

    // 取消：运行中的批量运行立即变为 cancelled，剩余 pending 项标 cancelled；幂等
    const second = startMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['13:45'],
      skipExisting: false,
    })
    expect(second.status).toBe('running')
    const cancelled = cancelMockBackfillForTesting(second.id)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.items[0]!.status).toBe('cancelled')
    expect(cancelMockBackfillForTesting(second.id).status).toBe('cancelled')
    expect(() => getMockBackfillForTesting('missing-id')).toThrow(/不存在/)
  })
})

describe('mock 告警（active/history/ack/available）与工具', () => {
  it('normalizeAlertsResponse / alertAckOf / alertRunPath', () => {
    const normalized = normalizeAlertsResponse({
      available: true,
      active: [{ key: 'k1', kind: 'run_failed', job: 'job-a', runSeq: 3 }],
      history: [{ key: 'k2', kind: 'missed_schedule', job: '', runSeq: null }],
      acked: { k1: { by: 'operator', at: '2026-12-24T00:00:00.000Z' }, bad: { by: 1 } as never },
    })
    expect(normalized.active).toHaveLength(1)
    expect(normalized.history).toHaveLength(1)
    expect(normalized.acked).toEqual({ k1: { by: 'operator', at: '2026-12-24T00:00:00.000Z' } })
    expect(alertAckOf(normalized.acked, 'k1')).toMatchObject({ by: 'operator' })
    expect(alertAckOf(normalized.acked, 'missing')).toBeNull()
    expect(alertRunPath({ job: 'job a', runSeq: 3 })).toBe('/runs/job%20a/3')
    expect(alertRunPath({ job: 'job-a', runSeq: null })).toBeNull()
    expect(alertRunPath({ job: '', runSeq: 2 })).toBeNull()
    expect(normalizeAlertsResponse(null)).toEqual({ available: false, active: [], history: [], acked: {} })
  })

  it('mock 告警包含示例 active/history；ack 写入 acked；available 可切换', () => {
    const alerts = getMockAlertsForTesting()
    expect(alerts.available).toBe(true)
    expect(alerts.active.length).toBeGreaterThanOrEqual(2)
    expect(alerts.history.length).toBeGreaterThanOrEqual(1)
    expect(alerts.active.find((item) => item.key === 'failed-report-delivery-3')).toMatchObject({
      job: 'report-delivery',
      runSeq: 3,
      kind: 'run_failed',
    })
    expect(alerts.history.find((item) => item.key === 'resolved-api-health-check-1400')?.resolvedAt).toBeTruthy()

    const key = 'failed-report-delivery-3'
    const acked = ackMockAlertForTesting(key, 'operator')
    expect(acked.key).toBe(key)
    expect(acked.ack.by).toBe('operator')
    expect(Number.isNaN(Date.parse(acked.ack.at))).toBe(false)
    expect(getMockAlertsForTesting().acked[key]).toEqual(acked.ack)
    expect(() => ackMockAlertForTesting('   ')).toThrow(/key/)
    expect(() => ackMockAlertForTesting('x'.repeat(201))).toThrow(/200/)

    setMockAlertsAvailableForTesting(false)
    expect(getMockAlertsForTesting()).toMatchObject({ available: false })
    setMockAlertsAvailableForTesting(true)
    expect(getMockAlertsForTesting()).toMatchObject({ available: true })
  })
})

describe('导航与 client 接口（批量运行/告警/重跑）', () => {
  it('批量运行与告警中心注册为 runs 插件内置导航页', () => {
    const runs = BUILTIN_WEB_PLUGINS.find((plugin) => plugin.pluginId === 'runs')
    expect(runs?.pages.map((page) => `${page.id}:${page.path}:${page.label}:${page.testId ?? ''}`)).toEqual(
      expect.arrayContaining([
        'backfill:/batch-runs:批量运行:nav-backfill',
        'alerts:/alerts:告警中心:nav-alerts',
      ]),
    )
  })

  it('旧 /backfill 重定向到 /batch-runs 并保留查询与 hash；backfill trigger 标签为「批量运行」', () => {
    expect(legacyBackfillRedirectTarget('', '')).toBe('/batch-runs')
    expect(legacyBackfillRedirectTarget('?date=2026-12-24&slot=10%3A16', '#plan')).toBe(
      '/batch-runs?date=2026-12-24&slot=10%3A16#plan',
    )
    expect(legacyBackfillRedirectTarget('job=daily-metrics', 'anchor')).toBe(
      '/batch-runs?job=daily-metrics#anchor',
    )
    expect(TRIGGER_TYPE_LABEL.backfill).toBe('批量运行')
  })

  it('批量运行页用户可见文案使用「批量运行」，不再出现旧称，且包含计划/开始/取消等文案', () => {
    const source = readFileSync(new URL('../src/pages/BackfillPage.tsx', import.meta.url), 'utf8')
    const oldName = '\u8865\u6570'
    expect(source).not.toContain(oldName)
    expect(source).toContain('title="批量运行"')
    expect(source).toContain('按日期与档位批量发起运行，适用于漏跑补跑、历史重跑和批量验证')
    expect(source).toContain('生成运行计划')
    expect(source).toContain('开始批量运行')
    expect(source).toContain('取消批量运行')
    expect(source).toContain('批量运行记录')
    expect(source).toContain('还没有可批量运行的作业')
  })

  it('rerun/backfill/alerts client 方法路径、请求体与响应归一化', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ jobCode: 'job-a', runSeq: 9 }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ date: '2026-12-24', slot: '10:16', status: 'pending' }] }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: 'bf-1' }] }))
      .mockResolvedValueOnce(jsonResponse({ key: 'k/1', ack: { by: 'admin', at: '2026-12-24T01:00:00.000Z' } }))
    vi.stubGlobal('fetch', fetchMock)

    await api.rerunRun('job a', 3, { nodeKey: 'notify', scope: 'node', params: { force_resend: true } })
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/runs/job%20a/3/rerun')
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({
      nodeKey: 'notify',
      scope: 'node',
      params: { force_resend: true },
    })

    const plan = await api.planBackfill('job-a', { dates: ['2026-12-24'], slots: ['10:16'], skipExisting: true })
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/jobs/job-a/backfill/plan')
    expect(plan).toEqual([{ date: '2026-12-24', slot: '10:16', status: 'pending' }])

    const list = await api.listBackfills()
    expect(fetchMock.mock.calls[2]![0]).toBe('/api/backfills')
    expect(list).toEqual([{ id: 'bf-1' }])

    const ack = await api.ackAlert('k/1')
    expect(fetchMock.mock.calls[3]![0]).toBe('/api/alerts/k%2F1/ack')
    expect(fetchMock.mock.calls[3]![1]).toMatchObject({ method: 'POST' })
    expect(ack).toEqual({ by: 'admin', at: '2026-12-24T01:00:00.000Z' })
  })
})
