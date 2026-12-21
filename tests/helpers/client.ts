/**
 * 黑盒 HTTP 客户端：手工维护 Cookie / CSRF / Bearer，不依赖任何服务端内部实现。
 */
import { TEST_ADMIN } from './harness.ts'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface ApiResponse<T = any> {
  status: number
  headers: Headers
  body: T
  text: string
}

export interface RequestOptions {
  body?: unknown
  headers?: Record<string, string>
  /** 默认 auto：有 accessToken 且未禁用 bearer 时优先 Bearer，否则 Cookie。 */
  auth?: 'cookie' | 'bearer' | 'none'
  /** Cookie 写入时是否附带 x-csrf-token；默认 true；可传字符串覆盖。 */
  csrf?: boolean | string
  /** 原始请求体（不 JSON 序列化）。 */
  rawBody?: string
  signal?: AbortSignal
}

export interface LoginResult {
  user: {
    id: number | string
    username: string
    displayName: string
    role: 'admin' | 'editor' | 'operator' | 'viewer'
    active: boolean
  }
  csrfToken: string
  accessToken: string
}

export class ApiClient {
  readonly baseUrl: string
  readonly cookies = new Map<string, string>()
  csrfToken: string | null = null
  accessToken: string | null = null
  user: LoginResult['user'] | null = null
  /** cookie 模式下会话是否已建立；bearer 模式下为 false。 */
  cookieSession = false

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
  }

  /** 复制出一个只带 Bearer 的客户端（不共享后续 cookie 变更）。 */
  withBearer(): ApiClient {
    const c = new ApiClient(this.baseUrl)
    c.accessToken = this.accessToken
    c.user = this.user
    c.csrfToken = this.csrfToken
    return c
  }

  /** 复制 cookie jar 但没 token 的匿名客户端。 */
  anonymous(): ApiClient {
    return new ApiClient(this.baseUrl)
  }

  cookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async request<T = any>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) }
    const auth = options.auth ?? 'auto'
    const useBearer = auth === 'bearer' || (auth === 'auto' && this.accessToken !== null && !this.cookieSession)
    const useCookie = auth === 'cookie' || (auth === 'auto' && this.cookieSession)

    if (useBearer) {
      if (!this.accessToken) throw new Error('未登录：缺少 accessToken')
      headers.authorization = `Bearer ${this.accessToken}`
    } else if (useCookie) {
      const cookie = this.cookieHeader()
      if (cookie) headers.cookie = cookie
      const isWrite = method !== 'GET'
      if (isWrite && options.csrf !== false) {
        const token = typeof options.csrf === 'string' ? options.csrf : this.csrfToken
        if (token) headers['x-csrf-token'] = token
      }
    }

    let body: string | undefined
    if (options.rawBody !== undefined) {
      body = options.rawBody
      headers['content-type'] ??= 'application/json'
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body)
      headers['content-type'] = 'application/json'
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body,
      signal: options.signal ?? AbortSignal.timeout(20_000),
    })

    // 记录 Set-Cookie（Node 24 支持 getSetCookie）
    const setCookies: string[] =
      typeof (res.headers as any).getSetCookie === 'function' ? (res.headers as any).getSetCookie() : []
    for (const sc of setCookies) {
      const [pair] = sc.split(';')
      const eq = pair.indexOf('=')
      if (eq > 0) {
        const name = pair.slice(0, eq).trim()
        const value = pair.slice(eq + 1).trim()
        if (value === '' || /max-age=0/i.test(sc) || /expires=thu, 01 jan 1970/i.test(sc)) this.cookies.delete(name)
        else this.cookies.set(name, value)
      }
    }
    const text = await res.text()
    let parsed: unknown = undefined
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    return { status: res.status, headers: res.headers, body: parsed as T, text }
  }

  get<T = any>(path: string, options?: RequestOptions) {
    return this.request<T>('GET', path, options)
  }
  post<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('POST', path, { ...options, body })
  }
  put<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PUT', path, { ...options, body })
  }
  patch<T = any>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PATCH', path, { ...options, body })
  }
  delete<T = any>(path: string, options?: RequestOptions) {
    return this.request<T>('DELETE', path, options)
  }

  /**
   * 登录并保存会话。mode=cookie 走 Cookie+CSRF；mode=bearer 走 Authorization。
   * 返回原始响应，调用方自行断言状态码。
   */
  async login(
    username: string,
    password: string,
    mode: 'cookie' | 'bearer' = 'cookie',
  ): Promise<ApiResponse<LoginResult>> {
    const res = await this.request<LoginResult>('POST', '/api/auth/login', {
      body: { username, password },
      auth: 'none',
    })
    if (res.status === 200 && res.body && typeof res.body === 'object') {
      this.csrfToken = res.body.csrfToken ?? null
      this.accessToken = res.body.accessToken ?? null
      this.user = res.body.user ?? null
      this.cookieSession = mode === 'cookie'
      if (mode === 'bearer') {
        // Bearer 模式不保留 cookie，避免服务端误按 Cookie+CSRF 鉴权
        this.cookies.clear()
      }
    }
    return res
  }

  async loginAdmin(mode: 'cookie' | 'bearer' = 'cookie'): Promise<LoginResult> {
    const res = await this.login(TEST_ADMIN.username, TEST_ADMIN.password, mode)
    if (res.status !== 200) {
      throw new Error(`测试管理员登录失败：HTTP ${res.status} ${res.text}`)
    }
    return res.body
  }
}

/** 断言辅助：返回可读错误信息，便于报告记录响应体。 */
export function describeResponse(res: ApiResponse): string {
  const preview = res.text.length > 1200 ? `${res.text.slice(0, 1200)}…` : res.text
  return `HTTP ${res.status} ${preview}`
}

export function errorShapeOk(body: any): boolean {
  return (
    body !== null &&
    typeof body === 'object' &&
    body.error !== null &&
    typeof body.error === 'object' &&
    typeof body.error.code === 'string' &&
    body.error.code.length > 0 &&
    typeof body.error.message === 'string' &&
    body.error.message.length > 0 &&
    'details' in body.error
  )
}
