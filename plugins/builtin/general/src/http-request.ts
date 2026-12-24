import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, isPlainObject, redactHeaders, truncate } from './util.js'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

const SENSITIVE_HEADER_NAMES = /authorization|cookie|token|secret|api[-_]?key|password/i
const SENSITIVE_QUERY_NAMES = /authorization|cookie|token|secret|api[-_]?key|password|passwd|credential|signature|^key$|^auth$/i
const MAX_REDIRECTS = 10
const DEFAULT_MAX_RESPONSE_BYTES = 10_000_000
const MAX_RESPONSE_BYTES_LIMIT = 500_000_000

class ResponseTooLargeError extends Error {}

export interface HttpRequestConfig {
  method: string
  url: string
  headers?: Record<string, unknown>
  query?: Record<string, unknown>
  body?: unknown
  raw_body?: boolean | string | unknown
  timeout_seconds?: number
  max_response_bytes?: number
  expect_status?: number | number[] | string
  parse_json?: boolean
  test_method?: string
  auth?: HttpAuthConfig
}

export interface HttpAuthConfig {
  type: 'bearer' | 'basic' | 'header' | 'query'
  secret?: string
  username_secret?: string
  password_secret?: string
  header_name?: string
  query_name?: string
  prefix?: string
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
          if (low < 100 || high > 599 || low > high) throw new Error(`expect_status 范围非法: ${part}`)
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

function validateAuthShape(auth: unknown): HttpAuthConfig | undefined {
  if (auth === undefined || auth === null) return undefined
  if (!isPlainObject(auth)) throw new Error('auth 必须是对象')
  const type = auth.type
  if (!['bearer', 'basic', 'header', 'query'].includes(String(type))) throw new Error('auth.type 只支持 bearer、basic、header、query')
  const requireString = (field: string): string => {
    const value = auth[field]
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`auth.${field} 必须是非空字符串（密钥名称）`)
    return value.trim()
  }
  if (type === 'bearer') {
    requireString('secret')
    if (auth.prefix !== undefined && typeof auth.prefix !== 'string') throw new Error('auth.prefix 必须是字符串')
  } else if (type === 'basic') {
    requireString('username_secret')
    requireString('password_secret')
  } else if (type === 'header') {
    requireString('secret')
    if (auth.header_name !== undefined && (typeof auth.header_name !== 'string' || auth.header_name.trim() === '')) throw new Error('auth.header_name 必须是非空字符串')
    if (auth.prefix !== undefined && typeof auth.prefix !== 'string') throw new Error('auth.prefix 必须是字符串')
  } else if (type === 'query') {
    requireString('secret')
    if (auth.query_name !== undefined && (typeof auth.query_name !== 'string' || auth.query_name.trim() === '')) throw new Error('auth.query_name 必须是非空字符串')
    if (auth.prefix !== undefined && typeof auth.prefix !== 'string') throw new Error('auth.prefix 必须是字符串')
  }
  return auth as unknown as HttpAuthConfig
}

function applyAuth(url: URL, headers: Record<string, string>, auth: HttpAuthConfig, secrets: { require(name: string): string }): void {
  if (auth.type === 'bearer') {
    headers.Authorization = `${auth.prefix ?? 'Bearer '}${secrets.require(auth.secret!)}`
    return
  }
  if (auth.type === 'basic') {
    const username = secrets.require(auth.username_secret!)
    const password = secrets.require(auth.password_secret!)
    headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
    return
  }
  if (auth.type === 'header') {
    headers[auth.header_name?.trim() || 'X-API-Key'] = `${auth.prefix ?? ''}${secrets.require(auth.secret!)}`
    return
  }
  if (auth.type === 'query') {
    const name = auth.query_name?.trim() || 'api_key'
    url.searchParams.set(name, `${auth.prefix ?? ''}${secrets.require(auth.secret!)}`)
  }
}

function redactQueryPreview(query: Record<string, unknown>, sensitiveNames: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(query)) {
    out[key] = sensitiveNames.has(key) || SENSITIVE_QUERY_NAMES.test(key) ? '***' : value
  }
  return out
}

/** Redact URL userinfo and sensitive query parameters so secrets never reach logs, previews or outputs. */
export function redactUrl(value: string | URL, sensitiveNames: ReadonlySet<string> = new Set()): string {
  let url: URL
  try { url = new URL(value.toString()) } catch { return String(value) }
  if (url.username !== '' || url.password !== '') {
    url.username = ''
    url.password = ''
  }
  for (const key of [...new Set(url.searchParams.keys())]) {
    if (sensitiveNames.has(key) || SENSITIVE_QUERY_NAMES.test(key)) url.searchParams.set(key, '***')
  }
  return url.toString()
}

interface PreparedRequest {
  method: string
  url: URL
  headers: Record<string, string>
  bodyText: string | undefined
  timeoutSeconds: number
  maxResponseBytes: number
  expectStatus: Array<(status: number) => boolean> | null
  parseJson: boolean
  /** Query parameter names supplied by auth=query (redacted in logs/previews/outputs). */
  sensitiveQueryNames: Set<string>
  /** Header names that carry credentials (stripped on cross-origin redirects). */
  sensitiveHeaderNames: Set<string>
}

function prepareRequest(config: HttpRequestConfig, methodOverride?: string, secrets?: { require(name: string): string }): PreparedRequest {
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
  const auth = validateAuthShape(config.auth)
  const sensitiveQueryNames = new Set<string>()
  const sensitiveHeaderNames = new Set<string>()
  if (auth) {
    if (auth.type === 'query') sensitiveQueryNames.add(auth.query_name?.trim() || 'api_key')
    if (auth.type === 'header') sensitiveHeaderNames.add((auth.header_name?.trim() || 'X-API-Key').toLowerCase())
    if (auth.type === 'bearer' || auth.type === 'basic') sensitiveHeaderNames.add('authorization')
    if (secrets) applyAuth(url, headers, auth, secrets)
  }
  const timeoutRaw = config.timeout_seconds
  if (timeoutRaw !== undefined && timeoutRaw !== null && (typeof timeoutRaw !== 'number' || !Number.isFinite(timeoutRaw) || timeoutRaw < 0)) {
    throw new Error('timeout_seconds 必须是非负数字')
  }
  const timeoutSeconds = timeoutRaw === undefined || timeoutRaw === null ? 30 : timeoutRaw
  const maxResponseRaw = config.max_response_bytes
  if (maxResponseRaw !== undefined && maxResponseRaw !== null &&
    (typeof maxResponseRaw !== 'number' || !Number.isInteger(maxResponseRaw) || maxResponseRaw < 1 || maxResponseRaw > MAX_RESPONSE_BYTES_LIMIT)) {
    throw new Error(`max_response_bytes 必须是 1–${MAX_RESPONSE_BYTES_LIMIT} 的整数`)
  }
  const maxResponseBytes = maxResponseRaw === undefined || maxResponseRaw === null ? DEFAULT_MAX_RESPONSE_BYTES : maxResponseRaw
  return {
    method,
    url,
    headers,
    bodyText,
    timeoutSeconds,
    maxResponseBytes,
    expectStatus: parseExpectStatus(config.expect_status),
    parseJson: config.parse_json !== false,
    sensitiveQueryNames,
    sensitiveHeaderNames,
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

async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    await response.body.cancel().catch(() => undefined)
    throw new ResponseTooLargeError(`HTTP 响应体大小超过上限: ${contentLength.trim()} 字节 > max_response_bytes=${maxBytes}`)
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new ResponseTooLargeError(`HTTP 响应体大小超过上限 ${maxBytes} 字节（max_response_bytes），已中止读取`)
        }
        chunks.push(Buffer.from(value))
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return Buffer.concat(chunks).toString('utf8')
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
  const safeUrl = (url: URL): string => redactUrl(url, prepared.sensitiveQueryNames)
  ctx.logger.info(`HTTP ${method} ${safeUrl(prepared.url)}`)
  try {
    let response: Response
    let currentUrl = prepared.url
    let currentMethod = method
    let bodyText = prepared.bodyText
    let headers = { ...prepared.headers }
    try {
      for (let hop = 0; ; hop += 1) {
        response = await fetch(currentUrl, {
          method: currentMethod,
          headers,
          body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : bodyText,
          signal: controller.signal,
          redirect: 'manual',
        })
        const location = response.headers.get('location')
        const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && location !== null && location !== ''
        if (!isRedirect) break
        if (hop >= MAX_REDIRECTS) {
          if (response.body) await response.body.cancel().catch(() => undefined)
          throw new Error(`HTTP 重定向次数超过上限（${MAX_REDIRECTS}）`)
        }
        let nextUrl: URL
        try {
          nextUrl = new URL(location, currentUrl)
        } catch {
          if (response.body) await response.body.cancel().catch(() => undefined)
          throw new Error('HTTP 重定向地址无效')
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          if (response.body) await response.body.cancel().catch(() => undefined)
          throw new Error(`重定向只支持 http/https 协议（当前: ${nextUrl.protocol}）`)
        }
        const crossOrigin = nextUrl.origin !== currentUrl.origin
        const nextHeaders = { ...headers }
        if (crossOrigin) {
          for (const name of Object.keys(nextHeaders)) {
            if (SENSITIVE_HEADER_NAMES.test(name) || prepared.sensitiveHeaderNames.has(name.toLowerCase())) delete nextHeaders[name]
          }
          for (const key of [...new Set(nextUrl.searchParams.keys())]) {
            if (SENSITIVE_QUERY_NAMES.test(key) || prepared.sensitiveQueryNames.has(key)) nextUrl.searchParams.delete(key)
          }
        }
        const methodRewrite =
          response.status === 303
            ? currentMethod !== 'HEAD'
            : (response.status === 301 || response.status === 302) && currentMethod === 'POST'
        if (methodRewrite) {
          currentMethod = 'GET'
          bodyText = undefined
          for (const name of Object.keys(nextHeaders)) {
            if (/^content-(?:length|type)$/i.test(name)) delete nextHeaders[name]
          }
        }
        if (response.body) await response.body.cancel().catch(() => undefined)
        currentUrl = nextUrl
        headers = nextHeaders
      }
    } catch (error) {
      if (timedOut) throw new Error(`HTTP 请求超时（${prepared.timeoutSeconds}s）`)
      if (ctx.signal.aborted) throw new Error('HTTP 请求已取消')
      throw new Error(`HTTP 请求失败: ${errorMessage(error)}`)
    }
    let text: string
    try {
      text = await readResponseText(response, prepared.maxResponseBytes)
    } catch (error) {
      if (timedOut) throw new Error(`HTTP 请求超时（${prepared.timeoutSeconds}s）`)
      if (ctx.signal.aborted) throw new Error('HTTP 请求已取消')
      if (error instanceof ResponseTooLargeError) throw new Error(error.message)
      throw new Error(`读取 HTTP 响应失败: ${errorMessage(error)}`)
    }
    const elapsed = Date.now() - startedAt
    ctx.logger.info(`HTTP ${currentMethod} ${safeUrl(currentUrl)} -> ${response.status}（${elapsed}ms）`)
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
      url: safeUrl(currentUrl),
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
  let sensitiveQueryNames: ReadonlySet<string> = new Set()
  if (prepared) {
    method = prepared.method
    url = redactUrl(prepared.url, prepared.sensitiveQueryNames)
    sensitiveQueryNames = prepared.sensitiveQueryNames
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
    query: isPlainObject(config.query) ? redactQueryPreview(config.query, sensitiveQueryNames) : {},
    bodyType: config.raw_body === true || typeof config.body === 'string' ? 'raw' : 'json',
    hasBody: typeof config.raw_body === 'string' || (config.body !== undefined && config.body !== null),
    timeout_seconds: config.timeout_seconds ?? 30,
    max_response_bytes: config.max_response_bytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    expect_status: config.expect_status ?? null,
    parse_json: config.parse_json !== false,
    test_method: testMethod,
    ...(isPlainObject(config.auth) ? {
      auth: {
        type: config.auth.type,
        ...(typeof config.auth.secret === 'string' ? { secret_name: config.auth.secret } : {}),
        ...(typeof config.auth.username_secret === 'string' ? { username_secret_name: config.auth.username_secret } : {}),
        ...(typeof config.auth.password_secret === 'string' ? { password_secret_name: config.auth.password_secret } : {}),
        ...(typeof config.auth.header_name === 'string' ? { header_name: config.auth.header_name } : {}),
        ...(typeof config.auth.query_name === 'string' ? { query_name: config.auth.query_name } : {}),
      },
    } : {}),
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
      auth: {
        type: 'object',
        additionalProperties: false,
        title: '认证凭据',
        description: '从服务端密钥存储（ctx.secrets / EPS_SECRET_<NAME> 环境变量）引用凭据，不要把 token 写进 headers。type=bearer 需 secret；basic 需 username_secret/password_secret；header 需 secret（header_name 默认 X-API-Key）；query 需 secret（query_name 默认 api_key）；prefix 可选。密钥值不会出现在日志、预览与 output.url；跨源重定向会剥离认证头与敏感查询参数',
        'x-help': '认证引用：bearer/basic/header/query；密钥名由服务端 secrets 解析，不写明文。',
        properties: {
          type: { type: 'string', enum: ['bearer', 'basic', 'header', 'query'], title: '认证类型', description: 'bearer=Authorization: Bearer；basic=用户名/密码 Base64；header=自定义请求头；query=查询参数' },
          secret: { type: 'string', title: '密钥名', description: '秘密名称（ctx.secrets 解析；如 secret://token 或名字），供 bearer/header/query 使用' },
          username_secret: { type: 'string', title: '用户名密钥名', description: 'basic 认证的用户名密钥名' },
          password_secret: { type: 'string', title: '密码密钥名', description: 'basic 认证的密码密钥名' },
          header_name: { type: 'string', title: '认证请求头名', description: 'header 类型写入的请求头名，默认 X-API-Key' },
          query_name: { type: 'string', title: '认证查询参数名', description: 'query 类型写入的参数名，默认 api_key' },
          prefix: { type: 'string', title: '值前缀', description: 'header/query/bearer 的值前缀；bearer 默认 "Bearer "（含空格），其余默认空字符串' },
        },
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
        description: '为 true 时 body 按原文发送；或直接填字符串作为原始请求体（此时即使同时提供 body 也以 raw_body 为准）',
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
      max_response_bytes: {
        type: 'integer',
        minimum: 1,
        maximum: 500000000,
        title: '最大响应字节数',
        description: '响应体读取字节上限（默认 10,000,000，即 10MB，最大 500,000,000）；流式累计超限会中止读取并抛错，错误信息只包含上限与实际字节数，不包含 URL 或密钥',
        'x-help': '响应体上限，默认 10MB；超限中止并报错。',
        default: 10000000,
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
    '兼容旧版配置字段：`method`、`url`（必填）、`headers`、`query`、`body`、`raw_body`、`timeout_seconds`、`max_response_bytes`、`expect_status`、`parse_json`、`test_method`。',
    '',
    '- `auth`：从 `ctx.secrets`（核心实现读取 `EPS_SECRET_<NAME>` 环境变量或内存注册）引用凭据：`type=bearer` 需 `secret`（写入 `Authorization: Bearer <token>`，可用 `prefix` 改前缀）；`basic` 需 `username_secret`/`password_secret`；`header` 需 `secret`（`header_name` 默认 `X-API-Key`）；`query` 需 `secret`（`query_name` 默认 `api_key`）。不要把 token 明文写进 `headers`；密钥缺失会失败，日志、预览与 `output.url` 不显示密钥值（query 认证参数与敏感 query 参数脱敏为 `***`，URL userinfo 移除）。',
    '- 重定向默认最多跟随 10 跳；跨源重定向会剥离 `Authorization`/`Cookie`/自定义认证头及 token/secret/api_key/password 等敏感请求头与敏感查询参数；只允许重定向到 http/https，301/302/303 按标准把 POST/非 HEAD 改为 GET，307/308 保留方法与请求体。',
    '- 输出总是包含：`status`、`body`（响应文本）、`json`（`parse_json` 开启且能解析时的值，否则 `null`）、`url`（最终 URL）、`elapsed_ms`、`request_id`、`log_id`（trace id 取不到时为空串 `""`）。',
    '- `body` 为字符串或 `raw_body: true` 时按原文发送；否则对象按 JSON 序列化并自动补 `content-type: application/json`。`raw_body` 为字符串时也可直接作为原始请求体。',
    '- `timeout_seconds` 默认 30（0 表示不额外计时，仅受运行器节点超时/取消信号约束）；超时、取消、网络错误都会抛错。',
    '- `max_response_bytes` 默认 10,000,000（10MB），可设 1–500,000,000；服务端 Content-Length 超限或流式读取累计超过上限都会立即中止读取并报错，错误信息不包含 URL、响应内容或密钥。',
    '- `expect_status` 未配置时**不拒绝非 2xx**，照常返回输出；配置后（整数、整数数组或 "200-299"/"2xx"/"200,201" 字符串）不匹配会抛错。',
    '- 副作用节点（`sideEffects: true`）。测试通道：`test_method` 默认 `SKIP` 只返回预览（不发送请求）；`test_method` 为 `GET`/`HEAD` 时用该方法真实探测 `url`（不带请求体，不做 `expect_status` 拒绝，返回真实 outputs）；其它值校验报错。',
    '- 日志只记录方法/脱敏 URL/状态码/耗时；预览中的敏感请求头与敏感查询参数显示为 `***`，URL userinfo 移除。',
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
      prepared = prepareRequest(config, undefined, testMethod === 'GET' || testMethod === 'HEAD' ? ctx.secrets : undefined)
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
        logs.push(`[dryRun] test_method=${testMethod} 真实探测 ${redactUrl(prepared.url, prepared.sensitiveQueryNames)}`)
        const output = await performRequest(probe, ctx, testMethod)
        return { ok: true, output, preview, logs }
      } catch (error) {
        const message = errorMessage(error)
        logs.push(`[dryRun] 探测失败: ${message}`)
        return { ok: false, message, preview, logs }
      }
    }
    logs.push(`[dryRun] 跳过请求（test_method=SKIP）: ${prepared.method} ${redactUrl(prepared.url, prepared.sensitiveQueryNames)}`)
    ctx.logger.info(logs[0]!)
    return { ok: true, preview, output: preview, logs }
  },
  async execute(input, ctx): Promise<HttpRequestOutput> {
    const config = input.config ?? ({} as HttpRequestConfig)
    const prepared = prepareRequest(config, undefined, ctx.secrets)
    return await performRequest(prepared, ctx)
  },
}
