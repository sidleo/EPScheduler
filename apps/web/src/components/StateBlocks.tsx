import type { ReactNode } from 'react'
import { Button, Skeleton, Spin } from 'antd'
import {
  ExclamationCircleOutlined,
  InboxOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons'
import { errorMessage } from '../api/client'

export function LoadingBlock({
  label = '加载中…',
  rows = 4,
  variant = 'skeleton',
}: {
  label?: string
  rows?: number
  variant?: 'skeleton' | 'spin'
}) {
  if (variant === 'spin') {
    return (
      <div className="state-block state-block--loading" role="status" aria-live="polite">
        <Spin size="small" />
        <span className="state-block__desc">{label}</span>
      </div>
    )
  }
  return (
    <div className="state-block state-block--loading" role="status" aria-live="polite" aria-label={label}>
      <div className="state-block__skeleton">
        <Skeleton active paragraph={{ rows }} title={{ width: '36%' }} />
      </div>
      <span className="sr-only">{label}</span>
    </div>
  )
}

export function ErrorState({
  error,
  onRetry,
  title = '加载失败',
  retryText = '重试',
  compact = false,
}: {
  error: unknown
  onRetry?: () => void
  title?: string
  retryText?: string
  compact?: boolean
}) {
  const rawMessage = errorMessage(error)
  return (
    <div
      className={`state-block state-block--error${compact ? ' state-block--compact' : ''}`}
      role="alert"
    >
      <ExclamationCircleOutlined className="state-block__icon state-block__icon--error" aria-hidden />
      <div className="state-block__body">
        <div className="state-block__title">{title}</div>
        <div className="state-block__desc">
          请稍后重试；如果一直失败，请联系管理员。
        </div>
        {rawMessage && (
          <details className="tech-details state-block__tech">
            <summary>技术信息（供管理员排查）</summary>
            <pre>{rawMessage}</pre>
          </details>
        )}
      </div>
      {onRetry && (
        <Button icon={<ReloadOutlined />} onClick={onRetry}>
          {retryText}
        </Button>
      )}
    </div>
  )
}

export function EmptyState({
  title,
  description,
  action,
  icon,
  compact = false,
}: {
  title: string
  description?: ReactNode
  action?: ReactNode
  icon?: ReactNode
  compact?: boolean
}) {
  return (
    <div className={`state-block state-block--empty${compact ? ' state-block--compact' : ''}`}>
      <div className="state-block__icon state-block__icon--empty" aria-hidden>
        {icon ?? <InboxOutlined />}
      </div>
      <div className="state-block__title">{title}</div>
      {description && <div className="state-block__desc">{description}</div>}
      {action && <div className="state-block__action">{action}</div>}
    </div>
  )
}

export function NoPermission({
  title = '无权限访问',
  description = '当前账号无权访问该页面。',
  action,
}: {
  title?: string
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="state-block state-block--forbidden" role="alert">
      <StopOutlined className="state-block__icon state-block__icon--warning" aria-hidden />
      <div className="state-block__title">{title}</div>
      <div className="state-block__desc">{description}</div>
      {action && <div className="state-block__action">{action}</div>}
    </div>
  )
}
