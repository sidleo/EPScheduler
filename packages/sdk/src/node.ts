import type { Issue, NodeResourceMap, NodeScope, NodeTypeInfo } from './contract.js'
import type { JobAssetsService } from './job-assets.js'

export type MaybePromise<T> = T | Promise<T>

/** Line-oriented logger exposed to node implementations. Lines are persisted on the node run and streamed as `log` SSE events. */
export interface NodeLogger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  /** Append a raw log line (no level prefix). */
  log(line: string): void
}

/**
 * Read-only secret resolution facade exposed to nodes and hooks at runtime. It intentionally
 * has no mutation/provider-registration capabilities; a live value is never persisted/audited.
 */
export interface SecretReader {
  /** Resolve a secret by name. `secret://name`, `secret:name` and plain `name` are accepted. */
  get(name: string): string | undefined
  has(name: string): boolean
  /** Same as get() but throws when the secret is missing. */
  require(name: string): string
}

/** Secret backend SPI registered through `ctx.secrets.registerProvider()`. */
export interface SecretProvider {
  id: string
  label?: string
  /** Return the secret for a normalized name (prefix stripped), or undefined when not found. */
  get(name: string): string | undefined
}

export interface SecretProviderInfo {
  id: string
  label?: string
}

/** Host/plugin-facing secret service (`ctx.secrets`); nodes/hooks only receive SecretReader. */
export interface SecretsService extends SecretReader {
  /** Register an in-memory override secret (never persisted). */
  set(name: string, value: string): void
  delete(name: string): boolean
  /** Register a read-only provider; returns an idempotent disposer. Providers are tried in registration order. */
  registerProvider(provider: SecretProvider): () => void
  listProviders(): SecretProviderInfo[]
}

export interface ProcessRunOptions {
  /** Executable to spawn, or the shell command line when `shell` is true. */
  command: string
  args?: string[]
  cwd?: string
  /** Extra environment variables merged over the server environment. */
  env?: Record<string, string | undefined>
  /** Data written to the child's stdin (then stdin is closed). */
  stdin?: string
  /** Run through the platform shell (`/bin/sh -c` or `cmd.exe /d /s /c`). */
  shell?: boolean
  timeoutMs?: number
  /** Aborting kills the whole process tree. */
  signal?: AbortSignal
  /** Per-stream capture cap in bytes (default 1 MiB). */
  maxOutputBytes?: number
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
}

export interface ProcessRunResult {
  /** Exit code, or null when the process was killed / failed to spawn. */
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** Spawn failure message (e.g. ENOENT), otherwise null. */
  error: string | null
}

/**
 * Operator-managed code/SQL/script assets under EPS_ASSETS_DIR (default
 * `<dataDir>/assets`). `resolve(relativePath)` returns the absolute path of an
 * existing file and rejects absolute paths, `..`, symlink escapes and paths
 * outside the root.
 */
export interface AssetsService {
  readonly root: string
  resolve(relativePath: string): string
}

export interface ProcessService {
  /** Run a bounded subprocess. Resolves for non-zero exit codes; never throws for child failure. */
  run(options: ProcessRunOptions): Promise<ProcessRunResult>
}

export type NodeMode = 'test' | 'real'

/** Source of a node invocation: inside the normal flow, or a job-level hook. */
export type NodeRunSource =
  | { kind: 'node'; nodeKey: string; title: string; typeCode: string }
  | { kind: 'hook'; event: 'on_success' | 'on_failure'; title: string; typeCode: string }

export interface NodeRunOutcome {
  status: 'success' | 'failed'
  failedNodes: Array<{ nodeKey: string; title: string }>
}

/** Read-only snapshot of the run that the runner supplies to every node execution. */
export interface NodeRunInfo {
  jobCode: string
  jobName: string
  runSeq: number
  mode: NodeMode
  triggerType: string
  source: NodeRunSource
  /** Present for hooks (the final run outcome); absent while a normal flow node is executing. */
  outcome?: NodeRunOutcome
}

/**
 * Template scope shared by execute() input and runtime context.
 * `config` is already interpolated by the runner; `params` is the unified
 * parameter map (defaultParams overridden by run params); `variables` is the
 * flat top-level variable scope (builtins overridden by params, plus one
 * namespace per ancestor node key).
 */
export interface NodeTemplateScope<C = Record<string, unknown>> {
  config: C
  params: Record<string, unknown>
  variables: Record<string, unknown>
  /** Resolve a variable path such as `params.foo`, `now`, `A.data.items.0.name`. */
  resolveVariable(ref: string): unknown
  /** Interpolate `${...}` references inside a string; non-string values are stringified. */
  interpolate(template: string): string
  mode: NodeMode
}

export interface NodeExecuteInput<C = Record<string, unknown>> extends NodeTemplateScope<C> {}

export interface NodeValidateContext {
  nodeKey: string
  typeCode: string
  /** Unified default parameters available at validation time. */
  params: Record<string, unknown>
  /** Acting user id (validate/publish operator or test-run initiator); undefined for non-user actors. */
  userId?: number
}

/** Internal host capability used by generic subflow / foreach nodes. */
export interface SubjobCallInput {
  jobCode: string
  params?: Record<string, unknown>
  timeoutSeconds?: number
}

export type SubjobTerminalStatus = 'success' | 'failed' | 'cancelled' | 'interrupted'

export type SubjobErrorCode =
  | 'subjob_parent_aborted'
  | 'subjob_parent_inactive'
  | 'subjob_cycle'
  | 'subjob_depth_exceeded'
  | 'subjob_target_busy'
  | 'subjob_timeout'
  | 'subjob_failed'
  | 'subjob_cancelled'
  | 'subjob_interrupted'

/**
 * Rejection shape of `SubjobService.call`. Non-success child outcomes (failed / cancelled /
 * interrupted), timeouts, cycle/depth guards and inactive callers reject with an Error carrying
 * this stable `code`; the message also includes the code so node failures keep it in run.error.
 */
export interface SubjobCallError extends Error {
  code: SubjobErrorCode | string
  details?: unknown
}

/**
 * Result of a successful subjob call. Failed, cancelled and interrupted child runs (and
 * timeouts) reject with a SubjobCallError instead of resolving; `status` is always `'success'`.
 */
export interface SubjobCallResult {
  jobCode: string
  runSeq: number
  status: 'success'
  outputs: Record<string, unknown>
}

export interface SubjobService {
  call(input: SubjobCallInput): Promise<SubjobCallResult>
}

export interface NodeExecutionContext<C = Record<string, unknown>> extends NodeTemplateScope<C> {
  jobCode: string
  runSeq: number
  nodeKey: string
  /** 1-based attempt number (retries increment it). */
  attempt: number
  /** Aborted on run cancellation, job timeout, node timeout, or when this node attempt settles (rejecting/cancelling detached subjob calls). */
  signal: AbortSignal
  logger: NodeLogger
  secrets: SecretReader
  process: ProcessService
  /** Resolve relative asset paths safely under EPS_ASSETS_DIR (legacy/global scope; kept for compatibility). */
  assets: AssetsService
  /**
   * Personal asset scope for this execution's effective user (`Assets.forUser(effectiveUserId)`):
   * test runs use the initiator; real runs use the latest revision's publisher. Undefined for
   * non-user actors, in which case the scope is safely unavailable (never the legacy global root).
   * New plugins should prefer this over `assets` and fall back to `assets` only when absent.
   */
  userAssets?: AssetsService
  /** Read-only job resource scope for this run (draft for test runs, revision snapshot for real runs). */
  jobAssets?: JobAssetsService
  /**
   * Effective account owner identity for this execution: test runs use the initiating user id;
   * real runs use the latest revision's publisher (`created_by`) user id. Undefined when the
   * actor is not a real user (scheduler/webhook/unknown), in which case the execution identity is unavailable.
   */
  userId?: number
  /** Ancestor outputs keyed by node key: `{ data?, value?, branch? }`. */
  upstream: Record<string, unknown>
  /** Current run metadata and invocation source supplied by the runner. */
  runInfo?: NodeRunInfo
  /** Optional host subjob capability; provided by the core runner. */
  subjobs?: SubjobService
}

/**
 * Result of the test-channel preview for a side-effecting node.
 * `ok: false` fails the node. `output` (or `preview`) becomes the node output on success.
 */
export interface DryRunResult {
  ok: boolean
  output?: unknown
  preview?: unknown
  message?: string
  logs?: string[]
}

/**
 * A workflow node type. Registered through `ctx.nodes.register(definition)`.
 * `execute` may return any value; it is stored as the node output and exposed
 * to descendants as `${nodeKey.data...}`, `${nodeKey.value}` and `${nodeKey.branch}`.
 * Throwing (or rejecting) marks the attempt failed and triggers retries.
 */
export interface NodeDefinition<C = any, O = any> {
  code: string
  category: string
  displayName: string
  description?: string
  version?: string
  /** JSON Schema (draft-07 subset) describing `config`. */
  configSchema: Record<string, unknown>
  /** Statically produced output keys, e.g. `['data']` or `['branch']`. */
  outputs?: string[]
  outputsFromConfig?: (config: C) => string[]
  /** Whether a real run changes external state. Side-effecting nodes use dryRun/skip in the test channel. */
  sideEffects: boolean
  /** Contexts where this node may be used. Omitted defaults to both for compatibility. */
  scopes?: NodeScope[]
  /** When true, test runs execute the node for real (and may run it as a hook). */
  runInTestMode?: boolean
  docs?: string
  /** Optional ownership metadata; the plugin manager also stamps registered definitions automatically. */
  plugin?: { name: string; version: string; sha256?: string }
  validate?: (
    config: C,
    ctx: NodeValidateContext,
  ) => MaybePromise<Issue[] | void | null | undefined>
  dryRun?: (config: C, ctx: NodeExecutionContext<C>) => MaybePromise<DryRunResult>
  execute?: (input: NodeExecuteInput<C>, ctx: NodeExecutionContext<C>) => MaybePromise<O>
}

export interface NodeRegistrationOptions {
  plugin?: { name: string; version: string }
}

export type NodeRegistryListener = (info: NodeTypeInfo) => void

/** Registry of node definitions served as `ctx.nodes`. */
export interface NodeRegistryService {
  /** Register a node definition. Returns an idempotent disposer. Throws on duplicate code. */
  register(definition: NodeDefinition<any, any>, options?: NodeRegistrationOptions): () => void
  unregister(code: string): void
  has(code: string): boolean
  get(code: string): NodeDefinition<any, any> | undefined
  getInfo(code: string): NodeTypeInfo | undefined
  list(): NodeDefinition<any, any>[]
  listInfo(): NodeTypeInfo[]
  /** Subscribe to registration/unregistration changes. Returns an unsubscribe function. */
  onChange(listener: NodeRegistryListener): () => void
}

export type { NodeResourceMap }
