/**
 * EPScheduler HTTP 契约类型（集中定义，严格对应 docs/api-contract.md）。
 * 浏览器端只读这些类型，不执行任何插件代码。
 */

export type Role = 'admin' | 'editor' | 'operator' | 'viewer'

export interface User {
  id: string
  username: string
  displayName: string
  role: Role
  active: boolean
}

export interface LoginResponse {
  user: User
  csrfToken: string
  accessToken: string
}

export interface MeResponse {
  user: User
  csrfToken: string
}

export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export interface Page<T> {
  items: T[]
  total: number
  page: number
  size: number
}

/* ------------------------------ 作业与修订 ------------------------------ */

export type ScheduleSpec =
  | { kind: 'manual'; timezone: string }
  | { kind: 'cron'; cron: string; timezone: string; misfireGraceSeconds: number; coalesce: boolean }
  | {
      kind: 'interval'
      intervalSeconds: number
      timezone: string
      misfireGraceSeconds: number
      coalesce: boolean
    }
  | { kind: 'date'; runDate: string; timezone: string }

export type ScheduleKind = ScheduleSpec['kind']

export interface ConcurrencySpec {
  policy: 'allow' | 'skip' | 'queue'
  queueLimit: number
  maxParallelNodes: number
}

export interface NodeSpec {
  nodeKey: string
  typeCode: string
  title?: string
  config: Record<string, unknown>
  retryOverride?: number | null
  retryIntervalSeconds?: number | null
  timeoutOverride?: number | null
  resource?: Record<string, string>
  pos?: { x: number; y: number }
}

export interface EdgeSpec {
  fromNodeKey: string
  toNodeKey: string
  condition?: string | null
}

export type HookEvent = 'on_success' | 'on_failure'

export interface HookSpec {
  event: HookEvent
  typeCode: string
  config: Record<string, unknown>
  title?: string
}

export interface JobDraft {
  name: string
  description: string
  group: string
  tags: string[]
  owner: string
  schedule: ScheduleSpec
  concurrency: ConcurrencySpec
  defaultParams: Record<string, unknown>
  variableDefs?: JobVariableDef[]
  retryNum: number
  nodeTimeoutSeconds: number
  runTimeoutSeconds: number
  graph: { nodes: NodeSpec[]; edges: EdgeSpec[]; hooks: HookSpec[] }
}

export type JobVariableType = 'string' | 'number' | 'boolean' | 'json'

export interface JobVariableDef {
  key: string
  type: JobVariableType
  required?: boolean
  secret?: boolean
  /** 密钥引用：值由服务端 secrets（env/内存）注入；设置后即为敏感变量且不设默认值 */
  secretRef?: string
  description?: string
}

export interface JobSummary {
  code: string
  name: string
  description: string
  group: string
  tags: string[]
  owner: string
  enabled: boolean
  schedule: ScheduleSpec
  revisionNo: number | null
  revisionDirty: boolean
  nextRunAt: string | null
  lastRun: {
    runSeq: number
    status: RunStatus
    startedAt: string | null
    finishedAt: string | null
    durationMs: number | null
  } | null
  updatedAt: string
}

export interface JobRevision {
  id: number
  jobCode: string
  revNo: number
  message: string
  definition: JobDraft
  hostVersion: string
  /** 提供方名称 -> 精确版本；已安装的提供方同时携带 tarball SHA-256。 */
  pluginPins: Record<string, { version: string; sha256?: string }>
  createdAt: string
  createdBy: string
}

export interface JobDetail extends JobSummary {
  draft: JobDraft
  /** 仅表示是否已配置 Webhook 令牌；明文只在 rotate 响应中出现一次 */
  webhookConfigured: boolean
  revision: JobRevision | null
}

export type IssueScope = 'graph' | 'node' | 'edge' | 'schedule' | 'hook'

export interface Issue {
  level: 'error' | 'warning'
  code: string
  message: string
  nodeKey?: string
  field?: string
  scope?: IssueScope
}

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

export type RunStatus = 'pending' | 'running' | 'success' | 'failed' | 'cancelled' | 'interrupted'
export type NodeStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped' | 'cancelled'
export type RunMode = 'test' | 'real'
export type TriggerType = 'manual_test' | 'manual_real' | 'cron' | 'webhook' | 'retry' | 'rerun' | 'backfill'

export interface RunSummary {
  jobCode: string
  runSeq: number
  revisionNo: number | null
  mode: RunMode
  triggerType: TriggerType
  status: RunStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  error: string | null
  /** 同步子作业运行所属的父运行；顶层运行与历史运行均为 null。 */
  parentJobCode: string | null
  parentRunSeq: number | null
  parentNodeKey: string | null
}

export interface NodeRun {
  nodeKey: string
  typeCode: string
  title: string
  status: NodeStatus
  attempts: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  output: unknown
  error: string | null
  logs: string[]
  /** 是否复用历史运行的节点输出（rerun 保留的节点）；fresh 节点始终 false */
  reused: boolean
  /** 复用来源运行序号；fresh 节点始终 null */
  reusedFromRunSeq: number | null
}

/** 节点在 output.artifacts 中声明的显式运行产物。 */
export interface NodeArtifactRerun {
  nodeKey: string
  params?: Record<string, unknown>
}

export interface NodeArtifact {
  name: string
  url: string
  kind?: string
  description?: string
  /** 若声明，产物卡片提供“重新执行该节点”，参数预填来自这里 */
  rerun?: NodeArtifactRerun
}

/** 重跑运行来源（仅 rerun 生成的运行携带）。 */
export interface RerunOf {
  jobCode: string
  runSeq: number
  nodeKey: string
  scope: RerunScope
}

export interface RunDetail extends RunSummary {
  params: Record<string, unknown>
  nodes: NodeRun[]
  /** 本运行由哪个运行的节点重跑而来；普通/重试运行为 null */
  rerunOf: RerunOf | null
}

/* --------------------------- 重跑（单节点/下游） --------------------------- */

export type RerunScope = 'node' | 'downstream'

export interface RerunRequest {
  nodeKey: string
  scope: RerunScope
  /** 可选的参数覆盖（对象），会合并进新运行的运行参数。 */
  params?: Record<string, unknown>
}

/* ------------------------------- 批量运行 ------------------------------- */

export type BackfillPlanItemStatus = 'pending' | 'skipped' | 'invalid'
export type BackfillItemStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped'
  | 'invalid'
  | 'cancelled'
export type BackfillStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface BackfillRequest {
  dates: string[]
  slots: string[]
  params?: Record<string, unknown>
  skipExisting?: boolean
}

export interface BackfillPlanItem {
  date: string
  slot: string
  status: BackfillPlanItemStatus
  existingRunSeq?: number | null
  reason?: string | null
}

export interface BackfillPlanResponse {
  items: BackfillPlanItem[]
}

export interface BackfillItem {
  date: string
  slot: string
  status: BackfillItemStatus
  existingRunSeq?: number | null
  reason?: string | null
  runSeq?: number | null
  error?: string | null
  startedAt?: string | null
  finishedAt?: string | null
}

export interface Backfill {
  id: string
  jobCode: string
  status: BackfillStatus
  actor: string
  dates?: string[]
  slots?: string[]
  params?: Record<string, unknown>
  skipExisting?: boolean
  items: BackfillItem[]
  createdAt: string
  startedAt?: string | null
  finishedAt?: string | null
  error?: string | null
}

/* ------------------------------- 告警 ------------------------------- */

export interface AlertEntry {
  key: string
  kind: string
  job?: string | null
  slot?: string | null
  issue?: string | null
  firstAt?: string | null
  lastAt?: string | null
  runSeq?: number | null
  resolvedAt?: string | null
  resolution?: string | null
}

export interface AlertAck {
  by: string
  at: string
}

export interface AlertSourceInfo {
  id: string
  label: string
  available: boolean
  lastTickAt: string | null
  stale: boolean
}

export interface AlertsResponse {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  /** 最近一次监控心跳（ISO 时间）；无数据/未上报时为 null（字段可选兼容旧响应） */
  lastTickAt?: string | null
  /** 监控数据是否已过期/失联 */
  stale?: boolean
  /** 单个 provider id（默认 watchdogFile）/ 多源聚合 aggregate / 无源 none */
  source?: string
  /** 各告警源的可用性与新鲜度 */
  sources?: AlertSourceInfo[]
}

/* ------------------------------ 节点目录 ------------------------------ */

export interface NodeTypeInfo {
  code: string
  category: string
  displayName: string
  description: string
  version: string
  configSchema: Record<string, unknown>
  outputs: string[]
  docs: string
  sideEffects: boolean
  available: boolean
  error: string | null
  plugin: { name: string; version: string } | null
}

/* ------------------------------- 插件 ------------------------------- */

export interface PluginCandidate {
  name: string
  version: string
  displayName: string
  description: string
  engines: { epscheduler: string }
  apiVersion: number
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  tarball: string
  sha256: string
}

export type PluginComponentType = 'node' | 'web' | 'api' | 'cli'

/** 插件内可单独启停的组件（节点/页面/接口/命令）；id 形如 node:general.noop、web:jobs、api:jobs、cli:accounts */
export interface PluginComponentInfo {
  id: string
  type: PluginComponentType
  label: string
  enabled: boolean
  /** 是否允许停用（始终返回布尔；false 表示只读组件，如 web:plugins 控制面页面） */
  canDisable: boolean
  /** 组件级依赖的组件 id 列表（默认 []；如 web:jobs → ['api:jobs']、web:job-editor → ['api:jobs','api:catalog','api:assets']） */
  requires: string[]
}

export interface PluginInfo {
  name: string
  version: string
  activeVersion: string | null
  installedVersions: string[]
  enabled: boolean
  status: 'active' | 'disabled' | 'failed'
  error: string | null
  /** 内置插件：随调度器启动提供，不来自已安装的插件包 */
  builtin: boolean
  /** 是否允许停用（内置插件通常为 false；不允许时界面不显示启用/停用按钮） */
  canDisable: boolean
  displayName: string
  description: string
  source: { url: string; ref: string; commit: string; sha256: string } | null
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  /** 依赖的内置/已替换插件 id 列表（如 jobs 依赖 ['nodes','assets']）；外部插件默认 [] */
  requires?: string[]
  /** 插件内组件（node/web/api/cli）及各自的启用状态 */
  components: PluginComponentInfo[]
  installedAt: string
}

export interface PluginRelease {
  tag: string
  commit: string
  url?: string
}

export interface PluginResolveResponse {
  release: PluginRelease
  plugins: PluginCandidate[]
}

export interface PluginInstallRequest {
  url: string
  ref?: string
  package: string
  confirm: true
  expected: { commit: string; sha256: string }
}

export interface PluginResolveUploadResponse extends PluginResolveResponse {
  uploadId: string
}

export interface PluginInstallUploadRequest {
  uploadId: string
  package: string
  confirm: true
  expected: { commit: string; sha256: string }
}

/* ------------------------------ 系统与用户 ------------------------------ */

export interface HealthInfo {
  status: 'ok' | string
  version: string
  uptimeSeconds: number
}

export interface SystemInfo {
  version: string
  node: string
  cordis: string
  uptimeSeconds: number
  plugins: number
  nodes: number
}

export type SystemStats = Record<string, number | string | null | undefined>

export interface AuditItem {
  id: number | string
  at: string
  actor: string | null
  action: string
  target: string | null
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

/** 插件贡献的 Web 页面（GET /api/ext/ui）。 */
export interface UiExtensionPage {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  label: string
  title: string
  path: string
  url: string
}

export interface UiExtensionPageListResponse {
  items: UiExtensionPage[]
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
