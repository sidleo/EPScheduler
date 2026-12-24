import { Navigate, useLocation } from 'react-router-dom'
import { legacyBackfillRedirectTarget } from '../utils/batchRuns'

/**
 * 旧 `/backfill` 深链兼容：重定向到 `/batch-runs` 并保留查询参数与 hash。
 * 批量运行页仍由 BuiltinPageHost 守卫（backfill 插件/web:batch-runs 组件不可用时回退到第一个可用页）。
 */
export function LegacyBatchRunsRedirect() {
  const location = useLocation()
  return <Navigate to={legacyBackfillRedirectTarget(location.search, location.hash)} replace />
}
