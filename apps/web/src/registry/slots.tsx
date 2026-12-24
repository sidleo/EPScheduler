import type { ComponentType } from 'react'
import { Button, Tooltip } from 'antd'
import type { ExtensionSlotKind, RerunScope } from '../api/types'
import type { RunArtifact } from '../utils/artifacts'
import { formatArtifactRerunParams } from '../utils/rerun'
import { EXTENSION_SLOT_KINDS } from '../utils/extensionSlots'

export { EXTENSION_SLOT_KINDS }

/**
 * 内置 slot 注册表：内置贡献与外部插件贡献共用同一套 slot kind 语义
 * （run.detail.actions / run.artifact.renderer / job.settings.sections）。
 * 内置组件直接由 React 渲染；外部 slot 由 ExtensionSlotFrame 以 iframe + postMessage 同源协议承载。
 */
export interface BuiltinSlotContribution {
  id: string
  slot: ExtensionSlotKind
  title: string
  component: ComponentType<any>
}

export interface ArtifactCardSlotProps {
  artifact: RunArtifact
  index: number
  canRerunRun: boolean
  onRerun: (nodeKey: string, paramsText: string) => void
}

export function ArtifactCardSlot({ artifact, index, canRerunRun, onRerun }: ArtifactCardSlotProps) {
  return (
    <li key={artifact.id} className="run-artifact" data-testid={`run-artifact-${index}`}>
      <div className="run-artifact__main">
        <div className="run-artifact__title">
          <span className="run-artifact__name">{artifact.name}</span>
          {artifact.kind && <span className="small-text muted">{artifact.kind}</span>}
        </div>
        {artifact.description && <p className="run-artifact__desc">{artifact.description}</p>}
        <div className="run-artifact__meta">
          <span>
            节点：<span className="mono">{artifact.nodeTitle}</span>
            {artifact.nodeTitle !== artifact.nodeKey ? (
              <span className="muted">（{artifact.nodeKey}）</span>
            ) : null}
          </span>
        </div>
      </div>
      <div className="run-artifact__actions">
        <a
          href={artifact.url}
          target="_blank"
          rel="noopener noreferrer"
          className="row-link"
          data-testid={`run-artifact-open-${index}`}
          aria-label={`在新窗口打开 ${artifact.name}`}
        >
          打开预览/下载
        </a>
        {canRerunRun && artifact.rerun && (
          <Button
            size="small"
            onClick={() => {
              if (!artifact.rerun) return
              onRerun(artifact.rerun.nodeKey, formatArtifactRerunParams(artifact.rerun))
            }}
            data-testid={`run-artifact-rerun-${index}`}
          >
            重新执行该节点
          </Button>
        )}
      </div>
    </li>
  )
}

export interface NodeRerunActionsSlotProps {
  nodeKey: string
  onRerun: (scope: RerunScope) => void
}

export function NodeRerunActionsSlot({ nodeKey, onRerun }: NodeRerunActionsSlotProps) {
  return (
    <div className="run-node-actions" data-testid="run-node-actions">
      <div className="run-node-actions__buttons">
        <Tooltip title="重新执行该节点及其下游节点，其余已完成节点复用原结果">
          <Button
            size="small"
            onClick={() => onRerun('downstream')}
            data-testid="run-rerun-downstream"
          >
            从此节点继续运行
          </Button>
        </Tooltip>
        <Tooltip title="只重新执行该节点，其余已完成节点复用原结果">
          <Button
            size="small"
            onClick={() => onRerun('node')}
            data-testid="run-rerun-node"
          >
            仅重跑此节点
          </Button>
        </Tooltip>
      </div>
      <p className="hint-text">
        重跑会新建一次运行并复用其余已完成节点的结果；正式运行可能产生真实副作用。
      </p>
      <span className="sr-only">当前节点：{nodeKey}</span>
    </div>
  )
}

const DEFAULT_BUILTINS: readonly BuiltinSlotContribution[] = [
  {
    id: 'artifact-card',
    slot: 'run.artifact.renderer',
    title: '产物卡片',
    component: ArtifactCardSlot,
  },
  {
    id: 'node-rerun-actions',
    slot: 'run.detail.actions',
    title: '节点重跑动作',
    component: NodeRerunActionsSlot,
  },
]

const builtinSlots = new Map<string, BuiltinSlotContribution>()

function slotKey(slot: ExtensionSlotKind, id: string): string {
  return `${slot}:${id}`
}

function registerDefaults(): void {
  builtinSlots.clear()
  for (const contribution of DEFAULT_BUILTINS) {
    builtinSlots.set(slotKey(contribution.slot, contribution.id), contribution)
  }
}

/** 注册内置 slot 贡献；同 slot/id 重复注册报错；返回幂等 disposer（仅移除自己注册的贡献）。 */
export function registerBuiltinSlot(contribution: BuiltinSlotContribution): () => void {
  const key = slotKey(contribution.slot, contribution.id)
  if (builtinSlots.has(key)) throw new Error(`slot contribution already registered: ${key}`)
  builtinSlots.set(key, contribution)
  return () => {
    if (builtinSlots.get(key) === contribution) builtinSlots.delete(key)
  }
}

export function listBuiltinSlots(kind: ExtensionSlotKind): BuiltinSlotContribution[] {
  return [...builtinSlots.values()].filter((contribution) => contribution.slot === kind)
}

/** 测试辅助：恢复到初始内置贡献（清掉测试中额外注册的贡献）。 */
export function resetBuiltinSlotsForTest(): void {
  registerDefaults()
}

registerDefaults()
