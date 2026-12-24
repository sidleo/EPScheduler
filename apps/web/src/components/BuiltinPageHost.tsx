import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { useAvailableLanding } from '../hooks/useAvailableLanding'
import { usePluginCatalog } from '../hooks/usePluginCatalog'
import { findRegisteredBuiltinPage } from '../registry/builtinRegistry'
import { builtinPageAllowedForRole, isBuiltinPageAvailable } from '../utils/builtinPlugins'
import { BuiltinPagesEmpty } from './BuiltinPagesEmpty'
import { ErrorState, LoadingBlock } from './StateBlocks'

/**
 * 内置插件页面宿主（由 App.tsx 依据注册表生成路由，如 jobs 的 /jobs、/jobs/:code（含 /jobs/new 新建模式）、
 * runs 的 /runs 与运行详情、backfill 的 /batch-runs、alerts 的 /alerts、catalog 的 /catalog、plugins 的 /plugins[admin]、settings 的 /settings）：
 * - 页面可用性来自 GET /api/plugins 中对应内置插件（按派生 id 匹配）的 enabled/status，并检查页面组件 web:<pageId> 的 enabled；
 * - 内置插件停用/缺失或页面不存在 → 不再固定跳 /jobs，改为当前角色第一个可用内置页（按 order；否则外部 iframe 页；
 *   都没有则渲染内核级空态 builtin-pages-empty）；
 * - 角色不满足（如只读用户访问插件管理页）→ 渲染页面自身负责的无权限视图（不请求插件目录）。
 */
export function BuiltinPageHost({ pluginId, pageId }: { pluginId: string; pageId: string }) {
  const auth = useAuth()
  const location = useLocation()
  const user = auth.user
  const found = findRegisteredBuiltinPage(pluginId, pageId)
  const roleAllowed = Boolean(found && user && builtinPageAllowedForRole(found.page.roles, user.role))
  // 路径变化时重新拉取插件目录：避免内置页之间 SPA 切换时复用旧组件状态（如组件停用后仍未刷新）
  const catalog = usePluginCatalog({ enabled: roleAllowed, refreshKey: location.pathname })
  const landing = useAvailableLanding()

  if (!found) {
    if (landing.loading) {
      return (
        <div className="card" data-testid="builtin-page-loading">
          <LoadingBlock label="正在检查可用页面…" rows={3} />
        </div>
      )
    }
    if (landing.error !== null && landing.error !== undefined && !landing.path) {
      return (
        <div className="card" data-testid="builtin-page-error">
          <ErrorState title="加载可用功能页面失败" error={landing.error} onRetry={landing.reload} />
        </div>
      )
    }
    if (landing.path && landing.path !== location.pathname) return <Navigate to={landing.path} replace />
    return <BuiltinPagesEmpty />
  }
  const Page = found.page.component
  if (!user) return null
  if (!roleAllowed) return <Page />

  // 组件级门控：父插件 enabled/status active + 页面组件 web:<pageId> enabled（components 缺该组件时按可用兼容）
  const enabled =
    catalog.plugins !== null &&
    isBuiltinPageAvailable(catalog.plugins, { pluginId, canDisable: found.canDisable }, found.page, user.role)
  if (catalog.plugins === null) {
    return (
      <div className="card" data-testid="builtin-page-loading">
        <LoadingBlock label="正在检查插件状态…" rows={3} />
      </div>
    )
  }
  if (catalog.error !== null && catalog.error !== undefined && !enabled) {
    return (
      <div className="card" data-testid="builtin-page-error">
        <ErrorState title="加载插件状态失败" error={catalog.error} onRetry={catalog.reload} />
      </div>
    )
  }
  if (catalog.loading && !enabled) {
    return (
      <div className="card" data-testid="builtin-page-loading">
        <LoadingBlock label="正在检查插件状态…" rows={3} />
      </div>
    )
  }
  if (!enabled) {
    // 当前页面的内置插件已停用/被替换：兜底到第一个可用内置页（或外部 iframe 页），都没有则空态
    if (landing.loading) {
      return (
        <div className="card" data-testid="builtin-page-loading">
          <LoadingBlock label="正在检查可用页面…" rows={3} />
        </div>
      )
    }
    if (landing.error !== null && landing.error !== undefined && !landing.path) {
      return (
        <div className="card" data-testid="builtin-page-error">
          <ErrorState title="加载可用功能页面失败" error={landing.error} onRetry={landing.reload} />
        </div>
      )
    }
    if (landing.path && landing.path !== location.pathname) return <Navigate to={landing.path} replace />
    return <BuiltinPagesEmpty />
  }
  return <Page />
}
