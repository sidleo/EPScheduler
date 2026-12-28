import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App,
  Button,
  Input,
  Modal,
  Segmented,
  Select,
  Switch,
  Table,
  type TableProps,
} from 'antd'
import { PlayCircleOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage } from '../api/client'
import type {
  Backfill,
  BackfillItem,
  BackfillPlanItem,
  BackfillRequest,
  JobSummary,
  ScheduleSpec,
} from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { ToneTag } from '../components/StatusTag'
import { useResource } from '../hooks/useResource'
import {
  backfillItemStatusLabel,
  backfillProgress,
  backfillReasonLabel,
  backfillStatusLabel,
  expandBackfillDateRange,
  inferSlotsFromSchedule,
  isBackfillTerminal,
  localDateString,
  normalizeBackfillSlots,
  parseBackfillDateList,
  parseBackfillParams,
} from '../utils/batchRuns'
import { formatDateTime } from '../utils/format'

type DateMode = 'range' | 'list'

const ITEM_TONE: Record<string, 'neutral' | 'info' | 'success' | 'danger' | 'warning'> = {
  pending: 'neutral',
  running: 'info',
  success: 'success',
  failed: 'danger',
  skipped: 'neutral',
  invalid: 'warning',
  cancelled: 'neutral',
}

const BACKFILL_TONE: Record<string, 'neutral' | 'info' | 'success' | 'danger' | 'warning'> = {
  running: 'info',
  completed: 'success',
  failed: 'danger',
  cancelled: 'neutral',
}

function BackfillStatusTag({ status }: { status: string }) {
  return <ToneTag tone={BACKFILL_TONE[status] ?? 'neutral'}>{backfillStatusLabel(status)}</ToneTag>
}

function BackfillItemStatusTag({ status }: { status: string }) {
  return <ToneTag tone={ITEM_TONE[status] ?? 'neutral'}>{backfillItemStatusLabel(status)}</ToneTag>
}

function planKey(
  jobCode: string,
  dates: string[],
  slots: string[],
  params: Record<string, unknown> | undefined,
  skipExisting: boolean,
): string {
  return JSON.stringify({ jobCode, dates, slots, params: params ?? null, skipExisting })
}

function describeScheduleSlots(schedule: ScheduleSpec | null | undefined): string {
  if (!schedule || schedule.kind !== 'cron') return '当前作业不是定时（Cron）调度，请手动填写档位（HH:MM）。'
  return `已根据作业定时规则（${schedule.cron}）推断档位；如不符合需要，可直接修改或补充。`
}

interface PlanSnapshot {
  key: string
  jobCode: string
  jobName: string
  request: BackfillRequest
  items: BackfillPlanItem[]
  skipExisting: boolean
}

interface StartTarget {
  jobCode: string
  jobName: string
  counts: { pending: number; skipped: number; invalid: number }
  request: BackfillRequest
}

/**
 * 批量运行（/batch-runs，独立 backfill 内置插件页，组件 web:batch-runs）：
 * - 选作业 + 日期范围/日期列表（≤31）+ 档位（HH:MM，≤12，默认按 cron 推断）+ 自定义参数 JSON + 跳过已有成功档；
 * - 生成计划（date-major：先日期外层、再档位内层）→ 确认后开始批量运行；轮询进度（2s）直到终态或离开页面；可取消；
 * - 最近批量运行列表来自 GET /api/backfills；无操作员及以上角色只读（不显示开始/取消）。
 */
export function BatchRunsPage() {
  const auth = useAuth()
  const canRun = auth.can('operator')
  const { message, modal } = App.useApp()

  const jobsRes = useResource(
    async (signal) => {
      const res = await api.listJobs({ page: 1, size: 200 }, signal)
      return res.items
    },
    [],
    { keepPreviousData: true },
  )
  const recentRes = useResource((signal) => api.listBackfills(signal), [], { keepPreviousData: true })

  const [jobCode, setJobCode] = useState('')
  const [dateMode, setDateMode] = useState<DateMode>('range')
  const [rangeStart, setRangeStart] = useState(() => localDateString(new Date(Date.now() - 86_400_000)))
  const [rangeEnd, setRangeEnd] = useState(() => localDateString(new Date(Date.now() - 86_400_000)))
  const [dateListText, setDateListText] = useState('')
  const [slots, setSlots] = useState<string[]>([])
  const [paramsText, setParamsText] = useState('')
  const [skipExisting, setSkipExisting] = useState(true)
  const [slotsHint, setSlotsHint] = useState('请先选择作业以推断默认档位。')

  const [plan, setPlan] = useState<PlanSnapshot | null>(null)
  const [planLoading, setPlanLoading] = useState(false)
  const [planError, setPlanError] = useState<string | null>(null)
  const [startTarget, setStartTarget] = useState<StartTarget | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  const [backfill, setBackfill] = useState<Backfill | null>(null)
  const [pollError, setPollError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const jobs = jobsRes.data ?? []
  const selectedJob: JobSummary | null = jobs.find((job) => job.code === jobCode) ?? null

  const selectJob = useCallback(
    (code: string) => {
      setJobCode(code)
      const job = jobs.find((item) => item.code === code)
      if (job) {
        const schedule = (job.schedules ?? []).find((item) => item.kind === 'cron') ?? job.schedule
        const inferred = inferSlotsFromSchedule(schedule)
        setSlots(inferred)
        setSlotsHint(describeScheduleSlots(schedule))
      } else {
        setSlots([])
        setSlotsHint('请先选择作业以推断默认档位。')
      }
      setPlan(null)
      setPlanError(null)
    },
    [jobs],
  )

  const dateCheck = useMemo(() => {
    if (dateMode === 'range') return expandBackfillDateRange(rangeStart, rangeEnd)
    return parseBackfillDateList(dateListText)
  }, [dateMode, rangeStart, rangeEnd, dateListText])
  const slotCheck = useMemo(() => normalizeBackfillSlots(slots), [slots])
  const paramsCheck = useMemo(() => parseBackfillParams(paramsText), [paramsText])

  const currentKey = useMemo(() => {
    if (!jobCode || !dateCheck.ok || !slotCheck.ok || !paramsCheck.ok) return null
    return planKey(jobCode, dateCheck.value, slotCheck.value, paramsCheck.value, skipExisting)
  }, [jobCode, dateCheck, slotCheck, paramsCheck, skipExisting])
  const planMatches = Boolean(plan && currentKey && plan.key === currentKey)

  const buildRequest = useCallback((): BackfillRequest | null => {
    if (!jobCode || !dateCheck.ok || !slotCheck.ok || !paramsCheck.ok) return null
    return {
      dates: dateCheck.value,
      slots: slotCheck.value,
      ...(paramsCheck.value ? { params: paramsCheck.value } : {}),
      skipExisting,
    }
  }, [jobCode, dateCheck, slotCheck, paramsCheck, skipExisting])

  const handlePlan = async (): Promise<void> => {
    if (!canRun) return
    if (!jobCode) {
      setPlanError('请先选择要批量运行的作业。')
      return
    }
    if (!dateCheck.ok) {
      setPlanError(dateCheck.error)
      return
    }
    if (!slotCheck.ok) {
      setPlanError(slotCheck.error)
      return
    }
    if (!paramsCheck.ok) {
      setPlanError(paramsCheck.error)
      return
    }
    const request = buildRequest()
    if (!request) return
    setPlanLoading(true)
    setPlanError(null)
    try {
      const items = await api.planBackfill(jobCode, request)
      setPlan({
        key: planKey(jobCode, request.dates, request.slots, request.params, request.skipExisting !== false),
        jobCode,
        jobName: selectedJob?.name ?? jobCode,
        request,
        items,
        skipExisting: request.skipExisting !== false,
      })
    } catch (err) {
      setPlanError(errorMessage(err))
      setPlan(null)
    } finally {
      setPlanLoading(false)
    }
  }

  const openStart = (): void => {
    if (!canRun || !plan || !planMatches) return
    const counts = { pending: 0, skipped: 0, invalid: 0 }
    for (const item of plan.items) {
      if (item.status === 'pending') counts.pending += 1
      else if (item.status === 'skipped') counts.skipped += 1
      else if (item.status === 'invalid') counts.invalid += 1
    }
    setStartError(null)
    setStartTarget({ jobCode: plan.jobCode, jobName: plan.jobName, counts, request: plan.request })
  }

  const handleStart = async (): Promise<void> => {
    if (!startTarget) return
    setStarting(true)
    setStartError(null)
    try {
      const rec = await api.startBackfill(startTarget.jobCode, startTarget.request)
      setBackfill(rec)
      setPollError(null)
      setStartTarget(null)
      setPlan(null)
      message.success(`已开始批量运行（${rec.id}）`)
      recentRes.reload()
    } catch (err) {
      setStartError(errorMessage(err))
    } finally {
      setStarting(false)
    }
  }

  const backfillId = backfill?.id ?? null
  const backfillRunning = Boolean(backfill && !isBackfillTerminal(backfill))
  useEffect(() => {
    if (!backfillId || !backfillRunning) return undefined
    let cancelled = false
    const poll = (): void => {
      api
        .getBackfill(backfillId)
        .then((rec) => {
          if (cancelled) return
          setBackfill(rec)
          setPollError(null)
          if (isBackfillTerminal(rec)) recentRes.reload()
        })
        .catch((err) => {
          if (!cancelled) setPollError(errorMessage(err))
        })
    }
    const timer = window.setInterval(poll, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backfillId, backfillRunning])

  const handleCancel = (): void => {
    if (!backfill || !canRun || isBackfillTerminal(backfill)) return
    const target = backfill
    modal.confirm({
      title: `取消批量运行 ${target.id}？`,
      content: '尚未开始的项会标记为已取消；正在运行的项会停止。已完成的项不受影响。',
      okText: '取消批量运行',
      cancelText: '继续执行',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        setCancelling(true)
        try {
          const rec = await api.cancelBackfill(target.id)
          setBackfill(rec)
          setPollError(null)
          message.success(`已取消批量运行 ${target.id}`)
          recentRes.reload()
        } catch (err) {
          message.error(errorMessage(err))
        } finally {
          setCancelling(false)
        }
      },
    })
  }

  const planColumns: TableProps<BackfillPlanItem>['columns'] = [
    { title: '日期', dataIndex: 'date', key: 'date', width: 122, render: (value: string) => <span className="mono-soft">{value}</span> },
    { title: '档位', dataIndex: 'slot', key: 'slot', width: 84, render: (value: string) => <span className="mono">{value}</span> },
    {
      title: '计划状态',
      dataIndex: 'status',
      key: 'status',
      width: 108,
      render: (value: string) => <BackfillItemStatusTag status={value} />,
    },
    {
      title: '已有运行',
      dataIndex: 'existingRunSeq',
      key: 'existingRunSeq',
      width: 110,
      render: (value: number | null | undefined) =>
        typeof value === 'number' ? (
          <Link to={`/runs/${encodeURIComponent(plan?.jobCode ?? '')}/${value}`} className="row-link" data-testid={`backfill-existing-run-${value}`}>
            #{value}
          </Link>
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      title: '说明',
      dataIndex: 'reason',
      key: 'reason',
      render: (value: string | null | undefined) => <span>{backfillReasonLabel(value)}</span>,
    },
  ]

  const itemColumns: TableProps<BackfillItem>['columns'] = [
    { title: '日期', dataIndex: 'date', key: 'date', width: 122, render: (value: string) => <span className="mono-soft">{value}</span> },
    { title: '档位', dataIndex: 'slot', key: 'slot', width: 84, render: (value: string) => <span className="mono">{value}</span> },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 108,
      render: (value: string) => <BackfillItemStatusTag status={value} />,
    },
    {
      title: '运行',
      dataIndex: 'runSeq',
      key: 'runSeq',
      width: 96,
      render: (value: number | null | undefined, record) =>
        typeof value === 'number' && backfill ? (
          <Link
            to={`/runs/${encodeURIComponent(backfill.jobCode)}/${value}`}
            className="row-link"
            data-testid={`backfill-item-run-${record.date}-${record.slot}`}
          >
            #{value}
          </Link>
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      title: '说明 / 错误',
      key: 'note',
      render: (_value, record) => (
        <span>{record.error || (record.reason ? backfillReasonLabel(record.reason) : '—')}</span>
      ),
    },
  ]

  const recentColumns: TableProps<Backfill>['columns'] = [
    {
      title: '批量运行记录',
      key: 'id',
      width: 120,
      render: (_value, record) => <span className="mono">{record.id}</span>,
    },
    {
      title: '作业',
      key: 'job',
      width: 220,
      render: (_value, record) => {
        const job = jobs.find((item) => item.code === record.jobCode)
        return (
          <div className="job-cell">
            <span className="job-cell__name">{job?.name ?? record.jobCode}</span>
            <span className="job-cell__meta mono">{record.jobCode}</span>
          </div>
        )
      },
    },
    {
      title: '状态',
      key: 'status',
      width: 108,
      render: (_value, record) => <BackfillStatusTag status={record.status} />,
    },
    {
      title: '进度',
      key: 'progress',
      width: 180,
      render: (_value, record) => {
        const progress = backfillProgress(record.items)
        return (
          <span className="mono-soft">
            {progress.done}/{progress.total}
            {progress.failed > 0 ? ` · 失败 ${progress.failed}` : ''}
          </span>
        )
      },
    },
    {
      title: '创建时间',
      key: 'createdAt',
      width: 162,
      render: (_value, record) => <span className="mono-soft">{formatDateTime(record.createdAt)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 84,
      render: (_value, record) => (
        <Button
          type="link"
          size="small"
          className="row-link-btn"
          onClick={() => setBackfill(record)}
          data-testid={`backfill-recent-view-${record.id}`}
        >
          查看
        </Button>
      ),
    },
  ]

  const formError = !dateCheck.ok
    ? dateCheck.error
    : !slotCheck.ok && slots.length > 0
      ? slotCheck.error
      : !paramsCheck.ok
        ? paramsCheck.error
        : null
  const canGenerate = canRun && Boolean(jobCode) && dateCheck.ok && slotCheck.ok && paramsCheck.ok
  const progress = backfill ? backfillProgress(backfill.items) : null
  const backfillRunningNow = Boolean(backfill && !isBackfillTerminal(backfill))

  return (
    <div className="page backfill-page">
      <PageHeader
        title="批量运行"
        description="按日期与档位批量发起运行，适用于漏跑补跑、历史重跑和批量验证；先生成计划确认要跳过或无效的项，再开始运行。"
        extra={
          <div className="page-header__actions">
            <Button
              icon={<ReloadOutlined />}
              onClick={() => {
                jobsRes.reload()
                recentRes.reload()
              }}
              loading={(jobsRes.loading && !!jobsRes.data) || (recentRes.loading && !!recentRes.data)}
              data-testid="backfill-refresh"
            >
              刷新
            </Button>
          </div>
        }
      />

      {!canRun && (
        <div className="inline-note" role="note" data-testid="backfill-readonly-note">
          你当前是{auth.user?.role === 'viewer' ? '查看者' : '只读角色'}，只能查看最近批量运行记录；生成计划、开始和取消批量运行需要操作员及以上角色。
        </div>
      )}

      <section className="card" aria-label="批量运行计划" data-testid="backfill-form">
        <div className="card__head">
          <h2 className="card__title">生成运行计划</h2>
          <span className="card__hint">日期最多 31 个、档位最多 12 个</span>
        </div>

        {jobsRes.loading && !jobsRes.data ? (
          <LoadingBlock label="正在加载作业列表…" rows={4} />
        ) : jobsRes.error && !jobsRes.data ? (
          <ErrorState title="加载作业列表失败" error={jobsRes.error} onRetry={() => jobsRes.reload()} />
        ) : jobs.length === 0 ? (
          <EmptyState compact title="还没有可批量运行的作业" description="请先到作业页创建并发布作业。" />
        ) : (
          <>
            <div className="form-grid">
              <div className="form-field">
                <label className="form-field__label" htmlFor="backfill-job">
                  作业
                </label>
                <Select
                  id="backfill-job"
                  showSearch
                  optionFilterProp="label"
                  placeholder="选择要批量运行的作业"
                  value={jobCode || undefined}
                  options={jobs.map((job) => ({ value: job.code, label: `${job.name}（${job.code}）` }))}
                  onChange={(value) => selectJob(value)}
                  data-testid="backfill-job-select"
                />
              </div>
              <div className="form-field">
                <span className="form-field__label">日期方式</span>
                <div data-testid="backfill-date-mode">
                  <Segmented<DateMode>
                    value={dateMode}
                    onChange={(value) => setDateMode(value)}
                    options={[
                      { label: '日期范围', value: 'range' },
                      { label: '日期列表', value: 'list' },
                    ]}
                    aria-label="选择日期输入方式"
                  />
                </div>
              </div>
              {dateMode === 'range' ? (
                <>
                  <div className="form-field">
                    <label className="form-field__label" htmlFor="backfill-date-start">
                      开始日期
                    </label>
                    <Input
                      id="backfill-date-start"
                      type="date"
                      value={rangeStart}
                      max={localDateString()}
                      onChange={(event) => {
                        setRangeStart(event.target.value)
                        setPlan(null)
                      }}
                      data-testid="backfill-date-start"
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-field__label" htmlFor="backfill-date-end">
                      结束日期
                    </label>
                    <Input
                      id="backfill-date-end"
                      type="date"
                      value={rangeEnd}
                      max={localDateString()}
                      onChange={(event) => {
                        setRangeEnd(event.target.value)
                        setPlan(null)
                      }}
                      data-testid="backfill-date-end"
                    />
                  </div>
                </>
              ) : (
                <div className="form-field backfill-field--wide">
                  <label className="form-field__label" htmlFor="backfill-date-list">
                    日期列表
                  </label>
                  <Input.TextArea
                    id="backfill-date-list"
                    rows={2}
                    placeholder="每行或用逗号分隔，如 2026-12-22, 2026-12-23"
                    value={dateListText}
                    onChange={(event) => {
                      setDateListText(event.target.value)
                      setPlan(null)
                    }}
                    data-testid="backfill-date-list"
                  />
                  <span className="form-field__help">格式 YYYY-MM-DD；去重后最多 31 个日期。</span>
                </div>
              )}
              <div className="form-field backfill-field--wide">
                <label className="form-field__label" htmlFor="backfill-slots">
                  档位（HH:MM）
                </label>
                <Select
                  id="backfill-slots"
                  mode="tags"
                  value={slots}
                  tokenSeparators={[',', '，', ' ']}
                  placeholder="输入 HH:MM 后回车，如 10:16"
                  onChange={(values) => {
                    setSlots(values.map((item) => String(item).trim()).filter(Boolean))
                    setPlan(null)
                  }}
                  options={slots.map((slot) => ({ value: slot, label: slot }))}
                  data-testid="backfill-slots"
                />
                <span className="form-field__help" data-testid="backfill-slots-hint">
                  {slotsHint}
                </span>
              </div>
              <div className="form-field backfill-field--wide">
                <label className="form-field__label" htmlFor="backfill-params">
                  自定义参数（JSON，可选）
                </label>
                <Input.TextArea
                  id="backfill-params"
                  rows={3}
                  placeholder='例如 {"flag": true, "region": "全部"}'
                  value={paramsText}
                  onChange={(event) => {
                    setParamsText(event.target.value)
                    setPlan(null)
                  }}
                  data-testid="backfill-params"
                />
                <span className="form-field__help">
                  必须是 JSON 对象；每项注入 {'params.batch'} = {'{ date, dateCompact, slot, slotCompact, runTs }'}；可用占位符 {'{{date}}'}（YYYY-MM-DD）、{'{{date_compact}}'}、{'{{slot}}'}、{'{{slot_compact}}'}、{'{{run_ts}}'}。
                </span>
              </div>
              <div className="form-field">
                <span className="form-field__label">已有成功运行</span>
                <label className="switch-field">
                  <Switch
                    size="small"
                    checked={skipExisting}
                    onChange={(checked) => {
                      setSkipExisting(checked)
                      setPlan(null)
                    }}
                    aria-label="跳过已有成功档"
                    data-testid="backfill-skip-existing"
                  />
                  <span>跳过已有成功档</span>
                </label>
              </div>
            </div>

            {formError && (
              <div className="field-error" role="alert" data-testid="backfill-form-error">
                <span>{formError}</span>
              </div>
            )}
            {planError && (
              <Alert
                className="backfill-alert"
                type="error"
                showIcon
                title="生成运行计划失败"
                description={planError}
                data-testid="backfill-plan-error"
              />
            )}

            <div className="backfill-actions">
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() => void handlePlan()}
                loading={planLoading}
                disabled={!canGenerate || planLoading}
                data-testid="backfill-plan-submit"
              >
                生成运行计划
              </Button>
              <span className="hint-text">生成运行计划不会真正运行作业；确认计划后再开始批量运行。</span>
            </div>

            {plan && (
              <div className="backfill-plan" data-testid="backfill-plan">
                <div className="backfill-plan__head">
                  <div>
                    <h3 className="card__title">批量运行计划 · {plan.jobName}</h3>
                    <span className="card__hint">
                      共 {plan.items.length} 项：待运行 {plan.items.filter((item) => item.status === 'pending').length}，已跳过{' '}
                      {plan.items.filter((item) => item.status === 'skipped').length}，无效{' '}
                      {plan.items.filter((item) => item.status === 'invalid').length}
                    </span>
                  </div>
                  {canRun && (
                    <Button
                      type="primary"
                      onClick={openStart}
                      disabled={!planMatches || plan.items.every((item) => item.status !== 'pending')}
                      data-testid="backfill-start-submit"
                    >
                      开始批量运行
                    </Button>
                  )}
                </div>
                {!planMatches && (
                  <div className="inline-note" data-testid="backfill-plan-stale">
                    当前条件已修改，计划基于之前的条件生成；请重新「生成运行计划」后再开始批量运行。
                  </div>
                )}
                <div data-testid="backfill-plan-table">
                  <Table<BackfillPlanItem>
                    className="data-table"
                    rowKey={(record) => `${record.date}-${record.slot}`}
                    size="small"
                    columns={planColumns}
                    dataSource={plan.items}
                    pagination={false}
                    scroll={{ x: 560 }}
                  />
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {backfill && (
        <section className="card" aria-label="批量运行进度" data-testid="backfill-progress">
          <div className="card__head">
            <div>
              <h2 className="card__title">
                批量运行进度 <span className="mono">{backfill.id}</span>
              </h2>
              <span className="card__hint">
                作业 <span className="mono">{backfill.jobCode}</span> · 创建于 {formatDateTime(backfill.createdAt)}
                {progress
                  ? ` · 已完成 ${progress.done}/${progress.total}（成功 ${progress.success}，失败 ${progress.failed}，跳过 ${progress.skipped}，无效 ${progress.invalid}，取消 ${progress.cancelled}）`
                  : ''}
              </span>
            </div>
            <div className="backfill-progress__actions">
              <BackfillStatusTag status={backfill.status} />
              {backfillRunningNow && <span className="hint-text">每 2 秒自动刷新</span>}
              {canRun && backfillRunningNow && (
                <Button
                  danger
                  icon={<StopOutlined />}
                  onClick={handleCancel}
                  loading={cancelling}
                  data-testid="backfill-cancel"
                >
                  取消批量运行
                </Button>
              )}
            </div>
          </div>
          {pollError && (
            <div className="inline-error" role="alert">
              <span>刷新批量运行进度失败：{pollError}</span>
              <Button size="small" onClick={() => setPollError(null)}>
                知道了
              </Button>
            </div>
          )}
          <div data-testid="backfill-progress-table">
            <Table<BackfillItem>
              className="data-table"
              rowKey={(record) => `${record.date}-${record.slot}`}
              size="small"
              columns={itemColumns}
              dataSource={backfill.items}
              pagination={false}
              scroll={{ x: 620 }}
              locale={{ emptyText: <EmptyState compact title="没有批量运行项" /> }}
            />
          </div>
        </section>
      )}

      <section className="card" aria-label="最近批量运行记录" data-testid="backfill-recent">
        <div className="card__toolbar">
          <div className="card__head">
            <div>
              <h2 className="card__title">最近批量运行记录</h2>
              <span className="card__hint">服务重启后记录会清空，但已启动的运行仍会保留。</span>
            </div>
          </div>
          <span className="toolbar-summary__count">{recentRes.data ? `共 ${recentRes.data.length} 条` : ''}</span>
        </div>
        {recentRes.loading && !recentRes.data ? (
          <LoadingBlock label="正在加载最近批量运行记录…" rows={4} />
        ) : recentRes.error && !recentRes.data ? (
          <ErrorState title="加载最近批量运行记录失败" error={recentRes.error} onRetry={() => recentRes.reload()} />
        ) : (
          <Table<Backfill>
            className="data-table"
            rowKey="id"
            size="middle"
            columns={recentColumns}
            dataSource={recentRes.data ?? []}
            loading={recentRes.loading && !!recentRes.data}
            pagination={false}
            scroll={{ x: 820 }}
            locale={{
              emptyText: (
                <EmptyState
                  compact
                  title="暂无批量运行记录"
                  description="在上方选择作业与日期生成计划，确认后开始批量运行。"
                />
              ),
            }}
          />
        )}
        {recentRes.error !== null && recentRes.data && (
          <div className="inline-error card__inline-error" role="alert">
            <span>刷新失败，当前显示的可能不是最新记录。</span>
            <Button size="small" onClick={() => recentRes.reload()}>
              重试
            </Button>
          </div>
        )}
      </section>

      <Modal
        open={startTarget !== null}
        title="开始批量运行？"
        onCancel={() => {
          if (!starting) setStartTarget(null)
        }}
        mask={{ closable: false }}
        keyboard={!starting}
        footer={
          <div className="modal-footer">
            <Button disabled={starting} onClick={() => setStartTarget(null)} data-testid="backfill-start-cancel">
              取消
            </Button>
            <Button
              type="primary"
              loading={starting}
              onClick={() => void handleStart()}
              data-testid="backfill-start-confirm"
            >
              开始批量运行
            </Button>
          </div>
        }
      >
        {startTarget && (
          <div data-testid="backfill-start-dialog">
            <p className="modal-intro">
              作业「{startTarget.jobName}」将按计划批量运行：
              <strong> 待运行 {startTarget.counts.pending} 项</strong>，跳过 {startTarget.counts.skipped} 项，无效{' '}
              {startTarget.counts.invalid} 项。
            </p>
            <Alert
              type="warning"
              showIcon
              title="批量运行会以正式运行方式执行"
              description="待运行的每一项都会创建一次正式运行，可能产生真实副作用（写入文件、发送通知等）。各项按顺序串行执行，失败不会阻断后续项。"
            />
            {startError && (
              <Alert
                className="backfill-alert"
                type="error"
                showIcon
                title="开始批量运行失败"
                description={startError}
                data-testid="backfill-start-error"
              />
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
