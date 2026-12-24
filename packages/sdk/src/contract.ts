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
  owner: string
  schedule: ScheduleSpec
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

export type RunTriggerType =
  | 'manual_test'
  | 'manual_real'
  | 'cron'
  | 'webhook'
  | 'retry'
  | 'backfill'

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
}

export interface RunDetail extends RunSummary {
  params: Record<string, unknown>
  nodes: NodeRun[]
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

export interface AlertsResponse {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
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
