import { Navigate, useLocation } from 'react-router-dom'
import { legacySystemRedirectTarget } from '../utils/settings'

/**
 * 旧 `/system` 深链兼容：重定向到 `/settings` 并保留查询参数（?tab=users/audit）与 hash。
 * 设置页仍由 BuiltinPageHost 守卫（settings 插件/web:settings 组件不可用时回退到第一个可用页；设置页不再依赖 admin 插件）。
 */
export function LegacySystemRedirect() {
  const location = useLocation()
  return <Navigate to={legacySystemRedirectTarget(location.search, location.hash)} replace />
}
