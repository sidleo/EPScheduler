import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Button, Dropdown, Input, Modal, Tabs, Tooltip, type MenuProps } from 'antd'
import {
  DownOutlined,
  ExclamationCircleOutlined,
  RedoOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage, isAbortError, isApiError } from '../api/client'
import type { NodeUpdatedPayload, RerunScope, RunMode, RunStatus } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { CodeBlock } from '../components/CodeBlock'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import {
  ModeTag,
  NodeStatusIcon,
  NodeStatusTag,
  RunStatusTag,
  triggerTypeLabel,
} from '../components/StatusTag'
import { RunModal } from '../components/RunModal'
import { useEventStream } from '../hooks/useEventStream'
import { useResource } from '../hooks/useResource'
import { useExtensionSlots } from '../hooks/useExtensionSlots'
import { useExtensionPages } from '../hooks/useExtensionPages'
import { ExtensionSlotFrame } from '../components/ExtensionSlotFrame'
import { listBuiltinSlots } from '../registry/slots'
import {
  NODE_STATUS_LABEL,
  formatDateTime,
  formatDuration,
  formatJson,
  isNodeActive,
  isRunActive,
} from '../utils/format'
import { runParentOf, runPath } from '../utils/runTree'
import { extractRunArtifacts } from '../utils/artifacts'
import {
  buildExtensionSlotUrl,
  filterVisibleExtensionSlots,
  type SlotAction,
} from '../utils/extensionSlots'
import {
  RERUN_PARAMS_PLACEHOLDER,
  canRerunTerminalRun,
  parseRerunParamsOverride,
  reusedNodeLabel,
} from '../utils/rerun'
import { RunDag } from '../features/runs/RunDag'
import { LogViewer } from '../features/runs/LogViewer'

function focusAfterClose(testId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus()
  }, 70)
}

function LiveIndicator({ active, degraded }: { active: boolean; degraded: boolean }) {
  return (
    <span className={`live-indicator${active ? ' is-active' : ''}${degraded ? ' is-warn' : ''}`}>
      <span className="live-dot" aria-hidden />
      {active ? (degraded ? '实时更新已断开，正在自动刷新' : '正在实时更新') : '运行已结束'}
    </span>
  )
}

export function RunDetailPage() {
  const params = useParams<{ jobCode: string; runSeq: string }>()
  const jobCode = params.jobCode ?? ''
  const runSeq = Number(params.runSeq)
  const navigate = useNavigate()
  const auth = useAuth()
  const { message, modal } = App.useApp()
  const canRun = auth.can('operator')

  const runRes = useResource(
    (signal) => api.getRun(jobCode, runSeq, signal),
    [jobCode, runSeq],
  )
  const { setData: setRunData, reload: reloadRun, loading: runLoading, error: runError, data: detail } = runRes
  const jobRes = useResource(
    (signal) => api.getJob(jobCode, signal),
    [jobCode, runSeq],
    { keepPreviousData: true },
  )
  const childRunsRes = useResource(
    (signal) =>
      Number.isInteger(runSeq) && runSeq >= 1
        ? api.listRuns({ parentJobCode: jobCode, parentRunSeq: runSeq, page: 1, size: 50 }, signal)
        : Promise.resolve({ items: [], total: 0, page: 1, size: 50 }),
    [jobCode, runSeq],
  )
  const jobName = jobRes.data?.name ?? jobCode
  const jobResRef = jobRes
  const extensionSlotsState = useExtensionSlots(`${jobCode}/${runSeq}`)
  const extensionPagesState = useExtensionPages(`${jobCode}/${runSeq}`)

  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState('logs')
  const [logText, setLogText] = useState<string | null>(null)
  const [logLoading, setLogLoading] = useState(false)
  const [logError, setLogError] = useState<unknown>(null)
  const [logTick, setLogTick] = useState(0)
  const [refreshError, setRefreshError] = useState<unknown>(null)
  const [runModal, setRunModal] = useState<RunMode | null>(null)
  const [actionPending, setActionPending] = useState<'stop' | 'retry' | null>(null)
  const [rerunDialog, setRerunDialog] = useState<{
    nodeKey: string
    nodeTitle: string
    scope: RerunScope
    paramsText: string
    reason: 'node' | 'artifact' | 'slot'
  } | null>(null)
  const [rerunPending, setRerunPending] = useState(false)
  const [rerunError, setRerunError] = useState<string | null>(null)
  const selectedKeyRef = useRef<string | null>(null)
  selectedKeyRef.current = selectedKey
  const logTextRef = useRef<string | null>(null)
  logTextRef.current = logText
  const logTimer = useRef<number | null>(null)

  // 运行数据首次/切换运行加载时：重置选择与日志状态，默认选中失败或运行中的节点
  useEffect(() => {
    setSelectedKey(null)
    setLogText(null)
    setLogError(null)
    setLogLoading(false)
    setRerunDialog(null)
    setRerunError(null)
    setRerunPending(false)
  }, [jobCode, runSeq])

  useEffect(() => {
    if (!detail) return
    setSelectedKey((prev) => {
      if (prev && detail.nodes.some((n) => n.nodeKey === prev)) return prev
      const failed = detail.nodes.find((n) => n.status === 'failed')
      const running = detail.nodes.find((n) => n.status === 'running')
      return (failed ?? running ?? detail.nodes[0])?.nodeKey ?? null
    })
  }, [detail])

  const selectedNode = useMemo(
    () => detail?.nodes.find((node) => node.nodeKey === selectedKey) ?? null,
    [detail, selectedKey],
  )

  const reloadSilently = useCallback(() => {
    if (!Number.isFinite(runSeq)) return
    api
      .getRun(jobCode, runSeq)
      .then((res) => {
        setRunData(res)
        setRefreshError(null)
      })
      .catch((err) => {
        if (!isAbortError(err)) setRefreshError(err)
      })
  }, [jobCode, runSeq, setRunData])

  const active = detail ? isRunActive(detail.status) : false

  // 轮询兜底（SSE 断线或未连接时仍能刷新）
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setInterval(() => reloadSilently(), 3000)
    return () => window.clearInterval(timer)
  }, [active, reloadSilently])

  const bumpLog = useCallback(() => {
    if (logTimer.current !== null) return
    logTimer.current = window.setTimeout(() => {
      logTimer.current = null
      setLogTick((t) => t + 1)
    }, 220)
  }, [])
  useEffect(() => {
    return () => {
      if (logTimer.current !== null) window.clearTimeout(logTimer.current)
    }
  }, [])

  const mergeNodeUpdate = useCallback(
    (payload: NodeUpdatedPayload) => {
      setRunData((prev) =>
        prev
          ? {
              ...prev,
              nodes: prev.nodes.map((node) =>
                node.nodeKey === payload.nodeKey
                  ? {
                      ...node,
                      title: payload.title,
                      typeCode: payload.typeCode,
                      status: payload.status,
                      attempts: payload.attempts,
                      startedAt: payload.startedAt,
                      finishedAt: payload.finishedAt,
                      durationMs: payload.durationMs,
                      output: payload.output,
                      error: payload.error,
                      logs: payload.logs,
                    }
                  : node,
              ),
            }
          : prev,
      )
    },
    [setRunData],
  )

  const streamStatus = useEventStream(active, {
    onRunUpdated: (payload) => {
      if (payload && payload.jobCode === jobCode && payload.runSeq === runSeq) {
        setRunData(payload)
        setRefreshError(null)
      }
    },
    onNodeUpdated: (payload) => {
      if (payload && payload.jobCode === jobCode && payload.runSeq === runSeq) {
        mergeNodeUpdate(payload)
        if (payload.nodeKey === selectedKeyRef.current) bumpLog()
      }
    },
    onLog: (payload) => {
      if (
        payload &&
        payload.jobCode === jobCode &&
        payload.runSeq === runSeq &&
        payload.nodeKey === selectedKeyRef.current
      ) {
        bumpLog()
      }
    },
    onReconnected: () => reloadSilently(),
  })

  // 选中节点变化时拉取完整日志
  useEffect(() => {
    if (!selectedKey) {
      setLogText(null)
      setLogError(null)
      setLogLoading(false)
      return undefined
    }
    const controller = new AbortController()
    let cancelled = false
    setLogLoading(true)
    setLogError(null)
    api
      .getNodeLog(jobCode, runSeq, selectedKey, controller.signal)
      .then((res) => {
        if (cancelled) return
        setLogText(res.text)
        setLogError(null)
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return
        setLogError(err)
      })
      .finally(() => {
        if (!cancelled) setLogLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [jobCode, runSeq, selectedKey, logTick])

  const cachedLog = selectedNode?.logs?.join('\n') ?? ''
  const displayLog = (logText ?? '').length >= cachedLog.length ? logText ?? '' : cachedLog

  // 轮询/SSE 推送带来 node.logs 增长时，补充拉取完整日志
  const selectedLogCount = selectedNode?.logs?.length ?? 0
  useEffect(() => {
    if (logTextRef.current !== null && selectedKeyRef.current) setLogTick((t) => t + 1)
    // 仅在日志条数变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLogCount])

  const failedNodes = useMemo(
    () => (detail?.nodes ?? []).filter((node) => node.status === 'failed'),
    [detail],
  )

  const handleStop = (): void => {
    if (!detail || actionPending) return
    modal.confirm({
      title: `停止运行 #${detail.runSeq}？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            将取消作业「{jobName}」正在执行的本次运行：已完成的节点结果会保留，正在运行的节点将被取消，尚未执行的节点不再执行。
          </p>
          <p>停止操作不可撤销。</p>
        </div>
      ),
      okText: '停止运行',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        setActionPending('stop')
        try {
          const res = await api.stopRun(jobCode, runSeq)
          setRunData(res)
          setRefreshError(null)
          message.success(`已停止运行 #${runSeq}`)
        } catch (err) {
          message.error(errorMessage(err))
          if (isApiError(err) && err.status === 409) reloadSilently()
        } finally {
          setActionPending(null)
        }
      },
      afterClose: () => focusAfterClose('run-stop'),
    })
  }

  const handleRetry = (): void => {
    if (!detail || actionPending) return
    modal.confirm({
      title: `重试失败节点（运行 #${detail.runSeq}）？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            将重试本次失败的 {failedNodes.length} 个节点（
            {detail.mode === 'real'
              ? '正式运行会真正执行写文件、发通知等操作'
              : '试运行通常只做预演，但测试运行也会实际执行的节点（如告警）仍会产生实际影响'}
            ）。这次运行的记录会保留不变。
          </p>
          {detail.mode === 'real' && <p>重试前请确认当前草稿已发布，并与最新修订一致。</p>}
        </div>
      ),
      okText: '重试失败节点',
      cancelText: '取消',
      okButtonProps: detail.mode === 'real' ? { danger: true } : undefined,
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        setActionPending('retry')
        try {
          const res = await api.retryFailedRun(jobCode, runSeq)
          message.success(`已创建重试运行 #${res.runSeq}`)
          navigate(`/runs/${encodeURIComponent(res.jobCode)}/${res.runSeq}`)
        } catch (err) {
          message.error(errorMessage(err))
          if (isApiError(err) && (err.status === 409 || err.status === 404)) reloadSilently()
        } finally {
          setActionPending(null)
        }
      },
      afterClose: () => focusAfterClose('run-retry'),
    })
  }

  const openRerun = (
    nodeKey: string,
    scope: RerunScope,
    paramsText = '',
    reason: 'node' | 'artifact' | 'slot' = 'node',
  ): void => {
    const node = detail?.nodes.find((item) => item.nodeKey === nodeKey)
    setRerunError(null)
    setRerunDialog({
      nodeKey,
      nodeTitle: node?.title ?? nodeKey,
      scope,
      paramsText,
      reason,
    })
  }

  const handleRerunSubmit = async (): Promise<void> => {
    if (!rerunDialog || rerunPending) return
    const parsedOverride = parseRerunParamsOverride(rerunDialog.paramsText)
    if (!parsedOverride.ok) {
      setRerunError(parsedOverride.error)
      return
    }
    const params = parsedOverride.params
    setRerunPending(true)
    setRerunError(null)
    try {
      const newRun = await api.rerunRun(jobCode, runSeq, {
        nodeKey: rerunDialog.nodeKey,
        scope: rerunDialog.scope,
        ...(params ? { params } : {}),
      })
      setRerunDialog(null)
      message.success(`已创建新的运行 #${newRun.runSeq}`)
      navigate(runPath(newRun.jobCode, newRun.runSeq))
    } catch (err) {
      setRerunError(errorMessage(err))
    } finally {
      setRerunPending(false)
    }
  }

  const againMenu: MenuProps['items'] = [
    { key: 'test', label: <span data-testid="run-again-test">试运行</span> },
    { key: 'real', label: <span data-testid="run-again-real">正式运行</span> },
  ]

  if (runLoading && !detail) {
    return (
      <div className="page">
        <PageHeader title="运行详情" back={{ to: '/runs', label: '运行历史' }} />
        <LoadingBlock label="正在加载运行详情…" rows={6} />
      </div>
    )
  }

  if (runError && !detail) {
    const notFound = isApiError(runError) && runError.status === 404
    return (
      <div className="page">
        <PageHeader title="运行详情" back={{ to: '/runs', label: '运行历史' }} />
        <div className="card">
          {notFound ? (
            <EmptyState
              title="运行记录不存在"
              description={`未找到运行 ${jobCode} #${params.runSeq ?? ''}，它可能已被清理，或链接有误。`}
              action={
                <Button type="primary" onClick={() => navigate('/runs')}>
                  返回运行历史
                </Button>
              }
            />
          ) : (
            <ErrorState
              title="加载运行详情失败"
              error={runError}
              onRetry={() => reloadRun()}
            />
          )}
        </div>
      </div>
    )
  }

  if (!detail) return null

  const parentRef = runParentOf(detail)
  const childRuns = childRunsRes.data?.items ?? []
  const artifacts = extractRunArtifacts(detail.nodes)
  const canRerunRun = canRerunTerminalRun(detail.status, canRun)
  const reusedNodes = detail.nodes.filter((node) => node.reused === true)
  const rerunOf = detail.rerunOf ?? null
  const selectedReusedLabel = reusedNodeLabel(selectedNode)
  const userRole = auth.user?.role
  const externalActionSlots = filterVisibleExtensionSlots(
    extensionSlotsState.slots ?? [],
    'run.detail.actions',
    userRole,
    extensionPagesState.pages,
  ).filter((slot) => buildExtensionSlotUrl(slot, { jobCode, runSeq }) !== null)
  const externalArtifactSlots = filterVisibleExtensionSlots(
    extensionSlotsState.slots ?? [],
    'run.artifact.renderer',
    userRole,
    extensionPagesState.pages,
  ).filter((slot) => buildExtensionSlotUrl(slot, { jobCode, runSeq }) !== null)
  const builtinActionSlots = listBuiltinSlots('run.detail.actions')
  // 内置 run.artifact.renderer slot（ArtifactCardSlot）负责解析 artifact.rerun，并用 formatArtifactRerunParams 生成预填参数后回调 onRerun
  const builtinArtifactSlots = listBuiltinSlots('run.artifact.renderer')
  const slotContext: Record<string, unknown> = {
    status: detail.status,
    mode: detail.mode,
    triggerType: detail.triggerType,
    selectedNodeKey: selectedNode?.nodeKey ?? null,
    artifactCount: artifacts.length,
  }
  const handleSlotAction = (action: SlotAction): void => {
    if (action.action === 'rerun-node') {
      if (!canRerunRun) {
        message.warning('当前无法重跑该运行，请确认运行已结束且具有操作权限。')
        return
      }
      const node = detail.nodes.find((item) => item.nodeKey === action.payload.nodeKey)
      if (!node) {
        message.warning(`未找到节点「${action.payload.nodeKey}」，无法重跑。`)
        return
      }
      // 复用与产物/节点动作相同的确认弹窗、JSON 参数校验、权限与 rerun API 流程
      const paramsText = action.payload.params ? JSON.stringify(action.payload.params, null, 2) : ''
      openRerun(node.nodeKey, 'node', paramsText, 'slot')
      return
    }
    if (action.action === 'open-url') {
      window.open(action.payload.url, '_blank', 'noopener,noreferrer')
      return
    }
    if (action.action === 'navigate') {
      navigate(action.payload.path)
    }
  }

  const statusAlert =
    detail.status === 'failed' ? (
      <Alert
        className="run-error-alert"
        type="error"
        showIcon
        title="运行失败"
        description={
          <div className="run-error-text" data-testid="run-error-summary">
            {detail.error || '运行失败，但未返回错误信息。请查看失败节点的日志。'}
          </div>
        }
      />
    ) : detail.status === 'interrupted' ? (
      <Alert
        className="run-error-alert"
        type="warning"
        showIcon
        title="运行已中断"
        description={
          <div>
            <p>因系统中断未完成，可重试失败节点或重新运行作业。</p>
            {detail.error && (
              <details className="tech-details">
                <summary>技术信息（供管理员排查）</summary>
                <pre>{detail.error}</pre>
              </details>
            )}
          </div>
        }
      />
    ) : detail.status === 'cancelled' ? (
      <Alert
        className="run-error-alert"
        type="info"
        showIcon
        title="运行已取消"
        description="运行已手动停止；已完成节点的结果和日志仍可查看。"
      />
    ) : null

  const headerExtra = canRun ? (
    <div className="page-header__actions">
      <Tooltip title={!active ? '运行已结束，无法停止' : undefined}>
        <span className="btn-wrap">
          <Button
            danger
            icon={<StopOutlined />}
            onClick={handleStop}
            loading={actionPending === 'stop'}
            disabled={!active || actionPending !== null}
            data-testid="run-stop"
          >
            停止运行
          </Button>
        </span>
      </Tooltip>
      {failedNodes.length > 0 && (
        <Button
          icon={<RedoOutlined />}
          onClick={handleRetry}
          loading={actionPending === 'retry'}
          data-testid="run-retry"
        >
          重试失败节点
        </Button>
      )}
      <Dropdown trigger={['click']} menu={{ items: againMenu, onClick: ({ key }) => setRunModal(key === 'real' ? 'real' : 'test') }}>
        <Button data-testid="run-again" aria-label="再次运行该作业">
          再次运行 <DownOutlined aria-hidden />
        </Button>
      </Dropdown>
    </div>
  ) : (
    <div className="page-header__actions">
      <span className="inline-note inline-note--plain">你当前只能查看运行详情，不能停止或重试运行。</span>
    </div>
  )

  const flowStatus: RunStatus = detail.status

  return (
    <div className="page run-detail-page">
      <PageHeader
        back={{ to: '/runs', label: '运行历史' }}
        title={
          <span className="run-title">
            运行 <span className="mono">#{detail.runSeq}</span>
            <span className="title-sep" aria-hidden>
              ·
            </span>
            <span className="run-title__job">{jobName}</span>
          </span>
        }
        description={
          <span className="run-header-tags">
            <RunStatusTag status={detail.status} testId="run-status" />
            <ModeTag mode={detail.mode} />
            <span className="header-tag-text">{triggerTypeLabel(detail.triggerType)}</span>
            <span className="header-tag-text">
              {detail.revisionNo === null ? '使用草稿（试运行）' : `第 ${detail.revisionNo} 版`}
            </span>
            <span className="header-tag-text">创建于 {formatDateTime(detail.createdAt)}</span>
          </span>
        }
        extra={headerExtra}
      />

      {statusAlert}

      {reusedNodes.length > 0 && (
        <Alert
          className="run-reused-notice"
          type="warning"
          showIcon
          title="本运行复用了历史节点输出；下游可能未重算/未使用最新变量"
          description={`共 ${reusedNodes.length} 个节点复用自历史运行，这些节点不会重新执行；本次实际重跑的节点以运行流程中的状态为准。`}
          data-testid="run-reused-notice"
        />
      )}

      {refreshError !== null && (
        <div className="inline-error" role="alert">
          <span>刷新失败，当前显示的可能不是最新状态。请稍后重试。</span>
          <Button size="small" onClick={() => reloadSilently()}>
            立即重试
          </Button>
          <details className="tech-details">
            <summary>技术信息（供管理员排查）</summary>
            <pre>{errorMessage(refreshError)}</pre>
          </details>
        </div>
      )}

      <section className="card overview-card" aria-label="运行概览">
        <dl className="overview-grid">
          <div className="overview-grid__item">
            <dt>状态</dt>
            <dd>
              <RunStatusTag status={flowStatus} />
            </dd>
          </div>
          <div className="overview-grid__item">
            <dt>运行方式</dt>
            <dd>{triggerTypeLabel(detail.triggerType)}</dd>
          </div>
          <div className="overview-grid__item">
            <dt>开始时间</dt>
            <dd className="mono-soft">{formatDateTime(detail.startedAt)}</dd>
          </div>
          <div className="overview-grid__item">
            <dt>结束时间</dt>
            <dd className="mono-soft">{formatDateTime(detail.finishedAt)}</dd>
          </div>
          <div className="overview-grid__item">
            <dt>耗时</dt>
            <dd className="mono-soft num">{formatDuration(detail.durationMs)}</dd>
          </div>
          <div className="overview-grid__item">
            <dt>更新状态</dt>
            <dd>
              <LiveIndicator active={active} degraded={active && streamStatus === 'reconnecting'} />
            </dd>
          </div>
        </dl>
        <details className="json-details overview-card__params">
          <summary>本次运行参数（高级）</summary>
          <CodeBlock
            text={formatJson(detail.params)}
            language="参数"
            copyable
            maxHeight={200}
            ariaLabel="运行参数"
          />
        </details>
      </section>

      {(parentRef || childRuns.length > 0 || rerunOf) && (
        <section className="card run-relations" aria-label="运行关系" data-testid="run-relations">
          {rerunOf && (
            <div className="run-relation-line" data-testid="run-rerun-of">
              <span className="run-relations__label">重跑来源</span>
              <Link
                to={runPath(rerunOf.jobCode, rerunOf.runSeq)}
                className="run-relations__link"
                data-testid="run-rerun-of-link"
              >
                <span className="mono">{rerunOf.jobCode}</span>
                <span className="mono">#{rerunOf.runSeq}</span>
              </Link>
              <span className="run-relations__node">
                节点 <code className="mono" data-testid="run-rerun-of-node">{rerunOf.nodeKey}</code> ·{' '}
                {rerunOf.scope === 'downstream' ? '重跑该节点及下游' : '仅重跑该节点'}
              </span>
            </div>
          )}
          {parentRef && (
            <div className="run-relation-line">
              <span className="run-relations__label">父运行</span>
              <Link
                to={runPath(parentRef.jobCode, parentRef.runSeq)}
                className="run-relations__link"
                data-testid="run-parent-link"
              >
                <span className="mono">{parentRef.jobCode}</span>
                <span className="mono">#{parentRef.runSeq}</span>
              </Link>
              {parentRef.nodeKey && (
                <span className="run-relations__node">
                  所在节点 <code className="mono" data-testid="run-parent-node">{parentRef.nodeKey}</code>
                </span>
              )}
            </div>
          )}
          {childRuns.length > 0 && (
            <div className="run-children" data-testid="run-children">
              <div className="run-children__head">
                <h2 className="card__title">子作业运行</h2>
                <span className="card__hint">共 {childRunsRes.data?.total ?? childRuns.length} 条</span>
              </div>
              <ul className="run-children__list">
                {childRuns.map((child) => (
                  <li key={`${child.jobCode}-${child.runSeq}`}>
                    <Link
                      to={runPath(child.jobCode, child.runSeq)}
                      className="run-child"
                      data-testid={`run-child-${child.jobCode}-${child.runSeq}`}
                      aria-label={`查看子作业运行 ${child.jobCode} #${child.runSeq}`}
                    >
                      <span className="run-child__job mono">{child.jobCode}</span>
                      <span className="run-child__seq mono">#{child.runSeq}</span>
                      <RunStatusTag status={child.status} />
                      <span className="run-child__trigger">{triggerTypeLabel(child.triggerType)}</span>
                      <span className="run-child__duration mono-soft num">{formatDuration(child.durationMs)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
              {childRunsRes.data && childRunsRes.data.total > childRuns.length ? (
                <p className="small-text muted">
                  仅显示最近的 {childRuns.length} 条子作业运行，共 {childRunsRes.data.total} 条。
                </p>
              ) : null}
            </div>
          )}
        </section>
      )}

      <div className="run-workspace">
        <section className="card run-dag-card" aria-label="运行流程">
          <div className="card__head">
            <h2 className="card__title">运行流程</h2>
            <span className="card__hint">点击节点查看日志与结果。</span>
          </div>
          {detail.nodes.length === 0 ? (
            <EmptyState
              compact
              title="尚无节点运行记录"
              description="运行刚刚创建，节点记录尚未生成（等待调度），稍后会自动刷新。"
            />
          ) : jobRes.loading && !jobRes.data ? (
            <LoadingBlock label="正在加载运行流程…" rows={4} />
          ) : jobRes.error || !jobRes.data ? (
            <div className="run-dag-fallback">
              <Alert
                type="warning"
                showIcon
                title="流程图暂时显示不出来，已改为节点列表"
                description={
                  <div>
                    <p>你仍然可以查看各节点的日志与结果。</p>
                    <details className="tech-details">
                      <summary>技术信息（供管理员排查）</summary>
                      <pre>{errorMessage(jobRes.error)}</pre>
                    </details>
                  </div>
                }
                action={
                  <Button size="small" onClick={() => jobResRef.reload()}>
                    重试
                  </Button>
                }
              />
              <div className="run-node-list" role="list" aria-label="节点列表">
                {detail.nodes.map((node) => (
                  <button
                    key={node.nodeKey}
                    type="button"
                    role="listitem"
                    className={`run-node-list__item${node.nodeKey === selectedKey ? ' is-selected' : ''}`}
                    aria-pressed={node.nodeKey === selectedKey}
                    onClick={() => setSelectedKey(node.nodeKey)}
                    data-testid={`run-node-list-${node.nodeKey}`}
                  >
                    <span className={`run-node-list__icon run-node-list__icon--${node.status}`} aria-hidden>
                      {NodeStatusIcon({ status: node.status })}
                    </span>
                    <span className="run-node-list__title" title={node.title}>
                      {node.title}
                    </span>
                    {reusedNodeLabel(node) && (
                      <span
                        className="run-node-list__reused"
                        data-testid={`run-node-list-reused-${node.nodeKey}`}
                      >
                        {reusedNodeLabel(node)}
                      </span>
                    )}
                    <NodeStatusTag status={node.status} />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <RunDag
              nodes={detail.nodes}
              graphNodes={jobRes.data.draft.graph.nodes}
              edges={jobRes.data.draft.graph.edges}
              selectedKey={selectedKey}
              onSelect={(key) => setSelectedKey(key)}
            />
          )}
        </section>

        <section className="card run-side" aria-label="节点详情">
          {selectedNode ? (
            <>
              <div className="run-side__head">
                <div className="run-side__heading">
                  <h2 className="card__title run-side__title" title={selectedNode.title}>
                    {selectedNode.title}
                  </h2>
                  {selectedReusedLabel && (
                    <span
                      className="run-node-reused-badge"
                      data-testid={`run-node-reused-${selectedNode.nodeKey}`}
                    >
                      {selectedReusedLabel}
                    </span>
                  )}
                </div>
                <NodeStatusTag status={selectedNode.status} />
              </div>
              {canRerunRun &&
                builtinActionSlots.map(({ id, component: ActionComponent }) => (
                  <ActionComponent
                    key={id}
                    nodeKey={selectedNode.nodeKey}
                    onRerun={(scope: RerunScope) => openRerun(selectedNode.nodeKey, scope)}
                  />
                ))}
              {selectedNode.error && (
                <Alert
                  className="run-side__error"
                  type="error"
                  showIcon
                  title="节点出错"
                  description={<div className="run-error-text">{selectedNode.error}</div>}
                />
              )}
              <Tabs
                activeKey={activeTab}
                onChange={setActiveTab}
                className="run-side__tabs"
                items={[
                  {
                    key: 'logs',
                    label: '日志',
                    children: (
                      <LogViewer
                        text={displayLog}
                        nodeTitle={selectedNode.title}
                        nodeStatusLabel={`节点状态：${NODE_STATUS_LABEL[selectedNode.status] ?? selectedNode.status}`}
                        loading={logLoading}
                        error={logError}
                        onRetry={() => setLogTick((t) => t + 1)}
                      />
                    ),
                  },
                  {
                    key: 'overview',
                    label: '概览',
                    children: (
                      <div className="run-side__pane">
                        <dl className="summary-list">
                          <div className="summary-list__row">
                            <dt>状态</dt>
                            <dd>
                              <NodeStatusTag status={selectedNode.status} />
                            </dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>尝试次数</dt>
                            <dd className="num">{selectedNode.attempts}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>开始时间</dt>
                            <dd className="mono-soft">{formatDateTime(selectedNode.startedAt)}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>结束时间</dt>
                            <dd className="mono-soft">{formatDateTime(selectedNode.finishedAt)}</dd>
                          </div>
                          <div className="summary-list__row">
                            <dt>耗时</dt>
                            <dd className="mono-soft num">{formatDuration(selectedNode.durationMs)}</dd>
                          </div>
                        </dl>
                        <details className="tech-details run-side__tech">
                          <summary>技术信息（供管理员排查）</summary>
                          <dl className="summary-list summary-list--compact">
                            <div className="summary-list__row">
                              <dt>节点代号</dt>
                              <dd className="mono wrap-anywhere">{selectedNode.nodeKey}</dd>
                            </div>
                            <div className="summary-list__row">
                              <dt>功能类型</dt>
                              <dd className="mono wrap-anywhere">{selectedNode.typeCode}</dd>
                            </div>
                          </dl>
                        </details>
                        {selectedNode.status === 'pending' && (
                          <p className="hint-text">
                            {isNodeActive(selectedNode.status)
                              ? '节点尚未开始执行，等待上游节点完成或调度。'
                              : '节点尚未执行。'}
                          </p>
                        )}
                        {selectedNode.status === 'skipped' && (
                          <p className="hint-text">上游节点失败、分支未命中或运行被停止，节点未执行。</p>
                        )}
                        {selectedNode.attempts > 1 && (
                          <p className="hint-text">该节点共尝试 {selectedNode.attempts} 次（包含自动重试）。</p>
                        )}
                      </div>
                    ),
                  },
                  {
                    key: 'output',
                    label: '输出',
                    children: (
                      <div className="run-side__pane">
                        {selectedNode.output === null || selectedNode.output === undefined ? (
                          <EmptyState
                            compact
                            title="暂无输出"
                            description="节点完成后显示输出结果。"
                          />
                        ) : (
                          <CodeBlock
                            text={formatJson(selectedNode.output)}
                            language="输出结果"
                            copyable
                            maxHeight={380}
                            ariaLabel="节点输出结果"
                            testId="run-node-output"
                          />
                        )}
                      </div>
                    ),
                  },
                ]}
              />
            </>
          ) : (
            <EmptyState
              compact
              title="请选择一个节点"
              description="选择一个节点查看日志、输出与错误信息。"
              icon={<StopOutlined />}
            />
          )}
        </section>
      </div>

      {externalActionSlots.length > 0 && (
        <div className="run-ext-slots" data-testid="run-ext-slots-actions">
          {externalActionSlots.map((slot) => (
            <ExtensionSlotFrame
              key={`${slot.pluginId}:${slot.id}`}
              slot={slot}
              jobCode={jobCode}
              runSeq={runSeq}
              context={slotContext}
              onAction={handleSlotAction}
            />
          ))}
        </div>
      )}

      {(artifacts.length > 0 || externalArtifactSlots.length > 0) && (
        <section className="card run-artifacts" aria-label="运行产物" data-testid="run-artifacts">
          <div className="card__head">
            <div>
              <h2 className="card__title">{artifacts.length > 0 ? '运行产物' : '扩展产物展示'}</h2>
              <span className="card__hint">
                {artifacts.length > 0
                  ? `共 ${artifacts.length} 项；点击「打开预览/下载」在新窗口打开（仅 http/https 地址）。`
                  : '由扩展插件提供产物展示。'}
              </span>
            </div>
          </div>
          {artifacts.length > 0 && (
            <ul className="run-artifacts__list">
              {artifacts.map((artifact, index) =>
                builtinArtifactSlots.map(({ id, component: ArtifactComponent }) => (
                  <ArtifactComponent
                    key={`${artifact.id}:${id}`}
                    artifact={artifact}
                    index={index}
                    canRerunRun={canRerunRun}
                    onRerun={(nodeKey: string, paramsText: string) =>
                      openRerun(nodeKey, 'node', paramsText, 'artifact')
                    }
                  />
                )),
              )}
            </ul>
          )}
          {externalArtifactSlots.length > 0 && (
            <div className="run-ext-slots run-ext-slots--artifacts" data-testid="run-ext-slots-artifacts">
              {externalArtifactSlots.map((slot) => (
                <ExtensionSlotFrame
                  key={`${slot.pluginId}:${slot.id}`}
                  slot={slot}
                  jobCode={jobCode}
                  runSeq={runSeq}
                  context={slotContext}
                  variant="plain"
                  onAction={handleSlotAction}
                />
              ))}
            </div>
          )}
        </section>
      )}

      <Modal
        open={rerunDialog !== null}
        title={
          rerunDialog
            ? rerunDialog.scope === 'downstream'
              ? '从此节点继续运行'
              : '仅重跑此节点'
            : ''
        }
        onCancel={() => {
          if (!rerunPending) {
            setRerunDialog(null)
            setRerunError(null)
          }
        }}
        mask={{ closable: false }}
        keyboard={!rerunPending}
        footer={
          <div className="modal-footer">
            <Button
              disabled={rerunPending}
              onClick={() => setRerunDialog(null)}
              data-testid="rerun-cancel"
            >
              取消
            </Button>
            <Button
              type="primary"
              loading={rerunPending}
              onClick={() => void handleRerunSubmit()}
              data-testid="rerun-submit"
            >
              {rerunPending ? '正在创建运行…' : '确认重跑'}
            </Button>
          </div>
        }
      >
        {rerunDialog && (
          <div data-testid="rerun-dialog">
            <p className="modal-intro">
              节点：<strong>{rerunDialog.nodeTitle}</strong>{' '}
              <span className="mono">（{rerunDialog.nodeKey}）</span>
              {rerunDialog.scope === 'downstream'
                ? '；将重新执行该节点及其下游节点，其余已完成节点复用原结果。'
                : '；将只重新执行该节点，其余已完成节点复用原结果。'}
            </p>
            {detail.mode === 'real' && (
              <Alert
                type="warning"
                showIcon
                title="正式运行可能产生副作用"
                description="重新执行的节点会真实运行，可能写入文件、发送通知或调用外部接口；请确认影响后再继续。"
              />
            )}
            {rerunDialog.reason === 'artifact' && (
              <p className="hint-text">
                已根据产物声明的 <code>rerun</code> 预填参数覆盖；可在下方查看或修改，留空表示不覆盖。
              </p>
            )}
            {rerunDialog.reason === 'slot' && (
              <p className="hint-text" data-testid="rerun-slot-hint">
                此重跑请求来自扩展插件；请在确认前核对节点与参数覆盖，实际执行仍复用同一重跑接口与权限校验。
              </p>
            )}
            <div className="form-field">
              <label className="form-field__label" htmlFor="rerun-params">
                参数覆盖（JSON，可选）
              </label>
              <Input.TextArea
                id="rerun-params"
                rows={4}
                spellCheck={false}
                value={rerunDialog.paramsText}
                onChange={(event) =>
                  setRerunDialog({ ...rerunDialog, paramsText: event.target.value })
                }
                placeholder={`例如 ${RERUN_PARAMS_PLACEHOLDER}`}
                disabled={rerunPending}
                data-testid="rerun-params-input"
              />
              <span className="form-field__help">
                留空表示不覆盖参数；仅接受 JSON 对象，将合并进这次新运行的运行参数。
              </span>
            </div>
            {rerunError && (
              <Alert
                type="error"
                showIcon
                title="重跑失败"
                description={rerunError}
                data-testid="rerun-error"
              />
            )}
          </div>
        )}
      </Modal>

      {runModal && (
        <RunModal
          open={!!runModal}
          jobCode={jobCode}
          jobName={jobName}
          mode={runModal}
          returnFocusTestId="run-again"
          onClose={() => setRunModal(null)}
          onStarted={(run) => {
            setRunModal(null)
            navigate(`/runs/${encodeURIComponent(run.jobCode)}/${run.runSeq}`)
          }}
        />
      )}
    </div>
  )
}
