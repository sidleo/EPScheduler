/**
 * 契约数据形状的测试夹具（仅按 docs/api-contract.md 构造，不引用内部实现）。
 */

export interface ScheduleSpec {
  kind: 'manual' | 'cron' | 'interval' | 'date'
  timezone: string
  cron?: string
  misfireGraceSeconds?: number
  coalesce?: boolean
  intervalSeconds?: number
  runDate?: string
}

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
  /** Optional multi-schedule form; when present the server accepts it as authoritative. */
  schedules?: ScheduleSpec[]
  concurrency: ConcurrencySpec
  defaultParams: Record<string, unknown>
  retryNum: number
  nodeTimeoutSeconds: number
  runTimeoutSeconds: number
  graph: { nodes: NodeSpec[]; edges: EdgeSpec[]; hooks: HookSpec[] }
}

export function makeDraft(overrides: Partial<JobDraft> = {}): JobDraft {
  return {
    name: '测试作业',
    description: '合成测试夹具',
    group: 'tests',
    tags: ['synthetic'],
    owner: 'tester',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'skip', queueLimit: 5, maxParallelNodes: -1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }
}

export function noopNode(nodeKey = 'n1', config: Record<string, unknown> = { message: 'hello' }): NodeSpec {
  return { nodeKey, typeCode: 'general.noop', title: `noop ${nodeKey}`, config }
}

/** 单节点 noop 作业草稿（test 模式可成功执行）。 */
export function singleNoopDraft(overrides: Partial<JobDraft> = {}, nodeConfig: Record<string, unknown> = {}): JobDraft {
  return makeDraft({
    ...overrides,
    graph: {
      nodes: [noopNode('n1', { message: 'hello', output: { ok: true }, ...nodeConfig })],
      edges: [],
      hooks: [],
    },
  })
}

let seq = 0
/** 生成一次运行内唯一的作业 code（只含小写字母、数字、连字符）。 */
export function uniqueCode(prefix = 't'): string {
  seq += 1
  return `${prefix}-${Date.now().toString(36)}-${seq}`.toLowerCase()
}

export const TERMINAL_RUN_STATUSES = ['success', 'failed', 'cancelled', 'interrupted'] as const
export const TERMINAL_NODE_STATUSES = ['success', 'failed', 'skipped', 'cancelled'] as const
