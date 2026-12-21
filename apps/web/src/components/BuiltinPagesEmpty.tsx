import { AppstoreOutlined } from '@ant-design/icons'
import { PageHeader } from './PageHeader'
import { EmptyState } from './StateBlocks'

/** 内核级空态：当前角色没有任何可用的内置/外部功能页面时显示（仅保留壳与导航）。 */
export function BuiltinPagesEmpty() {
  return (
    <div className="page" data-testid="builtin-pages-empty">
      <PageHeader title="工作台" />
      <div className="card">
        <EmptyState
          icon={<AppstoreOutlined />}
          title="暂无可用页面"
          description="当前没有可用的功能页面，请联系管理员启用或安装插件。"
        />
      </div>
    </div>
  )
}
