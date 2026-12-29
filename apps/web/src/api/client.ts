import type {
  AiTokenListResponse,
  AuditPage,
  AlertAck,
  AlertsResponse,
  Backfill,
  BackfillPlanItem,
  BackfillRequest,
  CodeAsset,
  CodeAssetSaveInput,
  CodeAssetSaveResult,
  CreateAiTokenResponse,
  ExportResponse,
  HealthInfo,
  Issue,
  JobAssignableUser,
  JobDetail,
  JobDraft,
  JobRevision,
  JobSummary,
  LoginResponse,
  MeResponse,
  NodeTypeInfo,
  Page,
  PluginInfo,
  PluginInstallRequest,
  PluginInstallUploadRequest,
  PluginResolveResponse,
  PluginResolveUploadResponse,
  Role,
  RerunRequest,
  RunDetail,
  RunSummary,
  SystemInfo,
  SystemStats,
  User,
  ValidateResponse,
  WebhookTokenResponse,
  WebhookTokenStatus,
  RuntimeEnvironments,
  UiExtensionPageListResponse,
  UiExtensionSlotListResponse,
  PluginSettingsListResponse,
  RunStatus,
  TriggerType,
  CodeAssetFileListResponse,
  JobResourceFileListResponse,
  JobResourceResponse,
  JobResourceSaveInput,
  JobResourceSaveResult,
  JobResourceMigrateRequest,
  JobResourceMigrateResponse,
  JobBundleResponse,
  TransferImportRequest,
  TransferImportPreviewResponse,
} from './types'
import { uploadArchiveContentType } from '../utils/upload'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details: unknown = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error) return err.message
  return '发生未知错误'
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

let csrfToken: string | null = null
let unauthorizedHandler: (() => void) | null = null

export function setCsrfToken(token: string | null): void {
  csrfToken = token
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

export const STATUS_FALLBACK: Record<number, string> = {
  400: '提交的内容有误，请检查填写内容后再试',
  401: '登录状态已过期，请重新登录',
  403: '没有权限执行这个操作',
  404: '没有找到对应的内容，可能已被删除',
  409: '当前状态不允许这个操作，请刷新后重试',
  422: '提交的内容没有通过检查，请修改后重试',
  429: '操作太频繁，请稍后再试',
  500: '服务出了点问题，请稍后重试',
  502: '服务暂时不可用，请稍后重试',
  503: '服务暂时不可用，请稍后重试',
  504: '请求超时，请稍后重试',
}

type QueryValue = string | number | boolean | null | undefined

function buildQuery(query?: Record<string, QueryValue>): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

interface RequestOptions {
  body?: unknown
  /** 原始二进制请求体（本地插件安装包上传） */
  rawBody?: BodyInit
  rawContentType?: string
  query?: Record<string, QueryValue>
  signal?: AbortSignal
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const { body, rawBody, rawContentType, query, signal } = options
  const headers: Record<string, string> = { Accept: 'application/json' }
  const upperMethod = method.toUpperCase()
  const isWrite = upperMethod !== 'GET' && upperMethod !== 'HEAD'
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  else if (rawBody !== undefined) headers['Content-Type'] = rawContentType ?? 'application/octet-stream'
  if (isWrite && csrfToken) headers['x-csrf-token'] = csrfToken

  let response: Response
  try {
    response = await fetch(`${path}${buildQuery(query)}`, {
      method: upperMethod,
      headers,
      credentials: 'include',
      body: body !== undefined ? JSON.stringify(body) : rawBody,
      signal,
    })
  } catch (err) {
    if (isAbortError(err)) throw err
    throw new ApiError(0, 'network_error', '无法连接服务，请检查网络后重试')
  }

  if (response.status === 204) return undefined as T

  const rawText = await response.text().catch(() => '')
  let payload: unknown = null
  if (rawText) {
    try {
      payload = JSON.parse(rawText)
    } catch {
      payload = null
    }
  }

  if (!response.ok) {
    let code = 'http_error'
    let message = STATUS_FALLBACK[response.status] ?? '操作没有成功，请稍后重试'
    let details: unknown = null
    if (payload && typeof payload === 'object' && 'error' in payload) {
      const errObj = (payload as { error?: unknown }).error
      if (errObj && typeof errObj === 'object') {
        const e = errObj as { code?: unknown; message?: unknown; details?: unknown }
        if (typeof e.code === 'string' && e.code) code = e.code
        if (typeof e.message === 'string' && e.message) message = e.message
        if (e.details !== undefined) details = e.details
      }
    }
    const error = new ApiError(response.status, code, message, details)
    if (response.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/me') {
      unauthorizedHandler?.()
    }
    throw error
  }

  return payload as T
}

export interface JobListQuery {
  page?: number
  size?: number
  search?: string
  group?: string
  enabled?: boolean
}

export interface RunListQuery {
  jobCode?: string
  /** 按父运行筛选子作业运行；必须与 parentRunSeq 同时提供。 */
  parentJobCode?: string
  parentRunSeq?: number
  /** 仅返回顶层运行（parentJobCode 为 null）；不能与 parentJobCode/parentRunSeq 同时使用。 */
  rootOnly?: boolean
  /** 状态筛选（单值；HTTP 仅接受单值） */
  status?: RunStatus
  /** 触发方式筛选（单值；含 'plugin'） */
  triggerType?: TriggerType
  page?: number
  size?: number
}

function normalizeItems<T>(res: T[] | { items?: T[] } | null | undefined): T[] {
  if (Array.isArray(res)) return res
  return Array.isArray(res?.items) ? res.items : []
}

function normalizeBackfill(res: Backfill | { backfill?: Backfill }): Backfill {
  if (res && typeof res === 'object' && 'backfill' in res && res.backfill) return res.backfill
  return res as Backfill
}

export interface AuditListQuery {
  page?: number
  size?: number
}

export interface CreateJobBody {
  code: string
  name: string
  description?: string
  group?: string
}

export interface CreateUserBody {
  username: string
  displayName: string
  password: string
  role: Role
}

export interface UpdateUserBody {
  displayName?: string
  role?: Role
  active?: boolean
  password?: string
}

export const api = {
  /* ------------------------------- 认证 ------------------------------- */
  login(username: string, password: string): Promise<LoginResponse> {
    return request<LoginResponse>('POST', '/api/auth/login', {
      body: { username, password },
    })
  },
  me(signal?: AbortSignal): Promise<MeResponse> {
    return request<MeResponse>('GET', '/api/auth/me', { signal })
  },
  logout(): Promise<void> {
    return request<void>('POST', '/api/auth/logout')
  },
  changePassword(body: { currentPassword: string; newPassword: string }): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('POST', '/api/auth/change-password', { body })
  },
  listAiTokens(signal?: AbortSignal): Promise<AiTokenListResponse> {
    return request<AiTokenListResponse>('GET', '/api/auth/ai-tokens', { signal })
  },
  createAiToken(body: { name: string }): Promise<CreateAiTokenResponse> {
    return request<CreateAiTokenResponse>('POST', '/api/auth/ai-tokens', { body })
  },
  revokeAiToken(id: number): Promise<void> {
    return request<void>('DELETE', `/api/auth/ai-tokens/${id}`)
  },

  /* ------------------------------- 作业 ------------------------------- */
  listJobs(query: JobListQuery = {}, signal?: AbortSignal): Promise<Page<JobSummary>> {
    return request<Page<JobSummary>>('GET', '/api/jobs', {
      query: {
        page: query.page,
        size: query.size,
        search: query.search,
        group: query.group,
        enabled: query.enabled === undefined ? undefined : query.enabled ? 'true' : 'false',
      },
      signal,
    })
  },
  createJob(body: CreateJobBody): Promise<JobDetail> {
    return request<JobDetail>('POST', '/api/jobs', { body })
  },
  getJob(code: string, signal?: AbortSignal): Promise<JobDetail> {
    return request<JobDetail>('GET', `/api/jobs/${encodeURIComponent(code)}`, { signal })
  },
  updateJob(code: string, draft: JobDraft): Promise<JobDetail> {
    return request<JobDetail>('PUT', `/api/jobs/${encodeURIComponent(code)}`, { body: draft })
  },
  updateJobAccess(
    code: string,
    body: { ownerUserId?: number; authorizedUserIds?: number[] },
  ): Promise<JobDetail> {
    return request<JobDetail>('PUT', `/api/jobs/${encodeURIComponent(code)}/access`, { body })
  },
  listAssignableUsers(signal?: AbortSignal): Promise<{ items: JobAssignableUser[] }> {
    return request<{ items: JobAssignableUser[] }>('GET', '/api/jobs/assignable-users', { signal })
  },
  deleteJob(code: string): Promise<void> {
    return request<void>('DELETE', `/api/jobs/${encodeURIComponent(code)}`)
  },
  validateJob(code: string, draft?: JobDraft): Promise<ValidateResponse> {
    return request<ValidateResponse>('POST', `/api/jobs/${encodeURIComponent(code)}/validate`, {
      body: draft,
    })
  },
  publishJob(code: string, message?: string): Promise<JobRevision> {
    return request<JobRevision>('POST', `/api/jobs/${encodeURIComponent(code)}/publish`, {
      body: { message: message && message.trim() ? message.trim() : undefined },
    })
  },
  listRevisions(code: string, signal?: AbortSignal): Promise<{ items: JobRevision[] }> {
    return request<{ items: JobRevision[] }>('GET', `/api/jobs/${encodeURIComponent(code)}/revisions`, {
      signal,
    })
  },
  rollbackJob(code: string, revNo: number): Promise<JobDetail> {
    return request<JobDetail>('POST', `/api/jobs/${encodeURIComponent(code)}/rollback`, {
      body: { revNo },
    })
  },
  enableJob(code: string): Promise<JobDetail> {
    return request<JobDetail>('POST', `/api/jobs/${encodeURIComponent(code)}/enable`)
  },
  disableJob(code: string): Promise<JobDetail> {
    return request<JobDetail>('POST', `/api/jobs/${encodeURIComponent(code)}/disable`)
  },
  getWebhookStatus(code: string, signal?: AbortSignal): Promise<WebhookTokenStatus> {
    return request<WebhookTokenStatus>('GET', `/api/jobs/${encodeURIComponent(code)}/webhook-token`, {
      signal,
    })
  },
  rotateWebhookToken(code: string): Promise<WebhookTokenResponse> {
    return request<WebhookTokenResponse>('POST', `/api/jobs/${encodeURIComponent(code)}/webhook-token/rotate`)
  },
  exportJob(code: string): Promise<ExportResponse> {
    return request<ExportResponse>('GET', `/api/jobs/${encodeURIComponent(code)}/export`)
  },
  exportJobBundle(code: string, signal?: AbortSignal): Promise<JobBundleResponse> {
    return request<JobBundleResponse>('GET', `/api/jobs/${encodeURIComponent(code)}/export`, {
      query: { include: 'resources' },
      signal,
    })
  },
  /** 作业级资源（job://<path>）；未加前缀的路径仍属于当前用户的个人共享资源。 */
  listJobResources(code: string, signal?: AbortSignal): Promise<JobResourceFileListResponse> {
    return request<JobResourceFileListResponse>(
      'GET',
      `/api/jobs/${encodeURIComponent(code)}/resources/files`,
      { signal },
    )
  },
  getJobResource(code: string, path: string, signal?: AbortSignal): Promise<JobResourceResponse> {
    return request<JobResourceResponse>('GET', `/api/jobs/${encodeURIComponent(code)}/resources`, {
      query: { path },
      signal,
    })
  },
  saveJobResource(code: string, body: JobResourceSaveInput): Promise<JobResourceSaveResult> {
    return request<JobResourceSaveResult>('PUT', `/api/jobs/${encodeURIComponent(code)}/resources`, {
      body,
    })
  },
  deleteJobResource(code: string, path: string): Promise<void> {
    return request<void>('DELETE', `/api/jobs/${encodeURIComponent(code)}/resources`, {
      query: { path },
    })
  },
  migrateJobResources(code: string, body: JobResourceMigrateRequest): Promise<JobResourceMigrateResponse> {
    return request<JobResourceMigrateResponse>(
      'POST',
      `/api/jobs/${encodeURIComponent(code)}/resources/migrate`,
      { body },
    )
  },
  previewTransferImport(body: TransferImportRequest): Promise<TransferImportPreviewResponse> {
    return request<TransferImportPreviewResponse>('POST', '/api/transfer/import/preview', { body })
  },
  applyTransferImport(body: TransferImportRequest): Promise<JobDetail | { jobs: JobDetail[] }> {
    return request<JobDetail | { jobs: JobDetail[] }>('POST', '/api/transfer/import/apply', { body })
  },

  /* ------------------------------- 运行 ------------------------------- */
  startRun(code: string, body: { mode: 'test' | 'real'; params?: Record<string, unknown> }): Promise<RunDetail> {
    return request<RunDetail>('POST', `/api/jobs/${encodeURIComponent(code)}/runs`, { body })
  },
  listRuns(query: RunListQuery = {}, signal?: AbortSignal): Promise<Page<RunSummary>> {
    return request<Page<RunSummary>>('GET', '/api/runs', {
      query: {
        jobCode: query.jobCode,
        parentJobCode: query.parentJobCode,
        parentRunSeq: query.parentRunSeq,
        rootOnly: query.rootOnly ? 1 : undefined,
        status: query.status,
        triggerType: query.triggerType,
        page: query.page,
        size: query.size,
      },
      signal,
    })
  },
  getRun(jobCode: string, runSeq: number, signal?: AbortSignal): Promise<RunDetail> {
    return request<RunDetail>(
      'GET',
      `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(String(runSeq))}`,
      { signal },
    )
  },
  stopRun(jobCode: string, runSeq: number): Promise<RunDetail> {
    return request<RunDetail>(
      'POST',
      `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(String(runSeq))}/stop`,
    )
  },
  retryFailedRun(jobCode: string, runSeq: number): Promise<RunDetail> {
    return request<RunDetail>(
      'POST',
      `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(String(runSeq))}/retry-failed`,
    )
  },
  /** 从指定节点继续运行（scope=downstream）或仅重跑该节点（scope=node），返回新建的运行。 */
  rerunRun(jobCode: string, runSeq: number, body: RerunRequest): Promise<RunDetail> {
    return request<RunDetail>(
      'POST',
      `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(String(runSeq))}/rerun`,
      { body },
    )
  },
  getNodeLog(
    jobCode: string,
    runSeq: number,
    nodeKey: string,
    signal?: AbortSignal,
  ): Promise<{ text: string }> {
    return request<{ text: string }>(
      'GET',
      `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(String(runSeq))}/nodes/${encodeURIComponent(nodeKey)}/log`,
      { signal },
    )
  },

  /* ------------------------------- 批量运行 ------------------------------- */
  async planBackfill(jobCode: string, body: BackfillRequest): Promise<BackfillPlanItem[]> {
    const res = await request<BackfillPlanItem[] | { items?: BackfillPlanItem[] }>(
      'POST',
      `/api/jobs/${encodeURIComponent(jobCode)}/backfill/plan`,
      { body },
    )
    return normalizeItems(res)
  },
  async startBackfill(jobCode: string, body: BackfillRequest): Promise<Backfill> {
    const res = await request<Backfill | { backfill?: Backfill }>(
      'POST',
      `/api/jobs/${encodeURIComponent(jobCode)}/backfill`,
      { body },
    )
    return normalizeBackfill(res)
  },
  async listBackfills(signal?: AbortSignal): Promise<Backfill[]> {
    const res = await request<Backfill[] | { items?: Backfill[] }>('GET', '/api/backfills', { signal })
    return normalizeItems(res)
  },
  async getBackfill(id: string, signal?: AbortSignal): Promise<Backfill> {
    const res = await request<Backfill | { backfill?: Backfill }>(
      'GET',
      `/api/backfills/${encodeURIComponent(id)}`,
      { signal },
    )
    return normalizeBackfill(res)
  },
  async cancelBackfill(id: string): Promise<Backfill> {
    const res = await request<Backfill | { backfill?: Backfill }>(
      'POST',
      `/api/backfills/${encodeURIComponent(id)}/cancel`,
    )
    return normalizeBackfill(res)
  },

  /* ------------------------------- 告警 ------------------------------- */
  getAlerts(signal?: AbortSignal): Promise<AlertsResponse> {
    return request<AlertsResponse>('GET', '/api/alerts', { signal })
  },
  async ackAlert(key: string): Promise<AlertAck> {
    const res = await request<AlertAck | { key?: string; ack?: AlertAck }>(
      'POST',
      `/api/alerts/${encodeURIComponent(key)}/ack`,
    )
    if (res && typeof res === 'object' && 'ack' in res && res.ack) return res.ack
    return res as AlertAck
  },

  /* ------------------------------ 节点目录 ------------------------------ */
  listNodeTypes(signal?: AbortSignal): Promise<{ items: NodeTypeInfo[] }> {
    return request<{ items: NodeTypeInfo[] }>('GET', '/api/nodetypes', { signal })
  },
  getNodeType(code: string, signal?: AbortSignal): Promise<NodeTypeInfo> {
    return request<NodeTypeInfo>('GET', `/api/nodetypes/${encodeURIComponent(code)}`, { signal })
  },

  /* ------------------------------- 插件 ------------------------------- */
  listPlugins(signal?: AbortSignal): Promise<{ items: PluginInfo[] }> {
    return request<{ items: PluginInfo[] }>('GET', '/api/plugins', { signal })
  },
  resolvePlugin(body: { url: string; ref?: string }): Promise<PluginResolveResponse> {
    return request<PluginResolveResponse>('POST', '/api/plugins/resolve', { body })
  },
  installPlugin(body: PluginInstallRequest): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/install', { body })
  },
  /** 本地离线安装包：以原始二进制上传并读取可安装的插件清单 */
  resolvePluginUpload(file: File): Promise<PluginResolveUploadResponse> {
    return request<PluginResolveUploadResponse>('POST', '/api/plugins/resolve-upload', {
      query: { filename: file.name },
      rawBody: file,
      rawContentType: uploadArchiveContentType(file.name),
    })
  },
  installPluginUpload(body: PluginInstallUploadRequest): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/install-upload', { body })
  },
  enablePlugin(name: string): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/enable', { body: { name } })
  },
  disablePlugin(name: string): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/disable', { body: { name } })
  },
  /** 启用插件内的单个组件（如 web:jobs / node:general.code）；返回更新后的 PluginInfo */
  enablePluginComponent(name: string, component: string): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/components/enable', { body: { name, component } })
  },
  /** 停用插件内的单个组件；返回更新后的 PluginInfo */
  disablePluginComponent(name: string, component: string): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/components/disable', { body: { name, component } })
  },
  rollbackPlugin(name: string, version: string): Promise<PluginInfo> {
    return request<PluginInfo>('POST', '/api/plugins/rollback', { body: { name, version } })
  },
  removePlugin(name: string): Promise<void> {
    return request<void>('POST', '/api/plugins/remove', { body: { name } })
  },

  /* ------------------------------- 系统 ------------------------------- */
  health(signal?: AbortSignal): Promise<HealthInfo> {
    return request<HealthInfo>('GET', '/api/health', { signal })
  },
  /** 可选的运行环境（按 Python / Node.js 分组；缺口数据时前端回退为默认环境） */
  runtimeEnvironments(signal?: AbortSignal): Promise<RuntimeEnvironments> {
    return request<RuntimeEnvironments>('GET', '/api/runtime-environments', { signal })
  },
  /* ------------------------------- 代码文件（在线编辑） ------------------------------- */
  getCodeAsset(path: string, signal?: AbortSignal): Promise<CodeAsset> {
    return request<CodeAsset>('GET', '/api/assets/code', { query: { path }, signal })
  },
  /** 列出服务器上已有的代码/脚本文件（cap edit；按路径升序）。 */
  listCodeAssets(signal?: AbortSignal): Promise<CodeAssetFileListResponse> {
    return request<CodeAssetFileListResponse>('GET', '/api/assets/code/files', { signal })
  },
  /** 删除自己的一个代码/脚本文件（DELETE /api/assets/code?path=...）。 */
  deleteCodeAsset(path: string): Promise<void> {
    return request<void>('DELETE', '/api/assets/code', { query: { path } })
  },
  saveCodeAsset(body: CodeAssetSaveInput): Promise<CodeAssetSaveResult> {
    return request<CodeAssetSaveResult>('PUT', '/api/assets/code', { body })
  },
  /* ------------------------------- 扩展：插件贡献的页面 / 通用远程选项 ------------------------------- */
  listUiExtensions(signal?: AbortSignal): Promise<UiExtensionPageListResponse> {
    return request<UiExtensionPageListResponse>('GET', '/api/ext/ui', { signal })
  },
  /** 插件贡献的页面 slot（GET /api/ext/slots；按当前登录用户角色过滤）。 */
  listUiExtensionSlots(signal?: AbortSignal): Promise<UiExtensionSlotListResponse> {
    return request<UiExtensionSlotListResponse>('GET', '/api/ext/slots', { signal })
  },
  /** 插件贡献的设置分区（仅 active 插件且引用页面可用；任何已登录角色可读）。 */
  listPluginSettings(signal?: AbortSignal): Promise<PluginSettingsListResponse> {
    return request<PluginSettingsListResponse>('GET', '/api/ext/settings', { signal })
  },
  /** 通用 remote-select 选项接口：只允许同源相对路径（调用方已用 isSafeRemotePath 校验），GET 携带 cookie。 */
  getRemoteOptions(url: string, signal?: AbortSignal): Promise<{ items: unknown[] }> {
    return request<{ items: unknown[] }>('GET', url, { signal })
  },
  systemInfo(signal?: AbortSignal): Promise<SystemInfo> {
    return request<SystemInfo>('GET', '/api/system/info', { signal })
  },
  systemStats(signal?: AbortSignal): Promise<SystemStats> {
    return request<SystemStats>('GET', '/api/system/stats', { signal })
  },
  listAudits(query: AuditListQuery = {}, signal?: AbortSignal): Promise<AuditPage> {
    return request<AuditPage>('GET', '/api/system/audits', {
      query: { page: query.page, size: query.size },
      signal,
    })
  },
  listUsers(signal?: AbortSignal): Promise<{ items: User[] }> {
    return request<{ items: User[] }>('GET', '/api/users', { signal })
  },
  createUser(body: CreateUserBody): Promise<User> {
    return request<User>('POST', '/api/users', { body })
  },
  updateUser(id: string, body: UpdateUserBody): Promise<User> {
    return request<User>('PATCH', `/api/users/${encodeURIComponent(id)}`, { body })
  },
  deleteUser(id: string): Promise<void> {
    return request<void>('DELETE', `/api/users/${encodeURIComponent(id)}`)
  },
}

export type IssueList = Issue[]
