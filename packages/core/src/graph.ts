import { Cron } from 'croner'
import type { Component, Context } from 'cordis'
import type {
  EdgeSpec,
  GraphService,
  GraphValidationResult,
  Issue,
  JobDraft,
  NodeRegistryService,
  NodeSpec,
  ScheduleSpec,
} from '@epscheduler/sdk'
import { validateJsonSchema } from './json-schema.js'
import { isValidTimezone, parseScheduleDate } from './time.js'
import {
  BUILTIN_NAMES_SET,
  checkReference,
  conditionReferences,
  scanTemplates,
} from './variables.js'
import {
  JOB_VARIABLE_TYPE_SET,
  RESERVED_VARIABLE_NAMES,
  VARIABLE_KEY_RE,
  isValidSecretRef,
  variableValueMatchesType,
} from './variable-defs.js'
import { isPlainObject } from './util.js'

const NODE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const RESERVED_NODE_KEYS = new Set<string>(['params', 'run', ...BUILTIN_NAMES_SET])

/** Map nodeKey -> set of strict ancestors (all nodes that can reach it via directed edges). */
export function computeAncestors(nodes: NodeSpec[], edges: EdgeSpec[]): Map<string, Set<string>> {
  const incoming = new Map<string, string[]>()
  for (const n of nodes) incoming.set(n.nodeKey, [])
  for (const e of edges) {
    const list = incoming.get(e.toNodeKey)
    if (list) list.push(e.fromNodeKey)
  }
  const result = new Map<string, Set<string>>()
  for (const n of nodes) {
    const seen = new Set<string>()
    const stack = [...(incoming.get(n.nodeKey) ?? [])]
    while (stack.length) {
      const cur = stack.pop()!
      if (seen.has(cur) || cur === n.nodeKey) continue
      seen.add(cur)
      for (const p of incoming.get(cur) ?? []) stack.push(p)
    }
    result.set(n.nodeKey, seen)
  }
  return result
}

/** Detect a cycle; returns the cycle path (node keys) or null. */
export function findCycle(nodeKeys: string[], edges: EdgeSpec[]): string[] | null {
  const adjacency = new Map<string, string[]>()
  for (const k of nodeKeys) adjacency.set(k, [])
  for (const e of edges) {
    if (adjacency.has(e.fromNodeKey) && adjacency.has(e.toNodeKey)) adjacency.get(e.fromNodeKey)!.push(e.toNodeKey)
  }
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  for (const k of nodeKeys) color.set(k, WHITE)
  const stack: string[] = []
  const dfs = (key: string): string[] | null => {
    color.set(key, GRAY)
    stack.push(key)
    for (const next of adjacency.get(key) ?? []) {
      const c = color.get(next) ?? WHITE
      if (c === GRAY) return [...stack.slice(stack.indexOf(next)), next]
      if (c === WHITE) {
        const found = dfs(next)
        if (found) return found
      }
    }
    stack.pop()
    color.set(key, BLACK)
    return null
  }
  for (const k of nodeKeys) {
    if (color.get(k) === WHITE) {
      const found = dfs(k)
      if (found) return found
    }
  }
  return null
}

interface IssueExtra {
  nodeKey?: string
  field?: string
  scope?: Issue['scope']
}

function issue(level: Issue['level'], code: string, message: string, extra: IssueExtra = {}): Issue {
  const out: Issue = { level, code, message }
  if (extra.nodeKey !== undefined) out.nodeKey = extra.nodeKey
  if (extra.field !== undefined) out.field = extra.field
  if (extra.scope !== undefined) out.scope = extra.scope
  return out
}

export class Graph implements GraphService {
  constructor(private readonly nodes: NodeRegistryService) {}

  private validateScheduleWithPrefix(schedule: ScheduleSpec, prefix: string): Issue[] {
    const issues: Issue[] = []
    const field = (name: string): string => `${prefix}${name}`
    if (!schedule || typeof schedule !== 'object') {
      issues.push(issue('error', 'invalid_schedule', 'schedule is missing', { scope: 'schedule', field: prefix || 'schedule' }))
      return issues
    }
    const tzOk = isValidTimezone(schedule.timezone)
    if (!tzOk) {
      issues.push(issue('error', 'invalid_timezone', `Unknown timezone "${String(schedule.timezone)}"`, { scope: 'schedule', field: field('timezone') }))
    }
    const tz = tzOk ? schedule.timezone : 'UTC'
    if (schedule.kind === 'cron') {
      const expr = schedule.cron
      if (typeof expr !== 'string' || expr.trim() === '') {
        issues.push(issue('error', 'invalid_cron', 'Cron expression is required', { scope: 'schedule', field: field('cron') }))
      } else {
        try {
          const c = new Cron(expr, { timezone: tz, paused: true })
          if (!c.nextRun(new Date())) {
            // Valid but never fires (e.g. impossible date): treat as an error.
            issues.push(issue('error', 'invalid_cron', `Cron expression "${expr}" never fires`, { scope: 'schedule', field: field('cron') }))
          }
        } catch (err) {
          issues.push(
            issue('error', 'invalid_cron', `Invalid cron expression "${expr}": ${err instanceof Error ? err.message : String(err)}`, {
              scope: 'schedule',
              field: field('cron'),
            }),
          )
        }
      }
      if (typeof schedule.misfireGraceSeconds !== 'number' || !Number.isFinite(schedule.misfireGraceSeconds) || schedule.misfireGraceSeconds < 0) {
        issues.push(issue('error', 'invalid_misfire_grace', 'misfireGraceSeconds must be >= 0', { scope: 'schedule', field: field('misfireGraceSeconds') }))
      }
      if (typeof schedule.coalesce !== 'boolean') {
        issues.push(issue('error', 'invalid_coalesce', 'coalesce must be a boolean', { scope: 'schedule', field: field('coalesce') }))
      }
    } else if (schedule.kind === 'interval') {
      if (typeof schedule.intervalSeconds !== 'number' || !Number.isFinite(schedule.intervalSeconds) || schedule.intervalSeconds <= 0) {
        issues.push(issue('error', 'invalid_interval', 'intervalSeconds must be > 0', { scope: 'schedule', field: field('intervalSeconds') }))
      }
      if (typeof schedule.misfireGraceSeconds !== 'number' || !Number.isFinite(schedule.misfireGraceSeconds) || schedule.misfireGraceSeconds < 0) {
        issues.push(issue('error', 'invalid_misfire_grace', 'misfireGraceSeconds must be >= 0', { scope: 'schedule', field: field('misfireGraceSeconds') }))
      }
      if (typeof schedule.coalesce !== 'boolean') {
        issues.push(issue('error', 'invalid_coalesce', 'coalesce must be a boolean', { scope: 'schedule', field: field('coalesce') }))
      }
    } else if (schedule.kind === 'date') {
      if (typeof schedule.runDate !== 'string' || schedule.runDate.trim() === '') {
        issues.push(issue('error', 'invalid_run_date', 'runDate is required', { scope: 'schedule', field: field('runDate') }))
      } else if (!parseScheduleDate(schedule.runDate, tz)) {
        issues.push(issue('error', 'invalid_run_date', `Invalid runDate "${schedule.runDate}"`, { scope: 'schedule', field: field('runDate') }))
      }
    } else if (schedule.kind !== 'manual') {
      issues.push(issue('error', 'invalid_schedule', `Unknown schedule kind "${String((schedule as { kind?: unknown }).kind)}"`, { scope: 'schedule', field: field('kind') }))
    }
    return issues
  }

  validateSchedule(schedule: ScheduleSpec): Issue[] {
    return this.validateScheduleWithPrefix(schedule, '')
  }

  validateSchedules(schedules: ScheduleSpec[]): Issue[] {
    if (!Array.isArray(schedules) || schedules.length === 0) {
      return [issue('error', 'invalid_schedule', 'schedules must contain at least one schedule', { scope: 'schedule', field: 'schedules' })]
    }
    const issues: Issue[] = []
    // Single-schedule jobs keep the historical unprefixed field names (`cron`, `timezone`, ...).
    const useIndexedFields = schedules.length > 1
    schedules.forEach((schedule, index) => {
      const prefix = useIndexedFields ? `schedules[${index}].` : ''
      for (const item of this.validateScheduleWithPrefix(schedule, prefix)) issues.push(item)
    })
    if (schedules.length > 1) {
      schedules.forEach((schedule, index) => {
        if (schedule && schedule.kind === 'manual') {
          issues.push(
            issue('error', 'manual_schedule_combination', 'A manual schedule cannot be combined with other schedules', {
              scope: 'schedule',
              field: `schedules[${index}].kind`,
            }),
          )
        }
      })
      const firstTz = schedules[0]?.timezone
      schedules.forEach((schedule, index) => {
        if (index === 0 || !schedule) return
        if (schedule.timezone !== firstTz) {
          issues.push(
            issue('error', 'schedule_timezone_mismatch', 'All schedules of a job must use the same timezone', {
              scope: 'schedule',
              field: `schedules[${index}].timezone`,
            }),
          )
        }
      })
    }
    return issues
  }

  async validate(draft: JobDraft, options?: { userId?: number }): Promise<GraphValidationResult> {
    const issues: Issue[] = []
    const userCtx = options?.userId !== undefined ? { userId: options.userId } : {}
    const add = (level: Issue['level'], code: string, message: string, extra: IssueExtra = {}) => {
      issues.push(issue(level, code, message, extra))
    }

    // --- job-level fields -------------------------------------------------
    if (!draft.name || typeof draft.name !== 'string' || draft.name.trim() === '') {
      add('error', 'name_required', 'Job name is required', { scope: 'graph', field: 'name' })
    }
    for (const s of this.validateSchedules(draft.schedules)) issues.push(s)

    const c = draft.concurrency
    if (!c || (c.policy !== 'allow' && c.policy !== 'skip' && c.policy !== 'queue')) {
      add('error', 'invalid_concurrency', 'concurrency.policy must be allow, skip or queue', { scope: 'graph', field: 'concurrency.policy' })
    }
    if (!c || !Number.isInteger(c.queueLimit) || c.queueLimit < 0) {
      add('error', 'invalid_concurrency', 'concurrency.queueLimit must be an integer >= 0', { scope: 'graph', field: 'concurrency.queueLimit' })
    }
    if (!c || !Number.isInteger(c.maxParallelNodes)) {
      add('error', 'invalid_concurrency', 'concurrency.maxParallelNodes must be an integer (<= 0 means unlimited)', {
        scope: 'graph',
        field: 'concurrency.maxParallelNodes',
      })
    }
    if (!Number.isInteger(draft.retryNum) || draft.retryNum < 0) {
      add('error', 'invalid_job_settings', 'retryNum must be an integer >= 0', { scope: 'graph', field: 'retryNum' })
    }
    if (typeof draft.nodeTimeoutSeconds !== 'number' || !Number.isFinite(draft.nodeTimeoutSeconds) || draft.nodeTimeoutSeconds < 0) {
      add('error', 'invalid_job_settings', 'nodeTimeoutSeconds must be a number >= 0 (0 = no timeout)', { scope: 'graph', field: 'nodeTimeoutSeconds' })
    }
    if (typeof draft.runTimeoutSeconds !== 'number' || !Number.isFinite(draft.runTimeoutSeconds) || draft.runTimeoutSeconds < 0) {
      add('error', 'invalid_job_settings', 'runTimeoutSeconds must be a number >= 0 (0 = no timeout)', { scope: 'graph', field: 'runTimeoutSeconds' })
    }
    if (!isPlainObject(draft.defaultParams)) {
      add('error', 'invalid_job_settings', 'defaultParams must be an object', { scope: 'graph', field: 'defaultParams' })
    }

    const graph = draft.graph ?? { nodes: [], edges: [], hooks: [] }
    const graphNodes: NodeSpec[] = Array.isArray(graph.nodes) ? graph.nodes : []
    const graphEdges: EdgeSpec[] = Array.isArray(graph.edges) ? graph.edges : []
    const graphHooks = Array.isArray(graph.hooks) ? graph.hooks : []
    const defaultParams = isPlainObject(draft.defaultParams) ? draft.defaultParams : {}

    if (graphNodes.length === 0) {
      add('error', 'empty_graph', 'Job graph has no nodes', { scope: 'graph', field: 'graph.nodes' })
    }

    // --- nodes -------------------------------------------------------------
    const nodeKeys = new Set<string>()
    const byKey = new Map<string, NodeSpec>()
    const inDegree = new Map<string, number>()
    const outDegree = new Map<string, number>()
    for (const n of graphNodes) {
      if (!n || typeof n.nodeKey !== 'string' || !NODE_KEY_RE.test(n.nodeKey)) {
        add('error', 'invalid_node_key', `Invalid nodeKey "${String(n?.nodeKey)}" (letters, digits, underscore, dash; starting with a letter or underscore)`, {
          nodeKey: n?.nodeKey,
          scope: 'node',
          field: 'nodeKey',
        })
        continue
      }
      if (RESERVED_NODE_KEYS.has(n.nodeKey)) {
        add('error', 'reserved_node_key', `nodeKey "${n.nodeKey}" is reserved (built-in variable or namespace name)`, {
          nodeKey: n.nodeKey,
          scope: 'node',
          field: 'nodeKey',
        })
      }
      if (nodeKeys.has(n.nodeKey)) {
        add('error', 'duplicate_node_key', `Duplicate nodeKey "${n.nodeKey}"`, { nodeKey: n.nodeKey, scope: 'node', field: 'nodeKey' })
        continue
      }
      nodeKeys.add(n.nodeKey)
      byKey.set(n.nodeKey, n)
      inDegree.set(n.nodeKey, 0)
      outDegree.set(n.nodeKey, 0)
    }

    // --- job-level variable definitions -----------------------------------
    const declaredParams = new Set<string>()
    const rawVariableDefs: unknown = (draft as { variableDefs?: unknown }).variableDefs
    if (rawVariableDefs !== undefined) {
      if (!Array.isArray(rawVariableDefs)) {
        add('error', 'invalid_variable_defs', 'variableDefs must be an array', { scope: 'graph', field: 'variableDefs' })
      } else {
        const allGraphNodeKeys = new Set<string>()
        for (const n of graphNodes) if (n && typeof n.nodeKey === 'string') allGraphNodeKeys.add(n.nodeKey)
        const seenVariableKeys = new Set<string>()
        rawVariableDefs.forEach((raw, index) => {
          const prefix = `variableDefs[${index}]`
          if (!isPlainObject(raw)) {
            add('error', 'invalid_variable_def', `${prefix} must be an object`, { scope: 'graph', field: prefix })
            return
          }
          const key = raw.key
          let keyValid = false
          if (typeof key !== 'string' || !VARIABLE_KEY_RE.test(key)) {
            add('error', 'invalid_variable_key', `${prefix}.key must match ${VARIABLE_KEY_RE.source} (got ${JSON.stringify(key)})`, {
              scope: 'graph',
              field: `${prefix}.key`,
            })
          } else {
            keyValid = true
            declaredParams.add(key)
            if (seenVariableKeys.has(key)) {
              add('error', 'duplicate_variable_key', `Duplicate variable key "${key}"`, { scope: 'graph', field: `${prefix}.key` })
            } else {
              seenVariableKeys.add(key)
            }
            if (BUILTIN_NAMES_SET.has(key) || RESERVED_VARIABLE_NAMES.has(key) || allGraphNodeKeys.has(key)) {
              const conflict = BUILTIN_NAMES_SET.has(key)
                ? 'a built-in variable'
                : RESERVED_VARIABLE_NAMES.has(key)
                  ? 'a reserved name'
                  : `node key "${key}"`
              add('error', 'reserved_variable_key', `Variable key "${key}" conflicts with ${conflict}`, {
                scope: 'graph',
                field: `${prefix}.key`,
              })
            }
          }
          const type = raw.type
          let typeValid = false
          if (typeof type !== 'string' || !JOB_VARIABLE_TYPE_SET.has(type)) {
            add('error', 'invalid_variable_type', `${prefix}.type must be one of string, number, boolean, json`, {
              scope: 'graph',
              field: `${prefix}.type`,
            })
          } else {
            typeValid = true
          }
          if (raw.required !== undefined && typeof raw.required !== 'boolean') {
            add('error', 'invalid_variable_required', `${prefix}.required must be a boolean`, {
              scope: 'graph',
              field: `${prefix}.required`,
            })
          }
          if (raw.secret !== undefined && typeof raw.secret !== 'boolean') {
            add('error', 'invalid_variable_secret', `${prefix}.secret must be a boolean`, {
              scope: 'graph',
              field: `${prefix}.secret`,
            })
          }
          const hasSecretRef = raw.secretRef !== undefined
          if (hasSecretRef) {
            if (!isValidSecretRef(raw.secretRef)) {
              add(
                'error',
                'invalid_variable_secret_ref',
                `${prefix}.secretRef must be a non-empty string without whitespace or control characters`,
                { scope: 'graph', field: `${prefix}.secretRef` },
              )
            } else if (typeValid && type !== 'string') {
              add('error', 'invalid_variable_secret_ref', `${prefix}.secretRef is only supported for type "string"`, {
                scope: 'graph',
                field: `${prefix}.secretRef`,
              })
            }
          } else if (raw.secret === true) {
            add('error', 'missing_variable_secret_ref', `Variable "${String(key)}" has secret=true but is missing secretRef`, {
              scope: 'graph',
              field: `${prefix}.secretRef`,
            })
          }
          if (raw.description !== undefined && typeof raw.description !== 'string') {
            add('error', 'invalid_variable_description', `${prefix}.description must be a string`, {
              scope: 'graph',
              field: `${prefix}.description`,
            })
          }
          if (keyValid && typeValid && hasSecretRef && Object.prototype.hasOwnProperty.call(defaultParams, key as string)) {
            add(
              'error',
              'secret_variable_default_not_allowed',
              `Variable "${String(key)}" uses secretRef and must not provide a plaintext value in defaultParams`,
              { scope: 'graph', field: `defaultParams.${String(key)}` },
            )
          } else if (keyValid && typeValid && !hasSecretRef && Object.prototype.hasOwnProperty.call(defaultParams, key as string)) {
            if (!variableValueMatchesType(type as string, defaultParams[key as string])) {
              add('error', 'invalid_variable_default', `Default value for variable "${key as string}" must match type "${type as string}"`, {
                scope: 'graph',
                field: `defaultParams.${key as string}`,
              })
            }
          }
        })
      }
    }

    const providerChecked = new Set<string>()
    for (const n of graphNodes) {
      const def = n && typeof n.typeCode === 'string' ? this.nodes.get(n.typeCode) : undefined
      if (!n || typeof n.nodeKey !== 'string') continue
      if (typeof n.typeCode !== 'string' || n.typeCode.trim() === '') {
        add('error', 'node_type_unknown', `Node "${n.nodeKey}" has no typeCode`, { nodeKey: n.nodeKey, scope: 'node', field: 'typeCode' })
        continue
      }
      if (!def) {
        add('error', 'node_type_unknown', `Node type "${n.typeCode}" is not registered`, {
          nodeKey: n.nodeKey,
          scope: 'node',
          field: 'typeCode',
        })
        continue
      }
      const info = this.nodes.getInfo(n.typeCode)
      if (info && !info.available) {
        add('error', 'node_type_unavailable', `Node type "${n.typeCode}" is unavailable: ${info.error ?? 'unknown error'}`, {
          nodeKey: n.nodeKey,
          scope: 'node',
          field: 'typeCode',
        })
        continue
      }
      if (info && !info.scopes.includes('flow')) {
        add('error', 'node_scope_invalid', `Node type "${n.typeCode}" is not allowed in the flow (scopes: ${info.scopes.join(', ')})`, {
          nodeKey: n.nodeKey,
          scope: 'node',
          field: 'typeCode',
        })
        continue
      }
      if (typeof def.execute !== 'function') {
        add('error', 'node_type_not_executable', `Node type "${n.typeCode}" does not implement execute()`, {
          nodeKey: n.nodeKey,
          scope: 'node',
          field: 'typeCode',
        })
      }
      providerChecked.add(n.typeCode)

      // JSON Schema validation
      if (def.configSchema) {
        const schemaErrors = validateJsonSchema(def.configSchema, n.config ?? {})
        for (const e of schemaErrors) {
          add('error', 'config_invalid', `Node "${n.nodeKey}" config ${e.path}: ${e.message}`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'config',
          })
        }
      }
      // custom node validator
      if (typeof def.validate === 'function') {
        try {
          const custom = await def.validate(n.config ?? {}, { nodeKey: n.nodeKey, typeCode: n.typeCode, params: defaultParams, ...userCtx })
          if (Array.isArray(custom)) {
            for (const ci of custom) {
              if (!ci || typeof ci !== 'object') continue
              const level: Issue['level'] = ci.level === 'warning' ? 'warning' : 'error'
              issues.push({
                level,
                code: typeof ci.code === 'string' && ci.code ? ci.code : 'node_validate_failed',
                message: typeof ci.message === 'string' && ci.message ? ci.message : 'Node validation failed',
                nodeKey: ci.nodeKey ?? n.nodeKey,
                field: ci.field ?? 'config',
                scope: ci.scope ?? 'node',
              })
            }
          }
        } catch (err) {
          add('error', 'node_validate_error', `Node "${n.nodeKey}" validation threw: ${err instanceof Error ? err.message : String(err)}`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'config',
          })
        }
      }
      if (n.retryOverride !== null && n.retryOverride !== undefined) {
        if (!Number.isInteger(n.retryOverride) || n.retryOverride < 0) {
          add('error', 'invalid_retry_override', `Node "${n.nodeKey}" retryOverride must be an integer >= 0 or null`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'retryOverride',
          })
        }
      }
      if (n.retryIntervalSeconds !== null && n.retryIntervalSeconds !== undefined) {
        if (typeof n.retryIntervalSeconds !== 'number' || !Number.isFinite(n.retryIntervalSeconds) || n.retryIntervalSeconds < 0) {
          add('error', 'invalid_retry_interval', `Node "${n.nodeKey}" retryIntervalSeconds must be a number >= 0 or null`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'retryIntervalSeconds',
          })
        }
      }
      if (n.timeoutOverride !== null && n.timeoutOverride !== undefined) {
        if (typeof n.timeoutOverride !== 'number' || !Number.isFinite(n.timeoutOverride) || n.timeoutOverride < 0) {
          add('error', 'invalid_timeout_override', `Node "${n.nodeKey}" timeoutOverride must be a number >= 0 or null`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'timeoutOverride',
          })
        }
      }
      if (n.resource !== undefined) {
        if (!isPlainObject(n.resource)) {
          add('error', 'invalid_resource', `Node "${n.nodeKey}" resource must be an object of string values`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'resource',
          })
        } else {
          for (const [rk, rv] of Object.entries(n.resource)) {
            if (typeof rv !== 'string' || rv.trim() === '') {
              add('error', 'invalid_resource', `Node "${n.nodeKey}" resource.${rk} must be a non-empty string`, {
                nodeKey: n.nodeKey,
                scope: 'node',
                field: `resource.${rk}`,
              })
            }
          }
        }
      }
    }

    // --- edges & cycles ----------------------------------------------------
    const pairSeen = new Set<string>()
    for (const e of graphEdges) {
      if (!e || typeof e.fromNodeKey !== 'string' || typeof e.toNodeKey !== 'string') {
        add('error', 'edge_node_missing', 'Edge is missing fromNodeKey/toNodeKey', { scope: 'edge' })
        continue
      }
      const fromOk = byKey.has(e.fromNodeKey)
      const toOk = byKey.has(e.toNodeKey)
      if (!fromOk || !toOk) {
        add('error', 'edge_node_missing', `Edge ${e.fromNodeKey} -> ${e.toNodeKey} references a missing node`, {
          nodeKey: toOk ? e.fromNodeKey : e.toNodeKey,
          scope: 'edge',
          field: 'fromNodeKey',
        })
        continue
      }
      if (e.fromNodeKey === e.toNodeKey) {
        add('error', 'self_loop', `Node "${e.fromNodeKey}" has a self-loop`, { nodeKey: e.fromNodeKey, scope: 'edge', field: 'toNodeKey' })
        continue
      }
      outDegree.set(e.fromNodeKey, (outDegree.get(e.fromNodeKey) ?? 0) + 1)
      inDegree.set(e.toNodeKey, (inDegree.get(e.toNodeKey) ?? 0) + 1)
      const pairKey = `${e.fromNodeKey}\u0000${e.toNodeKey}\u0000${e.condition ?? ''}`
      if (pairSeen.has(pairKey)) {
        add('warning', 'duplicate_edge', `Duplicate edge ${e.fromNodeKey} -> ${e.toNodeKey}`, { nodeKey: e.toNodeKey, scope: 'edge' })
      }
      pairSeen.add(pairKey)
    }

    const ancestors = computeAncestors(graphNodes.filter((n) => n && byKey.has(n.nodeKey)), graphEdges)

    // condition edges
    for (const e of graphEdges) {
      if (!e || !byKey.has(e.fromNodeKey) || !byKey.has(e.toNodeKey)) continue
      if (e.condition === null || e.condition === undefined || e.condition.trim() === '') continue
      const info = conditionReferences(e.condition)
      if (!info.valid) {
        add('error', 'edge_condition_invalid', `Edge ${e.fromNodeKey} -> ${e.toNodeKey} condition is invalid: ${info.error ?? 'parse error'}`, {
          nodeKey: e.toNodeKey,
          scope: 'edge',
          field: 'condition',
        })
        continue
      }
      const allowed = new Set<string>(ancestors.get(e.fromNodeKey) ?? [])
      allowed.add(e.fromNodeKey)
      for (const ref of info.refs) {
        const check = checkReference(ref, { allNodeKeys: nodeKeys, allowedNodes: allowed, selfKey: null, defaultParams, declaredParams })
        if (!check.ok) {
          add(
            'error',
            check.problem === 'not_upstream' ? 'condition_variable_unavailable' : 'unknown_variable',
            `Edge ${e.fromNodeKey} -> ${e.toNodeKey} condition: ${check.message ?? `cannot use "${ref}"`}`,
            { nodeKey: e.toNodeKey, scope: 'edge', field: 'condition' },
          )
        }
      }
    }

    const cycle = findCycle([...nodeKeys], graphEdges)
    if (cycle) {
      add('error', 'cycle_detected', `Graph contains a cycle: ${cycle.join(' -> ')}`, { scope: 'graph', field: 'graph.edges' })
    }

    // --- node config variable references -----------------------------------
    for (const n of graphNodes) {
      if (!n || !byKey.has(n.nodeKey)) continue
      const scan = scanTemplates(n.config ?? {})
      for (const e of scan.errors) {
        add('error', 'template_syntax_error', `Node "${n.nodeKey}" config: ${e}`, { nodeKey: n.nodeKey, scope: 'node', field: 'config' })
      }
      const allowed = ancestors.get(n.nodeKey) ?? new Set<string>()
      for (const ref of scan.refs) {
        const check = checkReference(ref, { allNodeKeys: nodeKeys, allowedNodes: allowed, selfKey: n.nodeKey, defaultParams, declaredParams })
        if (!check.ok) {
          const code =
            check.problem === 'self' ? 'self_reference' : check.problem === 'not_upstream' ? 'variable_not_upstream' : 'unknown_variable'
          add('error', code, `Node "${n.nodeKey}" config: ${check.message ?? `variable "${ref}" is not available`}`, {
            nodeKey: n.nodeKey,
            scope: 'node',
            field: 'config',
          })
        }
      }
    }

    // --- hooks -------------------------------------------------------------
    for (let i = 0; i < graphHooks.length; i++) {
      const h = graphHooks[i]!
      const field = `hooks[${i}]`
      if (!h || (h.event !== 'on_success' && h.event !== 'on_failure')) {
        add('error', 'invalid_hook_event', `Hook ${field} event must be on_success or on_failure`, { scope: 'hook', field: `${field}.event` })
      }
      if (!h || typeof h.typeCode !== 'string' || h.typeCode.trim() === '') {
        add('error', 'hook_type_unknown', `Hook ${field} has no typeCode`, { scope: 'hook', field: `${field}.typeCode` })
        continue
      }
      const def = this.nodes.get(h.typeCode)
      if (!def) {
        add('error', 'hook_type_unknown', `Hook type "${h.typeCode}" is not registered`, { scope: 'hook', field: `${field}.typeCode` })
        continue
      }
      const info = this.nodes.getInfo(h.typeCode)
      if (info && !info.available) {
        add('error', 'hook_type_unavailable', `Hook type "${h.typeCode}" is unavailable: ${info.error ?? 'unknown error'}`, {
          scope: 'hook',
          field: `${field}.typeCode`,
        })
      }
      if (info && !info.scopes.includes('hook')) {
        add('error', 'hook_scope_invalid', `Hook type "${h.typeCode}" is not allowed in hooks (scopes: ${info.scopes.join(', ')})`, {
          scope: 'hook',
          field: `${field}.typeCode`,
        })
        continue
      }
      if (typeof def.execute !== 'function') {
        add('error', 'hook_type_not_executable', `Hook type "${h.typeCode}" does not implement execute()`, { scope: 'hook', field: `${field}.typeCode` })
      }
      if (def.configSchema) {
        for (const e of validateJsonSchema(def.configSchema, h.config ?? {})) {
          add('error', 'config_invalid', `Hook ${field} config ${e.path}: ${e.message}`, { scope: 'hook', field: `${field}.config` })
        }
      }
      if (typeof def.validate === 'function') {
        try {
          const custom = await def.validate(h.config ?? {}, { nodeKey: `hook:${i}`, typeCode: h.typeCode, params: defaultParams, ...userCtx })
          if (Array.isArray(custom)) {
            for (const ci of custom) {
              if (!ci || typeof ci !== 'object') continue
              issues.push({
                level: ci.level === 'warning' ? 'warning' : 'error',
                code: typeof ci.code === 'string' && ci.code ? ci.code : 'hook_validate_failed',
                message: typeof ci.message === 'string' && ci.message ? ci.message : 'Hook validation failed',
                field: ci.field ?? `${field}.config`,
                scope: 'hook',
              })
            }
          }
        } catch (err) {
          add('error', 'hook_validate_error', `Hook ${field} validation threw: ${err instanceof Error ? err.message : String(err)}`, {
            scope: 'hook',
            field: `${field}.config`,
          })
        }
      }
      const scan = scanTemplates(h.config ?? {})
      for (const e of scan.errors) {
        add('error', 'template_syntax_error', `Hook ${field} config: ${e}`, { scope: 'hook', field: `${field}.config` })
      }
      for (const ref of scan.refs) {
        const check = checkReference(ref, { allNodeKeys: nodeKeys, allowedNodes: null, selfKey: null, defaultParams, declaredParams })
        if (!check.ok) {
          add('error', 'unknown_variable', `Hook ${field} config: ${check.message ?? `variable "${ref}" is not available`}`, {
            scope: 'hook',
            field: `${field}.config`,
          })
        }
      }
    }

    // --- isolated node warnings -------------------------------------------
    if (graphNodes.length > 1) {
      for (const [key] of byKey) {
        if ((inDegree.get(key) ?? 0) === 0 && (outDegree.get(key) ?? 0) === 0) {
          add('warning', 'isolated_node', `Node "${key}" is isolated (no incoming or outgoing edges); it runs as an independent root`, {
            nodeKey: key,
            scope: 'graph',
          })
        }
      }
    }

    return { ok: !issues.some((i) => i.level === 'error'), issues }
  }
}

export const graphPlugin: Component = {
  name: 'eps-graph',
  inject: ['nodes'],
  apply(ctx: Context) {
    const graph = new Graph(ctx.nodes)
    ctx.provide('graph', graph)
  },
}
