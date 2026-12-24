import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo } from '../src/api/types'
import {
  availableBuiltinPages,
  builtinPageAllowedForRole,
  builtinPageComponentId,
  deriveBuiltinPluginId,
  firstAvailableBuiltinPage,
  findBuiltinPluginEntry,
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
} from '../src/plugins/builtinRegistry'
import {
  getCachedPluginCatalog,
  invalidatePluginCatalogCache,
  loadPluginCatalog,
  resetPluginCatalogCacheForTest,
  subscribePluginCatalog,
} from '../src/utils/pluginCatalog'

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
    // 非 builtin 的条目即使包名匹配也不算内置插件状态
    expect(isBuiltinPluginEnabled([external], 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled(null, 'admin')).toBe(false)
    expect(isBuiltinPluginEnabled([], 'admin')).toBe(false)
    expect(findBuiltinPluginEntry([general, adminOff], 'admin')?.status).toBe('disabled')
    // 兼容直接以 id 作为 name 的内置条目
    expect(isBuiltinPluginEnabled([plugin('admin', { builtin: true })], 'admin')).toBe(true)
  })

  it('内置页面可见性 = 角色允许 + 所属内置插件启用；停用 admin 后所有角色都不可见，启用后恢复', () => {
    const adminPage = { pluginId: 'admin', roles: ['admin'] as const }
    const sharedPage = { pluginId: 'admin' }
    const adminOn = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true })
    const adminOff = plugin('@epscheduler/plugin-admin', { builtin: true, canDisable: true, enabled: false, status: 'disabled' })
    expect(isBuiltinPageVisible([adminOn], adminPage, 'admin')).toBe(true)
    expect(isBuiltinPageVisible([adminOn], adminPage, 'viewer')).toBe(false)
    expect(isBuiltinPageVisible([adminOn], adminPage, 'editor')).toBe(false)
    expect(isBuiltinPageVisible([adminOff], adminPage, 'admin')).toBe(false)
    expect(isBuiltinPageVisible([adminOff], sharedPage, 'viewer')).toBe(false)
    expect(isBuiltinPageVisible([], sharedPage, 'admin')).toBe(false)
    expect(isBuiltinPageVisible(null, sharedPage, 'admin')).toBe(false)
    expect(isBuiltinPageVisible([adminOn], sharedPage, 'viewer')).toBe(true)
    expect(builtinPageAllowedForRole(undefined, 'viewer')).toBe(true)
    expect(builtinPageAllowedForRole(['admin', 'editor'], 'editor')).toBe(true)
    expect(builtinPageAllowedForRole(['admin'], 'operator')).toBe(false)
  })

  it('路径规范化/精确匹配/路由转换（忽略尾斜杠，保留业务路径 /system 等）', () => {
    expect(normalizePagePath('/system')).toBe('/system')
    expect(normalizePagePath('system')).toBe('/system')
    expect(normalizePagePath('/system/')).toBe('/system')
    expect(normalizePagePath('/')).toBe('/')
    const pages = [{ path: '/system', label: '系统' }, { path: '/jobs/editor', label: '编辑器' }]
    expect(matchBuiltinPageByPath(pages, '/system')?.label).toBe('系统')
    expect(matchBuiltinPageByPath(pages, '/system/')?.label).toBe('系统')
    expect(matchBuiltinPageByPath(pages, '/jobs/editor/')?.label).toBe('编辑器')
    expect(matchBuiltinPageByPath(pages, '/system/users')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/plugins')).toBeUndefined()
    expect(routePathFromPagePath('/system')).toBe('system')
    expect(routePathFromPagePath('/jobs/editor')).toBe('jobs/editor')
    expect(routePathFromPagePath('/')).toBe('')
  })

  it('统一导航排序按 order 升序（内置系统页在静态插件 40 之后、外部 iframe 页 1000+ 之前）', () => {
    const items = [
      { key: 'ext', order: 1000 },
      { key: 'runs', order: 20 },
      { key: 'system', order: 50 },
      { key: 'jobs', order: 10 },
      { key: 'plugins', order: 40 },
      { key: 'catalog', order: 30 },
    ]
    expect(sortNavItems(items).map((i) => i.key)).toEqual(['jobs', 'runs', 'catalog', 'plugins', 'system', 'ext'])
    // 相同 order 保持传入相对顺序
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

  it('invalidate 清空缓存并通知订阅者（启停 admin 后导航/守卫刷新）；丢弃进行中的旧请求；取消订阅后不再通知', async () => {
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

function builtinState(enabledShortIds: string[]): PluginInfo[] {
  const defs: Array<{ id: string; canDisable: boolean }> = [
    { id: 'general', canDisable: false },
    { id: 'nodes', canDisable: false },
    { id: 'assets', canDisable: true },
    { id: 'jobs', canDisable: true },
    { id: 'runs', canDisable: true },
    { id: 'scheduler', canDisable: true },
    { id: 'catalog', canDisable: true },
    { id: 'plugins', canDisable: false },
    { id: 'admin', canDisable: true },
  ]
  return defs.map(({ id, canDisable }) => {
    const enabled = enabledShortIds.includes(id)
    return plugin(`@epscheduler/plugin-${id}`, {
      builtin: true,
      canDisable,
      enabled,
      status: enabled ? 'active' : 'disabled',
    })
  })
}

const ALL_BUILTINS_ON = ['general', 'nodes', 'assets', 'jobs', 'runs', 'scheduler', 'catalog', 'plugins', 'admin']

describe('内置 Web 插件注册表：jobs/runs/catalog/assets/plugins/admin 细分插件页（实际注册表）', () => {
  it('注册 jobs/runs/catalog/assets/plugins/admin 六个内置 Web 插件（workspace 已移除），各页归属正确', () => {
    expect(
      BUILTIN_WEB_PLUGINS.map((p) => ({ pluginId: p.pluginId, displayName: p.displayName, canDisable: p.canDisable })),
    ).toEqual([
      { pluginId: 'jobs', displayName: '作业管理', canDisable: true },
      { pluginId: 'runs', displayName: '运行与历史', canDisable: true },
      { pluginId: 'catalog', displayName: '节点目录', canDisable: true },
      { pluginId: 'assets', displayName: '代码资源', canDisable: true },
      { pluginId: 'plugins', displayName: '插件管理', canDisable: false },
      { pluginId: 'admin', displayName: '系统管理', canDisable: true },
    ])
    expect(BUILTIN_WEB_PLUGINS.some((p) => p.pluginId === 'workspace')).toBe(false)
    const pagesByPlugin = Object.fromEntries(
      BUILTIN_WEB_PLUGINS.map((p) => [p.pluginId, p.pages.map((page) => page.id)]),
    )
    expect(pagesByPlugin).toEqual({
      jobs: ['jobs', 'job-editor'],
      runs: ['runs', 'run-detail', 'backfill', 'alerts'],
      catalog: ['catalog'],
      assets: ['files'],
      plugins: ['plugins'],
      admin: ['system'],
    })
    const filesPage = findRegisteredBuiltinPage('assets', 'files')!
    expect(filesPage).toMatchObject({ canDisable: true, pluginDisplayName: '代码资源' })
    expect(filesPage.page).toMatchObject({ label: '文件管理', title: '文件管理', path: '/files', testId: 'nav-files', order: 35 })
    expect(filesPage.page.roles).toBeUndefined()
    expect(filesPage.page.nav).not.toBe(false)
    const pluginsPage = findRegisteredBuiltinPage('plugins', 'plugins')!
    expect(pluginsPage).toMatchObject({ canDisable: false, pluginDisplayName: '插件管理' })
    expect(pluginsPage.page.roles).toEqual(['admin'])
    expect(pluginsPage.page.path).toBe('/plugins')
    expect(pluginsPage.page.testId).toBe('nav-plugins')
    const adminPage = findRegisteredBuiltinPage('admin', 'system')!
    expect(adminPage).toMatchObject({ canDisable: true, pluginDisplayName: '系统管理' })
    // 设置页对所有已登录角色开放（roles 省略）；系统分区仍由 SystemPage 内部仅对 admin 渲染
    expect(adminPage.page.roles).toBeUndefined()
    expect(findRegisteredBuiltinPage('workspace', 'jobs')).toBeUndefined()
    expect(findRegisteredBuiltinPage('jobs', 'system')).toBeUndefined()
  })

  it('导航页保留 label/testid/顺序：作业/运行历史/节点目录/文件管理/插件/设置（nav-settings）；编辑器与运行详情不出现在导航', () => {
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
      { pluginId: 'runs', id: 'backfill', label: '批量运行', to: '/batch-runs', testId: 'nav-backfill', order: 22, roles: undefined },
      { pluginId: 'runs', id: 'alerts', label: '告警中心', to: '/alerts', testId: 'nav-alerts', order: 24, roles: undefined },
      { pluginId: 'catalog', id: 'catalog', label: '节点目录', to: '/catalog', testId: 'nav-catalog', order: 30, roles: undefined },
      { pluginId: 'assets', id: 'files', label: '文件管理', to: '/files', testId: 'nav-files', order: 35, roles: undefined },
      { pluginId: 'plugins', id: 'plugins', label: '插件', to: '/plugins', testId: 'nav-plugins', order: 40, roles: ['admin'] },
      { pluginId: 'admin', id: 'system', label: '设置', to: '/settings', testId: 'nav-settings', order: 50, roles: undefined },
    ])
    const hiddenNav = registeredBuiltinPages().filter(({ page }) => page.nav === false)
    expect(hiddenNav.map(({ pluginId, page }) => `${pluginId}/${page.id}`)).toEqual(['jobs/job-editor', 'runs/run-detail'])
  })

  it('App.tsx 路由表由注册表生成：作业/编辑器（/jobs/new 与 /jobs/:code 共用）/运行历史/运行详情/节点目录/插件/设置（/settings；旧 /system 由 App 重定向）', () => {
    expect(builtinRouteEntries().map((e) => `${e.pluginId}/${e.pageId}:${e.path}`)).toEqual([
      'jobs/jobs:jobs',
      'jobs/job-editor:jobs/:code',
      'runs/runs:runs',
      'runs/run-detail:runs/:jobCode/:runSeq',
      'runs/backfill:batch-runs',
      'runs/alerts:alerts',
      'catalog/catalog:catalog',
      'assets/files:files',
      'plugins/plugins:plugins',
      'admin/system:settings',
    ])
  })

  it('路由模式匹配：/jobs/new 命中编辑器、/runs/:jobCode/:runSeq 命中运行详情、/ext 不命中；面包屑章节名正确', () => {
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
    expect(matchBuiltinPageByPath(pages, '/batch-runs')?.id).toBe('backfill')
    expect(matchBuiltinPageByPath(pages, '/batch-runs')?.label).toBe('批量运行')
    expect(matchBuiltinPageByPath(pages, '/backfill')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/catalog')?.id).toBe('catalog')
    expect(matchBuiltinPageByPath(pages, '/files')?.id).toBe('files')
    expect(matchBuiltinPageByPath(pages, '/files/')?.id).toBe('files')
    expect(matchBuiltinPageByPath(pages, '/files/extra')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/plugins')?.id).toBe('plugins')
    expect(matchBuiltinPageByPath(pages, '/settings')?.id).toBe('system')
    expect(matchBuiltinPageByPath(pages, '/system')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/ext/demo-accounts/accounts')).toBeUndefined()
    expect(matchBuiltinPageByPath(pages, '/jobs/new')?.label).toBe('作业')
    expect(matchBuiltinPageByPath(pages, '/runs/a/1')?.label).toBe('运行历史')
  })

  it('角色/启用状态过滤：各页只受所属内置插件状态控制；非 admin 不可见 plugins；设置页对所有已登录角色开放', () => {
    const pages = registeredBuiltinPages()
    const entry = (pluginId: string, pageId: string) => pages.find((e) => e.pluginId === pluginId && e.page.id === pageId)!
    const jobs = entry('jobs', 'jobs')
    const jobsEditor = entry('jobs', 'job-editor')
    const runs = entry('runs', 'runs')
    const catalog = entry('catalog', 'catalog')
    const plugins = entry('plugins', 'plugins')
    const system = entry('admin', 'system')
    const all = builtinState(ALL_BUILTINS_ON)
    for (const role of ['viewer', 'operator', 'editor', 'admin'] as const) {
      expect(isBuiltinPageAvailable(all, jobs, jobs.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, runs, runs.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, catalog, catalog.page, role)).toBe(true)
      expect(isBuiltinPageAvailable(all, jobsEditor, jobsEditor.page, role)).toBe(true)
    }
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'editor')).toBe(false)
    expect(isBuiltinPageAvailable(all, plugins, plugins.page, 'admin')).toBe(true)
    expect(isBuiltinPageAvailable(all, system, system.page, 'admin')).toBe(true)
    expect(isBuiltinPageAvailable(all, system, system.page, 'operator')).toBe(true)
    expect(isBuiltinPageAvailable(all, system, system.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(all, system, system.page, 'editor')).toBe(true)
    // 目录已读取：严格按所属内置插件启用状态（jobs 停用 → 作业列表与编辑器都不可用）
    const noJobs = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'))
    expect(isBuiltinPageAvailable(noJobs, jobs, jobs.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noJobs, jobsEditor, jobsEditor.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(noJobs, runs, runs.page, 'viewer')).toBe(true)
    const noSystem = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'admin'))
    expect(isBuiltinPageAvailable(noSystem, system, system.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable(noSystem, jobs, jobs.page, 'admin')).toBe(true)
    // 目录为空：全部不可用（通用守卫）
    expect(isBuiltinPageAvailable([], jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable([], system, system.page, 'admin')).toBe(false)
  })

  it('第一个可用页面兜底（按 order）：jobs 停用→runs；jobs+runs 停用→catalog；admin 停用系统→jobs；全停用→viewer 无可用、admin 落到 plugins', () => {
    const pages = registeredBuiltinPages()
    const all = builtinState(ALL_BUILTINS_ON)
    expect(firstAvailableBuiltinPage(pages, all, 'admin')?.page.path).toBe('/jobs')
    expect(firstAvailableBuiltinPage(pages, all, 'viewer')?.page.path).toBe('/jobs')
    expect(availableBuiltinPages(pages, all, 'admin').map((e) => e.page.id)).toEqual(['jobs', 'runs', 'backfill', 'alerts', 'catalog', 'files', 'plugins', 'system'])
    expect(availableBuiltinPages(pages, all, 'viewer').map((e) => e.page.id)).toEqual(['jobs', 'runs', 'backfill', 'alerts', 'catalog', 'files', 'system'])
    const noJobs = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'))
    expect(firstAvailableBuiltinPage(pages, noJobs, 'admin')?.page.path).toBe('/runs')
    expect(firstAvailableBuiltinPage(pages, noJobs, 'viewer')?.page.path).toBe('/runs')
    const noJobsRuns = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'jobs' && id !== 'runs'))
    expect(firstAvailableBuiltinPage(pages, noJobsRuns, 'admin')?.page.path).toBe('/catalog')
    const onlyCatalogOff = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'catalog'))
    expect(firstAvailableBuiltinPage(pages, onlyCatalogOff, 'viewer')?.page.path).toBe('/jobs')
    const noSystem = builtinState(ALL_BUILTINS_ON.filter((id) => id !== 'admin'))
    expect(firstAvailableBuiltinPage(pages, noSystem, 'admin')?.page.path).toBe('/jobs')
    const noWorkspacePages = builtinState(['general', 'nodes', 'assets', 'scheduler', 'plugins', 'admin'])
    // assets 插件新增 /files（order 35）：业务页全停用时 admin/viewer 都优先落到文件管理（可管理自己的文件）
    expect(firstAvailableBuiltinPage(pages, noWorkspacePages, 'admin')?.page.path).toBe('/files')
    expect(firstAvailableBuiltinPage(pages, noWorkspacePages, 'viewer')?.page.path).toBe('/files')
    expect(availableBuiltinPages(pages, noWorkspacePages, 'admin').map((e) => e.page.id)).toEqual(['files', 'plugins', 'system'])
    expect(availableBuiltinPages(pages, noWorkspacePages, 'viewer').map((e) => e.page.id)).toEqual(['files', 'system'])
    // 全部可停用插件关闭（包括 assets）：没有任何内置页面可用
    const allOff = builtinState(['general', 'nodes', 'scheduler'])
    expect(firstAvailableBuiltinPage(pages, allOff, 'admin')).toBeUndefined()
    expect(firstAvailableBuiltinPage(pages, allOff, 'viewer')).toBeUndefined()
    // 目录未加载（null）时仅不可停用页回退可用：admin 可用 plugins（canDisable:false），viewer 无
    expect(firstAvailableBuiltinPage(pages, null, 'admin')?.page.path).toBe('/plugins')
    expect(firstAvailableBuiltinPage(pages, null, 'viewer')).toBeUndefined()
  })
})

describe('内置 Web 页组件级门控（web:<pageId>）', () => {
  const pages = registeredBuiltinPages()
  const entry = (pluginId: string, pageId: string) => pages.find((e) => e.pluginId === pluginId && e.page.id === pageId)!
  const withComponents = (enabledShortIds: string[], componentOverrides: Record<string, Record<string, boolean>>) =>
    builtinState(enabledShortIds).map((p) => {
      const short = deriveBuiltinPluginId(p.name)
      const overrides = componentOverrides[short] ?? {}
      const base = p.components ?? []
      // 用注册表页面 id 构造对应 web 组件，按 overrides 设置 enabled
      const pluginPages = pages.filter((e) => e.pluginId === short).map((e) => e.page.id)
      const webComponents = pluginPages.map((pageId) => ({
        id: `web:${pageId}`,
        type: 'web' as const,
        label: pageId,
        enabled: overrides[`web:${pageId}`] ?? true,
        canDisable: true,
      }))
      return { ...p, components: [...base, ...webComponents] }
    })

  it('注册表页 id 对应的组件 id 为 web:<pageId>（jobs 两页、runs 两页、catalog/assets/plugins/system 各一页）', () => {
    expect(pages.filter((e) => e.page.nav !== false || e.page.id).map((e) => builtinPageComponentId(e.page))).toEqual([
      'web:jobs',
      'web:job-editor',
      'web:runs',
      'web:run-detail',
      'web:backfill',
      'web:alerts',
      'web:catalog',
      'web:files',
      'web:plugins',
      'web:system',
    ])
    expect(builtinPageComponentId({ id: 'jobs' })).toBe('web:jobs')
    expect(builtinPageComponentId({})).toBeUndefined()
  })

  it('禁用 web:jobs 只隐藏作业列表；web:job-editor 独立可用（反之亦然）', () => {
    const jobs = entry('jobs', 'jobs')
    const editor = entry('jobs', 'job-editor')
    const all = builtinState(ALL_BUILTINS_ON)
    const jobsPageOff = withComponents(ALL_BUILTINS_ON, { jobs: { 'web:jobs': false } })
    expect(isBuiltinPageAvailable(jobsPageOff, jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPageOff, jobs, jobs.page, 'viewer')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPageOff, editor, editor.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(jobsPageOff, editor, editor.page, 'admin')).toBe(true)
    expect(firstAvailableBuiltinPage(pages, jobsPageOff, 'admin')?.page.path).toBe('/runs')
    expect(firstAvailableBuiltinPage(pages, jobsPageOff, 'viewer')?.page.path).toBe('/runs')
    // 仅禁用编辑器组件：作业列表/导航仍可用，编辑器页不可用
    const editorOff = withComponents(ALL_BUILTINS_ON, { jobs: { 'web:job-editor': false } })
    expect(isBuiltinPageAvailable(editorOff, jobs, jobs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(editorOff, editor, editor.page, 'viewer')).toBe(false)
    expect(firstAvailableBuiltinPage(pages, editorOff, 'viewer')?.page.path).toBe('/jobs')
    // 父插件停用优先于组件：即使组件 enabled，插件停用后页面仍不可用
    const jobsPluginOff = withComponents(ALL_BUILTINS_ON.filter((id) => id !== 'jobs'), {})
    expect(isBuiltinPageAvailable(jobsPluginOff, jobs, jobs.page, 'admin')).toBe(false)
    expect(isBuiltinPageAvailable(jobsPluginOff, editor, editor.page, 'admin')).toBe(false)
    // 组件列表里没有该组件（或旧响应无 components）→ 按可用兼容
    const missingComponent = all.map((p) =>
      p.name === '@epscheduler/plugin-jobs'
        ? { ...p, components: [{ id: 'web:other', type: 'web' as const, label: '其他', enabled: false, canDisable: true }] }
        : p,
    )
    expect(isBuiltinPageAvailable(missingComponent, jobs, jobs.page, 'viewer')).toBe(true)
    expect(isBuiltinPageAvailable(missingComponent, editor, editor.page, 'viewer')).toBe(true)
    const noComponentsField = all.map((p) =>
      p.name === '@epscheduler/plugin-jobs'
        ? ({ ...p, components: undefined } as unknown as PluginInfo)
        : p,
    )
    expect(isBuiltinPageAvailable(noComponentsField, jobs, jobs.page, 'viewer')).toBe(true)
  })

  it('按组件过滤的落地兜底：web:jobs/web:runs/web:catalog 依次禁用 → 落到文件管理（assets/web:files）；web:system 禁用后从导航/兜底消失', () => {
    const componentOff = (off: string[]) =>
      withComponents(ALL_BUILTINS_ON, {
        jobs: { 'web:jobs': !off.includes('web:jobs') },
        runs: {
          'web:runs': !off.includes('web:runs'),
          'web:backfill': !off.includes('web:runs'),
          'web:alerts': !off.includes('web:runs'),
        },
        catalog: { 'web:catalog': !off.includes('web:catalog') },
        admin: { 'web:system': !off.includes('web:system') },
      })
    const noJobs = componentOff(['web:jobs'])
    expect(availableBuiltinPages(pages, noJobs, 'admin').map((e) => e.page.id)).toEqual([
      'runs',
      'backfill',
      'alerts',
      'catalog',
      'files',
      'plugins',
      'system',
    ])
    const noJobsRuns = componentOff(['web:jobs', 'web:runs'])
    expect(firstAvailableBuiltinPage(pages, noJobsRuns, 'admin')?.page.path).toBe('/catalog')
    expect(firstAvailableBuiltinPage(pages, noJobsRuns, 'viewer')?.page.path).toBe('/catalog')
    const noWorkspace = componentOff(['web:jobs', 'web:runs', 'web:catalog'])
    expect(availableBuiltinPages(pages, noWorkspace, 'admin').map((e) => e.page.id)).toEqual(['files', 'plugins', 'system'])
    expect(firstAvailableBuiltinPage(pages, noWorkspace, 'admin')?.page.path).toBe('/files')
    expect(firstAvailableBuiltinPage(pages, noWorkspace, 'viewer')?.page.path).toBe('/files')
    expect(availableBuiltinPages(pages, noWorkspace, 'viewer').map((e) => e.page.id)).toEqual(['files', 'system'])
    const noSystem = componentOff(['web:system'])
    const system = entry('admin', 'system')
    expect(isBuiltinPageAvailable(noSystem, system, system.page, 'admin')).toBe(false)
    expect(availableBuiltinPages(pages, noSystem, 'admin').map((e) => e.page.id)).toEqual([
      'jobs',
      'runs',
      'backfill',
      'alerts',
      'catalog',
      'files',
      'plugins',
    ])
    // viewer 不可访问 plugins，但可访问文件管理与设置页：web:jobs 关闭时剩 runs/catalog/files/system
    expect(availableBuiltinPages(pages, noJobs, 'viewer').map((e) => e.page.id)).toEqual(['runs', 'backfill', 'alerts', 'catalog', 'files', 'system'])
  })
})
