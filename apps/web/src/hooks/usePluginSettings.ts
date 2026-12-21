import { useCallback, useEffect, useState } from 'react'
import type { PluginSettingsInfo } from '../api/types'
import {
  getCachedPluginSettings,
  loadPluginSettings,
  subscribePluginSettings,
} from '../utils/pluginSettings'

export interface PluginSettingsState {
  /** null 表示尚未成功加载过（首次加载）；数组（可能为空）表示已成功加载 */
  items: PluginSettingsInfo[] | null
  loading: boolean
  error: unknown
  reload: () => void
}

/**
 * 读取插件设置分区列表（GET /api/ext/settings）：首次挂载、路径变化（refreshKey）与缓存失效时重新拉取。
 * 刷新失败时保留上一次成功的数据（避免界面闪烁），同时暴露 error 供调用方决定不隐藏/提示重试。
 */
export function usePluginSettings(refreshKey?: unknown): PluginSettingsState {
  const [items, setItems] = useState<PluginSettingsInfo[] | null>(() => getCachedPluginSettings())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    let active = true
    const cached = getCachedPluginSettings()
    if (cached) setItems(cached)
    setError(null)
    setLoading(true)
    loadPluginSettings(true)
      .then((data) => {
        if (!active) return
        setItems(data)
        setError(null)
      })
      .catch((err) => {
        if (!active) return
        setError(err)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    const unsubscribe = subscribePluginSettings(() => setTick((t) => t + 1))
    return () => {
      active = false
      unsubscribe()
    }
  }, [refreshKey, tick])

  return { items, loading, error, reload }
}
