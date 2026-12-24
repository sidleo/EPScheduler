import { useEffect, useMemo } from 'react'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import type { EdgeSpec, NodeRun, NodeSpec, NodeStatus } from '../../api/types'
import { NODE_STATUS_LABEL } from '../../utils/format'
import { ensureNodePositions, nextAutoPosition } from '../../utils/graph'
import { NodeStatusIcon } from '../../components/StatusTag'
import { reusedNodeLabel } from '../../utils/rerun'

type RunNodeData = {
  title: string
  typeCode: string
  status: NodeStatus
  attempts: number
  reusedLabel: string | null
  selected: boolean
  onSelect: (key: string) => void
}

type RunFlowNode = Node<RunNodeData, 'runNode'>

function RunNodeView({ id, data }: NodeProps<RunFlowNode>) {
  const label = NODE_STATUS_LABEL[data.status] ?? data.status
  return (
    <div
      className={`run-node run-node--${data.status}${data.selected ? ' is-selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={data.selected}
      data-testid={`run-node-${id}`}
      title={`${data.title} · ${data.typeCode} · ${label}`}
      onClick={() => data.onSelect(id)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          data.onSelect(id)
        }
      }}
    >
      <span className="run-node__icon" aria-hidden>
        {NodeStatusIcon({ status: data.status })}
      </span>
      <span className="sr-only">节点：</span>
      <div className="run-node__body">
        <div className="run-node__title" title={data.title}>
          {data.title}
        </div>
        <div className="run-node__meta">
          <span className="mono run-node__code" title={data.typeCode}>
            {data.typeCode}
          </span>
          <span className="run-node__status">{label}</span>
          {data.attempts > 1 && <span className="run-node__attempts">尝试 {data.attempts} 次</span>}
          {data.reusedLabel && <span className="run-node__reused">{data.reusedLabel}</span>}
        </div>
      </div>
      <Handle type="target" position={Position.Left} isConnectable={false} className="run-node__handle" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="run-node__handle" />
    </div>
  )
}

const nodeTypes: NodeTypes = { runNode: RunNodeView }

export interface RunDagProps {
  nodes: NodeRun[]
  graphNodes: NodeSpec[] | null
  edges: EdgeSpec[]
  selectedKey: string | null
  onSelect: (nodeKey: string) => void
}

function RunDagInner({ nodes, graphNodes, edges, selectedKey, onSelect }: RunDagProps) {
  const rf = useReactFlow()

  const positions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>()
    if (graphNodes && graphNodes.length > 0) {
      for (const [key, pos] of ensureNodePositions(graphNodes)) map.set(key, pos)
    }
    nodes.forEach((node, index) => {
      if (!map.has(node.nodeKey)) map.set(node.nodeKey, nextAutoPosition(index))
    })
    return map
  }, [graphNodes, nodes])

  const flowNodes = useMemo<RunFlowNode[]>(
    () =>
      nodes.map((node, index) => ({
        id: node.nodeKey,
        type: 'runNode',
        position: positions.get(node.nodeKey) ?? nextAutoPosition(index),
        data: {
          title: node.title,
          typeCode: node.typeCode,
          status: node.status,
          attempts: node.attempts,
          reusedLabel: reusedNodeLabel(node),
          selected: node.nodeKey === selectedKey,
          onSelect,
        },
        draggable: false,
        connectable: false,
        selectable: false,
        focusable: false,
      })),
    [nodes, positions, selectedKey, onSelect],
  )

  const statusByKey = useMemo(() => {
    const map = new Map<string, NodeStatus>()
    for (const node of nodes) map.set(node.nodeKey, node.status)
    return map
  }, [nodes])

  const flowEdges = useMemo<Edge[]>(() => {
    const present = new Set(nodes.map((n) => n.nodeKey))
    return edges
      .filter((edge) => present.has(edge.fromNodeKey) && present.has(edge.toNodeKey))
      .map((edge) => {
        const targetStatus = statusByKey.get(edge.toNodeKey)
        const animated = targetStatus === 'running' || targetStatus === 'pending'
        return {
          id: `${edge.fromNodeKey}=>${edge.toNodeKey}`,
          source: edge.fromNodeKey,
          target: edge.toNodeKey,
          label: edge.condition || undefined,
          animated: targetStatus === 'running' && animated,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: '#c9c0b5' },
          style: { stroke: '#c9c0b5', strokeWidth: 1.5 },
          labelStyle: { fontSize: 11, fill: '#4a4a4a' },
          labelBgStyle: { fill: '#faf7f3' },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 3,
          selectable: false,
          focusable: false,
        } satisfies Edge
      })
  }, [edges, nodes, statusByKey])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void rf.fitView({ padding: 0.14, maxZoom: 1, minZoom: 0.3, duration: 0 })
    }, 40)
    return () => window.clearTimeout(timer)
  }, [rf, nodes.length, graphNodes])

  return (
    <div className="run-dag-flow" data-testid="run-dag">
      <ReactFlow<RunFlowNode, Edge>
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.14, maxZoom: 1, minZoom: 0.3 }}
        minZoom={0.3}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        panOnScroll
        zoomOnScroll
        zoomOnPinch
        preventScrolling={false}
        attributionPosition="bottom-left"
        aria-label="运行流程（只读）"
      >
        <Background gap={20} size={1} color="#e8e2da" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </div>
  )
}

export function RunDag(props: RunDagProps) {
  return (
    <ReactFlowProvider>
      <RunDagInner {...props} />
    </ReactFlowProvider>
  )
}
