import { api } from '../api/client'
import type { PluginInfo } from '../api/types'

/**
 * 插件目录（GET /api/plugins）缓存：内置插件页面注册表据此判断内置插件启用状态。
 * - 只拉一次并缓存；并发去重；
 * - 插件安装/启停/回滚/卸载后调用 invalidatePluginCatalogCache()，导航与内置页面守卫自动刷新；
 * - 登录/退出/切换用户时清空，避免沿用上一个会话/角色的插件状态。
 */
let cachedPlugins: PluginInfo[] | null = null
let inflight: Promise<PluginInfo[]> | null = null
let epoch = 0
const listeners = new Set<() => void>()

export function getCachedPluginCatalog(): PluginInfo[] | null {
  return cachedPlugins
}

export function subscribePluginCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 让插件目录缓存失效并通知订阅者重新拉取；同时丢弃进行中的旧请求结果。 */
export function invalidatePluginCatalogCache(): void {
  cachedPlugins = null
  inflight = null
  epoch += 1
  for (const listener of [...listeners]) listener()
}

export function clearPluginCatalogCache(): void {
  invalidatePluginCatalogCache()
}

export function resetPluginCatalogCacheForTest(): void {
  cachedPlugins = null
  inflight = null
  epoch = 0
  listeners.clear()
}

export async function loadPluginCatalog(force = false): Promise<PluginInfo[]> {
  if (!force && cachedPlugins) return cachedPlugins
  if (!inflight) {
    if (force) {
      cachedPlugins = null
      epoch += 1
    }
    const requestEpoch = epoch
    let tracked: Promise<PluginInfo[]>
    tracked = api
      .listPlugins()
      .then((res) => {
        const items = Array.isArray(res?.items) ? res.items : []
        if (requestEpoch === epoch) cachedPlugins = items
        return items
      })
      .finally(() => {
        if (inflight === tracked) inflight = null
      })
    inflight = tracked
  }
  return inflight
}
