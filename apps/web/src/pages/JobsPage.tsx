import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App,
  Button,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Table,
  Tooltip,
  type MenuProps,
  type TableProps,
} from 'antd'
import {
  DownOutlined,
  ExclamationCircleOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, ApiError, errorMessage } from '../api/client'
import type { JobSummary, RunMode } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import {
  EnabledTag,
  RevisionTag,
  RunStatusTag,
} from '../components/StatusTag'
import { RunModal } from '../components/RunModal'
import { useResource } from '../hooks/useResource'
import { useMediaQuery } from '../hooks/useMediaQuery'
import {
  ROLE_LABEL,
  formatDateTime,
  formatDuration,
  formatRelative,
  schedulesDetail,
  schedulesSummary,
} from '../utils/format'

function isIdleFocus(): boolean {
  const a = document.activeElement
  if (!a || a === document.body || a === document.documentElement) return true
  const el = a as HTMLElement
  return (
    el.classList.contains('ant-modal-close') ||
    el.classList.contains('ant-drawer-close') ||
    el.getAttribute('aria-label') === 'Close'
  )
}

function focusAfterOpen(testId: string, force = false): void {
  const focus = (): void => {
    if (!force && !isIdleFocus()) return
    const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
    if (el && document.activeElement !== el) el.focus()
  }
  window.setTimeout(focus, 0)
  window.setTimeout(focus, 80)
  window.setTimeout(focus, 220)
}

function focusAfterClose(testId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus()
  }, 60)
}

interface CreateJobValues {
  code: string
  name: string
  description?: string
  group?: string
}

interface RunTarget {
  job: JobSummary
  mode: RunMode
}

export function JobsPage() {
  const { message, modal } = App.useApp()
  const auth = useAuth()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const canEdit = auth.can('editor')
  const canRun = auth.can('operator')
  const wideTable = useMediaQuery('(min-width: 1200px)')

  const search = searchParams.get('search') ?? ''
  const group = searchParams.get('group') ?? ''
  const enabledFilter = searchParams.get('enabled') ?? ''
  const page = Math.max(1, Number(searchParams.get('page') ?? '1') || 1)
  const size = Number(searchParams.get('size') ?? '10') || 10

  const jobsRes = useResource(
    (signal) =>
      api.listJobs(
        {
          page,
          size,
          search: search || undefined,
          group: group || undefined,
          enabled: enabledFilter === '' ? undefined : enabledFilter === 'true',
        },
        signal,
      ),
    [page, size, search, group, enabledFilter],
    { keepPreviousData: true },
  )

  const groupOptionsRes = useResource(
    async (signal) => {
      const res = await api.listJobs({ page: 1, size: 200 }, signal)
      return Array.from(new Set(res.items.map((item) => item.group).filter(Boolean))).sort()
    },
    [],
    { keepPreviousData: true },
  )

  const [searchInput, setSearchInput] = useState(search)
  useEffect(() => {
    setSearchInput(search)
  }, [search])

  const updateParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams)
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key)
        else next.set(key, value)
      }
      setSearchParams(next, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  // 搜索防抖 300ms；输入与 URL 同步
  useEffect(() => {
    const trimmed = searchInput.trim()
    if (trimmed === search) return undefined
    const timer = window.setTimeout(() => {
      updateParams({ search: trimmed || null, page: '1' })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [searchInput, search, updateParams])

  const hasFilters = Boolean(search || group || enabledFilter)

  const clearFilters = (): void => {
    setSearchInput('')
    updateParams({ search: null, group: null, enabled: null, page: '1' })
  }

  // 新建作业
  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createForm] = Form.useForm<CreateJobValues>()

  const openCreate = (): void => {
    setCreateError(null)
    setCreateOpen(true)
  }

  const handleCreate = async (values: CreateJobValues): Promise<void> => {
    setCreating(true)
    setCreateError(null)
    try {
      const detail = await api.createJob({
        code: values.code.trim(),
        name: values.name.trim(),
        description: values.description?.trim() || undefined,
        group: values.group?.trim() || undefined,
      })
      message.success(`已创建作业「${detail.name}」`)
      setCreateOpen(false)
      createForm.resetFields()
      setSearchInput('')
      // 创建成功后直接进入编辑器，继续配置节点、调度并发布
      navigate(`/jobs/${encodeURIComponent(detail.code)}`)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        createForm.setFields([{ name: 'code', errors: ['这个作业编号已被使用，请换一个'] }])
      }
      setCreateError(errorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  // 运行弹窗
  const [runTarget, setRunTarget] = useState<RunTarget | null>(null)

  // 启用/停用
  const handleToggle = (job: JobSummary): void => {
    const disabling = job.enabled
    modal.confirm({
      title: disabling ? `停用作业「${job.name}」？` : `启用作业「${job.name}」？`,
      icon: <ExclamationCircleOutlined />,
      content: disabling
        ? '停用后暂停自动运行，已发布内容不变；仍可手动运行。'
        : '启用后将按计划自动运行。',
      okText: disabling ? '停用作业' : '启用作业',
      cancelText: '取消',
      okButtonProps: disabling ? { danger: true, 'data-testid': 'confirm-toggle-job' } as never : undefined,
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          if (disabling) await api.disableJob(job.code)
          else await api.enableJob(job.code)
          message.success(disabling ? `已停用作业「${job.name}」` : `已启用作业「${job.name}」`)
          jobsRes.reload()
        } catch (err) {
          message.error(errorMessage(err))
        }
      },
      afterClose: () => focusAfterClose(`job-more-${job.code}`),
    })
  }

  // 删除
  const handleDelete = (job: JobSummary): void => {
    modal.confirm({
      title: `删除作业「${job.name}」？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>
            将永久删除作业「{job.name}」的草稿与全部已发布修订，无法恢复。
          </p>
          <p>历史运行记录保留，但不能再发起新的运行。</p>
        </div>
      ),
      okText: '删除作业',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          await api.deleteJob(job.code)
          message.success(`已删除作业「${job.name}」`)
          jobsRes.reload()
        } catch (err) {
          message.error(errorMessage(err))
        }
      },
      afterClose: () => focusAfterClose(`job-more-${job.code}`),
    })
  }

  const roleHint = useMemo(() => {
    if (canEdit) return null
    return `你当前是${ROLE_LABEL[auth.user?.role ?? 'viewer']}，只能查看${canRun ? '和运行作业' : '内容'}，不能新建或编辑作业。`
  }, [auth.user?.role, canEdit, canRun])

  const columns: TableProps<JobSummary>['columns'] = [
    {
      title: '作业',
      dataIndex: 'name',
      key: 'job',
      fixed: 'left',
      width: 230,
      render: (_value, record) => (
        <div className="job-cell">
          <Link
            to={`/jobs/${encodeURIComponent(record.code)}`}
            className="job-cell__name"
            title={record.name}
            data-testid={`job-link-${record.code}`}
          >
            {record.name}
          </Link>
          <div className="job-cell__meta">
            <span className="mono job-cell__code">{record.code}</span>
            {record.description && (
              <span className="job-cell__desc" title={record.description}>
                · {record.description}
              </span>
            )}
          </div>
        </div>
      ),
    },
    {
      title: '分组',
      dataIndex: 'group',
      key: 'group',
      width: 92,
      responsive: ['xl'],
      ellipsis: true,
      render: (value: string) => value || <span className="muted">—</span>,
    },
    {
      title: '调度',
      dataIndex: 'schedules',
      key: 'schedules',
      width: 150,
      render: (_value, record) => (
        <Tooltip title={schedulesDetail(record.schedules) || undefined}>
          <span className="cell-ellipsis mono-soft" title={schedulesSummary(record.schedules)}>
            {schedulesSummary(record.schedules)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 158,
      render: (_value, record) => (
        <div className="tag-stack">
          <EnabledTag enabled={record.enabled} />
          <RevisionTag revisionNo={record.revisionNo} dirty={record.revisionDirty} />
        </div>
      ),
    },
    {
      title: '最近运行',
      key: 'lastRun',
      width: 176,
      render: (_value, record) =>
        record.lastRun ? (
          <div className="run-cell">
            <Link
              to={`/runs/${encodeURIComponent(record.code)}/${record.lastRun.runSeq}`}
              className="run-cell__link"
            >
              <span className="sr-only">查看最近运行：</span>
              <RunStatusTag status={record.lastRun.status} />
              <span className="mono">#{record.lastRun.runSeq}</span>
            </Link>
            <div className="run-cell__meta">
              {formatRelative(record.lastRun.startedAt ?? record.lastRun.finishedAt)}
              {record.lastRun.durationMs !== null ? ` · ${formatDuration(record.lastRun.durationMs)}` : ''}
            </div>
          </div>
        ) : (
          <span className="muted">暂无运行</span>
        ),
    },
    {
      title: '下次运行',
      key: 'nextRun',
      width: 144,
      responsive: ['xl'],
      render: (_value, record) =>
        record.enabled && record.nextRunAt ? (
          <div className="next-run">
            <span className="mono-soft">{formatDateTime(record.nextRunAt, false)}</span>
            <span className="muted">{formatRelative(record.nextRunAt)}</span>
          </div>
        ) : (
          <span className="muted">{record.enabled ? '按计划自动运行' : '已停用'}</span>
        ),
    },
    {
      title: '操作',
      key: 'actions',
      fixed: 'right',
      width: 168,
      render: (_value, record) => {
        const runItems: MenuProps['items'] = [
          {
            key: 'run-test',
            label: <span data-testid={`job-run-test-${record.code}`}>试运行</span>,
          },
          {
            key: 'run-real',
            label: <span data-testid={`job-run-real-${record.code}`}>正式运行</span>,
          },
        ]
        const moreItems: MenuProps['items'] = []
        if (canEdit) {
          moreItems.push({
            key: 'toggle',
            label: (
              <span data-testid={`job-toggle-${record.code}`}>
                {record.enabled ? '停用作业' : '启用作业'}
              </span>
            ),
          })
          moreItems.push({
            key: 'delete',
            danger: true,
            disabled: record.enabled,
            label: (
              <span data-testid={`job-delete-${record.code}`}>
                {record.enabled ? '删除作业（需先停用）' : '删除作业'}
              </span>
            ),
          })
        }
        const onMoreClick: MenuProps['onClick'] = ({ key }) => {
          if (key === 'toggle') handleToggle(record)
          if (key === 'delete') handleDelete(record)
        }
        return (
          <div className="row-actions">
            <Link to={`/jobs/${encodeURIComponent(record.code)}`} className="row-link">
              编辑
            </Link>
            <Tooltip title={canRun ? undefined : '需要操作员及以上角色才能运行作业'}>
              <Dropdown
                trigger={['click']}
                disabled={!canRun}
                menu={{
                  items: runItems,
                  onClick: ({ key }) => setRunTarget({ job: record, mode: key === 'run-real' ? 'real' : 'test' }),
                }}
              >
                <Button
                  type="text"
                  size="small"
                  className="row-action-btn"
                  disabled={!canRun}
                  data-testid={`job-run-${record.code}`}
                  aria-label={`运行作业 ${record.name}`}
                >
                  运行 <DownOutlined aria-hidden />
                </Button>
              </Dropdown>
            </Tooltip>
            {canEdit && (
              <Dropdown trigger={['click']} menu={{ items: moreItems, onClick: onMoreClick }}>
                <Button
                  type="text"
                  size="small"
                  className="row-action-btn row-action-btn--icon"
                  icon={<MoreOutlined aria-hidden />}
                  data-testid={`job-more-${record.code}`}
                  aria-label={`更多操作：${record.name}`}
                  title="更多操作"
                />
              </Dropdown>
            )}
          </div>
        )
      },
    },
  ]

  const items = jobsRes.data?.items ?? []
  const total = jobsRes.data?.total ?? 0
  const initialLoading = jobsRes.loading && !jobsRes.data
  const groupOptions = (groupOptionsRes.data ?? []).map((g) => ({ value: g, label: g }))
  if (group && !groupOptions.some((o) => o.value === group)) {
    groupOptions.push({ value: group, label: group })
  }

  return (
    <div className="page">
      <PageHeader
        title="作业"
        description="创建、编辑并发布调度作业，查看每次运行的状态。"
        extra={
          <div className="page-header__actions">
            <Button icon={<ReloadOutlined />} onClick={() => jobsRes.reload()} loading={jobsRes.loading && !!jobsRes.data}>
              刷新
            </Button>
            {canEdit && (
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreate} data-testid="jobs-create">
                新建作业
              </Button>
            )}
          </div>
        }
      />

      <section className="card" aria-label="作业列表">
        <div className="card__toolbar">
          <div className="filter-bar">
            <Input
              allowClear
              prefix={<SearchOutlined aria-hidden />}
              placeholder="搜索作业名称、分组或负责人"
              aria-label="搜索作业"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onPressEnter={() => updateParams({ search: searchInput.trim() || null, page: '1' })}
              className="filter-search"
              data-testid="jobs-search"
            />
            <Select
              allowClear
              placeholder="全部分组"
              aria-label="按分组筛选"
              value={group || undefined}
              options={groupOptions}
              onChange={(value) => updateParams({ group: value ?? null, page: '1' })}
              className="filter-select"
              data-testid="jobs-group-filter"
            />
            <Select
              allowClear
              placeholder="全部状态"
              aria-label="按启用状态筛选"
              value={enabledFilter === '' ? undefined : enabledFilter}
              options={[
                { value: 'true', label: '已启用' },
                { value: 'false', label: '已停用' },
              ]}
              onChange={(value) => updateParams({ enabled: value ?? null, page: '1' })}
              className="filter-select filter-select--narrow"
              data-testid="jobs-enabled-filter"
            />
            {hasFilters && (
              <Button type="link" onClick={clearFilters} className="filter-clear" data-testid="jobs-clear-filters">
                清除筛选
              </Button>
            )}
          </div>
          <div className="toolbar-summary" aria-live="polite">
            {jobsRes.data ? `共 ${total} 个作业` : ''}
          </div>
        </div>
        {roleHint && (
          <div className="inline-note" role="note">
            {roleHint}
          </div>
        )}

        {initialLoading ? (
          <LoadingBlock label="正在加载作业列表…" rows={6} />
        ) : jobsRes.error && !jobsRes.data ? (
          <ErrorState title="加载作业列表失败" error={jobsRes.error} onRetry={() => jobsRes.reload()} />
        ) : (
          <div data-testid="jobs-table">
          <Table<JobSummary>
            className="data-table"
            rowKey="code"
            size="middle"
            columns={columns}
            dataSource={items}
            loading={jobsRes.loading && !!jobsRes.data}
            scroll={{ x: wideTable ? 1094 : 872 }}
            onRow={(record) =>
              ({ 'data-testid': `job-row-${record.code}` }) as React.HTMLAttributes<HTMLElement>
            }
            pagination={{
              current: page,
              pageSize: size,
              total,
              showSizeChanger: true,
              pageSizeOptions: [10, 20, 50],
              showTotal: (count) => `共 ${count} 个作业`,
              hideOnSinglePage: false,
              onChange: (nextPage, nextSize) =>
                updateParams({ page: String(nextPage), size: String(nextSize) }),
            }}
            locale={{
              emptyText: hasFilters ? (
                <EmptyState
                  compact
                  title="没有匹配的作业"
                  description="当前搜索或筛选条件下没有作业，请调整条件或清除筛选。"
                  action={
                    <Button onClick={clearFilters} data-testid="jobs-empty-clear">
                      清除筛选
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  compact
                  title="还没有作业"
                  description={
                    canEdit
                      ? '新建作业，用拖拽方式安排节点与运行时间。'
                      : '目前没有可查看的作业，请联系编辑者或管理员创建。'
                  }
                  action={
                    canEdit ? (
                      <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                        新建作业
                      </Button>
                    ) : undefined
                  }
                />
              ),
            }}
          />
          </div>
        )}
        {jobsRes.error !== null && jobsRes.data && (
          <div className="inline-error card__inline-error" role="alert">
            <span>刷新失败，当前显示的可能不是最新内容。请稍后重试。</span>
            <Button size="small" onClick={() => jobsRes.reload()}>
              重试
            </Button>
            <details className="tech-details">
              <summary>技术信息（供管理员排查）</summary>
              <pre>{errorMessage(jobsRes.error)}</pre>
            </details>
          </div>
        )}
      </section>

      <Modal
        open={createOpen}
        title="新建作业"
        onCancel={() => {
          if (creating) return
          setCreateOpen(false)
        }}
        afterClose={() => {
          createForm.resetFields()
          setCreateError(null)
          focusAfterClose('jobs-create')
        }}
        afterOpenChange={(visible) => {
          if (visible) focusAfterOpen('job-create-code')
        }}
        mask={{ closable: false }}
        width={540}
        footer={
          <div className="modal-footer">
            <Button
              onClick={() => {
                if (!creating) setCreateOpen(false)
              }}
              disabled={creating}
            >
              取消
            </Button>
            <Button
              type="primary"
              loading={creating}
              onClick={() => createForm.submit()}
              data-testid="job-create-submit"
            >
              {creating ? '创建中…' : '创建作业'}
            </Button>
          </div>
        }
      >
        <p className="modal-intro">
          创建后进入编辑页，可继续添加节点并发布。
        </p>
        {createError && <Alert type="error" showIcon title="创建作业失败" description={createError} />}
        <Form<CreateJobValues>
          form={createForm}
          layout="vertical"
          requiredMark={false}
          onFinish={(values) => void handleCreate(values)}
          onFinishFailed={({ errorFields }) => {
            const first = errorFields[0]?.name?.[0]
            if (first) focusAfterOpen(`job-create-${String(first)}`, true)
          }}
        >
          <Form.Item
            name="code"
            label="作业编号"
            extra="用于区分作业；2–64 位小写字母、数字或 . _ -，创建后不可修改。"
            rules={[
              { required: true, message: '请输入作业编号' },
              {
                pattern: /^[a-z0-9][a-z0-9._-]{1,63}$/,
                message: '需为 2–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头',
              },
            ]}
          >
            <Input placeholder="例如 daily-report" autoComplete="off" spellCheck={false} data-testid="job-create-code" />
          </Form.Item>
          <Form.Item
            name="name"
            label="作业名称"
            rules={[
              { required: true, whitespace: true, message: '请输入作业名称' },
              { max: 120, message: '作业名称不能超过 120 个字符' },
            ]}
          >
            <Input placeholder="例如 每日报表生成" data-testid="job-create-name" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea
              rows={2}
              maxLength={500}
              showCount
              placeholder="可选：说明作业的用途与影响范围"
              data-testid="job-create-description"
            />
          </Form.Item>
          <Form.Item name="group" label="分组">
            <Input placeholder="可选：例如 数据加工" maxLength={60} data-testid="job-create-group" />
          </Form.Item>
        </Form>
      </Modal>

      {runTarget && (
        <RunModal
          open={!!runTarget}
          jobCode={runTarget.job.code}
          jobName={runTarget.job.name}
          mode={runTarget.mode}
          returnFocusTestId={`job-run-${runTarget.job.code}`}
          onClose={() => setRunTarget(null)}
          onStarted={(run) => {
            setRunTarget(null)
            navigate(`/runs/${encodeURIComponent(run.jobCode)}/${run.runSeq}`)
          }}
        />
      )}
    </div>
  )
}
