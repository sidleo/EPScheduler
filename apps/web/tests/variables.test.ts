import { describe, expect, it } from 'vitest'
import type { EdgeSpec, JobDraft, NodeSpec, NodeTypeInfo } from '../src/api/types'
import {
  ancestorNodeKeys,
  buildVariableGroups,
  declaredNodeOutputs,
  insertTemplateAtCursor,
  isInsideJsonString,
} from '../src/utils/variables'

function node(nodeKey: string, typeCode: string, patch: Partial<NodeSpec> = {}): NodeSpec {
  return { nodeKey, typeCode, config: {}, ...patch }
}

function typeInfo(code: string, outputs: string[]): NodeTypeInfo {
  return {
    code,
    category: 'test',
    displayName: `${code} 节点`,
    description: '',
    version: '1.0.0',
    configSchema: {},
    outputs,
    docs: '',
    sideEffects: false,
    scopes: ['flow', 'hook'],
    runInTestMode: false,
    available: true,
    error: null,
    plugin: null,
  }
}

function draftWith(nodes: NodeSpec[], edges: EdgeSpec[], defaultParams: Record<string, unknown> = {}): JobDraft {
  return {
    name: 'test',
    description: '',
    group: '',
    tags: [],
    owner: 'owner',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    schedules: [{ kind: 'manual', timezone: 'Asia/Shanghai' }],
    concurrency: { policy: 'skip', queueLimit: 1, maxParallelNodes: -1 },
    defaultParams,
    retryNum: 0,
    nodeTimeoutSeconds: 30,
    runTimeoutSeconds: 60,
    graph: { nodes, edges, hooks: [] },
  }
}

describe('ancestorNodeKeys', () => {
  const nodes = [node('a', 'x'), node('b', 'x'), node('c', 'x'), node('d', 'x'), node('target', 'x')]
  const edges: EdgeSpec[] = [
    { fromNodeKey: 'a', toNodeKey: 'b' },
    { fromNodeKey: 'b', toNodeKey: 'target' },
    { fromNodeKey: 'a', toNodeKey: 'c' },
    { fromNodeKey: 'c', toNodeKey: 'target' },
    { fromNodeKey: 'd', toNodeKey: 'b' },
  ]

  it('returns transitive ancestors ordered closest-first then graph order', () => {
    expect(ancestorNodeKeys(nodes, edges, 'target')).toEqual(['b', 'c', 'a', 'd'])
  })

  it('excludes downstream and unrelated nodes and handles a node without upstream', () => {
    expect(ancestorNodeKeys(nodes, edges, 'a')).toEqual([])
    expect(ancestorNodeKeys(nodes, edges, 'missing')).toEqual([])
  })

  it('is cycle-safe', () => {
    const cyclic: EdgeSpec[] = [
      { fromNodeKey: 'a', toNodeKey: 'b' },
      { fromNodeKey: 'b', toNodeKey: 'a' },
      { fromNodeKey: 'a', toNodeKey: 'target' },
    ]
    expect(ancestorNodeKeys(nodes, cyclic, 'target')).toEqual(['a', 'b'])
  })
})

describe('declaredNodeOutputs / buildVariableGroups', () => {
  const nodes = [
    node('p0', 'general.code', { title: '参数准备', config: { output_keys: ['date', 'run_hhmm', 'bad key'] } }),
    node('kpi', 'yh.olap_sql_query', { config: {} }),
    node('render', 'general.code', { config: {} }),
    node('unrelated', 'general.code', { config: {} }),
  ]
  const edges: EdgeSpec[] = [
    { fromNodeKey: 'p0', toNodeKey: 'kpi' },
    { fromNodeKey: 'p0', toNodeKey: 'render' },
    { fromNodeKey: 'kpi', toNodeKey: 'render' },
  ]
  const types = [
    typeInfo('general.code', ['rows_affected', '_result']),
    typeInfo('yh.olap_sql_query', ['rows', 'columns', 'rowcount']),
  ]

  it('merges static outputs and dynamic output_keys, skipping invalid identifiers', () => {
    expect(declaredNodeOutputs(nodes[0], types[0])).toEqual(['rows_affected', '_result', 'date', 'run_hhmm'])
    expect(declaredNodeOutputs(nodes[1], types[1])).toEqual(['rows', 'columns', 'rowcount'])
    expect(declaredNodeOutputs(undefined, undefined)).toEqual([])
  })

  it('builds upstream groups only for ancestors, then job params and built-ins', () => {
    const draft = draftWith(nodes, edges, { env: 'prod', 'bad key': 'x' })
    const groups = buildVariableGroups(draft, 'render', types)
    expect(groups.map((group) => group.id)).toEqual(['node:p0', 'node:kpi', 'params', 'builtin'])
    expect(groups[0]!.label).toContain('参数准备')
    expect(groups[0]!.options.map((item) => item.ref)).toEqual([
      'p0.data',
      'p0.data.rows_affected',
      'p0.data._result',
      'p0.data.date',
      'p0.data.run_hhmm',
    ])
    expect(groups[1]!.options.map((item) => item.ref)).toEqual([
      'kpi.data',
      'kpi.data.rows',
      'kpi.data.columns',
      'kpi.data.rowcount',
    ])
    expect(groups[2]!.options.map((item) => item.ref)).toEqual(['params', 'params.env'])
    expect(groups[3]!.options.some((item) => item.ref === 'date')).toBe(true)
    expect(groups.some((group) => group.id === 'node:unrelated')).toBe(false)
    expect(groups.some((group) => group.id === 'node:render')).toBe(false)
  })

  it('omits the params group when there are no valid job params and still provides built-ins', () => {
    const groups = buildVariableGroups(draftWith(nodes, edges), 'render', types)
    expect(groups.map((group) => group.id)).toEqual(['node:p0', 'node:kpi', 'builtin'])
    const rootGroups = buildVariableGroups(draftWith(nodes, edges), 'p0', types)
    expect(rootGroups.map((group) => group.id)).toEqual(['builtin'])
  })
})

describe('insertTemplateAtCursor', () => {
  it('inserts into plain text at the caret and replaces a selection', () => {
    expect(insertTemplateAtCursor("where dt = ''", { start: 12, end: 12 }, 'p0.data.date')).toEqual({
      value: "where dt = '${p0.data.date}'",
      cursor: 27,
    })
    expect(insertTemplateAtCursor('prefix SUFFIX', { start: 7, end: 13 }, 'kpi.data.rows')).toEqual({
      value: 'prefix ${kpi.data.rows}',
      cursor: 23,
    })
  })

  it('adds quotes in JSON outside a string, but inserts raw token inside a string', () => {
    expect(insertTemplateAtCursor('{"date": }', { start: 9, end: 9 }, 'p0.data.date', 'json')).toEqual({
      value: '{"date": "${p0.data.date}"}',
      cursor: 26,
    })
    expect(insertTemplateAtCursor('{"date": ""}', { start: 10, end: 10 }, 'p0.data.date', 'json')).toEqual({
      value: '{"date": "${p0.data.date}"}',
      cursor: 25,
    })
    expect(insertTemplateAtCursor('{"date": ""}', { start: 10, end: 10 }, 'p0.data.date', 'json').value).toBe(
      '{"date": "${p0.data.date}"}',
    )
  })

  it('detects JSON string context including escaped quotes', () => {
    expect(isInsideJsonString('{"a": "x"}', 8)).toBe(true)
    expect(isInsideJsonString('{"a": "x"}', 11)).toBe(false)
    expect(isInsideJsonString('{"a": "x\\"y"}', 10)).toBe(true)
    expect(isInsideJsonString('prefix', 3)).toBe(false)
  })

  it('clamps out-of-range selections', () => {
    expect(insertTemplateAtCursor('abc', { start: 99, end: 99 }, 'date')).toEqual({
      value: 'abc${date}',
      cursor: 10,
    })
    expect(insertTemplateAtCursor('', { start: 0, end: 0 }, 'date')).toEqual({ value: '${date}', cursor: 7 })
  })
})
