import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, Button, Input, InputNumber, Select, Tabs, Tooltip } from 'antd'
import {
  CheckCircleFilled,
  DeleteOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  WarningFilled,
} from '@ant-design/icons'
import type { EdgeSpec, Issue, JobDraft, NodeSpec, NodeTypeInfo } from '../../api/types'
import { InfoTip } from '../../components/InfoTip'
import { JsonField } from '../../components/JsonField'
import { SchemaForm } from '../../components/SchemaForm'
import { EmptyState, LoadingBlock } from '../../components/StateBlocks'
import { ToneTag } from '../../components/StatusTag'
import { countIssueLevels, edgeKey, NODE_KEY_PATTERN } from '../../utils/graph'
import { codeAssetConfigKey, codeAssetPathOf } from '../../utils/codeAsset'
import { buildVariableGroups, type VariableGroup } from '../../utils/variables'
import { AssetEditorModal } from './AssetEditorModal'
import { NodeAssetSection } from './NodeAssetSection'

const SCOPE_LABEL: Record<string, string> = {
  graph: '画布',
  node: '节点',
  edge: '连线',
  schedule: '运行时间',
  hook: '完成后动作',
}

export interface InspectorProps {
  draft: JobDraft
  issues: Issue[] | null
  validating: boolean
  readOnly: boolean
  dirty: boolean
  saving: boolean
  activeTab: string
  onTabChange: (key: string) => void
  selectedNodeKey: string | null
  selectedEdgeId: string | null
  nodeTypes: NodeTypeInfo[]
  /** 当前作业编码：NodeAssetSection/编辑器默认使用该作业的作业资源（job://） */
  jobCode?: string
  onSelectNode: (key: string | null) => void
  onUpdateNode: (nodeKey: string, updater: (node: NodeSpec) => NodeSpec) => void
  onRenameNode: (oldKey: string, newKey: string) => void
  onRequestRemoveNode: (nodeKey: string) => void
  onAddEdge: (from: string, to: string, condition: string) => string | null
  onUpdateEdgeCondition: (from: string, to: string, condition: string) => void
  onRequestRemoveEdge: (from: string, to: string) => void
  onSave: () => void
  onValidate: () => void
  onIssueClick: (issue: Issue) => void
  settingsContent: ReactNode
}

export function Inspector({
  draft,
  issues,
  validating,
  readOnly,
  dirty,
  saving,
  activeTab,
  onTabChange,
  selectedNodeKey,
  selectedEdgeId,
  nodeTypes,
  jobCode,
  onSelectNode,
  onUpdateNode,
  onRenameNode,
  onRequestRemoveNode,
  onAddEdge,
  onUpdateEdgeCondition,
  onRequestRemoveEdge,
  onSave,
  onValidate,
  onIssueClick,
  settingsContent,
}: InspectorProps) {
  const typeMap = new Map(nodeTypes.map((t) => [t.code, t]))
  const selectedNode = selectedNodeKey
    ? draft.graph.nodes.find((n) => n.nodeKey === selectedNodeKey) ?? null
    : null
  const selectedEdge: EdgeSpec | null = selectedEdgeId
    ? draft.graph.edges.find((e) => edgeKey(e.fromNodeKey, e.toNodeKey) === selectedEdgeId) ?? null
    : null

  const issuesBadge = issues !== null && issues.length > 0 ? `（${issues.length}）` : ''

  return (
    <div className="inspector">
      <Tabs
        activeKey={activeTab}
        onChange={onTabChange}
        className="inspector__tabs"
        items={[
          {
            key: 'node',
            label: <span data-testid="inspector-tab-node">节点配置</span>,
            children: (
              <div className="inspector__pane">
                <NodeTabContent
                  draft={draft}
                  node={selectedNode}
                  edge={selectedEdge}
                  issues={issues}
                  readOnly={readOnly}
                  nodeTypes={nodeTypes}
                  jobCode={jobCode}
                  typeMap={typeMap}
                  onSelectNode={onSelectNode}
                  onUpdateNode={onUpdateNode}
                  onRenameNode={onRenameNode}
                  onRequestRemoveNode={onRequestRemoveNode}
                  onAddEdge={onAddEdge}
                  onUpdateEdgeCondition={onUpdateEdgeCondition}
                  onRequestRemoveEdge={onRequestRemoveEdge}
                />
              </div>
            ),
          },
          {
            key: 'settings',
            label: <span data-testid="inspector-tab-settings">作业设置</span>,
            children: <div className="inspector__pane inspector__pane--settings">{settingsContent}</div>,
          },
          {
            key: 'issues',
            label: (
              <span data-testid="inspector-tab-issues">检查{issuesBadge}</span>
            ),
            children: (
              <div className="inspector__pane">
                <IssuesTab
                  issues={issues}
                  validating={validating}
                  readOnly={readOnly}
                  onValidate={onValidate}
                  onIssueClick={onIssueClick}
                />
              </div>
            ),
          },
        ]}
      />
      <div className="inspector__footer">
        <div className="inspector__footer-status" aria-live="polite">
          {dirty ? (
            <>
              <span className="dirty-dot" aria-hidden /> 有未保存的修改
            </>
          ) : (
            '草稿已保存'
          )}
        </div>
        <Tooltip title={readOnly ? '当前角色不能修改草稿' : !dirty ? '没有未保存的修改' : undefined}>
          <span>
            <Button
              type={dirty ? 'primary' : 'default'}
              icon={<SaveOutlined />}
              onClick={onSave}
              loading={saving}
              disabled={readOnly || saving || !dirty}
              data-testid="inspector-save"
            >
              {saving ? '保存中…' : '保存草稿'}
            </Button>
          </span>
        </Tooltip>
      </div>
    </div>
  )
}

/* ------------------------------- 节点配置标签页 ------------------------------- */

interface NodeTabContentProps {
  draft: JobDraft
  node: NodeSpec | null
  edge: EdgeSpec | null
  issues: Issue[] | null
  readOnly: boolean
  nodeTypes: NodeTypeInfo[]
  jobCode?: string
  typeMap: Map<string, NodeTypeInfo>
  onSelectNode: (key: string | null) => void
  onUpdateNode: (nodeKey: string, updater: (node: NodeSpec) => NodeSpec) => void
  onRenameNode: (oldKey: string, newKey: string) => void
  onRequestRemoveNode: (nodeKey: string) => void
  onAddEdge: (from: string, to: string, condition: string) => string | null
  onUpdateEdgeCondition: (from: string, to: string, condition: string) => void
  onRequestRemoveEdge: (from: string, to: string) => void
}

function NodeTabContent({
  draft,
  node,
  edge,
  issues,
  readOnly,
  nodeTypes,
  jobCode,
  typeMap,
  onSelectNode,
  onUpdateNode,
  onRenameNode,
  onRequestRemoveNode,
  onAddEdge,
  onUpdateEdgeCondition,
  onRequestRemoveEdge,
}: NodeTabContentProps) {
  useEffect(() => {
    const holder = document.querySelector(
      '.inspector__tabs .ant-tabs-body-holder, .inspector__tabs .ant-tabs-content-holder',
    )
    if (holder) holder.scrollTop = 0
  }, [node?.nodeKey, edge?.fromNodeKey, edge?.toNodeKey])

  const nodes = draft.graph.nodes
  const nodeOptions = nodes.map((n) => {
    const type = typeMap.get(n.typeCode)
    return { value: n.nodeKey, label: `${n.title || type?.displayName || n.nodeKey}（${n.nodeKey}）` }
  })
  const nodeIssues = issues && node ? issues.filter((issue) => issue.nodeKey === node.nodeKey) : []
  const variableGroups = node ? buildVariableGroups(draft, node.nodeKey, nodeTypes) : []

  return (
    <>
      {readOnly && (
        <div className="inline-note" role="note">
          当前角色仅可查看，不能修改节点配置、连线或作业设置。
        </div>
      )}
      {nodes.length > 0 && (
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="inspector-jump-node">
            选择要编辑的节点
          </label>
          <Select
            id="inspector-jump-node"
            className="full-width"
            value={node?.nodeKey ?? undefined}
            placeholder="选择要编辑的节点"
            allowClear={!readOnly}
            disabled={readOnly}
            onChange={(value) => onSelectNode(value ?? null)}
            options={nodeOptions}
            showSearch
            optionFilterProp="label"
            data-testid="inspector-jump-node"
          />
        </div>
      )}

      {edge && (
        <EdgeEditor
          key={`${edge.fromNodeKey}=>${edge.toNodeKey}`}
          edge={edge}
          readOnly={readOnly}
          onUpdateEdgeCondition={onUpdateEdgeCondition}
          onRequestRemoveEdge={onRequestRemoveEdge}
        />
      )}

      {node ? (
        <>
          <NodeConfigPanel
            key={node.nodeKey}
            draft={draft}
            node={node}
            nodeType={typeMap.get(node.typeCode)}
            nodeIssues={nodeIssues}
            variableGroups={variableGroups}
            readOnly={readOnly}
            jobCode={jobCode}
            onUpdateNode={onUpdateNode}
            onRenameNode={onRenameNode}
            onRequestRemoveNode={onRequestRemoveNode}
          />
          {!readOnly && (
            <AddEdgeForm nodes={nodes} nodeOptions={nodeOptions} onAddEdge={onAddEdge} />
          )}
        </>
      ) : !edge ? (
        <div className="inspector-overview">
          <h2 className="inspector__section-title">画布概览</h2>
          <dl className="overview-mini-grid">
            <div>
              <dt>节点</dt>
              <dd className="num">{nodes.length}</dd>
            </div>
            <div>
              <dt>连线</dt>
              <dd className="num">{draft.graph.edges.length}</dd>
            </div>
            <div>
              <dt>完成后动作</dt>
              <dd className="num">{draft.graph.hooks.length}</dd>
            </div>
          </dl>
          {nodes.length === 0 ? (
            <EmptyState
              compact
              title="还没有节点"
              description="从节点目录把节点拖入画布，或点击「添加」。"
            />
          ) : (
            <>
              <ul className="node-quick-list" aria-label="节点列表">
                {nodes.map((n) => {
                  const type = typeMap.get(n.typeCode)
                  return (
                    <li key={n.nodeKey}>
                      <button
                        type="button"
                        className="node-quick-list__item"
                        onClick={() => onSelectNode(n.nodeKey)}
                        data-testid={`inspector-node-item-${n.nodeKey}`}
                      >
                        <span className="node-quick-list__name" title={n.title || type?.displayName || n.nodeKey}>
                          {n.title || type?.displayName || n.nodeKey}
                        </span>
                        <span className="mono muted">{n.nodeKey}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
          {!readOnly && (
            <AddEdgeForm nodes={nodes} nodeOptions={nodeOptions} onAddEdge={onAddEdge} />
          )}
        </div>
      ) : (
        !readOnly && <AddEdgeForm nodes={nodes} nodeOptions={nodeOptions} onAddEdge={onAddEdge} />
      )}
    </>
  )
}

/* ------------------------------- 已选连线编辑 ------------------------------- */

function EdgeEditor({
  edge,
  readOnly,
  onUpdateEdgeCondition,
  onRequestRemoveEdge,
}: {
  edge: EdgeSpec
  readOnly: boolean
  onUpdateEdgeCondition: (from: string, to: string, condition: string) => void
  onRequestRemoveEdge: (from: string, to: string) => void
}) {
  const [condition, setCondition] = useState(edge.condition ?? '')
  useEffect(() => {
    setCondition(edge.condition ?? '')
  }, [edge.condition])
  return (
    <section className="edge-editor" aria-label="已选连线">
      <div className="edge-editor__head">
        <h2 className="inspector__section-title">已选连线</h2>
        <span className="mono edge-editor__path">
          {edge.fromNodeKey} → {edge.toNodeKey}
        </span>
      </div>
      <div className="form-field form-field--compact">
        <div className="form-field__label-row">
          <label className="form-field__label" htmlFor="edge-condition-edit">
            执行条件（可选）
          </label>
          <InfoTip label="执行条件" help="满足条件才继续，如 data.result == true；留空表示总是执行。" />
        </div>
        <Input
          id="edge-condition-edit"
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
          disabled={readOnly}
          placeholder="留空表示总是执行"
          data-testid="edge-condition-edit"
        />
      </div>
      {!readOnly && (
        <div className="edge-editor__actions">
          <Button
            size="small"
            type="primary"
            onClick={() => onUpdateEdgeCondition(edge.fromNodeKey, edge.toNodeKey, condition)}
            data-testid="edge-condition-save"
          >
            保存条件
          </Button>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            onClick={() => onRequestRemoveEdge(edge.fromNodeKey, edge.toNodeKey)}
            data-testid="edge-delete"
          >
            删除连线
          </Button>
        </div>
      )}
    </section>
  )
}

/* ------------------------------- 添加连线表单（键盘替代） ------------------------------- */

function AddEdgeForm({
  nodes,
  nodeOptions,
  onAddEdge,
}: {
  nodes: NodeSpec[]
  nodeOptions: Array<{ value: string; label: string }>
  onAddEdge: (from: string, to: string, condition: string) => string | null
}) {
  const [from, setFrom] = useState<string | undefined>(undefined)
  const [to, setTo] = useState<string | undefined>(undefined)
  const [condition, setCondition] = useState('')
  const [error, setError] = useState<string | null>(null)

  const handleAdd = (): void => {
    setError(null)
    if (!from || !to) {
      setError('请选择起点和终点节点')
      return
    }
    const err = onAddEdge(from, to, condition)
    if (err) {
      setError(err)
      return
    }
    setFrom(undefined)
    setTo(undefined)
    setCondition('')
  }

  return (
    <section className="add-edge-form" aria-label="添加连线">
      <div className="inspector__section-head">
        <h2 className="inspector__section-title">添加连线</h2>
        <InfoTip label="添加连线" help="选择起点和终点即可添加连线，不方便拖拽时用。" />
      </div>
      <div className="form-grid form-grid--edge">
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="edge-from">
            起点节点
          </label>
          <Select
            id="edge-from"
            className="full-width"
            value={from}
            onChange={(value) => setFrom(value)}
            options={nodeOptions}
            placeholder="选择起点节点"
            disabled={nodes.length === 0}
            showSearch
            optionFilterProp="label"
            data-testid="edge-from"
          />
        </div>
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="edge-to">
            终点节点
          </label>
          <Select
            id="edge-to"
            className="full-width"
            value={to}
            onChange={(value) => setTo(value)}
            options={nodeOptions}
            placeholder="选择终点节点"
            disabled={nodes.length === 0}
            showSearch
            optionFilterProp="label"
            data-testid="edge-to"
          />
        </div>
      </div>
      <div className="form-field form-field--compact">
        <div className="form-field__label-row">
          <label className="form-field__label" htmlFor="edge-condition">
            执行条件（可选）
          </label>
          <InfoTip label="执行条件" help="满足条件才继续，如 data.result == true；留空表示总是执行。" />
        </div>
        <Input
          id="edge-condition"
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
          placeholder="例如 data.result == true；留空总是执行"
          disabled={nodes.length === 0}
          data-testid="edge-condition"
        />
      </div>
      {error && (
        <p className="field-error" role="alert" data-testid="edge-error">
          {error}
        </p>
      )}
      <Button
        icon={<PlusOutlined />}
        onClick={handleAdd}
        disabled={nodes.length === 0}
        data-testid="edge-add"
      >
        添加连线
      </Button>
    </section>
  )
}

/* ------------------------------- 节点配置表单 ------------------------------- */

function NodeConfigPanel({
  draft,
  node,
  nodeType,
  nodeIssues,
  variableGroups,
  readOnly,
  jobCode,
  onUpdateNode,
  onRenameNode,
  onRequestRemoveNode,
}: {
  draft: JobDraft
  node: NodeSpec
  nodeType: NodeTypeInfo | undefined
  nodeIssues: Issue[]
  variableGroups: VariableGroup[]
  readOnly: boolean
  jobCode?: string
  onUpdateNode: (nodeKey: string, updater: (node: NodeSpec) => NodeSpec) => void
  onRenameNode: (oldKey: string, newKey: string) => void
  onRequestRemoveNode: (nodeKey: string) => void
}) {
  const [keyInput, setKeyInput] = useState(node.nodeKey)
  const [keyError, setKeyError] = useState<string | null>(null)

  // 在线编辑入口：仅 general.code / general.script，且当前用户可编辑（只读角色不渲染入口）
  const assetNodeType =
    nodeType?.code === 'general.code' || nodeType?.code === 'general.script' ? nodeType.code : null
  const assetPath = assetNodeType ? codeAssetPathOf(assetNodeType, node.config) : ''
  const assetConfigKeyName = assetNodeType ? codeAssetConfigKey(assetNodeType) : null
  const [assetEditorOpen, setAssetEditorOpen] = useState(false)
  const [assetEditorScope, setAssetEditorScope] = useState<'job' | 'personal'>('job')
  const handleAssetPathChange = (nextPath: string): void => {
    if (!assetNodeType || !assetConfigKeyName) return
    // 路径未变化时不要无谓标脏草稿；仅当需要回填新路径时才更新节点配置
    if (node.config?.[assetConfigKeyName] !== nextPath) {
      onUpdateNode(node.nodeKey, (n) => ({ ...n, config: { ...n.config, [assetConfigKeyName]: nextPath } }))
    }
  }
  const handleAssetSaved = (savedPath: string): void => {
    handleAssetPathChange(savedPath)
    setAssetEditorOpen(false)
  }

  const commitKey = (): void => {
    const next = keyInput.trim()
    if (next === node.nodeKey) {
      setKeyInput(node.nodeKey)
      setKeyError(null)
      return
    }
    if (!NODE_KEY_PATTERN.test(next)) {
      setKeyError('节点代号需以字母或下划线开头，仅包含字母、数字、下划线和连字符')
      return
    }
    if (draft.graph.nodes.some((n) => n.nodeKey === next)) {
      setKeyError(`节点代号「${next}」已存在，请更换`)
      return
    }
    setKeyError(null)
    onRenameNode(node.nodeKey, next)
  }

  const update = (partial: Partial<NodeSpec>): void => {
    onUpdateNode(node.nodeKey, (n) => ({ ...n, ...partial }))
  }

  // 通用资源锁 resource：键值对列表（键由插件定义，语义由后端解释）
  const [resourceRows, setResourceRows] = useState<Array<{ key: string; value: string }>>(() =>
    Object.entries(node.resource ?? {}).map(([key, value]) => ({ key, value })),
  )
  const committedResourceRef = useRef(JSON.stringify(node.resource ?? {}))
  const lastNodeKeyRef = useRef(node.nodeKey)
  useEffect(() => {
    const incoming = JSON.stringify(node.resource ?? {})
    if (lastNodeKeyRef.current !== node.nodeKey || incoming !== committedResourceRef.current) {
      lastNodeKeyRef.current = node.nodeKey
      committedResourceRef.current = incoming
      setResourceRows(Object.entries(node.resource ?? {}).map(([key, value]) => ({ key, value })))
    }
  }, [node.nodeKey, node.resource])

  const commitResource = (rows: Array<{ key: string; value: string }>): void => {
    const obj: Record<string, string> = {}
    for (const row of rows) {
      const k = row.key.trim()
      if (k) obj[k] = row.value
    }
    committedResourceRef.current = JSON.stringify(obj)
    onUpdateNode(node.nodeKey, (n) => ({
      ...n,
      resource: Object.keys(obj).length > 0 ? obj : undefined,
    }))
  }
  const updateResourceRows = (rows: Array<{ key: string; value: string }>): void => {
    setResourceRows(rows)
    commitResource(rows)
  }

  const configIssues = nodeIssues.filter(
    (issue) => !issue.field || issue.field === 'config' || issue.field.startsWith('config.'),
  )
  // 原始路径字段已隐藏，但其校验错误仍需在「代码文件/脚本文件」区可见（不静默丢失）
  const assetPathIssues = assetConfigKeyName
    ? nodeIssues
        .filter((issue) => {
          const field = issue.field ?? ''
          return (
            field === assetConfigKeyName ||
            field === `config.${assetConfigKeyName}` ||
            field.endsWith(`.${assetConfigKeyName}`)
          )
        })
        .map((issue) => issue.message)
    : []

  return (
    <section className="node-config" aria-label="节点配置">
      <div className="node-config__top">
        <div className="node-type-summary">
          <div className="node-type-summary__main">
            <h2 className="node-type-summary__name">{nodeType?.displayName ?? node.typeCode}</h2>
            <div
              className="muted node-type-summary__code"
              title={nodeType?.plugin ? `插件包：${nodeType.plugin.name} v${nodeType.plugin.version}` : undefined}
            >
              {nodeType?.plugin ? '由插件提供' : '系统自带'}
            </div>
          </div>
          {nodeType?.sideEffects && (
            <Tooltip
              title={
                nodeType.runInTestMode === true
                  ? '正式运行会修改外部数据或调用外部系统；测试运行也会实际执行。'
                  : '正式运行会修改外部数据或调用外部系统；试运行只预览结果。'
              }
              trigger={['hover', 'focus']}
            >
              <span className="node-side-effects-tag" tabIndex={0} aria-label="副作用说明">
                <ToneTag tone="warning" icon={<WarningFilled aria-hidden />}>
                  会修改外部数据
                </ToneTag>
              </span>
            </Tooltip>
          )}
        </div>
        {!readOnly && (
          <Button
            danger
            icon={<DeleteOutlined />}
            className="node-config__delete"
            onClick={() => onRequestRemoveNode(node.nodeKey)}
            data-testid="inspector-delete-node"
            title="删除节点（会同时删除与它相连的连线）"
          >
            删除节点
          </Button>
        )}
      </div>

      {!nodeType && (
        <Alert
          type="warning"
          showIcon
          title="该节点暂不可用"
          description="提供它的插件已停用或不可用。恢复后才能编辑或运行。"
        />
      )}
      {nodeType && !nodeType.available && (
        <Alert
          type="error"
          showIcon
          title="该节点暂不可用"
          description={
            <div>
              <p>提供它的插件异常，恢复前无法检查和运行。请联系管理员处理。</p>
              {nodeType.error && (
                <details className="tech-details">
                  <summary>技术信息（供管理员排查）</summary>
                  <pre>{nodeType.error}</pre>
                </details>
              )}
            </div>
          }
        />
      )}

      {nodeIssues.length > 0 && (
        <div className="node-issues-callout" role="alert">
          <div className="node-issues-callout__title">这个节点有 {nodeIssues.length} 个问题</div>
          <ul>
            {nodeIssues.map((issue, idx) => (
              <li key={idx} className={issue.level === 'error' ? 'is-error' : 'is-warning'}>
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="form-field form-field--compact">
        <label className="form-field__label" htmlFor="inspector-title">
          节点名称（可选）
        </label>
        <Input
          id="inspector-title"
          value={node.title ?? ''}
          onChange={(e) => update({ title: e.target.value || undefined })}
          disabled={readOnly}
          placeholder={`默认：${nodeType?.displayName ?? node.typeCode}`}
          data-testid="inspector-title"
        />
      </div>

      {assetNodeType && (
        <NodeAssetSection
          nodeTypeCode={assetNodeType}
          nodeKey={node.nodeKey}
          language={node.config?.language}
          configPath={assetPath}
          readOnly={readOnly}
          pathIssues={assetPathIssues}
          onPathChange={handleAssetPathChange}
          jobCode={jobCode}
          onOpenEditor={(scope) => {
            setAssetEditorScope(scope)
            setAssetEditorOpen(true)
          }}
        />
      )}

      <h3 className="node-config__section-title">配置项</h3>
      {nodeType ? (
        <SchemaForm
          schema={nodeType.configSchema}
          value={node.config ?? {}}
          onChange={(next) => update({ config: next })}
          issues={configIssues}
          idPrefix={`node-config-${node.nodeKey}`}
          disabled={readOnly}
          testIdPrefix="node-config"
          hiddenFields={assetConfigKeyName ? [assetConfigKeyName] : undefined}
          variableGroups={variableGroups}
        />
      ) : (
        <JsonField
          value={node.config ?? {}}
          onChange={(next) => update({ config: typeof next === 'object' && next !== null && !Array.isArray(next) ? (next as Record<string, unknown>) : {} })}
          requireObject
          rows={5}
          disabled={readOnly}
          testId="node-config-raw"
          ariaLabel="高级配置（JSON）"
        />
      )}

      <h3 className="node-config__section-title">高级设置</h3>
      <div className="form-field form-field--compact">
        <div className="form-field__label-row">
          <label className="form-field__label" htmlFor="inspector-node-key">
            节点代号（高级）
          </label>
          <InfoTip label="节点代号" help="连线引用的唯一英文代号，如 fetch_data；通常不用改，修改后相关连线会自动更新。" />
        </div>
        <Input
          id="inspector-node-key"
          className="mono-input"
          value={keyInput}
          onChange={(e) => {
            setKeyInput(e.target.value)
            if (keyError) setKeyError(null)
          }}
          onBlur={commitKey}
          onPressEnter={commitKey}
          disabled={readOnly}
          spellCheck={false}
          status={keyError ? 'error' : undefined}
          aria-invalid={keyError ? true : undefined}
          data-testid="inspector-node-key"
        />
        {keyError && (
          <p className="field-error" role="alert">
            {keyError}
          </p>
        )}
      </div>

      <div className="form-grid">
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="inspector-retry-override">
            仅此节点的重试次数
          </label>
          <InputNumber
            id="inspector-retry-override"
            className="full-width"
            min={0}
            precision={0}
            value={node.retryOverride ?? null}
            onChange={(value) => update({ retryOverride: value === null || value === undefined ? null : Number(value) })}
            disabled={readOnly}
            placeholder={`不填则使用作业默认（${draft.retryNum} 次）`}
            suffix="次"
            data-testid="inspector-retry-override"
          />
        </div>
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="inspector-retry-interval">
            仅此节点的重试间隔
          </label>
          <InputNumber
            id="inspector-retry-interval"
            className="full-width"
            min={0}
            precision={0}
            value={node.retryIntervalSeconds ?? null}
            onChange={(value) =>
              update({ retryIntervalSeconds: value === null || value === undefined ? null : Number(value) })
            }
            disabled={readOnly}
            placeholder="不填则使用默认间隔"
            suffix="秒"
            data-testid="inspector-retry-interval"
          />
        </div>
        <div className="form-field form-field--compact">
          <label className="form-field__label" htmlFor="inspector-timeout-override">
            仅此节点的最长执行时间
          </label>
          <InputNumber
            id="inspector-timeout-override"
            className="full-width"
            min={1}
            precision={0}
            value={node.timeoutOverride ?? null}
            onChange={(value) =>
              update({ timeoutOverride: value === null || value === undefined ? null : Number(value) })
            }
            disabled={readOnly}
            placeholder={`不填则使用作业默认（${draft.nodeTimeoutSeconds} 秒）`}
            suffix="秒"
            data-testid="inspector-timeout-override"
          />
        </div>
      </div>

      <div className="node-config__section-head">
        <h3 className="node-config__section-title">资源占用（高级）</h3>
        <InfoTip label="资源占用" help="同一资源名称的节点会排队执行（如共用账号都可填 olap）；留空的行忽略。" />
      </div>
      {resourceRows.length === 0 ? (
        <p className="hint-text">未设置资源占用</p>
      ) : (
        <div className="resource-list">
          {resourceRows.map((row, index) => (
            <div className="resource-row" key={index}>
              <Input
                value={row.key}
                onChange={(e) => {
                  const next = resourceRows.slice()
                  next[index] = { ...row, key: e.target.value }
                  updateResourceRows(next)
                }}
                placeholder="如 olap"
                aria-label={`资源占用 ${index + 1} 名称`}
                disabled={readOnly}
                data-testid={`resource-key-${index}`}
              />
              <Input
                value={row.value}
                onChange={(e) => {
                  const next = resourceRows.slice()
                  next[index] = { ...row, value: e.target.value }
                  updateResourceRows(next)
                }}
                placeholder="如 1"
                aria-label={`资源占用 ${index + 1} 值`}
                disabled={readOnly}
                data-testid={`resource-value-${index}`}
              />
              <Button
                type="text"
                danger
                icon={<DeleteOutlined />}
                disabled={readOnly}
                onClick={() => updateResourceRows(resourceRows.filter((_item, i) => i !== index))}
                aria-label={`删除资源占用 ${index + 1}`}
                title="删除此行"
              />
            </div>
          ))}
        </div>
      )}
      {!readOnly && (
        <Button
          size="small"
          type="dashed"
          icon={<PlusOutlined />}
          onClick={() => setResourceRows([...resourceRows, { key: '', value: '' }])}
          data-testid="resource-add"
        >
          添加资源占用
        </Button>
      )}

      {assetNodeType && (
        <AssetEditorModal
          open={assetEditorOpen}
          nodeTypeCode={assetNodeType}
          nodeKey={node.nodeKey}
          language={node.config?.language}
          initialPath={assetPath}
          jobCode={jobCode}
          initialScope={assetEditorScope}
          onClose={() => setAssetEditorOpen(false)}
          onSaved={handleAssetSaved}
        />
      )}
    </section>
  )
}

/* ------------------------------- 校验问题标签页 ------------------------------- */

function IssuesTab({
  issues,
  validating,
  readOnly,
  onValidate,
  onIssueClick,
}: {
  issues: Issue[] | null
  validating: boolean
  readOnly: boolean
  onValidate: () => void
  onIssueClick: (issue: Issue) => void
}) {
  if (validating) {
    return <LoadingBlock label="正在检查草稿…" rows={3} />
  }
  if (issues === null) {
    return (
      <EmptyState
        compact
        icon={<SafetyCertificateOutlined />}
        title="还没有检查"
        description="检查运行时间、节点设置和连线有没有问题。"
        action={
          !readOnly ? (
            <Button type="primary" onClick={onValidate} data-testid="issues-validate">
              立即检查
            </Button>
          ) : undefined
        }
      />
    )
  }
  const { errors, warnings } = countIssueLevels(issues)
  if (issues.length === 0) {
    return (
      <div className="issues-pass" role="status">
        <CheckCircleFilled className="issues-pass__icon" aria-hidden />
        <div>
          <div className="issues-pass__title">检查通过</div>
          <p className="issues-pass__desc">没有发现问题，可以发布当前草稿。</p>
        </div>
      </div>
    )
  }
  return (
    <div className="issues-panel">
      <div className="issues-panel__summary" aria-live="polite">
        <ToneTag tone={errors > 0 ? 'danger' : 'success'}>
          {errors > 0 ? `发现 ${errors} 个问题` : '没有问题'}
        </ToneTag>
        <ToneTag tone={warnings > 0 ? 'warning' : 'neutral'}>提醒 {warnings}</ToneTag>
        <span className="hint-text issues-panel__hint">
          {errors > 0 ? '有问题时需先处理后才能发布；点击问题可定位。' : '有提醒时仍可发布，请确认后继续。'}
        </span>
      </div>
      <ul className="issue-list">
        {issues.map((issue, index) => (
          <li key={`${issue.code}-${index}`}>
            <button
              type="button"
              className={`issue-item issue-item--${issue.level}`}
              onClick={() => onIssueClick(issue)}
              data-testid={`issue-item-${index}`}
            >
              <span className="issue-item__level">
                {issue.level === 'error' ? '问题' : '提醒'}
              </span>
              <span className="issue-item__message">{issue.message}</span>
              <span className="issue-item__meta">
                {[
                  issue.scope ? SCOPE_LABEL[issue.scope] ?? issue.scope : null,
                  issue.nodeKey ? `节点 ${issue.nodeKey}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || issue.code}
              </span>
              {(issue.nodeKey || issue.scope === 'schedule' || issue.scope === 'hook') && (
                <span className="issue-item__action" aria-hidden>
                  定位 →
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
