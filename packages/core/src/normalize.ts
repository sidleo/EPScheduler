import type {
  ConcurrencySpec,
  EdgeSpec,
  HookSpec,
  JobDraft,
  JobVariableDef,
  NodeSpec,
  ScheduleSpec,
} from '@epscheduler/sdk'
import { ERR } from './errors.js'
import { isPlainObject } from './util.js'

export interface DraftIssue {
  field: string
  message: string
}

export interface SanitizeOptions {
  ownerFallback?: string
}

export interface SanitizeResult {
  draft: JobDraft
  errors: DraftIssue[]
}

const DEFAULT_TIMEZONE = 'Asia/Shanghai'

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/**
 * Normalize a JobDraft: fill defaults for missing optional fields, drop unknown
 * fields and validate structural types. Graph semantics (schedule syntax, node
 * types, variables, cycles) are validated by `ctx.graph`.
 */
export function sanitizeDraft(input: unknown, opts: SanitizeOptions = {}): SanitizeResult {
  const errors: DraftIssue[] = []
  const err = (field: string, message: string) => errors.push({ field, message })
  const src = isPlainObject(input) ? input : {}
  if (!isPlainObject(input)) err('', 'JobDraft must be an object')

  // --- simple fields -------------------------------------------------------
  const name = typeof src.name === 'string' ? src.name : ''
  if (src.name === undefined || typeof src.name !== 'string' || name.trim() === '') err('name', 'name is required and must be a non-empty string')

  let description = ''
  if (src.description !== undefined) {
    if (typeof src.description !== 'string') err('description', 'description must be a string')
    else description = src.description
  }
  let group = ''
  if (src.group !== undefined) {
    if (typeof src.group !== 'string') err('group', 'group must be a string')
    else group = src.group
  }
  let tags: string[] = []
  if (src.tags !== undefined) {
    if (!Array.isArray(src.tags) || src.tags.some((t) => typeof t !== 'string')) err('tags', 'tags must be an array of strings')
    else tags = [...(src.tags as string[])]
  }
  let owner: string
  if (src.owner === undefined) owner = opts.ownerFallback ?? ''
  else if (typeof src.owner !== 'string') {
    err('owner', 'owner must be a string')
    owner = opts.ownerFallback ?? ''
  } else owner = src.owner

  // --- schedule ------------------------------------------------------------
  let schedule: ScheduleSpec = { kind: 'manual', timezone: DEFAULT_TIMEZONE }
  if (src.schedule === undefined) {
    // Old drafts/revisions may predate the schedule field: default to manual instead of failing.
  } else if (!isPlainObject(src.schedule)) {
    err('schedule', 'schedule must be an object')
  } else {
    const s = src.schedule
    const timezone = s.timezone === undefined ? DEFAULT_TIMEZONE : s.timezone
    if (typeof timezone !== 'string' || timezone.trim() === '') err('schedule.timezone', 'timezone must be a non-empty string')
    const tz = typeof timezone === 'string' && timezone.trim() !== '' ? timezone : DEFAULT_TIMEZONE
    const kind = s.kind
    if (kind === 'manual') {
      schedule = { kind: 'manual', timezone: tz }
    } else if (kind === 'cron') {
      const cron = typeof s.cron === 'string' ? s.cron : ''
      if (typeof s.cron !== 'string' || s.cron.trim() === '') err('schedule.cron', 'cron expression is required')
      let misfireGraceSeconds = 86340
      if (s.misfireGraceSeconds !== undefined) {
        if (!isFiniteNumber(s.misfireGraceSeconds)) err('schedule.misfireGraceSeconds', 'misfireGraceSeconds must be a number')
        else misfireGraceSeconds = s.misfireGraceSeconds
      }
      let coalesce = true
      if (s.coalesce !== undefined) {
        if (typeof s.coalesce !== 'boolean') err('schedule.coalesce', 'coalesce must be a boolean')
        else coalesce = s.coalesce
      }
      schedule = { kind: 'cron', cron, timezone: tz, misfireGraceSeconds, coalesce }
    } else if (kind === 'interval') {
      let intervalSeconds = 0
      if (!isFiniteNumber(s.intervalSeconds)) err('schedule.intervalSeconds', 'intervalSeconds must be a number')
      else intervalSeconds = s.intervalSeconds
      let misfireGraceSeconds = 86340
      if (s.misfireGraceSeconds !== undefined) {
        if (!isFiniteNumber(s.misfireGraceSeconds)) err('schedule.misfireGraceSeconds', 'misfireGraceSeconds must be a number')
        else misfireGraceSeconds = s.misfireGraceSeconds
      }
      let coalesce = true
      if (s.coalesce !== undefined) {
        if (typeof s.coalesce !== 'boolean') err('schedule.coalesce', 'coalesce must be a boolean')
        else coalesce = s.coalesce
      }
      schedule = { kind: 'interval', intervalSeconds, timezone: tz, misfireGraceSeconds, coalesce }
    } else if (kind === 'date') {
      const runDate = typeof s.runDate === 'string' ? s.runDate : ''
      if (typeof s.runDate !== 'string' || s.runDate.trim() === '') err('schedule.runDate', 'runDate is required')
      schedule = { kind: 'date', runDate, timezone: tz }
    } else {
      err('schedule.kind', 'schedule.kind must be one of manual, cron, interval, date')
    }
  }

  // --- concurrency ---------------------------------------------------------
  let concurrency: ConcurrencySpec = { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 }
  if (src.concurrency !== undefined) {
    if (!isPlainObject(src.concurrency)) {
      err('concurrency', 'concurrency must be an object')
    } else {
      const c = src.concurrency
      const policy = c.policy === undefined ? 'allow' : c.policy
      if (policy !== 'allow' && policy !== 'skip' && policy !== 'queue') err('concurrency.policy', 'policy must be allow, skip or queue')
      let queueLimit = 0
      if (c.queueLimit !== undefined) {
        if (!isFiniteNumber(c.queueLimit)) err('concurrency.queueLimit', 'queueLimit must be a number')
        else queueLimit = c.queueLimit
      }
      let maxParallelNodes = 4
      if (c.maxParallelNodes !== undefined) {
        if (!isFiniteNumber(c.maxParallelNodes)) err('concurrency.maxParallelNodes', 'maxParallelNodes must be a number')
        else maxParallelNodes = c.maxParallelNodes
      }
      concurrency = {
        policy: policy === 'skip' || policy === 'queue' ? policy : 'allow',
        queueLimit,
        maxParallelNodes,
      }
    }
  }

  // --- scalars -------------------------------------------------------------
  let defaultParams: Record<string, unknown> = {}
  if (src.defaultParams !== undefined) {
    if (!isPlainObject(src.defaultParams)) err('defaultParams', 'defaultParams must be an object')
    else defaultParams = JSON.parse(JSON.stringify(src.defaultParams)) as Record<string, unknown>
  }
  // Old drafts/revisions have no variableDefs: default to [] so comparisons stay symmetric and
  // revisionDirty is never triggered by the field's introduction. Semantic problems (wrong key,
  // type, duplicates, conflicts, default value mismatch) are reported by graph.validate; entries
  // are only cleaned to their known fields so invalid values remain visible to validation.
  let variableDefs: JobVariableDef[] = []
  if (src.variableDefs !== undefined) {
    if (!Array.isArray(src.variableDefs)) {
      variableDefs = src.variableDefs as unknown as JobVariableDef[]
    } else {
      variableDefs = src.variableDefs.map((raw) => {
        if (!isPlainObject(raw)) return raw as unknown as JobVariableDef
        const cleaned: Record<string, unknown> = {}
        if (raw.key !== undefined) cleaned.key = raw.key
        if (raw.type !== undefined) cleaned.type = raw.type
        cleaned.required = raw.required === undefined ? false : raw.required
        if (raw.secretRef !== undefined) cleaned.secretRef = raw.secretRef
        // secretRef implies secret=true; otherwise preserve the supplied boolean (or invalid value for validation).
        cleaned.secret = raw.secretRef !== undefined ? true : raw.secret === undefined ? false : raw.secret
        if (raw.description !== undefined) cleaned.description = raw.description
        return cleaned as unknown as JobVariableDef
      })
    }
  }
  const scalar = (field: 'retryNum' | 'nodeTimeoutSeconds' | 'runTimeoutSeconds', fallback: number): number => {
    const v = src[field]
    if (v === undefined) return fallback
    if (!isFiniteNumber(v)) {
      err(field, `${field} must be a number`)
      return fallback
    }
    return v
  }
  const retryNum = scalar('retryNum', 0)
  const nodeTimeoutSeconds = scalar('nodeTimeoutSeconds', 300)
  const runTimeoutSeconds = scalar('runTimeoutSeconds', 3600)

  // --- graph ---------------------------------------------------------------
  const graphSrc = isPlainObject(src.graph) ? src.graph : {}
  if (src.graph !== undefined && !isPlainObject(src.graph)) err('graph', 'graph must be an object')
  const nodesSrc = graphSrc.nodes
  const edgesSrc = graphSrc.edges
  const hooksSrc = graphSrc.hooks
  if (nodesSrc !== undefined && !Array.isArray(nodesSrc)) err('graph.nodes', 'graph.nodes must be an array')
  if (edgesSrc !== undefined && !Array.isArray(edgesSrc)) err('graph.edges', 'graph.edges must be an array')
  if (hooksSrc !== undefined && !Array.isArray(hooksSrc)) err('graph.hooks', 'graph.hooks must be an array')

  const nodes: NodeSpec[] = []
  if (Array.isArray(nodesSrc)) {
    nodesSrc.forEach((raw, index) => {
      const prefix = `graph.nodes[${index}]`
      if (!isPlainObject(raw)) {
        err(prefix, 'node must be an object')
        return
      }
      const nodeKey = typeof raw.nodeKey === 'string' ? raw.nodeKey : ''
      if (typeof raw.nodeKey !== 'string' || raw.nodeKey.trim() === '') err(`${prefix}.nodeKey`, 'nodeKey is required')
      const typeCode = typeof raw.typeCode === 'string' ? raw.typeCode : ''
      if (typeof raw.typeCode !== 'string' || raw.typeCode.trim() === '') err(`${prefix}.typeCode`, 'typeCode is required')
      let title: string | undefined
      if (raw.title !== undefined && raw.title !== null) {
        if (typeof raw.title !== 'string') err(`${prefix}.title`, 'title must be a string')
        else if (raw.title !== '') title = raw.title
      }
      let config: Record<string, unknown> = {}
      if (raw.config !== undefined) {
        if (!isPlainObject(raw.config)) err(`${prefix}.config`, 'config must be an object')
        else config = JSON.parse(JSON.stringify(raw.config)) as Record<string, unknown>
      }
      const optNum = (field: 'retryOverride' | 'retryIntervalSeconds' | 'timeoutOverride'): number | null => {
        const v = raw[field]
        if (v === undefined || v === null) return null
        if (!isFiniteNumber(v)) {
          err(`${prefix}.${field}`, `${field} must be a number or null`)
          return null
        }
        return v
      }
      const retryOverride = optNum('retryOverride')
      const retryIntervalSeconds = optNum('retryIntervalSeconds')
      const timeoutOverride = optNum('timeoutOverride')
      let resource: Record<string, string> | undefined
      if (raw.resource !== undefined && raw.resource !== null) {
        if (!isPlainObject(raw.resource)) {
          err(`${prefix}.resource`, 'resource must be an object of string values')
        } else {
          const res: Record<string, string> = {}
          for (const [k, v] of Object.entries(raw.resource)) {
            if (typeof v === 'string') res[k] = v
            else if (typeof v === 'number' || typeof v === 'boolean') res[k] = String(v)
            else err(`${prefix}.resource.${k}`, 'resource values must be strings')
          }
          if (Object.keys(res).length > 0) resource = res
        }
      }
      let pos: { x: number; y: number } | undefined
      if (raw.pos !== undefined && raw.pos !== null) {
        if (isPlainObject(raw.pos) && isFiniteNumber(raw.pos.x) && isFiniteNumber(raw.pos.y)) {
          pos = { x: raw.pos.x, y: raw.pos.y }
        } else if (!isPlainObject(raw.pos)) {
          err(`${prefix}.pos`, 'pos must be {x, y}')
        } else {
          err(`${prefix}.pos`, 'pos.x and pos.y must be numbers')
        }
      }
      const node: NodeSpec = {
        nodeKey,
        typeCode,
        config,
        retryOverride,
        retryIntervalSeconds,
        timeoutOverride,
      }
      if (title !== undefined) node.title = title
      if (resource !== undefined) node.resource = resource
      if (pos !== undefined) node.pos = pos
      nodes.push(node)
    })
  }

  const edges: EdgeSpec[] = []
  if (Array.isArray(edgesSrc)) {
    edgesSrc.forEach((raw, index) => {
      const prefix = `graph.edges[${index}]`
      if (!isPlainObject(raw)) {
        err(prefix, 'edge must be an object')
        return
      }
      const fromNodeKey = typeof raw.fromNodeKey === 'string' ? raw.fromNodeKey : ''
      const toNodeKey = typeof raw.toNodeKey === 'string' ? raw.toNodeKey : ''
      if (typeof raw.fromNodeKey !== 'string' || raw.fromNodeKey === '') err(`${prefix}.fromNodeKey`, 'fromNodeKey is required')
      if (typeof raw.toNodeKey !== 'string' || raw.toNodeKey === '') err(`${prefix}.toNodeKey`, 'toNodeKey is required')
      let condition: string | null = null
      if (raw.condition !== undefined && raw.condition !== null) {
        if (typeof raw.condition !== 'string') err(`${prefix}.condition`, 'condition must be a string or null')
        else if (raw.condition.trim() !== '') condition = raw.condition
      }
      edges.push({ fromNodeKey, toNodeKey, condition })
    })
  }

  const hooks: HookSpec[] = []
  if (Array.isArray(hooksSrc)) {
    hooksSrc.forEach((raw, index) => {
      const prefix = `graph.hooks[${index}]`
      if (!isPlainObject(raw)) {
        err(prefix, 'hook must be an object')
        return
      }
      const event = raw.event === 'on_failure' ? 'on_failure' : raw.event === 'on_success' ? 'on_success' : null
      if (event === null) err(`${prefix}.event`, 'event must be on_success or on_failure')
      const typeCode = typeof raw.typeCode === 'string' ? raw.typeCode : ''
      if (typeof raw.typeCode !== 'string' || raw.typeCode.trim() === '') err(`${prefix}.typeCode`, 'typeCode is required')
      let config: Record<string, unknown> = {}
      if (raw.config !== undefined) {
        if (!isPlainObject(raw.config)) err(`${prefix}.config`, 'config must be an object')
        else config = JSON.parse(JSON.stringify(raw.config)) as Record<string, unknown>
      }
      const hook: HookSpec = { event: event ?? 'on_success', typeCode, config }
      if (typeof raw.title === 'string' && raw.title !== '') hook.title = raw.title
      hooks.push(hook)
    })
  }

  return {
    draft: {
      name,
      description,
      group,
      tags,
      owner,
      schedule,
      concurrency,
      defaultParams,
      variableDefs,
      retryNum,
      nodeTimeoutSeconds,
      runTimeoutSeconds,
      graph: { nodes, edges, hooks },
    },
    errors,
  }
}

/** Strict normalization used by PUT /draft and import: throws 400 invalid_request with field errors. */
export function normalizeDraftStrict(input: unknown, opts: SanitizeOptions = {}): JobDraft {
  const { draft, errors } = sanitizeDraft(input, opts)
  if (errors.length > 0) {
    throw ERR.invalidRequest(`Invalid JobDraft: ${errors[0]!.field || 'draft'} ${errors[0]!.message}`, { issues: errors })
  }
  return draft
}

/** Normalize a stored draft/revision for dirty comparison; lenient (never throws). */
export function normalizeForComparison(input: unknown, ownerFallback = ''): JobDraft {
  return sanitizeDraft(input, { ownerFallback }).draft
}
