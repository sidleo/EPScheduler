import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  App,
  Button,
  Form,
  Input,
  Modal,
  Select,
  Switch,
  Table,
  Tooltip,
  type TableProps,
} from 'antd'
import {
  CheckCircleFilled,
  ExclamationCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { api, errorMessage, isApiError } from '../api/client'
import type { AuditItem, Role, SystemInfo, SystemStats, User } from '../api/types'
import { PageHeader } from '../components/PageHeader'
import { CodeBlock } from '../components/CodeBlock'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { RoleTag, ToneTag } from '../components/StatusTag'
import { usePluginCatalog } from '../hooks/usePluginCatalog'
import { usePluginSettings } from '../hooks/usePluginSettings'
import { useResource } from '../hooks/useResource'
import {
  availableSettingsBuiltinSections,
  pluginSettingsTabKey,
  resolveSettingsTabForRole,
  settingsPluginFrameTestId,
  settingsPluginSectionTestId,
} from '../utils/settings'
import {
  ROLE_DESCRIPTION,
  ROLE_LABEL,
  formatDateTime,
  formatJson,
  formatUptime,
  isPlainObject,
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

function focusByTestId(testId: string, force = false): void {
  const focus = (): void => {
    if (!force && !isIdleFocus()) return
    const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
    if (el && document.activeElement !== el) el.focus()
  }
  window.setTimeout(focus, 20)
  window.setTimeout(focus, 90)
  window.setTimeout(focus, 240)
}

const STAT_LABEL: Record<string, string> = {
  jobs: '作业总数',
  enabledJobs: '已启用作业',
  runs: '运行记录总数',
  plugins: '已安装插件',
  users: '用户数',
  nodes: '可用节点类型',
}

const AUDIT_ACTION_LABEL: Record<string, string> = {
  'auth.login.success': '登录成功',
  'auth.login.failure': '登录失败',
  'auth.logout': '退出登录',
  'auth.password.change': '修改密码',
  'job.create': '创建作业',
  'job.update': '保存作业草稿',
  'job.validate': '检查作业',
  'job.publish': '发布版本',
  'job.rollback': '恢复版本为草稿',
  'job.enable': '启用作业',
  'job.disable': '停用作业',
  'job.delete': '删除作业',
  'job.webhook_rotate': '重新生成外部触发密钥',
  'run.start': '启动运行',
  'run.stop': '停止运行',
  'run.retry': '重试失败节点',
  'webhook.trigger': '外部触发运行',
  'user.create': '创建用户',
  'user.update': '更新用户',
  'user.delete': '删除用户',
  'plugin.resolve': '读取插件来源',
  'plugin.resolve-upload': '读取本地安装包',
  'plugin.install-upload': '从本地安装包安装',
  'plugin.install': '安装插件',
  'plugin.enable': '启用插件',
  'plugin.disable': '停用插件',
  'plugin.rollback': '切换插件版本',
  'plugin.remove': '卸载插件',
  'plugin.install-bundle': '离线安装插件',
  'settings.update': '更新系统设置',
}

function auditSummary(item: AuditItem): string {
  if (isPlainObject(item.details)) {
    const summary = item.details.summary
    if (typeof summary === 'string' && summary.trim()) return summary
    const keys = Object.keys(item.details)
    if (keys.length === 0) return '—'
    return JSON.stringify(item.details)
  }
  if (typeof item.details === 'string' && item.details) return item.details
  return '—'
}

/* ------------------------------- 概览 ------------------------------- */

function SystemOverview() {
  const healthRes = useResource((signal) => api.health(signal), [])
  const infoRes = useResource((signal) => api.systemInfo(signal), [])
  const statsRes = useResource((signal) => api.systemStats(signal), [])

  const info: SystemInfo | null = infoRes.data
  const stats: SystemStats | null = statsRes.data

  const statEntries: Array<[string, unknown]> = stats
    ? [
        ...Object.keys(STAT_LABEL)
          .filter((key) => key in stats)
          .map((key) => [key, stats[key]] as [string, unknown]),
        ...Object.entries(stats).filter(([key]) => !(key in STAT_LABEL)),
      ]
    : []

  return (
    <div className="system-grid">
      <section className="card system-card" aria-label="服务状态">
        <div className="card__head">
          <h2 className="card__title">服务状态</h2>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => healthRes.reload()}
            loading={healthRes.loading && !!healthRes.data}
            aria-label="刷新服务状态"
          >
            刷新
          </Button>
        </div>
        {healthRes.loading && !healthRes.data ? (
          <LoadingBlock label="正在检查服务状态…" rows={2} />
        ) : healthRes.error && !healthRes.data ? (
          <ErrorState compact title="暂时无法获取服务状态" error={healthRes.error} onRetry={() => healthRes.reload()} />
        ) : healthRes.data ? (
          <>
            <div className="health-banner">
              {healthRes.data.status === 'ok' ? (
                <ToneTag tone="success" icon={<CheckCircleFilled aria-hidden />}>
                  运行正常
                </ToneTag>
              ) : (
                <ToneTag tone="warning" icon={<ExclamationCircleOutlined aria-hidden />}>
                  状态异常
                </ToneTag>
              )}
              <span className="health-banner__hint" data-testid="health-status">
                {healthRes.data.status === 'ok'
                  ? '服务运行正常，各项功能可用。'
                  : '服务状态异常，请联系管理员查看服务日志。'}
              </span>
            </div>
            <dl className="summary-list summary-list--compact">
              <div className="summary-list__row">
                <dt>服务版本</dt>
                <dd className="mono">{healthRes.data.version}</dd>
              </div>
              <div className="summary-list__row">
                <dt>运行时长</dt>
                <dd>{formatUptime(healthRes.data.uptimeSeconds)}</dd>
              </div>
            </dl>
          </>
        ) : null}
      </section>

      <section className="card system-card" aria-label="版本信息">
        <div className="card__head">
          <h2 className="card__title">版本信息</h2>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => infoRes.reload()}
            loading={infoRes.loading && !!infoRes.data}
            aria-label="刷新技术信息"
          >
            刷新
          </Button>
        </div>
        {infoRes.loading && !infoRes.data ? (
          <LoadingBlock label="正在读取版本信息…" rows={3} />
        ) : infoRes.error && !infoRes.data ? (
          <ErrorState compact title="暂时无法获取版本信息" error={infoRes.error} onRetry={() => infoRes.reload()} />
        ) : info ? (
          <>
            <dl className="summary-list summary-list--compact">
              <div className="summary-list__row">
                <dt>应用版本</dt>
                <dd className="mono">{info.version || '—'}</dd>
              </div>
              <div className="summary-list__row">
                <dt>已运行时间</dt>
                <dd>{formatUptime(info.uptimeSeconds)}</dd>
              </div>
            </dl>
            <details className="tech-details">
              <summary>技术信息（供管理员排查）</summary>
              <dl className="summary-list summary-list--compact">
                <div className="summary-list__row">
                  <dt>Node.js 版本</dt>
                  <dd className="mono">{info.node || '—'}</dd>
                </div>
                <div className="summary-list__row">
                  <dt>Cordis 版本</dt>
                  <dd className="mono">{info.cordis || '—'}</dd>
                </div>
                <div className="summary-list__row">
                  <dt>已启用插件</dt>
                  <dd className="num">{info.plugins ?? '—'}</dd>
                </div>
                <div className="summary-list__row">
                  <dt>可用节点类型</dt>
                  <dd className="num">{info.nodes ?? '—'}</dd>
                </div>
              </dl>
            </details>
          </>
        ) : null}
      </section>

      <section className="card system-card system-card--wide" aria-label="数据概览">
        <div className="card__head">
          <h2 className="card__title">数据概览</h2>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => statsRes.reload()}
            loading={statsRes.loading && !!statsRes.data}
            aria-label="刷新数据概览"
          >
            刷新
          </Button>
        </div>
        {statsRes.loading && !statsRes.data ? (
          <LoadingBlock label="正在读取数据概览…" rows={2} />
        ) : statsRes.error && !statsRes.data ? (
          <ErrorState compact title="暂时无法获取数据概览" error={statsRes.error} onRetry={() => statsRes.reload()} />
        ) : statEntries.length === 0 ? (
          <EmptyState compact title="暂时没有可显示的统计数据" description="请稍后再来看看。" />
        ) : (
          <dl className="stat-grid" data-testid="system-stats">
            {statEntries.map(([key, value]) => (
              <div className="stat-cell" key={key}>
                <dt>{STAT_LABEL[key] ?? key}</dt>
                <dd className="mono num">
                  {typeof value === 'number'
                    ? value.toLocaleString('zh-CN')
                    : value === null || value === undefined
                      ? '—'
                      : typeof value === 'string'
                        ? value
                        : formatJson(value)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    </div>
  )
}

/* ------------------------------- 用户管理 ------------------------------- */

interface UserFormValues {
  username: string
  displayName: string
  role: Role
  active?: boolean
  password?: string
  confirmPassword?: string
}

type UserModalState =
  | { type: 'create' }
  | { type: 'edit'; user: User }
  | { type: 'reset'; user: User }
  | null

function UsersTab() {
  const auth = useAuth()
  const { message, modal } = App.useApp()
  const usersRes = useResource(async (signal) => (await api.listUsers(signal)).items, [])
  const { setData: setUsers, reload, data: users, loading, error } = usersRes
  const [modalState, setModalState] = useState<UserModalState>(null)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [form] = Form.useForm<UserFormValues>()
  const selectedRole = Form.useWatch('role', form) as Role | undefined

  const currentUserId = auth.user?.id

  useEffect(() => {
    if (!modalState) return
    setFormError(null)
    setSubmitting(false)
    if (modalState.type === 'create') {
      form.setFieldsValue({ username: '', displayName: '', role: 'viewer', password: '', confirmPassword: '' })
    } else if (modalState.type === 'edit') {
      const u = modalState.user
      form.setFieldsValue({
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        active: u.active,
        password: '',
        confirmPassword: '',
      })
    } else {
      form.setFieldsValue({ password: '', confirmPassword: '' })
    }
  }, [modalState, form])

  const closeModal = (): void => {
    if (submitting) return
    setModalState(null)
  }

  const handleSubmit = async (values: UserFormValues): Promise<void> => {
    if (!modalState) return
    setSubmitting(true)
    setFormError(null)
    try {
      if (modalState.type === 'create') {
        const created = await api.createUser({
          username: values.username.trim(),
          displayName: values.displayName.trim(),
          password: values.password ?? '',
          role: values.role,
        })
        setUsers((prev) => (prev ? [...prev, created] : [created]))
        message.success(`已创建用户「${created.displayName}」`)
        setModalState(null)
      } else if (modalState.type === 'edit') {
        const target = modalState.user
        const isSelf = target.id === currentUserId
        const updated = await api.updateUser(target.id, {
          displayName: values.displayName.trim(),
          role: isSelf ? target.role : values.role,
          active: isSelf ? target.active : Boolean(values.active),
        })
        setUsers((prev) => (prev ? prev.map((u) => (u.id === updated.id ? updated : u)) : prev))
        message.success(`已更新用户「${updated.displayName}」`)
        setModalState(null)
      } else {
        const updated = await api.updateUser(modalState.user.id, { password: values.password ?? '' })
        setUsers((prev) => (prev ? prev.map((u) => (u.id === updated.id ? updated : u)) : prev))
        message.success(`已重置用户「${updated.displayName}」的密码`)
        setModalState(null)
      }
    } catch (err) {
      if (isApiError(err) && err.status === 409 && modalState.type === 'create') {
        form.setFields([{ name: 'username', errors: ['该用户名已存在，请更换'] }])
      }
      setFormError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = (user: User): void => {
    modal.confirm({
      title: `删除用户「${user.displayName}（${user.username}）」？`,
      icon: <ExclamationCircleOutlined />,
      content: (
        <div>
          <p>将永久删除该账号，该用户无法再登录，且无法恢复。</p>
          <p>该用户的操作记录会保留。不能删除当前登录的账号或最后一个管理员账号。</p>
        </div>
      ),
      okText: '删除用户',
      cancelText: '取消',
      okButtonProps: { danger: true },
      focusable: { autoFocusButton: 'cancel' },
      onOk: async () => {
        try {
          await api.deleteUser(user.id)
          setUsers((prev) => (prev ? prev.filter((u) => u.id !== user.id) : prev))
          message.success(`已删除用户「${user.displayName}」`)
        } catch (err) {
          message.error(errorMessage(err))
          reload()
        }
      },
    })
  }

  const columns: TableProps<User>['columns'] = [
    {
      title: '用户名',
      dataIndex: 'username',
      key: 'username',
      width: 150,
      render: (value: string, record) => (
        <span className="mono">
          {value}
          {record.id === currentUserId && <span className="self-mark">（当前用户）</span>}
        </span>
      ),
    },
    { title: '显示名', dataIndex: 'displayName', key: 'displayName', width: 160, ellipsis: true },
    {
      title: '角色',
      dataIndex: 'role',
      key: 'role',
      width: 160,
      render: (role: Role) => (
        <Tooltip title={ROLE_DESCRIPTION[role]}>
          <span className="role-cell">
            <RoleTag role={role} />
            <span className="muted small-text role-cell__code">{role}</span>
          </span>
        </Tooltip>
      ),
    },
    {
      title: '状态',
      dataIndex: 'active',
      key: 'active',
      width: 100,
      render: (active: boolean) => (
        <ToneTag
          tone={active ? 'success' : 'neutral'}
          icon={active ? <CheckCircleFilled aria-hidden /> : <StopOutlined aria-hidden />}
        >
          {active ? '启用' : '停用'}
        </ToneTag>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 222,
      render: (_value, record) => {
        const isSelf = record.id === currentUserId
        return (
          <div className="row-actions">
            <Button
              type="link"
              size="small"
              className="row-link-btn"
              onClick={() => setModalState({ type: 'edit', user: record })}
              data-testid={`user-edit-${record.username}`}
            >
              编辑
            </Button>
            <Button
              type="link"
              size="small"
              className="row-link-btn"
              onClick={() => setModalState({ type: 'reset', user: record })}
              data-testid={`user-reset-${record.username}`}
            >
              重置密码
            </Button>
            {isSelf ? (
              <Tooltip title="不能删除当前登录的账号">
                <Button type="link" size="small" danger disabled>
                  删除
                </Button>
              </Tooltip>
            ) : (
              <Button
                type="link"
                size="small"
                danger
                onClick={() => handleDelete(record)}
                data-testid={`user-delete-${record.username}`}
              >
                删除
              </Button>
            )}
          </div>
        )
      },
    },
  ]

  const modalTitle =
    modalState?.type === 'create'
      ? '新建用户'
      : modalState?.type === 'edit'
        ? `编辑用户：${modalState.user.displayName}`
        : modalState?.type === 'reset'
          ? `重置密码：${modalState.user.displayName}`
          : ''

  const isSelfEdit = modalState?.type === 'edit' && modalState.user.id === currentUserId

  return (
    <div className="tab-pane">
      <div className="card__toolbar">
        <div className="toolbar-summary">{users ? `共 ${users.length} 个用户` : ''}</div>
        <div className="page-header__actions">
          <Button icon={<ReloadOutlined />} onClick={() => reload()} loading={loading && !!users}>
            刷新
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setModalState({ type: 'create' })}
            data-testid="user-create"
          >
            新建用户
          </Button>
        </div>
      </div>
      {loading && !users ? (
        <LoadingBlock label="正在加载用户列表…" rows={4} />
      ) : error && !users ? (
        <ErrorState title="加载用户列表失败" error={error} onRetry={() => reload()} />
      ) : (
        <div data-testid="users-table">
        <Table<User>
          className="data-table"
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={users ?? []}
          loading={loading && !!users}
          pagination={false}
          scroll={{ x: 792 }}
          onRow={(record) =>
            ({ 'data-testid': `user-row-${record.username}` }) as React.HTMLAttributes<HTMLElement>
          }
          locale={{
            emptyText: (
              <EmptyState compact title="暂无用户" description="新建一个用户账号并分配角色。" />
            ),
          }}
        />
        </div>
      )}

      <Modal
        open={!!modalState}
        title={modalTitle}
        onCancel={closeModal}
        footer={
          <div className="modal-footer">
            <Button onClick={closeModal} disabled={submitting}>
              取消
            </Button>
            <Button
              type="primary"
              danger={modalState?.type === 'reset'}
              loading={submitting}
              disabled={submitting}
              onClick={() => form.submit()}
              data-testid="user-submit"
            >
              {submitting
                ? '提交中…'
                : modalState?.type === 'create'
                  ? '创建用户'
                  : modalState?.type === 'edit'
                    ? '保存修改'
                    : '重置密码'}
            </Button>
          </div>
        }
        mask={{ closable: false }}
        width={520}
        destroyOnHidden={false}
        afterOpenChange={(visible) => {
          if (!visible || !modalState) return
          if (modalState.type === 'create') focusByTestId('user-username')
          else if (modalState.type === 'edit') focusByTestId('user-display-name')
          else focusByTestId('user-password')
        }}
        afterClose={() => {
          form.resetFields()
          window.setTimeout(() => {
            document.querySelector<HTMLElement>('[data-testid="user-create"]')?.focus()
          }, 40)
        }}
      >
        {formError && <Alert type="error" showIcon title="操作没有成功" description={formError} />}
        {modalState?.type === 'reset' && (
          <Alert
            className="modal-alert"
            type="warning"
            showIcon
            title="重置密码后旧密码立即失效"
            description={`将修改用户「${modalState.user.displayName}（${modalState.user.username}）」的登录密码，请通过安全的方式告知本人。`}
          />
        )}
        <Form<UserFormValues>
          form={form}
          layout="vertical"
          requiredMark={false}
          onFinish={(values) => void handleSubmit(values)}
          onFinishFailed={({ errorFields }) => {
            const first = errorFields[0]?.name?.[0]
            if (first === 'username') focusByTestId('user-username', true)
            else if (first === 'displayName') focusByTestId('user-display-name', true)
            else if (first === 'password') focusByTestId('user-password', true)
            else if (first === 'confirmPassword') focusByTestId('user-password-confirm', true)
          }}
          className="modal-form"
        >
          {modalState?.type !== 'reset' && (
            <Form.Item
              name="username"
              label="用户名"
              extra={modalState?.type === 'create' ? '登录用的用户名，2–32 位字母、数字、点、下划线或连字符；创建后不可修改。' : undefined}
              rules={
                modalState?.type === 'create'
                  ? [
                      { required: true, message: '请输入用户名' },
                      {
                        pattern: /^[A-Za-z0-9_.-]{2,32}$/,
                        message: '需为 2–32 位字母、数字、点、下划线或连字符',
                      },
                    ]
                  : []
              }
            >
              <Input
                placeholder="例如 zhangsan"
                autoComplete="off"
                spellCheck={false}
                disabled={modalState?.type === 'edit'}
                data-testid="user-username"
                aria-label="用户名"
              />
            </Form.Item>
          )}
          {modalState?.type !== 'reset' && (
            <Form.Item
              name="displayName"
              label="显示名"
              rules={[
                { required: true, whitespace: true, message: '请输入显示名' },
                { max: 60, message: '显示名不能超过 60 个字符' },
              ]}
            >
              <Input placeholder="例如 张三" data-testid="user-display-name" aria-label="显示名" />
            </Form.Item>
          )}
          {modalState?.type !== 'reset' && (
            <Form.Item
              name="role"
              label="角色"
              extra={selectedRole ? `角色说明：${ROLE_DESCRIPTION[selectedRole]}` : undefined}
              rules={[{ required: true, message: '请选择角色' }]}
            >
              <Select
                options={(['admin', 'editor', 'operator', 'viewer'] as Role[]).map((r) => ({
                  value: r,
                  label: `${ROLE_LABEL[r]}（${r}）`,
                }))}
                disabled={isSelfEdit}
                data-testid="user-role"
                aria-label="角色"
              />
            </Form.Item>
          )}
          {modalState?.type === 'edit' && (
            <Form.Item
              name="active"
              label="启用状态"
              valuePropName="checked"
              extra={isSelfEdit ? '不能停用当前登录的账号；如需修改，请让其他管理员操作。' : '停用后该用户将无法登录，已登录的设备也会退出。'}
            >
              <Switch
                disabled={isSelfEdit}
                checkedChildren="启用"
                unCheckedChildren="停用"
                data-testid="user-active"
                aria-label="启用状态"
              />
            </Form.Item>
          )}
          {(modalState?.type === 'create' || modalState?.type === 'reset') && (
            <>
              <Form.Item
                name="password"
                label={modalState?.type === 'reset' ? '新密码' : '初始密码'}
                rules={[
                  { required: true, message: '请输入密码' },
                  { min: 6, message: '密码长度至少 6 位' },
                ]}
                extra="密码长度至少 6 位；请通过安全的方式告知用户，不要写在公开位置。"
              >
                <Input.Password
                  autoComplete="new-password"
                  placeholder="至少 6 位"
                  data-testid="user-password"
                  aria-label={modalState?.type === 'reset' ? '新密码' : '初始密码'}
                />
              </Form.Item>
              <Form.Item
                name="confirmPassword"
                label="确认密码"
                dependencies={['password']}
                rules={[
                  { required: true, message: '请再次输入密码' },
                  ({ getFieldValue }) => ({
                    validator(_rule, value) {
                      if (!value || getFieldValue('password') === value) return Promise.resolve()
                      return Promise.reject(new Error('两次输入的密码不一致'))
                    },
                  }),
                ]}
              >
                <Input.Password
                  autoComplete="new-password"
                  placeholder="再次输入密码"
                  data-testid="user-password-confirm"
                  aria-label="确认密码"
                />
              </Form.Item>
            </>
          )}
        </Form>
      </Modal>
    </div>
  )
}

/* ------------------------------- 审计日志 ------------------------------- */

function AuditTab() {
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(15)
  const auditsRes = useResource(
    (signal) => api.listAudits({ page, size }, signal),
    [page, size],
    { keepPreviousData: true },
  )
  const data = auditsRes.data
  const items = data?.items ?? []
  const total = data?.total ?? 0

  const columns: TableProps<AuditItem>['columns'] = [
    {
      title: '时间',
      dataIndex: 'at',
      key: 'at',
      width: 166,
      render: (value: string) => <span className="mono-soft">{formatDateTime(value)}</span>,
    },
    {
      title: '操作者',
      dataIndex: 'actor',
      key: 'actor',
      width: 118,
      render: (value: string | null, record) => (
        <span className="mono-soft" title={record.ip ? `来源 IP：${record.ip}` : undefined}>
          {value || '—'}
        </span>
      ),
    },
    {
      title: '操作内容',
      dataIndex: 'action',
      key: 'action',
      width: 196,
      render: (value: string) => (
        <span title="展开行可查看完整操作记录">{AUDIT_ACTION_LABEL[value] ?? value}</span>
      ),
    },
    {
      title: '对象',
      dataIndex: 'target',
      key: 'target',
      width: 216,
      ellipsis: true,
      render: (value: string | null) => (value ? <span title={value}>{value}</span> : <span className="muted">—</span>),
    },
    {
      title: '结果与说明',
      key: 'summary',
      width: 230,
      ellipsis: true,
      render: (_value, record) => {
        const summary = auditSummary(record)
        return (
          <span title={summary} className={summary === '—' ? 'muted' : undefined}>
            {summary}
          </span>
        )
      },
    },
  ]

  return (
    <div className="tab-pane">
      <div className="card__toolbar">
        <div className="toolbar-summary">
          {data ? `共 ${total} 条操作记录` : ''}
          <span className="toolbar-summary__hint">操作记录只能新增、不能修改；敏感信息已隐藏。</span>
        </div>
        <div className="page-header__actions">
          <Button
            icon={<ReloadOutlined />}
            onClick={() => auditsRes.reload()}
            loading={auditsRes.loading && !!auditsRes.data}
          >
            刷新
          </Button>
        </div>
      </div>
      {auditsRes.loading && !data ? (
        <LoadingBlock label="正在加载操作记录…" rows={6} />
      ) : auditsRes.error && !data ? (
        <ErrorState title="加载操作记录失败" error={auditsRes.error} onRetry={() => auditsRes.reload()} />
      ) : (
        <div data-testid="audits-table">
        <Table<AuditItem>
          className="data-table"
          rowKey={(record) => String(record.id)}
          size="middle"
          columns={columns}
          dataSource={items}
          loading={auditsRes.loading && !!data}
          scroll={{ x: 974 }}
          expandable={{
            expandedRowRender: (record) => (
              <CodeBlock
                text={formatJson(record)}
                language="json"
                copyable
                maxHeight={240}
                ariaLabel="操作记录完整内容"
              />
            ),
            expandRowByClick: false,
            columnWidth: 44,
            columnTitle: <span className="sr-only">展开详情</span>,
          }}
          pagination={{
            current: page,
            pageSize: size,
            total,
            showSizeChanger: true,
            pageSizeOptions: [15, 30, 50],
            showTotal: (count) => `共 ${count} 条`,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage)
              setSize(nextSize)
            },
          }}
          locale={{
            emptyText: (
              <EmptyState compact title="暂无操作记录" description="登录、作业、运行、插件和用户管理等操作会记录在这里。" />
            ),
          }}
        />
        </div>
      )}
      {auditsRes.error !== null && data && (
        <div className="inline-error" role="alert">
          <span>刷新失败，当前显示的可能不是最新内容。请稍后重试。</span>
          <Button size="small" onClick={() => auditsRes.reload()}>
            重试
          </Button>
          <details className="tech-details">
            <summary>技术信息（供管理员排查）</summary>
            <pre>{errorMessage(auditsRes.error)}</pre>
          </details>
        </div>
      )}
    </div>
  )
}

/* ------------------------------- 设置页面（/settings；旧 /system 重定向） ------------------------------- */

function settingsTabElementId(key: string): string {
  return `settings-tab-${key.replace(/[^A-Za-z0-9_-]+/g, '-')}`
}

function SettingsPluginError({
  hasBuiltinSettings,
  error,
  onRetry,
}: {
  hasBuiltinSettings: boolean
  error: unknown
  onRetry: () => void
}) {
  return (
    <div className="settings-alert" data-testid="settings-plugin-error">
      <Alert
        type="error"
        showIcon
        title={hasBuiltinSettings ? '插件设置加载失败，内置设置仍可用。' : '插件设置加载失败'}
        description={
          <div>
            <p>{hasBuiltinSettings ? '内置设置仍可正常使用。' : '暂时无法加载插件提供的设置，请稍后重试。'}</p>
            {error !== null && error !== undefined && (
              <details className="tech-details">
                <summary>技术信息（供管理员排查）</summary>
                <pre>{errorMessage(error)}</pre>
              </details>
            )}
          </div>
        }
        action={
          <Button size="small" onClick={onRetry} data-testid="settings-plugin-retry">
            重试
          </Button>
        }
      />
    </div>
  )
}

function SettingsPageContent() {
  const auth = useAuth()
  const isAdmin = auth.user?.role === 'admin'
  const [searchParams, setSearchParams] = useSearchParams()
  // 与 AppShell 共用插件设置缓存/订阅：插件启停、组件开关、设置 helper 变化后即时刷新
  const settingsState = usePluginSettings()
  // 仅 admin 需要读取插件目录来判断系统分区可用性（admin 插件启用 & api:users/api:audits 组件）；
  // admin 停用或组件禁用后隐藏对应系统分区，不发起管理 API 请求；插件设置分区始终可用。
  const pluginCatalog = usePluginCatalog({ enabled: isAdmin })
  const systemSections = useMemo(
    () => availableSettingsBuiltinSections(pluginCatalog.plugins, isAdmin),
    [pluginCatalog.plugins, isAdmin],
  )
  const systemTabKeys = useMemo(() => systemSections.map((section) => section.key), [systemSections])
  const pluginSections = useMemo(() => settingsState.items ?? [], [settingsState.items])
  const pluginTabKeys = useMemo(() => pluginSections.map(pluginSettingsTabKey), [pluginSections])
  const activeTab = resolveSettingsTabForRole(searchParams.get('tab'), pluginTabKeys, isAdmin, systemTabKeys)
  const activePlugin = activeTab ? pluginSections.find((item) => pluginSettingsTabKey(item) === activeTab) ?? null : null
  const activeSystemSection =
    activeTab && !activePlugin ? systemSections.find((section) => section.key === activeTab) ?? null : null
  const tabKeys = useMemo(
    () => [...systemTabKeys, ...pluginTabKeys],
    [systemTabKeys, pluginTabKeys],
  )
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const panelId = 'settings-panel'
  const headerDescription =
    systemSections.some((section) => section.key === 'users') && systemSections.some((section) => section.key === 'audit')
      ? '管理用户、查看操作记录，并配置插件。'
      : systemSections.length > 0
        ? '查看系统状态与可用设置，并配置插件。'
        : '管理个人设置与插件提供的设置。'
  const hasBuiltinSettings = systemSections.length > 0

  const setTab = useCallback(
    (next: string) => {
      const params = new URLSearchParams(searchParams)
      if (next === 'info') params.delete('tab')
      else params.set('tab', next)
      setSearchParams(params, { replace: true })
    },
    [searchParams, setSearchParams],
  )

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, key: string): void => {
    const index = tabKeys.indexOf(key)
    if (index < 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % tabKeys.length
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + tabKeys.length) % tabKeys.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabKeys.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextKey = tabKeys[nextIndex]
    setTab(nextKey)
    window.requestAnimationFrame(() => tabRefs.current[nextKey]?.focus())
  }

  const pluginFailed = settingsState.error !== null && settingsState.error !== undefined
  const pluginLoading = settingsState.loading && settingsState.items === null
  // admin 首次判断系统分区前等插件目录加载完成，避免系统分区先隐藏再出现/误请求
  const adminCatalogPending = isAdmin && pluginCatalog.plugins === null && pluginCatalog.error === null

  if (adminCatalogPending) {
    return (
      <div className="page settings-page">
        <PageHeader title="设置" description={headerDescription} />
        <div className="card" data-testid="settings-admin-loading">
          <LoadingBlock label="正在检查系统设置分区…" rows={4} />
        </div>
      </div>
    )
  }

  // 没有任何可用分区（如非 admin 且无插件设置，或 admin 停用后也没有插件设置）给出干净的加载/错误/空态；
  // 不渲染系统分区，也不请求任何管理 API。
  if (activeTab === null) {
    return (
      <div className="page settings-page">
        <PageHeader title="设置" description={headerDescription} />
        {pluginLoading ? (
          <div className="card" data-testid="settings-plugin-loading">
            <LoadingBlock label="正在加载插件设置…" rows={4} />
          </div>
        ) : pluginFailed ? (
          <div className="card">
            <SettingsPluginError hasBuiltinSettings={hasBuiltinSettings} error={settingsState.error} onRetry={() => settingsState.reload()} />
          </div>
        ) : (
          <div className="card" data-testid="settings-empty">
            <EmptyState
              icon={<SettingOutlined />}
              title="暂无可配置的设置"
              description="目前没有可配置的插件设置。"
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="page settings-page">
      <PageHeader title="设置" description={headerDescription} />
      <div className="settings-layout">
        <div
          className="settings-nav"
          role="tablist"
          aria-label="设置分区"
          aria-orientation="vertical"
        >
          {systemSections.length > 0 && (
            <div className="settings-nav__group" role="presentation">
              <div className="settings-nav__group-title">系统</div>
              {systemSections.map((section) => {
                const active = activeTab === section.key
                return (
                  <button
                    key={section.key}
                    type="button"
                    role="tab"
                    id={settingsTabElementId(section.key)}
                    aria-selected={active}
                    aria-controls={panelId}
                    tabIndex={active ? 0 : -1}
                    ref={(element) => {
                      tabRefs.current[section.key] = element
                    }}
                    className={`settings-nav__item${active ? ' is-active' : ''}`}
                    data-testid={section.testId}
                    onClick={() => setTab(section.key)}
                    onKeyDown={(event) => handleTabKeyDown(event, section.key)}
                  >
                    <span className="settings-nav__item-label">{section.title}</span>
                  </button>
                )
              })}
            </div>
          )}
          {pluginSections.length > 0 && (
            <div className="settings-nav__group" role="presentation">
              <div className="settings-nav__group-title">插件设置</div>
              {pluginSections.map((item) => {
                const key = pluginSettingsTabKey(item)
                const active = activeTab === key
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    id={settingsTabElementId(key)}
                    aria-selected={active}
                    aria-controls={panelId}
                    tabIndex={active ? 0 : -1}
                    ref={(element) => {
                      tabRefs.current[key] = element
                    }}
                    className={`settings-nav__item${active ? ' is-active' : ''}`}
                    data-testid={settingsPluginSectionTestId(item)}
                    onClick={() => setTab(key)}
                    onKeyDown={(event) => handleTabKeyDown(event, key)}
                  >
                    <span className="settings-nav__item-label">{item.title}</span>
                    <span className="settings-nav__item-meta">{item.pluginDisplayName || item.pluginName}</span>
                  </button>
                )
              })}
            </div>
          )}
          {pluginLoading && (
            <div className="settings-nav__state" role="status" data-testid="settings-plugin-loading">
              正在加载插件设置…
            </div>
          )}
        </div>

        <div className="settings-main">
          {pluginFailed && (
            <SettingsPluginError
              hasBuiltinSettings={hasBuiltinSettings}
              error={settingsState.error}
              onRetry={() => settingsState.reload()}
            />
          )}
          {activePlugin ? (
            <section
              className="card settings-panel"
              role="tabpanel"
              id={panelId}
              aria-labelledby={settingsTabElementId(pluginSettingsTabKey(activePlugin))}
              tabIndex={0}
              data-testid={`settings-plugin-panel-${activePlugin.pluginId}-${activePlugin.id}`}
            >
              <header className="settings-panel__header">
                <div className="settings-panel__heading">
                  <h2 className="settings-panel__title">{activePlugin.title}</h2>
                  {activePlugin.description && (
                    <p className="settings-panel__description">{activePlugin.description}</p>
                  )}
                </div>
                <div
                  className="settings-panel__context"
                  data-testid={`settings-plugin-context-${activePlugin.pluginId}-${activePlugin.id}`}
                >
                  <span className="settings-panel__plugin-name">
                    {activePlugin.pluginDisplayName || activePlugin.pluginName}
                  </span>
                  {activePlugin.pluginVersion && (
                    <span className="settings-panel__plugin-version">v{activePlugin.pluginVersion}</span>
                  )}
                  <span className="settings-panel__plugin-package mono">{activePlugin.pluginName}</span>
                </div>
              </header>
              <div className="settings-panel__body settings-panel__body--plugin">
                <iframe
                  className="settings-plugin-frame"
                  data-testid={settingsPluginFrameTestId(activePlugin)}
                  src={activePlugin.url}
                  title={activePlugin.title}
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
                  referrerPolicy="no-referrer"
                  loading="eager"
                />
              </div>
            </section>
          ) : activeSystemSection ? (
            <section
              className="card settings-panel"
              role="tabpanel"
              id={panelId}
              aria-labelledby={settingsTabElementId(activeSystemSection.key)}
              tabIndex={0}
              data-testid={`settings-panel-${activeSystemSection.key}`}
            >
              <header className="settings-panel__header">
                <div className="settings-panel__heading">
                  <h2 className="settings-panel__title">{activeSystemSection.title}</h2>
                  <p className="settings-panel__description">{activeSystemSection.description}</p>
                </div>
              </header>
              <div className="settings-panel__body">
                {activeSystemSection.key === 'info' ? (
                  <SystemOverview />
                ) : activeSystemSection.key === 'users' ? (
                  <UsersTab />
                ) : (
                  <AuditTab />
                )}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function SettingsPage() {
  return <SettingsPageContent />
}
