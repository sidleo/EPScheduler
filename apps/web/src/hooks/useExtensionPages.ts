import { useCallback, useEffect, useState } from 'react'
import type { UiExtensionPage } from '../api/types'
import {
  getCachedUiExtensionPages,
  loadUiExtensionPages,
  subscribeUiExtensionPages,
} from '../utils/extensionPages'

export interface ExtensionPagesState {
  /** null 表示尚未成功加载过（正在检查）；数组（可能为空）表示已加载 */
  pages: UiExtensionPage[] | null
  loading: boolean
  error: unknown
  reload: () => void
}

/**
 * 读取插件贡献的 Web 页面：首次挂载、路径变化（refreshKey）与缓存失效时重新拉取。
 * 导航入口与 /ext/:pluginId/:pageId 宿主都以此为准。
 */
export function useExtensionPages(refreshKey?: unknown): ExtensionPagesState {
  const [pages, setPages] = useState<UiExtensionPage[] | null>(() => getCachedUiExtensionPages())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    let active = true
    const cached = getCachedUiExtensionPages()
    if (cached) setPages(cached)
    setError(null)
    setLoading(true)
    loadUiExtensionPages(true)
      .then((items) => {
        if (!active) return
        setPages(items)
        setError(null)
      })
      .catch((err) => {
        if (!active) return
        setError(err)
        setPages((prev) => prev ?? [])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    const unsubscribe = subscribeUiExtensionPages(() => setTick((t) => t + 1))
    return () => {
      active = false
      unsubscribe()
    }
  }, [refreshKey, tick])

  return { pages, loading, error, reload }
}
