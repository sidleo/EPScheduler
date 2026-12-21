import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BASE_URL, clearTokenCache, feishuRequest, getTenantToken, readFeishuCredentials } from '../src/client.js'
import { clearFeishuEnv, installFetchStub, setFeishuEnv, type StubCall } from './helpers.js'

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
  vi.useRealTimers()
})

describe('feishu client', () => {
  it('reads credentials from generic environment variables and validates base URL', () => {
    expect(readFeishuCredentials()).toEqual({
      appId: 'cli_test_app',
      appSecret: 'test_secret_value',
      baseUrl: DEFAULT_BASE_URL,
    })
    process.env.EPS_FEISHU_BASE_URL = 'https://open.example.test///'
    expect(readFeishuCredentials().baseUrl).toBe('https://open.example.test')
    process.env.EPS_FEISHU_BASE_URL = 'ftp://invalid'
    expect(() => readFeishuCredentials()).toThrow(/EPS_FEISHU_BASE_URL/)
    delete process.env.EPS_FEISHU_BASE_URL
    delete process.env.EPS_FEISHU_APP_ID
    expect(() => readFeishuCredentials()).toThrow(/缺少飞书应用凭据/)
  })

  it('times out requests with a clear API-labelled error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }),
    )
    await expect(
      feishuRequest({ apiName: '慢接口', path: '/open-apis/slow', timeoutMs: 25, auth: false }),
    ).rejects.toThrow(/飞书 API 慢接口 请求超时/)
  })

  it('honors an already-aborted ctx signal as cancellation before any request', async () => {
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: {} } }))
    const controller = new AbortController()
    controller.abort()
    await expect(
      feishuRequest({ apiName: '取消接口', path: '/open-apis/cancel', signal: controller.signal }),
    ).rejects.toThrow(/飞书 API 取消接口 请求已取消/)
    expect(stub.calls).toHaveLength(0)
  })

  it('caches tokens per app and refreshes when expired (expire-60s, min 1s)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const stub = installFetchStub(() => ({ status: 200, body: { code: 0, msg: 'ok', data: {} } }), {
      tokenResponse: { status: 200, body: { code: 0, msg: 'ok', tenant_access_token: 't-short', expire: 60 } },
    })
    const first = await getTenantToken()
    const second = await getTenantToken()
    expect(first).toBe('t-short')
    expect(second).toBe('t-short')
    expect(stub.tokenCalls()).toHaveLength(1)
    // expire-60 = 0s → clamped to the 1s minimum; after 1.1s a new token is fetched.
    vi.advanceTimersByTime(1100)
    await getTenantToken()
    expect(stub.tokenCalls()).toHaveLength(2)
  })

  it('treats non-2xx responses and non-JSON bodies as API errors without leaking headers', async () => {
    const stub = installFetchStub((call) => {
      if (call.path === '/open-apis/non-json') return { status: 200, body: '<html>oops</html>' }
      return { status: 429, body: { code: 99991400, msg: 'rate limited', log_id: 'log-rate' }, headers: { 'x-tt-logid': 'header-log' } }
    })
    await expect(feishuRequest({ apiName: '非 JSON', path: '/open-apis/non-json' })).rejects.toThrow(/响应不是合法 JSON/)
    const error = await feishuRequest({ apiName: '限流接口', path: '/open-apis/rate' }).catch((reason: Error) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('HTTP 429')
    expect((error as Error).message).toContain('99991400')
    expect((error as Error).message).toContain('rate limited')
    expect((error as Error).message).toContain('log-rate')
    expect((error as Error).message).not.toContain('t-short')
    expect((error as Error).message).not.toContain('test_secret_value')
    expect(stub.tokenCalls().length).toBeGreaterThanOrEqual(1)
  })

  it('uses header x-tt-logid when the error body has no log_id', async () => {
    installFetchStub(() => ({
      status: 503,
      body: { code: 503, msg: 'unavailable' },
      headers: { 'x-tt-logid': 'log-header-only' },
    }))
    const error = await feishuRequest({ apiName: '不可用', path: '/open-apis/down' }).catch((reason: Error) => reason)
    expect((error as Error).message).toContain('log-header-only')
    expect((error as Error).message).toContain('不可用')
  })

  it('does not attach auth when auth=false and appends query parameters', async () => {
    const calls: StubCall[] = []
    installFetchStub((call) => {
      calls.push(call)
      return { status: 200, body: { code: 0, msg: 'ok', data: { x: 1 } } }
    })
    const response = await feishuRequest<{ data?: { x?: number } }>({
      apiName: '无鉴权接口',
      path: '/open-apis/plain',
      auth: false,
      query: { a: 1, b: 'x', skip: undefined },
    })
    expect(response.data).toEqual({ x: 1 })
    expect(calls[0]!.headers.authorization).toBeUndefined()
    expect(calls[0]!.searchParams.get('a')).toBe('1')
    expect(calls[0]!.searchParams.get('b')).toBe('x')
    expect(calls[0]!.searchParams.has('skip')).toBe(false)
  })
})
