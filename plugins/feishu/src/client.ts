import { createHash } from 'node:crypto'
import { errorMessage, isPlainObject, truncate } from './util.js'

export const DEFAULT_BASE_URL = 'https://open.feishu.cn'
export const DEFAULT_TIMEOUT_MS = 30_000

export interface FeishuCredentials {
  appId: string
  appSecret: string
  baseUrl: string
}

export interface FeishuApiErrorInit {
  apiName: string
  status?: number
  code?: number | string
  msg?: string
  logId?: string
}

export class FeishuApiError extends Error {
  readonly apiName: string
  readonly status?: number
  readonly code?: number | string
  readonly logId?: string

  constructor(init: FeishuApiErrorInit) {
    const parts = [`飞书 API ${init.apiName} 失败`]
    if (init.status !== undefined) parts.push(`HTTP ${init.status}`)
    if (init.code !== undefined) parts.push(`code=${init.code}`)
    if (init.msg) parts.push(init.msg)
    if (init.logId) parts.push(`log_id=${init.logId}`)
    super(parts.join('；'))
    this.name = 'FeishuApiError'
    this.apiName = init.apiName
    this.status = init.status
    this.code = init.code
    this.logId = init.logId
  }
}

/** Read Feishu app credentials from the generic environment variables. */
export function readFeishuCredentials(): FeishuCredentials {
  const appId = (process.env.EPS_FEISHU_APP_ID ?? '').trim()
  const appSecret = (process.env.EPS_FEISHU_APP_SECRET ?? '').trim()
  if (appId === '' || appSecret === '') {
    throw new Error('缺少飞书应用凭据：请设置环境变量 EPS_FEISHU_APP_ID 和 EPS_FEISHU_APP_SECRET')
  }
  const rawBase = (process.env.EPS_FEISHU_BASE_URL ?? '').trim() || DEFAULT_BASE_URL
  let baseUrl: string
  try {
    const parsed = new URL(rawBase)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    baseUrl = rawBase.replace(/\/+$/, '')
  } catch {
    throw new Error(`环境变量 EPS_FEISHU_BASE_URL 不是合法的 http(s) 地址: ${rawBase}`)
  }
  return { appId, appSecret, baseUrl }
}

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCacheEntry>()
const inflightTokens = new Map<string, Promise<string>>()

/** Clear the in-process tenant_access_token cache (primarily for tests). */
export function clearTokenCache(): void {
  tokenCache.clear()
  inflightTokens.clear()
}

function tokenCacheKey(creds: FeishuCredentials): string {
  const secretHash = createHash('sha256').update(creds.appSecret).digest('hex')
  return `${creds.baseUrl}|${creds.appId}|${secretHash}`
}

interface RawHttpResult {
  status: number
  ok: boolean
  statusText: string
  text: string
  headers?: Headers
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === 'function') return await response.text()
  if (typeof response.json === 'function') return JSON.stringify(await response.json())
  return ''
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: { apiName: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<RawHttpResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
  const controller = new AbortController()
  let timedOut = false
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    let response: Response
    try {
      response = await fetch(url, { ...init, signal: controller.signal })
    } catch (error) {
      if (timedOut) throw new Error(`飞书 API ${options.apiName} 请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）`)
      if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
      throw new Error(`飞书 API ${options.apiName} 请求失败: ${errorMessage(error)}`)
    }
    let text: string
    try {
      text = await readResponseText(response)
    } catch (error) {
      if (timedOut) throw new Error(`飞书 API ${options.apiName} 请求超时（${Math.max(1, Math.round(timeoutMs / 1000))}s）`)
      if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
      throw new Error(`飞书 API ${options.apiName} 读取响应失败: ${errorMessage(error)}`)
    }
    return {
      status: response.status,
      ok: response.ok,
      statusText: response.statusText ?? '',
      text,
      headers: response.headers,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

function headerLogId(headers: Headers | undefined): string | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined
  const value = headers.get('x-tt-logid') ?? headers.get('x-request-id') ?? undefined
  return value || undefined
}

interface FeishuEnvelope {
  code?: number
  msg?: string
  log_id?: string
  data?: unknown
  [key: string]: unknown
}

function parseEnvelope(apiName: string, result: RawHttpResult): FeishuEnvelope {
  let parsed: unknown
  let parseError: string | null = null
  if (result.text.trim() !== '') {
    try {
      parsed = JSON.parse(result.text)
    } catch (error) {
      parseError = errorMessage(error)
    }
  }
  const envelope = isPlainObject(parsed) ? (parsed as FeishuEnvelope) : undefined
  const code = envelope && (typeof envelope.code === 'number' || typeof envelope.code === 'string') ? envelope.code : undefined
  const msg = envelope && typeof envelope.msg === 'string' ? envelope.msg : ''
  const logId = (envelope && typeof envelope.log_id === 'string' && envelope.log_id) || headerLogId(result.headers)
  if (!result.ok) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      code,
      msg: msg || result.statusText || `HTTP ${result.status}`,
      logId,
    })
  }
  if (!envelope) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      msg: parseError ? `响应不是合法 JSON: ${truncate(result.text, 200)}` : '响应为空或不是 JSON 对象',
      logId: headerLogId(result.headers),
    })
  }
  if (envelope.code !== undefined && envelope.code !== 0) {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      code: envelope.code,
      msg: msg || '未知错误',
      logId,
    })
  }
  return envelope
}

async function requestTenantToken(creds: FeishuCredentials, signal?: AbortSignal, timeoutMs?: number): Promise<string> {
  const apiName = 'tenant_access_token'
  const result = await fetchWithTimeout(
    `${creds.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
      body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
    },
    { apiName, signal, timeoutMs },
  )
  const envelope = parseEnvelope(apiName, result)
  const token = envelope.tenant_access_token
  if (typeof token !== 'string' || token === '') {
    throw new FeishuApiError({
      apiName,
      status: result.status,
      code: typeof envelope.code === 'number' ? envelope.code : undefined,
      msg: '响应缺少 tenant_access_token',
      logId: typeof envelope.log_id === 'string' ? envelope.log_id : headerLogId(result.headers),
    })
  }
  const rawExpire = Number(envelope.expire)
  // Missing/invalid expire falls back to Feishu's default 7200s (old behaviour).
  const expire = Number.isFinite(rawExpire) && rawExpire > 0 ? rawExpire : 7200
  const ttlMs = Math.max((expire - 60) * 1000, 1000)
  tokenCache.set(tokenCacheKey(creds), { token, expiresAt: Date.now() + ttlMs })
  return token
}

/** Obtain a cached tenant_access_token for the configured app. */
export async function getTenantToken(signal?: AbortSignal, timeoutMs?: number): Promise<string> {
  const creds = readFeishuCredentials()
  const key = tokenCacheKey(creds)
  const cached = tokenCache.get(key)
  if (cached && Date.now() < cached.expiresAt) return cached.token
  if (cached) tokenCache.delete(key)
  const existing = inflightTokens.get(key)
  if (existing) return existing
  let promise: Promise<string>
  promise = requestTenantToken(creds, signal, timeoutMs).finally(() => {
    if (inflightTokens.get(key) === promise) inflightTokens.delete(key)
  })
  inflightTokens.set(key, promise)
  return promise
}

export interface FeishuRequestOptions {
  apiName: string
  path: string
  method?: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  /** Attach the tenant_access_token Authorization header (default true). */
  auth?: boolean
}

/**
 * Send a Feishu OpenAPI request. Handles credentials, token caching,
 * timeout/cancellation, non-2xx responses and non-zero envelope `code`.
 * Error messages include the API name, code, msg and log_id, and never include
 * the app secret or bearer token.
 */
export async function feishuRequest<T = FeishuEnvelope>(options: FeishuRequestOptions): Promise<T> {
  if (options.signal?.aborted) throw new Error(`飞书 API ${options.apiName} 请求已取消`)
  const creds = readFeishuCredentials()
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.auth !== false) {
    const token = await getTenantToken(options.signal, options.timeoutMs)
    headers.authorization = `Bearer ${token}`
  }
  let body: string | undefined
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8'
    body = JSON.stringify(options.body)
  }
  const url = new URL(`${creds.baseUrl}${options.path}`)
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined) continue
      url.searchParams.append(key, String(value))
    }
  }
  const result = await fetchWithTimeout(
    url.toString(),
    { method: options.method ?? 'GET', headers, body },
    { apiName: options.apiName, signal: options.signal, timeoutMs: options.timeoutMs },
  )
  return parseEnvelope(options.apiName, result) as T
}
