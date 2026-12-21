import { errorMessage } from '../api/client'
import type { PluginComponentInfo, PluginComponentType, PluginInfo } from '../api/types'
import { deriveBuiltinPluginId } from './builtinPlugins'

export const BUILTIN_PLUGIN_NOTICE = '内置插件，随调度器启动，不能停用'

export function pluginDisplayName(plugin: Pick<PluginInfo, 'displayName' | 'name'>): string {
  return plugin.displayName || plugin.name
}

/** 列表排序：内置插件在前，其余外部插件按包名升序。 */
export function sortPluginsForList(plugins: readonly PluginInfo[]): PluginInfo[] {
  return [...plugins].sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

/** 是否显示启用/停用按钮：外部插件始终可以；内置插件仅当 canDisable 为 true。 */
export function canTogglePlugin(plugin: Pick<PluginInfo, 'builtin' | 'canDisable'>): boolean {
  return !plugin.builtin || plugin.canDisable
}

/** 切换版本 / 卸载只对外部插件提供。 */
export function canManagePlugin(plugin: Pick<PluginInfo, 'builtin'>): boolean {
  return !plugin.builtin
}

/** 内置且不可停用：只显示只读说明，不显示任何启用/停用/切换版本/卸载按钮。 */
export function showsBuiltinReadonlyNotice(plugin: Pick<PluginInfo, 'builtin' | 'canDisable'>): boolean {
  return plugin.builtin && !plugin.canDisable
}

/** 列表上方的概览文案：总数 + 内置数量，有启动失败插件时提示。 */
export function pluginsSummaryText(plugins: readonly PluginInfo[]): string {
  const builtinCount = plugins.filter((plugin) => plugin.builtin).length
  const base = builtinCount > 0 ? `共 ${plugins.length} 个插件（内置 ${builtinCount} 个）` : `共 ${plugins.length} 个插件`
  return plugins.some((plugin) => plugin.status === 'failed') ? `${base}，有插件暂不可用` : base
}

/** 生成 testid 用的安全片段：保留字母/数字（含中文等 Unicode 字母），其它连续字符替换为 '-'。
 * 既有插件包名/组件 id（ASCII）生成的 testid 保持不变。 */
export function safeTestId(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
}

/**
 * 插件列表拆分：内置插件（单一分组，按包名升序，供折叠区展示）与第三方插件（扁平列表，按包名升序，始终可见）。
 * 不再按 PluginInfo.group 子分组（Web 不使用 group 字段）。
 */
export function groupPluginsForList(plugins: readonly PluginInfo[]): {
  builtin: PluginInfo[]
  thirdParty: PluginInfo[]
} {
  const sorted = sortPluginsForList(plugins)
  return {
    builtin: sorted.filter((plugin) => plugin.builtin),
    thirdParty: sorted.filter((plugin) => !plugin.builtin),
  }
}

export const PLUGIN_COMPONENT_TYPE_LABEL: Record<PluginComponentType, string> = {
  node: '节点',
  web: '页面',
  api: '接口',
  cli: '命令',
}

const COMPONENT_TYPE_ORDER: Record<PluginComponentType, number> = { node: 0, web: 1, api: 2, cli: 3 }

function compareComponentText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 组件显示顺序：node → web → api → cli，组内按 id 升序（与 core 的组件排序一致）。 */
export function sortPluginComponents<T extends Pick<PluginComponentInfo, 'id' | 'type'>>(components: readonly T[]): T[] {
  return [...components].sort((a, b) => {
    const byType = (COMPONENT_TYPE_ORDER[a.type] ?? 99) - (COMPONENT_TYPE_ORDER[b.type] ?? 99)
    if (byType !== 0) return byType
    return compareComponentText(a.id, b.id)
  })
}

export interface ResolvedComponentDependency {
  id: string
  label: string
  available: boolean
}

/**
 * 解析组件 requires 的展示信息：在当前插件目录中查找提供该组件的插件（优先 active 且组件 enabled 的提供方，
 * 其次 active 提供方/首个提供方），label 缺失时回退为组件 id。只读插件/只读组件也使用同一逻辑。
 */
export function resolveComponentDependencies(
  required: readonly string[] | undefined,
  plugins: readonly PluginInfo[],
): ResolvedComponentDependency[] {
  if (!required || required.length === 0) return []
  const unique = [...new Set(required)]
  return unique.map((id) => {
    const providers = plugins.filter((plugin) => (plugin.components ?? []).some((component) => component.id === id))
    const active = providers.filter((plugin) => plugin.enabled && plugin.status === 'active')
    const chosen =
      active.find((plugin) => (plugin.components ?? []).some((component) => component.id === id && component.enabled)) ??
      active[0] ??
      providers[0]
    const component = chosen ? (chosen.components ?? []).find((item) => item.id === id) : undefined
    if (!chosen || !component) return { id, label: id, available: false }
    return {
      id,
      label: component.label || id,
      available: Boolean(chosen.enabled && chosen.status === 'active' && component.enabled),
    }
  })
}

/** 依赖/启停类错误的 details 摘要（与后端 message 拼接展示）：插件/组件依赖、占用与冲突等。 */
export function pluginErrorDetailsSuffix(err: unknown): string {
  const e = (err ?? {}) as { code?: unknown; details?: unknown }
  const code = typeof e.code === 'string' ? e.code : ''
  const details = e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : null
  if (!details) return ''

  const formatItem = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      const item = value as Record<string, unknown>
      if (typeof item.plugin === 'string' && typeof item.component === 'string') {
        return `${item.plugin} 的 ${item.component}`
      }
      if (typeof item.component === 'string') return item.component
      if (typeof item.plugin === 'string') return item.plugin
      if (typeof item.id === 'string') return item.id
      if (typeof item.code === 'string') return item.code
      return JSON.stringify(item)
    }
    return String(value)
  }
  const formatList = (value: unknown): string =>
    Array.isArray(value) ? value.map(formatItem).filter((item) => item.length > 0).join('、') : ''
  const formatComponentDependents = (value: unknown): string =>
    Array.isArray(value) ? value.map(formatItem).filter((item) => item.length > 0).join('、') : ''
  const refText = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      const item = value as Record<string, unknown>
      if (typeof item.jobCode === 'string' && (typeof item.runSeq === 'number' || typeof item.runSeq === 'string')) {
        return `${item.jobCode}#${item.runSeq}`
      }
      if (typeof item.jobCode === 'string') return item.jobCode
      if (typeof item.code === 'string') return item.code
      if (typeof item.id === 'string') return item.id
      return JSON.stringify(item)
    }
    return String(value)
  }
  const refList = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(refText).filter((item) => item.length > 0) : []

  if (code === 'plugin.dependency_unavailable') {
    const missing = formatList(details.missing)
    if (missing) return `（缺少依赖：${missing}）`
  }
  if (code === 'plugin.required_by') {
    const parts: string[] = []
    const dependents = formatList(details.dependents)
    if (dependents) parts.push(`被以下插件依赖：${dependents}`)
    const componentDependents = formatComponentDependents(details.componentDependents)
    if (componentDependents) parts.push(`被以下组件依赖：${componentDependents}`)
    if (parts.length > 0) return `（${parts.join('；')}）`
  }
  if (code === 'plugin.extension_id_conflict') {
    const id = typeof details.id === 'string' ? details.id : typeof details.name === 'string' ? details.name : ''
    if (id) return `（冲突的插件标识：${id}）`
  }
  if (code === 'plugin.component_required_by') {
    const dependents = formatComponentDependents(details.dependents)
    if (dependents) return `（被以下组件依赖：${dependents}）`
  }
  if (code === 'plugin.component_dependency_unavailable') {
    const missing = formatList(details.missing)
    if (missing) return `（缺少依赖组件：${missing}）`
  }
  if (code === 'plugin.component_in_use') {
    const codeName = typeof details.code === 'string' ? details.code : ''
    const jobs = refList(details.jobs)
    const runs = refList(details.runs)
    const parts: string[] = []
    if (jobs.length > 0) parts.push(`作业：${jobs.join('、')}`)
    if (runs.length > 0) parts.push(`运行：${runs.join('、')}`)
    return `（${codeName ? `节点 ${codeName} ` : ''}被作业/运行引用${parts.length > 0 ? `：${parts.join('；')}` : ''}）`
  }
  // 组件级/插件级其它错误：通用拼接 details（如 {name, component}、{name}），保证 message+details 不丢失
  const entries = Object.entries(details).filter(([, value]) => value !== undefined && value !== null && value !== '')
  if (entries.length === 0) return ''
  const formatGeneric = (value: unknown): string => {
    if (Array.isArray(value)) return formatList(value)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
    return JSON.stringify(value)
  }
  return `（${entries.map(([key, value]) => `${key}=${formatGeneric(value)}`).join('；')}）`
}

/** 插件操作错误提示：后端 message + details 摘要（用于启用/停用/切换版本/卸载/安装失败等现有错误提示）。 */
export function pluginErrorMessage(err: unknown): string {
  return `${errorMessage(err)}${pluginErrorDetailsSuffix(err)}`
}

export interface ResolvedPluginDependency {
  /** requires 中声明的插件 id（如 nodes/assets/jobs） */
  id: string
  /** 当前提供该 id 的插件包名（找不到时为 id） */
  name: string
  /** 展示名（displayName 优先，否则包名/id） */
  label: string
  /** 该依赖当前是否启用且 active（替换内置插件时优先展示 active 的外部插件） */
  available: boolean
}

/**
 * 解析插件详情里的 requires 依赖展示：优先匹配当前 active 的提供方（内置或同 id 外部替换），否则回退到同名内置/id。
 * 只读态（canDisable:false 的 general/nodes/plugins 等）也走同一逻辑显示依赖。
 */
export function resolvePluginDependencies(
  required: readonly string[] | undefined,
  plugins: readonly PluginInfo[],
): ResolvedPluginDependency[] {
  if (!required || required.length === 0) return []
  return required.map((id) => {
    const matches = plugins.filter((plugin) => deriveBuiltinPluginId(plugin.name) === id)
    const active = matches.find((plugin) => plugin.enabled && plugin.status === 'active')
    const chosen = active ?? matches[0]
    if (!chosen) return { id, name: id, label: id, available: false }
    return {
      id,
      name: chosen.name,
      label: pluginDisplayName(chosen),
      available: Boolean(chosen.enabled && chosen.status === 'active'),
    }
  })
}
