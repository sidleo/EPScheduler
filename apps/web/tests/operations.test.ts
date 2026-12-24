import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import {
  ackMockAlertForTesting,
  cancelMockBackfillForTesting,
  getMockAlertsForTesting,
  getMockBackfillForTesting,
  getMockRunDetailForTesting,
  getMockRunsForTesting,
  planMockBackfillForTesting,
  rerunMockRunForTesting,
  setMockAlertsAvailableForTesting,
  setMockAlertsStaleForTesting,
  startMockBackfillForTesting,
} from '../src/api/mock'
import { BUILTIN_WEB_PLUGINS } from '../src/registry/builtinRegistry'
import {
  alertAckOf,
  alertKindLabel,
  alertKindTone,
  alertRunPath,
  alertSourceLabel,
  normalizeAlertsResponse,
} from '../src/utils/alerts'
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
} from '../src/utils/batchRuns'
import {
  RUN_STATUS_LABEL,
  TRIGGER_TYPE_LABEL,
  isRunStatus,
  isTriggerType,
} from '../src/utils/format'
import {
  RERUN_PARAMS_PLACEHOLDER,
  canRerunTerminalRun,
  formatArtifactRerunParams,
  parseRerunParamsOverride,
  reusedNodeLabel,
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
  it('只读取显式 output.artifacts，不猜 report_url/portal_report_url/url 等旧字段', () => {
    const artifacts = extractRunArtifacts([
      {
        nodeKey: 'notify',
        title: '通知节点',
        output: {
          report_url: 'https://example.com/report.pdf',
          portal_report_url: 'https://example.com/portal',
          url: 'https://example.com/other',
          artifacts: [
            {
              name: '卡片',
              url: 'https://example.com/card',
              kind: 'card',
              description: '说明',
              rerun: { nodeKey: 'notify', params: { retry_delivery: true } },
            },
            { name: '卡片重复', url: ' https://example.com/card ' },
            { name: '坏链接', url: 'javascript:alert(1)' },
            { name: '相对地址', url: '/relative' },
            { url: 'https://example.com/no-name' },
            { name: '', url: 'https://example.com/empty-name' },
            { name: '无 rerun nodeKey', url: 'https://example.com/rerun-invalid', rerun: { params: { x: 1 } } },
            {
              name: 'rerun params 非对象',
              url: 'https://example.com/rerun-bad-params',
              rerun: { nodeKey: 'notify', params: ['bad'] },
            },
            { name: '共享链接', url: 'https://example.com/shared' },
            'invalid-entry',
          ],
        },
      },
      {
        nodeKey: 'export',
        title: '仅旧字段',
        output: {
          report_url: 'https://example.com/report.pdf',
          portal_report_url: 'https://example.com/portal',
          url: 'https://example.com/other',
          artifacts: [{ name: '共享链接重复', url: 'https://example.com/shared' }],
        },
      },
      {
        nodeKey: 'export2',
        title: '导出附件',
        output: { artifacts: [{ name: '附件', url: 'http://example.com/file.pdf', kind: 'pdf' }] },
      },
      { nodeKey: 'empty', title: '空节点', output: null },
      { nodeKey: 'text', title: '文本输出', output: 'not-an-object' },
      { nodeKey: 'bad-shape', title: '非数组 artifacts', output: { artifacts: { name: 'x', url: 'https://x.test' } } },
    ])
    expect(artifacts.map((item) => `${item.nodeKey}:${item.name}:${item.url}`)).toEqual([
      'notify:卡片:https://example.com/card',
      'notify:无 rerun nodeKey:https://example.com/rerun-invalid',
      'notify:rerun params 非对象:https://example.com/rerun-bad-params',
      'notify:共享链接:https://example.com/shared',
      'export2:附件:http://example.com/file.pdf',
    ])
    expect(artifacts[0]).toMatchObject({
      name: '卡片',
      url: 'https://example.com/card',
      kind: 'card',
      description: '说明',
      nodeKey: 'notify',
      nodeTitle: '通知节点',
      rerun: { nodeKey: 'notify', params: { retry_delivery: true } },
    })
    expect(typeof artifacts[0]!.id).toBe('string')
    expect(artifacts[1]).toMatchObject({ name: '无 rerun nodeKey', kind: null, description: null, rerun: null })
    expect(artifacts[2]).toMatchObject({ rerun: { nodeKey: 'notify' } })
    expect(artifacts[2]!.rerun).not.toHaveProperty('params')
    expect(artifacts[3]).toMatchObject({ rerun: null })
    expect(artifacts[4]).toMatchObject({ kind: 'pdf', description: null, rerun: null, nodeKey: 'export2' })
    // 只有旧 URL 字段、没有显式 artifacts 时不再猜测产物
    expect(
      extractRunArtifacts([
        { nodeKey: 'n', title: 'N', output: { report_url: 'https://example.com/a', portal_report_url: 'https://example.com/b', url: 'https://example.com/c' } },
      ]),
    ).toEqual([])
    expect(extractRunArtifacts([])).toEqual([])
    expect(extractRunArtifacts(null)).toEqual([])
  })

  it('isHttpUrl 仅接受 http/https 绝对地址', () => {
    expect(isHttpUrl('https://example.com/a')).toBe(true)
    expect(isHttpUrl('http://example.com/a')).toBe(true)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('data:text/html,hi')).toBe(false)
    expect(isHttpUrl('/relative/path')).toBe(false)
    expect(isHttpUrl('')).toBe(false)
    expect(isHttpUrl(123)).toBe(false)
  })
  it('mock 示例运行（weekly-rollup #1）输出显式 artifacts 声明，可直接驱动 artifact.rerun', () => {
    const run = getMockRunDetailForTesting('weekly-rollup', 1)!
    const artifacts = extractRunArtifacts(run.nodes)
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]).toMatchObject({
      name: '周报文件',
      url: 'https://example.com/exports/weekly-rollup.xlsx',
      kind: 'excel',
      nodeKey: 'export_weekly',
      nodeTitle: '导出周报',
      rerun: { nodeKey: 'export_weekly', params: { flag: true } },
    })
    expect(run.rerunOf).toBeNull()
    expect(run.nodes.every((node) => node.reused === false && node.reusedFromRunSeq === null)).toBe(true)
  })
})

describe('重跑参数与权限（RunDetail 重跑弹窗逻辑）', () => {
  it('parseRerunParamsOverride：留空不覆盖；只接受 JSON 对象；占位示例为中性参数，不绑定业务 key', () => {
    expect(RERUN_PARAMS_PLACEHOLDER).toBe('{"param": "value"}')
    expect(parseRerunParamsOverride('   ')).toEqual({ ok: true, params: undefined })
    expect(parseRerunParamsOverride(RERUN_PARAMS_PLACEHOLDER)).toEqual({
      ok: true,
      params: { param: 'value' },
    })
    expect(parseRerunParamsOverride('{"retry_delivery": true}')).toEqual({
      ok: true,
      params: { retry_delivery: true },
    })
    expect(parseRerunParamsOverride('{bad')).toMatchObject({ ok: false, error: expect.stringContaining('JSON') })
    expect(parseRerunParamsOverride('[1,2]')).toMatchObject({ ok: false, error: expect.stringContaining('JSON 对象') })
    expect(parseRerunParamsOverride('null')).toMatchObject({ ok: false, error: expect.stringContaining('JSON 对象') })
    expect(parseRerunParamsOverride('"text"')).toMatchObject({ ok: false })
    expect(parseRerunParamsOverride('[]')).toMatchObject({
      ok: false,
      error: expect.stringContaining(RERUN_PARAMS_PLACEHOLDER),
    })
  })

  it('formatArtifactRerunParams：来自 artifact.rerun.params 的预填与解析往返；无参数留空', () => {
    expect(formatArtifactRerunParams(null)).toBe('')
    expect(formatArtifactRerunParams(undefined)).toBe('')
    expect(formatArtifactRerunParams({})).toBe('')
    expect(formatArtifactRerunParams({ params: undefined })).toBe('')
    expect(formatArtifactRerunParams({ params: {} })).toBe('{}')
    const text = formatArtifactRerunParams({ params: { retry_delivery: true, nested: { a: [1, 2] } } })
    expect(text).toContain('"retry_delivery": true')
    expect(parseRerunParamsOverride(text)).toEqual({
      ok: true,
      params: { retry_delivery: true, nested: { a: [1, 2] } },
    })
  })

  it('reusedNodeLabel：节点复用徽标文案与回退', () => {
    expect(reusedNodeLabel({ reused: true, reusedFromRunSeq: 3 })).toBe('复用自 #3')
    expect(reusedNodeLabel({ reused: true, reusedFromRunSeq: null })).toBe('复用自历史节点')
    expect(reusedNodeLabel({ reused: true })).toBe('复用自历史节点')
    expect(reusedNodeLabel({ reused: false, reusedFromRunSeq: 3 })).toBeNull()
    expect(reusedNodeLabel(null)).toBeNull()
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
    expect(parseBackfillParams('{"flag": true}')).toEqual({
      ok: true,
      value: { flag: true },
    })
    expect(parseBackfillParams('[1]')).toMatchObject({ ok: false })
    expect(parseBackfillParams('{bad')).toMatchObject({ ok: false })

    expect(buildBackfillRunParams(undefined, '2026-12-24', '10:16')).toEqual({
      batch: {
        date: '2026-12-24',
        dateCompact: '20261224',
        slot: '10:16',
        slotCompact: '1016',
        runTs: '202612241016',
      },
    })
    expect(
      buildBackfillRunParams(
        {
          label: '{{date}} {{ slot }} {{date_compact}} {{slot_compact}} {{run_ts}}',
          nested: { list: ['{{date}}', { slot: '{{slot}}' }] },
          region: '全部',
          flag: true,
        },
        '2026-12-24',
        '10:16',
      ),
    ).toEqual({
      batch: {
        date: '2026-12-24',
        dateCompact: '20261224',
        slot: '10:16',
        slotCompact: '1016',
        runTs: '202612241016',
      },
      label: '2026-12-24 10:16 20261224 1016 202612241016',
      nested: { list: ['2026-12-24', { slot: '10:16' }] },
      region: '全部',
      flag: true,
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
  it('scope=node 仅重跑目标节点并复用其余成功节点；params 覆盖合并进新运行；triggerType=rerun、rerunOf 与 reused 字段', () => {
    const before = getMockRunDetailForTesting('weekly-rollup', 1)!
    expect(before.rerunOf).toBeNull()
    expect(before.nodes.every((node) => node.reused === false && node.reusedFromRunSeq === null)).toBe(true)
    const rerun = rerunMockRunForTesting('weekly-rollup', 1, {
      nodeKey: 'rollup_weekly',
      scope: 'node',
      params: { retry_delivery: true },
    })
    expect(rerun.jobCode).toBe('weekly-rollup')
    expect(rerun.runSeq).toBeGreaterThan(1)
    expect(rerun.mode).toBe('real')
    expect(rerun.triggerType).toBe('rerun')
    expect(TRIGGER_TYPE_LABEL.rerun).toBe('重跑')
    expect(rerun.revisionNo).toBe(4)
    expect(rerun.params).toMatchObject({ ...before.params, retry_delivery: true })
    expect(rerun.rerunOf).toEqual({
      jobCode: 'weekly-rollup',
      runSeq: 1,
      nodeKey: 'rollup_weekly',
      scope: 'node',
    })
    const collect = rerun.nodes.find((node) => node.nodeKey === 'collect_weekly')!
    expect(collect.status).toBe('success')
    expect(collect.logs[0]).toContain('复用运行 #1')
    expect(collect).toMatchObject({ reused: true, reusedFromRunSeq: 1 })
    const exportNode = rerun.nodes.find((node) => node.nodeKey === 'export_weekly')!
    expect(exportNode.status).toBe('success')
    expect(exportNode).toMatchObject({ reused: true, reusedFromRunSeq: 1 })
    const target = rerun.nodes.find((node) => node.nodeKey === 'rollup_weekly')!
    expect(target.status).not.toBe('success')
    expect(target).toMatchObject({ reused: false, reusedFromRunSeq: null })
  })

  it('scope=downstream / 默认 scope：目标与其后代重新执行，其他成功节点复用并标记 reused', () => {
    const rerun = rerunMockRunForTesting('weekly-rollup', 1, { nodeKey: 'rollup_weekly' })
    const collect = rerun.nodes.find((node) => node.nodeKey === 'collect_weekly')!
    expect(collect.status).toBe('success')
    expect(collect.logs[0]).toContain('复用运行')
    expect(collect).toMatchObject({ reused: true, reusedFromRunSeq: 1 })
    expect(rerun.rerunOf).toEqual({
      jobCode: 'weekly-rollup',
      runSeq: 1,
      nodeKey: 'rollup_weekly',
      scope: 'downstream',
    })
    const target = rerun.nodes.find((node) => node.nodeKey === 'rollup_weekly')!
    expect(target.logs[0]).not.toContain('复用运行')
    expect(target).toMatchObject({ reused: false, reusedFromRunSeq: null })
    const downstream = rerun.nodes.find((node) => node.nodeKey === 'export_weekly')!
    expect(downstream.logs.join('\n')).not.toContain('复用运行')
    expect(downstream).toMatchObject({ reused: false, reusedFromRunSeq: null })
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

  it('开始批量运行后按时间推进 item 直到 completed 并生成运行；随后计划按 params.batch.dateCompact/slotCompact 跳过已有档，可取消', () => {
    const now = Date.now()
    vi.useFakeTimers()
    vi.setSystemTime(now)
    const today = localDateString(new Date(now))
    const started = startMockBackfillForTesting('weekly-rollup', {
      dates: [today],
      slots: ['12:34'],
      params: { flag: true, note: '{{date}} {{slot}}' },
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
      batch: {
        date: today,
        dateCompact: today.replace(/-/g, ''),
        slot: '12:34',
        slotCompact: '1234',
        runTs: `${today.replace(/-/g, '')}1234`,
      },
      flag: true,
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
    expect(normalized.acked).toEqual({ k1: { by: 'operator', at: '2026-12-24T00:00:00.000Z' } })
    expect(alertAckOf(normalized.acked, 'k1')).toMatchObject({ by: 'operator' })
    expect(alertAckOf(normalized.acked, 'missing')).toBeNull()
    expect(alertRunPath({ job: 'job a', runSeq: 3 })).toBe('/runs/job%20a/3')
    expect(alertRunPath({ job: 'job-a', runSeq: null })).toBeNull()
    expect(alertRunPath({ job: '', runSeq: 2 })).toBeNull()
    expect(normalizeAlertsResponse(null)).toEqual({
      available: false,
      active: [],
      history: [],
      acked: {},
      lastTickAt: null,
      stale: false,
      source: '',
      sources: [],
    })
  })

  it('normalizeAlertsResponse 适配 lastTickAt/stale/source/sources；kind 标签/色彩覆盖 slot/drift/api 并保留旧 kind', () => {
    expect(alertKindLabel('slot')).toBe('档位告警')
    expect(alertKindLabel('drift')).toBe('配置漂移')
    expect(alertKindLabel('api')).toBe('接口/监控异常')
    expect(alertKindLabel('missed_schedule')).toBe('漏跑')
    expect(alertKindLabel('run_failed')).toBe('运行失败')
    expect(alertKindLabel('run_interrupted')).toBe('运行中断')
    expect(alertKindLabel('node_failed')).toBe('节点失败')
    expect(alertKindLabel('watchdog')).toBe('监控异常')
    expect(alertKindLabel('custom_kind')).toBe('custom_kind')
    expect(alertKindLabel('')).toBe('告警')
    expect(alertKindTone('slot')).toBe('warning')
    expect(alertKindTone('drift')).toBe('warning')
    expect(alertKindTone('api')).toBe('danger')
    expect(alertKindTone('run_failed')).toBe('danger')
    expect(alertKindTone('missed_schedule')).toBe('warning')
    expect(alertKindTone('run_interrupted')).toBe('info')
    expect(alertKindTone('custom_kind')).toBe('neutral')

    const normalized = normalizeAlertsResponse({
      available: true,
      active: [{ key: 'slot-1', kind: 'slot', job: 'job-a', slot: '10:16' }],
      history: [],
      acked: {},
      lastTickAt: '2026-12-24T03:00:00.000Z',
      stale: true,
      source: 'aggregate',
      sources: [
        { id: 'watchdogFile', label: 'Watchdog 状态文件', available: true, lastTickAt: '2026-12-24T03:00:00.000Z', stale: true },
        { id: '', label: 'bad', available: true, lastTickAt: null, stale: false },
      ],
    })
    expect(normalized).toMatchObject({
      available: true,
      lastTickAt: '2026-12-24T03:00:00.000Z',
      stale: true,
      source: 'aggregate',
      sources: [
        {
          id: 'watchdogFile',
          label: 'Watchdog 状态文件',
          available: true,
          lastTickAt: '2026-12-24T03:00:00.000Z',
          stale: true,
        },
      ],
    })
    // epoch ms 也可归一化为 ISO；null 保留为 null
    expect(normalizeAlertsResponse({ available: true, active: [], history: [], acked: {}, lastTickAt: 1710000000000 as unknown as string }).lastTickAt).toBe('2024-03-09T16:00:00.000Z')
    expect(normalizeAlertsResponse({ available: true, active: [], history: [], acked: {}, lastTickAt: null }).lastTickAt).toBeNull()
    expect(alertSourceLabel(normalized)).toBe('多源聚合')
    expect(
      alertSourceLabel({
        source: 'watchdogFile',
        sources: [{ id: 'watchdogFile', label: 'Watchdog 状态文件', available: true, lastTickAt: null, stale: false }],
      }),
    ).toBe('Watchdog 状态文件')
    expect(alertSourceLabel({ source: 'watchdogFile', sources: [] })).toBe('Watchdog 状态文件')
    expect(alertSourceLabel({ source: 'none', sources: [] })).toBe('无可用监控源')
    expect(alertSourceLabel({ source: '', sources: [] })).toBe('')
  })

  it('mock 告警包含示例 active/history 与 lastTickAt/stale/source/sources；ack 写入 acked；available/stale 可切换', () => {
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
    expect(alerts).toMatchObject({ stale: false, source: 'watchdogFile' })
    expect(typeof alerts.lastTickAt).toBe('string')
    expect(alerts.sources).toEqual([
      {
        id: 'watchdogFile',
        label: 'Watchdog 状态文件',
        available: true,
        lastTickAt: alerts.lastTickAt,
        stale: false,
      },
    ])

    const key = 'failed-report-delivery-3'
    const acked = ackMockAlertForTesting(key, 'operator')
    expect(acked.key).toBe(key)
    expect(acked.ack.by).toBe('operator')
    expect(Number.isNaN(Date.parse(acked.ack.at))).toBe(false)
    expect(getMockAlertsForTesting().acked[key]).toEqual(acked.ack)
    expect(() => ackMockAlertForTesting('   ')).toThrow(/key/)
    expect(() => ackMockAlertForTesting('x'.repeat(201))).toThrow(/200/)

    const tickAt = '2026-12-24T04:00:00.000Z'
    setMockAlertsStaleForTesting(true, tickAt)
    expect(getMockAlertsForTesting()).toMatchObject({
      stale: true,
      lastTickAt: tickAt,
      sources: [{ id: 'watchdogFile', available: true, lastTickAt: tickAt, stale: true }],
    })
    setMockAlertsStaleForTesting(false)
    expect(getMockAlertsForTesting()).toMatchObject({ stale: false })

    setMockAlertsAvailableForTesting(false)
    expect(getMockAlertsForTesting()).toMatchObject({
      available: false,
      active: [],
      history: [],
      lastTickAt: null,
      stale: false,
      source: 'watchdogFile',
      sources: [{ id: 'watchdogFile', label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
    })
    setMockAlertsAvailableForTesting(true)
    expect(getMockAlertsForTesting()).toMatchObject({ available: true })
  })

  it('告警中心 UI 接线：stale + lastTickAt 提示、来源标签、独立 alerts 插件页与 slot/drift/api 标签', () => {
    const page = readFileSync(new URL('../src/pages/AlertsPage.tsx', import.meta.url), 'utf8')
    expect(page).toContain('alerts-stale')
    expect(page).toContain('监控数据可能已过期/失联')
    expect(page).toContain('data.lastTickAt')
    expect(page).toContain('alerts-source')
    expect(page).toContain('alertSourceLabel')
    expect(page).toContain('alertKindLabel')
    expect(page).not.toContain('runs 内置插件页')
    const utils = readFileSync(new URL('../src/utils/alerts.ts', import.meta.url), 'utf8')
    expect(utils).toContain("slot: '档位告警'")
    expect(utils).toContain("drift: '配置漂移'")
    expect(utils).toContain("api: '接口/监控异常'")
    expect(utils).toContain("missed_schedule: '漏跑'")
    expect(utils).toContain("watchdog: '监控异常'")
  })
})

describe('导航与 client 接口（批量运行/告警/重跑）', () => {
  it('批量运行与告警中心拆分为独立 backfill/alerts 内置插件页，runs 只保留运行历史/运行详情', () => {
    const runs = BUILTIN_WEB_PLUGINS.find((plugin) => plugin.pluginId === 'runs')
    const backfill = BUILTIN_WEB_PLUGINS.find((plugin) => plugin.pluginId === 'backfill')
    const alerts = BUILTIN_WEB_PLUGINS.find((plugin) => plugin.pluginId === 'alerts')
    expect(runs?.pages.map((page) => page.id)).toEqual(['runs', 'run-detail'])
    expect(backfill).toMatchObject({ displayName: '批量运行', canDisable: true })
    expect(backfill?.pages.map((page) => `${page.id}:${page.path}:${page.label}:${page.testId ?? ''}`)).toEqual([
      'batch-runs:/batch-runs:批量运行:nav-backfill',
    ])
    expect(alerts).toMatchObject({ displayName: '告警中心', canDisable: true })
    expect(alerts?.pages.map((page) => `${page.id}:${page.path}:${page.label}:${page.testId ?? ''}`)).toEqual([
      'alerts:/alerts:告警中心:nav-alerts',
    ])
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
    const source = readFileSync(new URL('../src/pages/BatchRunsPage.tsx', import.meta.url), 'utf8')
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

    await api.rerunRun('job a', 3, { nodeKey: 'notify', scope: 'node', params: { flag: true } })
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/runs/job%20a/3/rerun')
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'POST' })
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({
      nodeKey: 'notify',
      scope: 'node',
      params: { flag: true },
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


describe('运行历史过滤：status / triggerType（含 plugin 插件触发）', () => {
  it('触发标签包含 plugin「插件触发」；状态/触发方式校验辅助与 RunsPage 过滤接线', () => {
    expect(TRIGGER_TYPE_LABEL.plugin).toBe('插件触发')
    expect(RUN_STATUS_LABEL.failed).toBe('失败')
    expect(isRunStatus('success')).toBe(true)
    expect(isRunStatus('pending')).toBe(true)
    expect(isRunStatus('unknown')).toBe(false)
    expect(isTriggerType('plugin')).toBe(true)
    expect(isTriggerType('rerun')).toBe(true)
    expect(isTriggerType('bad')).toBe(false)
    const page = readFileSync(new URL('../src/pages/RunsPage.tsx', import.meta.url), 'utf8')
    expect(page).toContain('runs-status-filter')
    expect(page).toContain('runs-trigger-filter')
    expect(page).toContain('RUN_STATUS_VALUES')
    expect(page).toContain('TRIGGER_TYPE_VALUES')
    expect(page).toContain('status: statusFilter || undefined')
    expect(page).toContain('triggerType: triggerTypeFilter || undefined')
    expect(page).toContain('status: value ?? null')
    expect(page).toContain('triggerType: value ?? null')
    expect(page).toContain('runs-clear-filters')
    // 状态筛选选项包含全部状态；触发方式选项经 TRIGGER_TYPE_LABEL 显示（含插件触发）
    expect(page).toContain('RUN_STATUS_LABEL[value]')
    expect(page).toContain('TRIGGER_TYPE_LABEL[value]')
  })

  it('client listRuns 透传 status/triggerType（单值）与既有分页/顶层过滤参数', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ items: [], total: 0, page: 2, size: 20 }))
    vi.stubGlobal('fetch', fetchMock)
    await api.listRuns({ jobCode: 'job a', rootOnly: true, status: 'failed', triggerType: 'plugin', page: 2, size: 20 })
    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]), 'http://localhost')
    expect(requestUrl.pathname).toBe('/api/runs')
    expect(requestUrl.searchParams.get('jobCode')).toBe('job a')
    expect(requestUrl.searchParams.get('rootOnly')).toBe('1')
    expect(requestUrl.searchParams.get('status')).toBe('failed')
    expect(requestUrl.searchParams.get('triggerType')).toBe('plugin')
    expect(requestUrl.searchParams.get('page')).toBe('2')
    expect(requestUrl.searchParams.get('size')).toBe('20')
  })

  it('mock getMockRunsForTesting 支持 status / triggerType 过滤并可与 jobCode 组合', () => {
    const success = getMockRunsForTesting({ status: 'success' })
    expect(success.length).toBeGreaterThan(0)
    expect(success.every((run) => run.status === 'success')).toBe(true)
    const cron = getMockRunsForTesting({ triggerType: 'cron' })
    expect(cron.length).toBeGreaterThan(0)
    expect(cron.every((run) => run.triggerType === 'cron')).toBe(true)
    const weeklyCron = getMockRunsForTesting({ jobCode: 'weekly-rollup', triggerType: 'cron', status: 'success' })
    expect(weeklyCron.length).toBeGreaterThan(0)
    expect(weeklyCron.every((run) => run.jobCode === 'weekly-rollup' && run.triggerType === 'cron' && run.status === 'success')).toBe(true)
    // 当前演示数据没有 plugin 触发记录，过滤结果为空且不报错
    expect(getMockRunsForTesting({ triggerType: 'plugin' })).toEqual([])
  })
})
