import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Select, Switch, Table, type TableProps } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, errorMessage } from '../api/client'
import type { RunSummary } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { ModeTag, RunStatusTag, triggerTypeLabel } from '../components/StatusTag'
import { useEventStream } from '../hooks/useEventStream'
import { useResource } from '../hooks/useResource'
import {
  RUN_STATUS_LABEL,
  RUN_STATUS_VALUES,
  TRIGGER_TYPE_LABEL,
  TRIGGER_TYPE_VALUES,
  formatDateTime,
  formatDuration,
  isRunActive,
  isRunStatus,
  isTriggerType,
} from '../utils/format'

export function RunsPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const jobCode = searchParams.get('jobCode') ?? searchParams.get('job_code') ?? ''
  const rootOnly = searchParams.get('rootOnly') === '1' || searchParams.get('rootOnly') === 'true'
  const rawStatus = searchParams.get('status') ?? ''
  const rawTriggerType = searchParams.get('triggerType') ?? searchParams.get('trigger_type') ?? ''
  const statusFilter = isRunStatus(rawStatus) ? rawStatus : ''
  const triggerTypeFilter = isTriggerType(rawTriggerType) ? rawTriggerType : ''
  const page = Math.max(1, Number(searchParams.get('page') ?? '1') || 1)
  const size = Number(searchParams.get('size') ?? '10') || 10
  const [autoRefresh, setAutoRefresh] = useState(true)

  const updateParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams)
      next.delete('job_code')
      // 清除 legacy 别名，避免清空触发方式筛选后旧 trigger_type 仍生效
      if ('triggerType' in patch) next.delete('trigger_type')
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key)
        else next.set(key, value)
      }
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const runsRes = useResource(
    (signal) =>
      api.listRuns(
        {
          jobCode: jobCode || undefined,
          rootOnly: rootOnly || undefined,
          status: statusFilter || undefined,
          triggerType: triggerTypeFilter || undefined,
          page,
          size,
        },
        signal,
      ),
    [jobCode, rootOnly, statusFilter, triggerTypeFilter, page, size],
    { keepPreviousData: true },
  )

  const jobsRes = useResource(
    async (signal) => {
      const res = await api.listJobs({ page: 1, size: 200 }, signal)
      return res.items
    },
    [],
    { keepPreviousData: true },
  )

  const jobNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const job of jobsRes.data ?? []) map.set(job.code, job.name)
    return map
  }, [jobsRes.data])

  const items = runsRes.data?.items ?? []
  const total = runsRes.data?.total ?? 0
  const hasActive = items.some((run) => isRunActive(run.status))
  const initialLoading = runsRes.loading && !runsRes.data

  const reloadSilently = useCallback(() => {
    api
      .listRuns({
        jobCode: jobCode || undefined,
        rootOnly: rootOnly || undefined,
        status: statusFilter || undefined,
        triggerType: triggerTypeFilter || undefined,
        page,
        size,
      })
      .then((res) => runsRes.setData(res))
      .catch(() => {
        /* 静默轮询失败不打断页面，下一次轮询或手动刷新会重试 */
      })
  }, [jobCode, rootOnly, statusFilter, triggerTypeFilter, page, size, runsRes])

  // SSE：run.updated 触发合并刷新
  const refreshTimer = useRef<number | null>(null)
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null
      reloadSilently()
    }, 350)
  }, [reloadSilently])
  useEffect(() => {
    return () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
    }
  }, [])

  const streamStatus = useEventStream(autoRefresh && hasActive, {
    onRunUpdated: () => scheduleRefresh(),
    onReconnected: () => reloadSilently(),
  })

  // 轮询降级/兜底：存在运行中的任务时每 3 秒静默刷新
  useEffect(() => {
    if (!autoRefresh || !hasActive) return undefined
    const timer = window.setInterval(() => reloadSilently(), 3000)
    return () => window.clearInterval(timer)
  }, [autoRefresh, hasActive, reloadSilently])

  // 运行中的任务自然结束（关闭自动刷新期间发生的）时，重新打开自动刷新会恢复轮询
  const columns: TableProps<RunSummary>['columns'] = [
    {
      title: '作业',
      key: 'job',
      width: 230,
      render: (_value, record) => (
        <div className="job-cell">
          <Link
            to={`/jobs/${encodeURIComponent(record.jobCode)}`}
            className="job-cell__name"
            title={jobNameMap.get(record.jobCode) ?? record.jobCode}
            onClick={(e) => e.stopPropagation()}
          >
            {jobNameMap.get(record.jobCode) ?? record.jobCode}
          </Link>
          <div className="job-cell__meta">
            <span className="mono job-cell__code">{record.jobCode}</span>
          </div>
        </div>
      ),
    },
    {
      title: '运行',
      key: 'runSeq',
      width: 72,
      render: (_value, record) => <span className="mono">#{record.runSeq}</span>,
    },
    {
      title: '状态',
      key: 'status',
      width: 108,
      render: (_value, record) => <RunStatusTag status={record.status} />,
    },
    {
      title: '运行方式',
      key: 'mode',
      width: 168,
      render: (_value, record) => (
        <div className="tag-inline">
          <ModeTag mode={record.mode} />
          <span className="small-text">{triggerTypeLabel(record.triggerType)}</span>
        </div>
      ),
    },
    {
      title: '修订',
      key: 'revisionNo',
      width: 104,
      render: (_value, record) =>
        record.revisionNo === null ? (
          <span className="muted">草稿（试运行）</span>
        ) : (
          <span>第 {record.revisionNo} 版</span>
        ),
    },
    {
      title: '开始时间',
      key: 'startedAt',
      width: 162,
      render: (_value, record) => (
        <span className="mono-soft" title={formatDateTime(record.startedAt ?? record.createdAt)}>
          {formatDateTime(record.startedAt ?? record.createdAt, false)}
        </span>
      ),
    },
    {
      title: '耗时',
      key: 'durationMs',
      width: 96,
      align: 'right',
      render: (_value, record) => (
        <span className="mono-soft num">{formatDuration(record.durationMs)}</span>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 84,
      fixed: 'right',
      render: (_value, record) => (
        <Link
          to={`/runs/${encodeURIComponent(record.jobCode)}/${record.runSeq}`}
          className="row-link"
          onClick={(e) => e.stopPropagation()}
          aria-label={`查看运行 ${record.jobCode} #${record.runSeq}`}
        >
          查看
        </Link>
      ),
    },
  ]

  const jobOptions = (jobsRes.data ?? []).map((job) => ({ value: job.code, label: `${job.name}（${job.code}）` }))
  if (jobCode && !jobOptions.some((o) => o.value === jobCode)) {
    jobOptions.push({ value: jobCode, label: jobCode })
  }

  const refreshStateText = !autoRefresh
    ? '自动刷新已关闭'
    : streamStatus === 'reconnecting'
      ? '实时更新已断开，正在每 3 秒自动刷新'
      : hasActive
        ? '有任务正在运行，每 3 秒自动刷新'
        : '有任务运行时自动刷新'

  return (
    <div className="page">
      <PageHeader
        title="运行历史"
        description="查看自己负责或被授权作业的执行记录（管理员可见全部）；运行中的任务会自动刷新状态。"
        extra={
          <div className="page-header__actions">
            <Button
              icon={<ReloadOutlined />}
              onClick={() => runsRes.reload()}
              loading={runsRes.loading && !!runsRes.data}
            >
              刷新
            </Button>
          </div>
        }
      />
      <section className="card" aria-label="运行历史列表">
        <div className="card__toolbar">
          <div className="filter-bar">
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="全部作业"
              aria-label="按作业筛选运行记录"
              value={jobCode || undefined}
              options={jobOptions}
              onChange={(value) => updateParams({ jobCode: value ?? null, page: '1' })}
              className="filter-select filter-select--wide"
              data-testid="runs-job-filter"
            />
            <Select
              allowClear
              placeholder="全部状态"
              aria-label="按运行状态筛选运行记录"
              value={statusFilter || undefined}
              options={RUN_STATUS_VALUES.map((value) => ({ value, label: RUN_STATUS_LABEL[value] }))}
              onChange={(value) => updateParams({ status: value ?? null, page: '1' })}
              className="filter-select"
              data-testid="runs-status-filter"
            />
            <Select
              allowClear
              placeholder="全部触发方式"
              aria-label="按触发方式筛选运行记录"
              value={triggerTypeFilter || undefined}
              options={TRIGGER_TYPE_VALUES.map((value) => ({ value, label: TRIGGER_TYPE_LABEL[value] }))}
              onChange={(value) => updateParams({ triggerType: value ?? null, page: '1' })}
              className="filter-select"
              data-testid="runs-trigger-filter"
            />
            <label
              className="switch-field"
              title="只显示没有父运行的顶层运行，隐藏子作业调用产生的运行"
            >
              <Switch
                size="small"
                checked={rootOnly}
                onChange={(checked) => updateParams({ rootOnly: checked ? '1' : null, page: '1' })}
                aria-label="仅显示顶层运行"
                data-testid="runs-root-only"
              />
              <span>仅顶层运行</span>
            </label>
            <label className="switch-field">
              <Switch
                size="small"
                checked={autoRefresh}
                onChange={setAutoRefresh}
                aria-label="自动刷新运行历史"
                data-testid="runs-auto-refresh"
              />
              <span>自动刷新</span>
            </label>
          </div>
          <div className="toolbar-summary toolbar-summary--status" aria-live="polite">
            <span
              className={`live-dot${autoRefresh && (hasActive || streamStatus === 'connected') ? ' is-on' : ''}${
                streamStatus === 'reconnecting' && autoRefresh ? ' is-warn' : ''
              }`}
              aria-hidden
            />
            <span>{refreshStateText}</span>
            {runsRes.data ? <span className="toolbar-summary__count">共 {total} 条</span> : null}
          </div>
        </div>

        {initialLoading ? (
          <LoadingBlock label="正在加载运行历史…" rows={6} />
        ) : runsRes.error && !runsRes.data ? (
          <ErrorState title="加载运行历史失败" error={runsRes.error} onRetry={() => runsRes.reload()} />
        ) : (
          <div data-testid="runs-table">
          <Table<RunSummary>
            className="data-table data-table--clickable"
            rowKey={(record) => `${record.jobCode}-${record.runSeq}`}
            size="middle"
            columns={columns}
            dataSource={items}
            loading={runsRes.loading && !!runsRes.data}
            scroll={{ x: 1004 }}
            onRow={(record) =>
              ({
                'data-testid': `run-row-${record.jobCode}-${record.runSeq}`,
                onClick: () => navigate(`/runs/${encodeURIComponent(record.jobCode)}/${record.runSeq}`),
              }) as React.HTMLAttributes<HTMLElement>
            }
            pagination={{
              current: page,
              pageSize: size,
              total,
              showSizeChanger: true,
              pageSizeOptions: [10, 20, 50],
              showTotal: (count) => `共 ${count} 条运行记录`,
              onChange: (nextPage, nextSize) =>
                updateParams({ page: String(nextPage), size: String(nextSize) }),
            }}
            locale={{
              emptyText: jobCode || rootOnly || statusFilter || triggerTypeFilter ? (
                <EmptyState
                  compact
                  title={jobCode ? '该作业暂无运行记录' : '当前筛选条件下暂无运行记录'}
                  description={
                    statusFilter || triggerTypeFilter
                      ? '当前按状态或触发方式筛选；清除筛选可查看全部或其它运行记录。'
                      : rootOnly
                        ? '当前只显示顶层运行；关闭「仅顶层运行」可查看子作业运行。'
                        : '切换到全部作业，或在作业编辑器中发起试运行或正式运行。'
                  }
                  action={
                    <Button
                      onClick={() =>
                        updateParams({
                          jobCode: null,
                          rootOnly: null,
                          status: null,
                          triggerType: null,
                          page: '1',
                        })
                      }
                      data-testid="runs-clear-filters"
                    >
                      清除筛选
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  compact
                  title="暂无运行记录"
                  description="在作业列表或作业编辑器中发起试运行或正式运行后，记录会显示在这里。"
                  action={
                    <Link to="/jobs">
                      <Button>前往作业列表</Button>
                    </Link>
                  }
                />
              ),
            }}
          />
          </div>
        )}
        {runsRes.error !== null && runsRes.data && (
          <div className="card__inline-error inline-error" role="alert">
            <span>刷新失败，当前显示的可能不是最新状态。请稍后重试。</span>
            <Button size="small" onClick={() => runsRes.reload()}>
              重试
            </Button>
            <details className="tech-details">
              <summary>技术信息（供管理员排查）</summary>
              <pre>{errorMessage(runsRes.error)}</pre>
            </details>
          </div>
        )}
      </section>
    </div>
  )
}
