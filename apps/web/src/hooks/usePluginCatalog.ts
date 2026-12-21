import { useCallback, useEffect, useState } from 'react'
import type { PluginInfo } from '../api/types'
import {
  getCachedPluginCatalog,
  loadPluginCatalog,
  subscribePluginCatalog,
} from '../utils/pluginCatalog'

export interface PluginCatalogState {
  /** null 表示尚未成功加载过（正在检查）；数组（可能为空）表示已加载 */
  plugins: PluginInfo[] | null
  loading: boolean
  error: unknown
  reload: () => void
}

/**
 * 读取插件目录（内置页面按其中 builtin 插件的 enabled/status 过滤）：
 * - enabled=false 时不请求（例如当前用户角色不需要任何内置插件页）；
 * - 首次挂载、refreshKey 变化（pathname）与缓存失效时重新拉取。
 */
export function usePluginCatalog(options: { enabled?: boolean; refreshKey?: unknown } = {}): PluginCatalogState {
  const enabled = options.enabled ?? true
  const refreshKey = options.refreshKey
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(() => (enabled ? getCachedPluginCatalog() : null))
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    if (!enabled) {
      setPlugins(null)
      setLoading(false)
      setError(null)
      return undefined
    }
    let active = true
    const cached = getCachedPluginCatalog()
    if (cached) setPlugins(cached)
    setError(null)
    setLoading(true)
    loadPluginCatalog(true)
      .then((items) => {
        if (!active) return
        setPlugins(items)
        setError(null)
      })
      .catch((err) => {
        if (!active) return
        setError(err)
        setPlugins((prev) => prev ?? [])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    const unsubscribe = subscribePluginCatalog(() => setTick((t) => t + 1))
    return () => {
      active = false
      unsubscribe()
    }
  }, [enabled, refreshKey, tick])

  return { plugins, loading, error, reload }
}
