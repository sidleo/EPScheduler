import { describe, expect, it } from 'vitest'
import {
  addEdgeToGraph,
  countIssueLevels,
  countIssuesByNode,
  createNodeFromType,
  edgeKey,
  nextAutoPosition,
  removeEdgeFromGraph,
  removeNodeFromGraph,
  renameNodeInGraph,
  topologicalOrder,
  uniqueNodeKey,
  updateEdgeInGraph,
  validateNewEdge,
} from '../src/utils/graph'
import type { NodeSpec, NodeTypeInfo } from '../src/api/types'

const keys = (...list: string[]): Array<Pick<NodeSpec, 'nodeKey'>> => list.map((nodeKey) => ({ nodeKey }))
const edges = (...pairs: Array<[string, string]>) =>
  pairs.map(([fromNodeKey, toNodeKey]) => ({ fromNodeKey, toNodeKey }))

describe('uniqueNodeKey / createNodeFromType', () => {
  it('按类型尾段生成唯一节点键', () => {
    expect(uniqueNodeKey('general.http_request', [])).toBe('http_request')
    expect(uniqueNodeKey('general.http_request', keys('http_request'))).toBe('http_request_2')
    expect(uniqueNodeKey('general.http_request', keys('http_request', 'http_request_2'))).toBe('http_request_3')
    expect(uniqueNodeKey('general.4x-worker', [])).toBe('n_4x_worker')
  })

  it('创建节点时带上默认配置与坐标', () => {
    const type: NodeTypeInfo = {
      code: 'general.noop',
      category: '通用',
      displayName: '空操作',
      description: '',
      version: '1.0.0',
      configSchema: { type: 'object', properties: { message: { type: 'string', default: '空操作' } } },
      outputs: [],
      docs: '',
      sideEffects: false,
      scopes: ['flow', 'hook'],
      runInTestMode: false,
      available: true,
      error: null,
      plugin: null,
    }
    const node = createNodeFromType(type, keys('noop'))
    expect(node.nodeKey).toBe('noop_2')
    expect(node.typeCode).toBe('general.noop')
    expect(node.config).toEqual({ message: '空操作' })
    expect(node.pos).toEqual(nextAutoPosition(1))
    expect(nextAutoPosition(3)).toEqual({ x: 56, y: 196 })
  })
})

describe('validateNewEdge', () => {
  const nodes = keys('a', 'b', 'c')
  it('拒绝空端点、自环、不存在的节点与重复连线', () => {
    expect(validateNewEdge(nodes, [], '', 'b')).toEqual({ ok: false, message: '请选择起点和终点节点' })
    expect(validateNewEdge(nodes, [], 'a', 'a')).toEqual({ ok: false, message: '不能将节点连接到自身' })
    expect(validateNewEdge(nodes, [], 'a', 'zzz')).toEqual({ ok: false, message: '起点或终点节点不存在' })
    expect(validateNewEdge(nodes, edges(['a', 'b']), 'a', 'b')).toEqual({ ok: false, message: '这两个节点之间已存在连线' })
    expect(validateNewEdge(nodes, [], 'a', 'b')).toEqual({ ok: true })
  })

  it('拒绝形成环路的连线（含间接环）', () => {
    const graphEdges = edges(['a', 'b'], ['b', 'c'])
    const result = validateNewEdge(nodes, graphEdges, 'c', 'a')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('循环')
    expect(validateNewEdge(nodes, graphEdges, 'c', 'b').ok).toBe(false)
    expect(validateNewEdge(nodes, graphEdges, 'a', 'c').ok).toBe(true)
  })
})

describe('图变更纯函数', () => {
  const graph = {
    nodes: [
      { nodeKey: 'a', typeCode: 'general.noop', config: {} },
      { nodeKey: 'b', typeCode: 'general.noop', config: {} },
      { nodeKey: 'c', typeCode: 'general.noop', config: {} },
    ],
    edges: [
      { fromNodeKey: 'a', toNodeKey: 'b', condition: null },
      { fromNodeKey: 'b', toNodeKey: 'c', condition: 'data.ok == true' },
    ],
    hooks: [],
  }

  it('添加/更新/删除连线不会修改原对象', () => {
    const added = addEdgeToGraph(graph, 'a', 'c', '  x > 1  ')
    expect(added.edges).toHaveLength(3)
    expect(added.edges[2]).toEqual({ fromNodeKey: 'a', toNodeKey: 'c', condition: 'x > 1' })
    expect(graph.edges).toHaveLength(2)
    const updated = updateEdgeInGraph(graph, 'a', 'b', '  ')
    expect(updated.edges[0].condition).toBeNull()
    const removed = removeEdgeFromGraph(graph, 'b', 'c')
    expect(removed.edges.map((e) => edgeKey(e.fromNodeKey, e.toNodeKey))).toEqual(['a=>b'])
  })

  it('删除节点会同时移除相连连线，重命名会同步连线', () => {
    const removed = removeNodeFromGraph(graph, 'b')
    expect(removed.nodes.map((n) => n.nodeKey)).toEqual(['a', 'c'])
    expect(removed.edges).toHaveLength(0)
    const renamed = renameNodeInGraph(graph, 'b', 'b2')
    expect(renamed.nodes.map((n) => n.nodeKey)).toEqual(['a', 'b2', 'c'])
    expect(renamed.edges.map((e) => edgeKey(e.fromNodeKey, e.toNodeKey))).toEqual(['a=>b2', 'b2=>c'])
    expect(graph.nodes.map((n) => n.nodeKey)).toEqual(['a', 'b', 'c'])
  })

  it('拓扑排序保持依赖顺序并容忍环路', () => {
    expect(topologicalOrder(graph.nodes, graph.edges)).toEqual(['a', 'b', 'c'])
    const cyclic = { nodes: keys('x', 'y'), edges: edges(['x', 'y'], ['y', 'x']) }
    expect(topologicalOrder(cyclic.nodes, cyclic.edges).sort()).toEqual(['x', 'y'])
  })
})

describe('校验问题统计', () => {
  const issues = [
    { level: 'error' as const, code: 'a', message: '节点 a 缺配置', nodeKey: 'a', field: 'config.url' },
    { level: 'warning' as const, code: 'b', message: '节点 a 警告', nodeKey: 'a' },
    { level: 'error' as const, code: 'c', message: '画布无节点' },
  ]
  it('按节点与级别计数', () => {
    expect(countIssuesByNode(issues)).toEqual({ a: { errors: 1, warnings: 1 } })
    expect(countIssuesByNode(null)).toEqual({})
    expect(countIssueLevels(issues)).toEqual({ errors: 2, warnings: 1 })
    expect(countIssueLevels(null)).toEqual({ errors: 0, warnings: 0 })
  })
})
