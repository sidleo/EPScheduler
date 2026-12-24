import { useMemo } from 'react'
import { useAuth } from '../auth/AuthContext'
import { registeredBuiltinPages } from '../registry/builtinRegistry'
import { firstAvailableBuiltinPage } from '../utils/builtinPlugins'
import { extensionPagePath, extensionRolesAllowed, sortUiExtensionPages } from '../utils/extensionPages'
import { useExtensionPages } from './useExtensionPages'
import { usePluginCatalog } from './usePluginCatalog'

export interface AvailableLanding {
  /** 仍在等待插件目录/外部页面列表（避免把「加载中」误判为「没有可用页面」） */
  loading: boolean
  error: unknown
  /** 当前角色第一个可用页面路径：优先第一个可用内置导航页（按 order），否则第一个外部 iframe 页；都没有则为 null */
  path: string | null
  reload: () => void
}

/**
 * 当前用户的落地页/不可用页兜底目标：
 * - 先等 GET /api/plugins 返回，按角色 + 内置插件启用状态选第一个可用内置导航页（order 升序，如 jobs→runs→catalog→plugins→admin）；
 * - 若没有可用内置页，再选第一个可用的外部 iframe 页面（/api/ext/ui 排序后）；
 * - 都没有时 path=null（调用方渲染内核空态 builtin-pages-empty）。
 */
export function useAvailableLanding(): AvailableLanding {
  const auth = useAuth()
  const role = auth.user?.role
  const catalog = usePluginCatalog({ enabled: Boolean(role) })
  const ext = useExtensionPages()
  const builtinPages = useMemo(() => registeredBuiltinPages(), [])

  let path: string | null = null
  if (role && catalog.plugins !== null) {
    const builtin = firstAvailableBuiltinPage(builtinPages, catalog.plugins, role)
    if (builtin) {
      path = builtin.page.path
    } else if (ext.pages !== null) {
      const firstExt = sortUiExtensionPages(ext.pages.filter((page) => extensionRolesAllowed(page.roles, role)))[0]
      path = firstExt ? extensionPagePath(firstExt) : null
    }
  }
  const catalogPending = Boolean(role) && catalog.plugins === null
  const extPending = Boolean(role) && catalog.plugins !== null && path === null && ext.pages === null
  const loading = Boolean(role) && (catalogPending || extPending)
  const error = !loading && path === null ? (catalog.error ?? ext.error ?? null) : null
  return {
    loading,
    error,
    path,
    reload: () => {
      catalog.reload()
      ext.reload()
    },
  }
}
