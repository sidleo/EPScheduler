import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import type { Component, Context } from 'cordis'
import type {
  ApiService,
  AssetsService,
  AuditService,
  AuthContext,
  AuthService,
  Capability,
  DbService,
  EventsService,
  GraphService,
  JobDraft,
  JobsService,
  NodeRegistryService,
  PluginInstallBundleInput,
  PluginInstallInput,
  PluginHostRouteContext,
  PluginInstallUploadInput,
  PluginsService,
  Role,
  RunnerService,
  SchedulerService,
  User,
} from '@epscheduler/sdk'
import { isPluginExtensionResponse } from '@epscheduler/sdk'
import { AppError, ERR, errorBody, errorMessage, isAppError } from './errors.js'
import { isPlainObject, nowIso, parsePagination, safeEqualText, safeJsonParse, sha256Hex } from './util.js'
import { MAX_UPLOAD_BYTES } from './plugins.js'
import type { CodeAssetReadResult, CodeAssetWriteResult } from './assets.js'
import type { Extensions } from './extensions.js'

const requireCjs = createRequire(import.meta.url)
let CORDIS_VERSION = '4.0.0-rc.16'
try {
  CORDIS_VERSION = String(requireCjs('cordis/package.json').version ?? CORDIS_VERSION)
} catch {
  /* keep fallback */
}

const RAW_UPLOAD_CONTENT_TYPES = new Set(['application/zip', 'application/gzip', 'application/x-gzip', 'application/octet-stream'])
const RESOLVE_UPLOAD_PATH = '/api/plugins/resolve-upload'
const RAW_UPLOAD_CONTENT_TYPE_RE = /^(?:application\/zip|application\/gzip|application\/x-gzip|application\/octet-stream)$/i

const SESSION_COOKIE = 'eps_session'
const CSRF_COOKIE = 'eps_csrf'
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60

/** One selectable runtime environment for the Web console's language/runtime dropdowns. */
export interface RuntimeEnvironmentEntry {
  label: string
  /** Command string written to a node's `config.runtime`; '' means the default. */
  value: string
  command: string
  isDefault: boolean
}

export interface RuntimeEnvironmentsResponse {
  python: RuntimeEnvironmentEntry[]
  node: RuntimeEnvironmentEntry[]
}

function envString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Build the runtime environment catalog served by `GET /api/runtime-environments`.
 *  - defaults: value '' (nodes leave `runtime` blank), command = EPS_PYTHON / platform python,
 *    and EPS_NODE / process.execPath for Node.js;
 *  - custom entries come from EPS_RUNTIME_ENVS ({"python": {label: command}, "node": {...}}),
 *    where label = key and value = command. Malformed JSON, non-object sections, empty
 *    labels/commands and other runtime keys are ignored; commands are de-duplicated
 *    (first occurrence wins, defaults first).
 */
export function buildRuntimeEnvironments(env: NodeJS.ProcessEnv = process.env): RuntimeEnvironmentsResponse {
  const platformPython = process.platform === 'win32' ? 'python' : 'python3'
  const pythonDefault = envString(env, 'EPS_PYTHON') ?? platformPython
  const nodeDefault = envString(env, 'EPS_NODE') ?? process.execPath
  const python: RuntimeEnvironmentEntry[] = [{ label: `默认 Python（${pythonDefault}）`, value: '', command: pythonDefault, isDefault: true }]
  const node: RuntimeEnvironmentEntry[] = [{ label: `默认 Node.js（${process.version}）`, value: '', command: nodeDefault, isDefault: true }]
  const seenPython = new Set<string>([pythonDefault])
  const seenNode = new Set<string>([nodeDefault])

  let parsed: unknown
  try {
    const raw = env.EPS_RUNTIME_ENVS
    if (typeof raw !== 'string' || raw.trim() === '') return { python, node }
    parsed = JSON.parse(raw)
  } catch {
    return { python, node }
  }
  if (!isPlainObject(parsed)) return { python, node }
  const addCustom = (kind: 'python' | 'node', target: RuntimeEnvironmentEntry[], seen: Set<string>): void => {
    const section = parsed[kind]
    if (!isPlainObject(section)) return
    for (const [rawLabel, rawCommand] of Object.entries(section)) {
      if (typeof rawCommand !== 'string') continue
      const label = rawLabel.trim()
      const command = rawCommand.trim()
      if (label === '' || command === '') continue
      if (seen.has(command)) continue
      seen.add(command)
      target.push({ label, value: command, command, isDefault: false })
    }
  }
  addCustom('python', python, seenPython)
  addCustom('node', node, seenNode)
  return { python, node }
}

/** Code-asset editor methods exposed by the concrete core Assets service (not part of the SDK AssetsService). */
interface CodeAssetsService extends AssetsService {
  readCodeAsset(relativePath: string): CodeAssetReadResult
  writeCodeAsset(relativePath: string, content: string, expectedSha256: string | null): CodeAssetWriteResult
}

export interface ApiDeps {
  db: DbService
  auth: AuthService
  audit: AuditService
  extensions: Extensions
  events: EventsService
  plugins: PluginsService
  /** Root Cordis context (used to lazily read the workspace-owned node registry for /api/system/info). */
  rootCtx: unknown
  version: string
  host: string
  port: number
  webDist?: string | null
  /** Built agent skill archive (epscheduler-skill.zip) served by the manifest/download routes. */
  skillZipPath?: string | null
  cookieSecure?: boolean
  trustProxy?: boolean | string
  startedAt?: number
}

interface RequestAuth {
  user: User
  csrfToken: string
  tokenHash: string
  via: 'bearer' | 'cookie'
  kind: 'session' | 'agentToken'
  token: string
}

type PublicCap = Capability | 'public'

/** Handler return value that overrides the route's default success status code. */
class HttpResult {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const raw = part.slice(idx + 1).trim()
    try {
      out[key] = decodeURIComponent(raw)
    } catch {
      out[key] = raw
    }
  }
  return out
}

function asObject(body: unknown, what = 'request body'): Record<string, unknown> {
  if (body === undefined || body === null) return {}
  if (!isPlainObject(body)) throw ERR.invalidRequest(`${what} must be a JSON object`)
  return body
}

function eventJobCode(data: unknown): string | undefined {
  if (data !== null && typeof data === 'object') {
    const code = (data as { jobCode?: unknown }).jobCode
    if (typeof code === 'string' && code !== '') return code
  }
  return undefined
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw ERR.invalidRequest(`${field} must be a string`)
  return value
}

function parseId(value: unknown, field = 'id'): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) throw ERR.invalidRequest(`${field} must be a positive integer`)
  return n
}

function parseBooleanQuery(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === '') return undefined
  if (value === true || value === 'true' || value === '1') return true
  if (value === false || value === 'false' || value === '0') return false
  throw ERR.invalidRequest(`${field} must be true or false`)
}

export class Api implements ApiService {
  private readonly instance: FastifyInstance
  private listening = false
  private host: string
  private port: number
  private actualPort: number | null = null
  private readonly startedAt: number
  private readonly cookieSecure: boolean
  private readonly webDist: string | null
  private readonly skillZipPath: string | null
  private skillZipCache: { zip: Buffer; sha256: string } | null = null
  /** Auth resolved in the upload route's onRequest hook (before body parsing) and reused by the handler. */
  private readonly uploadAuth = new WeakMap<FastifyRequest, RequestAuth>()

  constructor(private readonly deps: ApiDeps) {
    this.host = deps.host
    this.port = deps.port
    this.startedAt = deps.startedAt ?? Date.now()
    this.cookieSecure = deps.cookieSecure ?? process.env.EPS_COOKIE_SECURE === '1'
    this.webDist = deps.webDist ? resolve(deps.webDist) : null
    this.skillZipPath = deps.skillZipPath ? resolve(deps.skillZipPath) : null
    this.instance = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024, trustProxy: deps.trustProxy ?? false })
    // Raw binary parser for plugin archive uploads only; JSON routes keep the global 10 MiB limit and
    // the upload route carries its own 64 MiB bodyLimit.
    this.instance.addContentTypeParser(RAW_UPLOAD_CONTENT_TYPE_RE, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body)
    })
    this.registerErrorHandling()
    this.registerRoutes()
    this.registerStaticFallback()
  }

  get fastify(): FastifyInstance {
    return this.instance
  }

  get app(): FastifyInstance {
    return this.instance
  }

  get url(): string | null {
    if (this.actualPort === null) return null
    const host = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host
    return `http://${host}:${this.actualPort}`
  }

  async start(): Promise<{ host: string; port: number }> {
    if (!this.listening) {
      await this.instance.listen({ host: this.host, port: this.port })
      this.listening = true
      const addr = this.instance.server.address()
      if (addr && typeof addr === 'object') {
        this.actualPort = addr.port
        this.host = addr.address === '::' || addr.address === '0.0.0.0' ? this.host : addr.address
      } else {
        this.actualPort = this.port
      }
    }
    return { host: this.host, port: this.actualPort ?? this.port }
  }

  async stop(): Promise<void> {
    if (!this.listening) return
    this.listening = false
    try {
      await this.instance.close()
    } catch {
      /* ignore close errors during shutdown */
    }
  }

  // --- auth helpers --------------------------------------------------------

  private authenticate(req: FastifyRequest, cap: PublicCap): RequestAuth | null {
    if (cap === 'public') return null
    const headers = req.headers
    const authHeader = typeof headers.authorization === 'string' ? headers.authorization : ''
    let token: string | null = null
    let via: 'bearer' | 'cookie' = 'cookie'
    if (/^Bearer\s+/i.test(authHeader)) {
      token = authHeader.replace(/^Bearer\s+/i, '').trim()
      via = 'bearer'
    } else {
      const cookies = parseCookies(headers.cookie)
      token = cookies[SESSION_COOKIE] ?? null
      via = 'cookie'
    }
    if (!token) throw ERR.unauthenticated()
    const ctx: AuthContext | null = this.deps.auth.authenticate(token)
    if (!ctx) throw ERR.unauthenticated('Session is invalid or expired')
    if (!ctx.user.active) throw ERR.unauthenticated('User is inactive')
    if (!this.deps.auth.can(ctx.user.role, cap)) {
      throw ERR.forbidden(`Role "${ctx.user.role}" cannot perform this action`)
    }
    if (via === 'cookie') {
      const method = req.method.toUpperCase()
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const supplied = headers['x-csrf-token']
        const csrf = typeof supplied === 'string' ? supplied : ''
        if (!csrf || !safeEqualText(csrf, ctx.csrfToken)) throw ERR.csrfFailed()
      }
    }
    return { user: ctx.user, csrfToken: ctx.csrfToken, tokenHash: ctx.tokenHash, via, kind: ctx.kind, token }
  }

  private clientIp(req: FastifyRequest): string {
    return req.ip || req.socket?.remoteAddress || 'unknown'
  }

  private setSessionCookies(reply: FastifyReply, sessionToken: string, csrfToken: string): void {
    const secure = this.cookieSecure ? '; Secure' : ''
    reply.header('set-cookie', [
      `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`,
      `${CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`,
    ])
  }

  private clearSessionCookies(reply: FastifyReply): void {
    const secure = this.cookieSecure ? '; Secure' : ''
    reply.header('set-cookie', [
      `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`,
      `${CSRF_COOKIE}=; SameSite=Lax; Path=/; Max-Age=0${secure}`,
    ])
  }

  private audit(actor: string | null, action: string, target: string | null, details: unknown = null, ip?: string | null): void {
    try {
      this.deps.audit.record({ actor, action, target, details, ip: ip ?? null })
    } catch {
      /* audit failures must not break requests */
    }
  }

  // --- error handling ------------------------------------------------------

  private registerErrorHandling(): void {
    this.instance.setErrorHandler((err: unknown, req: FastifyRequest, reply: FastifyReply) => {
      if (isAppError(err)) {
        reply.code(err.status).send(errorBody(err))
        return
      }
      const anyErr = err as { statusCode?: number; code?: string; message?: string; validation?: unknown }
      if (anyErr && typeof anyErr.statusCode === 'number' && anyErr.statusCode >= 400 && anyErr.statusCode < 500) {
        const pathname = (req.url ?? '').split('?')[0]
        if (pathname === RESOLVE_UPLOAD_PATH && anyErr.statusCode === 413) {
          const e = new AppError(413, 'plugin.upload_too_large', 'Uploaded archive exceeds the 64 MiB limit', null)
          reply.code(413).send(errorBody(e))
          return
        }
        if (
          pathname === RESOLVE_UPLOAD_PATH &&
          (anyErr.statusCode === 415 || (typeof anyErr.code === 'string' && anyErr.code.startsWith('FST_ERR_CTP_')))
        ) {
          // JSON/text/unknown content types on the archive upload route are unsupported archives.
          const e = new AppError(415, 'plugin.unsupported_archive', 'Unsupported archive content type', null)
          reply.code(415).send(errorBody(e))
          return
        }
        const message = anyErr.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || anyErr.statusCode === 400 ? 'Invalid request body' : errorMessage(err)
        const e = new AppError(400, 'invalid_request', message, null)
        reply.code(400).send(errorBody(e))
        return
      }
      // Unexpected error: log to stderr, never leak internals.
      try {
        // eslint-disable-next-line no-console
        console.error(`[eps] internal error on ${req.method} ${req.url?.split('?')[0]}:`, err)
      } catch {
        /* ignore */
      }
      const e = ERR.internal('Internal server error')
      reply.code(500).send(errorBody(e))
    })
    this.instance.addHook('onSend', async (req, reply, payload) => {
      if (typeof reply.getHeader('x-content-type-options') === 'undefined') reply.header('x-content-type-options', 'nosniff')
      if (req.url.startsWith('/api/')) {
        if (typeof reply.getHeader('cache-control') === 'undefined') reply.header('cache-control', 'no-store')
      }
      return payload
    })
  }

  // --- route registration --------------------------------------------------

  private route(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    cap: PublicCap,
    status: number,
    handler: (req: FastifyRequest, reply: FastifyReply, auth: RequestAuth | null) => Promise<unknown> | unknown,
  ): void {
    this.instance.route({
      method,
      url,
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const auth = this.authenticate(req, cap)
        const result = await handler(req, reply, auth)
        if (reply.sent) return reply
        if (result instanceof HttpResult) {
          reply.code(result.status)
          return reply.send(result.body === undefined ? undefined : result.body)
        }
        reply.code(status)
        if (status === 204) return reply.send()
        return result === undefined ? reply.send() : reply.send(result)
      },
    })
  }

  private registerRoutes(): void {
    this.registerAuthRoutes()
    this.registerPluginRoutes()
    this.registerEventRoutes()
    this.registerSystemRoutes()
    this.registerExtensionRoutes()
    this.registerHostRouteDispatcher()
  }

  private registerAuthRoutes(): void {
    this.route('POST', '/api/auth/login', 'public', 200, (req, reply) => {
      const body = asObject(req.body)
      if (typeof body.username !== 'string' || typeof body.password !== 'string') {
        throw ERR.invalidRequest('username and password are required')
      }
      const ip = this.clientIp(req)
      let result
      try {
        result = this.deps.auth.login(body.username, body.password, ip)
      } catch (err) {
        if (isAppError(err)) {
          this.audit(body.username, 'auth.login.failure', body.username, { username: body.username, reason: err.code }, ip)
        }
        throw err
      }
      if (!result) {
        this.audit(body.username, 'auth.login.failure', body.username, { username: body.username, reason: 'invalid_credentials' }, ip)
        throw ERR.unauthenticated('Invalid username or password')
      }
      this.setSessionCookies(reply, result.sessionToken, result.csrfToken)
      this.audit(result.user.username, 'auth.login.success', result.user.username, { username: result.user.username, role: result.user.role }, ip)
      return { user: result.user, csrfToken: result.csrfToken, accessToken: result.sessionToken }
    })

    this.route('GET', '/api/auth/me', 'read', 200, (_req, _reply, auth) => {
      return { user: auth!.user, csrfToken: auth!.csrfToken }
    })

    this.route('POST', '/api/auth/logout', 'read', 200, (req, reply, auth) => {
      this.deps.auth.logoutByToken(auth!.token)
      this.clearSessionCookies(reply)
      this.audit(auth!.user.username, 'auth.logout', auth!.user.username, null, this.clientIp(req))
      return { ok: true }
    })

    this.route('POST', '/api/auth/change-password', 'read', 200, (req, _reply, auth) => {
      const body = asObject(req.body)
      if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
        throw ERR.invalidRequest('currentPassword and newPassword are required')
      }
      this.deps.auth.changePassword(auth!.user.id, body.currentPassword, body.newPassword, auth!.tokenHash)
      this.audit(auth!.user.username, 'auth.password.change', auth!.user.username, { username: auth!.user.username }, this.clientIp(req))
      return { ok: true }
    })

    // --- agent access tokens (login sessions only; each user manages only their own) ---
    const requireLoginSession = (auth: RequestAuth | null): RequestAuth => {
      if (!auth || auth.kind !== 'session') {
        throw ERR.forbidden('Agent access tokens cannot manage agent access tokens')
      }
      return auth
    }

    this.route('GET', '/api/auth/ai-tokens', 'read', 200, (_req, _reply, auth) => {
      const session = requireLoginSession(auth)
      return { items: this.deps.auth.listAiTokens(session.user.id) }
    })

    this.route('POST', '/api/auth/ai-tokens', 'read', 201, (req, _reply, auth) => {
      const session = requireLoginSession(auth)
      const body = asObject(req.body)
      const result = this.deps.auth.createAiToken(session.user.id, body.name as string)
      this.audit(session.user.username, 'auth.ai_token.create', String(result.id), { name: result.name }, this.clientIp(req))
      return result
    })

    this.route('DELETE', '/api/auth/ai-tokens/:id', 'read', 204, (req, _reply, auth) => {
      const session = requireLoginSession(auth)
      const id = parseId((req.params as { id?: string }).id, 'id')
      this.deps.auth.revokeAiToken(session.user.id, id)
      this.audit(session.user.username, 'auth.ai_token.revoke', String(id), null, this.clientIp(req))
      return undefined
    })
  }

  private pluginActor(auth: RequestAuth | null): string {
    return auth?.user.username ?? 'admin'
  }

  private registerPluginRoutes(): void {
    // Plugin catalog is readable by every logged-in role (Web shell/builtin page guards need
    // the live built-in enable state); all plugin management/write routes below remain admin-only.
    this.route('GET', '/api/plugins', 'read', 200, () => ({ items: this.deps.plugins.list() }))

    // Raw archive upload (admin + CSRF enforced inside the handler before any archive processing).
    this.instance.route({
      method: 'POST',
      url: RESOLVE_UPLOAD_PATH,
      bodyLimit: MAX_UPLOAD_BYTES,
      // Authentication/RBAC/CSRF and the Content-Length precheck run BEFORE Fastify reads the body, so
      // unauthenticated or unauthorized clients cannot hold connections or buffer 64 MiB of archive data.
      onRequest: async (req: FastifyRequest) => {
        const auth = this.authenticate(req, 'admin')
        this.uploadAuth.set(req, auth!)
        const rawLength = req.headers['content-length']
        if (typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim()) && Number(rawLength) > MAX_UPLOAD_BYTES) {
          throw new AppError(413, 'plugin.upload_too_large', `Uploaded archive exceeds the ${MAX_UPLOAD_BYTES} byte limit`)
        }
      },
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const auth = this.uploadAuth.get(req) ?? this.authenticate(req, 'admin')
        const contentType = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
        if (!RAW_UPLOAD_CONTENT_TYPES.has(contentType)) {
          throw new AppError(415, 'plugin.unsupported_archive', 'Unsupported archive content type; use application/zip, application/gzip, application/x-gzip or application/octet-stream')
        }
        const q = req.query as Record<string, unknown>
        const filename = typeof q.filename === 'string' ? q.filename : ''
        if (filename.trim() === '') throw ERR.invalidRequest('filename query parameter is required')
        let data: Buffer
        if (Buffer.isBuffer(req.body)) data = req.body
        else if (req.body instanceof Uint8Array) data = Buffer.from(req.body)
        else throw new AppError(415, 'plugin.unsupported_archive', 'Request body must be raw archive bytes')
        const result = await this.deps.plugins.resolveUpload({ filename, data }, this.pluginActor(auth))
        reply.code(200)
        return result
      },
    })
    this.route('POST', '/api/plugins/install-upload', 'admin', 200, async (req, _reply, auth) => {
      return this.deps.plugins.installUpload(req.body as PluginInstallUploadInput, this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/resolve', 'admin', 200, async (req, _reply, auth) => {
      const body = asObject(req.body)
      if (typeof body.url !== 'string') throw ERR.invalidRequest('url is required')
      if (body.ref !== undefined && typeof body.ref !== 'string') throw ERR.invalidRequest('ref must be a string')
      return (this.deps.plugins as unknown as { resolve(input: { url: string; ref?: string }, actor?: string): Promise<unknown> }).resolve(
        { url: body.url, ref: body.ref as string | undefined },
        this.pluginActor(auth),
      )
    })
    this.route('POST', '/api/plugins/resolve-bundle', 'admin', 200, async (req, _reply, auth) => {
      const body = asObject(req.body)
      if (typeof body.path !== 'string') throw ERR.invalidRequest('path is required')
      return (this.deps.plugins as unknown as { resolveBundle(path: string, actor?: string): Promise<unknown> }).resolveBundle(body.path, this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/install', 'admin', 200, async (req, _reply, auth) => {
      return this.deps.plugins.install(req.body as PluginInstallInput, this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/install-bundle', 'admin', 200, async (req, _reply, auth) => {
      return this.deps.plugins.installBundle(req.body as PluginInstallBundleInput, this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/enable', 'admin', 200, async (req, _reply, auth) => {
      const body = asObject(req.body)
      return this.deps.plugins.enable(requireString(body.name, 'name'), this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/disable', 'admin', 200, async (req, _reply, auth) => {
      const body = asObject(req.body)
      return this.deps.plugins.disable(requireString(body.name, 'name'), this.pluginActor(auth))
    })
    this.route('POST', '/api/plugins/rollback', 'admin', 200, async (req, _reply, auth) => {
      const body = asObject(req.body)
      return this.deps.plugins.rollback(requireString(body.name, 'name'), requireString(body.version, 'version'), this.pluginActor(auth))
    })
    for (const [path, enabled, action] of [
      ['/api/plugins/components/enable', true, 'plugin.component.enable'],
      ['/api/plugins/components/disable', false, 'plugin.component.disable'],
    ] as const) {
      this.route('POST', path, 'admin', 200, (req, _reply, auth) => {
        const body = asObject(req.body)
        if (typeof body.name !== 'string' || body.name.trim() === '') throw ERR.invalidRequest('name must be a non-empty string')
        if (typeof body.component !== 'string' || body.component.trim() === '') throw ERR.invalidRequest('component must be a non-empty string')
        const info = this.deps.plugins.setComponentEnabled(body.name, body.component, enabled)
        this.audit(auth!.user.username, action, body.name, { component: body.component }, this.clientIp(req))
        return info
      })
    }
    this.route('POST', '/api/plugins/remove', 'admin', 204, async (req, _reply, auth) => {
      const body = asObject(req.body)
      await this.deps.plugins.remove(requireString(body.name, 'name'), this.pluginActor(auth))
      return undefined
    })
  }

  private registerEventRoutes(): void {
    this.instance.route({
      method: 'GET',
      url: '/api/events',
      handler: async (req, reply) => {
        const auth = this.authenticate(req, 'read')!
        const sessionToken = auth.token
        reply.hijack()
        const raw = reply.raw
        raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff',
        })
        raw.write(': connected\n\n')
        let closed = false
        const safeWrite = (chunk: string) => {
          if (closed) return
          try {
            raw.write(chunk)
          } catch {
            cleanup()
          }
        }
        const unsubscribe = this.deps.events.subscribe((event, data) => {
          // Re-authenticate on every event so role changes, deactivation, deletion or expiry
          // take effect for an already-open stream instead of freezing the role at connect time.
          const live = this.deps.auth.authenticate(sessionToken)
          if (!live || !live.user.active) {
            cleanup()
            return
          }
          const viewer = live.user
          const isAdmin = this.deps.auth.can(viewer.role, 'admin')
          if (!isAdmin) {
            const jobCode = eventJobCode(data)
            if (jobCode !== undefined) {
              const jobs = this.jobsService()
              if (!jobs || !jobs.isVisibleTo(jobCode, viewer.id)) return
            }
          }
          safeWrite(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        })
        const heartbeat = setInterval(() => safeWrite(': heartbeat\n\n'), 15_000)
        heartbeat.unref?.()
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          try {
            raw.end()
          } catch {
            /* ignore */
          }
        }
        req.raw.on('close', cleanup)
        req.raw.on('error', cleanup)
        raw.on('error', cleanup)
      },
    })
  }

  private uptimeSeconds(): number {
    return Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000))
  }

  private readSkillZip(): { zip: Buffer; sha256: string } {
    if (this.skillZipCache) return this.skillZipCache
    if (!this.skillZipPath || !existsSync(this.skillZipPath)) {
      throw new AppError(503, 'skill_unavailable', 'The agent skill package is not built for this instance')
    }
    const zip = readFileSync(this.skillZipPath)
    this.skillZipCache = { zip, sha256: sha256Hex(zip) }
    return this.skillZipCache
  }

  private registerSystemRoutes(): void {
    this.route('GET', '/api/health', 'public', 200, () => ({
      status: 'ok',
      version: this.deps.version,
      uptimeSeconds: this.uptimeSeconds(),
    }))

    // Public agent skill archive + version manifest (the archive contains no secrets).
    this.route('GET', '/api/agent/skill/manifest', 'public', 200, (_req, reply) => {
      const pkg = this.readSkillZip()
      reply.header('cache-control', 'no-cache')
      return {
        version: this.deps.version,
        filename: `epscheduler-skill-${this.deps.version}.zip`,
        bytes: pkg.zip.length,
        sha256: pkg.sha256,
        downloadUrl: '/api/agent/skill/download',
      }
    })

    this.route('GET', '/api/agent/skill/download', 'public', 200, (_req, reply) => {
      const pkg = this.readSkillZip()
      reply.header('content-type', 'application/zip')
      reply.header('content-disposition', `attachment; filename="epscheduler-skill-${this.deps.version}.zip"`)
      reply.header('content-length', String(pkg.zip.length))
      reply.header('cache-control', 'no-cache')
      return pkg.zip
    })

    this.route('GET', '/api/system/info', 'read', 200, () => ({
      version: this.deps.version,
      node: process.version,
      cordis: CORDIS_VERSION,
      uptimeSeconds: this.uptimeSeconds(),
      plugins: this.deps.plugins.list().filter((p) => p.status === 'active').length,
      nodes: this.countAvailableNodes(),
    }))

    this.route('GET', '/api/system/stats', 'read', 200, (_req, _reply, auth) => {
      const db = this.deps.db
      const count = (sql: string): number => Number(db.get<{ c: number }>(sql)?.c ?? 0)
      const isAdmin = Boolean(auth && this.deps.auth.can(auth.user.role, 'admin'))
      const visibleCodes = auth && !isAdmin ? (this.jobsService()?.visibleJobCodes(auth.user.id) ?? []) : undefined
      const stats: Record<string, number> = {
        jobs: visibleCodes ? visibleCodes.length : count('SELECT COUNT(*) AS c FROM jobs'),
        enabledJobs: visibleCodes
          ? this.countInChunks('SELECT COUNT(*) AS c FROM jobs WHERE enabled = 1 AND code IN', visibleCodes)
          : count('SELECT COUNT(*) AS c FROM jobs WHERE enabled = 1'),
        runs: visibleCodes
          ? this.countInChunks('SELECT COUNT(*) AS c FROM runs WHERE job_code IN', visibleCodes)
          : count('SELECT COUNT(*) AS c FROM runs'),
        plugins: count('SELECT COUNT(*) AS c FROM plugins'),
      }
      if (isAdmin) {
        stats.users = count('SELECT COUNT(*) AS c FROM users')
      }
      return stats
    })

  }

  /** The node registry is owned by the built-in workspace plugin; read it lazily at request time. */
  private countAvailableNodes(): number {
    try {
      const root = this.deps.rootCtx as unknown as {
        get?: (name: string) => unknown
        nodes?: { listInfo(): { available: boolean }[] }
      } | undefined
      const lazy = root && typeof root.get === 'function' ? root.get('nodes') : root?.nodes
      const nodes = lazy as { listInfo(): { available: boolean }[] } | undefined
      return nodes ? nodes.listInfo().filter((n) => n.available).length : 0
    } catch {
      return 0
    }
  }

  /** The jobs service is owned by the built-in jobs plugin; read it lazily at request time. */
  private jobsService(): JobsService | undefined {
    try {
      const root = this.deps.rootCtx as unknown as {
        get?: (name: string) => unknown
        jobs?: JobsService
      } | undefined
      const lazy = root && typeof root.get === 'function' ? root.get('jobs') : root?.jobs
      return lazy as JobsService | undefined
    } catch {
      return undefined
    }
  }

  /** Count rows whose job code column is in `codes`, chunking to stay below SQLite's parameter limit. */
  private countInChunks(prefix: string, codes: readonly string[]): number {
    if (codes.length === 0) return 0
    let total = 0
    for (let i = 0; i < codes.length; i += 500) {
      const chunk = codes.slice(i, i + 500)
      const sql = `${prefix} (${chunk.map(() => '?').join(', ')})`
      total += Number(this.deps.db.get<{ c: number }>(sql, chunk)?.c ?? 0)
    }
    return total
  }

  // --- built-in host routes / static hosting / SPA fallback ---------------

  /**
   * Dynamic dispatch for full host routes contributed by built-in plugins (`ctx.extensions.registerHostRoute`).
   * The wildcard sits behind every more specific kernel/extension route; matching host routes are looked up
   * live so disabling a built-in plugin makes its previously registered URLs return 404 immediately.
   */
  private registerHostRouteDispatcher(): void {
    const handler = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const rawUrl = String(req.raw.url ?? req.url ?? '/').split('?')[0] ?? '/'
      const match = this.deps.extensions.matchHostRoute(req.method, rawUrl)
      if (!match) throw ERR.notFound(`Route ${rawUrl} not found`)
      const auth = this.authenticate(req, match.route.capability)
      const ctx: PluginHostRouteContext = {
        req,
        reply,
        user: auth ? auth.user : null,
        csrfToken: auth ? auth.csrfToken : null,
        ip: this.clientIp(req),
        params: match.params,
        query: req.query as Record<string, unknown>,
        body: req.body,
        audit: (actor, action, target, details = null, ip = null) => this.audit(actor, action, target, details, ip),
      }
      const result = await match.route.handler(ctx)
      return this.sendExtensionResult(reply, result)
    }
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      this.instance.route({ method, url: '/api/*', handler })
      this.instance.route({ method, url: '/webhook/*', handler })
    }
  }

  /** Send a plugin handler result (plain value, reply() or error() envelope) using the extension runtime rules. */
  private sendExtensionResult(reply: FastifyReply, result: unknown): FastifyReply {
    if (isPluginExtensionResponse(result)) {
      if (result.kind === 'error') {
        reply.code(result.status).send({
          error: { code: result.code ?? 'error', message: result.message ?? 'Error', details: result.details ?? null },
        })
        return reply
      }
      reply.code(result.status)
      if (result.status === 204 || result.body === undefined) return reply.send()
      return reply.send(result.body as never)
    }
    reply.code(200)
    if (result === undefined) return reply.send()
    return reply.send(result as never)
  }

  private registerExtensionRoutes(): void {
    this.route('GET', '/api/ext/ui', 'read', 200, (_req, _reply, auth) => ({
      items: this.deps.extensions.listWebPages(auth?.user.role),
    }))
    this.route('GET', '/api/ext/pages', 'read', 200, (_req, _reply, auth) => ({
      items: this.deps.extensions.listWebPages(auth?.user.role),
    }))
    this.route('GET', '/api/ext/slots', 'read', 200, (_req, _reply, auth) => ({
      items: this.deps.extensions.listSlots(auth?.user.role),
    }))
    this.route('GET', '/api/ext/settings', 'read', 200, () => ({ items: this.deps.extensions.listSettings() }))

    this.route('GET', '/api/ext/commands', 'read', 200, () => ({ items: this.deps.extensions.listCliCommands() }))

    this.route('GET', '/api/ext/assets/:pluginId/*', 'read', 200, (req, reply) => {
      const pluginId = String((req.params as Record<string, unknown>).pluginId ?? '')
      const urlPath = String(req.raw.url ?? req.url ?? '').split('?')[0] ?? ''
      const marker = '/api/ext/assets/'
      let rawRelative = ''
      if (urlPath.startsWith(marker)) {
        const rest = urlPath.slice(marker.length)
        const slash = rest.indexOf('/')
        rawRelative = slash === -1 ? '' : rest.slice(slash + 1)
      }
      const asset = this.deps.extensions.resolveAsset(pluginId, rawRelative)
      reply.header('content-type', asset.contentType).header('cache-control', 'no-cache')
      reply.code(200)
      return reply.send(asset.content)
    })

    const extApiHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const pluginId = String((req.params as Record<string, unknown>).pluginId ?? '')
      const urlPath = String(req.raw.url ?? req.url ?? '').split('?')[0] ?? ''
      const marker = '/api/ext/api/'
      let rawRelative = '/'
      if (urlPath.startsWith(marker)) {
        const rest = urlPath.slice(marker.length)
        const slash = rest.indexOf('/')
        rawRelative = slash === -1 ? '/' : rest.slice(slash)
      }
      const match = this.deps.extensions.matchApiRoute(pluginId, req.method, rawRelative)
      if (!match) throw ERR.notFound('Extension API route not found')
      const auth = this.authenticate(req, match.route.capability)
      const ctx = {
        params: match.params,
        query: req.query as Record<string, unknown>,
        body: req.body,
        user: auth!.user,
        ...(auth!.via === 'cookie' ? { csrfToken: auth!.csrfToken } : {}),
      }
      let result: unknown
      try {
        result = await match.route.handler(ctx)
      } catch {
        reply.code(500).send({ error: { code: 'internal_error', message: 'Internal server error', details: null } })
        return reply
      }
      return this.sendExtensionResult(reply, result)
    }
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      this.route(method, '/api/ext/api/:pluginId/*', 'read', 200, extApiHandler)
      this.route(method, '/api/ext/api/:pluginId', 'read', 200, extApiHandler)
    }

    this.route('POST', '/api/ext/cli/:pluginId/:command', 'read', 200, async (req, reply, auth) => {
      const params = req.params as { pluginId?: string; command?: string }
      const command = this.deps.extensions.getCliCommand(String(params.pluginId ?? ''), String(params.command ?? ''))
      if (!command) throw ERR.notFound('Extension CLI command not found')
      const rawBody = req.body
      let args: string[] = []
      if (rawBody !== undefined && rawBody !== null) {
        if (!isPlainObject(rawBody)) throw ERR.invalidRequest('request body must be a JSON object')
        if (rawBody.args !== undefined && rawBody.args !== null) {
          if (!Array.isArray(rawBody.args) || rawBody.args.some((a) => typeof a !== 'string')) {
            throw ERR.invalidRequest('args must be an array of strings')
          }
          args = [...(rawBody.args as string[])]
        }
      }
      const ctx = {
        args,
        user: auth!.user,
        ...(auth!.via === 'cookie' ? { csrfToken: auth!.csrfToken } : {}),
      }
      let result: unknown
      try {
        result = await command.handler(ctx)
      } catch {
        reply.code(500).send({ error: { code: 'internal_error', message: 'Internal server error', details: null } })
        return reply
      }
      return this.sendExtensionResult(reply, result)
    })
  }

  private registerStaticFallback(): void {
    this.instance.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      const rawUrl = req.raw.url ?? req.url ?? '/'
      const pathname = rawUrl.split('?')[0] ?? '/'
      const isApi = pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/webhook/')
      const method = req.method.toUpperCase()
      if (pathname === '/llms.txt') {
        reply.code(404).send(errorBody(ERR.notFound(`Route ${pathname} not found`)))
        return
      }
      if (!isApi && this.webDist && (method === 'GET' || method === 'HEAD')) {
        const root = this.webDist
        let rel = pathname
        try {
          rel = decodeURIComponent(pathname)
        } catch {
          /* keep raw */
        }
        rel = rel.replace(/^\/+/, '')
        if (rel === '' || rel.endsWith('/')) rel = `${rel}index.html`
        const abs = resolve(root, rel)
        const within = abs === root || abs.startsWith(root + sep)
        if (within && existsSync(abs) && statSync(abs).isFile()) {
          const body = readFileSync(abs)
          reply.code(200).header('content-type', MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream')
          if (pathname.startsWith('/assets/')) reply.header('cache-control', 'public, max-age=3600')
          return reply.send(method === 'HEAD' ? undefined : body)
        }
        const accept = String(req.headers.accept ?? '')
        const indexFile = resolve(root, 'index.html')
        if (accept.includes('text/html') || accept.includes('*/*')) {
          if (existsSync(indexFile)) {
            reply.code(200).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-cache')
            return reply.send(method === 'HEAD' ? undefined : readFileSync(indexFile))
          }
        }
      }
      reply.code(404).send(errorBody(ERR.notFound(`Route ${pathname} not found`)))
    })
  }
}

export interface ApiPluginConfig {
  host: string
  port: number
  version: string
  webDist?: string | null
  skillZipPath?: string | null
  cookieSecure?: boolean
  /** Express-style trust proxy setting (EPS_TRUST_PROXY); default false. */
  trustProxy?: boolean | string
}

export const apiPlugin: Component<ApiPluginConfig> = {
  name: 'eps-api',
  inject: ['db', 'auth', 'audit', 'extensions', 'events', 'plugins'],
  apply(ctx: Context, config: ApiPluginConfig) {
    const api = new Api({
      db: ctx.db,
      auth: ctx.auth,
      audit: ctx.audit,
      extensions: ctx.extensions as Extensions,
      events: ctx.events,
      plugins: ctx.plugins,
      rootCtx: ctx,
      version: config.version,
      host: config.host,
      port: config.port,
      webDist: config.webDist,
      skillZipPath: config.skillZipPath,
      cookieSecure: config.cookieSecure,
      trustProxy: config.trustProxy,
    })
    ctx.provide('api', api)
    ctx.effect(() => () => api.stop())
  },
}
