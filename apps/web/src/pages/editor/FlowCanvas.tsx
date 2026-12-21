import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'antd'
import { ApartmentOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import {
  applyNodeChanges,
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  NodeToolbar,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import type { Issue, JobDraft, NodeSpec, NodeTypeInfo } from '../../api/types'
import { InfoTip } from '../../components/InfoTip'
import { countIssuesByNode, edgeKey, nextAutoPosition } from '../../utils/graph'

type JobNodeData = {
  title: string
  typeCode: string
  typeName: string
  sideEffects: boolean
  errors: number
  warnings: number
  selected: boolean
  canDelete: boolean
  onSelect: (key: string) => void
  onRequestDelete: (key: string) => void
}

type JobFlowNode = Node<JobNodeData, 'jobNode'>

function JobNodeView({ id, data }: NodeProps<JobFlowNode>) {
  const issueText =
    data.errors > 0
      ? `，${data.errors} 个错误`
      : data.warnings > 0
        ? `，${data.warnings} 个警告`
        : ''
  return (
    <>
      {/* 选中节点的悬浮删除入口：通过 NodeToolbar 渲染在节点 DOM 之外的浮层中，
          不是 role="button" 节点内部的嵌套交互元素，触屏与鼠标均可直接点击。 */}
      <NodeToolbar
        nodeId={id}
        isVisible={data.selected && data.canDelete}
        position={Position.Top}
        align="end"
        offset={8}
        className="flow-node-toolbar"
      >
        <button
          type="button"
          className="flow-node-delete nodrag nopan"
          data-testid={`flow-node-delete-${id}`}
          aria-label={`删除节点 ${data.title}`}
          title="删除节点"
          onMouseDown={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            data.onRequestDelete(id)
          }}
        >
          <DeleteOutlined aria-hidden /> 删除节点
        </button>
      </NodeToolbar>
      <div
        className={`flow-node${data.selected ? ' is-selected' : ''}${
          data.errors > 0 ? ' has-error' : data.warnings > 0 ? ' has-warning' : ''
        }`}
        role="button"
        tabIndex={0}
        aria-pressed={data.selected}
        data-testid={`flow-node-${id}`}
        title={`${data.title} · ${data.typeName}（${data.typeCode}）${issueText}`}
        onClick={() => data.onSelect(id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            data.onSelect(id)
          }
        }}
      >
      <Handle type="target" position={Position.Left} className="flow-node__handle" />
      <div className="flow-node__head">
        <span className="flow-node__dot" aria-hidden />
        <span className="sr-only">节点：</span>
        <span className="flow-node__title" title={data.title}>
          {data.title}
        </span>
        {data.selected && <span className="flow-node__selected">已选中</span>}
      </div>
      <div className="flow-node__code mono" title={`${data.typeName}（${data.typeCode}）`}>
        {data.typeCode}
      </div>
      <div className="flow-node__foot">
        {data.sideEffects && (
          <span className="flow-node__flag flow-node__flag--warn">会修改外部数据</span>
        )}
        {data.errors > 0 && (
          <span className="flow-node__flag flow-node__flag--danger">错误 {data.errors}</span>
        )}
        {data.warnings > 0 && (
          <span className="flow-node__flag flow-node__flag--warning">警告 {data.warnings}</span>
        )}
      </div>
      <Handle type="source" position={Position.Right} className="flow-node__handle" />
      </div>
    </>
  )
}

const nodeTypes: NodeTypes = { jobNode: JobNodeView }

export interface FlowCanvasProps {
  draft: JobDraft
  nodeTypes: NodeTypeInfo[]
  issues: Issue[] | null
  selectedNodeKey: string | null
  selectedEdgeId: string | null
  onSelectNode: (key: string | null) => void
  onSelectEdge: (edgeId: string | null) => void
  onAddNodeAt: (typeCode: string, position?: { x: number; y: number }) => void
  onMoveNode: (nodeKey: string, position: { x: number; y: number }) => void
  onConnect: (from: string, to: string) => void
  /** 打开删除确认（未提供时视为只读：不显示删除入口，Delete/Backspace 不生效） */
  onRequestDeleteNode?: (nodeKey: string) => void
  showMiniMap?: boolean
  onOpenPalette?: () => void
}

function FlowCanvasInner({
  draft,
  nodeTypes: catalog,
  issues,
  selectedNodeKey,
  selectedEdgeId,
  onSelectNode,
  onSelectEdge,
  onAddNodeAt,
  onMoveNode,
  onConnect,
  onRequestDeleteNode,
  showMiniMap,
  onOpenPalette,
}: FlowCanvasProps) {
  const rf = useReactFlow()
  const [rfNodes, setRfNodes] = useState<JobFlowNode[]>([])
  const [rfEdges, setRfEdges] = useState<Edge[]>([])
  const fittedRef = useRef(false)
  const selectedKeyRef = useRef<string | null>(null)
  selectedKeyRef.current = selectedNodeKey
  const deleteRequestRef = useRef(onRequestDeleteNode)
  deleteRequestRef.current = onRequestDeleteNode

  // 选中节点后按 Delete/Backspace 打开删除确认（不会直接删除）。
  // 输入框、文本域、可编辑区域或弹层/抽屉打开时不拦截按键。
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return
      const key = selectedKeyRef.current
      const requestDelete = deleteRequestRef.current
      if (!key || !requestDelete) return
      const target = event.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
        if (
          target.closest(
            'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], .ant-select, .ant-picker, .ant-input-number',
          )
        ) {
          return
        }
      }
      if (document.querySelector('.ant-modal-wrap, .ant-drawer-open, .ant-dropdown:not(.ant-dropdown-hidden)')) {
        return
      }
      event.preventDefault()
      requestDelete(key)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const typeMap = useMemo(() => new Map(catalog.map((t) => [t.code, t])), [catalog])
  const issueCounts = useMemo(() => countIssuesByNode(issues), [issues])

  const desiredNodes = useMemo<JobFlowNode[]>(
    () =>
      draft.graph.nodes.map((node, index) => {
        const type = typeMap.get(node.typeCode)
        const counts = issueCounts[node.nodeKey]
        const pos =
          node.pos && Number.isFinite(node.pos.x) && Number.isFinite(node.pos.y)
            ? node.pos
            : nextAutoPosition(index)
        return {
          id: node.nodeKey,
          type: 'jobNode' as const,
          position: { x: pos.x, y: pos.y },
          draggable: true,
          selectable: false,
          connectable: true,
          focusable: false,
          data: {
            title: node.title || type?.displayName || node.typeCode,
            typeCode: node.typeCode,
            typeName: type?.displayName ?? node.typeCode,
            sideEffects: type?.sideEffects ?? false,
            errors: counts?.errors ?? 0,
            warnings: counts?.warnings ?? 0,
            selected: node.nodeKey === selectedNodeKey,
            canDelete: Boolean(onRequestDeleteNode),
            onSelect: onSelectNode,
            onRequestDelete: onRequestDeleteNode ?? (() => {}),
          },
        }
      }),
    [draft.graph.nodes, typeMap, issueCounts, selectedNodeKey, onSelectNode, onRequestDeleteNode],
  )

  const desiredEdges = useMemo<Edge[]>(
    () =>
      draft.graph.edges.map((edge) => {
        const id = edgeKey(edge.fromNodeKey, edge.toNodeKey)
        const selected = id === selectedEdgeId
        return {
          id,
          source: edge.fromNodeKey,
          target: edge.toNodeKey,
          label: edge.condition || undefined,
          selected,
          selectable: false,
          focusable: false,
          deletable: false,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 18,
            height: 18,
            color: selected ? '#1a1a1a' : '#c9c0b5',
          },
          style: { stroke: selected ? '#1a1a1a' : '#c9c0b5', strokeWidth: selected ? 2.5 : 1.5 },
          labelStyle: { fontSize: 11, fill: '#4a4a4a' },
          labelBgStyle: { fill: '#faf7f3', stroke: '#e8e2da' },
          labelBgPadding: [5, 2] as [number, number],
          labelBgBorderRadius: 4,
        } satisfies Edge
      }),
    [draft.graph.edges, selectedEdgeId],
  )

  useEffect(() => {
    setRfNodes(desiredNodes)
  }, [desiredNodes])

  useEffect(() => {
    setRfEdges(desiredEdges)
  }, [desiredEdges])

  // 首次加载到节点时自动适应视图
  useEffect(() => {
    if (fittedRef.current || desiredNodes.length === 0) return undefined
    fittedRef.current = true
    const timer = window.setTimeout(() => {
      void rf.fitView({ padding: 0.12, maxZoom: 1, minZoom: 0.3, duration: 0 })
    }, 80)
    return () => window.clearTimeout(timer)
  }, [desiredNodes.length, rf])

  const handleNodesChange = (changes: NodeChange<JobFlowNode>[]): void => {
    setRfNodes((prev) => applyNodeChanges(changes, prev))
  }

  const handleConnect = (connection: Connection): void => {
    if (connection.source && connection.target) onConnect(connection.source, connection.target)
  }

  const handleDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const typeCode =
      event.dataTransfer.getData('application/eps-node-type') ||
      event.dataTransfer.getData('text/plain')
    if (!typeCode) return
    const pos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY })
    onAddNodeAt(typeCode, { x: Math.max(0, pos.x - 104), y: Math.max(0, pos.y - 36) })
  }

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  const empty = draft.graph.nodes.length === 0

  return (
    <div
      className="flow-canvas"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      data-testid="editor-canvas"
    >
      <ReactFlow<JobFlowNode, Edge>
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        onNodesChange={handleNodesChange}
        onNodeDragStop={(_event, node) =>
          onMoveNode(node.id, { x: Math.round(node.position.x), y: Math.round(node.position.y) })
        }
        onConnect={handleConnect}
        onNodeClick={(_event, node) => onSelectNode(node.id)}
        onEdgeClick={(_event, edge) => onSelectEdge(edge.id)}
        onPaneClick={() => {
          onSelectNode(null)
          onSelectEdge(null)
        }}
        deleteKeyCode={null}
        multiSelectionKeyCode={null}
        selectionKeyCode={null}
        nodesDraggable
        nodesConnectable
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        minZoom={0.3}
        maxZoom={1.6}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1, minZoom: 0.3 }}
        attributionPosition="bottom-left"
        connectionLineStyle={{ stroke: '#fb8147', strokeWidth: 1.5 }}
        connectionRadius={24}
        aria-label="作业流程画布"
      >
        <Background bgColor="var(--color-bg-subtle)" color="var(--color-border)" gap={20} size={1} />
        <Controls showInteractive={false} position="bottom-right" />
        {showMiniMap && (
          <MiniMap
            pannable
            zoomable
            position="top-right"
            nodeColor={(node) => {
              const d = node.data as JobNodeData
              if (d.selected) return '#1a1a1a'
              if (d.errors > 0) return '#c0362c'
              if (d.warnings > 0) return '#8a5300'
              return '#d8d1c8'
            }}
            maskColor="rgba(26, 22, 18, 0.08)"
            style={{
              width: 132,
              height: 84,
              background: '#ffffff',
              border: '1px solid var(--color-border)',
              borderRadius: 6,
            }}
          />
        )}
      </ReactFlow>
      {empty && (
        <div className="canvas-empty" role="note">
          <div className="canvas-empty__icon" aria-hidden>
            <ApartmentOutlined />
          </div>
          <div className="canvas-empty__title">还没有节点</div>
          <p className="canvas-empty__desc">从节点目录拖入节点，或点击「添加」。</p>
          {onOpenPalette && (
            <Button type="primary" icon={<PlusOutlined />} onClick={onOpenPalette}>
              打开节点目录
            </Button>
          )}
        </div>
      )}
      <div className="canvas-hint">
        <InfoTip label="画布操作" help="拖动节点调整位置，拖动圆点连线，滚轮缩放。" />
      </div>
    </div>
  )
}

export function FlowCanvas(props: FlowCanvasProps) {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} />
    </ReactFlowProvider>
  )
}

export type { NodeSpec }
