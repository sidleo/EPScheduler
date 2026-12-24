import { useEffect, useMemo, useState } from 'react'
import { Button } from 'antd'
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import type { UiExtensionPage } from '../api/types'
import { useAuth } from '../auth/AuthContext'
import { BuiltinPagesEmpty } from '../components/BuiltinPagesEmpty'
import { EmptyState, ErrorState, LoadingBlock } from '../components/StateBlocks'
import { useAvailableLanding } from '../hooks/useAvailableLanding'
import { useExtensionPages } from '../hooks/useExtensionPages'
import { extensionRolesAllowed, findUiExtensionPage } from '../utils/extensionPages'

function pageFrameKey(page: UiExtensionPage): string {
  return `${page.pluginId}:${page.id}:${page.url}`
}

/**
 * 插件 Web 页面宿主（/ext/:pluginId/:pageId）：
 * - 只提供外壳与 iframe（插件自己提供 HTML/JS/CSS，宿主不加载插件 JS）；
 * - 页面来自 GET /api/ext/ui（缓存/失效由 useExtensionPages 管理）；页面不存在或插件停用时不再固定跳 /jobs，
 *   改为当前角色第一个可用内置页（或其它外部页；都没有则内核空态 builtin-pages-empty）；
 * - 插件页面与宿主同源且可信：sandbox 同时包含 allow-scripts 与 allow-same-origin（页面需要调用同源
 *   /api/ext/api/<pluginId>/... 并使用 cookie 登录态、加载 /api/ext/assets/... 资源），因此插件页面
 *   能够访问宿主页面 DOM 与登录会话；安全边界依赖插件来源/安装审核（见 SECURITY.md），而非 iframe 隔离；
 *   未授予 allow-top-navigation，且不发送 referrer。
 */
export function ExtPageHost() {
  const params = useParams<{ pluginId: string; pageId: string }>()
  const auth = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const pluginId = params.pluginId ?? ''
  const pageId = params.pageId ?? ''
  const { pages, loading } = useExtensionPages()
  const landing = useAvailableLanding()
  const page = useMemo(
    () => (pages ? findUiExtensionPage(pages, pluginId, pageId) : undefined),
    [pages, pluginId, pageId],
  )
  const [frameLoaded, setFrameLoaded] = useState(false)
  const frameKey = page ? pageFrameKey(page) : ''
  const pageAllowed = page ? extensionRolesAllowed(page.roles, auth.user?.role) : false

  useEffect(() => {
    setFrameLoaded(false)
  }, [frameKey])

  if (pages === null || (loading && !page)) {
    return (
      <div className="card ext-page-state" data-testid="ext-page-loading">
        <LoadingBlock label="正在加载扩展页面…" rows={4} />
      </div>
    )
  }

  if (page && !pageAllowed) {
    return (
      <div className="page">
        <div className="card" data-testid="ext-page-forbidden">
          <EmptyState
            title="无权限访问该页面"
            description="当前账号的角色不在该扩展页面允许的范围内。如需访问，请联系管理员调整角色或页面权限。"
            action={
              <Button type="primary" onClick={() => navigate('/')}>
                返回首页
              </Button>
            }
          />
        </div>
      </div>
    )
  }

  if (!page) {
    if (landing.loading) {
      return (
        <div className="card ext-page-state" data-testid="ext-page-loading">
          <LoadingBlock label="正在检查可用页面…" rows={4} />
        </div>
      )
    }
    if (landing.error !== null && landing.error !== undefined && !landing.path) {
      return (
        <div className="card ext-page-state" data-testid="ext-page-error">
          <ErrorState title="加载扩展页面失败" error={landing.error} onRetry={landing.reload} />
        </div>
      )
    }
    if (landing.path && landing.path !== location.pathname) return <Navigate to={landing.path} replace />
    return <BuiltinPagesEmpty />
  }

  return (
    <div className="ext-page-host" data-testid="ext-page-host" data-plugin-id={page.pluginId} data-page-id={page.id}>
      {/* 宿主文档需要一个 h1 供屏幕阅读器/axe 识别；插件页面在 iframe 内自行渲染可见标题 */}
      <h1 className="sr-only">{page.title || page.label}</h1>
      <div className="ext-page-host__frame">
        {!frameLoaded && (
          <div className="ext-page-host__loading" role="status" data-testid="ext-page-iframe-loading">
            <LoadingBlock label="正在加载扩展页面…" rows={4} />
          </div>
        )}
        <iframe
          key={frameKey}
          className="ext-page-host__iframe"
          data-testid="ext-page-iframe"
          title={page.title || page.label}
          src={page.url}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          referrerPolicy="no-referrer"
          loading="eager"
          onLoad={() => setFrameLoaded(true)}
        />
      </div>
    </div>
  )
}
