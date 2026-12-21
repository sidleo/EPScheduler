import { Navigate, useLocation } from 'react-router-dom'
import { legacySystemRedirectTarget } from '../utils/settings'

/**
 * 旧 `/system` 深链兼容：重定向到 `/settings` 并保留查询参数（?tab=users/audit）与 hash。
 * 设置页仍由 BuiltinPageHost 守卫（admin 插件/web:system 组件停用时回退到第一个可用页）。
 */
export function LegacySystemRedirect() {
  const location = useLocation()
  return <Navigate to={legacySystemRedirectTarget(location.search, location.hash)} replace />
}
