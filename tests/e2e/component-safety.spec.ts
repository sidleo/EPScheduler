/**
 * 组件启停安全 E2E（task-75/76/77）：
 * - 组件 requires 展示 & 依赖错误 toast（component_required_by / component_dependency_unavailable / component_in_use）
 * - UI 依赖链：停 api:jobs 被 web:jobs / web:job-editor 拒绝；先停两者才可停 api:jobs；反序启用缺依赖报错；恢复顺序
 * - 插件级禁用组件依赖错误 toast（catalog 被 jobs web:job-editor 阻止，details.componentDependents）
 * - general 被 published 修订引用的节点停用被拒绝（in_use jobs 摘要）；未引用节点可停/恢复
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiLogin, bearer, confirmModal, createPublishedJobViaApi, expandBuiltinPlugins, makeDraft, safeId, uiLogin } from './helpers.ts'
import { uniqueCode } from '../helpers/fixtures.ts'

const BUILTIN_ORDER = [
  '@epscheduler/plugin-general',
  '@epscheduler/plugin-nodes',
  '@epscheduler/plugin-assets',
  '@epscheduler/plugin-jobs',
  '@epscheduler/plugin-runs',
  '@epscheduler/plugin-scheduler',
  '@epscheduler/plugin-catalog',
  '@epscheduler/plugin-plugins',
  '@epscheduler/plugin-admin',
] as const

async function restoreAll(request: APIRequestContext, token: string): Promise<void> {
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
  for (const name of [
    '@epscheduler/plugin-nodes',
    '@epscheduler/plugin-assets',
    '@epscheduler/plugin-jobs',
    '@epscheduler/plugin-runs',
    '@epscheduler/plugin-scheduler',
    '@epscheduler/plugin-catalog',
    '@epscheduler/plugin-admin',
  ]) {
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    const entry = (await listRes.json()).items.find((p: any) => p.name === name)
    if (entry && !entry.enabled) await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
  }
  for (let round = 0; round < 2; round++) {
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    if (listRes.status() !== 200) return
    const comps: { name: string; id: string }[] = []
    for (const name of BUILTIN_ORDER) {
      const entry = (await listRes.json()).items.find((p: any) => p.name === name)
      for (const c of entry?.components ?? []) {
        if (c.canDisable && !c.enabled) comps.push({ name, id: c.id })
      }
    }
    if (comps.length === 0) return
    comps.sort((a, b) => (a.id.startsWith('api:') ? 0 : 1) - (b.id.startsWith('api:') ? 0 : 1))
    for (const c of comps) {
      await request.post('/api/plugins/components/enable', { headers: bearer(token), data: { name: c.name, component: c.id } })
    }
  }
}

async function openDetail(page: Page, pluginName: string): Promise<void> {
  await page.goto('/plugins')
  await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
  if (pluginName.startsWith('@epscheduler/plugin-')) await expandBuiltinPlugins(page)
  await page.getByTestId(`plugin-detail-${safeId(pluginName)}`).click()
  await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible({ timeout: 10_000 })
}

async function closeDrawer(page: Page): Promise<void> {
  await page.locator('.ant-drawer-close').last().click()
  await expect(page.getByTestId('plugin-detail-drawer')).toHaveCount(0)
}

async function toggleOk(page: Page, pluginName: string, componentId: string, enabled: boolean): Promise<void> {
  const sw = page.getByTestId(`plugin-component-toggle-${safeId(pluginName)}-${safeId(componentId)}`)
  await expect(sw).toBeEnabled()
  const resp = page.waitForResponse((r) => r.url().includes(`/api/plugins/components/${enabled ? 'enable' : 'disable'}`) && r.request().method() === 'POST')
  await sw.click()
  expect((await resp).status(), `组件 ${componentId} ${enabled ? '启用' : '停用'}`).toBe(200)
  await expect(sw).toHaveAttribute('aria-checked', String(enabled), { timeout: 10_000 })
}

async function toggleExpect409(page: Page, pluginName: string, componentId: string, enabled: boolean): Promise<string> {
  const sw = page.getByTestId(`plugin-component-toggle-${safeId(pluginName)}-${safeId(componentId)}`)
  await expect(sw).toBeEnabled()
  const resp = page.waitForResponse((r) => r.url().includes(`/api/plugins/components/${enabled ? 'enable' : 'disable'}`) && r.request().method() === 'POST')
  await sw.click()
  expect((await resp).status(), `组件 ${componentId} 应被依赖/占用拒绝`).toBe(409)
  await expect(sw).toHaveAttribute('aria-checked', String(!enabled), { timeout: 10_000 })
  await expect(sw).toBeEnabled({ timeout: 10_000 })
  return (await page.locator('.ant-message').last().innerText()).trim()
}

test.describe('组件启停安全：requires 展示/依赖错误/插件级组件依赖/节点占用', () => {
  test('组件 requires 展示 + 依赖链 UI：api:jobs 被 web:jobs/web:job-editor 拒绝（toast details）；先停 web 再停 api 成功；反序启用缺依赖报错（toast + 开关保持 false）；按序恢复；插件级停 catalog 被 web:job-editor 阻断 toast', async ({ page, request }) => {
    const token = await apiLogin(request)
    await restoreAll(request, token)
    try {
      await uiLogin(page)
      // ---- jobs 组件 requires 展示 + API 组件依赖链 ----
      const jobsName = '@epscheduler/plugin-jobs'
      const jobsId = safeId(jobsName)
      await openDetail(page, jobsName)
      await expect(page.getByTestId('plugin-component-requires-web:jobs')).toHaveText('依赖：API jobs')
      await expect(page.getByTestId('plugin-component-requires-web:job-editor')).toHaveText('依赖：API assets、API catalog、API jobs')
      await expect(page.getByTestId('plugin-component-requires-api:jobs')).toHaveCount(0)
      const toggleApiJobs = page.getByTestId(`plugin-component-toggle-${jobsId}-${safeId('api:jobs')}`)
      await expect(toggleApiJobs).toHaveAttribute('aria-checked', 'true')
      const blockedResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/disable') && r.request().method() === 'POST')
      await toggleApiJobs.click()
      expect((await blockedResp).status()).toBe(409)
      const blockedMsg = page.locator('.ant-message').last()
      await expect(blockedMsg).toContainText('被以下组件依赖')
      await expect(blockedMsg).toContainText('@epscheduler/plugin-jobs 的 web:job-editor')
      await expect(blockedMsg).toContainText('@epscheduler/plugin-jobs 的 web:jobs')
      await expect(toggleApiJobs).toHaveAttribute('aria-checked', 'true')
      await expect(toggleApiJobs).toBeEnabled({ timeout: 10_000 })
      await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()

      // 先停 web:jobs 与 web:job-editor 才能停 api:jobs
      await toggleOk(page, jobsName, 'web:jobs', false)
      await toggleOk(page, jobsName, 'web:job-editor', false)
      await toggleOk(page, jobsName, 'api:jobs', false)
      await expect(page.locator('.ant-message').last()).toContainText('已停用组件「API jobs」')
      await closeDrawer(page)
      const jobs404 = await request.get('/api/jobs', { headers: bearer(token) })
      expect(jobs404.status()).toBe(404)

      // 反序启用 web:job-editor 缺 api:jobs → 409 toast「缺少依赖组件：api:jobs」，开关保持 false；按序恢复
      await openDetail(page, jobsName)
      const missingMsg = await toggleExpect409(page, jobsName, 'web:job-editor', true)
      expect(missingMsg).toContain('缺少依赖组件')
      expect(missingMsg).toContain('api:jobs')
      await toggleOk(page, jobsName, 'api:jobs', true)
      await toggleOk(page, jobsName, 'web:job-editor', true)
      await toggleOk(page, jobsName, 'web:jobs', true)
      await closeDrawer(page)
      expect((await request.get('/api/jobs', { headers: bearer(token) })).status()).toBe(200)

      // ---- 插件级组件依赖：停 catalog 被 jobs web:job-editor 阻止，toast 显示 componentDependents ----
      const catalogName = '@epscheduler/plugin-catalog'
      const catalogId = safeId(catalogName)
      await openDetail(page, catalogName)
      const disCatalogResp = page.waitForResponse((r) => r.url().includes('/api/plugins/disable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-disable-${catalogId}`).click()
      await confirmModal(page)
      expect((await disCatalogResp).status()).toBe(409)
      const catalogMsg = page.locator('.ant-message').last()
      await expect(catalogMsg).toContainText('被以下组件依赖')
      await expect(catalogMsg).toContainText('@epscheduler/plugin-jobs 的 web:job-editor')
      // 插件仍已启用，抽屉保持打开
      await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()
      await expect(page.getByTestId(`plugin-disable-${catalogId}`)).toBeVisible()
      await expect(page.getByTestId(`plugin-enable-${catalogId}`)).toHaveCount(0)
      await closeDrawer(page)
    } finally {
      await restoreAll(request, token)
    }
  }, 70_000)

  test('节点组件占用保护 UI：general.condition 被 published 修订引用 → 停用被 409 拒绝（toast「节点 general.condition 被作业/运行引用：作业：…」），开关保持启用；未引用 general.command 可停用/恢复', async ({ page, request }) => {
    const token = await apiLogin(request)
    await restoreAll(request, token)
    try {
      // 通过 API 创建并发布引用 general.condition 的作业（让 node:general.condition 处于 in_use）
      const code = uniqueCode('e2e-inuse')
      const draft = makeDraft({
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.condition', title: '条件判断', config: { key: 'x', rules: [] } }], edges: [], hooks: [] },
      })
      await createPublishedJobViaApi(request, token, code, draft)

      await uiLogin(page)
      const generalName = '@epscheduler/plugin-general'
      const generalId = safeId(generalName)
      await openDetail(page, generalName)
      // general 插件级只读，但组件开关可操作
      await expect(page.getByTestId(`plugin-disable-${generalId}`)).toHaveCount(0)
      const toggleCond = page.getByTestId(`plugin-component-toggle-${generalId}-${safeId('node:general.condition')}`)
      await expect(toggleCond).toHaveAttribute('aria-checked', 'true')
      const blockedResp = page.waitForResponse((r) => r.url().includes('/api/plugins/components/disable') && r.request().method() === 'POST')
      await toggleCond.click()
      expect((await blockedResp).status()).toBe(409)
      const msg = page.locator('.ant-message').last()
      await expect(msg).toContainText('被作业/运行引用')
      await expect(msg).toContainText('节点 general.condition')
      await expect(msg).toContainText(`作业：${code}`)
      await expect(toggleCond).toHaveAttribute('aria-checked', 'true')
      await expect(toggleCond).toBeEnabled({ timeout: 10_000 })
      await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()

      // 未被任何已发布修订/运行引用的 general.command 可停用/恢复（label 命令）
      const toggleCmd = page.getByTestId(`plugin-component-toggle-${generalId}-${safeId('node:general.command')}`)
      await expect(toggleCmd).toHaveAttribute('aria-checked', 'true')
      await toggleOk(page, generalName, 'node:general.command', false)
      await expect(page.locator('.ant-message').last()).toContainText('已停用组件「命令」')
      await toggleOk(page, generalName, 'node:general.command', true)
      await expect(page.locator('.ant-message').last()).toContainText('已启用组件「命令」')
      await closeDrawer(page)
    } finally {
      await restoreAll(request, token)
    }
  }, 70_000)
})
