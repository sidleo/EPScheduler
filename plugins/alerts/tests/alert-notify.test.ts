import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateJsonSchema } from '@epscheduler/core'
import type { NodeRunInfo } from '@epscheduler/sdk'
import {
  ALERT_DEFAULT_FEISHU_BASE_URL,
  ALERT_EVENT,
  ALERT_MAX_CHANNELS,
  ALERT_NODE_CODE,
  ALERT_NODE_VERSION,
  ALERT_PLUGIN_NAME,
  ALERT_PLUGIN_VERSION,
  alertNotifyNode,
  buildAlertPayload,
  buildAlertText,
  buildRunDetailUrl,
  executeAlertNotify,
  normalizeFeishuBaseUrl,
  receiveIdTypeFor,
  validateAlertNotifyConfig,
} from '../src/index.js'

function makeRunInfo(overrides: Partial<NodeRunInfo> = {}): NodeRunInfo {
  return {
    jobCode: 'daily-report',
    jobName: '日报任务',
    runSeq: 12,
    mode: 'real',
    triggerType: 'cron',
    source: { kind: 'node', nodeKey: 'summarize', title: '汇总', typeCode: 'general.code' },
    ...overrides,
  }
}

function makeLogger() {
  const lines: string[] = []
  const push = (level: string, message: string) => {
    lines.push(`${level} ${message}`)
  }
  return {
    lines,
    logger: {
      debug: (message: string) => push('debug', message),
      info: (message: string) => push('info', message),
      warn: (message: string) => push('warn', message),
      error: (message: string) => push('error', message),
      log: (line: string) => lines.push(line),
    },
  }
}

function makeCtx(
  runInfo: NodeRunInfo | undefined,
  options: { signal?: AbortSignal; mode?: 'test' | 'real' } = {},
) {
  const log = makeLogger()
  const ctx = {
    jobCode: runInfo?.jobCode ?? 'fallback-job',
    runSeq: runInfo?.runSeq ?? 7,
    nodeKey: 'alert-node',
    mode: runInfo?.mode ?? options.mode ?? 'real',
    variables: {},
    signal: options.signal ?? new AbortController().signal,
    logger: log.logger,
    ...(runInfo ? { runInfo } : {}),
  }
  return { ctx, log }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function tokenBody(token = 't-test-token') {
  return { code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }
}

function messageBody(messageId = 'om_test_message') {
  return { code: 0, msg: 'success', data: { message_id: messageId } }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('alerts.notify fixed copy and payload', () => {
  it('builds the fixed text with link, source, outcome and failed nodes', () => {
    const runInfo = makeRunInfo({
      outcome: {
        status: 'failed',
        failedNodes: [
          { nodeKey: 'summarize', title: '汇总' },
          { nodeKey: 'export', title: '导出' },
        ],
      },
    })
    const text = buildAlertText(runInfo, { publicWebUrl: 'https://eps.example.com/' })
    expect(text).toBe(
      [
        '【EPScheduler 告警】',
        '作业：日报任务（daily-report）',
        '运行：#12',
        '模式：正式运行',
        '来源：节点 汇总（summarize）',
        '结果：失败',
        '失败节点：汇总（summarize）、导出（export）',
        '[查看运行详情](https://eps.example.com/runs/daily-report/12)',
      ].join('\n'),
    )
  })

  it('omits the link line when the public base URL is absent and handles hook sources', () => {
    const flow = makeRunInfo()
    const noLink = buildAlertText(flow, {})
    expect(noLink).not.toContain('查看运行详情')
    expect(noLink).not.toContain('结果：')

    const hook = makeRunInfo({
      source: { kind: 'hook', event: 'on_success', title: '成功通知', typeCode: 'alerts.notify' },
      outcome: { status: 'success', failedNodes: [] },
    })
    const hookText = buildAlertText(hook, { publicWebUrl: 'https://eps.example.com' })
    expect(hookText).toContain('来源：作业钩子 on_success（成功通知）')
    expect(hookText).toContain('结果：成功')
    expect(hookText).not.toContain('失败节点：')
    expect(hookText).toContain('[查看运行详情](https://eps.example.com/runs/daily-report/12)')
    expect(buildRunDetailUrl('', 'daily-report', 12)).toBeUndefined()
  })

  it('builds the fixed webhook payload schema', () => {
    const runInfo = makeRunInfo({
      outcome: { status: 'failed', failedNodes: [{ nodeKey: 'a', title: '节点A' }] },
    })
    const payload = buildAlertPayload(runInfo, { publicWebUrl: 'https://eps.example.com' })
    expect(payload).toEqual({
      schemaVersion: 1,
      event: ALERT_EVENT,
      text: buildAlertText(runInfo, { publicWebUrl: 'https://eps.example.com' }),
      job: { code: 'daily-report', name: '日报任务' },
      run: {
        seq: 12,
        mode: 'real',
        triggerType: 'cron',
        url: 'https://eps.example.com/runs/daily-report/12',
      },
      source: { kind: 'node', nodeKey: 'summarize', title: '汇总', typeCode: 'general.code' },
      outcome: { status: 'failed', failedNodes: [{ nodeKey: 'a', title: '节点A' }] },
    })
    const withoutLink = buildAlertPayload(makeRunInfo(), {})
    expect(withoutLink.run.url).toBeNull()
    expect(withoutLink.outcome).toBeNull()
  })

  it('falls back to ctx fields when runInfo is absent', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.job).toEqual({ code: 'fallback-job', name: 'fallback-job' })
      expect(body.run).toEqual({ seq: 7, mode: 'real', triggerType: 'unknown', url: null })
      expect(body.source).toEqual({ kind: 'node', nodeKey: 'alert-node', title: 'alert-node', typeCode: ALERT_NODE_CODE })
      expect(body.outcome).toBeNull()
      expect(body.text).toContain('【EPScheduler 告警】')
      expect(body.text).toContain('作业：fallback-job（fallback-job）')
      expect(body.text).toContain('运行：#7')
      expect(body.text).toContain('来源：节点 alert-node（alert-node）')
      expect(body.text).not.toContain('查看运行详情')
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx } = makeCtx(undefined)
    const out = await executeAlertNotify({ channels: [{ type: 'webhook', target: 'https://hooks.example.test/fallback' }] }, ctx, {})
    expect(out.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('alerts.notify sending', () => {
  it('sends a Feishu group alert via tenant token and chat_id', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        expect(JSON.parse(String(init?.body))).toEqual({ app_id: 'cli_app', app_secret: 'app-secret-value' })
        return jsonResponse(tokenBody('t-tenant-token'))
      }
      if (url === 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id') {
        return jsonResponse(messageBody('om_group_1'))
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const runInfo = makeRunInfo()
    const { ctx, log } = makeCtx(runInfo)
    const out = await executeAlertNotify(
      { channels: [{ type: 'feishu_group', target: 'oc_group_123' }] },
      ctx,
      {
        EPS_FEISHU_APP_ID: 'cli_app',
        EPS_FEISHU_APP_SECRET: 'app-secret-value',
        EPS_PUBLIC_WEB_URL: 'https://eps.example.com',
      },
    )
    expect(out).toEqual({
      ok: true,
      sent: 1,
      failed: 0,
      results: [{ index: 0, type: 'feishu_group', ok: true, messageId: 'om_group_1', status: 200 }],
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const send = calls[1]!
    expect(send.url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id')
    expect((send.init.headers as Record<string, string>).authorization).toBe('Bearer t-tenant-token')
    expect((send.init.headers as Record<string, string>)['content-type']).toContain('application/json')
    expect(send.init.method).toBe('POST')
    expect(send.init.signal).toBeInstanceOf(AbortSignal)
    const body = JSON.parse(String(send.init.body))
    expect(body.receive_id).toBe('oc_group_123')
    expect(body.msg_type).toBe('text')
    expect(JSON.parse(body.content)).toEqual({
      text: buildAlertText(runInfo, { publicWebUrl: 'https://eps.example.com' }),
    })
    const logs = log.lines.join('\n')
    expect(logs).toContain('渠道[0]（feishu_group）发送成功')
    expect(logs).not.toContain('oc_group_123')
    expect(logs).not.toContain('app-secret-value')
    expect(logs).not.toContain('t-tenant-token')
  })

  it('sends Feishu personal alerts with email and open_id receive_id_type and a custom base URL', async () => {
    const messageCalls: Array<{ url: string; body: Record<string, any> }> = []
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        expect(url).toBe('https://feishu.example.test/open-apis/auth/v3/tenant_access_token/internal')
        return jsonResponse(tokenBody('t-shared-token'))
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        messageCalls.push({ url, body: JSON.parse(String(init?.body)) })
        return jsonResponse(messageBody(`om_personal_${messageCalls.length}`))
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx } = makeCtx(makeRunInfo())
    const out = await executeAlertNotify(
      {
        channels: [
          { type: 'feishu_user', target: 'alice@example.com' },
          { type: 'feishu_user', target: 'ou_user_123' },
        ],
      },
      ctx,
      {
        EPS_FEISHU_APP_ID: 'cli_app',
        EPS_FEISHU_APP_SECRET: 'app-secret-value',
        EPS_FEISHU_BASE_URL: 'https://feishu.example.test/',
      },
    )
    expect(out.ok).toBe(true)
    expect(out.sent).toBe(2)
    expect(out.failed).toBe(0)
    expect(out.results.map((result) => result.messageId).sort()).toEqual(['om_personal_1', 'om_personal_2'])
    const tokenCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('tenant_access_token'))
    expect(tokenCalls).toHaveLength(1)
    expect(messageCalls.map((call) => call.url).sort()).toEqual(
      [
        'https://feishu.example.test/open-apis/im/v1/messages?receive_id_type=email',
        'https://feishu.example.test/open-apis/im/v1/messages?receive_id_type=open_id',
      ].sort(),
    )
    const emailCall = messageCalls.find((call) => call.body.receive_id === 'alice@example.com')!
    const openIdCall = messageCalls.find((call) => call.body.receive_id === 'ou_user_123')!
    expect(emailCall.url).toContain('receive_id_type=email')
    expect(openIdCall.url).toContain('receive_id_type=open_id')
    expect(emailCall.body.msg_type).toBe('text')
    expect(openIdCall.body.msg_type).toBe('text')
    expect(receiveIdTypeFor('feishu_group', 'oc_1')).toBe('chat_id')
    expect(receiveIdTypeFor('feishu_user', 'ou_1')).toBe('open_id')
    expect(receiveIdTypeFor('feishu_user', 'a@b.co')).toBe('email')
    expect(normalizeFeishuBaseUrl(undefined)).toBe(ALERT_DEFAULT_FEISHU_BASE_URL)
    expect(normalizeFeishuBaseUrl(' https://x.test// ')).toBe('https://x.test')
  })

  it('posts the fixed JSON payload to a webhook and treats 2xx as success', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      expect(String(input)).toBe('https://hooks.example.test/alert?token=hook-secret-key')
      expect(init?.method).toBe('POST')
      expect((init?.headers as Record<string, string>)['content-type']).toContain('application/json')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const runInfo = makeRunInfo({ mode: 'test' })
    const { ctx, log } = makeCtx(runInfo)
    const out = await executeAlertNotify(
      { channels: [{ type: 'webhook', target: 'https://hooks.example.test/alert?token=hook-secret-key' }] },
      ctx,
      { EPS_PUBLIC_WEB_URL: 'https://eps.example.com' },
    )
    expect(out).toEqual({
      ok: true,
      sent: 1,
      failed: 0,
      results: [{ index: 0, type: 'webhook', ok: true, status: 204 }],
    })
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body).toEqual(buildAlertPayload(runInfo, { publicWebUrl: 'https://eps.example.com' }))
    expect(body.text).toContain('模式：测试运行')
    expect(body.text).not.toContain('模式：正式运行')
    const logs = log.lines.join('\n')
    expect(logs).not.toContain('hook-secret-key')
    expect(JSON.stringify(out)).not.toContain('hook-secret-key')
  })

  it('really sends in test mode because runInTestMode is enabled', async () => {
    expect(alertNotifyNode.sideEffects).toBe(true)
    expect(alertNotifyNode.runInTestMode).toBe(true)
    expect(alertNotifyNode.scopes).toEqual(['flow', 'hook'])
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const runInfo = makeRunInfo({ mode: 'test', triggerType: 'manual_test' })
    const { ctx } = makeCtx(runInfo)
    const out = await executeAlertNotify(
      { channels: [{ type: 'webhook', target: 'https://hooks.example.test/test-run' }] },
      ctx,
      {},
    )
    expect(out.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))
    expect(payload.run.mode).toBe('test')
    expect(payload.text).toContain('模式：测试运行')
  })

  it('attempts every channel and returns ok=false on partial failure', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) return jsonResponse(tokenBody('t-token'))
      if (url.includes('receive_id_type=chat_id')) return jsonResponse(messageBody('om_partial'))
      if (url.startsWith('https://hooks.example.test/fail')) return new Response('boom', { status: 500 })
      if (url.startsWith('https://hooks.example.test/ok')) return new Response('ok', { status: 200 })
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, log } = makeCtx(makeRunInfo())
    const out = await executeAlertNotify(
      {
        channels: [
          { type: 'feishu_group', target: 'oc_group_1' },
          { type: 'webhook', target: 'https://hooks.example.test/fail?key=secret-hook-key' },
          { type: 'webhook', target: 'https://hooks.example.test/ok' },
        ],
      },
      ctx,
      { EPS_FEISHU_APP_ID: 'app', EPS_FEISHU_APP_SECRET: 'super-secret' },
    )
    expect(out).toEqual({
      ok: false,
      sent: 2,
      failed: 1,
      results: [
        { index: 0, type: 'feishu_group', ok: true, messageId: 'om_partial', status: 200 },
        { index: 1, type: 'webhook', ok: false, status: 500, error: 'Webhook 返回 HTTP 500' },
        { index: 2, type: 'webhook', ok: true, status: 200 },
      ],
    })
    expect(calls.filter((url) => url.includes('/im/v1/messages'))).toHaveLength(1)
    expect(calls.filter((url) => url.startsWith('https://hooks.example.test'))).toHaveLength(2)
    const logs = log.lines.join('\n')
    expect(logs).toContain('渠道[1]（webhook）发送失败：Webhook 返回 HTTP 500')
    expect(logs).toContain('成功 2，失败 1')
    expect(logs).not.toContain('secret-hook-key')
    expect(logs).not.toContain('super-secret')
  })

  it('fails Feishu channels with missing credentials while other channel types still attempt', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, log } = makeCtx(makeRunInfo())
    const out = await executeAlertNotify(
      {
        channels: [
          { type: 'feishu_user', target: 'alice@example.com' },
          { type: 'webhook', target: 'https://hooks.example.test/ok' },
        ],
      },
      ctx,
      {},
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://hooks.example.test/ok')
    expect(out.ok).toBe(false)
    expect(out.sent).toBe(1)
    expect(out.failed).toBe(1)
    expect(out.results[0]).toMatchObject({ index: 0, type: 'feishu_user', ok: false })
    expect(out.results[0]!.error).toContain('EPS_FEISHU_APP_ID')
    expect(out.results[0]!.error).toContain('EPS_FEISHU_APP_SECRET')
    expect(out.results[1]).toEqual({ index: 1, type: 'webhook', ok: true, status: 200 })
    expect(log.lines.join('\n')).toContain('渠道[0]（feishu_user）发送失败')
  })

  it('throws an aggregate error after attempting every channel when all channels fail', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return jsonResponse({ code: 10003, msg: 'invalid secret super-secret-app-secret' }, 400)
      }
      if (url.startsWith('https://hooks.example.test')) {
        expect((init?.headers as Record<string, string>)['content-type']).toContain('application/json')
        return new Response(null, { status: 503 })
      }
      throw new Error(`unexpected fetch ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, log } = makeCtx(makeRunInfo())
    let error: Error | undefined
    try {
      await executeAlertNotify(
        {
          channels: [
            { type: 'feishu_group', target: 'oc_group_1' },
            { type: 'webhook', target: 'https://hooks.example.test/fail?key=hidden-key' },
          ],
        },
        ctx,
        { EPS_FEISHU_APP_ID: 'app', EPS_FEISHU_APP_SECRET: 'super-secret-app-secret' },
      )
    } catch (caught) {
      error = caught as Error
    }
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toContain('告警发送失败')
    expect(error!.message).toContain('2 个渠道全部失败')
    expect(error!.message).toContain('渠道[0] feishu_group')
    expect(error!.message).toContain('渠道[1] webhook')
    expect(error!.message).toContain('获取飞书访问令牌失败（HTTP 400，code=10003）')
    expect(error!.message).toContain('Webhook 返回 HTTP 503')
    expect(error!.message).not.toContain('hidden-key')
    expect(error!.message).not.toContain('super-secret-app-secret')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const logs = log.lines.join('\n')
    expect(logs).toContain('渠道[0]（feishu_group）发送失败')
    expect(logs).toContain('渠道[1]（webhook）发送失败')
    expect(logs).not.toContain('hidden-key')
    expect(logs).not.toContain('super-secret-app-secret')
  })

  it('sanitizes Feishu API errors and never exposes token, secret or target', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) return jsonResponse(tokenBody('t-secret-token'))
      if (url.includes('/im/v1/messages')) {
        return jsonResponse(
          { code: 230001, msg: 'bad receive_id alice@example.com token t-secret-token secret app-secret-value' },
          400,
        )
      }
      return new Response('ok', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, log } = makeCtx(makeRunInfo())
    const out = await executeAlertNotify(
      {
        channels: [
          { type: 'feishu_user', target: 'alice@example.com' },
          { type: 'webhook', target: 'https://hooks.example.test/ok' },
        ],
      },
      ctx,
      { EPS_FEISHU_APP_ID: 'cli_app', EPS_FEISHU_APP_SECRET: 'app-secret-value' },
    )
    expect(out.ok).toBe(false)
    expect(out.sent).toBe(1)
    expect(out.failed).toBe(1)
    const result = out.results[0]!
    expect(result.error).toContain('飞书消息发送失败')
    expect(result.error).toContain('code=230001')
    expect(result.error).toContain('***')
    expect(result.error).not.toContain('app-secret-value')
    expect(result.error).not.toContain('t-secret-token')
    expect(result.error).not.toContain('alice@example.com')
    const combined = `${JSON.stringify(out)}\n${log.lines.join('\n')}`
    expect(combined).not.toContain('app-secret-value')
    expect(combined).not.toContain('t-secret-token')
    expect(combined).not.toContain('alice@example.com')
    expect(log.lines.join('\n')).not.toContain('Bearer')
  })

  it('reports per-request timeouts safely', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes('/timeout')) {
        const error = new Error('The operation timed out')
        error.name = 'TimeoutError'
        throw error
      }
      return new Response('ok', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx } = makeCtx(makeRunInfo())
    const out = await executeAlertNotify(
      {
        channels: [
          { type: 'webhook', target: 'https://hooks.example.test/timeout?key=hidden-timeout-key' },
          { type: 'webhook', target: 'https://hooks.example.test/ok' },
        ],
      },
      ctx,
      {},
    )
    expect(out.ok).toBe(false)
    expect(out.sent).toBe(1)
    expect(out.failed).toBe(1)
    expect(out.results[0]!.error).toContain('请求超时（10 秒）')
    expect(JSON.stringify(out)).not.toContain('hidden-timeout-key')
    expect(JSON.stringify(out)).not.toContain('hooks.example.test')
  })

  it('reads the public base URL from process.env by default', async () => {
    const previous = process.env.EPS_PUBLIC_WEB_URL
    process.env.EPS_PUBLIC_WEB_URL = 'https://env.example.test/'
    try {
      const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body))
        expect(payload.run.url).toBe('https://env.example.test/runs/daily-report/12')
        expect(payload.text).toContain('[查看运行详情](https://env.example.test/runs/daily-report/12)')
        return new Response(null, { status: 204 })
      })
      vi.stubGlobal('fetch', fetchMock)
      const { ctx } = makeCtx(makeRunInfo())
      const out = await executeAlertNotify(
        { channels: [{ type: 'webhook', target: 'https://hooks.example.test/env' }] },
        ctx,
      )
      expect(out.ok).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.EPS_PUBLIC_WEB_URL
      else process.env.EPS_PUBLIC_WEB_URL = previous
    }
  })
})

describe('alerts.notify cancellation', () => {
  it('does not send anything when the signal is already aborted', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    controller.abort()
    const { ctx } = makeCtx(makeRunInfo(), { signal: controller.signal })
    await expect(
      executeAlertNotify({ channels: [{ type: 'webhook', target: 'https://hooks.example.test/cancel' }] }, ctx, {}),
    ).rejects.toThrow(/取消/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops before sending Feishu messages when the signal aborts during token acquisition', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        controller.abort()
        return jsonResponse(tokenBody('t-token'))
      }
      return jsonResponse(messageBody('om_must_not_send'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const { ctx } = makeCtx(makeRunInfo(), { signal: controller.signal })
    await expect(
      executeAlertNotify(
        { channels: [{ type: 'feishu_group', target: 'oc_group_1' }] },
        ctx,
        { EPS_FEISHU_APP_ID: 'cli_app', EPS_FEISHU_APP_SECRET: 'app-secret-value' },
      ),
    ).rejects.toThrow(/取消/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('alerts.notify config validation and metadata', () => {
  it('accepts valid channels of every type', () => {
    expect(
      validateAlertNotifyConfig(
        {
          channels: [
            { type: 'feishu_group', target: 'oc_abc123' },
            { type: 'feishu_user', target: 'alice@example.com' },
            { type: 'feishu_user', target: 'ou_abc123' },
            { type: 'webhook', target: 'https://hooks.example.com/notify?token=x' },
          ],
        },
        { nodeKey: 'alert' },
      ),
    ).toEqual([])
  })

  it('reports clear issues for empty channels and invalid targets without echoing webhook URLs', () => {
    expect(validateAlertNotifyConfig({})).toMatchObject([
      { level: 'error', code: 'alert_channels_required', field: 'config.channels', scope: 'node' },
    ])
    expect(validateAlertNotifyConfig({ channels: [] })).toMatchObject([{ code: 'alert_channels_required' }])
    const issues = validateAlertNotifyConfig(
      {
        channels: [
          { type: 'feishu_group', target: '' },
          { type: 'feishu_group', target: 'group-123' },
          { type: 'feishu_user', target: 'not-an-email' },
          { type: 'feishu_user', target: 'ou_' },
          { type: 'webhook', target: 'ftp://example.com/hook?secret=raw-secret-value' },
          { type: 'webhook', target: 'https://example.com/hook?key=raw-secret-value' },
          { type: 'email', target: 'x' },
          'nope',
        ],
      },
      { nodeKey: 'alert' },
    )
    expect(issues).toHaveLength(7)
    expect(issues.map((issue) => issue.code)).toEqual([
      'alert_channel_target_required',
      'alert_channel_target_invalid',
      'alert_channel_target_invalid',
      'alert_channel_target_invalid',
      'alert_channel_target_invalid',
      'alert_channel_type_invalid',
      'alert_channel_invalid',
    ])
    expect(issues[0]).toMatchObject({
      nodeKey: 'alert',
      scope: 'node',
      field: 'config.channels[0].target',
      level: 'error',
    })
    expect(issues[4]!.message).toContain('http(s)')
    expect(issues[5]!.field).toBe('config.channels[6].type')
    expect(issues[6]!.field).toBe('config.channels[7]')
    expect(JSON.stringify(issues)).not.toContain('raw-secret-value')
    expect(JSON.stringify(issues)).not.toContain('not-an-email')

    const hookIssues = validateAlertNotifyConfig({ channels: [{ type: 'webhook', target: 'http://example.com/hook' }] })
    expect(hookIssues).toEqual([])
  })

  it('wires validate through the node definition with ctx.nodeKey', async () => {
    const issues = await alertNotifyNode.validate!(
      { channels: [{ type: 'webhook', target: 'not-a-url' }] },
      { nodeKey: 'alert-node', typeCode: ALERT_NODE_CODE, params: {} },
    )
    expect(issues).toMatchObject([
      {
        level: 'error',
        code: 'alert_channel_target_invalid',
        nodeKey: 'alert-node',
        field: 'config.channels[0].target',
        scope: 'node',
      },
    ])
  })

  it('declares node metadata, Chinese schema labels, limits and fixed-copy docs', () => {
    expect(alertNotifyNode.code).toBe('alerts.notify')
    expect(alertNotifyNode.category).toBe('告警')
    expect(alertNotifyNode.displayName).toBe('告警')
    expect(alertNotifyNode.version).toBe(ALERT_NODE_VERSION)
    expect(alertNotifyNode.version).toBe('1.0.0')
    expect(alertNotifyNode.plugin).toEqual({ name: ALERT_PLUGIN_NAME, version: ALERT_PLUGIN_VERSION })
    expect(alertNotifyNode.plugin).toEqual({ name: '@epscheduler/plugin-alerts', version: '1.0.0' })
    expect(alertNotifyNode.sideEffects).toBe(true)
    expect(alertNotifyNode.scopes).toEqual(['flow', 'hook'])
    expect(alertNotifyNode.runInTestMode).toBe(true)
    expect(alertNotifyNode.outputs).toEqual(['ok', 'sent', 'failed', 'results'])

    const schema = alertNotifyNode.configSchema as Record<string, any>
    expect(schema.type).toBe('object')
    expect(schema.required).toEqual(['channels'])
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties)).toEqual(['channels'])
    const channels = schema.properties.channels
    expect(channels.minItems).toBe(1)
    expect(channels.maxItems).toBe(ALERT_MAX_CHANNELS)
    expect(channels.title).toBe('通知渠道')
    expect(channels['x-help']).toBeTruthy()
    const item = channels.items
    expect(item.required).toEqual(['type', 'target'])
    expect(item.additionalProperties).toBe(false)
    expect(item.properties.type.title).toBe('渠道类型')
    expect(item.properties.type.enum).toEqual(['feishu_group', 'feishu_user', 'webhook'])
    expect(item.properties.type['x-enum-labels']).toEqual({
      feishu_group: '飞书群聊',
      feishu_user: '飞书个人',
      webhook: 'Webhook',
    })
    expect(item.properties.type['x-help']).toBeTruthy()
    expect(item.properties.target.title).toBe('接收目标')
    expect(item.properties.target['x-help']).toBeTruthy()

    expect(validateJsonSchema(schema, { channels: [] }).some((error) => error.message.includes('at least 1'))).toBe(true)
    expect(
      validateJsonSchema(schema, {
        channels: Array.from({ length: ALERT_MAX_CHANNELS + 1 }, () => ({
          type: 'webhook',
          target: 'https://example.com',
        })),
      }).some((error) => error.message.includes('at most 20')),
    ).toBe(true)
    expect(
      validateJsonSchema(schema, {
        channels: [{ type: 'webhook', target: 'https://example.com' }],
        message: 'custom template',
      }).some((error) => error.path === 'message' && error.message.includes('not allowed')),
    ).toBe(true)

    const docs = String(alertNotifyNode.docs)
    expect(docs).toContain('【EPScheduler 告警】')
    expect(docs).toContain('[查看运行详情](<EPS_PUBLIC_WEB_URL>/runs/<jobCode>/<runSeq>)')
    expect(docs).toContain('EPS_FEISHU_APP_ID')
    expect(docs).toContain('EPS_FEISHU_APP_SECRET')
    expect(docs).toContain('EPS_FEISHU_BASE_URL')
    expect(docs).toContain('EPS_PUBLIC_WEB_URL')
    expect(docs).toContain('schemaVersion')
    expect(docs).toContain('epscheduler.alert')
    expect(docs).toContain('测试运行')
    expect(docs).toContain('runInTestMode: true')
    expect(docs).toContain('部分失败')
    expect(docs).toContain('全部失败')
    expect(docs).toContain('receive_id_type')
  })
})
