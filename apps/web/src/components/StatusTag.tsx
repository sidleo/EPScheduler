import type { ReactNode } from 'react'
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  ExclamationCircleFilled,
  LoadingOutlined,
  MinusCircleOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { Tag } from 'antd'
import type { NodeStatus, PluginInfo, Role, RunMode, RunStatus, TriggerType } from '../api/types'
import {
  MODE_LABEL,
  NODE_STATUS_LABEL,
  PLUGIN_STATUS_LABEL,
  ROLE_LABEL,
  RUN_STATUS_LABEL,
  TRIGGER_TYPE_LABEL,
  type StatusTone,
} from '../utils/format'

interface ToneTagProps {
  tone: StatusTone
  icon?: ReactNode
  children: ReactNode
  dashed?: boolean
  className?: string
  testId?: string
  title?: string
}

export function ToneTag({ tone, icon, children, dashed, className, testId, title }: ToneTagProps) {
  return (
    <Tag
      className={`status-tag status-tag--${tone}${dashed ? ' status-tag--dashed' : ''}${className ? ` ${className}` : ''}`}
      icon={icon}
      data-testid={testId}
      title={title}
      variant="filled"
    >
      {children}
    </Tag>
  )
}

export function RunStatusIcon({ status }: { status: RunStatus }): ReactNode {
  switch (status) {
    case 'pending':
      return <ClockCircleOutlined aria-hidden />
    case 'running':
      return <LoadingOutlined aria-hidden className="status-tag__spin" />
    case 'success':
      return <CheckCircleFilled aria-hidden />
    case 'failed':
      return <CloseCircleFilled aria-hidden />
    case 'cancelled':
      return <StopOutlined aria-hidden />
    case 'interrupted':
      return <ExclamationCircleFilled aria-hidden />
    default:
      return <MinusCircleOutlined aria-hidden />
  }
}

export function NodeStatusIcon({ status }: { status: NodeStatus }): ReactNode {
  switch (status) {
    case 'pending':
      return <ClockCircleOutlined aria-hidden />
    case 'running':
      return <LoadingOutlined aria-hidden className="status-tag__spin" />
    case 'success':
      return <CheckCircleFilled aria-hidden />
    case 'failed':
      return <CloseCircleFilled aria-hidden />
    case 'skipped':
      return <MinusCircleOutlined aria-hidden />
    case 'cancelled':
      return <StopOutlined aria-hidden />
    default:
      return <MinusCircleOutlined aria-hidden />
  }
}

const RUN_TONE: Record<RunStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  success: 'success',
  failed: 'danger',
  cancelled: 'neutral',
  interrupted: 'warning',
}

export function RunStatusTag({ status, testId }: { status: RunStatus; testId?: string }) {
  return (
    <ToneTag tone={RUN_TONE[status]} icon={<RunStatusIcon status={status} />} testId={testId}>
      {RUN_STATUS_LABEL[status] ?? status}
    </ToneTag>
  )
}

const NODE_TONE: Record<NodeStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  success: 'success',
  failed: 'danger',
  skipped: 'neutral',
  cancelled: 'neutral',
}

export function NodeStatusTag({ status, testId }: { status: NodeStatus; testId?: string }) {
  return (
    <ToneTag
      tone={NODE_TONE[status] ?? 'neutral'}
      icon={<NodeStatusIcon status={status} />}
      dashed={status === 'skipped'}
      testId={testId}
    >
      {NODE_STATUS_LABEL[status] ?? status}
    </ToneTag>
  )
}

const PLUGIN_TONE: Record<PluginInfo['status'], StatusTone> = {
  active: 'success',
  disabled: 'neutral',
  failed: 'danger',
}

export function PluginStatusTag({ status }: { status: PluginInfo['status'] }) {
  return (
    <ToneTag
      tone={PLUGIN_TONE[status] ?? 'neutral'}
      icon={
        status === 'active' ? (
          <CheckCircleFilled aria-hidden />
        ) : status === 'failed' ? (
          <CloseCircleFilled aria-hidden />
        ) : (
          <StopOutlined aria-hidden />
        )
      }
    >
      {PLUGIN_STATUS_LABEL[status] ?? status}
    </ToneTag>
  )
}

export function EnabledTag({ enabled }: { enabled: boolean }) {
  return (
    <ToneTag
      tone={enabled ? 'success' : 'neutral'}
      icon={enabled ? <CheckCircleFilled aria-hidden /> : <StopOutlined aria-hidden />}
    >
      {enabled ? '已启用' : '已停用'}
    </ToneTag>
  )
}

export function RevisionTag({
  revisionNo,
  dirty,
}: {
  revisionNo: number | null
  dirty: boolean
}) {
  if (revisionNo === null || revisionNo === undefined) {
    return (
      <ToneTag tone="neutral" icon={<MinusCircleOutlined aria-hidden />}>
        未发布
      </ToneTag>
    )
  }
  if (dirty) {
    return (
      <ToneTag tone="warning" icon={<ExclamationCircleFilled aria-hidden />} title={`第 ${revisionNo} 版已发布；当前草稿有修改尚未发布`}>
        第 {revisionNo} 版 · 有修改未发布
      </ToneTag>
    )
  }
  return (
    <ToneTag tone="success" icon={<CheckCircleFilled aria-hidden />} title={`已发布的内容与当前草稿一致（第 ${revisionNo} 版）`}>
      第 {revisionNo} 版 · 已发布
    </ToneTag>
  )
}

export function ModeTag({ mode }: { mode: RunMode }) {
  return (
    <ToneTag
      tone={mode === 'real' ? 'warning' : 'primary'}
      icon={mode === 'real' ? <ExclamationCircleFilled aria-hidden /> : undefined}
      dashed={mode === 'test'}
    >
      {mode === 'real' ? '正式运行' : '试运行'}
    </ToneTag>
  )
}

export function RoleTag({ role }: { role: Role }) {
  return (
    <ToneTag tone={role === 'admin' ? 'primary' : 'neutral'}>{ROLE_LABEL[role] ?? role}</ToneTag>
  )
}

export function triggerTypeLabel(type: TriggerType): string {
  return TRIGGER_TYPE_LABEL[type] ?? type
}

export function modeLabel(mode: RunMode): string {
  return MODE_LABEL[mode] ?? mode
}
