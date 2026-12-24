import { useCallback, useEffect, useState } from 'react'
import type { UiExtensionSlot } from '../api/types'
import {
  getCachedUiExtensionSlots,
  loadUiExtensionSlots,
  subscribeUiExtensionSlots,
} from '../utils/extensionSlots'

export interface ExtensionSlotsState {
  slots: UiExtensionSlot[] | null
  loading: boolean
  error: unknown
  reload: () => void
}

/** 读取插件贡献的 slot（GET /api/ext/slots）：首次挂载、路径变化与缓存失效时刷新。 */
export function useExtensionSlots(refreshKey?: unknown): ExtensionSlotsState {
  const [slots, setSlots] = useState<UiExtensionSlot[] | null>(() => getCachedUiExtensionSlots())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    let active = true
    const cached = getCachedUiExtensionSlots()
    if (cached) setSlots(cached)
    setError(null)
    setLoading(true)
    loadUiExtensionSlots(true)
      .then((items) => {
        if (!active) return
        setSlots(items)
        setError(null)
      })
      .catch((err) => {
        if (!active) return
        setError(err)
        setSlots((prev) => prev ?? [])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    const unsubscribe = subscribeUiExtensionSlots(() => setTick((t) => t + 1))
    return () => {
      active = false
      unsubscribe()
    }
  }, [refreshKey, tick])

  return { slots, loading, error, reload }
}
