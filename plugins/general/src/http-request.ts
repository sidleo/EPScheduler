import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, isPlainObject, redactHeaders, truncate } from './util.js'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export interface HttpRequestConfig {
  method: string
  url: string
  headers?: Record<string, unknown>
  query?: Record<string, unknown>
  body?: unknown
  raw_body?: boolean | string | unknown
  timeout_seconds?: number
  expect_status?: number | number[] | string
  parse_json?: boolean
  test_method?: string
}

export interface HttpRequestOutput {
  status: number
  body: string
  json: unknown
  url: string
  elapsed_ms: number
  request_id: string
  log_id: string
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

function normalizeTestMethod(value: unknown): 'SKIP' | 'GET' | 'HEAD' {
  if (value === undefined || value === null || String(value).trim() === '') return 'SKIP'
  const method = String(value).trim().toUpperCase()
  if (method === 'SKIP' || method === 'GET' || method === 'HEAD') return method
  throw new Error(`不支持的 test_method: ${String(value)}（仅支持 SKIP、GET、HEAD）`)
}

/** Parse expect_status (int, int[], or range strings like "200-299" / "2xx" / "200,201"). */
export function parseExpectStatus(spec: unknown): Array<(status: number) => boolean> | null {
  if (spec === undefined || spec === null) return null
  const items = Array.isArray(spec) ? spec : [spec]
  const tests: Array<(status: number) => boolean> = []
  for (const item of items) {
    if (typeof item === 'number') {
      if (!Number.isInteger(item) || item < 100 || item > 599) throw new Error(`expect_status 含非法状态码: ${String(item)}`)
      tests.push((status) => status === item)
      continue
    }
    if (typeof item === 'string') {
      for (const rawPart of item.split(',')) {
        const part = rawPart.trim()
        if (part === '') continue
        if (/^\d{3}$/.test(part)) {
          const code = Number(part)
          tests.push((status) => status === code)
        } else if (/^[1-5]xx$/i.test(part)) {
          const hundred = Number(part[0])
          tests.push((status) => Math.floor(status / 100) === hundred)
        } else {
          const range = /^(\d{3})\s*-\s*(\d{3})$/.exec(part)
          if (!range) throw new Error(`expect_status 无法解析: ${JSON.stringify(item)}`)
          const low = Number(range[1])
          const high = Number(range[2])
          tests.push((status) => status >= low && status <= high)
        }
      }
      continue
    }
    throw new Error(`expect_status 只支持整数、整数数组或范围字符串: ${JSON.stringify(item)}`)
  }
  if (tests.length === 0) throw new Error('expect_status 不能为空')
  return tests
}

interface PreparedRequest {
  method: string
  url: URL
  headers: Record<string, string>
  bodyText: string | undefined
  timeoutSeconds: number
  expectStatus: Array<(status: number) => boolean> | null
  parseJson: boolean
}

function prepareRequest(config: HttpRequestConfig, methodOverride?: string): PreparedRequest {
  const rawUrl = typeof config.url === 'string' ? config.url.trim() : ''
  if (rawUrl === '') throw new Error('general.http_request 需要 url')
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`无效的 URL: ${rawUrl}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`只支持 http/https 协议（当前: ${url.protocol}）`)
  const method = String(methodOverride ?? config.method ?? '').trim().toUpperCase()
  if (method === '') throw new Error('general.http_request 需要 method')
  if (!/^[A-Z]+$/.test(method)) throw new Error(`非法的 HTTP 方法: ${String(config.method)}`)
  if (!methodOverride && !METHODS.includes(method)) throw new Error(`不支持的 HTTP 方法: ${method}`)

  if (isPlainObject(config.query)) {
    for (const [key, value] of Object.entries(config.query)) {
      if (value === undefined) continue
      const values = Array.isArray(value) ? value : [value]
      for (const item of values) {
        if (item === undefined || item === null) continue
        url.searchParams.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item))
      }
    }
  }
  const headers: Record<string, string> = {}
  if (isPlainObject(config.headers)) {
    for (const [name, value] of Object.entries(config.headers)) {
      if (value === undefined || value === null) continue
      headers[name] = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
    }
  }

  let bodyText: string | undefined
  const rawOverride = typeof config.raw_body === 'string' ? config.raw_body : undefined
  const hasBody = rawOverride !== undefined || (config.body !== undefined && config.body !== null)
  if (hasBody) {
    if (method === 'GET' || method === 'HEAD') throw new Error(`${method} 请求不能携带 body`)
    if (rawOverride !== undefined) {
      bodyText = rawOverride
    } else if (config.raw_body === true || typeof config.body === 'string') {
      bodyText = typeof config.body === 'string' ? config.body : JSON.stringify(config.body)
    } else {
      bodyText = JSON.stringify(config.body)
      const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
      if (!hasContentType) headers['content-type'] = 'application/json'
    }
  }
  const timeoutRaw = config.timeout_seconds
  const timeoutSeconds =
    typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : timeoutRaw === 0 ? 0 : 30
  return {
    method,
    url,
    headers,
    bodyText,
    timeoutSeconds,
    expectStatus: parseExpectStatus(config.expect_status),
    parseJson: config.parse_json !== false,
  }
}

function headerValue(headers: Headers, ...names: string[]): string {
  for (const name of names) {
    const value = headers.get(name)
    if (value !== null && value !== '') return value
  }
  return ''
}

function fieldsFromJson(json: unknown): Record<string, unknown> {
  return isPlainObject(json) ? json : {}
}

function traceField(json: unknown, keys: string[], headers: Headers, headerNames: string[]): string {
  const fromHeader = headerValue(headers, ...headerNames)
  if (fromHeader !== '') return fromHeader
  const body = fieldsFromJson(json)
  for (const key of keys) {
    const value = body[key]
    if (typeof value === 'string' && value !== '') return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

async function performRequest(
  prepared: PreparedRequest,
  ctx: { signal: AbortSignal; logger: { info(message: string): void } },
  method = prepared.method,
): Promise<HttpRequestOutput> {
  const controller = new AbortController()
  let timedOut = false
  const onAbort = (): void => controller.abort()
  if (ctx.signal.aborted) throw new Error('HTTP 请求已取消')
  ctx.signal.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  if (prepared.timeoutSeconds > 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, prepared.timeoutSeconds * 1000)
  }
  const startedAt = Date.now()
  ctx.logger.info(`HTTP ${method} ${prepared.url.toString()}`)
  try {
    let response: Response
    try {
      response = await fetch(prepared.url, {
        method,
        headers: prepared.headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : prepared.bodyText,
        signal: controller.signal,
        redirect: 'follow',
      })
    } catch (error) {
      if (timedOut) throw new Error(`HTTP 请求超时（${prepared.timeoutSeconds}s）`)
      if (ctx.signal.aborted) throw new Error('HTTP 请求已取消')
      throw new Error(`HTTP 请求失败: ${errorMessage(error)}`)
    }
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      if (timedOut) throw new Error(`HTTP 请求超时（${prepared.timeoutSeconds}s）`)
      if (ctx.signal.aborted) throw new Error('HTTP 请求已取消')
      throw new Error(`读取 HTTP 响应失败: ${errorMessage(error)}`)
    }
    const elapsed = Date.now() - startedAt
    ctx.logger.info(`HTTP ${method} ${prepared.url.toString()} -> ${response.status}（${elapsed}ms）`)
    if (prepared.expectStatus && !prepared.expectStatus.some((test) => test(response.status))) {
      throw new Error(`HTTP 状态码 ${response.status} 不符合 expect_status（${truncate(text.trim(), 500)}）`)
    }
    let json: unknown = null
    if (prepared.parseJson) {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }
    return {
      status: response.status,
      body: text,
      json,
      url: response.url || prepared.url.toString(),
      elapsed_ms: elapsed,
      request_id: traceField(json, ['request_id', 'requestId'], response.headers, ['x-request-id', 'request-id']),
      log_id: traceField(json, ['log_id', 'logId'], response.headers, ['x-log-id', 'log-id']),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    ctx.signal.removeEventListener('abort', onAbort)
  }
}

function previewOf(config: HttpRequestConfig, prepared?: PreparedRequest): Record<string, unknown> {
  let method = typeof config.method === 'string' ? config.method.toUpperCase() : ''
  let url = typeof config.url === 'string' ? config.url : ''
  if (prepared) {
    method = prepared.method
    url = prepared.url.toString()
  }
  let testMethod = 'SKIP'
  try {
    testMethod = normalizeTestMethod(config.test_method)
  } catch {
    testMethod = String(config.test_method)
  }
  return {
    dryRun: true,
    method,
    url,
    headers: redactHeaders(isPlainObject(config.headers) ? config.headers : undefined),
    query: isPlainObject(config.query) ? config.query : {},
    bodyType: config.raw_body === true || typeof config.body === 'string' ? 'raw' : 'json',
    hasBody: typeof config.raw_body === 'string' || (config.body !== undefined && config.body !== null),
    timeout_seconds: config.timeout_seconds ?? 30,
    expect_status: config.expect_status ?? null,
    parse_json: config.parse_json !== false,
    test_method: testMethod,
  }
}

export const httpRequestNode: NodeDefinition<HttpRequestConfig, HttpRequestOutput> = {
  code: 'general.http_request',
  category: CATEGORY,
  displayName: 'HTTP 请求',
  description: '发送 HTTP/HTTPS 请求并输出 status、body、json、url、elapsed_ms 与 trace id；测试通道默认只预览，可按 test_method 用 GET/HEAD 真探测',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputs: ['status', 'body', 'json', 'url', 'elapsed_ms', 'request_id', 'log_id'],
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: 'HTTP 请求配置',
    required: ['method', 'url'],
    properties: {
      method: {
        type: 'string',
        minLength: 1,
        title: '请求方法',
        description: 'HTTP 方法：GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS',
        'x-help': 'HTTP 方法：GET 读取、POST 提交；按接口文档选择。',
      },
      url: {
        type: 'string',
        minLength: 1,
        title: '请求 URL',
        description: 'http/https 地址；可写 ${params.name} 等模板，由运行器先插值',
        'x-help': '完整地址（如 https://api.example.com/orders）；可用 ${params.x} 变量。',
        placeholder: 'https://api.example.com/orders',
      },
      headers: {
        type: 'object',
        title: '请求头',
        description: '键值对；Authorization、Cookie、Token、API Key 等敏感头在日志与预览中打码为 ***',
        'x-help': '请求头（键值对），如 X-Client: eps；敏感值会打码。',
      },
      query: {
        type: 'object',
        title: '查询参数',
        description: '追加到 URL 的键值对；数组展开为重复参数，对象序列化为 JSON 字符串',
        'x-help': '查询参数（键值对），会自动拼到 URL 后面。',
      },
      body: {
        title: '请求体',
        description: '字符串或 raw_body=true 时按原文发送；否则对象按 JSON 序列化并自动补 content-type: application/json',
        'x-help': '请求体：对象按 JSON 发送，字符串按原文发送。',
      },
      raw_body: {
        title: '原始请求体',
        description: '为 true 时 body 按原文发送；或直接填字符串作为原始请求体（两者不同时存在时以 body 为准）',
        'x-help': '开启后按原文发送请求体；仅在需要非 JSON 原文时使用。',
      },
      timeout_seconds: {
        type: 'number',
        minimum: 0,
        title: '超时秒数',
        description: '节点级请求超时，默认 30；0 表示不额外计时，仅受运行器节点超时与取消信号约束',
        'x-help': '超时秒数（默认 30）；0 表示不限时，仅受作业超时约束。',
        default: 30,
      },
      expect_status: {
        title: '期望状态码',
        description: '整数、整数数组，或范围字符串（如 "200"、[200,201]、"200-299"、"2xx"）。未配置时不拒绝非 2xx，照常返回由下游判断；配置后不匹配会抛错',
        'x-help': '可选：期望状态码，如 200 或 "200-299"；留空时非 2xx 不报错。',
      },
      parse_json: {
        type: 'boolean',
        title: '解析响应 JSON',
        description: '默认 true：尝试 JSON.parse 响应体写入 json；解析失败保持 body 文本且 json 为 null',
        'x-help': '默认开启；响应体是 JSON 时解析到 json，失败则为 null。',
        default: true,
      },
      test_method: {
        type: 'string',
        title: '测试通道方法',
        description: '默认 SKIP（测试通道只预览不发请求）；GET 或 HEAD 时测试通道会真实探测该地址；其他值校验报错',
        'x-help': '试运行时默认只预览；可选 GET/HEAD 真实探测。',
        default: 'SKIP',
      },
    },
  },
  docs: [
    '## HTTP 请求（general.http_request）',
    '',
    '兼容旧版配置字段：`method`、`url`（必填）、`headers`、`query`、`body`、`raw_body`、`timeout_seconds`、`expect_status`、`parse_json`、`test_method`。',
    '',
    '- 输出总是包含：`status`、`body`（响应文本）、`json`（`parse_json` 开启且能解析时的值，否则 `null`）、`url`（最终 URL）、`elapsed_ms`、`request_id`、`log_id`（trace id 取不到时为空串 `""`）。',
    '- `body` 为字符串或 `raw_body: true` 时按原文发送；否则对象按 JSON 序列化并自动补 `content-type: application/json`。`raw_body` 为字符串时也可直接作为原始请求体。',
    '- `timeout_seconds` 默认 30（0 表示不额外计时，仅受运行器节点超时/取消信号约束）；超时、取消、网络错误都会抛错。',
    '- `expect_status` 未配置时**不拒绝非 2xx**，照常返回输出；配置后（整数、整数数组或 "200-299"/"2xx"/"200,201" 字符串）不匹配会抛错。',
    '- 副作用节点（`sideEffects: true`）。测试通道：`test_method` 默认 `SKIP` 只返回预览（不发送请求）；`test_method` 为 `GET`/`HEAD` 时用该方法真实探测 `url`（不带请求体，不做 `expect_status` 拒绝，返回真实 outputs）；其它值校验报错。',
    '- 日志只记录方法/URL/状态码/耗时；预览中的敏感请求头显示为 `***`。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string, level: Issue['level'] = 'error', code = 'invalid-http-config'): void => {
      issues.push({
        level,
        code,
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    try {
      prepareRequest(config)
    } catch (error) {
      push(errorMessage(error))
    }
    try {
      normalizeTestMethod(config.test_method)
    } catch (error) {
      push(errorMessage(error), 'test_method')
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const logs: string[] = []
    let testMethod: 'SKIP' | 'GET' | 'HEAD'
    let prepared: PreparedRequest
    try {
      testMethod = normalizeTestMethod(config.test_method)
      prepared = prepareRequest(config)
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] ${message}`)
      return { ok: false, message, logs }
    }
    const preview = previewOf(config, prepared)
    if (testMethod === 'GET' || testMethod === 'HEAD') {
      // Legacy test-channel probe: GET/HEAD are considered safe to actually call.
      const probe = { ...prepared, expectStatus: null }
      try {
        logs.push(`[dryRun] test_method=${testMethod} 真实探测 ${prepared.url.toString()}`)
        const output = await performRequest(probe, ctx, testMethod)
        return { ok: true, output, preview, logs }
      } catch (error) {
        const message = errorMessage(error)
        logs.push(`[dryRun] 探测失败: ${message}`)
        return { ok: false, message, preview, logs }
      }
    }
    logs.push(`[dryRun] 跳过请求（test_method=SKIP）: ${prepared.method} ${prepared.url.toString()}`)
    ctx.logger.info(logs[0]!)
    return { ok: true, preview, output: preview, logs }
  },
  async execute(input, ctx): Promise<HttpRequestOutput> {
    const config = input.config ?? ({} as HttpRequestConfig)
    const prepared = prepareRequest(config)
    return await performRequest(prepared, ctx)
  },
}
