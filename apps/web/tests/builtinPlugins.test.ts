import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '../src/api/types'
import {
  availableBuiltinPages,
  builtinPageAllowedForRole,
  builtinPageComponentId,
  deriveBuiltinPluginId,
  firstAvailableBuiltinPage,
  findBuiltinPluginEntry,
  isBuiltinComponentEnabled,
  isBuiltinPageAvailable,
  isBuiltinPageVisible,
  isBuiltinPluginEnabled,
  matchBuiltinPageByPath,
  matchRoutePattern,
  normalizePagePath,
  pageRoutePatterns,
  routePathFromPagePath,
  sortNavItems,
} from '../src/utils/builtinPlugins'
import {
  BUILTIN_WEB_PLUGINS,
  builtinRouteEntries,
  findRegisteredBuiltinPage,
  registeredBuiltinPages,
} from '../src/registry/builtinRegistry'
import {
  getCachedPluginCatalog,
  invalidatePluginCatalogCache,
  loadPluginCatalog,
  resetPluginCatalogCacheForTest,
  subscribePluginCatalog,
} from '../src/utils/pluginCatalog'
import { getMockPluginsForTesting } from '../src/api/mock'

function plugin(name: string, overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    name,
    version: '1.0.0',
    activeVersion: '1.0.0',
    installedVersions: ['1.0.0'],
    enabled: true,
    status: 'active',
    error: null,
    builtin: false,
    canDisable: true,
    displayName: name,
    description: '',
    source: null,
    permissions: [],
    nodes: [],
    requires: [],
    components: [],
    installedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

afterEach(() => {
  resetPluginCatalogCacheForTest()
  vi.unstubAllGlobals()
})

describe('内置 Web 插件页注册表：id 推导/启用状态/角色/路径/排序（纯函数）', () => {
  it('deriveBuiltinPluginId 与 core 的插件 id 推导一致（去作用域/eps-plugin-/plugin- 前缀，非法字符转 - 并小写）', () => {
    expect(deriveBuiltinPluginId('@epscheduler/plugin-admin')).toBe('admin')
    expect(deriveBuiltinPluginId('@epscheduler/plugin-backfill')).toBe('backfill')
    expect(deriveBuiltinPluginId('@epscheduler/plugin-alerts')).toBe('alerts')
    expect(deriveBuiltinPluginId('@epscheduler/plugin-settings')).toBe('settings')
    expect(deriveBuiltinPluginId('@epscheduler/plugin-general')).toBe('general')
    expect(deriveBuiltinPluginId('@acme/eps-plugin-warehouse')).toBe('warehouse')
    expect(deriveBuiltinPluginId('admin')).toBe('admin')
    expect(deriveBuiltinPluginId('@acme/Weird_Name')).toBe('weird-name')
    expect(deriveBuiltinPluginId('')).toBe('plugin')
  })

  it('isBuiltinPluginEnabled / findBuiltinPluginEntry 只按 builtin 条目判断 enabled+status=active（停用即不可用）', () => {
    const general = plugin('@epscheduler/plugin-general', { builtin: true, canDisable: false })
    const adminOn = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true })
    const adminOff = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true, enabled: false, status: 'disabled' })
    const external = plugin('admin')
    expect(isBuiltinPluginEnabled([general, adminOn], 'admin')).toBe(true)
    expect(isBuiltinPluginEnabled([general, adminOn], 'general')).toBe(true)
    expect(isBuiltinPluginEnabled([general, adminOff], 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled([general, adminOff], 'general')).toBe(true)
    expect(isBuiltinPluginEnabled([general, plugin('@epscheduler/plugin-admin', { builtin: true, enabled: true, status: 'failed' })], 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled([external], 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled(null, 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled([], 'admin')).toBe(false)
    expect(findBuiltinPluginEntry([general, adminOff], 'admin')?.status).toBe('disabled')
    expect(isBuiltinPluginEnabled([plugin('admin', { builtin: true })], 'admin')).toBe(true)
  })

  it('内置页面可见性 = 角色允许 + 所属内置插件启用；停用 admin 不影响 settings 页（不可禁用）', () => {
    const adminPage = { pluginId: 'admin', roles: ['admin'] as const }
    const sharedPage = { pluginId: 'settings' }
    const adminOn = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true })
    const adminOff = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true, enabled: false, status: 'disabled' })
    const settingsOn = plugin('@epscheduler/plugin-settings', { builtin: true, canDisable: false })
    expect(isBuiltinPageVisible([adminOn], adminPage, 'admin')).toBe(true)
    expect(isBuiltinPageVisible([adminOn], adminPage, 'viewer')).toBe(false)
    expect(isBuiltinPageVisible([adminOff], adminPage, 'admin')).toBe(false)
    expect(isBuiltinPageVisible([settingsOn, adminOff], sharedPage, 'admin')).toBe(true)
    expect(isBuiltinPageVisible([settingsOn, adminOff], sharedPage, 'viewer')).toBe(true)
    expect(isBuiltinPageVisible([], sharedPage, 'viewer')).toBe(false)
    expect(builtinPageAllowedForRole(undefined, 'viewer')).toBe(true)
    expect(builtinPageAllowedForRole(['admin', 'editor'], 'editor')).toBe(true)
    expect(builtinPageAllowedForRole(['admin'], 'operator')).toBe(false)
  })

  it('路径规范化/精确匹配/路由转换（忽略尾斜杠，保留业务路径）', () => {
    expect(normalizePagePath('/settings')).toBe('/settings')
    expect(normalizePagePath('settings')).toBe('/settings')
    expect(normalizePagePath('/settings/')).toBe('/settings')
    expect(normalizePagePath('/')).toBe('/')
    const pages = [{ path: '/settings', label: '设置' }, { path: '/jobs/editor', label: '编辑器' }]
    expect(matchBuiltinPageByPath(pages, '/settings')?.label).toBe('设置')
    expect(matchBuiltinPageByPath(pages, '/settings/')?.label).toBe('设置')
    expect(matchBuiltinPageByPath(pages, '/jobs/editor/')?.label).toBe('编辑器')
    expect(matchBuiltinPageByPath(pages, '/settings/users')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/plugins')).toBeUndefined()
    expect(routePathFromPagePath('/settings')).toBe('settings')
    expect(routePathFromPagePath('/jobs/editor')).toBe('jobs/editor')
    expect(routePathFromPagePath('/')).toBe('')
  })

  it('统一导航排序按 order 升序（内置页：作业10/运行20/批量22/告警24/目录30/文件35/插件40/设置50/外部1000+）', () => {
    const items = [
      { key: 'ext', order: 1000 },
      { key: 'runs', order: 20 },
      { key: 'settings', order: 50 },
      { key: 'jobs', order: 10 },
      { key: 'plugins', order: 40 },
      { key: 'catalog', order: 30 },
      { key: 'backfill', order: 22 },
      { key: 'alerts', order: 24 },
    ]
    expect(sortNavItems(items).map((i) => i.key)).toEqual(['jobs', 'runs', 'backfill', 'alerts', 'catalog', 'plugins', 'settings', 'ext'])
    expect(sortNavItems([{ key: 'a', order: 10 }, { key: 'b', order: 10 }, { key: 'c', order: 5 }]).map((i) => i.key)).toEqual(['c', 'a', 'b'])
  })
})

describe('插件目录缓存（GET /api/plugins，内置页启用状态来源）', () => {
  it('并发加载只请求一次并缓存；force 重新拉取并替换；失败不污染缓存且可重试', async () => {
    const admin = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [admin] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [admin, plugin('@acme/x')] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const [a, b] = await Promise.all([loadPluginCatalog(true), loadPluginCatalog(true)])
    expect(a.map((p) => p.name)).toEqual(['@epscheduler/plugin-admin'])
    expect(b).toEqual(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/plugins')
    expect(await loadPluginCatalog()).toEqual(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getCachedPluginCatalog()).toEqual(a)
    expect((await loadPluginCatalog(true)).map((p) => p.name)).toEqual(['@epscheduler/plugin-admin', '@acme/x'])
    await expect(loadPluginCatalog(true)).rejects.toThrow()
    expect(getCachedPluginCatalog()).toBeNull()
    expect(await loadPluginCatalog()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('invalidate 清空缓存并通知订阅者；丢弃进行中的旧请求；取消订阅后不再通知', async () => {
    let resolveFirst: (res: Response) => void = () => {}
    const firstPending = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const onAdmin = new Response(JSON.stringify({ items: [plugin('@epscheduler/plugin-admin', { builtin: true })] }), { status: 200 })
    const offAdmin = new Response(
      JSON.stringify({ items: [plugin('@epscheduler/plugin-admin', { builtin: true, enabled: false, status: 'disabled' })] }),
      { status: 200 },
    )
    const fetchMock = vi.fn().mockReturnValueOnce(firstPending).mockResolvedValueOnce(offAdmin)
    vi.stubGlobal('fetch', fetchMock)
    const firstLoad = loadPluginCatalog()
    const listener = vi.fn()
    const unsubscribe = subscribePluginCatalog(listener)
    invalidatePluginCatalogCache()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getCachedPluginCatalog()).toBeNull()
    const secondLoad = loadPluginCatalog()
    resolveFirst(onAdmin)
    expect((await firstLoad)[0].enabled).toBe(true)
    expect((await secondLoad)[0].enabled).toBe(false)
    expect(getCachedPluginCatalog()?.[0].enabled).toBe(false)
    unsubscribe()
    invalidatePluginCatalogCache()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

/**
 * 直接使用 mock 中与真实后端一致的内置插件/组件元数据构造状态（不再用注册表伪造组件）。
 * canDisable:false 的内置插件（general/nodes/plugins/settings）始终 active；可停用插件按 enabledShortIds 控制。
 */
function builtinState(enabledShortIds: string[]): PluginInfo[] {
  return getMockPluginsForTesting()
    .filter((p) => p.builtin)
    .map((p) => {
      const id = deriveBuiltinPluginId(p.name)
      const enabled = p.canDisable ? enabledShortIds.includes(id) : true
      return {
        ...p,
        enabled,
        status: enabled ? ('active' as const) : ('disabled' as const),
        requires: [...(p.requires ?? [])],
        components: p.components.map((component) => ({
          ...component,
          requires: [...(component.requires ?? [])],
        })),
      }
    })
}

const ALL_BUILTINS_ON = ['general', 'nodes', 'assets', 'jobs', 'runs', 'backfill', 'alerts', 'scheduler', 'catalog', 'plugins', 'settings', 'admin']

const REAL_BUILTIN_NAMES = [
  '@epscheduler/plugin-general',
  '@epscheduler/plugin-nodes',
  '@epscheduler/plugin-assets',
  '@epscheduler/plugin-jobs',
  '@epscheduler/plugin-runs',
  '@epscheduler/plugin-backfill',
  '@epscheduler/plugin-alerts',
  '@epscheduler/plugin-scheduler',
  '@epscheduler/plugin-catalog',
  '@epscheduler/plugin-plugins',
  '@epscheduler/plugin-settings',
  '@epscheduler/plugin-admin',
]

describe('内置 Web 插件注册表：第二波独立插件页（实际注册表）', () => {
  it('mock 内置插件元数据与后端 12 个内置插件/组件契约一致（不再由测试 helper 伪造组件）', () => {
    const plugins = getMockPluginsForTesting().filter((p) => p.builtin)
    expect(plugins.map((p) => p.name)).toEqual(REAL_BUILTIN_NAMES)
    const components = (short: string) =>
      plugins.find((p) => p.name === `@epscheduler/plugin-${short}`)?.components.map((c) => `${c.id}:${c.type}:${c.label}:${c.requires.join(',')}`)
    expect(components('runs')).toEqual([
      'web:run-detail:web:运行详情:api:runs',
      'web:runs:web:运行历史:api:runs',
      'api:runs:api:API runs:',
    ])
    expect(components('backfill')).toEqual([
      'web:batch-runs:web:批量运行:api:backfill',
      'api:backfill:api:API backfill:',
    ])
    expect(components('alerts')).toEqual([
      'node:alerts.notify:node:告警:api:alerts',
      'web:alerts:web:告警中心:api:alerts',
      'api:alerts:api:API alerts:',
    ])
    expect(components('settings')).toEqual(['web:settings:web:设置:'])
    expect(components('admin')).toEqual([
      'api:audits:api:API audits:',
      'api:users:api:API users:',
    ])
    expect(plugins.find((p) => p.name === '@epscheduler/plugin-backfill')).toMatchObject({
      displayName: '批量运行',
      canDisable: true,
      requires: ['jobs', 'runs'],
    })
    expect(plugins.find((p) => p.name === '@epscheduler/plugin-alerts')).toMatchObject({
      displayName: '告警中心',
      canDisable: true,
      requires: [],
    })
    expect(plugins.find((p) => p.name === '@epscheduler/plugin-settings')).toMatchObject({
      displayName: '设置',
      canDisable: false,
      requires: [],
    })
    expect(plugins.find((p) => p.name === '@epscheduler/plugin-settings')?.components).toEqual([
      { id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] },
    ])
  })

  it('注册 jobs/runs/backfill/alerts/catalog/assets/plugins/settings 八个内置 Web 插件；admin 不再拥有 web:system 页面', () => {
    expect(
      BUILTIN_WEB_PLUGINS.map((p) => ({ pluginId: p.pluginId, displayName: p.displayName, canDisable: p.canDisable })),
    ).toEqual([
      { pluginId: 'jobs', displayName: '作业管理', canDisable: true },
      { pluginId: 'runs', displayName: '运行与历史', canDisable: true },
      { pluginId: 'backfill', displayName: '批量运行', canDisable: true },
      { pluginId: 'alerts', displayName: '告警中心', canDisable: true },
      { pluginId: 'catalog', displayName: '节点目录', canDisable: true },
      { pluginId: 'assets', displayName: '代码资源', canDisable: true },
      { pluginId: 'plugins', displayName: '插件管理', canDisable: false },
      { pluginId: 'settings', displayName: '设置', canDisable: false },
    ])
    expect(BUILTIN_WEB_PLUGINS.some((p) => p.pluginId === 'workspace')).toBe(false)
    expect(BUILTIN_WEB_PLUGINS.some((p) => p.pluginId === 'admin')).toBe(false)
    const pagesByPlugin = Object.fromEntries(
      BUILTIN_WEB_PLUGINS.map((p) => [p.pluginId, p.pages.map((page) => page.id)]),
    )
    expect(pagesByPlugin).toEqual({
      jobs: ['jobs', 'job-editor'],
      runs: ['runs', 'run-detail'],
      backfill: ['batch-runs'],
      alerts: ['alerts'],
      catalog: ['catalog'],
      assets: ['files'],
      plugins: ['plugins'],
      settings: ['settings'],
    })
    const filesPage = findRegisteredBuiltinPage('assets', 'files')!
    expect(filesPage).toMatchObject({ canDisable: true, pluginDisplayName: '代码资源' })
    expect(filesPage.page).toMatchObject({ label: '文件管理', title: '文件管理', path: '/files', testId: 'nav-files', order: 35 })
    expect(filesPage.page.roles).toBeUndefined()
    const pluginsPage = findRegisteredBuiltinPage('plugins', 'plugins')!
    expect(pluginsPage).toMatchObject({ canDisable: false, pluginDisplayName: '插件管理' })
    expect(pluginsPage.page.roles).toEqual(['admin'])
    expect(pluginsPage.page.path).toBe('/plugins')
    expect(pluginsPage.page.testId).toBe('nav-plugins')
    const backfillPage = findRegisteredBuiltinPage('backfill', 'batch-runs')!
    expect(backfillPage).toMatchObject({ canDisable: true, pluginDisplayName: '批量运行' })
    expect(backfillPage.page).toMatchObject({
      id: 'batch-runs',
      label: '批量运行',
      title: '批量运行',
      path: '/batch-runs',
      testId: 'nav-backfill',
      order: 22,
    })
    expect(backfillPage.page.roles).toBeUndefined()
    const alertsPage = findRegisteredBuiltinPage('alerts', 'alerts')!
    expect(alertsPage).toMatchObject({ canDisable: true, pluginDisplayName: '告警中心' })
    expect(alertsPage.page).toMatchObject({
      id: 'alerts',
      label: '告警中心',
      title: '告警中心',
      path: '/alerts',
      testId: 'nav-alerts',
      order: 24,
    })
    expect(alertsPage.page.roles).toBeUndefined()
    const settingsPage = findRegisteredBuiltinPage('settings', 'settings')!
    expect(settingsPage).toMatchObject({ canDisable: false, pluginDisplayName: '设置' })
    expect(settingsPage.page).toMatchObject({
      id: 'settings',
      label: '设置',
      title: '设置',
      path: '/settings',
      testId: 'nav-settings',
      order: 50,
    })
    expect(settingsPage.page.roles).toBeUndefined()
    expect(findRegisteredBuiltinPage('admin', 'system')).toBeUndefined()
    expect(findRegisteredBuiltinPage('runs', 'backfill')).toBeUndefined()
    expect(findRegisteredBuiltinPage('runs', 'alerts')).toBeUndefined()
    expect(findRegisteredBuiltinPage('workspace', 'jobs')).toBeUndefined()
    expect(findRegisteredBuiltinPage('jobs', 'settings')).toBeUndefined()
  })

  it('导航页保留 label/testid/顺序：作业/运行历史/批量运行/告警中心/节点目录/文件管理/插件/设置；编辑器与运行详情不出现在导航', () => {
    const navPages = registeredBuiltinPages()
      .filter(({ page }) => page.nav !== false)
      .map(({ pluginId, page }) => ({
        pluginId,
        id: page.id,
        label: page.label,
        to: page.path,
        testId: page.testId,
        order: page.order,
        roles: page.roles,
      }))
    expect(navPages).toEqual([
      { pluginId: 'jobs', id: 'jobs', label: '作业', to: '/jobs', testId: 'nav-jobs', order: 10, roles: undefined },
      { pluginId: 'runs', id: 'runs', label: '运行历史', to: '/runs', testId: 'nav-runs', order: 20, roles: undefined },
      { pluginId: 'backfill', id: 'batch-runs', label: '批量运行', to: '/batch-runs', testId: 'nav-backfill', order: 22, roles: undefined },
      { pluginId: 'alerts', id: 'alerts', label: '告警中心', to: '/alerts', testId: 'nav-alerts', order: 24, roles: undefined },
      { pluginId: 'catalog', id: 'catalog', label: '节点目录', to: '/catalog', testId: 'nav-catalog', order: 30, roles: undefined },
      { pluginId: 'assets', id: 'files', label: '文件管理', to: '/files', testId: 'nav-files', order: 35, roles: undefined },
      { pluginId: 'plugins', id: 'plugins', label: '插件', to: '/plugins', testId: 'nav-plugins', order: 40, roles: ['admin'] },
      { pluginId: 'settings', id: 'settings', label: '设置', to: '/settings', testId: 'nav-settings', order: 50, roles: undefined },
    ])
    const hiddenNav = registeredBuiltinPages().filter(({ page }) => page.nav === false)
    expect(hiddenNav.map(({ pluginId, page }) => `${pluginId}/${page.id}`)).toEqual(['jobs/job-editor', 'runs/run-detail'])
  })

  it('App.tsx 路由表由注册表生成：作业/编辑器/运行历史/运行详情/批量运行/告警/节点目录/文件/插件/设置；旧 /system 与 /backfill 由 App 重定向', () => {
    expect(builtinRouteEntries().map((e) => `${e.pluginId}/${e.pageId}:${e.path}`)).toEqual([
      'jobs/jobs:jobs',
      'jobs/job-editor:jobs/:code',
      'runs/runs:runs',
      'runs/run-detail:runs/:jobCode/:runSeq',
      'backfill/batch-runs:batch-runs',
      'alerts/alerts:alerts',
      'catalog/catalog:catalog',
      'assets/files:files',
      'plugins/plugins:plugins',
      'settings/settings:settings',
    ])
  })

  it('路由模式匹配：/jobs/new 命中编辑器、/runs/:jobCode/:runSeq 命中运行详情、/batch-runs 与 /alerts 独立命中；面包屑章节名正确', () => {
    const pages = registeredBuiltinPages().map(({ page }) => page)
    expect(pageRoutePatterns(pages[1])).toEqual(['/jobs/:code'])
    expect(matchRoutePattern('/jobs/:code', '/jobs/new')).toBe(true)
    expect(matchRoutePattern('/jobs/:code', '/jobs/new/x')).toBe(false)
    expect(matchBuiltinPageByPath(pages, '/jobs')?.id).toBe('jobs')
    expect(matchBuiltinPageByPath(pages, '/jobs/')?.id).toBe('jobs')
    expect(matchBuiltinPageByPath(pages, '/jobs/new')?.id).toBe('job-editor')
    expect(matchBuiltinPageByPath(pages, '/jobs/data-reconcile')?.id).toBe('job-editor')
    expect(matchBuiltinPageByPath(pages, '/jobs/data-reconcile/extra')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/runs')?.id).toBe('runs')
    expect(matchBuiltinPageByPath(pages, '/runs/data-reconcile/12')?.id).toBe('run-detail')
    expect(matchBuiltinPageByPath(pages, '/runs/data-reconcile')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/batch-runs')?.id).toBe('batch-runs')
    expect(matchBuiltinPageByPath(pages, '/batch-runs')?.label).toBe('批量运行')
    expect(matchBuiltinPageByPath(pages, '/alerts')?.id).toBe('alerts')
    expect(matchBuiltinPageByPath(pages, '/alerts')?.label).toBe('告警中心')
    expect(matchBuiltinPageByPath(pages, '/backfill')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/catalog')?.id).toBe('catalog')
    expect(matchBuiltinPageByPath(pages, '/files')?.id).toBe('files')
    expect(matchBuiltinPageByPath(pages, '/files/')?.id).toBe('files')
    expect(matchBuiltinPageByPath(pages, '/files/extra')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/plugins')?.id).toBe('plugins')
    expect(matchBuiltinPageByPath(pages, '/settings')?.id).toBe('settings')
    expect(matchBuiltinPageByPath(pages, '/system')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/ext/demo-accounts/accounts')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/jobs/new')?.label).toBe('作业')
    expect(matchBuiltinPageByPath(pages, '/runs/a/1')?.label).toBe('运行历史')
  })

  it('角色/启用状态过滤：各页只受所属内置插件状态控制；非 admin 不可见 plugins；设置页对所有已登录角色开放且 admin 停用不影响设置', () => {
    const pages = registeredBuiltinPages()
    const entry = (pluginId: string, pageId: string) => pages.find((e) => e.pluginId === pluginId && e.page.id === pageId)!
    const jobs = entry('jobs', 'jobs')
    const jobsEditor = entry('jobs', 'job-editor')
    const runs = entry('runs', 'runs')
    const backfill = entry('backfill', 'batch-runs')
    const alerts = entry('alerts', 'alerts')
    const catalog = entry('catalog', 'catalog')
    const plugins = entry('plugins', 'plugins')
    const settings = entry('settings', 'settings')
    const all = builtinState(ALL_BUILTINS_ON)
    for (const role of ['viewer', 'operator', 'editor', 'admin'] as const) {
      expect(isBuiltinPageAvailable(all, jobs, jobs.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, jobsEditor, jobsEditor.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, runs, runs.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, backfill, backfill.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, alerts, alerts.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, catalog, catalog.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, settings, settings.page, role)).toBe(true)
    }
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'editor')).toBe(false)
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'admin')).toBe(true)
    // 目录未加载（null）：仅不可停用插件页按可用处理——admin 有 plugins/settings，viewer 仍有 settings
    expect(isBuiltinPageAvailable(null, settings, settings.page, 'admin')).toBe(true)
    expect(isBuiltinPageAvailable(null, settings, settings.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(null, plugins, plugins.page, 'viewer')).toBe(false)
    // 停用 jobs → 作业列表与编辑器都不可用；其它独立插件页不受影响
    const noJobs = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'))
    expect(isBuiltinPageAvailable(noJobs, jobs, jobs.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noJobs, jobsEditor, jobsEditor.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noJobs, runs, runs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(noJobs, backfill, backfill.page, 'viewer')).toBe(true)
    // 停用 admin → 设置页仍对所有角色可用
    const noAdmin = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'admin'))
    expect(isBuiltinPageAvailable(noAdmin, settings, settings.page, 'admin')).toBe(true)
    expect(isBuiltinPageAvailable(noAdmin, settings, settings.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(noAdmin, jobs, jobs.page, 'admin')).toBe(true)
    // 停用 backfill 仅批量运行不可用，runs/alerts/settings 仍可用
    const noBackfill = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'backfill'))
    expect(isBuiltinPageAvailable(noBackfill, backfill, backfill.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noBackfill, runs, runs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(noBackfill, alerts, alerts.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(noBackfill, settings, settings.page, 'viewer')).toBe(true)
    // 停用 alerts 仅告警页不可用，其它不受影响
    const noAlerts = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'alerts'))
    expect(isBuiltinPageAvailable(noAlerts, alerts, alerts.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noAlerts, runs, runs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(noAlerts, backfill, backfill.page, 'viewer')).toBe(true)
    // 目录为空：全部不可用（通用守卫）
    expect(isBuiltinPageAvailable([], jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable([], settings, settings.page, 'admin')).toBe(false)
  })

  it('第一个可用页面兜底（按 order）：jobs 停用→runs；backfill 停用→alerts 仍在但 order 让位 runs；业务页全关→管理员 plugins、viewer 落到不可禁用的 settings', () => {
    const pages = registeredBuiltinPages()
    const all = builtinState(ALL_BUILTINS_ON)
    expect(firstAvailableBuiltinPage(pages, all, 'admin')?.page.path).toBe('/jobs')
    expect(firstAvailableBuiltinPage(pages, all, 'viewer')?.page.path).toBe('/jobs')
    expect(availableBuiltinPages(pages, all, 'admin').map((e) => e.page.id)).toEqual([
      'jobs',
      'runs',
      'batch-runs',
      'alerts',
      'catalog',
      'files',
      'plugins',
      'settings',
    ])
    expect(availableBuiltinPages(pages, all, 'viewer').map((e) => e.page.id)).toEqual([
      'jobs',
      'runs',
      'batch-runs',
      'alerts',
      'catalog',
      'files',
      'settings',
    ])
    const noJobs = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'))
    expect(firstAvailableBuiltinPage(pages, noJobs, 'admin')?.page.path).toBe('/runs')
    expect(firstAvailableBuiltinPage(pages, noJobs, 'viewer')?.page.path).toBe('/runs')
    const noJobsRuns = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs' && id !== 'runs'))
    // backfill 页 order 22 早于 catalog；但真实后端因 backfill 依赖 jobs/runs 不会出现该状态，此处只验证页面纯排序
    expect(firstAvailableBuiltinPage(pages, noJobsRuns, 'viewer')?.page.path).toBe('/batch-runs')
    const noJobsRunsBackfillAlerts = builtinState(
      ALL_BUILTINS_ON.filter((id) => !['jobs', 'runs', 'backfill', 'alerts'].includes(id)),
    )
    expect(firstAvailableBuiltinPage(pages, noJobsRunsBackfillAlerts, 'admin')?.page.path).toBe('/catalog')
    const onlyCatalogOff = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'catalog'))
    expect(firstAvailableBuiltinPage(pages, onlyCatalogOff, 'viewer')?.page.path).toBe('/jobs')
    const noBackfill = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'backfill'))
    expect(availableBuiltinPages(pages, noBackfill, 'viewer').map((e) => e.page.id)).not.toContain('batch-runs')
    expect(availableBuiltinPages(pages, noBackfill, 'viewer').map((e) => e.page.id)).toContain('alerts')
    const noAlerts = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'alerts'))
    expect(availableBuiltinPages(pages, noAlerts, 'viewer').map((e) => e.page.id)).not.toContain('alerts')
    const noAdmin = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'admin'))
    expect(availableBuiltinPages(pages, noAdmin, 'admin').map((e) => e.page.id)).toContain('settings')
    const noWorkspacePages = builtinState(['general', 'nodes', 'assets', 'scheduler', 'plugins', 'settings', 'admin'])
    expect(firstAvailableBuiltinPage(pages, noWorkspacePages, 'admin')?.page.path).toBe('/files')
    expect(firstAvailableBuiltinPage(pages, noWorkspacePages, 'viewer')?.page.path).toBe('/files')
    expect(availableBuiltinPages(pages, noWorkspacePages, 'admin').map((e) => e.page.id)).toEqual(['files', 'plugins', 'settings'])
    expect(availableBuiltinPages(pages, noWorkspacePages, 'viewer').map((e) => e.page.id)).toEqual(['files', 'settings'])
    // 所有可停用业务插件关闭：admin 落到 plugins（不可禁用），viewer 落到 settings（不可禁用）
    const allOff = builtinState(['general', 'nodes', 'plugins', 'settings'])
    expect(firstAvailableBuiltinPage(pages, allOff, 'admin')?.page.path).toBe('/plugins')
    expect(firstAvailableBuiltinPage(pages, allOff, 'viewer')?.page.path).toBe('/settings')
    expect(availableBuiltinPages(pages, allOff, 'admin').map((e) => e.page.id)).toEqual(['plugins', 'settings'])
    expect(availableBuiltinPages(pages, allOff, 'viewer').map((e) => e.page.id)).toEqual(['settings'])
    // 目录未加载（null）时仅不可停用页回退可用：admin 可用 plugins（order40）与 settings（order50），viewer 只有 settings
    expect(firstAvailableBuiltinPage(pages, null, 'admin')?.page.path).toBe('/plugins')
    expect(firstAvailableBuiltinPage(pages, null, 'viewer')?.page.path).toBe('/settings')
  })
})

describe('内置 Web 页组件级门控（web:<pageId>；不伪造组件）', () => {
  const pages = registeredBuiltinPages()
  const entry = (pluginId: string, pageId: string) => pages.find((e) => e.pluginId === pluginId && e.page.id === pageId)!
  const withComponents = (enabledShortIds: string[], componentOverrides: Record<string, Record<string, boolean>>) =>
    builtinState(enabledShortIds).map((p) => {
      const short = deriveBuiltinPluginId(p.name)
      const overrides = componentOverrides[short] ?? {}
      for (const componentId of Object.keys(overrides)) {
        expect(
          p.components.some((component) => component.id === componentId),
          `${p.name} 不应伪造不存在的组件 ${componentId}`,
        ).toBe(true)
      }
      return {
        ...p,
        components: p.components.map((component) =>
          component.id in overrides ? { ...component, enabled: overrides[component.id] === true } : component,
        ),
      }
    })

  it('注册表页 id 对应的组件 id 为 web:<pageId>（jobs 两页、runs 两页、batch-runs/alerts/catalog/files/plugins/settings 各一页；无 web:system）', () => {
    expect(pages.map((e) => builtinPageComponentId(e.page))).toEqual([
      'web:jobs',
      'web:job-editor',
      'web:runs',
      'web:run-detail',
      'web:batch-runs',
      'web:alerts',
      'web:catalog',
      'web:files',
      'web:plugins',
      'web:settings',
    ])
    expect(builtinPageComponentId({ id: 'jobs' })).toBe('web:jobs')
    expect(builtinPageComponentId({})).toBeUndefined()
    const all = builtinState(ALL_BUILTINS_ON)
    expect(isBuiltinComponentEnabled(all, 'admin', 'api:users')).toBe(true)
    expect(isBuiltinComponentEnabled(all, 'admin', 'api:audits')).toBe(true)
    expect(isBuiltinComponentEnabled(all, 'admin', 'web:system')).toBe(false) // admin 不再有该组件（存在列表但缺失视为不可用？兼容策略下见下）
  })

  it('禁用 web:jobs 只隐藏作业列表；web:job-editor 独立可用（反之亦然）', () => {
    const jobs = entry('jobs', 'jobs')
    const editor = entry('jobs', 'job-editor')
    const jobsPageOff = withComponents(ALL_BUILTINS_ON, { jobs: { 'web:jobs': false } })
    expect(isBuiltinPageAvailable(jobsPageOff, jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPageOff, jobs, jobs.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPageOff, editor, editor.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(jobsPageOff, editor, editor.page, 'admin')).toBe(true)
    expect(firstAvailableBuiltinPage(pages, jobsPageOff, 'admin')?.page.path).toBe('/runs')
    expect(firstAvailableBuiltinPage(pages, jobsPageOff, 'viewer')?.page.path).toBe('/runs')
    const editorOff = withComponents(ALL_BUILTINS_ON, { jobs: { 'web:job-editor': false } })
    expect(isBuiltinPageAvailable(editorOff, jobs, jobs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(editorOff, editor, editor.page, 'viewer')).toBe(false)
    expect(firstAvailableBuiltinPage(pages, editorOff, 'viewer')?.page.path).toBe('/jobs')
    const jobsPluginOff = withComponents(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'), {})
    expect(isBuiltinPageAvailable(jobsPluginOff, jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPluginOff, editor, editor.page, 'admin')).toBe(false)
  })

  it('独立组件门控：停 web:batch-runs 只隐藏批量运行；停 web:alerts 只隐藏告警；runs 与 settings 不受影响；admin 组件单独控制', () => {
    const runs = entry('runs', 'runs')
    const runDetail = entry('runs', 'run-detail')
    const batchRuns = entry('backfill', 'batch-runs')
    const alerts = entry('alerts', 'alerts')
    const settings = entry('settings', 'settings')
    const off = withComponents(ALL_BUILTINS_ON, {
      backfill: { 'web:batch-runs': false },
      alerts: { 'web:alerts': false },
    })
    expect(isBuiltinPageAvailable(off, batchRuns, batchRuns.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(off, alerts, alerts.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(off, runs, runs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(off, runDetail, runDetail.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(off, settings, settings.page, 'viewer')).toBe(true)
    expect(availableBuiltinPages(pages, off, 'viewer').map((e) => e.page.id)).toEqual([
      'jobs',
      'runs',
      'catalog',
      'files',
      'settings',
    ])
    const apiOff = withComponents(ALL_BUILTINS_ON, {
      backfill: { 'api:backfill': false },
      alerts: { 'api:alerts': false },
    })
    // 页面组件仍 enabled 但必需的 API 组件被停用（如停 api:alerts）→ 对应页面不可用
    expect(isBuiltinPageAvailable(apiOff, batchRuns, batchRuns.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(apiOff, alerts, alerts.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(apiOff, runs, runs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(apiOff, settings, settings.page, 'viewer')).toBe(true)
    const alertsApiOff = withComponents(ALL_BUILTINS_ON, { alerts: { 'api:alerts': false } })
    expect(isBuiltinComponentEnabled(alertsApiOff, 'alerts', 'api:alerts')).toBe(false)
    expect(isBuiltinPageAvailable(alertsApiOff, alerts, alerts.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(alertsApiOff, batchRuns, batchRuns.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(alertsApiOff, runs, runs.page, 'viewer')).toBe(true)
    const adminOff = withComponents(ALL_BUILTINS_ON, { admin: { 'api:users': false } })
    expect(isBuiltinComponentEnabled(adminOff, 'admin', 'api:users')).toBe(false)
    expect(isBuiltinComponentEnabled(adminOff, 'admin', 'api:audits')).toBe(true)
    expect(isBuiltinPageAvailable(adminOff, settings, settings.page, 'viewer')).toBe(true)
  })

  it('按组件过滤的落地兜底：web:jobs/web:runs/web:batch-runs/web:alerts/web:catalog 依次禁用 → 落到文件管理；settings 始终保留', () => {
    const componentOff = (off: string[]) =>
      withComponents(ALL_BUILTINS_ON, {
        jobs: { 'web:jobs': !off.includes('web:jobs') },
        runs: {
          'web:runs': !off.includes('web:runs'),
          'web:run-detail': !off.includes('web:run-detail'),
        },
        backfill: { 'web:batch-runs': !off.includes('web:batch-runs') },
        alerts: { 'web:alerts': !off.includes('web:alerts') },
        catalog: { 'web:catalog': !off.includes('web:catalog') },
      })
    const noRuns = componentOff(['web:runs'])
    expect(availableBuiltinPages(pages, noRuns, 'admin').map((e) => e.page.id)).toEqual([
      'jobs',
      'batch-runs',
      'alerts',
      'catalog',
      'files',
      'plugins',
      'settings',
    ])
    // run-detail 是 nav:false 不进落地页；禁用 web:runs 后首个导航仍为 jobs
    const noJobs = componentOff(['web:jobs'])
    expect(firstAvailableBuiltinPage(pages, noJobs, 'viewer')?.page.path).toBe('/runs')
    const noJobsRuns = componentOff(['web:jobs', 'web:runs', 'web:run-detail'])
    // 批量运行与告警仍是独立页（order 22/24），优先于 catalog
    expect(firstAvailableBuiltinPage(pages, noJobsRuns, 'viewer')?.page.path).toBe('/batch-runs')
    const noWorkspace = componentOff([
      'web:jobs',
      'web:runs',
      'web:run-detail',
      'web:batch-runs',
      'web:alerts',
      'web:catalog',
    ])
    expect(availableBuiltinPages(pages, noWorkspace, 'admin').map((e) => e.page.id)).toEqual(['files', 'plugins', 'settings'])
    expect(availableBuiltinPages(pages, noWorkspace, 'viewer').map((e) => e.page.id)).toEqual(['files', 'settings'])
    expect(firstAvailableBuiltinPage(pages, noWorkspace, 'admin')?.page.path).toBe('/files')
    expect(firstAvailableBuiltinPage(pages, noWorkspace, 'viewer')?.page.path).toBe('/files')
  })
})
