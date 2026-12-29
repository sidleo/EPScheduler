/**
 * EPScheduler Web 契约类型。
 * 与 SDK 完全一致的核心 DTO 以 type-only 方式复用 packages/sdk/src/contract.ts、extensions.ts 与 services.ts
 * （services 仅引入 Backfill* 等共享 DTO；RunListQuery 由 Web 在 api/client.ts 本地定义，以匹配单值
 * status/triggerType 的 HTTP 约束），不做任何运行时导入；仅保留 Web 视图专用类型或需要更宽松兼容的别名。
 * 浏览器端只读这些类型，不执行任何插件代码。
 */
import type {
  PluginSlotInfo as SdkPluginSlotInfo,
  PluginSlotKind as SdkPluginSlotKind,
  PluginWebPageInfo as SdkPluginWebPageInfo,
} from '../../../../packages/sdk/src/extensions'
import type {
  BackfillItem as SdkBackfillItem,
  BackfillItemStatus as SdkBackfillItemStatus,
  BackfillPlan as SdkBackfillPlan,
  BackfillPlanItem as SdkBackfillPlanItem,
  BackfillPlanItemStatus as SdkBackfillPlanItemStatus,
  BackfillRecord as SdkBackfillRecord,
  BackfillRequest as SdkBackfillRequest,
  BackfillStatus as SdkBackfillStatus,
} from '../../../../packages/sdk/src/services'
import type {
  Role as SdkRole,
  User as SdkUser,
  Paginated as SdkPaginated,
  ApiErrorBody as SdkApiErrorBody,
  ScheduleSpec as SdkScheduleSpec,
  ConcurrencySpec as SdkConcurrencySpec,
  NodeSpec as SdkNodeSpec,
  EdgeSpec as SdkEdgeSpec,
  HookSpec as SdkHookSpec,
  JobDraft as SdkJobDraft,
  JobVariableType as SdkJobVariableType,
  JobVariableDef as SdkJobVariableDef,
  JobSummary as SdkJobSummary,
  JobAuthorization as SdkJobAuthorization,
  JobAssignableUser as SdkJobAssignableUser,
  JobRevision as SdkJobRevision,
  JobDetail as SdkJobDetail,
  Issue as SdkIssue,
  RunStatus as SdkRunStatus,
  NodeStatus as SdkNodeStatus,
  RunMode as SdkRunMode,
  RunTriggerType as SdkRunTriggerType,
  RunSummary as SdkRunSummary,
  NodeRun as SdkNodeRun,
  RerunOf as SdkRerunOf,
  RunDetail as SdkRunDetail,
  NodeArtifact as SdkNodeArtifact,
  AlertEntry as SdkAlertEntry,
  AlertAck as SdkAlertAck,
  AlertSourceInfo as SdkAlertSourceInfo,
  AlertsResponse as SdkAlertsResponse,
  NodeTypeInfo as SdkNodeTypeInfo,
  PluginCandidate as SdkPluginCandidate,
  PluginSource as SdkPluginSource,
  PluginComponentType as SdkPluginComponentType,
  PluginComponentInfo as SdkPluginComponentInfo,
  PluginInfo as SdkPluginInfo,
  PluginReleaseInfo as SdkPluginReleaseInfo,
  PluginResolveResult as SdkPluginResolveResult,
  PluginUploadResolveResult as SdkPluginUploadResolveResult,
  HealthInfo as SdkHealthInfo,
  SystemInfo as SdkSystemInfo,
  AuditRecord as SdkAuditRecord,
} from '../../../../packages/sdk/src/contract'

export type Role = SdkRole

/** SDK User.id 为 number；Web 兼容 mock 的字符串 id，因此保留为更宽松的 id 类型。 */
export type User = Omit<SdkUser, 'id'> & { id: string }

export interface LoginResponse {
  user: User
  csrfToken: string
  accessToken: string
}

export interface MeResponse {
  user: User
  csrfToken: string
}

export interface AiTokenInfo {
  id: number
  name: string
  createdAt: string
}

export interface AiTokenListResponse {
  items: AiTokenInfo[]
}

export interface CreateAiTokenResponse extends AiTokenInfo {
  token: string
}

/** 兼容 Web 旧解析：details 可省略（SDK 中为 unknown 必填）。 */
export type ApiErrorBody = Omit<SdkApiErrorBody, 'error'> & {
  error: Omit<SdkApiErrorBody['error'], 'details'> & { details?: unknown }
}

export type Page<T> = SdkPaginated<T>

/* ------------------------------ 作业与修订 ------------------------------ */

export type ScheduleSpec = SdkScheduleSpec
export type ScheduleKind = ScheduleSpec['kind']
export type ConcurrencySpec = SdkConcurrencySpec
export type NodeSpec = SdkNodeSpec
export type EdgeSpec = SdkEdgeSpec
export type HookEvent = SdkHookSpec['event']
export type HookSpec = SdkHookSpec
export type JobDraft = SdkJobDraft
export type JobVariableType = SdkJobVariableType
export type JobVariableDef = SdkJobVariableDef
export type JobSummary = SdkJobSummary
export type JobAuthorization = SdkJobAuthorization
export type JobAssignableUser = SdkJobAssignableUser
export type JobRevision = SdkJobRevision
export type JobDetail = SdkJobDetail
export type IssueScope = NonNullable<SdkIssue['scope']>
export type Issue = SdkIssue

export interface ValidateResponse {
  ok: boolean
  issues: Issue[]
}

export interface ExportResponse {
  format: 'yaml'
  yaml: string
  definition: JobDraft
}

/* ------------------------------- 运行 ------------------------------- */

export type RunStatus = SdkRunStatus
export type NodeStatus = SdkNodeStatus
export type RunMode = SdkRunMode
export type TriggerType = SdkRunTriggerType
export type RunTriggerType = TriggerType
export type RunSummary = SdkRunSummary
export type NodeRun = SdkNodeRun
export type RerunScope = SdkRerunOf['scope']
export type RerunOf = SdkRerunOf
export type NodeArtifactRerun = NonNullable<SdkNodeArtifact['rerun']>
export type NodeArtifact = SdkNodeArtifact
export type RunDetail = SdkRunDetail

export interface RerunRequest {
  nodeKey: string
  scope: RerunScope
  /** 可选的参数覆盖（对象），会合并进新运行的运行参数。 */
  params?: Record<string, unknown>
}

/* ------------------------------- 批量运行 ------------------------------- */
/* SDK 的 Backfill* DTO 位于 packages/sdk/src/services.ts（type-only 复用）；Web 保留旧响应的可空/可缺省兼容。 */

export type BackfillPlanItemStatus = SdkBackfillPlanItemStatus
export type BackfillItemStatus = SdkBackfillItemStatus
export type BackfillStatus = SdkBackfillStatus
export type BackfillRequest = SdkBackfillRequest
export type BackfillPlanItem = Omit<SdkBackfillPlanItem, 'existingRunSeq' | 'reason'> & {
  existingRunSeq?: number | null
  reason?: string | null
}
export type BackfillPlanResponse = SdkBackfillPlan
export type BackfillItem = Omit<SdkBackfillItem, 'existingRunSeq' | 'reason'> & {
  existingRunSeq?: number | null
  reason?: string | null
}
export type Backfill = Omit<
  SdkBackfillRecord,
  'dates' | 'slots' | 'params' | 'skipExisting' | 'items' | 'startedAt' | 'finishedAt'
> & {
  dates?: string[]
  slots?: string[]
  params?: Record<string, unknown>
  skipExisting?: boolean
  items: BackfillItem[]
  startedAt?: string | null
  finishedAt?: string | null
  error?: string | null
}

/* ------------------------------- 告警 ------------------------------- */

/** SDK AlertEntry 要求 job/slot/issue/firstAt/lastAt 为非空 string；Web 兼容旧响应/部分条目将其放宽为可选可空，保留开放额外字段。 */
export type AlertEntry = Pick<SdkAlertEntry, 'key' | 'kind'> &
  Partial<Pick<SdkAlertEntry, 'job' | 'slot' | 'issue' | 'firstAt' | 'lastAt' | 'runSeq' | 'resolvedAt' | 'resolution'>> & {
    job?: string | null
    slot?: string | null
    issue?: string | null
    firstAt?: string | null
    lastAt?: string | null
    [key: string]: unknown
  }
export type AlertAck = SdkAlertAck
export type AlertSourceInfo = SdkAlertSourceInfo
/** SDK AlertsResponse 新字段必填；Web 旧测试/响应可缺省，由 normalizeAlertsResponse 补齐。 */
export type AlertsResponse = Omit<SdkAlertsResponse, 'lastTickAt' | 'stale' | 'source' | 'sources' | 'active' | 'history'> & {
  active: AlertEntry[]
  history: AlertEntry[]
  lastTickAt?: string | null
  stale?: boolean
  source?: string
  sources?: AlertSourceInfo[]
}

/* ------------------------------ 节点目录 ------------------------------ */

export type NodeTypeInfo = SdkNodeTypeInfo

/* ------------------------------- 插件 ------------------------------- */

export type PluginCandidate = SdkPluginCandidate
export type PluginSource = SdkPluginSource
export type PluginComponentType = SdkPluginComponentType
/** SDK 中 canDisable 可选；Web 端后端始终返回布尔值，保留必填便于 UI 判断。 */
export type PluginComponentInfo = Omit<SdkPluginComponentInfo, 'canDisable'> & { canDisable: boolean }
export type PluginInfo = Omit<SdkPluginInfo, 'components'> & { components: PluginComponentInfo[] }

export type PluginRelease = Omit<SdkPluginReleaseInfo, 'url'> & { url?: string }
export type PluginResolveResponse = Omit<SdkPluginResolveResult, 'release'> & { release: PluginRelease }
export type PluginResolveUploadResponse = Omit<SdkPluginUploadResolveResult, 'release'> & { release: PluginRelease }

export interface PluginInstallRequest {
  url: string
  ref?: string
  package: string
  confirm: true
  expected: { commit: string; sha256: string }
}

export interface PluginInstallUploadRequest {
  uploadId: string
  package: string
  confirm: true
  expected: { commit: string; sha256: string }
}

/* ------------------------------ 系统与用户 ------------------------------ */

export type HealthInfo = SdkHealthInfo
export type SystemInfo = SdkSystemInfo
/** Web 设置页按后端返回动态展示任意计数键值，保留比 SDK 更宽松的映射。 */
export type SystemStats = Record<string, number | string | null | undefined>
/** SDK AuditRecord.id 为 number；Web 兼容 mock 的 string id，并允许 details/ip 缺省。 */
export type AuditItem = Omit<SdkAuditRecord, 'id' | 'details' | 'ip'> & {
  id: number | string
  details?: unknown
  ip?: string | null
}
export interface AuditPage extends Page<AuditItem> {}

export interface WebhookTokenStatus {
  configured: boolean
}

export interface WebhookTokenResponse {
  webhookToken: string
}

/* ------------------------------- 事件 ------------------------------- */

export interface LogEventPayload {
  jobCode: string
  runSeq: number
  nodeKey: string
  line: string
}

export type NodeUpdatedPayload = NodeRun & { jobCode: string; runSeq: number }

/** 管理员配置的运行环境选项（GET /api/runtime-environments）。 */
export interface RuntimeEnvOption {
  /** 面向用户的名称，例如「默认 Python」「Python 3.12」 */
  label: string
  /** 写入节点配置 runtime 的值；空字符串代表使用默认环境 */
  value: string
  /** 实际执行命令（示例/展示用，便于管理员核对） */
  command: string
  /** 是否为该语言的默认环境 */
  isDefault: boolean
}

export interface RuntimeEnvironments {
  python: RuntimeEnvOption[]
  node: RuntimeEnvOption[]
}

/** 在线编辑的代码/脚本文件（GET /api/assets/code）。 */
export interface CodeAsset {
  path: string
  content: string
  sha256: string
  bytes: number
}

/** PUT /api/assets/code 的请求体：新文件 expectedSha256 为 null。 */
export interface CodeAssetSaveInput {
  path: string
  content: string
  expectedSha256: string | null
}

export interface CodeAssetSaveResult {
  path: string
  sha256: string
  bytes: number
  created: boolean
}

/** GET /api/assets/code/files 的文件条目（不含内容/sha）。 */
export interface CodeAssetFile {
  path: string
  bytes: number
  modifiedAt: string
}

export interface CodeAssetFileListResponse {
  items: CodeAssetFile[]
}

/* ------------------------------- 作业级资源（v1，UTF-8 文本） ------------------------------- */
export interface JobResourceFile {
  path: string
  bytes: number
  sha256: string
  modifiedAt: string
}

export interface JobResourceFileListResponse {
  items: JobResourceFile[]
  resourcesDigest: string
}

export interface JobResourceResponse {
  path: string
  content: string
  sha256: string
  bytes: number
  modifiedAt: string
}

export interface JobResourceSaveInput {
  path: string
  content: string
  expectedSha256: string | null
}

export interface JobResourceSaveResult {
  path: string
  sha256: string
  bytes: number
  created: boolean
}

export interface JobResourceMigrateItem {
  fromPath: string
  toPath?: string
}

export interface JobResourceMigrateRequest {
  items: JobResourceMigrateItem[]
  rewriteConfig?: boolean
  dryRun?: boolean
}

export interface JobResourceMigrateItemResult {
  fromPath: string
  toPath?: string | null
  ok?: boolean
  status?: string
  action?: string
  reason?: string
  message?: string
  error?: string
  existingSha256?: string | null
}

export interface JobResourceMigrateResponse {
  items: JobResourceMigrateItemResult[]
  dryRun?: boolean
  resourcesDigest?: string
  definition?: JobDraft
  rewritten?: number
  rewrittenPaths?: string[]
}

export interface JobResourceBundleEntry {
  path: string
  sha256: string
  bytes: number
  content: string
}

export interface JobBundleResponse {
  format: 'eps-job-bundle' | string
  version: number
  definition: JobDraft
  resources: JobResourceBundleEntry[]
}

export interface TransferImportRequest {
  yaml?: string
  resources?: JobResourceBundleEntry[] | JobBundleResponse
  apply?: boolean
  [key: string]: unknown
}

export interface TransferImportPreviewIssue {
  path?: string
  code?: string
  message?: string
  [key: string]: unknown
}

export interface TransferImportPreviewResponse {
  ok: boolean
  issues: TransferImportPreviewIssue[]
  definition?: JobDraft
  jobs?: Array<{ code: string; ok: boolean; issues: TransferImportPreviewIssue[]; definition?: JobDraft }>
  resources?: unknown
  [key: string]: unknown
}

/* ----------------------- 插件 Web 贡献（宿主视图类型） ----------------------- */

export type ExtensionSlotKind = SdkPluginSlotKind
/** 插件贡献的 Web 页面（GET /api/ext/ui、/api/ext/pages；SDK PluginWebPageInfo type-only 复用）。 */
export type UiExtensionPage = SdkPluginWebPageInfo
export interface UiExtensionPageListResponse {
  items: UiExtensionPage[]
}
/** 插件贡献的 slot（GET /api/ext/slots；SDK PluginSlotInfo type-only 复用）。 */
export type UiExtensionSlot = SdkPluginSlotInfo
export interface UiExtensionSlotListResponse {
  items: UiExtensionSlot[]
}

/** 插件贡献的设置分区（GET /api/ext/settings）：内容为插件已注册的 Web 页面（iframe 嵌入宿主设置页） */
export interface PluginSettingsInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  title: string
  description: string
  order: number
  pageId: string
  url: string
  path: string
  label: string
}

export interface PluginSettingsListResponse {
  items: PluginSettingsInfo[]
}

/** 通用 remote-select 选项接口返回的选项。 */
export interface RemoteOptionItem {
  value: string
  label: string
}

export interface RemoteOptionsResponse {
  items: RemoteOptionItem[]
}
