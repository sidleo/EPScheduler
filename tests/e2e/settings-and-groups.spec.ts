/**
 * task-79/80/81/82 E2E：插件页内置分组折叠 + 设置页（/settings、旧 /system 重定向、内置分区、admin 内置分区门控与独立 settings 插件归属）
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiLogin, bearer, expandBuiltinPlugins, safeId, uiLogin, unique } from './helpers.ts'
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

async function restoreAll(request: APIRequestContext, token: string): Promise<void> {
  // 仅清理测试已知的通用外部 fixture 插件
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
  for (const name of BUILTIN_ORDER) {
    if (name === '@epscheduler/plugin-general' || name === '@epscheduler/plugin-nodes' || name === '@epscheduler/plugin-plugins' || name === '@epscheduler/plugin-settings') continue
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    const entry = (await listRes.json()).items.find((p: any) => p.name === name)
    if (entry && !entry.enabled) await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
  }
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

async function noOverflow(page: Page, label: string): Promise<void> {
  const m = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, win: window.innerWidth }))
  expect(m.doc, `${label} 无横向溢出`).toBeLessThanOrEqual(m.win + 1)
  expect(m.body, `${label} body 无横向溢出`).toBeLessThanOrEqual(m.win + 1)
}

test.describe('插件分组折叠 + 设置页 + 插件设置分区', () => {
  test('插件页单一「内置插件」折叠组默认折叠（标题/计数/aria-expanded/content 不在 DOM；无旧子分组与第三方分组）；点击/键盘展开 12 行扁平行、再折叠、刷新重置；第三方行直接平铺可见（无分组标题）、空态为轻量提示', async ({ page, request }) => {
    const token = await apiLogin(request)
    await restoreAll(request, token)
    let fixture: ExtensionFixture | undefined
    try {
      await uiLogin(page)
      await page.goto('/plugins')
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      const builtinGroup = page.getByTestId('plugin-group-builtin')
      const builtinToggle = page.getByTestId('plugin-builtin-toggle')
      await expect(builtinGroup).toBeVisible()
      await expect(builtinToggle, '单一内置插件折叠按钮').toBeVisible()
      await expect(builtinToggle).toContainText('内置插件')
      await expect(builtinToggle).toContainText('12 个')
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(builtinToggle).toHaveAttribute('aria-controls', 'plugin-builtin-content')
      await expect(page.getByTestId('plugin-builtin-content'), '折叠时内置内容不在 DOM').toHaveCount(0)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)
      // 不再有旧子分组（节点与资源/作业与运行/系统管理）与第三方分组标题/空态
      for (const oldSub of ['节点与资源', '作业与运行', '系统管理']) {
        await expect(page.getByTestId(`plugin-builtin-group-${oldSub}`), `旧子分组 ${oldSub} 不应存在`).toHaveCount(0)
        await expect(page.getByTestId(`plugin-builtin-group-content-${oldSub}`)).toHaveCount(0)
      }
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-group-third-party-empty')).toHaveCount(0)
      await expect(page.getByText('第三方插件', { exact: true })).toHaveCount(0)
      // 无第三方插件时的轻量空态（无分组标题）
      const emptyNote = page.getByTestId('plugin-third-party-empty')
      await expect(emptyNote).toBeVisible()
      await expect(emptyNote).toContainText('还没有安装其他插件')
      await expect(emptyNote).toContainText('安装后会显示在这里。')

      // 点击展开单一内置组：12 个内置插件行平铺（无子分组）
      await builtinToggle.click()
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByTestId('plugin-builtin-content')).toBeVisible()
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(12)
      for (const pkg of [
        '@epscheduler/plugin-general', '@epscheduler/plugin-nodes', '@epscheduler/plugin-assets',
        '@epscheduler/plugin-jobs', '@epscheduler/plugin-runs', '@epscheduler/plugin-backfill',
        '@epscheduler/plugin-alerts', '@epscheduler/plugin-scheduler', '@epscheduler/plugin-catalog',
        '@epscheduler/plugin-plugins', '@epscheduler/plugin-settings', '@epscheduler/plugin-admin',
      ]) {
        await expect(page.getByTestId(`plugin-card-${safeId(pkg)}`), `${pkg} 行应可见`).toBeVisible()
      }
      // 组内不存在子分组切换按钮
      await expect(builtinGroup.locator('[data-testid^="plugin-builtin-group-"]')).toHaveCount(0)
      // 再次点击折叠
      await builtinToggle.click()
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)

      // 键盘可操作：Enter 展开，Space 折叠
      await builtinToggle.focus()
      await page.keyboard.press('Enter')
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByTestId('plugin-builtin-content')).toBeVisible()
      await expect(page.getByTestId('plugin-card-epscheduler-plugin-jobs')).toBeVisible()
      await page.keyboard.press('Space')
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)

      // expandBuiltinPlugins helper → 12 行
      await expandBuiltinPlugins(page)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(12)
      // 刷新后恢复折叠（不持久化）
      await page.reload()
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByTestId('plugin-builtin-content')).toHaveCount(0)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)

      // 安装外部 fixture → 第三方平铺行直接可见（无需展开内置组，无第三方分组标题）
      fixture = buildExtensionFixture({ packageName: '@fixture/plugin-demo', displayName: '演示扩展插件', release: 'fixture.settings.groups.e2e' })
      const ac = await adminClient()
      const installed = await installExtensionFixture(ac, fixture)
      expect([200, 201], JSON.stringify(installed.body)).toContain(installed.status)
      await page.reload()
      await expect(page.locator('.section-meta')).toContainText('共 13 个插件（内置 12 个）')
      await expect(page.getByTestId('plugin-builtin-toggle')).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-third-party-empty')).toHaveCount(0)
      const extRow = page.getByTestId(`plugin-card-${safeId('@fixture/plugin-demo')}`)
      await expect(extRow).toBeVisible({ timeout: 10_000 })
      await expect(extRow).toContainText('演示扩展插件')
      await expect(page.locator('.plugin-third-party-list .plugin-row')).toHaveCount(1)
      await expect(page.locator('.plugin-third-party-list')).toHaveAttribute('aria-label', '已安装的插件')
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)
      // 清理 fixture → 轻量空态恢复
      expect((await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: '@fixture/plugin-demo' } })).status()).toBe(200)
      expect((await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: '@fixture/plugin-demo' } })).status()).toBe(204)
      fixture = undefined
      await page.reload()
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      await expect(page.getByTestId('plugin-third-party-empty')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('plugin-third-party-empty')).toContainText('还没有安装其他插件')
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
    } finally {
      if (fixture) fixture.cleanup()
      await restoreAll(request, token)
    }
  }, 70_000)

  test('设置页：nav-settings + /settings；/system 与 /system?tab=users 重定向保留查询；admin 内置 系统概览/用户管理/操作记录 三区与 system-tab-* 可用、键盘切换；viewer 也可见 nav-settings/打开 /settings，但仅插件设置（当前无插件设置→settings-empty「暂无可配置的设置」），无内置分区且不请求管理 API，?tab=users|audit 回退空态；停用 admin 插件 → nav-settings 保留、admin 内置分区消失显示 settings-empty（viewer 同样保留设置页），重新启用恢复；819 无横溢、console/pageerror 0', async ({ page, browser, request }) => {
    const token = await apiLogin(request)
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    await restoreAll(request, token)
    // 创建 viewer 用户用于权限验证
    const viewerName = unique('e2e-settings-v')
    const viewerPass = 'E2E-settings-Viewer-2026!'
    const createdViewer = await request.post('/api/users', {
      headers: bearer(token),
      data: { username: viewerName, displayName: 'E2E 设置只读用户', password: viewerPass, role: 'viewer' },
    })
    expect(createdViewer.status(), await createdViewer.text()).toBe(201)
    const viewerCtx = await browser.newContext({ baseURL: BASE_URL })
    const viewerPage = await viewerCtx.newPage()
    const viewerAdminApiRequests: string[] = []
    viewerPage.on('request', (r) => {
      const path = new URL(r.url()).pathname
      if (/^\/api\/(users|system\/(audits|info|stats)|health)(\/|$)/.test(path)) viewerAdminApiRequests.push(path)
    })
    let disabledSys = false
    try {
      await uiLogin(page)
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-system')).toHaveCount(0)
      await page.getByTestId('nav-settings').click()
      await expect(page).toHaveURL(/\/settings$/)
      await expect(page.getByTestId('system-tab-info')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('system-tab-info')).toHaveAttribute('aria-selected', 'true')
      for (const id of ['system-tab-info', 'system-tab-users', 'system-tab-audit']) {
        await expect(page.getByTestId(id)).toBeVisible()
        await expect(page.getByTestId(id)).toHaveRole('tab')
      }
      // 内置三区切换：用户管理 → 操作记录 → 系统概览
      await page.getByTestId('system-tab-users').click()
      await expect(page.getByTestId('system-tab-users')).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByTestId('user-create')).toBeVisible()
      await page.getByTestId('system-tab-audit').click()
      await expect(page.getByTestId('system-tab-audit')).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('tabpanel', { name: /操作记录/ }).getByRole('table')).toBeVisible({ timeout: 12_000 })
      await page.getByTestId('system-tab-info').click()
      await expect(page.getByTestId('system-tab-info')).toHaveAttribute('aria-selected', 'true')
      // 键盘 ArrowDown 切换 tab（info → users）
      await page.getByTestId('system-tab-info').focus()
      await page.keyboard.press('ArrowDown')
      await expect(page.getByTestId('system-tab-users')).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByTestId('user-create')).toBeVisible()

      // 旧 /system 深链兼容：重定向 /settings 且保留 ?tab=
      await page.goto('/system')
      await expect(page).toHaveURL(/\/settings$/, { timeout: 10_000 })
      await expect(page.getByTestId('system-tab-info')).toBeVisible()
      await page.goto('/system?tab=users')
      await expect(page).toHaveURL(/\/settings\?tab=users$/, { timeout: 10_000 })
      await expect(page.getByTestId('system-tab-users')).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByTestId('user-create')).toBeVisible()

      // viewer：设置页对所有已登录角色开放；无插件设置时只显示 settings-empty，不渲染系统分区/不请求管理 API
      await uiLogin(viewerPage, viewerName, viewerPass)
      await expect(viewerPage.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await expect(viewerPage.getByTestId('nav-jobs')).toBeVisible()
      await viewerPage.goto('/settings')
      await expect(viewerPage).toHaveURL(/\/settings$/)
      await expect(viewerPage.getByTestId('nav-settings')).toBeVisible()
      for (const id of ['system-tab-info', 'system-tab-users', 'system-tab-audit', 'user-create']) {
        await expect(viewerPage.getByTestId(id), `viewer 不应看到 ${id}`).toHaveCount(0)
      }
      const emptyState = viewerPage.getByTestId('settings-empty')
      await expect(emptyState).toBeVisible({ timeout: 10_000 })
      await expect(emptyState).toContainText('暂无可配置的设置')
      await expect(emptyState).toContainText('目前没有可配置的插件设置。')
      // 非 admin 的 ?tab=users|audit 等内置参数回退为（无插件时的）空态；不出现系统分区
      for (const tab of ['users', 'audit']) {
        await viewerPage.goto(`/settings?tab=${tab}`)
        await expect(viewerPage.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
        await expect(viewerPage.getByTestId('system-tab-info')).toHaveCount(0)
        await expect(viewerPage.getByTestId('system-tab-users')).toHaveCount(0)
        await expect(viewerPage.getByTestId('system-tab-audit')).toHaveCount(0)
        await expect(viewerPage.getByTestId('nav-settings')).toBeVisible()
      }
      // 旧 /system?tab=users 对 viewer 也重定向 /settings?tab=users，仍为空态/无管理内容
      await viewerPage.goto('/system?tab=users')
      await expect(viewerPage).toHaveURL(/\/settings\?tab=users$/)
      await expect(viewerPage.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      await expect(viewerPage.getByTestId('system-tab-users')).toHaveCount(0)
      await expect(viewerPage.getByTestId('user-create')).toHaveCount(0)

      // 设置页独立于 admin：停用 admin 插件后 nav-settings 保留，admin 内置分区消失显示空态；恢复后回来
      const disAdmin = await request.post('/api/plugins/disable', {
        headers: bearer(token), data: { name: '@epscheduler/plugin-admin' },
      })
      expect(disAdmin.status(), await disAdmin.text()).toBe(200)
      disabledSys = true
      await page.goto('/settings')
      await expect(page).toHaveURL(/\/settings$/, { timeout: 10_000 })
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('system-tab-info')).toHaveCount(0)
      await expect(page.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      await viewerPage.goto('/settings')
      await expect(viewerPage).toHaveURL(/\/settings$/, { timeout: 10_000 })
      await expect(viewerPage.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await expect(viewerPage.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      expect((await request.post('/api/plugins/enable', {
        headers: bearer(token), data: { name: '@epscheduler/plugin-admin' },
      })).status()).toBe(200)
      disabledSys = false
      await page.goto('/settings')
      await expect(page.getByTestId('system-tab-info')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await viewerPage.goto('/settings')
      await expect(viewerPage.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      await expect(viewerPage.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      expect(viewerAdminApiRequests, '非 admin 不应请求 /api/users、/api/system/audits|info|stats、/api/health 等管理 API').toEqual([])

      // 819 无横溢（设置页）
      await page.setViewportSize({ width: 819, height: 614 })
      await page.goto('/settings')
      await expect(page.getByTestId('system-tab-info')).toBeVisible({ timeout: 10_000 })
      await noOverflow(page, '819×614 设置页')
      await page.setViewportSize({ width: 1440, height: 900 })
      expect(pageErrors, '不应有 pageerror').toEqual([])
      expect(consoleErrors, '不应有 console.error').toEqual([])
    } finally {
      if (disabledSys) {
        try {
          await request.post('/api/plugins/enable', { headers: bearer(token), data: { name: '@epscheduler/plugin-admin' } })
        } catch { /* ignore */ }
      }
      await viewerCtx.close()
      await restoreAll(request, token)
    }
  }, 80_000)
})
