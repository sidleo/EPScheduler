import type { PluginInfo, Role } from '../api/types'

/**
 * 内置 Web 插件页面注册表的纯逻辑：插件 id 推导、内置插件启用状态判断、角色/路径匹配。
 * 与 core 的插件 id 规则一致：取包名最后一段，去掉 `eps-plugin-` / `plugin-` 前缀，非字母数字转 `-` 并转小写。
 * 例：`@epscheduler/plugin-admin` → `admin`，`@epscheduler/plugin-general` → `general`。
 */
export function deriveBuiltinPluginId(name: string): string {
  const raw = String(name ?? '')
  const last = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  let id = last
  if (id.startsWith('eps-plugin-')) id = id.slice('eps-plugin-'.length)
  else if (id.startsWith('plugin-')) id = id.slice('plugin-'.length)
  id = id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return id === '' ? 'plugin' : id
}

export interface PluginComponentStateLike {
  id: string
  enabled: boolean
  requires?: readonly string[]
}

export type BuiltinPluginStateLike = Pick<PluginInfo, 'name' | 'builtin' | 'enabled' | 'status'> & {
  components?: readonly PluginComponentStateLike[]
}

/** 在插件目录中查找某个内置插件的条目（按 builtin + 推导 id，兼容直接写 id 的情况）。 */
export function findBuiltinPluginEntry<T extends Pick<PluginInfo, 'name' | 'builtin'>>(
  plugins: readonly T[] | null | undefined,
  pluginId: string,
): T | undefined {
  if (!plugins) return undefined
  return (
    plugins.find((plugin) => plugin.builtin && deriveBuiltinPluginId(plugin.name) === pluginId) ??
    plugins.find((plugin) => plugin.builtin && plugin.name === pluginId)
  )
}

/** 内置插件是否处于启用状态（条目存在、builtin=true、enabled=true 且 status='active'）。 */
export function isBuiltinPluginEnabled(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  pluginId: string,
): boolean {
  if (!plugins) return false
  const entry = plugins.find((plugin) => plugin.builtin && deriveBuiltinPluginId(plugin.name) === pluginId) ??
    plugins.find((plugin) => plugin.builtin && plugin.name === pluginId)
  return Boolean(entry && entry.enabled && entry.status === 'active')
}

/** 页面的角色限制（roles 省略表示所有已登录角色可用）。 */
export function builtinPageAllowedForRole(roles: readonly Role[] | undefined, role: Role): boolean {
  return !roles || roles.includes(role)
}

/** 内置 Web 页面组件 id：web:<pageId>（如 web:jobs、web:job-editor、web:plugins）。 */
export function builtinPageComponentId(page: { id?: string }): string | undefined {
  return page.id ? `web:${page.id}` : undefined
}

export interface BuiltinPageStateLike {
  roles?: readonly Role[]
  id?: string
}

/**
 * 某个内置插件组件是否启用：
 * - 插件条目不存在 → false；
 * - 旧响应无 components 字段 → 按可用兼容（true）；
 * - 有组件列表但缺少该组件 → false（例如 admin 已移除 web:system / api 组件不存在）；
 * - 组件存在时要求 enabled !== false（仅 canDisable:false 的组件也按自身 enabled，默认 true）。
 */
export function isBuiltinComponentEnabled(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  pluginId: string,
  componentId: string,
): boolean {
  if (!plugins) return false
  const entry = findBuiltinPluginEntry(plugins, pluginId)
  if (!entry) return false
  const components = entry.components
  if (!Array.isArray(components)) return true
  const component = components.find((item) => item.id === componentId)
  if (!component) return false
  return component.enabled !== false
}

/** 内置页面组件是否启用（除父插件 active 外检查 web:<pageId> 组件；列表缺该页面组件时保留旧响应兼容 true）。 */
export function isBuiltinPageComponentEnabled(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  pluginId: string,
  page: BuiltinPageStateLike,
): boolean {
  const componentId = builtinPageComponentId(page)
  if (!componentId) return true
  if (!plugins) return true
  const entry = findBuiltinPluginEntry(plugins, pluginId)
  if (!entry) return false
  const components = entry.components
  if (!Array.isArray(components)) return true
  const component = components.find((item) => item.id === componentId)
  if (!component) return true
  return component.enabled !== false
}

/** 内置页面是否应显示/可访问：角色允许 + 所属内置插件处于启用状态（严格按插件目录；不含组件检查）。 */
export function isBuiltinPageVisible(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  page: { pluginId: string; roles?: readonly Role[] },
  role: Role,
): boolean {
  return builtinPageAllowedForRole(page.roles, role) && isBuiltinPluginEnabled(plugins, page.pluginId)
}

/**
 * 统一的内置页面可用性判断（导航与守卫共用）：
 * - 角色不满足 → false；
 * - 已读取到插件目录 → 对应内置插件 enabled/status active，且页面组件 web:<pageId> 启停状态为 enabled
 *   （若 components 中无该组件则按可用兼容）；
 * - 目录未加载（null）→ 仅不可停用（canDisable=false）的内置页按可用处理（加载完成后按真实状态过滤）。
 */
function pageComponentDependenciesAvailable(
  plugins: readonly BuiltinPluginStateLike[],
  pluginId: string,
  page: BuiltinPageStateLike,
): boolean {
  const componentId = builtinPageComponentId(page)
  if (!componentId) return true
  const entry = findBuiltinPluginEntry(plugins, pluginId)
  if (!entry || !Array.isArray(entry.components)) return true
  const component = entry.components.find((item) => item.id === componentId)
  if (!component) return true
  return (component.requires ?? []).every((required: string) => {
    const own = entry.components?.find((item) => item.id === required)
    if (own) return own.enabled !== false
    // 跨插件组件依赖（如 jobs 的 web:job-editor 依赖 assets 的 api:assets / catalog 的 api:catalog）
    return plugins.some(
      (item) =>
        item.builtin &&
        item.enabled &&
        item.status === 'active' &&
        Array.isArray(item.components) &&
        item.components.some((candidate) => candidate.id === required && candidate.enabled !== false),
    )
  })
}

export function isBuiltinPageAvailable(
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  contribution: { pluginId: string; canDisable?: boolean },
  page: BuiltinPageStateLike,
  role: Role,
): boolean {
  if (!builtinPageAllowedForRole(page.roles, role)) return false
  if (!plugins) return contribution.canDisable === false
  if (!isBuiltinPluginEnabled(plugins, contribution.pluginId)) return false
  if (!isBuiltinPageComponentEnabled(plugins, contribution.pluginId, page)) return false
  return pageComponentDependenciesAvailable(plugins, contribution.pluginId, page)
}

/** 该角色访问此内置页时是否需要读取插件目录（可停用的内置插件需要按目录状态守卫）。 */
export function builtinPageNeedsCatalog(
  contribution: { pluginId: string; canDisable?: boolean },
  page: { roles?: readonly Role[] },
  role: Role,
): boolean {
  return builtinPageAllowedForRole(page.roles, role) && contribution.canDisable !== false
}

export function normalizePagePath(path: string): string {
  const trimmed = String(path ?? '').trim()
  if (!trimmed) return ''
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash
}

/** 一个内置页面可注册多个路由模式（如编辑器 /jobs/new 与 /jobs/:code）；未声明 routes 时回退 [path]。 */
export function pageRoutePatterns(page: { path: string; routes?: readonly string[] }): string[] {
  const raw = page.routes && page.routes.length > 0 ? page.routes : [page.path]
  const result: string[] = []
  for (const pattern of raw) {
    const normalized = normalizePagePath(pattern)
    if (normalized && !result.includes(normalized)) result.push(normalized)
  }
  return result
}

/** 简单路由模式匹配：`:param` 段匹配任意非空单段（不含 `/`），其余段精确匹配；忽略尾斜杠。 */
export function matchRoutePattern(pattern: string, pathname: string): boolean {
  const patternNorm = normalizePagePath(pattern)
  const target = normalizePagePath(pathname).split('/').filter(Boolean)
  const segments = patternNorm.split('/').filter(Boolean)
  if (segments.length !== target.length) return false
  return segments.every((segment, index) => (segment.startsWith(':') ? target[index].length > 0 : segment === target[index]))
}

/** 按 pathname 匹配已注册的内置页面（支持一个页面的多个路由模式与 `:param`，忽略尾斜杠）。 */
export function matchBuiltinPageByPath<T extends { path: string; routes?: readonly string[] }>(
  pages: readonly T[],
  pathname: string,
): T | undefined {
  return pages.find((page) => pageRoutePatterns(page).some((pattern) => matchRoutePattern(pattern, pathname)))
}

/** 路由表用：去掉开头的 `/`（react-router 子路由 path 惯用不带斜杠），保留其余结构。 */
export function routePathFromPagePath(path: string): string {
  const normalized = normalizePagePath(path)
  return normalized.startsWith('/') ? normalized.slice(1) : normalized
}

/** 导航排序：按 order 升序（相同 order 保持原有相对顺序，由调用方稳定排序保证）。 */
export function sortNavItems<T extends { order?: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))
}

export interface BuiltinPageEntryLike {
  pluginId: string
  canDisable?: boolean
  page: { id?: string; path: string; order: number; nav?: boolean; roles?: readonly Role[] }
}

/** 当前角色可用的内置导航页（按 order 升序；仅导航页，编辑器/运行详情等 nav:false 页面不作为落地页）。 */
export function availableBuiltinPages<T extends BuiltinPageEntryLike>(
  entries: readonly T[],
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  role: Role,
): T[] {
  return [...entries]
    .filter(({ pluginId, canDisable, page }) => {
      if (page.nav === false) return false
      return isBuiltinPageAvailable(plugins, { pluginId, canDisable }, page, role)
    })
    .sort((a, b) => a.page.order - b.page.order)
}

/** 当前角色第一个可用的内置导航页（按 order）；无可用页返回 undefined（用于根路径重定向/页面不可用兜底）。 */
export function firstAvailableBuiltinPage<T extends BuiltinPageEntryLike>(
  entries: readonly T[],
  plugins: readonly BuiltinPluginStateLike[] | null | undefined,
  role: Role,
): T | undefined {
  return availableBuiltinPages(entries, plugins, role)[0]
}
