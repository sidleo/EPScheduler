import type { PluginSettingsInfo } from '../api/types'
import { isBuiltinComponentEnabled, isBuiltinPluginEnabled, type BuiltinPluginStateLike } from './builtinPlugins'

export type SettingsBuiltinTab = 'info' | 'users' | 'audit'

export interface SettingsBuiltinMeta {
  key: SettingsBuiltinTab
  title: string
  description: string
  testId: string
}

/** 内置设置分区（导航顺序固定）：系统概览 / 用户管理 / 操作记录。 */
export const SETTINGS_BUILTIN_SECTIONS: readonly SettingsBuiltinMeta[] = [
  {
    key: 'info',
    title: '系统概览',
    description: '服务状态、版本与数据概览。',
    testId: 'system-tab-info',
  },
  {
    key: 'users',
    title: '用户管理',
    description: '管理系统账号、角色与启用状态。',
    testId: 'system-tab-users',
  },
  {
    key: 'audit',
    title: '操作记录',
    description: '查看用户和管理员的操作记录。',
    testId: 'system-tab-audit',
  },
]

const BUILTIN_TAB_KEYS: readonly string[] = SETTINGS_BUILTIN_SECTIONS.map((section) => section.key)

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 插件设置分区在 URL `?tab=` 中的稳定 key（保留旧 `?tab=users|audit` 兼容）。 */
export function pluginSettingsTabKey(item: Pick<PluginSettingsInfo, 'pluginId' | 'id'>): string {
  return `plugin:${item.pluginId}:${item.id}`
}

export function settingsPluginSectionTestId(item: Pick<PluginSettingsInfo, 'pluginId' | 'id'>): string {
  return `settings-plugin-section-${item.pluginId}-${item.id}`
}

export function settingsPluginFrameTestId(item: Pick<PluginSettingsInfo, 'pluginId' | 'id'>): string {
  return `settings-plugin-frame-${item.pluginId}-${item.id}`
}

/**
 * 规范化 GET /api/ext/settings 返回值：过滤缺少 pluginId/id/url 的脏条目；description 缺省 ''，
 * order 缺省/非法按 100；其余字段回退到合理默认（title→label→id，pluginDisplayName→pluginName→pluginId）。
 */
export function normalizePluginSettings(input: unknown): PluginSettingsInfo[] {
  if (!Array.isArray(input)) return []
  const items: PluginSettingsInfo[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const pluginId = asString(record.pluginId)
    const id = asString(record.id)
    const url = asString(record.url)
    if (!pluginId || !id || !url) continue
    const pluginName = asString(record.pluginName) || pluginId
    const pluginDisplayName = asString(record.pluginDisplayName) || pluginName
    const label = asString(record.label) || id
    const title = asString(record.title) || label
    const order = typeof record.order === 'number' && Number.isFinite(record.order) ? record.order : 100
    items.push({
      pluginId,
      pluginName,
      pluginVersion: asString(record.pluginVersion),
      pluginDisplayName,
      id,
      title,
      description: asString(record.description),
      order,
      pageId: asString(record.pageId),
      url,
      path: asString(record.path),
      label,
    })
  }
  return sortPluginSettings(items)
}

/**
 * 插件设置分区排序（与 core 契约一致）：order 升序 → pluginDisplayName → pluginName → id（码点比较）。
 * 不修改传入数组。
 */
export function sortPluginSettings(items: readonly PluginSettingsInfo[]): PluginSettingsInfo[] {
  return [...items].sort((a, b) => {
    const byOrder = a.order - b.order
    if (byOrder !== 0) return byOrder
    const displayA = a.pluginDisplayName || a.pluginName || a.pluginId
    const displayB = b.pluginDisplayName || b.pluginName || b.pluginId
    return (
      compareText(displayA, displayB) ||
      compareText(a.pluginName || a.pluginId, b.pluginName || b.pluginId) ||
      compareText(a.id, b.id)
    )
  })
}

/**
 * 解析当前活动分区：内置 info/users/audit；插件分区仅在 API 返回的 items 中存在时有效；
 * 其余（缺失/已隐藏/旧参数）回退到内置 info（系统概览）。
 */
export function resolveSettingsTab(tabParam: string | null, pluginTabKeys: readonly string[]): string {
  return resolveSettingsTabForRole(tabParam, pluginTabKeys, true) ?? 'info'
}

/**
 * 当前可用的系统设置分区（仅 admin 且 admin 插件启用时）：
 * - info（系统概览）：admin 插件启用即可（数据来自内核 /api/health、/api/system/info、/api/system/stats）；
 * - users（用户管理）：额外要求 admin 的 api:users 组件可用；
 * - audit（操作记录）：额外要求 admin 的 api:audits 组件可用。
 * admin 插件停用/不存在时返回空数组；非 admin 始终返回空数组（只显示插件设置）。
 */
export function availableSettingsBuiltinSections(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  isAdmin: boolean,
): SettingsBuiltinMeta[] {
  if (!isAdmin || !plugins) return []
  if (!isBuiltinPluginEnabled(plugins, 'admin')) return []
  return SETTINGS_BUILTIN_SECTIONS.filter((section) => {
    if (section.key === 'info') return true
    if (section.key === 'users') return isBuiltinComponentEnabled(plugins, 'admin', 'api:users')
    if (section.key === 'audit') return isBuiltinComponentEnabled(plugins, 'admin', 'api:audits')
    return false
  })
}

/**
 * 按角色解析当前活动分区：
 * - admin：可用系统分区（builtinTabKeys，默认全部 info/users/audit）或插件分区；缺失/未知回退第一个可用系统分区，
 *   没有系统分区则回退第一个插件分区，再没有返回 null（由页面显示插件设置空态）；
 * - 非 admin：只能看到插件分区；有效插件参数则选中，否则默认第一个插件分区；没有任何插件分区返回 null；
 *   传入 ?tab=users/audit 等内置参数时同样回退到第一个插件分区。
 */
export function resolveSettingsTabForRole(
  tabParam: string | null,
  pluginTabKeys: readonly string[],
  isAdmin: boolean,
  builtinTabKeys: readonly string[] = BUILTIN_TAB_KEYS,
): string | null {
  if (isAdmin) {
    if (tabParam && builtinTabKeys.includes(tabParam)) return tabParam
    if (tabParam && pluginTabKeys.includes(tabParam)) return tabParam
    return builtinTabKeys[0] ?? pluginTabKeys[0] ?? null
  }
  if (tabParam && pluginTabKeys.includes(tabParam)) return tabParam
  return pluginTabKeys[0] ?? null
}

/** 设置分区引用页面与外部导航页的匹配键（pluginId + pageId，两者同时匹配）。 */
export function settingsExternalPageKey(pluginId: string, pageId: string): string {
  return `${pluginId}\u0000${pageId}`
}

/** GET /api/ext/settings 中每个分区所引用的外部页面键集合（pageId 为空的不参与匹配）。 */
export function settingsBackedExternalPageKeys(items: readonly PluginSettingsInfo[]): Set<string> {
  const keys = new Set<string>()
  for (const item of items) {
    if (item.pluginId && item.pageId) keys.add(settingsExternalPageKey(item.pluginId, item.pageId))
  }
  return keys
}

/** 旧 `/system` 深链重定向目标：保留查询参数（?tab=users 等）与 hash。 */
export function legacySystemRedirectTarget(search = '', hash = ''): string {
  const safeSearch = search.startsWith('?') ? search : search ? `?${search}` : ''
  const safeHash = hash.startsWith('#') ? hash : hash ? `#${hash}` : ''
  return `/settings${safeSearch}${safeHash}`
}
