import { api } from '../api/client'
import type { Role, UiExtensionPage } from '../api/types'

/**
 * 插件贡献的 Web 页面列表（GET /api/ext/ui）：
 * - 只拉一次并缓存；并发去重；
 * - 插件安装/启停/回滚/卸载后调用 invalidateUiExtensionPagesCache()，导航与宿主页自动刷新；
 * - 登录/退出/切换用户时清空，避免沿用上一个会话的页面列表。
 */
let cachedPages: UiExtensionPage[] | null = null
let inflight: Promise<UiExtensionPage[]> | null = null
let epoch = 0
const listeners = new Set<() => void>()

const ROLES: readonly Role[] = ['admin', 'editor', 'operator', 'viewer']

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 规范化 roles：仅保留合法 Role，去重保序；缺省/非法/非数组 → []（表示所有已登录角色）。 */
export function normalizeExtensionRoles(value: unknown): Role[] {
  if (!Array.isArray(value)) return []
  const roles: Role[] = []
  for (const item of value) {
    if (typeof item === 'string' && (ROLES as readonly string[]).includes(item) && !roles.includes(item as Role)) {
      roles.push(item as Role)
    }
  }
  return roles
}

/**
 * 外部页面 / slot 的角色门控：roles 缺省或为空数组 = 所有已登录角色；非空 = 白名单严格匹配
 * （admin 不隐式绕过）。后端 API 已按 caller role 过滤，前端再按同一语义二次门控。
 */
export function extensionRolesAllowed(roles: readonly Role[] | null | undefined, role: Role | null | undefined): boolean {
  if (!role) return false
  if (!roles || roles.length === 0) return true
  return roles.includes(role)
}

export function extensionPagePath(page: Pick<UiExtensionPage, 'pluginId' | 'id' | 'path'>): string {
  const path = str(page.path)
  if (path.startsWith('/') && !path.startsWith('//')) return path
  return `/ext/${encodeURIComponent(page.pluginId)}/${encodeURIComponent(page.id)}`
}

export function extensionPageNavTestId(page: Pick<UiExtensionPage, 'pluginId' | 'id'>): string {
  return `nav-ext-${page.pluginId}-${page.id}`
}

export function normalizeUiExtensionPages(input: unknown): UiExtensionPage[] {
  if (!Array.isArray(input)) return []
  const pages: UiExtensionPage[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const pluginId = str(record.pluginId)
    const id = str(record.id)
    const url = str(record.url)
    if (!pluginId || !id || !url) continue
    const pluginName = str(record.pluginName) || pluginId
    const label = str(record.label) || id
    pages.push({
      pluginId,
      pluginName,
      pluginVersion: str(record.pluginVersion),
      pluginDisplayName: str(record.pluginDisplayName) || pluginName,
      id,
      label,
      title: str(record.title) || label,
      path: extensionPagePath({ pluginId, id, path: str(record.path) }),
      url,
      roles: normalizeExtensionRoles(record.roles),
    })
  }
  return pages
}

/** 稳定的码点比较（不依赖运行环境的区域设置，浏览器与 Node 排序一致）。 */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 排序：按插件显示名（回退插件包名/id）再按页面 label/id；同插件内页面保持稳定顺序。 */
export function sortUiExtensionPages(pages: readonly UiExtensionPage[]): UiExtensionPage[] {
  return [...pages].sort((a, b) => {
    const pluginA = a.pluginDisplayName || a.pluginName || a.pluginId
    const pluginB = b.pluginDisplayName || b.pluginName || b.pluginId
    const byPlugin = compareText(pluginA, pluginB) || compareText(a.pluginId, b.pluginId)
    if (byPlugin !== 0) return byPlugin
    return compareText(a.label || a.id, b.label || b.id) || compareText(a.id, b.id)
  })
}

export function findUiExtensionPage(
  pages: readonly UiExtensionPage[],
  pluginId: string,
  pageId: string,
): UiExtensionPage | undefined {
  return pages.find((page) => page.pluginId === pluginId && page.id === pageId)
}

export function findUiExtensionPageForPath(
  pages: readonly UiExtensionPage[],
  pathname: string,
): UiExtensionPage | undefined {
  const clean = pathname.replace(/\/+$/, '') || '/'
  const direct = pages.find((page) => extensionPagePath(page) === clean)
  if (direct) return direct
  const parts = clean.split('/').filter(Boolean)
  if (parts.length === 3 && parts[0] === 'ext') {
    let pluginId = parts[1]
    let pageId = parts[2]
    try {
      pluginId = decodeURIComponent(pluginId)
      pageId = decodeURIComponent(pageId)
    } catch {
      /* 保留原始值 */
    }
    return findUiExtensionPage(pages, pluginId, pageId)
  }
  return undefined
}

export function getCachedUiExtensionPages(): UiExtensionPage[] | null {
  return cachedPages
}

export function subscribeUiExtensionPages(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 让插件页面缓存失效并通知订阅者重新拉取；同时丢弃进行中的旧请求结果。 */
export function invalidateUiExtensionPagesCache(): void {
  cachedPages = null
  inflight = null
  epoch += 1
  for (const listener of [...listeners]) listener()
}

export function clearUiExtensionPagesCache(): void {
  invalidateUiExtensionPagesCache()
}

export function resetUiExtensionPagesCacheForTest(): void {
  cachedPages = null
  inflight = null
  epoch = 0
  listeners.clear()
}

export async function loadUiExtensionPages(force = false): Promise<UiExtensionPage[]> {
  if (!force && cachedPages) return cachedPages
  if (!inflight) {
    if (force) {
      cachedPages = null
      epoch += 1
    }
    const requestEpoch = epoch
    let tracked: Promise<UiExtensionPage[]>
    tracked = api
      .listUiExtensions()
      .then((res) => {
        const items = normalizeUiExtensionPages(res?.items)
        if (requestEpoch === epoch) cachedPages = items
        return items
      })
      .finally(() => {
        if (inflight === tracked) inflight = null
      })
    inflight = tracked
  }
  return inflight
}
