/**
 * HTTP / domain contract types shared by the server, web console, CLI and tests.
 * These mirror docs/api-contract.md verbatim; keep the two in sync.
 */

export type Role = 'admin' | 'editor' | 'operator' | 'viewer'

export interface User {
  id: number
  username: string
  displayName: string
  role: Role
  active: boolean
}

export interface Paginated<T> {
  items: T[]
  total: number
  page: number
  size: number
}

export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details: unknown
  }
}

export interface AuditRecord {
  id: number
  at: string
  actor: string | null
  action: string
  target: string | null
  details: Record<string, unknown> | null
  ip: string | null
}

export type ScheduleSpec =
  | { kind: 'manual'; timezone: string }
  | {
      kind: 'cron'
      cron: string
      timezone: string
      misfireGraceSeconds: number
      coalesce: boolean
    }
  | {
      kind: 'interval'
      intervalSeconds: number
      timezone: string
      misfireGraceSeconds: number
      coalesce: boolean
    }
  | { kind: 'date'; runDate: string; timezone: string }

export interface ConcurrencySpec {
  policy: 'allow' | 'skip' | 'queue'
  queueLimit: number
  maxParallelNodes: number
}

/** Generic serialization keys, e.g. `{ warehouse: "account-a" }`. Keys are plugin-defined; values gate concurrent execution. */
export type NodeResourceMap = Record<string, string>

export interface NodeSpec {
  nodeKey: string
  typeCode: string
  title?: string
  config: Record<string, unknown>
  retryOverride?: number | null
  retryIntervalSeconds?: number | null
  timeoutOverride?: number | null
  resource?: NodeResourceMap
  pos?: { x: number; y: number }
}

export interface EdgeSpec {
  fromNodeKey: string
  toNodeKey: string
  condition?: string | null
}

export interface HookSpec {
  event: 'on_success' | 'on_failure'
  typeCode: string
  config: Record<string, unknown>
  title?: string
}

export interface JobDraft {
  name: string
  description: string
  group: string
  tags: string[]
  /** Legacy single-schedule alias: always mirrors `schedules[0]` in canonical drafts; ignored on input when `schedules` is present. */
  schedule: ScheduleSpec
  /** All schedules for the job. Multiple schedules share `defaultParams`; identical trigger instants fire once. */
  schedules: ScheduleSpec[]
  concurrency: ConcurrencySpec
  defaultParams: Record<string, unknown>
  /** Optional job-level variable metadata describing entries in defaultParams / runtime params. */
  variableDefs?: JobVariableDef[]
  retryNum: number
  nodeTimeoutSeconds: number
  runTimeoutSeconds: number
  graph: {
    nodes: NodeSpec[]
    edges: EdgeSpec[]
    hooks: HookSpec[]
  }
}

export type JobVariableType = 'string' | 'number' | 'boolean' | 'json'

/** Metadata for one job-level variable; actual values still live in defaultParams / run params. */
export interface JobVariableDef {
  key: string
  type: JobVariableType
  required?: boolean
  secret?: boolean
  /** Server secret name resolved through `ctx.secrets.require(ref)`; implies `secret: true`. */
  secretRef?: string
  description?: string
}

export type VariableValidationReason = 'missing' | 'invalid_type' | 'override_not_allowed' | 'secret_unavailable'

export interface VariableValidationIssue {
  key: string
  reason: VariableValidationReason
}

export interface JobSummary {
  code: string
  name: string
  description: string
  group: string
  tags: string[]
  /** Username of the job owner account; empty when the job has no valid owner. */
  owner: string
  /** User id of the owning account; null when the job has no valid owner (only admins can operate it). */
  ownerUserId: number | null
  enabled: boolean
  /** Legacy single-schedule alias: always mirrors `schedules[0]`. */
  schedule: ScheduleSpec
  /** All schedules for the job. */
  schedules: ScheduleSpec[]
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
  /** Digest of the resource snapshot captured at publish time; '' for legacy revisions. */
  resourcesDigest: string
  /** Provider name -> exact version; installed providers also carry the tarball SHA-256. */
  pluginPins: Record<string, PluginPin>
  createdAt: string
  createdBy: string
}

export interface PluginPin {
  version: string
  sha256?: string
}

export interface JobDetail extends JobSummary {
  draft: JobDraft
  webhookConfigured: boolean
  revision: JobRevision | null
  /** Users explicitly granted access to this job by its owner or an administrator. */
  authorizations: JobAuthorization[]
}

/** One explicit job authorization. Effective access also requires an active account and the role capability. */
export interface JobAuthorization {
  userId: number
  username: string
  displayName: string
  role: Role
  active: boolean
  grantedBy: string | null
  createdAt: string
}

/** Active account option for assigning a job owner or authorization. */
export interface JobAssignableUser {
  id: number
  username: string
  displayName: string
  role: Role
}

export interface Issue {
  level: 'error' | 'warning'
  code: string
  message: string
  nodeKey?: string
  field?: string
  scope?: 'graph' | 'node' | 'edge' | 'schedule' | 'hook'
}

export type RunStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export type RunMode = 'test' | 'real'

/** Where a node type may be placed. Omitted scopes on a node definition default to both for compatibility. */
export type NodeScope = 'flow' | 'hook'

export type RunTriggerType =
  | 'manual_test'
  | 'manual_real'
  | 'cron'
  | 'webhook'
  | 'retry'
  | 'rerun'
  | 'backfill'
  | 'plugin'

export interface RunSummary {
  jobCode: string
  runSeq: number
  revisionNo: number | null
  mode: RunMode
  triggerType: RunTriggerType
  status: RunStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  error: string | null
  /** Parent run for synchronous subjob runs; null for top-level and legacy runs. */
  parentJobCode: string | null
  parentRunSeq: number | null
  parentNodeKey: string | null
  /** Digest of the job resource tree used by this run; '' when it had none. */
  resourcesDigest: string
  /** Where run resources came from: draft (test), revision snapshot (real), or none. */
  resourcesFrom: RunResourcesFrom
}

export type RunResourcesFrom = 'draft' | 'revision' | 'none'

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
  /** True when this node row was copied from a prior run instead of executing in this run. */
  reused: boolean
  /** Source run sequence for a reused node row; null for fresh nodes. */
  reusedFromRunSeq: number | null
}

export interface RerunOf {
  jobCode: string
  runSeq: number
  nodeKey: string
  scope: 'node' | 'downstream'
}

export interface RunDetail extends RunSummary {
  params: Record<string, unknown>
  nodes: NodeRun[]
  /** Provenance for a rerunFromNode run; null for all other runs. */
  rerunOf: RerunOf | null
}

/**
 * Optional item in a node's `output.artifacts` array. The host stores node output verbatim and
 * does not validate URLs or persist artifacts; consumers (Web/CLI) may render http/https URLs
 * and offer a rerun action using `rerun.nodeKey` / `rerun.params`.
 */
export interface NodeArtifact {
  name: string
  url: string
  kind?: string
  description?: string
  rerun?: { nodeKey: string; params?: Record<string, unknown> }
}

/** Entry shape written by the external watchdog into its state file (returned as-is). */
export interface AlertEntry {
  key: string
  kind: string
  job: string
  slot: string
  issue: string
  firstAt: string
  lastAt: string
  runSeq: number | null
  resolvedAt?: string
  resolution?: string
  [key: string]: unknown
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

/** Normalized view of one alert source (default: watchdogFile). */
export interface AlertFeed {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt?: string | null
  stale?: boolean
}

/** Provider SPI registered through `ctx.alerts.registerProvider()`. */
export interface AlertProvider {
  id: string
  label?: string
  read(): AlertFeed | Promise<AlertFeed>
  ack?(key: string, by: string): AlertAck | Promise<AlertAck>
}

export interface AlertsResponse {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt: string | null
  stale: boolean
  /** Single provider id (e.g. `watchdogFile`) when one provider is queried, `aggregate` for multiple, `none` for zero. */
  source: string
  sources: AlertSourceInfo[]
}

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
  /** Placement scopes allowed for this node type. */
  scopes: NodeScope[]
  /** Whether test-mode runs execute this node for real instead of dry-run/skip. */
  runInTestMode: boolean
  available: boolean
  error: string | null
  plugin: { name: string; version: string } | null
}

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

export interface PluginSource {
  url: string
  ref: string
  commit: string
  sha256: string
}

export type PluginComponentType = 'node' | 'web' | 'api' | 'cli'

/** One enableable component inside a plugin (node kind, compiled web page, API group or CLI command). */
export interface PluginComponentInfo {
  id: string
  type: PluginComponentType
  label: string
  enabled: boolean
  canDisable?: boolean
  /** Component ids that must be enabled (in an active plugin) for this component to be usable. */
  requires: string[]
}

/** Static component declaration supplied by built-in plugins (e.g. compiled Web pages). */
export interface PluginComponentDeclaration {
  id: string
  type: PluginComponentType
  label: string
  canDisable?: boolean
  /** Optional explicit component dependencies (merged with inferred defaults). */
  requires?: string[]
}

export interface PluginInfo {
  name: string
  version: string
  activeVersion: string | null
  installedVersions: string[]
  enabled: boolean
  status: 'active' | 'disabled' | 'failed'
  error: string | null
  displayName: string
  description: string
  source: PluginSource | null
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  installedAt: string
  /** True for in-memory built-in plugins (not stored in the plugin installation DB). */
  builtin: boolean
  /** Whether the plugin may be enabled/disabled/rolled back/removed (external plugins true; built-ins per registration). */
  canDisable: boolean
  /** Plugin ids (derived plugin ids) that must be active for this plugin (built-ins declare; external default []). */
  requires?: string[]
  /** Component-level metadata/state (nodes, web pages, API groups, CLI commands). */
  components: PluginComponentInfo[]
}

export interface PluginReleaseInfo {
  tag: string
  commit: string
  url: string
}

/** Response of `POST /api/plugins/resolve-upload`. */
export interface PluginUploadResolveResult {
  uploadId: string
  release: PluginReleaseInfo
  plugins: PluginCandidate[]
}

export interface PluginResolveResult {
  release: PluginReleaseInfo
  plugins: PluginCandidate[]
}

export interface HealthInfo {
  status: 'ok'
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

export interface SystemStats {
  jobs: number
  enabledJobs: number
  runs: number
  plugins: number
  users?: number
}
