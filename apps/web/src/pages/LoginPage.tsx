import { useRef, useState } from 'react'
import { Alert, Button, Form, Input } from 'antd'
import type { InputRef } from 'antd'
import { LockOutlined, UserOutlined } from '@ant-design/icons'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { ApiError, errorMessage } from '../api/client'
import { FullPageState } from '../components/AppShell'
import { LoadingBlock } from '../components/StateBlocks'

interface LoginFormValues {
  username: string
  password: string
}

interface LoginError {
  kind: 'credential' | 'network' | 'other'
  message: string
}

const MOCK_DEMO_ACCOUNTS = [
  { username: 'admin', role: '管理员' },
  { username: 'editor', role: '编辑者' },
  { username: 'operator', role: '操作员' },
  { username: 'viewer', role: '查看者' },
]
const MOCK_DEMO_PASSWORD = 'eps-demo-2026'

export function LoginPage() {
  const auth = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [form] = Form.useForm<LoginFormValues>()
  const [submitting, setSubmitting] = useState(false)
  const [loginError, setLoginError] = useState<LoginError | null>(null)
  const passwordRef = useRef<InputRef | null>(null)
  const errorRef = useRef<HTMLDivElement | null>(null)

  const fromState = (location.state as { from?: string } | null)?.from
  const target =
    fromState && fromState.startsWith('/') && !fromState.startsWith('/login') ? fromState : '/jobs'

  if (auth.loading) {
    return (
      <FullPageState>
        <LoadingBlock label="正在检查登录状态…" rows={3} />
      </FullPageState>
    )
  }
  if (auth.user) {
    return <Navigate to={target} replace />
  }

  const handleFinish = async (values: LoginFormValues): Promise<void> => {
    setSubmitting(true)
    setLoginError(null)
    try {
      await auth.login(values.username.trim(), values.password)
      navigate(target, { replace: true })
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401 || err.status === 403) {
          setLoginError({ kind: 'credential', message: '用户名或密码错误，请重新输入。' })
          form.setFieldValue('password', '')
          window.setTimeout(() => passwordRef.current?.focus(), 0)
        } else if (err.status === 0) {
          setLoginError({ kind: 'network', message: err.message })
        } else if (err.status === 429) {
          setLoginError({ kind: 'other', message: err.message || '尝试次数过多，请稍后再试。' })
        } else {
          setLoginError({ kind: 'other', message: err.message })
        }
      } else {
        setLoginError({ kind: 'other', message: errorMessage(err) })
      }
      window.setTimeout(() => errorRef.current?.focus(), 0)
    } finally {
      setSubmitting(false)
    }
  }

  const mockEnabled = import.meta.env.VITE_USE_MOCK === 'true'
  const fillDemoAccount = (username: string): void => {
    form.setFieldsValue({ username, password: MOCK_DEMO_PASSWORD })
    setLoginError(null)
    window.setTimeout(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="login-submit"]')?.focus()
    }, 0)
  }

  return (
    <main className="login-page">
      <div className="login-container">
        <div className="login-brand">
          <span className="brand-mark brand-mark--lg" aria-hidden>
            <img src="/logo-mark.svg" alt="" />
          </span>
          <div>
            <div className="login-brand__name">EPScheduler</div>
            <div className="login-brand__tagline">可视化编排作业流程 · 定时自动运行 · 按需扩展节点</div>
          </div>
        </div>
        <div className="login-card">
          <h1 className="login-card__title">登录</h1>
          <p className="login-card__desc">使用平台分配的账号登录控制台。</p>
          <Form<LoginFormValues>
            form={form}
            layout="vertical"
            size="large"
            requiredMark={false}
            onFinish={(values) => void handleFinish(values)}
            onFinishFailed={({ errorFields }) => {
              const first = errorFields[0]?.name?.[0]
              if (first) {
                window.setTimeout(() => {
                  const el = document.querySelector<HTMLElement>(`[data-testid="login-${String(first)}"]`)
                  el?.focus()
                }, 30)
              }
            }}
            autoComplete="on"
            disabled={submitting}
          >
            <Form.Item
              name="username"
              label="用户名"
              rules={[
                { required: true, whitespace: true, message: '请输入用户名' },
                { max: 64, message: '用户名不能超过 64 个字符' },
              ]}
            >
              <Input
                prefix={<UserOutlined aria-hidden />}
                placeholder="请输入用户名"
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                data-testid="login-username"
                aria-label="用户名"
              />
            </Form.Item>
            <Form.Item
              name="password"
              label="密码"
              rules={[{ required: true, message: '请输入密码' }]}
            >
              <Input.Password
                ref={passwordRef}
                prefix={<LockOutlined aria-hidden />}
                placeholder="请输入密码"
                autoComplete="current-password"
                data-testid="login-password"
                aria-label="密码"
              />
            </Form.Item>
            {loginError && (
              <div
                className="login-error"
                ref={errorRef}
                tabIndex={-1}
                data-testid="login-error"
                aria-live="assertive"
              >
                <Alert
                  type="error"
                  showIcon
                  title={loginError.kind === 'credential' ? '登录失败' : '无法登录'}
                  description={loginError.message}
                />
              </div>
            )}
            <Button
              type="primary"
              htmlType="submit"
              block
              size="large"
              loading={submitting}
              data-testid="login-submit"
              className="login-submit"
            >
              {submitting ? '登录中…' : '登录'}
            </Button>
          </Form>
          <p className="login-card__foot">连续输错密码多次后，账号会被暂时锁定，请稍后再试。</p>
        </div>
        {mockEnabled && (
          <div className="login-demo" data-testid="login-demo-hint">
            <div className="login-demo__title">演示模式（示例数据，不会影响真实系统）</div>
            <p className="login-demo__desc">
              可使用以下演示账号一键填入，密码均为 <code>{MOCK_DEMO_PASSWORD}</code>。
            </p>
            <div className="login-demo__accounts">
              {MOCK_DEMO_ACCOUNTS.map((account) => (
                <Button
                  key={account.username}
                  size="small"
                  onClick={() => fillDemoAccount(account.username)}
                  disabled={submitting}
                  data-testid={`login-demo-${account.username}`}
                >
                  {account.role}（{account.username}）
                </Button>
              ))}
            </div>
          </div>
        )}
        <p className="login-foot">EPScheduler 控制台 · 请勿在公共设备保存登录状态</p>
      </div>
    </main>
  )
}
