import type { Component, Context } from 'cordis'
import type {
  AssetsService,
  AuditService,
  DbService,
  DryRunResult,
  EdgeSpec,
  EventsService,
  GraphService,
  HookSpec,
  NodeDefinition,
  NodeExecutionContext,
  NodeLogger,
  NodeRunInfo,
  NodeRunOutcome,
  NodeRun,
  NodeSpec,
  NodeStatus,
  PluginPin,
  ProcessService,
  RerunOf,
  RunDetail,
  RunListQuery,
  RunMode,
  RunStatus,
  RunSummary,
  RunResourcesFrom,
  RunTriggerType,
  JobAssetsService,
  RunnerService,
  RerunFromNodeOptions,
  SecretReader,
  SecretsService,
  SubjobCallInput,
  SubjobCallResult,
} from '@epscheduler/sdk'
import { AppError, ERR, errorMessage } from './errors.js'
import { computeAncestors } from './graph.js'
import { normalizeForComparison } from './normalize.js'
import type { NodeRegistry, NodeProvider } from './nodes.js'
import { collectJobAssetRefs, JobResources } from './job-resources.js'
import { builtinDateVars, isValidTimezone } from './time.js'
import {
  evaluateEdgeCondition,
  getVariable,
  resolveTemplateString,
  resolveTemplates,
  scanTemplates,
  stringifyValue,
  type VariableScope,
} from './variables.js'
import {
  delay,
  isPlainObject,
  nowIso,
  paginate,
  parsePagination,
  parseSemver,
  safeJsonParse,
  stableStringify,
} from './util.js'
import {
  assertPreparedRunParams,
  maskSecretParams,
  maskSecretsInText,
  prepareRunParams,
  resolveExecutionParams,
  secretLogValues,
} from './variable-defs.js'

export const RUN_STATUS_VALUES: readonly RunStatus[] = ['pending', 'running', 'success', 'failed', 'cancelled', 'interrupted']
export const RUN_TRIGGER_TYPE_VALUES: readonly RunTriggerType[] = [
  'manual_test',
  'manual_real',
  'cron',
  'webhook',
  'retry',
  'rerun',
  'backfill',
  'plugin',
]
const RUN_STATUS_SET = new Set<string>(RUN_STATUS_VALUES)
const RUN_TRIGGER_TYPE_SET = new Set<string>(RUN_TRIGGER_TYPE_VALUES)

interface RunRow {
  job_code: string
  run_seq: number
  revision_no: number | null
  mode: RunMode
  trigger_type: RunTriggerType
  status: RunStatus
  params_json: string
  definition_json: string
  plugin_pins_json: string
  host_version: string
  created_at: string
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  error: string | null
  parent_job_code: string | null
  parent_run_seq: number | null
  parent_node_key: string | null
  rerun_of_json?: string | null
  resources_digest?: string | null
  resources_from?: string | null
}

interface NodeRunRow {
  job_code: string
  run_seq: number
  node_key: string
  ordinal: number
  type_code: string
  title: string
  status: NodeStatus
  attempts: number
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  output_json: string | null
  error: string | null
  logs_json: string
  reused?: number | null
  reused_from_run_seq?: number | null
}

interface JobRow {
  code: string
  draft_json: string
  enabled: number
}

interface RevisionRow {
  rev_no: number
  definition_json: string
  plugin_pins_json: string
  host_version: string
  created_by: string
  resources_digest?: string | null
}

interface NodeState {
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
  startedMs: number | null
}

type AbortReason =
  | {
      kind: 'cancel' | 'shutdown' | 'run_timeout' | 'node_timeout' | 'attempt_settled'
      timeoutSeconds?: number
      /** Internal stop cause (e.g. parent_cancelled / parent_timeout / subjob_timeout) for traceable errors. */
      stopReason?: string
    }
  | undefined

interface SubjobLineage {
  depth: number
  ancestors: string[]
  /** Resource keys held by ancestor nodes on this synchronous call chain, mapped to the ResourceGate hold token. */
  heldResources: Record<string, string>
}

interface SubjobOrigin {
  jobCode: string
  runSeq: number
  nodeKey: string
}

function isTerminalRunStatus(
  status: RunStatus | undefined,
): status is 'success' | 'failed' | 'cancelled' | 'interrupted' {
  return status === 'success' || status === 'failed' || status === 'cancelled' || status === 'interrupted'
}

function cancelErrorMessage(reason: AbortReason): string {
  if (reason?.stopReason === 'subjob_timeout') return 'Stopped: subjob wait timed out (subjob_timeout)'
  if (reason?.stopReason === 'parent_timeout') return 'Stopped: parent node timed out (parent_timeout)'
  if (reason?.stopReason === 'parent_settled') return 'Stopped: parent attempt settled (parent_settled)'
  if (reason?.stopReason) return `Stopped: parent cancelled (${reason.stopReason})`
  return reason?.kind === 'shutdown' ? 'Interrupted by server shutdown' : 'Cancelled by user'
}

export function abortError(reason: unknown): Error {
  const r = reason as AbortReason
  const message =
    r?.kind === 'node_timeout'
      ? 'node timeout'
      : r?.kind === 'run_timeout'
        ? 'run timeout'
        : r?.kind === 'shutdown'
          ? 'server shutting down'
          : 'cancelled'
  const err = new Error(message)
  ;(err as Error & { abortReason?: unknown }).abortReason = reason
  return err
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal.reason))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(abortError(signal.reason))
        else resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal.reason))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Abortable poll wait used by callSubjob: resolves after `ms` or immediately on abort without leaking a timer/listener. */
function waitForSubjobTick(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const finish = () => {
      signal.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
      resolve()
    }
    const onAbort = () => finish()
    timer = setTimeout(finish, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

class Semaphore {
  private active = 0
  private readonly waiters: Array<{ signal: AbortSignal; grant: () => void; abort: () => void }> = []

  constructor(private readonly limit: number) {}

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      this.drain()
    }
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const w = this.waiters.shift()!
      w.signal.removeEventListener('abort', w.abort)
      if (w.signal.aborted) continue
      this.active++
      w.grant()
    }
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortError(signal.reason))
    return new Promise((resolve, reject) => {
      const entry = {
        signal,
        grant: () => resolve(this.makeRelease()),
        abort: () => {
          const idx = this.waiters.indexOf(entry)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(abortError(signal.reason))
        },
      }
      this.waiters.push(entry)
      signal.addEventListener('abort', entry.abort, { once: true })
      this.drain()
    })
  }
}

/**
 * Serializes execution per resource key (e.g. `warehouse:account-a`), FIFO across nodes and runs.
 * A node holding keys mints hold tokens passed to its synchronous subjobs: descendants acquire an
 * already-held key through a per-hold FIFO queue instead of waiting on the ancestor (which cannot
 * finish until the subjob returns), while sibling nodes still serialize with each other.
 */
class ResourceGate {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly reentrantTails = new Map<string, Promise<void>>()
  private holdSeq = 0

  private async waitOn(tails: Map<string, Promise<void>>, id: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw abortError(signal.reason)
    const prev = tails.get(id) ?? Promise.resolve()
    let releaseMine!: () => void
    const mine = new Promise<void>((resolve) => {
      releaseMine = resolve
    })
    const nextTail = prev.then(() => mine)
    tails.set(id, nextTail)
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseMine()
      // An aborted waiter must never unlink earlier holders: `nextTail` resolves only after `prev`
      // resolves (the previous holder released), so later acquirers still wait behind it.
      void nextTail.then(() => {
        if (tails.get(id) === nextTail) tails.delete(id)
      })
    }
    try {
      await raceWithAbort(prev, signal)
    } catch (err) {
      release()
      throw err
    }
    if (signal.aborted) {
      release()
      throw abortError(signal.reason)
    }
    return release
  }

  async acquire(
    keys: string[],
    signal: AbortSignal,
    inherited: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ release: () => void; holds: Map<string, string> }> {
    const releases: Array<() => void> = []
    const holds = new Map<string, string>()
    const releaseAll = () => {
      while (releases.length > 0) releases.pop()!()
    }
    try {
      for (const key of keys) {
        if (signal.aborted) throw abortError(signal.reason)
        const inheritedHold = inherited.get(key)
        const release =
          inheritedHold !== undefined
            ? await this.waitOn(this.reentrantTails, inheritedHold, signal)
            : await this.waitOn(this.tails, key, signal)
        releases.push(release)
        holds.set(key, `${key}#${++this.holdSeq}`)
      }
      return { release: releaseAll, holds }
    } catch (err) {
      releaseAll()
      throw err
    }
  }
}

function outputToJson(output: unknown): string | null {
  if (output === undefined || output === null) return null
  return JSON.stringify(output)
}

function normalizeOutput(output: unknown): unknown {
  if (output === undefined) return null
  try {
    const json = JSON.stringify(output)
    if (json === undefined) return null
    return JSON.parse(json)
  } catch (err) {
    throw new Error(`Node output is not JSON serializable: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export interface RunnerDeps {
  db: DbService
  nodes: NodeRegistry
  graph: GraphService
  events: EventsService
  audit: AuditService
  process: ProcessService
  secrets: SecretsService
  assets: AssetsService
  /** Optional per-user asset scope resolver; defaults to concrete `assets.forUser` when available. */
  assetsForUser?: (userId?: number) => AssetsService
  jobResources?: JobResources
  hostVersion: string
  cancelledGraceMs?: number
  logLineLimit?: number
}

export class Runner implements RunnerService {
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>()
  /**
   * Effective account-owner user id per active/queued run (in-memory): test runs use the
   * initiating user; real runs use the latest revision's publisher (`created_by`). Set at
   * start/retry time and removed when the run settles (or is cancelled/interrupted).
   */
  private readonly runUserIds = new Map<string, number>()
  /** Actor recorded for each active/queued run (inherited by synchronous subjobs). */
  private readonly runActors = new Map<string, string | null>()
  /** Job-scoped resource resolver bound to each queued/active run. */
  private readonly runJobAssets = new Map<string, JobAssetsService>()
  private readonly subjobLineage = new Map<string, SubjobLineage>()
  /** Parent run/node that created a subjob run (audit/event provenance while the run is active). */
  private readonly subjobOrigin = new Map<string, SubjobOrigin>()
  private readonly resources = new ResourceGate()
  private readonly cancelledGraceMs: number
  private readonly logLineLimit: number
  /** Set by shutdown(): rejects new runs while the runner fiber is unloading. */
  private closed = false
  /** Read-only secret facade handed to nodes/hooks; never exposes set/delete/provider registration. */
  private readonly secretReader: SecretReader

  constructor(private readonly deps: RunnerDeps) {
    this.cancelledGraceMs = deps.cancelledGraceMs ?? 3000
    this.logLineLimit = deps.logLineLimit ?? 2000
    const secrets = deps.secrets
    this.secretReader = Object.freeze({
      get: (name: string): string | undefined => secrets.get(name),
      has: (name: string): boolean => secrets.has(name),
      require: (name: string): string => secrets.require(name),
    })
  }

  private get db(): DbService {
    return this.deps.db
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AppError(503, 'runner_shutdown', 'Runner is shutting down and cannot start new runs')
    }
  }

  /** Personal asset scope for an execution identity; legacy unit-test fakes without forUser keep the old assets. */
  private userAssetsFor(userId: number | undefined): AssetsService {
    if (this.deps.assetsForUser) return this.deps.assetsForUser(userId)
    const candidate = this.deps.assets as AssetsService & { forUser?: (userId?: number) => AssetsService }
    return typeof candidate.forUser === 'function' ? candidate.forUser(userId) : this.deps.assets
  }

  /** Resolve a real user id from an actor username ('' / unknown / non-user actors → undefined). */
  private resolveUserId(actor?: string | null): number | undefined {
    if (typeof actor !== 'string' || actor.trim() === '') return undefined
    const row = this.db.get<{ id: number }>('SELECT id FROM users WHERE username = ?', [actor])
    return row ? Number(row.id) : undefined
  }

  private key(jobCode: string, runSeq: number): string {
    return `${jobCode}#${runSeq}`
  }

  /** Removes all in-memory per-run state; called from every terminal/cancel/recovery path. */
  private cleanupRunState(key: string): void {
    this.runUserIds.delete(key)
    this.runActors.delete(key)
    this.runJobAssets.delete(key)
    this.subjobLineage.delete(key)
    this.subjobOrigin.delete(key)
  }

  private parentDetails(origin: SubjobOrigin | undefined): Record<string, unknown> {
    return origin
      ? { parentJobCode: origin.jobCode, parentRunSeq: origin.runSeq, parentNodeKey: origin.nodeKey }
      : {}
  }

  /** Publish `run.updated`, attaching subjob parent provenance for events emitted while the run is tracked. */
  private publishRunUpdated(jobCode: string, runSeq: number): void {
    const detail = this.getRun(jobCode, runSeq)
    if (!detail) return
    const origin = this.subjobOrigin.get(this.key(jobCode, runSeq))
    this.deps.events.publish('run.updated', origin ? { ...detail, ...this.parentDetails(origin) } : detail)
  }

  // --- row mapping ---------------------------------------------------------

  private runDetailFromRow(row: RunRow): RunDetail {
    const nodeRows = this.db.all<NodeRunRow>(
      'SELECT * FROM node_runs WHERE job_code = ? AND run_seq = ? ORDER BY ordinal ASC',
      [row.job_code, row.run_seq],
    )
    const rawParams = safeJsonParse<Record<string, unknown>>(row.params_json, {})
    const variableDefs = safeJsonParse<{ variableDefs?: unknown }>(row.definition_json, {}).variableDefs
    // External reads never expose secret variable values; execution uses the raw params_json row.
    const params =
      Array.isArray(variableDefs) && variableDefs.length > 0 ? maskSecretParams(variableDefs, rawParams) : rawParams
    let rerunOf: RerunOf | null = null
    if (typeof row.rerun_of_json === 'string' && row.rerun_of_json !== '') {
      const parsed = safeJsonParse<unknown>(row.rerun_of_json, null)
      if (
        isPlainObject(parsed) &&
        typeof parsed.jobCode === 'string' &&
        typeof parsed.runSeq === 'number' &&
        typeof parsed.nodeKey === 'string' &&
        (parsed.scope === 'node' || parsed.scope === 'downstream')
      ) {
        rerunOf = { jobCode: parsed.jobCode, runSeq: parsed.runSeq, nodeKey: parsed.nodeKey, scope: parsed.scope }
      }
    }
    return {
      jobCode: row.job_code,
      runSeq: Number(row.run_seq),
      revisionNo: row.revision_no === null || row.revision_no === undefined ? null : Number(row.revision_no),
      mode: row.mode,
      triggerType: row.trigger_type,
      status: row.status,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      error: row.error,
      parentJobCode: row.parent_job_code ?? null,
      parentRunSeq: row.parent_run_seq === null || row.parent_run_seq === undefined ? null : Number(row.parent_run_seq),
      parentNodeKey: row.parent_node_key ?? null,
      resourcesDigest: row.resources_digest ?? '',
      resourcesFrom: (row.resources_from ?? 'none') as RunResourcesFrom,
      params,
      nodes: nodeRows.map((n) => this.nodeRunFromRow(n)),
      rerunOf,
    }
  }

  private nodeRunFromRow(row: NodeRunRow): NodeRun {
    let output: unknown = null
    if (row.output_json !== null && row.output_json !== undefined) output = safeJsonParse<unknown>(row.output_json, null)
    const reused = Boolean(Number(row.reused ?? 0))
    const reusedFromRunSeq =
      reused && row.reused_from_run_seq !== null && row.reused_from_run_seq !== undefined
        ? Number(row.reused_from_run_seq)
        : null
    return {
      nodeKey: row.node_key,
      typeCode: row.type_code,
      title: row.title,
      status: row.status,
      attempts: Number(row.attempts),
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      output,
      error: row.error,
      logs: safeJsonParse<string[]>(row.logs_json, []),
      reused,
      reusedFromRunSeq,
    }
  }

  private summaryFromRow(row: RunRow): RunSummary {
    return {
      jobCode: row.job_code,
      runSeq: Number(row.run_seq),
      revisionNo: row.revision_no === null || row.revision_no === undefined ? null : Number(row.revision_no),
      mode: row.mode,
      triggerType: row.trigger_type,
      status: row.status,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      error: row.error,
      parentJobCode: row.parent_job_code ?? null,
      parentRunSeq: row.parent_run_seq === null || row.parent_run_seq === undefined ? null : Number(row.parent_run_seq),
      parentNodeKey: row.parent_node_key ?? null,
      resourcesDigest: row.resources_digest ?? '',
      resourcesFrom: (row.resources_from ?? 'none') as RunResourcesFrom,
    }
  }

  private getRunRow(jobCode: string, runSeq: number): RunRow | undefined {
    return this.db.get<RunRow>('SELECT * FROM runs WHERE job_code = ? AND run_seq = ?', [jobCode, runSeq])
  }

  getRun(jobCode: string, runSeq: number): RunDetail | undefined {
    const row = this.getRunRow(jobCode, runSeq)
    return row ? this.runDetailFromRow(row) : undefined
  }

  listRuns(query: RunListQuery = {}): { items: RunSummary[]; total: number; page: number; size: number } {
    const { page, size } = parsePagination({ page: query.page, size: query.size })
    const hasParentJob = query.parentJobCode !== undefined && query.parentJobCode !== null
    const hasParentSeq = query.parentRunSeq !== undefined && query.parentRunSeq !== null
    if (hasParentJob !== hasParentSeq) {
      throw ERR.invalidRequest('parentJobCode and parentRunSeq must be provided together')
    }
    const where: string[] = []
    const params: Array<string | number> = []
    if (query.jobCode) {
      where.push('job_code = ?')
      params.push(query.jobCode)
    }
    if (query.jobCodes !== undefined) {
      if (query.jobCodes.length === 0) {
        where.push('0 = 1')
      } else {
        where.push(`job_code IN (${query.jobCodes.map(() => '?').join(', ')})`)
        params.push(...query.jobCodes)
      }
    }
    if (hasParentJob) {
      if (typeof query.parentJobCode !== 'string' || query.parentJobCode.trim() === '') {
        throw ERR.invalidRequest('parentJobCode must be a non-empty string')
      }
      if (typeof query.parentRunSeq !== 'number' || !Number.isInteger(query.parentRunSeq) || query.parentRunSeq < 1) {
        throw ERR.invalidRequest('parentRunSeq must be a positive integer')
      }
      where.push('parent_job_code = ? AND parent_run_seq = ?')
      params.push(query.parentJobCode, query.parentRunSeq)
    }
    if (query.rootOnly === true) {
      if (hasParentJob) throw ERR.invalidRequest('rootOnly cannot be combined with parentJobCode/parentRunSeq')
      where.push('parent_job_code IS NULL')
    }
    if (query.status !== undefined) {
      const raw = Array.isArray(query.status) ? query.status : [query.status]
      const statuses: RunStatus[] = []
      for (const status of raw) {
        if (typeof status !== 'string' || !RUN_STATUS_SET.has(status)) {
          throw ERR.invalidRequest(`status must be one of ${RUN_STATUS_VALUES.join(', ')}`)
        }
        if (!statuses.includes(status as RunStatus)) statuses.push(status as RunStatus)
      }
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => '?').join(', ')})`)
        params.push(...statuses)
      }
    }
    if (query.triggerType !== undefined) {
      if (typeof query.triggerType !== 'string' || !RUN_TRIGGER_TYPE_SET.has(query.triggerType)) {
        throw ERR.invalidRequest(`triggerType must be one of ${RUN_TRIGGER_TYPE_VALUES.join(', ')}`)
      }
      where.push('trigger_type = ?')
      params.push(query.triggerType)
    }
    const order = query.jobCode ? ' ORDER BY run_seq DESC' : ' ORDER BY created_at DESC, run_seq DESC'
    const sql = `SELECT * FROM runs${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}${order}`
    const rows = this.db.all<RunRow>(sql, params)
    return paginate(
      rows.map((r) => this.summaryFromRow(r)),
      { page, size },
    )
  }

  getNodeLog(jobCode: string, runSeq: number, nodeKey: string): string {
    const row = this.db.get<NodeRunRow>(
      'SELECT * FROM node_runs WHERE job_code = ? AND run_seq = ? AND node_key = ?',
      [jobCode, runSeq, nodeKey],
    )
    if (!row) throw ERR.notFound(`Node run "${nodeKey}" not found in run ${jobCode}/${runSeq}`, 'node_run_not_found')
    return safeJsonParse<string[]>(row.logs_json, []).join('\n')
  }

  listActiveRuns(): RunSummary[] {
    const rows = this.db.all<RunRow>("SELECT * FROM runs WHERE status IN ('pending', 'running') ORDER BY created_at ASC")
    return rows.map((r) => this.summaryFromRow(r))
  }

  // --- plugin pin verification --------------------------------------------

  private verifyPins(definition: ReturnType<typeof normalizeForComparison>, pins: Record<string, PluginPin>): void {
    const usedTypes = new Set<string>()
    for (const n of definition.graph.nodes) usedTypes.add(n.typeCode)
    for (const h of definition.graph.hooks) usedTypes.add(h.typeCode)

    const actual = new Map<string, NodeProvider>()
    for (const typeCode of usedTypes) {
      const info = this.deps.nodes.getInfo(typeCode)
      if (!info) {
        const owner = Object.keys(pins).find((name) => this.deps.nodes.providerOf(typeCode)?.name === name)
        throw new AppError(409, 'plugin_unavailable', `Node type "${typeCode}" is not available: its provider plugin is disabled or not installed`, {
          typeCode,
          provider: owner ?? null,
          pins,
        })
      }
      if (!info.available) {
        throw new AppError(409, 'plugin_unavailable', `Node type "${typeCode}" is unavailable: ${info.error ?? 'unknown error'}`, {
          typeCode,
          pins,
        })
      }
      const provider = this.deps.nodes.providerOf(typeCode)
      if (provider) actual.set(provider.name, provider)
    }

    for (const [name, expected] of Object.entries(pins)) {
      const current = actual.get(name)
      if (!current) {
        throw new AppError(409, 'plugin_unavailable', `Provider "${name}" required by this revision (version ${expected.version}) is not active`, {
          provider: name,
          expected,
          actual: null,
        })
      }
      if (current.version !== expected.version || (expected.sha256 !== undefined && current.sha256 !== expected.sha256)) {
        throw new AppError(409, 'plugin_version_mismatch', `Provider "${name}" is active at ${current.version}${current.sha256 ? ` (${current.sha256.slice(0, 12)}…)` : ''} but this revision pins ${expected.version}${expected.sha256 ? ` (${expected.sha256.slice(0, 12)}…)` : ''}`, {
          provider: name,
          expected,
          actual: current.sha256 ? { version: current.version, sha256: current.sha256 } : { version: current.version },
        })
      }
    }
    for (const [name, provider] of actual) {
      const expected = pins[name]
      if (!expected) {
        throw new AppError(409, 'plugin_version_mismatch', `Provider "${name}" (version ${provider.version}) was not pinned by this revision`, {
          provider: name,
          expected: null,
          actual: provider.sha256 ? { version: provider.version, sha256: provider.sha256 } : { version: provider.version },
        })
      }
    }
  }

  /** Reuse prior node rows only when definition, plugin pins, host version and resource digest all match. */
  private canReusePriorRun(
    prior: RunRow,
    priorDefinition: ReturnType<typeof normalizeForComparison>,
    definition: ReturnType<typeof normalizeForComparison>,
    pins: Record<string, PluginPin>,
    resourcesDigest = '',
  ): boolean {
    if (stableStringify(priorDefinition) !== stableStringify(definition)) return false
    const priorPins = safeJsonParse<Record<string, PluginPin>>(prior.plugin_pins_json, {})
    if (stableStringify(priorPins) !== stableStringify(pins)) return false
    if ((prior.host_version ?? '') !== this.deps.hostVersion) return false
    if ((prior.resources_digest ?? '') !== (resourcesDigest ?? '')) return false
    return true
  }

  /** Determine the resource resolver and recorded provenance for a new run. Never falls back to draft/personal on missing snapshots. */
  private resolveRunResources(
    jobCode: string,
    mode: RunMode,
    revisionNo: number | null,
    revisionDigest: string,
    definition: ReturnType<typeof normalizeForComparison>,
  ): { jobAssets?: JobAssetsService; digest: string; from: RunResourcesFrom } {
    const jr = this.deps.jobResources
    if (!jr) return { digest: '', from: 'none' }
    if (mode === 'test') {
      jr.ensureDraftRoot(jobCode)
      return { jobAssets: jr.draftAssets(jobCode), digest: jr.draftDigest(jobCode), from: 'draft' }
    }
    if (revisionNo === null) throw new AppError(409, 'job_resource_missing', 'Real run has no selected revision for job resources (job_resource_missing)')
    const refs = collectJobAssetRefs(definition)
    if (revisionDigest === '') {
      if (refs.length > 0) {
        throw new AppError(409, 'job_resource_missing', `Revision ${revisionNo} of job "${jobCode}" references job resources but has no resource snapshot (job_resource_missing)`, { refs })
      }
      return { digest: '', from: 'none' }
    }
    try {
      jr.assertRevisionSnapshot(jobCode, revisionNo, true)
    } catch (err) {
      if (err instanceof AppError) throw err
      throw new AppError(409, 'job_resource_missing', `Resource snapshot for revision ${revisionNo} is missing (job_resource_missing)`)
    }
    return { jobAssets: jr.revisionAssets(jobCode, revisionNo), digest: revisionDigest, from: 'revision' }
  }

  /**
   * True when a parameter override changes a top-level param referenced by any node that would
   * be copied (not re-executed) from the prior run. We conservatively scan node config templates
   * for `${params.x}` / `${x}` references.
   */
  private overrideAffectsReusedNodes(
    jobCode: string,
    priorRunSeq: number,
    definition: ReturnType<typeof normalizeForComparison>,
    pendingKeys: ReadonlySet<string>,
    overrideKeys: readonly string[],
  ): boolean {
    if (overrideKeys.length === 0) return false
    const overrides = new Set(overrideKeys)
    const terminal = new Set<NodeStatus>(['success', 'failed', 'skipped', 'cancelled'])
    const priorRows = this.db.all<{ node_key: string; status: NodeStatus }>(
      'SELECT node_key, status FROM node_runs WHERE job_code = ? AND run_seq = ?',
      [jobCode, priorRunSeq],
    )
    for (const row of priorRows) {
      if (!terminal.has(row.status) || pendingKeys.has(row.node_key)) continue
      const spec = definition.graph.nodes.find((n) => n.nodeKey === row.node_key)
      if (!spec) continue
      const { refs } = scanTemplates(spec.config ?? {})
      for (const ref of refs) {
        if (ref === 'params') return true
        if (ref.startsWith('params.')) {
          const root = ref.split('.')[1]
          if (root && overrides.has(root)) return true
        } else {
          const root = ref.split('.')[0]
          if (root && overrides.has(root)) return true
        }
      }
    }
    return false
  }

  // --- run creation --------------------------------------------------------

  private insertRun(
    kind: 'start' | 'retry' | 'rerun',
    input: {
      jobCode: string
      mode: RunMode
      triggerType: RunTriggerType
      revisionNo: number | null
      definition: ReturnType<typeof normalizeForComparison>
      pins: Record<string, PluginPin>
      params: Record<string, unknown>
      reuseFrom?: { jobCode: string; runSeq: number }
      /** rerunFromNode: only these node keys run fresh; every other prior terminal node row is copied as-is. */
      rerunPendingKeys?: ReadonlySet<string>
      /** rerunFromNode provenance persisted on the new run (null/omitted for other runs). */
      rerunOf?: RerunOf
      subjobOrigin?: SubjobOrigin
      resourcesDigest?: string
      resourcesFrom?: RunResourcesFrom
    },
  ): { runSeq: number; detail: RunDetail } {
    const { jobCode, mode, triggerType, revisionNo, definition, pins, params, subjobOrigin } = input
    const resourcesDigest = input.resourcesDigest ?? ''
    const resourcesFrom = input.resourcesFrom ?? 'none'
    const tx = this.db.transaction(() => {
      const maxRow = this.db.get<{ m: number | null }>('SELECT MAX(run_seq) AS m FROM runs WHERE job_code = ?', [jobCode])
      const runSeq = Number(maxRow?.m ?? 0) + 1
      const now = nowIso()
      this.db.run(
        'INSERT INTO runs (job_code, run_seq, revision_no, mode, trigger_type, status, params_json, definition_json, plugin_pins_json, host_version, created_at, parent_job_code, parent_run_seq, parent_node_key, rerun_of_json, resources_digest, resources_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          jobCode,
          runSeq,
          revisionNo,
          mode,
          triggerType,
          'pending',
          JSON.stringify(params),
          JSON.stringify(definition),
          JSON.stringify(pins),
          this.deps.hostVersion,
          now,
          subjobOrigin?.jobCode ?? null,
          subjobOrigin?.runSeq ?? null,
          subjobOrigin?.nodeKey ?? null,
          input.rerunOf ? JSON.stringify(input.rerunOf) : null,
          resourcesDigest,
          resourcesFrom,
        ],
      )
      let priorNodes: Map<string, NodeRunRow> | undefined
      if (input.reuseFrom) {
        const rows = this.db.all<NodeRunRow>(
          'SELECT * FROM node_runs WHERE job_code = ? AND run_seq = ?',
          [input.reuseFrom.jobCode, input.reuseFrom.runSeq],
        )
        priorNodes = new Map(rows.map((r) => [r.node_key, r]))
      }
      definition.graph.nodes.forEach((spec, ordinal) => {
        const def = this.deps.nodes.get(spec.typeCode)
        const title = spec.title || def?.displayName || spec.typeCode
        const prior = priorNodes?.get(spec.nodeKey)
        const priorTerminal =
          prior !== undefined && ['success', 'failed', 'skipped', 'cancelled'].includes(prior.status)
        const rerunFresh = input.rerunPendingKeys !== undefined && input.rerunPendingKeys.has(spec.nodeKey)
        const copyPrior =
          prior !== undefined &&
          ((input.rerunPendingKeys !== undefined && !rerunFresh && priorTerminal) ||
            (input.rerunPendingKeys === undefined && prior.status === 'success'))
        if (copyPrior && prior) {
          this.db.run(
            'INSERT INTO node_runs (job_code, run_seq, node_key, ordinal, type_code, title, status, attempts, started_at, finished_at, duration_ms, output_json, error, logs_json, reused, reused_from_run_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              jobCode,
              runSeq,
              spec.nodeKey,
              ordinal,
              spec.typeCode,
              title,
              prior.status,
              Number(prior.attempts),
              prior.started_at,
              prior.finished_at,
              prior.duration_ms,
              prior.output_json,
              prior.error,
              prior.logs_json,
              1,
              input.reuseFrom?.runSeq ?? null,
            ],
          )
        } else {
          this.db.run(
            'INSERT INTO node_runs (job_code, run_seq, node_key, ordinal, type_code, title, status, attempts, logs_json, reused, reused_from_run_seq) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL)',
            [jobCode, runSeq, spec.nodeKey, ordinal, spec.typeCode, title, 'pending', '[]'],
          )
        }
      })
      return runSeq
    })
    const detail = this.getRun(jobCode, tx)!
    return { runSeq: tx, detail }
  }

  /** Execute another job synchronously for general.job_call / general.foreach; internal lineage guards cycles. */
  private async callSubjob(
    input: SubjobCallInput,
    parent: {
      parentKey: string
      parentJobCode: string
      parentRunSeq: number
      parentNodeKey: string
      parentMode: RunMode
      parentTriggerType: RunTriggerType
      parentActor: string | null
      parentUserId?: number
      signal: AbortSignal
      isActive: () => boolean
      lineage: SubjobLineage
      heldResources: Record<string, string>
    },
  ): Promise<SubjobCallResult> {
    const jobCode = typeof input?.jobCode === 'string' ? input.jobCode.trim() : ''
    if (jobCode === '') throw ERR.invalidRequest('job_code is required')
    if (input.params !== undefined && !isPlainObject(input.params)) throw ERR.invalidRequest('params must be an object')
    // The caller may be a node attempt that already timed out / was cancelled / settled (late call).
    // Reject before touching job state so no child run can be created after cancellation.
    if (!parent.isActive()) {
      throw new AppError(409, 'subjob_parent_inactive', `父节点尝试已结束（已取消、超时或完成），不能启动子作业 ${jobCode} (subjob_parent_inactive)`, { jobCode })
    }
    if (parent.signal.aborted) {
      throw new AppError(409, 'subjob_parent_aborted', `父节点已取消、超时或结束，未启动子作业 ${jobCode} (subjob_parent_aborted)`, { jobCode })
    }
    const lineage = parent.lineage
    const ancestors = [...lineage.ancestors, parent.parentJobCode]
    if (ancestors.includes(jobCode)) {
      throw new AppError(409, 'subjob_cycle', `Subjob cycle detected: ${ancestors.join(' -> ')} -> ${jobCode} (subjob_cycle)`, { jobCode, ancestors })
    }
    if (lineage.depth + 1 > 8) {
      throw new AppError(409, 'subjob_depth_exceeded', 'Subjob nesting depth exceeds 8 (subjob_depth_exceeded)', { jobCode })
    }
    const timeoutSeconds = typeof input.timeoutSeconds === 'number' && Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds > 0 ? input.timeoutSeconds : 300
    const origin: SubjobOrigin = { jobCode: parent.parentJobCode, runSeq: parent.parentRunSeq, nodeKey: parent.parentNodeKey }
    const child = await this.startRun({
      jobCode,
      mode: parent.parentMode,
      triggerType: parent.parentTriggerType,
      params: input.params ?? {},
      actor: parent.parentActor,
      signal: parent.signal,
      fromSubjob: true,
      subjobLineage: { depth: lineage.depth + 1, ancestors, heldResources: { ...parent.heldResources } },
      subjobOrigin: origin,
    })
    const startedAt = Date.now()
    const stopReasonForAbort = (): string => {
      const kind = (parent.signal.reason as AbortReason)?.kind
      if (kind === 'node_timeout' || kind === 'run_timeout') return 'parent_timeout'
      if (kind === 'attempt_settled') return 'parent_settled'
      return 'parent_cancelled'
    }
    for (;;) {
      if (parent.signal.aborted) {
        const stopError = await this.stopSubjobChild(jobCode, child.runSeq, stopReasonForAbort(), origin)
        throw new AppError(409, 'subjob_parent_aborted', `子作业 ${jobCode}/${child.runSeq} 已随父节点取消${stopError ? `（停止子作业失败：${stopError}）` : ''} (subjob_parent_aborted)`, {
          jobCode,
          runSeq: child.runSeq,
          stopError,
        })
      }
      const detail = this.getRun(jobCode, child.runSeq)
      const status = detail?.status
      if (isTerminalRunStatus(status)) {
        const outputs: Record<string, unknown> = {}
        for (const node of detail?.nodes ?? []) outputs[node.nodeKey] = node.output
        if (status !== 'success') {
          const code = `subjob_${status}`
          throw new AppError(409, code, `子作业 ${jobCode}/${child.runSeq} ${status}: ${detail?.error ?? 'no error detail'} (${code})`, {
            jobCode,
            runSeq: child.runSeq,
            status,
            childError: detail?.error ?? null,
          })
        }
        return { jobCode, runSeq: child.runSeq, status: 'success', outputs }
      }
      if (Date.now() - startedAt > timeoutSeconds * 1000) {
        const stopError = await this.stopSubjobChild(jobCode, child.runSeq, 'subjob_timeout', origin)
        throw new AppError(409, 'subjob_timeout', `子作业 ${jobCode}/${child.runSeq} 等待超时（${timeoutSeconds}s）${stopError ? `（停止子作业失败：${stopError}）` : ''} (subjob_timeout)`, {
          jobCode,
          runSeq: child.runSeq,
          timeoutSeconds,
          stopError,
        })
      }
      await waitForSubjobTick(50, parent.signal)
    }
  }

  /** Stop a child run on behalf of the runner (parent cancellation/timeout) with traceable audit. */
  private async stopSubjobChild(jobCode: string, runSeq: number, reason: string, origin: SubjobOrigin): Promise<string | null> {
    const row = this.getRunRow(jobCode, runSeq)
    if (!row || isTerminalRunStatus(row.status)) return null
    try {
      await this.stopRun(jobCode, runSeq, { actor: 'runner', reason, origin })
      return null
    } catch (err) {
      const latest = this.getRunRow(jobCode, runSeq)
      if (latest && isTerminalRunStatus(latest.status)) return null
      const message = errorMessage(err)
      this.deps.audit.record({
        actor: 'runner',
        action: 'run.stop_failed',
        target: `${jobCode}/${runSeq}`,
        details: {
          jobCode,
          runSeq,
          reason,
          error: message,
          code: err instanceof AppError ? err.code : 'subjob_stop_failed',
          ...this.parentDetails(origin),
        },
      })
      return message
    }
  }

  async startRun(input: {
    jobCode: string
    mode: RunMode
    triggerType: RunTriggerType
    params?: Record<string, unknown>
    actor?: string | null
    /** Internal: abort if the caller (a parent node attempt) stops waiting before the child is inserted. */
    signal?: AbortSignal
    fromSubjob?: boolean
    subjobLineage?: SubjobLineage
    subjobOrigin?: SubjobOrigin
  }): Promise<RunDetail> {
    this.assertOpen()
    const { jobCode, mode, triggerType } = input
    if (typeof jobCode !== 'string' || jobCode === '') throw ERR.invalidRequest('jobCode is required')
    if (mode !== 'test' && mode !== 'real') throw ERR.invalidRequest('mode must be "test" or "real"')
    if (input.params !== undefined && !isPlainObject(input.params)) throw ERR.invalidRequest('params must be an object')
    if (input.signal?.aborted) {
      throw new AppError(409, 'subjob_parent_aborted', `父节点已取消、超时或结束，未启动子作业 ${jobCode} (subjob_parent_aborted)`, { jobCode })
    }
    const jobRow = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [jobCode])
    if (!jobRow) throw ERR.notFound(`Job "${jobCode}" not found`, 'job_not_found')
    const draft = normalizeForComparison(safeJsonParse(jobRow.draft_json, {}))

    let definition = draft
    let revisionNo: number | null = null
    let pins: Record<string, PluginPin> = {}
    let effectiveUserId: number | undefined
    let revisionDigest = ''
    if (mode === 'test') {
      if (triggerType !== 'manual_test' && triggerType !== 'retry') {
        // allow callers to pass manual_test; other trigger types in test mode are unusual but harmless
      }
      // Test runs act as the initiating user (undefined for non-user actors → no execution identity).
      effectiveUserId = this.resolveUserId(input.actor)
      const validation = await this.deps.graph.validate(draft, { userId: effectiveUserId })
      if (input.signal?.aborted) {
        throw new AppError(409, 'subjob_parent_aborted', `父节点已取消、超时或结束，未启动子作业 ${jobCode} (subjob_parent_aborted)`, { jobCode })
      }
      if (!validation.ok) {
        throw new AppError(422, 'validation_failed', 'Job draft failed validation', { issues: validation.issues })
      }
    } else {
      const latest = this.db.get<RevisionRow>(
        'SELECT rev_no, definition_json, plugin_pins_json, host_version, created_by, resources_digest FROM job_revisions WHERE job_code = ? ORDER BY rev_no DESC LIMIT 1',
        [jobCode],
      )
      if (!latest) {
        throw new AppError(409, 'revision_missing', `Job "${jobCode}" has no published revision; publish it before running in ${triggerType} mode`)
      }
      this.checkHostVersion(latest.host_version, input.actor)
      const revisionDef = normalizeForComparison(safeJsonParse(latest.definition_json, {}))
      if (stableStringify(draft) !== stableStringify(revisionDef)) {
        throw new AppError(409, 'revision_dirty', 'The draft differs from the latest published revision; publish or rollback before running in real mode')
      }
      definition = revisionDef
      revisionNo = Number(latest.rev_no)
      revisionDigest = latest.resources_digest ?? ''
      pins = safeJsonParse<Record<string, PluginPin>>(latest.plugin_pins_json, {})
      this.verifyPins(definition, pins)
      // Real runs act as the revision publisher (`created_by`), regardless of which user/scheduler/webhook triggers them.
      effectiveUserId = this.resolveUserId(latest.created_by)
    }

    const preparedParams = prepareRunParams({
      defs: definition.variableDefs,
      defaultParams: definition.defaultParams,
      overrideParams: input.params ?? {},
      secrets: this.deps.secrets,
    })
    assertPreparedRunParams(preparedParams)
    if (input.signal?.aborted) {
      throw new AppError(409, 'subjob_parent_aborted', `父节点已取消、超时或结束，未启动子作业 ${jobCode} (subjob_parent_aborted)`, { jobCode })
    }
    const startNow = this.checkConcurrency(jobCode, definition, { fromSubjob: input.fromSubjob })
    const runResources = this.resolveRunResources(jobCode, mode, revisionNo, revisionDigest, definition)
    const { runSeq, detail } = this.insertRun('start', {
      jobCode,
      mode,
      triggerType,
      revisionNo,
      definition,
      pins,
      params: preparedParams.storedParams,
      subjobOrigin: input.subjobOrigin,
      resourcesDigest: runResources.digest,
      resourcesFrom: runResources.from,
    })
    const runKey = this.key(jobCode, runSeq)
    if (effectiveUserId !== undefined) this.runUserIds.set(runKey, effectiveUserId)
    else this.runUserIds.delete(runKey)
    if (runResources.jobAssets) this.runJobAssets.set(runKey, runResources.jobAssets)
    else this.runJobAssets.delete(runKey)
    this.runActors.set(runKey, input.actor ?? null)
    if (input.subjobLineage) this.subjobLineage.set(runKey, input.subjobLineage)
    if (input.subjobOrigin) this.subjobOrigin.set(runKey, input.subjobOrigin)
    const origin = input.subjobOrigin
    this.deps.audit.record({
      actor: input.actor ?? null,
      action: 'run.start',
      target: `${jobCode}/${runSeq}`,
      details: {
        jobCode,
        runSeq,
        mode,
        triggerType,
        revisionNo,
        params: maskSecretParams(definition.variableDefs, preparedParams.storedParams),
        ...this.parentDetails(origin),
      },
    })
    this.publishRunUpdated(jobCode, runSeq)
    if (startNow) this.launch(jobCode, runSeq)
    else this.publishRunUpdated(jobCode, runSeq)
    return this.getRun(jobCode, runSeq)!
  }

  /** Real runs require the same host major version as the revision; minor/patch differences are recorded only. */
  private checkHostVersion(revisionHostVersion: string, actor?: string | null): void {
    const recorded = revisionHostVersion || ''
    if (!recorded || recorded === this.deps.hostVersion) return
    const rev = parseSemver(recorded)
    const host = parseSemver(this.deps.hostVersion)
    if (rev && host && rev.major !== host.major) {
      throw new AppError(409, 'host_version_mismatch', `Revision was published on EPScheduler ${recorded} (major ${rev.major}); this host is ${this.deps.hostVersion} (major ${host.major}). Republish the job on this host.`, {
        revisionHostVersion: recorded,
        hostVersion: this.deps.hostVersion,
      })
    }
    this.deps.audit.record({
      actor: actor ?? null,
      action: 'run.host_version_notice',
      target: 'host',
      details: { revisionHostVersion: recorded, hostVersion: this.deps.hostVersion },
    })
  }

  private checkConcurrency(
    jobCode: string,
    definition: ReturnType<typeof normalizeForComparison>,
    options: { fromSubjob?: boolean } = {},
  ): boolean {
    const c = definition.concurrency
    const active = Number(
      this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM runs WHERE job_code = ? AND status = 'running'", [jobCode])?.c ?? 0,
    )
    const queued = Number(
      this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM runs WHERE job_code = ? AND status = 'pending'", [jobCode])?.c ?? 0,
    )
    if (c.policy === 'allow') return true
    if (active + queued === 0) return true
    if (c.policy === 'skip') {
      throw new AppError(409, 'job_busy', `Job "${jobCode}" already has an active or queued run (concurrency policy: skip)`)
    }
    // queue
    // A synchronous subjob call must never sit in the queue: the caller node (and its parent run)
    // blocks until the child finishes, so queued children can deadlock mutually (A<->B) until timeout.
    if (options.fromSubjob) {
      throw new AppError(409, 'subjob_target_busy', `Job "${jobCode}" already has an active or queued run; synchronous subjob calls do not queue (subjob_target_busy)`, { jobCode })
    }
    if (queued >= c.queueLimit) {
      throw new AppError(409, 'queue_full', `Job "${jobCode}" queue is full (queueLimit: ${c.queueLimit})`)
    }
    return false
  }

  // --- execution -----------------------------------------------------------

  private launch(jobCode: string, runSeq: number): void {
    const key = this.key(jobCode, runSeq)
    if (this.active.has(key)) return
    const abort = new AbortController()
    const done = this.executeRun(jobCode, runSeq, abort).catch((err) => {
      // executeRun has its own error handling; this is a last-resort guard.
      try {
        this.failRunUnexpected(jobCode, runSeq, errorMessage(err))
      } catch {
        /* ignore */
      }
    })
    this.active.set(key, { abort, done })
  }

  private failRunUnexpected(jobCode: string, runSeq: number, message: string): void {
    const now = nowIso()
    this.db.run(
      "UPDATE node_runs SET status = 'cancelled', error = ?, finished_at = COALESCE(finished_at, ?) WHERE job_code = ? AND run_seq = ? AND status IN ('pending', 'running')",
      [`Run failed unexpectedly: ${message}`, now, jobCode, runSeq],
    )
    this.db.run("UPDATE runs SET status = 'failed', error = ?, finished_at = ?, duration_ms = COALESCE(duration_ms, 0) WHERE job_code = ? AND run_seq = ? AND status IN ('pending', 'running')", [
      `Run failed unexpectedly: ${message}`,
      now,
      jobCode,
      runSeq,
    ])
    this.publishRunUpdated(jobCode, runSeq)
    this.cleanupRunState(this.key(jobCode, runSeq))
    const entry = this.active.get(this.key(jobCode, runSeq))
    if (entry) {
      this.active.delete(this.key(jobCode, runSeq))
      this.promoteNext(jobCode)
    }
  }

  private promoteNext(jobCode: string): void {
    // One active run per job for queued/skip policies; allow-policy runs are never left pending.
    const alreadyRunning = this.db.get<{ run_seq: number }>(
      "SELECT run_seq FROM runs WHERE job_code = ? AND status = 'running' LIMIT 1",
      [jobCode],
    )
    if (alreadyRunning) return
    const next = this.db.get<{ run_seq: number }>(
      "SELECT run_seq FROM runs WHERE job_code = ? AND status = 'pending' ORDER BY run_seq ASC LIMIT 1",
      [jobCode],
    )
    if (next) this.launch(jobCode, Number(next.run_seq))
  }

  private buildBuiltins(run: RunRow, definition: ReturnType<typeof normalizeForComparison>, now: Date): Record<string, unknown> {
    const scheduleTz = definition.schedules[0]?.timezone ?? definition.schedule?.timezone
    const tz = isValidTimezone(scheduleTz) ? scheduleTz : 'UTC'
    return {
      ...builtinDateVars(now, tz),
      now: now.toISOString(),
      ts: now.getTime(),
      job_code: run.job_code,
      run_seq: Number(run.run_seq),
      trigger_type: run.trigger_type,
      run: {
        jobCode: run.job_code,
        runSeq: Number(run.run_seq),
        mode: run.mode,
        triggerType: run.trigger_type,
      },
    }
  }

  private async executeRun(jobCode: string, runSeq: number, abort: AbortController): Promise<void> {
    const key = this.key(jobCode, runSeq)
    const effectiveUserId = this.runUserIds.get(key)
    const runActor = this.runActors.get(key) ?? null
    const runJobAssets = this.runJobAssets.get(key)
    const runLineage: SubjobLineage = this.subjobLineage.get(key) ?? { depth: 0, ancestors: [], heldResources: {} }
    const inheritedHolds = new Map<string, string>(Object.entries(runLineage.heldResources))
    const runOrigin = this.subjobOrigin.get(key)
    const runRow = this.getRunRow(jobCode, runSeq)
    if (!runRow || runRow.status !== 'pending') {
      this.active.delete(key)
      this.cleanupRunState(key)
      return
    }
    const definition = normalizeForComparison(safeJsonParse(runRow.definition_json, {}))
    const storedParams = safeJsonParse<Record<string, unknown>>(runRow.params_json, {})
    // Persisted params only carry `secret://<ref>` markers; resolve actual values for execution.
    const params = resolveExecutionParams(definition.variableDefs, storedParams, this.deps.secrets)
    const logSecrets = secretLogValues(definition.variableDefs, params)
    const startedMs = Date.now()
    this.db.run("UPDATE runs SET status = 'running', started_at = ?, error = NULL WHERE job_code = ? AND run_seq = ?", [
      new Date(startedMs).toISOString(),
      jobCode,
      runSeq,
    ])
    this.publishRunUpdated(jobCode, runSeq)
    const mode: RunMode = runRow.mode
    const nodesByKey = new Map<string, NodeSpec>(definition.graph.nodes.map((n) => [n.nodeKey, n]))
    const nodeKeys = new Set<string>(nodesByKey.keys())
    const incoming = new Map<string, EdgeSpec[]>()
    for (const k of nodeKeys) incoming.set(k, [])
    for (const e of definition.graph.edges) {
      if (incoming.has(e.toNodeKey) && nodesByKey.has(e.fromNodeKey)) incoming.get(e.toNodeKey)!.push(e)
    }
    const ancestors = computeAncestors(definition.graph.nodes, definition.graph.edges)
    const builtins = this.buildBuiltins(runRow, definition, new Date(startedMs))
    const buildRunInfo = (source: NodeRunInfo['source'], outcome?: NodeRunOutcome): NodeRunInfo => ({
      jobCode,
      jobName: definition.name,
      runSeq,
      mode,
      triggerType: runRow.trigger_type,
      source,
      ...(outcome ? { outcome } : {}),
    })
    const runAbort = abort.signal
    let runTimeoutFired = false
    let jobTimer: NodeJS.Timeout | undefined
    if (definition.runTimeoutSeconds > 0) {
      jobTimer = setTimeout(() => {
        runTimeoutFired = true
        abort.abort({ kind: 'run_timeout', timeoutSeconds: definition.runTimeoutSeconds })
      }, definition.runTimeoutSeconds * 1000)
      jobTimer.unref?.()
    }

    const maxParallel = definition.concurrency.maxParallelNodes > 0 ? definition.concurrency.maxParallelNodes : Infinity
    const semaphore = new Semaphore(maxParallel)
    const states = new Map<string, NodeState>()
    const existingRows = this.db.all<NodeRunRow>('SELECT * FROM node_runs WHERE job_code = ? AND run_seq = ? ORDER BY ordinal ASC', [jobCode, runSeq])
    for (const row of existingRows) {
      const nr = this.nodeRunFromRow(row)
      states.set(nr.nodeKey, {
        nodeKey: nr.nodeKey,
        typeCode: nr.typeCode,
        title: nr.title,
        status: nr.status,
        attempts: nr.attempts,
        startedAt: nr.startedAt,
        finishedAt: nr.finishedAt,
        durationMs: nr.durationMs,
        output: nr.output,
        error: nr.error,
        logs: nr.logs,
        startedMs: nr.startedAt ? Date.parse(nr.startedAt) : null,
      })
    }

    const persistNode = (state: NodeState): void => {
      this.db.run(
        'UPDATE node_runs SET title = ?, type_code = ?, status = ?, attempts = ?, started_at = ?, finished_at = ?, duration_ms = ?, output_json = ?, error = ?, logs_json = ? WHERE job_code = ? AND run_seq = ? AND node_key = ?',
        [
          state.title,
          state.typeCode,
          state.status,
          state.attempts,
          state.startedAt,
          state.finishedAt,
          state.durationMs,
          outputToJson(state.output),
          state.error,
          JSON.stringify(state.logs),
          jobCode,
          runSeq,
          state.nodeKey,
        ],
      )
    }

    const emitNode = (state: NodeState): void => {
      this.deps.events.publish('node.updated', {
        jobCode,
        runSeq,
        nodeKey: state.nodeKey,
        typeCode: state.typeCode,
        title: state.title,
        status: state.status,
        attempts: state.attempts,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt,
        durationMs: state.durationMs,
        output: state.output,
        error: state.error,
        logs: state.logs,
      })
    }

    const appendLog = (state: NodeState, line: string): void => {
      const masked = logSecrets.length > 0 ? maskSecretsInText(line, logSecrets) : line
      const text = masked.length > 8000 ? `${masked.slice(0, 8000)}…` : masked
      state.logs.push(text)
      if (state.logs.length > this.logLineLimit) state.logs.splice(0, state.logs.length - this.logLineLimit)
      this.db.run('UPDATE node_runs SET logs_json = ? WHERE job_code = ? AND run_seq = ? AND node_key = ?', [
        JSON.stringify(state.logs),
        jobCode,
        runSeq,
        state.nodeKey,
      ])
      this.deps.events.publish('log', { jobCode, runSeq, nodeKey: state.nodeKey, line: text })
    }

    const makeLogger = (state: NodeState): NodeLogger => ({
      debug: (m: string) => appendLog(state, `[debug] ${m}`),
      info: (m: string) => appendLog(state, `[info] ${m}`),
      warn: (m: string) => appendLog(state, `[warn] ${m}`),
      error: (m: string) => appendLog(state, `[error] ${m}`),
      log: (line: string) => appendLog(state, String(line)),
    })

    const finishNode = (
      state: NodeState,
      status: NodeStatus,
      opts: { output?: unknown; error?: string | null; durationMs?: number } = {},
    ): void => {
      state.status = status
      state.output = opts.output !== undefined ? opts.output : state.output
      state.error = opts.error ?? null
      state.finishedAt = nowIso()
      state.durationMs = opts.durationMs ?? (state.startedMs !== null ? Math.max(0, Date.now() - state.startedMs) : 0)
      persistNode(state)
      emitNode(state)
    }

    const ancestorOutputs = (nodeKey: string): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const ancestor of ancestors.get(nodeKey) ?? []) {
        const st = states.get(ancestor)
        if (st && st.status === 'success') out[ancestor] = st.output
      }
      return out
    }

    const makeScope = (nodeKey: string): VariableScope => ({
      params,
      builtins,
      nodes: ancestorOutputs(nodeKey),
      nodeKeys,
      runtime: true,
    })

    const makeFlatVariables = (scope: VariableScope): Record<string, unknown> => ({
      ...builtins,
      ...params,
      params,
      run: builtins.run,
      ...scope.nodes,
    })

    const makeNodeContext = (
      state: NodeState,
      spec: NodeSpec,
      scope: VariableScope,
      config: Record<string, unknown>,
      attempt: number,
      signal: AbortSignal,
      logger: NodeLogger,
      heldResources: Record<string, string>,
      attemptActive: { active: boolean },
    ): NodeExecutionContext => {
      const variables = makeFlatVariables(scope)
      const info = this.deps.nodes.getInfo(spec.typeCode)
      const resolveVariable = (ref: string): unknown => {
        const r = getVariable(scope, ref)
        if (!r.found) throw new Error(`Unresolved variable "${ref}"`)
        return r.value
      }
      const interpolate = (template: string): string => {
        try {
          return stringifyValue(resolveTemplateString(template, scope))
        } catch (err) {
          throw new Error(errorMessage(err))
        }
      }
      return {
        config,
        params,
        variables,
        resolveVariable,
        interpolate,
        mode,
        jobCode,
        runSeq,
        nodeKey: spec.nodeKey,
        attempt,
        signal,
        logger,
        secrets: this.secretReader,
        process: this.deps.process,
        assets: this.deps.assets,
        userAssets: this.userAssetsFor(effectiveUserId),
        ...(runJobAssets ? { jobAssets: runJobAssets } : {}),
        userId: effectiveUserId,
        upstream: scope.nodes,
        runInfo: buildRunInfo({
          kind: 'node',
          nodeKey: spec.nodeKey,
          title: spec.title || info?.displayName || spec.nodeKey,
          typeCode: spec.typeCode,
        }),
        subjobs: {
          call: (subInput: SubjobCallInput): Promise<SubjobCallResult> => this.callSubjob(subInput, {
            parentKey: this.key(jobCode, runSeq),
            parentJobCode: jobCode,
            parentRunSeq: runSeq,
            parentNodeKey: spec.nodeKey,
            parentMode: mode,
            parentTriggerType: runRow.trigger_type,
            parentActor: runActor,
            parentUserId: effectiveUserId,
            signal: signal,
            isActive: () => attemptActive.active,
            lineage: runLineage,
            heldResources,
          }),
        },
      }
    }

    const executeNode = async (spec: NodeSpec, heldResources: Record<string, string>): Promise<void> => {
      const state = states.get(spec.nodeKey)!
      // Reused/preserved from an earlier run (success output, or a terminal failure/skip kept by rerun scope).
      if (state.status === 'success' || state.status === 'failed' || state.status === 'skipped' || state.status === 'cancelled') return
      const def = this.deps.nodes.get(spec.typeCode)
      if (!def) {
        appendLog(state, `[runner] node type "${spec.typeCode}" is not registered`)
        finishNode(state, 'failed', { error: `Node type "${spec.typeCode}" is not registered` })
        return
      }
      const typeInfo = this.deps.nodes.getInfo(spec.typeCode)
      if (!typeInfo || !typeInfo.scopes.includes('flow')) {
        const message = `Node type "${spec.typeCode}" is not allowed in the flow`
        appendLog(state, `[runner] ${message}`)
        finishNode(state, 'failed', { error: message })
        return
      }
      if (def.displayName && (!spec.title || spec.title === spec.typeCode)) state.title = spec.title || def.displayName
      const maxAttempts = 1 + Math.max(0, spec.retryOverride ?? definition.retryNum ?? 0)
      const fixedIntervalMs = spec.retryIntervalSeconds === null || spec.retryIntervalSeconds === undefined ? null : spec.retryIntervalSeconds * 1000
      const timeoutSeconds = spec.timeoutOverride ?? definition.nodeTimeoutSeconds ?? 0
      const nodeTimeoutMs = timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0
      state.startedAt = state.startedAt ?? nowIso()
      state.startedMs = state.startedMs ?? Date.now()
      state.status = 'running'
      state.error = null
      persistNode(state)
      emitNode(state)
      let lastError = ''

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (runAbort.aborted) {
          const reason = runAbort.reason as AbortReason
          if (reason?.kind === 'run_timeout') {
            appendLog(state, `[runner] run timed out after ${definition.runTimeoutSeconds}s`)
            finishNode(state, 'cancelled', { error: `Run timed out after ${definition.runTimeoutSeconds}s` })
          } else {
            appendLog(state, `[runner] run cancelled`)
            finishNode(state, 'cancelled', { error: cancelErrorMessage(reason) })
          }
          return
        }
        state.attempts = attempt
        state.status = 'running'
        state.error = null
        persistNode(state)
        emitNode(state)
        appendLog(state, `[runner] node "${spec.nodeKey}" attempt ${attempt}/${maxAttempts} started`)
        const attemptAbort = new AbortController()
        const attemptActive = { active: true }
        const endAttempt = () => {
          if (!attemptActive.active) return
          attemptActive.active = false
          if (!attemptAbort.signal.aborted) attemptAbort.abort({ kind: 'attempt_settled' })
        }
        const onRunAbort = () => attemptAbort.abort(runAbort.reason)
        if (runAbort.aborted) onRunAbort()
        else runAbort.addEventListener('abort', onRunAbort, { once: true })
        let nodeTimedOut = false
        const timeoutTimer =
          nodeTimeoutMs > 0
            ? setTimeout(() => {
                nodeTimedOut = true
                attemptAbort.abort({ kind: 'node_timeout', timeoutSeconds })
              }, nodeTimeoutMs)
            : undefined
        timeoutTimer?.unref?.()
        try {
          const scope = makeScope(spec.nodeKey)
          const config = resolveTemplates(spec.config ?? {}, scope) as Record<string, unknown>
          const logger = makeLogger(state)
          const ctx = makeNodeContext(state, spec, scope, config, attempt, attemptAbort.signal, logger, heldResources, attemptActive)
          const input = {
            config,
            params,
            variables: ctx.variables,
            resolveVariable: ctx.resolveVariable,
            interpolate: ctx.interpolate,
            mode,
          }
          let output: unknown
          if (mode === 'test' && def.sideEffects && def.runInTestMode !== true) {
            if (typeof def.dryRun === 'function') {
              const result = (await raceWithAbort(
                Promise.resolve().then(() => def.dryRun!(config, ctx)),
                attemptAbort.signal,
              )) as DryRunResult | undefined
              if (!result || typeof result !== 'object') throw new Error('dryRun() must return a DryRunResult object')
              if (Array.isArray(result.logs)) for (const line of result.logs) appendLog(state, String(line))
              if (typeof result.message === 'string' && result.message) appendLog(state, `[dry-run] ${result.message}`)
              if (result.ok === false) throw new Error(result.message || 'dry run reported failure (ok: false)')
              output = result.output !== undefined ? result.output : result.preview !== undefined ? result.preview : { dryRun: true }
            } else {
              appendLog(state, `[runner] side-effecting node skipped in test mode (no dryRun provided)`)
              finishNode(state, 'skipped', { error: null })
              return
            }
          } else {
            if (typeof def.execute !== 'function') throw new Error(`Node type "${spec.typeCode}" does not implement execute()`)
            output = await raceWithAbort(
              Promise.resolve().then(() => def.execute!(input as never, ctx)),
              attemptAbort.signal,
            )
          }
          const normalized = normalizeOutput(output)
          if (attemptAbort.signal.aborted && runAbort.aborted) {
            // The node finished at the same moment the run was aborted; classify as cancelled.
            continue
          }
          state.output = normalized
          appendLog(state, `[runner] node "${spec.nodeKey}" succeeded in ${Math.max(0, Date.now() - (state.startedMs ?? Date.now()))}ms`)
          finishNode(state, 'success', { output: normalized, error: null })
          return
        } catch (err) {
          endAttempt()
          if (runAbort.aborted) {
            const reason = runAbort.reason as AbortReason
            if (reason?.kind === 'run_timeout') {
              appendLog(state, `[runner] run timed out after ${definition.runTimeoutSeconds}s`)
              finishNode(state, 'cancelled', { error: `Run timed out after ${definition.runTimeoutSeconds}s` })
            } else {
              appendLog(state, `[runner] run cancelled`)
              finishNode(state, 'cancelled', { error: cancelErrorMessage(reason) })
            }
            return
          }
          if (nodeTimedOut) {
            lastError = `Node "${spec.nodeKey}" timed out after ${timeoutSeconds}s`
          } else {
            lastError = errorMessage(err)
          }
          if (attempt < maxAttempts) {
            const waitMs = fixedIntervalMs !== null ? fixedIntervalMs : Math.min(30, Math.pow(2, attempt - 1)) * 1000
            appendLog(state, `[runner] attempt ${attempt} failed: ${lastError}; retrying in ${waitMs}ms`)
            state.error = lastError
            persistNode(state)
            emitNode(state)
            try {
              await delayWithAbort(waitMs, runAbort)
            } catch {
              const reason = runAbort.reason as AbortReason
              if (reason?.kind === 'run_timeout') {
                appendLog(state, `[runner] run timed out after ${definition.runTimeoutSeconds}s`)
                finishNode(state, 'cancelled', { error: `Run timed out after ${definition.runTimeoutSeconds}s` })
              } else {
                appendLog(state, `[runner] run cancelled`)
                finishNode(state, 'cancelled', { error: cancelErrorMessage(reason) })
              }
              return
            }
          } else {
            appendLog(state, `[runner] node "${spec.nodeKey}" failed after ${attempt} attempt(s): ${lastError}`)
            finishNode(state, 'failed', { error: lastError })
            return
          }
        } finally {
          endAttempt()
          if (timeoutTimer) clearTimeout(timeoutTimer)
          runAbort.removeEventListener('abort', onRunAbort)
        }
      }
      // Should not reach here; mark failed defensively.
      finishNode(state, 'failed', { error: lastError || 'Node failed' })
    }

    const runNode = async (spec: NodeSpec): Promise<void> => {
      const state = states.get(spec.nodeKey)!
      if (state.status === 'success' || state.status === 'failed' || state.status === 'skipped' || state.status === 'cancelled') return
      const edges = incoming.get(spec.nodeKey) ?? []
      await Promise.all(
        edges.map(async (e) => {
          await nodePromises.get(e.fromNodeKey)
        }),
      )
      if ((state.status as NodeStatus) === 'success') return
      if (runAbort.aborted) {
        const reason = runAbort.reason as AbortReason
        if (reason?.kind === 'run_timeout') {
          appendLog(state, `[runner] run timed out after ${definition.runTimeoutSeconds}s`)
          finishNode(state, 'cancelled', { error: `Run timed out after ${definition.runTimeoutSeconds}s` })
        } else {
          appendLog(state, `[runner] run cancelled`)
          finishNode(state, 'cancelled', { error: cancelErrorMessage(reason) })
        }
        return
      }
      for (const e of edges) {
        const src = states.get(e.fromNodeKey)!
        if (src.status !== 'success') {
          const reason =
            src.status === 'failed'
              ? `upstream node "${src.nodeKey}" failed`
              : src.status === 'cancelled'
                ? `upstream node "${src.nodeKey}" was cancelled`
                : src.status === 'skipped'
                  ? `upstream node "${src.nodeKey}" was skipped`
                  : `upstream node "${src.nodeKey}" did not complete`
          appendLog(state, `[runner] node skipped: ${reason}`)
          finishNode(state, 'skipped', { error: `Skipped: ${reason}` })
          return
        }
        if (e.condition !== null && e.condition !== undefined && e.condition.trim() !== '') {
          const scope = makeScope(spec.nodeKey)
          const ev = evaluateEdgeCondition(e.condition, { ...scope, sourceOutput: src.output })
          if (!ev.ok) {
            appendLog(state, `[runner] edge condition not met (${e.fromNodeKey} -> ${spec.nodeKey})${ev.error ? `: ${ev.error}` : ''}`)
            finishNode(state, 'skipped', { error: `Edge condition not met (${e.fromNodeKey} -> ${spec.nodeKey})${ev.error ? `: ${ev.error}` : ''}` })
            return
          }
        }
      }
      let releaseSlot: (() => void) | null = null
      let releaseResources: (() => void) | null = null
      try {
        try {
          releaseSlot = await semaphore.acquire(runAbort)
        } catch {
          const reason = runAbort.reason as AbortReason
          if (reason?.kind === 'run_timeout') {
            finishNode(state, 'cancelled', { error: `Run timed out after ${definition.runTimeoutSeconds}s` })
          } else {
            finishNode(state, 'cancelled', { error: cancelErrorMessage(reason) })
          }
          return
        }
        if (runAbort.aborted) {
          const reason = runAbort.reason as AbortReason
          finishNode(state, 'cancelled', { error: reason?.kind === 'run_timeout' ? `Run timed out after ${definition.runTimeoutSeconds}s` : cancelErrorMessage(reason) })
          return
        }
        const resourceKeys = Object.entries(spec.resource ?? {})
          .filter(([, v]) => typeof v === 'string' && v !== '')
          .map(([k, v]) => `${k}:${v}`)
          .sort()
        let heldForChildren = runLineage.heldResources
        if (resourceKeys.length > 0) {
          try {
            const acquired = await this.resources.acquire(resourceKeys, runAbort, inheritedHolds)
            releaseResources = acquired.release
            heldForChildren = { ...runLineage.heldResources, ...Object.fromEntries(acquired.holds) }
          } catch {
            const reason = runAbort.reason as AbortReason
            finishNode(state, 'cancelled', { error: reason?.kind === 'run_timeout' ? `Run timed out after ${definition.runTimeoutSeconds}s` : cancelErrorMessage(reason) })
            return
          }
        }
        await executeNode(spec, heldForChildren)
      } finally {
        releaseResources?.()
        releaseSlot?.()
      }
    }

    // Deferred promises for every node are registered BEFORE any node starts so that a node may
    // await an upstream that appears later in `graph.nodes` (validation only rejects cycles, it
    // does not require a topological array order).
    const nodePromises = new Map<string, Promise<void>>()
    const resolveNode = new Map<string, () => void>()
    for (const spec of definition.graph.nodes) {
      let resolveFn!: () => void
      nodePromises.set(
        spec.nodeKey,
        new Promise<void>((resolve) => {
          resolveFn = resolve
        }),
      )
      resolveNode.set(spec.nodeKey, resolveFn)
    }
    for (const spec of definition.graph.nodes) {
      void runNode(spec)
        .catch((err) => {
          const state = states.get(spec.nodeKey)
          if (state && state.status !== 'success' && state.status !== 'failed' && state.status !== 'skipped' && state.status !== 'cancelled') {
            appendLog(state, `[runner] internal error: ${errorMessage(err)}`)
            finishNode(state, 'failed', { error: errorMessage(err) })
          }
        })
        .finally(() => {
          resolveNode.get(spec.nodeKey)?.()
        })
    }

    let finalStatus: RunStatus = 'failed'
    let finalError: string | null = null
    try {
      await Promise.all([...nodePromises.values()])
      const abortReason = runAbort.aborted ? (runAbort.reason as AbortReason) : undefined
      if (abortReason?.kind === 'cancel' || abortReason?.kind === 'shutdown') {
        finalStatus = 'cancelled'
        finalError = cancelErrorMessage(abortReason)
      } else if (runTimeoutFired) {
        finalStatus = 'failed'
        finalError = `Run timed out after ${definition.runTimeoutSeconds}s`
      } else {
        const failedNodes = [...states.values()].filter((n) => n.status === 'failed')
        if (failedNodes.length > 0) {
          finalStatus = 'failed'
          finalError = failedNodes.map((n) => `Node "${n.nodeKey}" failed: ${n.error ?? 'unknown error'}`).join('; ')
        } else {
          finalStatus = 'success'
        }
      }

      // Real runs trigger all hooks. Test runs only trigger hooks whose node opts into test execution.
      const hookErrors: string[] = []
      if (!(runAbort.aborted && ((runAbort.reason as AbortReason)?.kind === 'cancel' || (runAbort.reason as AbortReason)?.kind === 'shutdown'))) {
        const event = finalStatus === 'success' ? 'on_success' : finalStatus === 'failed' ? 'on_failure' : null
        if (event) {
          const hooks = definition.graph.hooks.filter((h) => h.event === event)
          for (let i = 0; i < hooks.length; i++) {
            const hook = hooks[i]!
            const hookKey = `hook:${i}`
            const hookDef = this.deps.nodes.get(hook.typeCode)
            if (mode === 'test' && hookDef?.runInTestMode !== true) continue
            const hookInfo = hookDef ? this.deps.nodes.getInfo(hook.typeCode) : undefined
            if (!hookDef || typeof hookDef.execute !== 'function') {
              hookErrors.push(`Hook ${event} "${hook.typeCode}" failed: node type is not available`)
              continue
            }
            if (!hookInfo || !hookInfo.scopes.includes('hook')) {
              hookErrors.push(`Hook ${event} "${hook.typeCode}" failed: node type is not allowed in hooks`)
              continue
            }
            const allOutputs: Record<string, unknown> = {}
            for (const [k, st] of states) if (st.status === 'success') allOutputs[k] = st.output
            const hookScope: VariableScope = { params, builtins, nodes: allOutputs, nodeKeys, runtime: true }
            const outcome: NodeRunOutcome = {
              status: finalStatus === 'success' ? 'success' : 'failed',
              failedNodes: [...states.values()]
                .filter((st) => st.status === 'failed')
                .map((st) => ({ nodeKey: st.nodeKey, title: st.title })),
            }
            const hookSource: NodeRunInfo['source'] = {
              kind: 'hook',
              event,
              title: hook.title || hookDef.displayName || hook.typeCode,
              typeCode: hook.typeCode,
            }
            const hookState: NodeState = {
              nodeKey: hookKey,
              typeCode: hook.typeCode,
              title: hook.title || hookDef.displayName || hook.typeCode,
              status: 'running',
              attempts: 1,
              startedAt: nowIso(),
              finishedAt: null,
              durationMs: null,
              output: null,
              error: null,
              logs: [],
              startedMs: Date.now(),
            }
            const hookAppend = (line: string): void => {
              const masked = logSecrets.length > 0 ? maskSecretsInText(line, logSecrets) : line
              const text = masked.length > 8000 ? `${masked.slice(0, 8000)}…` : masked
              hookState.logs.push(text)
              this.deps.events.publish('log', { jobCode, runSeq, nodeKey: hookKey, line: text })
            }
            const hookLogger: NodeLogger = {
              debug: (m) => hookAppend(`[debug] ${m}`),
              info: (m) => hookAppend(`[info] ${m}`),
              warn: (m) => hookAppend(`[warn] ${m}`),
              error: (m) => hookAppend(`[error] ${m}`),
              log: (line) => hookAppend(String(line)),
            }
            const hookTimeoutSeconds = definition.nodeTimeoutSeconds > 0 ? definition.nodeTimeoutSeconds : 0
            const hookAbort = new AbortController()
            const hookActive = { active: true }
            const endHook = () => {
              if (!hookActive.active) return
              hookActive.active = false
              if (!hookAbort.signal.aborted) hookAbort.abort({ kind: 'attempt_settled' })
            }
            let hookTimer: NodeJS.Timeout | undefined
            if (hookTimeoutSeconds > 0) {
              hookTimer = setTimeout(() => hookAbort.abort({ kind: 'node_timeout', timeoutSeconds: hookTimeoutSeconds }), hookTimeoutSeconds * 1000)
              hookTimer.unref?.()
            }
            // User cancellation / shutdown aborts hooks too; a run-timeout still lets on_failure hooks run.
            const onRunAbortForHook = () => {
              const kind = (runAbort.reason as AbortReason)?.kind
              if (kind === 'cancel' || kind === 'shutdown') hookAbort.abort(runAbort.reason)
            }
            if (runAbort.aborted) onRunAbortForHook()
            else runAbort.addEventListener('abort', onRunAbortForHook, { once: true })
            try {
              const config = resolveTemplates(hook.config ?? {}, hookScope) as Record<string, unknown>
              const hctx: NodeExecutionContext = {
                config,
                params,
                variables: { ...builtins, ...params, params, run: builtins.run, ...allOutputs },
                resolveVariable: (ref) => {
                  const r = getVariable(hookScope, ref)
                  if (!r.found) throw new Error(`Unresolved variable "${ref}"`)
                  return r.value
                },
                interpolate: (t) => stringifyValue(resolveTemplateString(t, hookScope)),
                mode,
                jobCode,
                runSeq,
                nodeKey: hookKey,
                attempt: 1,
                signal: hookAbort.signal,
                logger: hookLogger,
                secrets: this.secretReader,
                process: this.deps.process,
                assets: this.deps.assets,
                userAssets: this.userAssetsFor(effectiveUserId),
                ...(runJobAssets ? { jobAssets: runJobAssets } : {}),
                userId: effectiveUserId,
                upstream: allOutputs,
                runInfo: buildRunInfo(hookSource, outcome),
                subjobs: {
                  call: (subInput: SubjobCallInput): Promise<SubjobCallResult> => this.callSubjob(subInput, {
                    parentKey: key,
                    parentJobCode: jobCode,
                    parentRunSeq: runSeq,
                    parentNodeKey: hookKey,
                    parentMode: mode,
                    parentTriggerType: runRow.trigger_type,
                    parentActor: runActor,
                    parentUserId: effectiveUserId,
                    signal: hookAbort.signal,
                    isActive: () => hookActive.active,
                    lineage: runLineage,
                    heldResources: runLineage.heldResources,
                  }),
                },
              }
              await raceWithAbort(
                Promise.resolve().then(() =>
                  hookDef.execute!(
                    {
                      config,
                      params,
                      variables: hctx.variables,
                      resolveVariable: hctx.resolveVariable,
                      interpolate: hctx.interpolate,
                      mode,
                    },
                    hctx,
                  ),
                ),
                hookAbort.signal,
              )
              this.deps.audit.record({ actor: 'runner', action: 'hook.success', target: `${jobCode}/${runSeq}`, details: { event, typeCode: hook.typeCode, ...this.parentDetails(runOrigin) } })
            } catch (err) {
              const msg = errorMessage(err)
              hookErrors.push(`Hook ${event} "${hook.typeCode}" failed: ${msg}`)
              this.deps.audit.record({ actor: 'runner', action: 'hook.failed', target: `${jobCode}/${runSeq}`, details: { event, typeCode: hook.typeCode, error: msg, ...this.parentDetails(runOrigin) } })
            } finally {
              endHook()
              if (hookTimer) clearTimeout(hookTimer)
              runAbort.removeEventListener('abort', onRunAbortForHook)
            }
          }
        }
      }
      if (hookErrors.length > 0 && finalStatus === 'failed') {
        finalError = `${finalError ?? 'Run failed'}; ${hookErrors.join('; ')}`
      }

      const finishedMs = Date.now()
      const startedAtRow = this.getRunRow(jobCode, runSeq)?.started_at
      const startMs = startedAtRow ? Date.parse(startedAtRow) : startedMs
      const durationMs = Math.max(0, finishedMs - startMs)
      this.db.run(
        "UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, error = ?, revision_no = ? WHERE job_code = ? AND run_seq = ?",
        [finalStatus, new Date(finishedMs).toISOString(), durationMs, finalError, runRow.revision_no, jobCode, runSeq],
      )
      this.deps.audit.record({
        actor: 'runner',
        action: 'run.finish',
        target: `${jobCode}/${runSeq}`,
        details: { jobCode, runSeq, status: finalStatus, durationMs, ...this.parentDetails(runOrigin) },
      })
      this.publishRunUpdated(jobCode, runSeq)
    } catch (err) {
      const msg = errorMessage(err)
      this.failRunUnexpected(jobCode, runSeq, msg)
    } finally {
      if (jobTimer) clearTimeout(jobTimer)
      this.active.delete(key)
      this.cleanupRunState(key)
      try {
        this.promoteNext(jobCode)
      } catch {
        /* promotion failures are surfaced on next trigger */
      }
    }
  }

  // --- stop / retry / recovery --------------------------------------------

  async stopRun(
    jobCode: string,
    runSeq: number,
    options?: { actor?: string; reason?: string; origin?: SubjobOrigin },
  ): Promise<RunDetail> {
    const row = this.getRunRow(jobCode, runSeq)
    if (!row) throw ERR.notFound(`Run ${jobCode}/${runSeq} not found`, 'run_not_found')
    if (row.status === 'success' || row.status === 'failed' || row.status === 'cancelled' || row.status === 'interrupted') {
      throw new AppError(409, 'conflict', `Run ${jobCode}/${runSeq} is already ${row.status}`)
    }
    const stopActor = options?.actor ?? 'user'
    const stopOrigin = options?.origin ?? this.subjobOrigin.get(this.key(jobCode, runSeq))
    const stopDetails = { jobCode, runSeq, ...(options?.reason ? { reason: options.reason } : {}), ...this.parentDetails(stopOrigin) }
    const stopErrorText =
      options?.reason === 'subjob_timeout'
        ? 'Stopped: subjob wait timed out'
        : options?.reason === 'parent_timeout'
          ? 'Stopped: parent node timed out'
          : options?.reason
            ? 'Stopped: parent cancelled'
            : 'Cancelled by user'
    if (row.status === 'pending') {
      // Queued but not yet started: cancel directly.
      const now = nowIso()
      this.db.transaction(() => {
        this.db.run(
          "UPDATE node_runs SET status = 'cancelled', error = ?, finished_at = ? WHERE job_code = ? AND run_seq = ? AND status IN ('pending', 'running')",
          [stopErrorText, now, jobCode, runSeq],
        )
        this.db.run("UPDATE runs SET status = 'cancelled', finished_at = ?, duration_ms = NULL, error = ? WHERE job_code = ? AND run_seq = ?", [
          now,
          stopErrorText,
          jobCode,
          runSeq,
        ])
      })
      const detail = this.getRun(jobCode, runSeq)!
      this.publishRunUpdated(jobCode, runSeq)
      this.cleanupRunState(this.key(jobCode, runSeq))
      this.deps.audit.record({ actor: stopActor, action: 'run.stop', target: `${jobCode}/${runSeq}`, details: stopDetails })
      this.promoteNext(jobCode)
      return detail
    }
    const entry = this.active.get(this.key(jobCode, runSeq))
    this.deps.audit.record({ actor: stopActor, action: 'run.stop', target: `${jobCode}/${runSeq}`, details: stopDetails })
    if (entry) {
      if (!entry.abort.signal.aborted) {
        entry.abort.abort({ kind: 'cancel', ...(options?.reason ? { stopReason: options.reason } : {}) })
      }
      await Promise.race([entry.done.catch(() => undefined), delay(this.cancelledGraceMs)])
    }
    return this.getRun(jobCode, runSeq) ?? this.runDetailFromRow(this.getRunRow(jobCode, runSeq)!)
  }

  async retryFailed(jobCode: string, runSeq: number, actor?: string | null): Promise<RunDetail> {
    this.assertOpen()
    const prior = this.getRunRow(jobCode, runSeq)
    if (!prior) throw ERR.notFound(`Run ${jobCode}/${runSeq} not found`, 'run_not_found')
    if (prior.status === 'success') throw new AppError(409, 'nothing_to_retry', `Run ${jobCode}/${runSeq} succeeded; there is nothing to retry`)
    if (prior.status === 'pending' || prior.status === 'running') {
      throw new AppError(409, 'conflict', `Run ${jobCode}/${runSeq} is still ${prior.status}; stop or wait for it to finish before retrying`, {
        reason: 'run_not_terminal',
        status: prior.status,
      })
    }
    const jobRow = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [jobCode])
    if (!jobRow) throw ERR.notFound(`Job "${jobCode}" not found`, 'job_not_found')
    const draft = normalizeForComparison(safeJsonParse(jobRow.draft_json, {}))
    const mode: RunMode = prior.mode
    const priorDefinition = normalizeForComparison(safeJsonParse(prior.definition_json, {}))
    let definition = draft
    let revisionNo: number | null = null
    let pins: Record<string, PluginPin> = {}
    let effectiveUserId: number | undefined
    let revisionDigest = ''
    if (mode === 'test') {
      // Test retries use the retrying user identity (non-user actors → undefined → no execution identity).
      effectiveUserId = this.resolveUserId(actor)
      const validation = await this.deps.graph.validate(draft, { userId: effectiveUserId })
      if (!validation.ok) throw new AppError(422, 'validation_failed', 'Job draft failed validation', { issues: validation.issues })
      definition = draft
      revisionNo = null
      pins = {}
    } else {
      const latest = this.db.get<RevisionRow>(
        'SELECT rev_no, definition_json, plugin_pins_json, host_version, created_by, resources_digest FROM job_revisions WHERE job_code = ? ORDER BY rev_no DESC LIMIT 1',
        [jobCode],
      )
      if (!latest) throw new AppError(409, 'revision_missing', `Job "${jobCode}" has no published revision`)
      this.checkHostVersion(latest.host_version, actor)
      const revisionDef = normalizeForComparison(safeJsonParse(latest.definition_json, {}))
      if (stableStringify(draft) !== stableStringify(revisionDef)) {
        throw new AppError(409, 'revision_dirty', 'The draft differs from the latest published revision; publish or rollback before retrying real runs')
      }
      definition = revisionDef
      revisionNo = Number(latest.rev_no)
      revisionDigest = latest.resources_digest ?? ''
      pins = safeJsonParse<Record<string, PluginPin>>(latest.plugin_pins_json, {})
      this.verifyPins(definition, pins)
      // Real retries act as the latest revision's publisher.
      effectiveUserId = this.resolveUserId(latest.created_by)
    }
    const retryResources = this.resolveRunResources(jobCode, mode, revisionNo, revisionDigest, definition)
    const reuse = this.canReusePriorRun(prior, priorDefinition, definition, pins, retryResources.digest)
    const priorParams = safeJsonParse<Record<string, unknown>>(prior.params_json, {})
    const preparedParams = prepareRunParams({
      defs: definition.variableDefs,
      defaultParams: definition.defaultParams,
      priorParams,
      secrets: this.deps.secrets,
    })
    assertPreparedRunParams(preparedParams)
    const startNow = this.checkConcurrency(jobCode, definition)
    const created = this.insertRun('retry', {
      jobCode,
      mode,
      triggerType: 'retry',
      revisionNo,
      definition,
      pins,
      params: preparedParams.storedParams,
      reuseFrom: reuse ? { jobCode, runSeq } : undefined,
      resourcesDigest: retryResources.digest,
      resourcesFrom: retryResources.from,
    })
    const retryKey = this.key(jobCode, created.runSeq)
    if (effectiveUserId !== undefined) this.runUserIds.set(retryKey, effectiveUserId)
    else this.runUserIds.delete(retryKey)
    if (retryResources.jobAssets) this.runJobAssets.set(retryKey, retryResources.jobAssets)
    else this.runJobAssets.delete(retryKey)
    this.runActors.set(retryKey, actor ?? null)
    this.subjobLineage.delete(retryKey)
    this.subjobOrigin.delete(retryKey)
    this.deps.audit.record({
      actor: actor ?? null,
      action: 'run.retry',
      target: `${jobCode}/${created.runSeq}`,
      details: { jobCode, fromRunSeq: runSeq, runSeq: created.runSeq, mode },
    })
    this.publishRunUpdated(jobCode, created.runSeq)
    if (startNow) this.launch(jobCode, created.runSeq)
    return this.getRun(jobCode, created.runSeq)!
  }

  /**
   * Rerun one node (scope='node') or the node plus all descendants (scope='downstream'). Other
   * prior terminal nodes are copied into the new run (success outputs reused; failed/skipped/
   * cancelled outcomes kept) when the prior definition matches the current definition; otherwise
   * the whole run starts fresh like retryFailed. Params from the prior run are kept and `opts.params`
   * overrides are merged on top. Real runs use the latest revision/pins/publisher; test runs use
   * the current draft and initiating actor.
   */
  async rerunFromNode(
    jobCode: string,
    runSeq: number,
    nodeKey: string,
    opts: RerunFromNodeOptions = {},
    actor?: string | null,
  ): Promise<RunDetail> {
    this.assertOpen()
    if (typeof nodeKey !== 'string' || nodeKey.trim() === '') throw ERR.invalidRequest('nodeKey is required')
    const scope = opts.scope ?? 'downstream'
    if (scope !== 'node' && scope !== 'downstream') throw ERR.invalidRequest('scope must be "node" or "downstream"')
    if (opts.params !== undefined && !isPlainObject(opts.params)) throw ERR.invalidRequest('params must be an object')
    const overrideParams = opts.params ?? {}
    const prior = this.getRunRow(jobCode, runSeq)
    if (!prior) throw ERR.notFound(`Run ${jobCode}/${runSeq} not found`, 'run_not_found')
    if (prior.status === 'pending' || prior.status === 'running') {
      throw new AppError(409, 'conflict', `Run ${jobCode}/${runSeq} is still ${prior.status}; stop or wait for it to finish before rerunning`, {
        reason: 'run_not_terminal',
        status: prior.status,
      })
    }
    const jobRow = this.db.get<JobRow>('SELECT * FROM jobs WHERE code = ?', [jobCode])
    if (!jobRow) throw ERR.notFound(`Job "${jobCode}" not found`, 'job_not_found')
    const draft = normalizeForComparison(safeJsonParse(jobRow.draft_json, {}))
    const mode: RunMode = prior.mode
    const priorDefinition = normalizeForComparison(safeJsonParse(prior.definition_json, {}))
    let definition = draft
    let revisionNo: number | null = null
    let pins: Record<string, PluginPin> = {}
    let effectiveUserId: number | undefined
    let revisionDigest = ''
    if (mode === 'test') {
      // Test reruns use the rerunning user identity.
      effectiveUserId = this.resolveUserId(actor)
      const validation = await this.deps.graph.validate(draft, { userId: effectiveUserId })
      if (!validation.ok) throw new AppError(422, 'validation_failed', 'Job draft failed validation', { issues: validation.issues })
      definition = draft
      revisionNo = null
      pins = {}
    } else {
      const latest = this.db.get<RevisionRow>(
        'SELECT rev_no, definition_json, plugin_pins_json, host_version, created_by, resources_digest FROM job_revisions WHERE job_code = ? ORDER BY rev_no DESC LIMIT 1',
        [jobCode],
      )
      if (!latest) throw new AppError(409, 'revision_missing', `Job "${jobCode}" has no published revision`)
      this.checkHostVersion(latest.host_version, actor)
      const revisionDef = normalizeForComparison(safeJsonParse(latest.definition_json, {}))
      if (stableStringify(draft) !== stableStringify(revisionDef)) {
        throw new AppError(409, 'revision_dirty', 'The draft differs from the latest published revision; publish or rollback before rerunning real runs')
      }
      definition = revisionDef
      revisionNo = Number(latest.rev_no)
      revisionDigest = latest.resources_digest ?? ''
      pins = safeJsonParse<Record<string, PluginPin>>(latest.plugin_pins_json, {})
      this.verifyPins(definition, pins)
      // Real reruns act as the latest revision's publisher.
      effectiveUserId = this.resolveUserId(latest.created_by)
    }
    if (!definition.graph.nodes.some((n) => n.nodeKey === nodeKey)) {
      throw new AppError(404, 'node_not_found', `Node "${nodeKey}" not found in job "${jobCode}"`, { jobCode, nodeKey })
    }
    const pendingKeys = new Set<string>()
    if (scope === 'node') {
      pendingKeys.add(nodeKey)
    } else {
      const children = new Map<string, string[]>()
      for (const n of definition.graph.nodes) children.set(n.nodeKey, [])
      for (const e of definition.graph.edges) {
        const list = children.get(e.fromNodeKey)
        if (list && children.has(e.toNodeKey)) list.push(e.toNodeKey)
      }
      const stack = [nodeKey]
      while (stack.length > 0) {
        const current = stack.pop()!
        if (pendingKeys.has(current)) continue
        pendingKeys.add(current)
        for (const child of children.get(current) ?? []) stack.push(child)
      }
    }
    const rerunResources = this.resolveRunResources(jobCode, mode, revisionNo, revisionDigest, definition)
    const overrideKeys = Object.keys(overrideParams)
    let reuse = this.canReusePriorRun(prior, priorDefinition, definition, pins, rerunResources.digest)
    if (reuse && overrideKeys.length > 0 && this.overrideAffectsReusedNodes(jobCode, runSeq, definition, pendingKeys, overrideKeys)) {
      // A changed parameter referenced by a node that would otherwise be copied makes the
      // reused output inconsistent; fall back to a fresh whole-graph rerun instead.
      reuse = false
    }
    const priorParams = safeJsonParse<Record<string, unknown>>(prior.params_json, {})
    const preparedParams = prepareRunParams({
      defs: definition.variableDefs,
      defaultParams: definition.defaultParams,
      priorParams,
      overrideParams,
      secrets: this.deps.secrets,
    })
    assertPreparedRunParams(preparedParams)
    const rerunOf: RerunOf = { jobCode, runSeq, nodeKey, scope }
    const startNow = this.checkConcurrency(jobCode, definition)
    const created = this.insertRun('rerun', {
      jobCode,
      mode,
      triggerType: 'rerun',
      revisionNo,
      definition,
      pins,
      params: preparedParams.storedParams,
      reuseFrom: reuse ? { jobCode, runSeq } : undefined,
      rerunPendingKeys: reuse ? pendingKeys : undefined,
      rerunOf,
      resourcesDigest: rerunResources.digest,
      resourcesFrom: rerunResources.from,
    })
    const rerunKey = this.key(jobCode, created.runSeq)
    if (effectiveUserId !== undefined) this.runUserIds.set(rerunKey, effectiveUserId)
    else this.runUserIds.delete(rerunKey)
    if (rerunResources.jobAssets) this.runJobAssets.set(rerunKey, rerunResources.jobAssets)
    else this.runJobAssets.delete(rerunKey)
    this.runActors.set(rerunKey, actor ?? null)
    this.subjobLineage.delete(rerunKey)
    this.subjobOrigin.delete(rerunKey)
    this.deps.audit.record({
      actor: actor ?? null,
      action: 'run.rerun',
      target: `${jobCode}/${created.runSeq}`,
      details: {
        jobCode,
        fromRunSeq: runSeq,
        runSeq: created.runSeq,
        nodeKey,
        scope,
        mode,
        revisionNo,
        paramsOverride: overrideKeys,
      },
    })
    this.publishRunUpdated(jobCode, created.runSeq)
    if (startNow) this.launch(jobCode, created.runSeq)
    return this.getRun(jobCode, created.runSeq)!
  }

  recoverInterrupted(): number {
    const rows = this.db.all<RunRow>("SELECT * FROM runs WHERE status IN ('pending', 'running')")
    if (rows.length === 0) return 0
    const now = nowIso()
    this.db.transaction(() => {
      for (const row of rows) {
        this.cleanupRunState(this.key(row.job_code, row.run_seq))
        this.db.run(
          "UPDATE node_runs SET status = 'cancelled', error = COALESCE(error, 'Interrupted by server restart'), finished_at = COALESCE(finished_at, ?), duration_ms = CASE WHEN started_at IS NOT NULL AND duration_ms IS NULL THEN MAX(0, ? - CAST(strftime('%s', started_at) AS INTEGER) * 1000) ELSE duration_ms END WHERE job_code = ? AND run_seq = ? AND status IN ('pending', 'running')",
          [now, Date.parse(now), row.job_code, row.run_seq],
        )
        const duration = row.started_at ? Math.max(0, Date.parse(now) - Date.parse(row.started_at)) : null
        this.db.run(
          "UPDATE runs SET status = 'interrupted', error = 'Interrupted by server restart', finished_at = ?, duration_ms = ? WHERE job_code = ? AND run_seq = ?",
          [now, duration, row.job_code, row.run_seq],
        )
      }
    })
    return rows.length
  }

  async whenIdle(): Promise<void> {
    for (let guard = 0; guard < 10000; guard++) {
      if (this.active.size > 0) {
        await Promise.allSettled([...this.active.values()].map((a) => a.done))
        continue
      }
      // Promote any queued runs left without an active owner.
      const pending = this.db.all<{ job_code: string; run_seq: number }>(
        "SELECT job_code, run_seq FROM runs WHERE status = 'pending' ORDER BY created_at ASC, run_seq ASC",
      )
      if (pending.length === 0) return
      for (const p of pending) this.promoteNext(p.job_code)
      if (this.active.size === 0) return
    }
  }

  /** Abort active runs on graceful shutdown and wait briefly for them to settle. */
  async shutdown(waitMs = 1500): Promise<void> {
    this.closed = true
    const entries = [...this.active.values()]
    for (const entry of entries) {
      if (!entry.abort.signal.aborted) entry.abort.abort({ kind: 'shutdown' })
    }
    await Promise.race([Promise.allSettled(entries.map((e) => e.done)), delay(waitMs)])
  }
}

export interface RunnerPluginConfig {
  hostVersion: string
  cancelledGraceMs?: number
  logLineLimit?: number
}

export const runnerPlugin: Component<RunnerPluginConfig> = {
  name: 'eps-runner',
  inject: ['db', 'nodes', 'graph', 'events', 'audit', 'process', 'secrets', 'assets', 'jobResources'],
  apply(ctx: Context, config: RunnerPluginConfig) {
    const assets = ctx.assets as AssetsService & { forUser?: (userId?: number) => AssetsService }
    const assetsForUser = typeof assets.forUser === 'function' ? (userId?: number) => assets.forUser!(userId) : undefined
    const runner = new Runner({
      db: ctx.db,
      nodes: ctx.nodes as NodeRegistry,
      graph: ctx.graph,
      events: ctx.events,
      audit: ctx.audit,
      process: ctx.process,
      secrets: ctx.secrets,
      assets: ctx.assets,
      ...(assetsForUser ? { assetsForUser } : {}),
      ...(ctx.jobResources ? { jobResources: ctx.jobResources as unknown as JobResources } : {}),
      hostVersion: config?.hostVersion ?? '1.0.0',
      cancelledGraceMs: config?.cancelledGraceMs,
      logLineLimit: config?.logLineLimit,
    })
    ctx.provide('runner', runner)
    // Recover any runs left pending/running by a previous process before dependents such as the
    // scheduler start ticking (runs plugin activates before scheduler in the builtin order).
    runner.recoverInterrupted()
    // Unloading the runner fiber aborts active runs and waits briefly so no work leaks past teardown.
    ctx.effect(() => () => runner.shutdown(1000))
  },
}
