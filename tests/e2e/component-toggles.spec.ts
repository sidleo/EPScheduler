/**
 * 组件级开关 + 插件页内置/第三方分组 E2E（task-71/72/73）。
 * 使用共享 E2E server（更新后恢复所有内置插件/组件与清理外部 fixture）。
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiLogin, bearer, confirmModal, expandBuiltinPlugins, inputFor, safeId, uiLogin } from './helpers.ts'
import { ApiClient } from '../helpers/client.ts'
import { buildExtensionFixture, installExtensionFixture, type ExtensionFixture } from '../helpers/extension-fixtures.ts'

const BASE_URL = process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.EPS_E2E_PORT ?? '4180'}`
const BUILTIN_ORDER = [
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
] as const

async function adminClient(): Promise<ApiClient> {
  const client = new ApiClient(BASE_URL)
  await client.loginAdmin('cookie')
  return client
}

/** 恢复所有内置启用 + 可停用组件启用 + 清理测试外部 fixture（保证用例独立可重跑）。 */
async function restoreAll(request: APIRequestContext, token: string): Promise<void> {
  // 清理外部测试插件（demo/替换 jobs）
  for (const ext of ['@fixture/plugin-demo', '@fixture/plugin-jobs']) {
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    if (listRes.status() === 200) {
      const entry = (await listRes.json()).items.find((p: any) => p.name === ext)
      if (entry) {
        if (entry.enabled) await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: ext } })
        await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: ext } })
      }
    }
  }
  // 先恢复内置插件启用（依赖顺序）
  for (const name of [
    '@epscheduler/plugin-nodes',
    '@epscheduler/plugin-assets',
    '@epscheduler/plugin-jobs',
    '@epscheduler/plugin-runs',
    '@epscheduler/plugin-backfill',
    '@epscheduler/plugin-alerts',
    '@epscheduler/plugin-scheduler',
    '@epscheduler/plugin-catalog',
    '@epscheduler/plugin-admin',
  ]) {
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    const entry = (await listRes.json()).items.find((p: any) => p.name === name)
    if (entry && !entry.enabled) await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
  }
  // 再恢复所有可停用组件
  for (const name of BUILTIN_ORDER) {
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    const entry = (await listRes.json()).items.find((p: any) => p.name === name)
    for (const c of entry?.components ?? []) {
      if (c.canDisable && !c.enabled) {
        await request.post('/api/plugins/components/enable', { headers: bearer(token), data: { name, component: c.id } })
      }
    }
  }
}

async function waitDrawer(page: Page): Promise<void> {
  await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible({ timeout: 10_000 })
}

async function closeDrawer(page: Page): Promise<void> {
  await page.locator('.ant-drawer-close').last().click()
  await expect(page.getByTestId('plugin-detail-drawer')).toHaveCount(0)
}

async function openDetail(page: Page, pluginName: string): Promise<void> {
  await page.goto('/plugins')
  await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
  if (pluginName.startsWith('@epscheduler/plugin-')) await expandBuiltinPlugins(page)
  await page.getByTestId(`plugin-detail-${safeId(pluginName)}`).click()
  await waitDrawer(page)
}

async function toggleComponent(page: Page, pluginName: string, componentId: string, enabled: boolean): Promise<void> {
  const id = safeId(pluginName)
  const switchLoc = page.getByTestId(`plugin-component-toggle-${id}-${safeId(componentId)}`)
  await expect(switchLoc).toBeVisible({ timeout: 10_000 })
  await expect(switchLoc).toBeEnabled()
  const resp = page.waitForResponse((r) => r.url().includes(`/api/plugins/components/${enabled ? 'enable' : 'disable'}`) && r.request().method() === 'POST')
  await switchLoc.click()
  const res = await resp
  expect(res.status(), await res.text()).toBe(200)
  await expect(switchLoc).toHaveAttribute('aria-checked', String(enabled), { timeout: 10_000 })
}

async function expectNoOverflow(page: Page, label: string): Promise<void> {
  const m = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    win: window.innerWidth,
  }))
  expect(m.doc, `${label} 宿主无横向溢出`).toBeLessThanOrEqual(m.win + 1)
  expect(m.body, `${label} 宿主 body 无横向溢出`).toBeLessThanOrEqual(m.win + 1)
}

test.describe('插件页分组 + 组件级开关（内置/第三方/Web 页门控）', () => {
  test('分组：内置 12 / 第三方空态；详情组件开关（web:jobs → nav 消失 + /jobs 兜底 /runs、web:job-editor 独立、api:jobs 404、admin 仅 api:users/api:audits 且 web:system 已移除、设置归属不可停用的 settings 插件、web:plugins 只读、父插件停用开关 disabled）；1440/1024/819 无横溢、console/page error 0', async ({ page, request }) => {
    const token = await apiLogin(request)
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    await restoreAll(request, token)
    try {
      await uiLogin(page)
      await page.goto('/plugins')
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      // 分组结构/概览/第三方空态
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      const builtinGroup = page.getByTestId('plugin-group-builtin')
      const builtinToggle = page.getByTestId('plugin-builtin-toggle')
      await expect(builtinGroup).toBeVisible()
      // 单一内置折叠组，默认折叠；无旧子分组、无第三方分组标题/空态
      await expect(builtinToggle).toBeVisible()
      await expect(builtinToggle).toContainText('内置插件')
      await expect(builtinToggle).toContainText('12 个')
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByTestId('plugin-builtin-content')).toHaveCount(0)
      for (const oldSub of ['节点与资源', '作业与运行', '系统管理']) {
        await expect(page.getByTestId(`plugin-builtin-group-${oldSub}`)).toHaveCount(0)
      }
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-group-third-party-empty')).toHaveCount(0)
      await expect(page.getByText('第三方插件', { exact: true })).toHaveCount(0)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)
      await expandBuiltinPlugins(page)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(12)
      const thirdEmpty = page.getByTestId('plugin-third-party-empty')
      await expect(thirdEmpty).toBeVisible()
      await expect(thirdEmpty).toContainText('还没有安装其他插件')
      await expect(thirdEmpty).toContainText('安装后会显示在这里。')
      // 行/详情 testid 保持：
      await expect(page.getByTestId('plugin-card-epscheduler-plugin-jobs')).toBeVisible()
      await expect(page.getByTestId('plugin-card-epscheduler-plugin-admin')).toBeVisible()

      // jobs 详情：5 组件（在线编辑器/作业列表/接口 jobs/transfer/webhooks）
      const jobsName = '@epscheduler/plugin-jobs'
      const jobsId = safeId(jobsName)
      await openDetail(page, jobsName)
      await expect(page.getByTestId('plugin-components')).toBeVisible()
      for (const cid of ['web:job-editor', 'web:jobs', 'api:jobs', 'api:transfer', 'api:webhooks']) {
        await expect(page.getByTestId(`plugin-component-${cid}`), `组件行 ${cid}`).toBeVisible()
      }
      await expect(page.getByTestId('plugin-component-web:jobs')).toContainText('作业列表')
      await expect(page.getByTestId('plugin-component-web:jobs')).toContainText('页面')
      await expect(page.getByTestId('plugin-component-api:jobs')).toContainText('API jobs')
      await expect(page.getByTestId('plugin-component-api:jobs')).toContainText('接口')
      // 组件 requires 展示（仅 requires 非空行渲染；label 解析为组件 label）
      await expect(page.getByTestId('plugin-component-requires-web:jobs')).toHaveText('依赖：API jobs')
      await expect(page.getByTestId('plugin-component-requires-web:job-editor')).toHaveText('依赖：API assets、API catalog、API jobs')
      await expect(page.getByTestId('plugin-component-requires-api:jobs')).toHaveCount(0)
      await expect(page.getByTestId('plugin-component-requires-web:job-editor')).toBeVisible()
      const toggleJobs = page.getByTestId(`plugin-component-toggle-${jobsId}-${safeId('web:jobs')}`)
      await expect(toggleJobs).toHaveAttribute('aria-checked', 'true')

      // 禁用 web:jobs → 200；toast；nav-jobs 即时消失（抽屉保持开）；/jobs 与 / 兜底 /runs
      const disJobsResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/disable') && r.request().method() === 'POST')
      await toggleJobs.click()
      expect((await disJobsResp).status()).toBe(200)
      await expect(toggleJobs).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 })
      await expect(page.locator('.ant-message').last()).toContainText('已停用组件「作业列表」')
      await expect(page.getByTestId('nav-jobs')).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()
      await closeDrawer(page)
      await page.goto('/jobs')
      await expect(page).toHaveURL(/\/runs$/, { timeout: 10_000 })
      await expect(page.getByTestId('runs-table')).toBeVisible({ timeout: 10_000 })
      await page.goto('/')
      await expect(page).toHaveURL(/\/runs$/, { timeout: 10_000 })
      // 启用恢复 web:jobs → nav-jobs 回来、/jobs 正常
      await openDetail(page, jobsName)
      await toggleComponent(page, jobsName, 'web:jobs', true)
      await expect(page.locator('.ant-message').last()).toContainText('已启用组件「作业列表」')
      await closeDrawer(page)
      await expect(page.getByTestId('nav-jobs')).toBeVisible({ timeout: 10_000 })
      await page.goto('/jobs')
      await expect(page.getByTestId('jobs-table')).toBeVisible({ timeout: 10_000 })

      // web:job-editor 独立：禁用后 nav-jobs 仍在、/jobs 列表可用、/jobs/new 兜底 /jobs；启用后 editor-canvas 恢复
      await openDetail(page, jobsName)
      await toggleComponent(page, jobsName, 'web:job-editor', false)
      await closeDrawer(page)
      await expect(page.getByTestId('nav-jobs')).toBeVisible()
      await page.goto('/jobs/new')
      await expect(page).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      await expect(page.getByTestId('jobs-table')).toBeVisible()
      await openDetail(page, jobsName)
      await toggleComponent(page, jobsName, 'web:job-editor', true)
      await closeDrawer(page)
      await page.goto('/jobs/new')
      await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })

      // api:jobs 依赖链：直接停用被 web:job-editor / web:jobs 依赖 → 409（toast 显示 dependents 详情，开关保持启用）
      await openDetail(page, jobsName)
      const toggleApiJobs = page.getByTestId(`plugin-component-toggle-${jobsId}-${safeId('api:jobs')}`)
      const blockedApiResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/disable') && r.request().method() === 'POST')
      await toggleApiJobs.click()
      expect((await blockedApiResp).status()).toBe(409)
      const blockedApiMsg = page.locator('.ant-message').last()
      await expect(blockedApiMsg).toContainText('被以下组件依赖')
      await expect(blockedApiMsg).toContainText('@epscheduler/plugin-jobs 的 web:job-editor')
      await expect(blockedApiMsg).toContainText('@epscheduler/plugin-jobs 的 web:jobs')
      await expect(toggleApiJobs).toHaveAttribute('aria-checked', 'true')
      // 先停 web:jobs 与 web:job-editor 才可停 api:jobs；禁用后 /api/jobs 404
      await toggleComponent(page, jobsName, 'web:jobs', false)
      await toggleComponent(page, jobsName, 'web:job-editor', false)
      await toggleComponent(page, jobsName, 'api:jobs', false)
      await closeDrawer(page)
      const jobs404 = await request.get('/api/jobs', { headers: bearer(token) })
      expect(jobs404.status()).toBe(404)
      expect((await jobs404.json()).error.code).toBe('not_found')
      // 反序启用缺依赖：web:job-editor 启用被 409 缺少依赖组件 api:jobs，开关保持 false；按 api:jobs → web:job-editor → web:jobs 恢复
      await openDetail(page, jobsName)
      const toggleEditor = page.getByTestId(`plugin-component-toggle-${jobsId}-${safeId('web:job-editor')}`)
      const missingEditorResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/enable') && r.request().method() === 'POST')
      await toggleEditor.click()
      expect((await missingEditorResp).status()).toBe(409)
      const missingMsg = page.locator('.ant-message').last()
      await expect(missingMsg).toContainText('缺少依赖组件')
      await expect(missingMsg).toContainText('api:jobs')
      await expect(toggleEditor).toHaveAttribute('aria-checked', 'false')
      await expect(toggleEditor).toBeEnabled({ timeout: 10_000 })
      await toggleComponent(page, jobsName, 'api:jobs', true)
      await toggleComponent(page, jobsName, 'web:job-editor', true)
      await toggleComponent(page, jobsName, 'web:jobs', true)
      await closeDrawer(page)
      expect((await request.get('/api/jobs', { headers: bearer(token) })).status()).toBe(200)

      // admin 组件仅剩 api:users/api:audits；web:system 已移除，设置页归不可停用的 settings 插件
      const adminName = '@epscheduler/plugin-admin'
      const adminId = safeId(adminName)
      await openDetail(page, adminName)
      await expect(page.getByTestId('plugin-component-api:users')).toBeVisible()
      await expect(page.getByTestId('plugin-component-api:audits')).toBeVisible()
      await expect(page.getByTestId('plugin-component-web:system')).toHaveCount(0)
      await closeDrawer(page)
      const settingsName = '@epscheduler/plugin-settings'
      const settingsId = safeId(settingsName)
      await openDetail(page, settingsName)
      await expect(page.getByTestId(`plugin-disable-${settingsId}`)).toHaveCount(0)
      await expect(page.getByTestId('plugin-component-web:settings')).toContainText('不可停用')
      await expect(page.getByTestId(`plugin-component-toggle-${settingsId}-${safeId('web:settings')}`)).toBeDisabled()
      await closeDrawer(page)
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await page.goto('/system')
      await expect(page.getByTestId('system-tab-info')).toBeVisible({ timeout: 10_000 })

      // web:plugins 只读：plugins 插件无启停按钮；组件行标注只读且开关 disabled
      const pluginsName = '@epscheduler/plugin-plugins'
      const pluginsId = safeId(pluginsName)
      await openDetail(page, pluginsName)
      await expect(page.getByTestId(`plugin-disable-${pluginsId}`)).toHaveCount(0)
      await expect(page.getByTestId(`plugin-enable-${pluginsId}`)).toHaveCount(0)
      await expect(page.getByTestId('plugin-component-web:plugins')).toBeVisible()
      await expect(page.getByTestId('plugin-component-web:plugins')).toContainText('不可停用')
      await expect(page.getByTestId(`plugin-component-toggle-${pluginsId}-${safeId('web:plugins')}`)).toBeDisabled()
      await closeDrawer(page)

      // 父插件停用：组件开关 disabled + 提示；重新启用恢复
      // 注意：catalog 插件停用被 jobs web:job-editor（requires api:catalog）依赖阻止，需先关闭该组件
      const catalogName = '@epscheduler/plugin-catalog'
      const catalogId = safeId(catalogName)
      await openDetail(page, jobsName)
      await toggleComponent(page, jobsName, 'web:job-editor', false)
      await closeDrawer(page)
      await openDetail(page, catalogName)
      const toggleCatalog = page.getByTestId(`plugin-component-toggle-${catalogId}-${safeId('web:catalog')}`)
      await expect(toggleCatalog).toBeEnabled()
      const disCatalogResp = page.waitForResponse((r) => r.url().includes('/api/plugins/disable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-disable-${catalogId}`).click()
      await confirmModal(page)
      expect((await disCatalogResp).status()).toBe(200)
      const hint = page.getByTestId(`plugin-components-disabled-hint-${catalogId}`)
      await expect(hint).toBeVisible({ timeout: 10_000 })
      await expect(hint).toContainText('插件当前未启用，请先启用插件后再调整组件。')
      await expect(toggleCatalog).toBeDisabled()
      const enCatalogResp = page.waitForResponse((r) => r.url().includes('/api/plugins/enable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-enable-${catalogId}`).click()
      await confirmModal(page)
      expect((await enCatalogResp).status()).toBe(200)
      await expect(toggleCatalog).toBeEnabled({ timeout: 10_000 })
      await expect(hint).toHaveCount(0)
      await closeDrawer(page)
      // 恢复 jobs web:job-editor 组件（catalog 已重新启用）
      await openDetail(page, jobsName)
      await toggleComponent(page, jobsName, 'web:job-editor', true)
      await closeDrawer(page)

      // 响应式 1024/819：分组 + 组件抽屉无横溢
      await page.setViewportSize({ width: 1024, height: 768 })
      await page.goto('/plugins')
      await expect(builtinGroup).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('plugin-third-party-empty')).toBeVisible()
      await expectNoOverflow(page, '1024×768 分组页')
      await expandBuiltinPlugins(page)
      await page.getByTestId(`plugin-detail-${jobsId}`).click()
      await waitDrawer(page)
      await expect(page.getByTestId('plugin-components')).toBeVisible()
      await expectNoOverflow(page, '1024×768 组件抽屉页')
      await closeDrawer(page)
      await page.setViewportSize({ width: 819, height: 614 })
      await page.goto('/plugins')
      await expect(builtinGroup).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('plugin-third-party-empty')).toBeVisible()
      await expectNoOverflow(page, '819×614 分组页')
      await expandBuiltinPlugins(page)
      await page.getByTestId(`plugin-detail-${jobsId}`).click()
      await waitDrawer(page)
      await expect(page.getByTestId('plugin-components')).toBeVisible()
      await expectNoOverflow(page, '819×614 组件抽屉页')
      await closeDrawer(page)
      await page.setViewportSize({ width: 1440, height: 900 })

      expect(pageErrors, '不应有 pageerror').toEqual([])
      // 预期的依赖/占用失败会走 409 响应，浏览器会打印资源加载失败 console；仅排除这类预期 409
      const unexpectedConsoleErrors = consoleErrors.filter(
        (t) => !/Failed to load resource: the server responded with a status of 409 \(Conflict\)/.test(t),
      )
      expect(unexpectedConsoleErrors, '除预期 409 外不应有 console.error').toEqual([])
    } finally {
      await restoreAll(request, token)
    }
  }, 90_000)

  test('节点组件 + 第三方分组：general 只读但节点开关可切（禁用未引用的 node:general.command → 节点目录隐藏、恢复）；安装 fixture 后第三方组显示外部插件并可在详情切 web:home（nav-ext 消失/恢复）、卸载后第三方空态', async ({ page, request }) => {
    const token = await apiLogin(request)
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    await restoreAll(request, token)
    let fixture: ExtensionFixture | undefined
    try {
      await uiLogin(page)
      // 节点目录初始 general.command 可见
      await page.goto('/catalog')
      await expect(inputFor(page, 'catalog-search')).toBeVisible({ timeout: 10_000 })
      await inputFor(page, 'catalog-search').fill('general.command')
      await expect(page.getByTestId('catalog-card-general.command')).toBeVisible({ timeout: 10_000 })

      // general 为插件级只读（无启停按钮），但组件开关可切换；禁用未被任何已发布修订/运行引用的 node:general.command
      const generalName = '@epscheduler/plugin-general'
      const generalId = safeId(generalName)
      await openDetail(page, generalName)
      await expect(page.getByTestId(`plugin-disable-${generalId}`)).toHaveCount(0)
      await expect(page.getByTestId(`plugin-enable-${generalId}`)).toHaveCount(0)
      const toggleNoop = page.getByTestId(`plugin-component-toggle-${generalId}-${safeId('node:general.command')}`)
      await expect(toggleNoop).toBeEnabled()
      await expect(toggleNoop).toHaveAttribute('aria-checked', 'true')
      const disResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/disable') && r.request().method() === 'POST')
      await toggleNoop.click()
      expect((await disResp).status()).toBe(200)
      await expect(toggleNoop).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 })
      await expect(page.locator('.ant-message').last()).toContainText('已停用组件「命令」')
      await closeDrawer(page)
      await page.goto('/catalog')
      await expect(inputFor(page, 'catalog-search')).toBeVisible({ timeout: 10_000 })
      await inputFor(page, 'catalog-search').fill('general.command')
      await expect(page.getByTestId('catalog-card-general.command')).toHaveCount(0)
      // 恢复节点组件
      await openDetail(page, generalName)
      await toggleComponent(page, generalName, 'node:general.command', true)
      await closeDrawer(page)
      await page.goto('/catalog')
      await inputFor(page, 'catalog-search').fill('general.command')
      await expect(page.getByTestId('catalog-card-general.command')).toBeVisible({ timeout: 10_000 })

      // 安装外部 fixture → 第三方分组显示该插件（行/testid 保持）
      fixture = buildExtensionFixture({ packageName: '@fixture/plugin-demo', displayName: '演示扩展插件', release: 'fixture.component.e2e' })
      const ac = await adminClient()
      const installed = await installExtensionFixture(ac, fixture)
      expect([200, 201], JSON.stringify(installed.body)).toContain(installed.status)
      await page.goto('/plugins')
      await expect(page.locator('.section-meta')).toContainText('共 13 个插件（内置 12 个）')
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-third-party-empty')).toHaveCount(0)
      await expect(page.locator('.plugin-third-party-list .plugin-row')).toHaveCount(1)
      const extRow = page.getByTestId(`plugin-card-${safeId('@fixture/plugin-demo')}`)
      await expect(extRow).toBeVisible({ timeout: 10_000 })
      await expect(extRow).toContainText('演示扩展插件')
      await expect(extRow).not.toContainText('内置')
      await expandBuiltinPlugins(page)
      await expect(page.getByTestId('plugin-group-builtin').locator('.plugin-row')).toHaveCount(12)

      // 外部插件详情组件：web:home/web:second/API/CLI；切换 web:home → 关闭抽屉后 nav-ext-demo-home 消失、second 保留；恢复
      await page.getByTestId(`plugin-detail-${safeId('@fixture/plugin-demo')}`).click()
      await waitDrawer(page)
      await expect(page.getByTestId('plugin-component-web:home')).toContainText('演示页')
      await expect(page.getByTestId('plugin-component-web:second')).toBeVisible()
      await toggleComponent(page, '@fixture/plugin-demo', 'web:home', false)
      await closeDrawer(page)
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-demo-home')).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByTestId('nav-ext-demo-second')).toBeVisible()
      await openDetail(page, '@fixture/plugin-demo')
      await toggleComponent(page, '@fixture/plugin-demo', 'web:home', true)
      await closeDrawer(page)
      await expect(page.getByTestId('nav-ext-demo-home')).toBeVisible({ timeout: 10_000 })

      // 停用并卸载 fixture → 第三方空态恢复
      const extName = '@fixture/plugin-demo'
      expect((await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: extName } })).status()).toBe(200)
      expect((await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: extName } })).status()).toBe(204)
      await page.goto('/plugins')
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      const empty = page.getByTestId('plugin-third-party-empty')
      await expect(empty).toBeVisible({ timeout: 10_000 })
      await expect(empty).toContainText('还没有安装其他插件')
      await expect(empty).toContainText('安装后会显示在这里。')
      await expect(page.locator('.plugin-third-party-list .plugin-row')).toHaveCount(0)
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expandBuiltinPlugins(page)
      await expect(page.getByTestId('plugin-group-builtin').locator('.plugin-row')).toHaveCount(12)

      expect(pageErrors, '不应有 pageerror').toEqual([])
      expect(consoleErrors, '不应有 console.error').toEqual([])
    } finally {
      if (fixture) {
        try {
          await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: '@fixture/plugin-demo' } })
        } catch {
          /* ignore */
        }
        try {
          await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: '@fixture/plugin-demo' } })
        } catch {
          /* ignore */
        }
        fixture.cleanup()
      }
      await restoreAll(request, token)
    }
  }, 80_000)
})
