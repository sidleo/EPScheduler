import { api } from '../api/client'
import type { PluginSettingsInfo } from '../api/types'
import { normalizePluginSettings } from './settings'

/**
 * 插件设置分区列表（GET /api/ext/settings，cap read，所有已登录角色可读）：
 * - 与 extensionPages/pluginCatalog 一样的缓存 + inflight 去重 + epoch 失效通知；
 * - 插件安装/启停/回滚/卸载、组件开关、用户切换后调用 invalidatePluginSettingsCache()/clearPluginSettingsCache()；
 * - 主侧栏用来隐藏「已由设置页承载」的外部插件页面入口（设置页不可用/加载失败时调用方不隐藏）。
 */
let cachedSettings: PluginSettingsInfo[] | null = null
let inflight: Promise<PluginSettingsInfo[]> | null = null
let epoch = 0
const listeners = new Set<() => void>()

export function getCachedPluginSettings(): PluginSettingsInfo[] | null {
  return cachedSettings
}

export function subscribePluginSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 让设置分区缓存失效并通知订阅者重新拉取；丢弃进行中的旧请求结果。 */
export function invalidatePluginSettingsCache(): void {
  cachedSettings = null
  inflight = null
  epoch += 1
  for (const listener of [...listeners]) listener()
}

export function clearPluginSettingsCache(): void {
  invalidatePluginSettingsCache()
}

export function resetPluginSettingsCacheForTest(): void {
  cachedSettings = null
  inflight = null
  epoch = 0
  listeners.clear()
}

export async function loadPluginSettings(force = false): Promise<PluginSettingsInfo[]> {
  if (!force && cachedSettings) return cachedSettings
  if (!inflight) {
    if (force) {
      cachedSettings = null
      epoch += 1
    }
    const requestEpoch = epoch
    let tracked: Promise<PluginSettingsInfo[]>
    tracked = api
      .listPluginSettings()
      .then((res) => {
        const items = normalizePluginSettings(res?.items)
        if (requestEpoch === epoch) cachedSettings = items
        return items
      })
      .finally(() => {
        if (inflight === tracked) inflight = null
      })
    inflight = tracked
  }
  return inflight
}
