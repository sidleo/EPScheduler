import type { DatabaseSync } from 'node:sqlite'
import type { JobResourcesService } from './job-assets.js'
import type {
  PluginComponentDeclaration,
  AuditRecord,
  JobAssignableUser,
  JobDetail,
  JobDraft,
  JobRevision,
  JobSummary,
  Issue,
  NodeTypeInfo,
  Paginated,
  PluginPin,
  PluginCandidate,
  PluginInfo,
  PluginReleaseInfo,
  PluginUploadResolveResult,
  RunDetail,
  RunMode,
  RunStatus,
  RunSummary,
  RunTriggerType,
  ScheduleSpec,
  User,
  Role,
  AlertAck,
  AlertProvider,
  AlertsResponse,
} from './contract.js'
import type { PluginExtensionsService } from './extensions.js'
import type {
  AssetsService,
  NodeDefinition,
  NodeRegistryService,
  ProcessService,
  SecretProvider,
  SecretProviderInfo,
  SecretReader,
  SecretsService,
} from './node.js'

export type SqlValue = string | number | bigint | null | Uint8Array

/** SQLite access served as `ctx.db`. */
export interface DbService {
  readonly sqlite: DatabaseSync
  exec(sql: string): void
  get<T = any>(sql: string, params?: readonly SqlValue[]): T | undefined
  all<T = any>(sql: string, params?: readonly SqlValue[]): T[]
  run(sql: string, params?: readonly SqlValue[]): { changes: number; lastInsertRowid: number }
  /** Run `fn` inside `BEGIN IMMEDIATE` … `COMMIT` (rolls back on throw). Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T
  close(): void
}

export type Capability = 'read' | 'run' | 'edit' | 'admin'

export interface LoginResult {
  user: User
  sessionToken: string
  csrfToken: string
}

export interface AuthContext {
  user: User
  csrfToken: string
  tokenHash: string
  /** `session` is a login session (cookie or login access token); `agentToken` is a long-lived agent access token. */
  kind: 'session' | 'agentToken'
}

/** One user-issued agent access token (metadata only; the plaintext token is never listed). */
export interface AiTokenInfo {
  id: number
  name: string
  createdAt: string
}

/** Result of creating an agent access token; `token` is returned once and stored only as a hash. */
export interface CreateAiTokenResult extends AiTokenInfo {
  token: string
}

export interface CreateUserInput {
  username: string
  displayName: string
  password: string
  role: Role
  active?: boolean
}

export interface UpdateUserInput {
  username?: string
  displayName?: string
  password?: string
  role?: Role
  active?: boolean
}

/** Users, sessions, password hashing, RBAC and CSRF state served as `ctx.auth`. */
export interface AuthService {
  hashPassword(password: string): string
  verifyPassword(password: string, stored: string): boolean
  login(username: string, password: string, ip?: string | null): LoginResult | null
  logoutByToken(token: string): void
  authenticate(token: string): AuthContext | null
  can(role: Role, capability: Capability): boolean
  seedAdmin(username: string, password: string): boolean
  listUsers(): User[]
  getUser(id: number): User | undefined
  createUser(input: CreateUserInput): User
  updateUser(id: number, patch: UpdateUserInput): User
  changePassword(userId: number, currentPassword: string, newPassword: string, keepTokenHash?: string): void
  deleteUser(id: number, actorId?: number): void
  createAiToken(userId: number, name: string): CreateAiTokenResult
  listAiTokens(userId: number): AiTokenInfo[]
  revokeAiToken(userId: number, id: number): void
}

export interface AuditInput {
  actor?: string | null
  action: string
  target?: string | null
  details?: unknown
  ip?: string | null
}

/** Append-only audit log with secret redaction served as `ctx.audit`. */
export interface AuditService {
  record(input: AuditInput): void
  list(query?: { page?: number; size?: number; action?: string; actor?: string }): Paginated<AuditRecord>
  redact(value: unknown): unknown
}

export type EpsEventName = 'run.updated' | 'node.updated' | 'log' | 'plugin.updated'

export interface EpsEventMap {
  'run.updated': RunDetail
  'node.updated': { jobCode: string; runSeq: number } & Record<string, unknown>
  log: { jobCode: string; runSeq: number; nodeKey: string; line: string }
  'plugin.updated': PluginInfo
}

/** Server-sent-event fanout served as `ctx.events`. */
export interface EventsService {
  publish<K extends EpsEventName>(event: K, data: EpsEventMap[K] | unknown): void
  subscribe(listener: (event: EpsEventName, data: unknown) => void): () => void
  readonly subscriberCount: number
}

export interface GraphValidationResult {
  ok: boolean
  issues: Issue[]
}

/** Graph normalization and validation served as `ctx.graph`. */
export interface GraphService {
  /** Validate a draft; `options.userId` is the acting user id exposed to node/hook validators as `ctx.userId`. */
  validate(draft: JobDraft, options?: { userId?: number }): Promise<GraphValidationResult>
  validateSchedule(schedule: ScheduleSpec): Issue[]
  /** Validate every schedule in a job and their cross-schedule constraints. */
  validateSchedules(schedules: ScheduleSpec[]): Issue[]
}

export interface CreateJobInput {
  code: string
  name: string
  description?: string
  group?: string
}

export interface JobListQuery {
  page?: number
  size?: number
  search?: string
  group?: string
  enabled?: boolean
}

export interface ImportedJobDefinition extends JobDraft {
  code: string
}

export interface ImportedJobPreview {
  code: string
  ok: boolean
  issues: Issue[]
  definition?: ImportedJobDefinition
}

export interface ImportPreviewResult {
  ok: boolean
  issues: Issue[]
  definition?: ImportedJobDefinition
  /** Present for multi-job YAML: per-job preview results. */
  jobs?: ImportedJobPreview[]
}

export interface ImportApplyMultiResult {
  jobs: JobDetail[]
}

/** Jobs, drafts, immutable revisions, publishing and version pins served as `ctx.jobs`. */
export interface JobsService {
  /** List jobs; when `viewer` is provided and is not an admin, only owned or authorized jobs are returned. */
  list(query?: JobListQuery, viewer?: { userId: number; isAdmin: boolean }): Paginated<JobSummary>
  get(code: string): JobDetail | undefined
  create(input: CreateJobInput, actor: string): Promise<JobDetail>
  saveDraft(code: string, draft: JobDraft, actor?: string | null): Promise<JobDetail>
  remove(code: string, actor?: string | null): Promise<void>
  validate(code: string, draft?: JobDraft, actor?: string | null): Promise<GraphValidationResult>
  publish(code: string, message: string | undefined, actor: string): Promise<JobRevision>
  revisions(code: string): JobRevision[]
  getRevision(code: string, revNo: number): JobRevision | undefined
  latestRevision(code: string): JobRevision | undefined
  rollback(code: string, revNo: number, actor?: string | null): Promise<JobDetail>
  setEnabled(code: string, enabled: boolean, actor?: string | null): JobDetail
  /** Create/rotate the webhook token. Returns the plaintext token once; only its hash is stored. */
  rotateWebhookToken(code: string, actor?: string | null): string
  getWebhookConfigured(code: string): boolean
  findJobByWebhookToken(token: string): { code: string } | undefined
  exportYaml(code: string): { format: 'yaml'; yaml: string; definition: JobDraft }
  previewImport(yaml: string, actor?: string | null, resourcesInput?: unknown): Promise<ImportPreviewResult>
  applyImport(yaml: string, actor: string, apply?: boolean, resourcesInput?: unknown): Promise<JobDetail | ImportApplyMultiResult | ImportPreviewResult>
  /** Whether a non-admin user may read this job: owner or authorized grantee. Callers handle the admin bypass. */
  isVisibleTo(code: string, userId: number): boolean
  /** All job codes visible to a non-admin user (owned or authorized). */
  visibleJobCodes(userId: number): string[]
  /**
   * Replace the job owner and/or authorization list. The built-in jobs route passes the caller so
   * visibility/owner checks are repeated inside the per-job lock; unowned jobs reject non-empty grants.
   */
  setJobAccess(
    code: string,
    input: { ownerUserId?: number; authorizedUserIds?: number[] },
    actor: string | null,
  ): Promise<JobDetail>
  /** Active accounts that may be selected as owner or authorization grantee. */
  listAssignableUsers(): JobAssignableUser[]
}

export interface StartRunInput {
  jobCode: string
  mode: RunMode
  triggerType: RunTriggerType
  params?: Record<string, unknown>
  actor?: string | null
}

export interface RerunFromNodeOptions {
  /** 'downstream' (default): rerun the node and all its descendants; 'node': rerun only this node. */
  scope?: 'node' | 'downstream'
  /** Parameter overrides merged on top of the previous run's params. */
  params?: Record<string, unknown>
}

export type BackfillItemStatus = 'pending' | 'skipped' | 'invalid' | 'running' | 'success' | 'failed' | 'cancelled'
export type BackfillStatus = 'running' | 'completed' | 'failed' | 'cancelled'

/** Plan item statuses returned by `POST /api/jobs/:code/backfill/plan`. */
export type BackfillPlanItemStatus = 'pending' | 'skipped' | 'invalid'

export interface BackfillRequest {
  dates: string[]
  slots: string[]
  params?: Record<string, unknown>
  /** Skip items that already have a matching successful real run (default true). */
  skipExisting?: boolean
}

export interface BackfillPlanItem {
  date: string
  slot: string
  status: BackfillPlanItemStatus
  existingRunSeq?: number
  reason?: string
}

export interface BackfillPlan {
  items: BackfillPlanItem[]
}

export interface BackfillItem {
  date: string
  slot: string
  status: BackfillItemStatus
  existingRunSeq?: number
  reason?: string
  runSeq?: number
  error?: string | null
  startedAt?: string | null
  finishedAt?: string | null
}

export interface BackfillRecord {
  id: string
  jobCode: string
  status: BackfillStatus
  actor: string
  dates: string[]
  slots: string[]
  params: Record<string, unknown>
  skipExisting: boolean
  items: BackfillItem[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

/** In-memory backfill manager served as optional `ctx.backfill` (last 50 records kept). */
/** Alert provider registry and aggregate read/ack service served as optional `ctx.alerts`. */
export interface AlertsService {
  /** Register an alert provider; returns an idempotent disposer that removes it. */
  registerProvider(provider: AlertProvider): () => void
  /** Aggregate read across all providers (or a single provider when `options.provider` is given). */
  read(options?: { provider?: string }): Promise<AlertsResponse>
  /** Acknowledge an alert key using the selected provider's ack() or the default acks.json writer. */
  ack(key: string, by: string, options?: { provider?: string }): Promise<AlertAck>
  /** Staleness threshold in milliseconds (default 180000, configurable via env/config). */
  readonly staleAfterMs: number
}

/**
 * Trigger source SPI: bundles/external plugins can register schedulers, pollers, webhook listeners
 * or other run producers. Providers are started lazily when the service is already started and
 * stopped (reverse registration order, failures tolerated) when disposed or on app shutdown.
 */
export interface TriggerProvider {
  id: string
  label?: string
  description?: string
  start?(): void | Promise<void>
  stop?(): void | Promise<void>
}

export interface TriggerProviderInfo {
  id: string
  label?: string
  description?: string
}

/** Trigger provider registry served as root `ctx.triggers`. */
export interface TriggersService {
  /** Register a trigger provider; returns an idempotent disposer that stops and removes it. */
  registerProvider(provider: TriggerProvider): () => void
  /** List registered providers in registration order. */
  list(): TriggerProviderInfo[]
}

export interface BackfillService {
  plan(jobCode: string, input: BackfillRequest): BackfillPlan
  create(jobCode: string, input: BackfillRequest, actor: string): Promise<BackfillRecord>
  list(): BackfillRecord[]
  get(id: string): BackfillRecord | undefined
  cancel(id: string, actor: string): Promise<BackfillRecord>
  /** Request cancellation of every running batch and wait briefly for loops to settle. */
  cancelAll?(): Promise<void>
  /** Permanently shut this manager down (plugin unload); rejects new batches and cancels running ones. */
  dispose?(waitMs?: number): Promise<void>
}

export interface RunListQuery {
  jobCode?: string
  /** Internal visibility filter: restrict to these job codes. Not exposed as an HTTP query parameter. */
  jobCodes?: readonly string[]
  /** Filter by one or more run statuses (HTTP lists accept a single status). */
  status?: RunStatus | RunStatus[]
  /** Filter by trigger type (`plugin` is a valid value after the TriggerProvider SPI). */
  triggerType?: RunTriggerType
  /** Filter subjob runs by their parent run; must be paired with `parentRunSeq`. */
  parentJobCode?: string
  parentRunSeq?: number
  /** When true, return only root runs (`parentJobCode` is null). */
  rootOnly?: boolean
  page?: number
  size?: number
}

/** DAG execution engine served as `ctx.runner`. */
export interface RunnerService {
  startRun(input: StartRunInput): Promise<RunDetail>
  getRun(jobCode: string, runSeq: number): RunDetail | undefined
  listRuns(query?: RunListQuery): Paginated<RunSummary>
  stopRun(jobCode: string, runSeq: number): Promise<RunDetail>
  retryFailed(jobCode: string, runSeq: number, actor?: string | null): Promise<RunDetail>
  /** Rerun a single node or a node plus its descendants, reusing the previous run's other terminal nodes. */
  rerunFromNode(
    jobCode: string,
    runSeq: number,
    nodeKey: string,
    opts?: RerunFromNodeOptions,
    actor?: string | null,
  ): Promise<RunDetail>
  getNodeLog(jobCode: string, runSeq: number, nodeKey: string): string
  listActiveRuns(): RunSummary[]
  recoverInterrupted(): number
  whenIdle(): Promise<void>
}

export interface SchedulerStatus {
  running: boolean
  tickMs: number
}

/** Durable DB-backed scheduler served as `ctx.scheduler`. */
export interface SchedulerService {
  start(): void
  stop(): void
  tick(now?: Date): Promise<void>
  recomputeNextRun(jobCode: string, from?: Date): string | null
  readonly status: SchedulerStatus
}

export interface PluginResolveInput {
  url: string
  ref?: string
}

export interface PluginExpected {
  commit?: string
  sha256: string
}

export interface PluginInstallInput {
  url: string
  ref?: string
  package: string
  confirm: boolean
  expected: PluginExpected
}

export interface PluginInstallBundleInput {
  path: string
  package: string
  confirm: boolean
  expected: { commit: string; sha256: string }
}

export interface PluginInstallUploadInput {
  uploadId: string
  package: string
  confirm: boolean
  expected: { commit: string; sha256: string }
}

export interface PluginResolveUploadInput {
  filename: string
  data: Uint8Array
}

/** Plugin discovery, install, activation, rollback and health served as `ctx.plugins`. */
/** In-memory descriptor for a built-in plugin (e.g. the bundled general node pack). */
export interface BuiltinPluginInput {
  name: string
  version: string
  displayName: string
  description: string
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  /** Defaults to false (built-ins are normally non-disableable). */
  canDisable?: boolean
  /**
   * Optional Cordis plugin component for built-ins managed by the plugin manager.
   * When present the component is loaded on init()/enable() and disposed on disable();
   * when absent the built-in is metadata-only (already loaded by the host).
   */
  component?: unknown
  /** Optional config object merged with `{ epsPlugin: runtimeInfo }` when applying the component. */
  config?: Record<string, unknown>
  /** Optional list ordering hint for built-ins (lower first; stable registration order on ties). */
  order?: number
  /** Plugin ids (derived plugin ids) that must be active before this built-in may be enabled. */
  requires?: string[]
  /** Extra static component declarations (e.g. compiled Web pages for built-ins). */
  components?: PluginComponentDeclaration[]
}

export interface PluginsService {
  /** Register a built-in plugin in memory (no DB row). Returns the resulting PluginInfo. */
  registerBuiltin(input: BuiltinPluginInput): PluginInfo
  list(): PluginInfo[]
  get(name: string): PluginInfo | undefined
  resolve(input: PluginResolveInput): Promise<{ release: PluginReleaseInfo; plugins: PluginCandidate[] }>
  install(input: PluginInstallInput, actor?: string | null): Promise<PluginInfo>
  installBundle(input: PluginInstallBundleInput, actor?: string | null): Promise<PluginInfo>
  /** Stage an uploaded .zip/.tgz/.tar.gz offline bundle and return its candidates (uploadId valid for 1 hour). */
  resolveUpload(input: PluginResolveUploadInput, actor?: string | null): Promise<PluginUploadResolveResult>
  /** Install one package from a staged upload; a successful install removes the staged directory. */
  installUpload(input: PluginInstallUploadInput, actor?: string | null): Promise<PluginInfo>
  enable(name: string, actor?: string | null): Promise<PluginInfo>
  disable(name: string, actor?: string | null): Promise<PluginInfo>
  /** Enable/disable a single component (node/web/api/cli) of an active plugin; persisted in plugin_component_state. */
  setComponentEnabled(name: string, component: string, enabled: boolean): PluginInfo
  rollback(name: string, version: string, actor?: string | null): Promise<PluginInfo>
  remove(name: string, actor?: string | null): Promise<void>
  init(): Promise<void>
  dispose(): Promise<void>
}

/** Fastify HTTP server lifecycle served as `ctx.api`. */
export interface ApiService {
  start(): Promise<{ host: string; port: number }>
  stop(): Promise<void>
  readonly url: string | null
  /** Underlying Fastify instance (for in-process `inject` in tests). */
  readonly app: unknown
}

export interface CoreServices {
  db: DbService
  auth: AuthService
  audit: AuditService
  events: EventsService
  graph: GraphService
  jobs: JobsService
  nodes: NodeRegistryService
  runner: RunnerService
  scheduler: SchedulerService
  plugins: PluginsService
  api: ApiService
  process: ProcessService
  secrets: SecretsService
  assets: AssetsService
  jobResources?: JobResourcesService
  extensions: PluginExtensionsService
  /** Optional in-memory backfill manager (provided by the built-in runs plugin). */
  backfill?: BackfillService
  alerts?: AlertsService
  triggers: TriggersService
}

export type {
  AssetsService,
  NodeDefinition,
  NodeRegistryService,
  NodeTypeInfo,
  ProcessService,
  SecretProvider,
  SecretProviderInfo,
  SecretReader,
  SecretsService,
  PluginPin,
}
