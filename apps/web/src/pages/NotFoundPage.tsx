import { Button } from 'antd'
import { Link, useRouteError } from 'react-router-dom'
import { EmptyState } from '../components/StateBlocks'

export function NotFoundPage() {
  return (
    <div className="page">
      <h1 className="sr-only">页面不存在</h1>
      <div className="card">
        <EmptyState
          title="页面不存在"
          description="你访问的地址不存在，或页面已被移动。请检查链接是否正确。"
          action={
            <Link to="/jobs">
              <Button type="primary">返回作业列表</Button>
            </Link>
          }
        />
      </div>
    </div>
  )
}

export function RouteErrorPage() {
  const error = useRouteError()
  const techMessage =
    error instanceof Error ? error.message : typeof error === 'string' && error.trim() ? error : null
  return (
    <div className="fullscreen-state">
      <div className="card route-error-card" role="alert">
        <EmptyState
          title="页面出现异常"
          description="页面出错了，请刷新重试或返回首页。"
          action={
            <div className="route-error-actions">
              <Button type="primary" onClick={() => window.location.reload()}>
                刷新页面
              </Button>
              <Button onClick={() => window.location.assign('/jobs')}>返回作业列表</Button>
            </div>
          }
        />
        {techMessage && (
          <details className="tech-details">
            <summary>技术信息（供管理员排查）</summary>
            <pre>{techMessage}</pre>
          </details>
        )}
      </div>
    </div>
  )
}
