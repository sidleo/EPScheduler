/**
 * 通用插件扩展宿主 E2E（不依赖私有 bundle）：
 * - 无扩展插件时：无 nav-ext-*、/ext/:pluginId/:pageId 重定向 /jobs、旧 /accounts 路由不存在、扩展 API 404；
 * - 安装通用 extension fixture（@fixture/plugin-demo）后：左侧出现插件页面导航，点击进入 iframe 宿主并渲染插件页面（同源 iframe 内脚本可调用插件 API）；
 * - 停用插件后入口/页面消失、资源/API 404；重新启用恢复；卸载清理。
 */
import { expect, test, type Page } from '@playwright/test'
import { apiLogin, bearer, uiLogin } from './helpers.ts'
import { ApiClient } from '../helpers/client.ts'
import { buildExtensionFixture, installExtensionFixture, type ExtensionFixture } from '../helpers/extension-fixtures.ts'

async function adminClient(): Promise<ApiClient> {
  const client = new ApiClient(process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.EPS_E2E_PORT ?? '4180'}`)
  await client.loginAdmin('cookie')
  return client
}

async function iframePage(page: Page, title: string) {
  const frame = page.frameLocator('[data-testid="ext-page-iframe"]')
  await expect(page.getByTestId('ext-page-iframe')).toHaveAttribute('title', title)
  await expect(page.getByTestId('ext-page-iframe-loading')).toHaveCount(0, { timeout: 10_000 })
  return frame
}

test.describe('插件扩展宿主（通用 fixture）', () => {
  test('无插件时无扩展导航/页面；安装 fixture 后 nav-ext-demo-home/second、iframe 页面与 API 可用；停用/启用/卸载清理', async ({ page, request }) => {
    let fixture: ExtensionFixture | undefined
    const token = await apiLogin(request)
    try {
      await uiLogin(page)
      // 基线（共享 E2E server 未安装任何扩展页面）：无扩展导航；旧核心 accounts 路由已移除
      await expect(page.getByTestId('nav-ext-demo-home')).toHaveCount(0)
      await expect(page.getByTestId('nav-accounts')).toHaveCount(0)
      await expect(page.getByTestId('nav-ext-example-accounts')).toHaveCount(0)
      await page.goto('/ext/example/accounts')
      await expect(page).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      await expect(page.getByTestId('ext-page-host')).toHaveCount(0)
      await page.goto('/accounts')
      await expect(page.getByTestId('accounts-page')).toHaveCount(0)
      await expect(page.locator('.state-block__title')).toHaveText('页面不存在', { timeout: 10_000 })
      expect((await request.get('/api/ext/ui', { headers: bearer(token) })).status()).toBe(200)
      expect((await (await request.get('/api/ext/ui', { headers: bearer(token) })).json()).items).toEqual([])
      const noApi = await request.get('/api/ext/api/example/accounts', { headers: bearer(token) })
      expect(noApi.status()).toBe(404)
      expect((await noApi.json()).error.code).toBe('not_found')

      // 安装通用 extension fixture（Web 页面/静态资源/API/CLI）
      fixture = buildExtensionFixture()
      const admin = await adminClient()
      const installed = await installExtensionFixture(admin, fixture)
      expect([200, 201], JSON.stringify(installed.body)).toContain(installed.status)

      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-demo-home')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-ext-demo-home')).toContainText('演示页')
      await expect(page.getByTestId('nav-ext-demo-second')).toContainText('第二页')

      // 点击导航进入 iframe 宿主：页面内容由插件静态 HTML 渲染
      await page.getByTestId('nav-ext-demo-home').click()
      await expect(page).toHaveURL(/\/ext\/demo\/home$/)
      await expect(page.getByTestId('ext-page-host')).toBeVisible()
      await expect(page.getByTestId('ext-page-host')).toHaveAttribute('data-plugin-id', 'demo')
      await expect(page.getByTestId('ext-page-host')).toHaveAttribute('data-page-id', 'home')
      const iframe = page.getByTestId('ext-page-iframe')
      await expect(iframe).toHaveAttribute('title', '演示扩展')
      await expect(iframe).toHaveAttribute('src', '/api/ext/assets/demo/index.html?v=1.0.0')
      await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads')
      const frame = await iframePage(page, '演示扩展')
      await expect(frame.locator('h1')).toContainText('演示扩展页面', { timeout: 10_000 })
      await expect(frame.locator('p[data-testid="demo-marker"]')).toHaveText('demo-extension-home-marker')
      await expect(page.getByTestId('ext-page-iframe-loading')).toHaveCount(0)

      // 直访第二个页面：iframe 内是对应静态资源
      await page.goto('/ext/demo/second')
      await expect(page.getByTestId('ext-page-host')).toHaveAttribute('data-page-id', 'second')
      const frame2 = await iframePage(page, '第二页标题')
      await expect(frame2.locator('p[data-testid="demo-second-marker"]')).toHaveText('demo-extension-second-marker', { timeout: 10_000 })

      // 插件 API 经宿主路由可用（登录态）
      const ping = await request.get('/api/ext/api/demo/ping?from=e2e', { headers: bearer(token) })
      expect(ping.status(), await ping.text()).toBe(200)
      expect(await ping.json()).toMatchObject({ plugin: 'demo', user: 'admin', role: 'admin', query: { from: 'e2e' }, csrf: 'undefined' })
      const asset = await request.get('/api/ext/assets/demo/app.js', { headers: bearer(token) })
      expect(asset.status()).toBe(200)
      expect(asset.headers()['content-type']).toBe('text/javascript; charset=utf-8')
      expect(await asset.text()).toContain('demo-extension-js-marker')

      // 内置 admin 停用不影响外部扩展页面/API：nav-ext 与 iframe 仍可用
      const disAdmin = await admin.post('/api/plugins/disable', { name: '@epscheduler/plugin-admin' })
      expect(disAdmin.status, JSON.stringify(disAdmin.body)).toBe(200)
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-demo-home')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-ext-demo-home')).toContainText('演示页')
      await page.getByTestId('nav-ext-demo-home').click()
      await expect(page).toHaveURL(/\/ext\/demo\/home$/)
      const frameWhileAdminOff = await iframePage(page, '演示扩展')
      await expect(frameWhileAdminOff.locator('p[data-testid="demo-marker"]')).toHaveText('demo-extension-home-marker', { timeout: 10_000 })
      const pingWhileAdminOff = await request.get('/api/ext/api/demo/ping', { headers: bearer(token) })
      expect(pingWhileAdminOff.status(), await pingWhileAdminOff.text()).toBe(200)
      expect((await request.get('/api/plugins', { headers: bearer(token) })).status()).toBe(200)
      const reAdmin = await admin.post('/api/plugins/enable', { name: '@epscheduler/plugin-admin' })
      expect(reAdmin.status, JSON.stringify(reAdmin.body)).toBe(200)

      // 停用插件 → 入口/页面立即消失（刷新后）、iframe 不再可用、API 404
      await admin.post('/api/plugins/disable', { name: fixture.pluginName })
      await page.goto('/jobs')
      await page.reload()
      await expect(page.getByTestId('nav-ext-demo-home')).toHaveCount(0, { timeout: 10_000 })
      await page.goto('/ext/demo/home')
      await expect(page).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      await expect(page.getByTestId('ext-page-host')).toHaveCount(0)
      const downPing = await request.get('/api/ext/api/demo/ping', { headers: bearer(token) })
      expect(downPing.status()).toBe(404)
      expect((await downPing.json()).error.code).toBe('not_found')
      expect((await request.get('/api/ext/assets/demo/index.html', { headers: bearer(token) })).status()).toBe(404)

      // 重新启用 → 入口与 iframe 页面恢复
      await admin.post('/api/plugins/enable', { name: fixture.pluginName })
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-demo-home')).toBeVisible({ timeout: 10_000 })
      await page.getByTestId('nav-ext-demo-home').click()
      await expect(page).toHaveURL(/\/ext\/demo\/home$/)
      await expect(frame.locator('h1')).toContainText('演示扩展页面', { timeout: 10_000 })

      // 停用并卸载 → 入口/页面/API 均清理
      await admin.post('/api/plugins/disable', { name: fixture.pluginName })
      const rm = await admin.post('/api/plugins/remove', { name: fixture.pluginName })
      expect(rm.status).toBe(204)
      await page.reload()
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-demo-home')).toHaveCount(0, { timeout: 10_000 })
      await page.goto('/ext/demo/home')
      await expect(page).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      expect((await request.get('/api/ext/api/demo/ping', { headers: bearer(token) })).status()).toBe(404)
    } finally {
      try {
        const admin = await adminClient()
        await admin.post('/api/plugins/enable', { name: '@epscheduler/plugin-admin' })
      } catch {
        /* ignore */
      }
      if (fixture) {
        try {
          const admin = await adminClient()
          await admin.post('/api/plugins/disable', { name: fixture.pluginName })
        } catch {
          /* ignore */
        }
        try {
          const admin = await adminClient()
          await admin.post('/api/plugins/remove', { name: fixture.pluginName })
        } catch {
          /* ignore */
        }
        fixture.cleanup()
      }
    }
  })
})
