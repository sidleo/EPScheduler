import { Navigate } from 'react-router-dom'
import { BuiltinPagesEmpty } from '../components/BuiltinPagesEmpty'
import { ErrorState, LoadingBlock } from '../components/StateBlocks'
import { useAvailableLanding } from '../hooks/useAvailableLanding'

/**
 * 根路径 `/`：按当前角色 + 插件启用状态选择第一个可用页面（内置按 order 优先，其次外部 iframe 页），
 * 不再硬编码跳转 /jobs；没有任何可用页面时渲染内核级空态（builtin-pages-empty）。
 */
export function LandingPage() {
  const landing = useAvailableLanding()
  if (landing.loading) {
    return (
      <div className="card" data-testid="builtin-pages-loading">
        <LoadingBlock label="正在检查可用页面…" rows={3} />
      </div>
    )
  }
  if (landing.error !== null && landing.error !== undefined) {
    return (
      <div className="card">
        <ErrorState title="加载可用功能页面失败" error={landing.error} onRetry={landing.reload} />
      </div>
    )
  }
  if (landing.path) return <Navigate to={landing.path} replace />
  return <BuiltinPagesEmpty />
}
