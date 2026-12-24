import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  E2E_PORT,
  apiLogin,
  bearer,
  confirmModal,
  createPublishedJobViaApi,
  expandBuiltinPlugins,
  inputFor,
  makeDraft,
  readFixtureInfo,
  safeId,
  uiLogin,
  unique,
} from './helpers.ts'
import { ApiClient } from '../helpers/client.ts'
import { buildExtensionFixture, installExtensionFixture, type ExtensionFixture } from '../helpers/extension-fixtures.ts'

const BASE_URL = process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.EPS_E2E_PORT ?? E2E_PORT}`
const FINE_BUILTINS = [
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
const REPLACE_JOBS_PKG = '@fixture/plugin-jobs'

async function adminCookieClient(): Promise<ApiClient> {
  const client = new ApiClient(BASE_URL)
  await client.loginAdmin('cookie')
  return client
}

/** 确保细分内置按依赖顺序恢复启用（先清理可能残留的 @fixture/plugin-jobs 替换插件）。 */
async function restoreFineBuiltins(request: any, token: string): Promise<void> {
  for (const ext of ['@fixture/plugin-jobs']) {
    const list = await request.get('/api/plugins', { headers: bearer(token) })
    if (list.status() === 200) {
      const extEntry = (await list.json()).items.find((p: any) => p.name === ext)
      if (extEntry) {
        if (extEntry.enabled) await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: ext } })
        await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: ext } })
      }
    }
  }
  for (const name of [
    '@epscheduler/plugin-assets',
    '@epscheduler/plugin-jobs',
    '@epscheduler/plugin-runs',
    '@epscheduler/plugin-backfill',
    '@epscheduler/plugin-alerts',
    '@epscheduler/plugin-scheduler',
    '@epscheduler/plugin-catalog',
    '@epscheduler/plugin-admin',
  ]) {
    const list = await request.get('/api/plugins', { headers: bearer(token) })
    const items = (await list.json()).items
    const entry = items.find((p: any) => p.name === name)
    if (entry && !entry.enabled) {
      await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
    }
  }
}

test.describe('节点目录、插件管理、系统管理', () => {
  test('节点目录：搜索 general.noop 并查看配置 schema 与文档详情', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/catalog')
    await expect(inputFor(page, 'catalog-search')).toBeVisible()
    await inputFor(page, 'catalog-search').fill('general.noop')
    const card = page.getByTestId('catalog-card-general.noop')
    await expect(card).toBeVisible({ timeout: 12_000 })
    await card.click()
    await expect(page.getByTestId('catalog-detail')).toBeVisible()
    await expect(page.getByTestId('catalog-detail')).toContainText(/noop|空操作/i)

    // 关闭详情抽屉后再搜索下一个节点（抽屉遮罩会拦截列表点击）
    await page.keyboard.press('Escape')
    await expect(page.locator('.ant-drawer-mask')).toHaveCount(0, { timeout: 8000 }).catch(() => {})

    // 通用「代码」「脚本」节点保留原编码与展示名（语言在节点配置内选择）；Python 专属重命名 code 不存在
    await inputFor(page, 'catalog-search').fill('general.code')
    const codeCard = page.getByTestId('catalog-card-general.code')
    await expect(codeCard).toBeVisible({ timeout: 12_000 })
    await expect(codeCard).toContainText('代码')
    await codeCard.click()
    await expect(page.getByTestId('catalog-detail')).toBeVisible()
    await expect(page.getByTestId('catalog-detail')).toContainText(/general\.code/)
    await expect(page.getByTestId('catalog-detail')).toContainText(/语言|Python/)

    await page.keyboard.press('Escape')
    await expect(page.locator('.ant-drawer-mask')).toHaveCount(0, { timeout: 8000 }).catch(() => {})
    await inputFor(page, 'catalog-search').fill('general.script')
    const scriptCard = page.getByTestId('catalog-card-general.script')
    await expect(scriptCard).toBeVisible({ timeout: 12_000 })
    await expect(scriptCard).toContainText('脚本')
    await expect(page.getByTestId('catalog-card-general.python_code')).toHaveCount(0)
    await expect(page.getByTestId('catalog-card-general.python_script')).toHaveCount(0)
  })

  test('编辑器节点配置：general.code 节点展示 schema 驱动的语言与运行环境字段（真实后端）', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-lang')

    // task-108：通过 API 以 admin 本人身份写入个人 Python 模块（仅用于节点配置可发布；本用例不运行）
    const putAsset = await request.put('/api/assets/code', {
      headers: bearer(token),
      data: {
        path: 'e2e/step.py',
        content: ['def run(params):', '    return {"ok": True}', ''].join('\n'),
        expectedSha256: null,
      },
    })
    expect(putAsset.status(), await putAsset.text()).toBe(200)

    const draft = makeDraft({
      graph: {
        nodes: [
          {
            nodeKey: 'py_step',
            typeCode: 'general.code',
            title: '可配置语言的代码节点',
            config: { language: 'python', module_path: 'e2e/step.py', entry: 'run' },
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJobViaApi(request, token, code, draft)

    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible()
    const flowNode = page.getByTestId('flow-node-py_step')
    await expect(flowNode).toBeVisible({ timeout: 12_000 })
    await flowNode.click()
    // 若默认在设置页，切到节点页签
    const nodeTab = page.getByTestId('inspector-tab-node')
    if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})

    const languageField = page.getByTestId('node-config-language')
    await expect(languageField).toBeVisible({ timeout: 10_000 })
    await expect(languageField).toContainText(/Python/)
    const runtimeField = page.getByTestId('node-config-runtime')
    await expect(runtimeField).toBeVisible()
    // 运行环境下拉默认选中「默认 Python（…）」项（来自 GET /api/runtime-environments）
    await expect(runtimeField).toContainText(/默认 Python|python/i, { timeout: 10_000 })

    // 切换语言：下拉可选 JavaScript / TypeScript（真实后端 schema 的 enum 项）；切到 JS 后运行环境列表切换为 Node
    await languageField.click()
    const jsOption = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="JavaScript"]')
    await expect(jsOption).toBeVisible({ timeout: 8000 })
    await expect(page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="TypeScript"]')).toBeVisible()
    await jsOption.click()
    await expect(languageField).toContainText('JavaScript')
    await expect(runtimeField).toContainText(/默认 Node\.js|Node\.js/i, { timeout: 10_000 })
  })

  test('内置插件 @epscheduler/plugin-general：紧凑列表行 + 详情抽屉完整信息 + 无操作按钮 + 内置 API 只读 409', async ({ page, request }) => {
    const token = await apiLogin(request)
    const builtinId = safeId('@epscheduler/plugin-general')
    await uiLogin(page)
    await page.goto('/plugins')
    await expect(page.getByTestId('plugins-install-open')).toBeVisible()
    await expandBuiltinPlugins(page)

    // 列表行：内置标签、版本、状态、简短描述；行上无任何启停/切换版本/卸载按钮，仅有详情入口
    const row = page.getByTestId(`plugin-card-${builtinId}`)
    await expect(row).toBeVisible({ timeout: 10_000 })
    await expect(row).toContainText('通用节点')
    await expect(row).toContainText('@epscheduler/plugin-general')
    await expect(row).toContainText('内置')
    await expect(row).toContainText('1.2.2')
    await expect(row).toContainText(/已启用|active/i)
    await expect(row).toContainText('提供空操作、条件判断、字段映射、HTTP 请求')
    await expect(page.getByTestId(`plugin-detail-${builtinId}`)).toBeVisible()
    for (const action of ['enable', 'disable', 'rollback', 'remove']) {
      await expect(page.getByTestId(`plugin-${action}-${builtinId}`), `内置行不应有 ${action} 按钮`).toHaveCount(0)
    }

    // 点击详情 → 抽屉显示完整描述、来源、能力说明与 13 个 general 节点；无任何操作按钮
    await page.getByTestId(`plugin-detail-${builtinId}`).click()
    const drawer = page.getByTestId('plugin-detail-drawer')
    await expect(drawer).toBeVisible()
    await expect(drawer).toContainText('通用节点')
    await expect(drawer).toContainText('@epscheduler/plugin-general')
    await expect(drawer).toContainText('内置')
    await expect(drawer).toContainText('1.2.2')
    await expect(drawer).toContainText(
      '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点',
    )
    await expect(drawer).toContainText('内置插件，随调度器提供')
    await expect(drawer).toContainText('访问网络（network）')
    await expect(drawer).toContainText('subprocess')
    for (const [code, name] of [
      ['general.noop', '空操作'],
      ['general.condition', '条件判断'],
      ['general.glue', '字段映射'],
      ['general.http_request', 'HTTP 请求'],
      ['general.code', '代码'],
      ['general.script', '脚本'],
      ['general.command', '命令'],
      ['general.file_list', '列出文件'],
      ['general.file_read', '读取文件'],
      ['general.file_write', '写入文件'],
      ['general.rows_transform', '表格行变换'],
      ['general.job_call', '调用作业'],
      ['general.foreach', '遍历调用作业'],
    ] as const) {
      await expect(drawer, `详情应含节点 ${code}`).toContainText(code)
      await expect(drawer, `详情应含节点名 ${name}`).toContainText(name)
    }
    await expect(page.getByTestId(`plugin-builtin-notice-${builtinId}`)).toBeVisible()
    for (const action of ['enable', 'disable', 'rollback', 'remove']) {
      await expect(page.getByTestId(`plugin-${action}-${builtinId}`), `内置详情不应有 ${action} 按钮`).toHaveCount(0)
    }

    // 内置 API 只读：enable/disable/rollback/remove 均 409 plugin.builtin_readonly
    for (const [path, body] of [
      ['/api/plugins/disable', { name: '@epscheduler/plugin-general' }],
      ['/api/plugins/enable', { name: '@epscheduler/plugin-general' }],
      ['/api/plugins/rollback', { name: '@epscheduler/plugin-general', version: '1.2.2' }],
      ['/api/plugins/remove', { name: '@epscheduler/plugin-general' }],
    ] as const) {
      const res = await request.post(path, { headers: bearer(token), data: body })
      expect(res.status(), `${path} 内置插件：${await res.text()}`).toBe(409)
      expect((await res.json()).error.code).toBe('plugin.builtin_readonly')
    }

    // 关闭抽屉后列表/内置状态不变；重新打开仍是只读（无按钮）
    await page.locator('.ant-drawer-close').last().click()
    await expect(drawer).toHaveCount(0)
    await expect(row).toContainText(/已启用|active/i)
    await page.reload()
    await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
    await expandBuiltinPlugins(page)
    await expect(page.getByTestId(`plugin-card-${builtinId}`)).toBeVisible({ timeout: 10_000 })
    await page.getByTestId(`plugin-detail-${builtinId}`).click()
    await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()
    await expect(page.getByTestId(`plugin-disable-${builtinId}`)).toHaveCount(0)
    await page.locator('.ant-drawer-close').last().click()
    await expect(page.getByTestId('plugin-detail-drawer')).toHaveCount(0)
  })

  test('内置 admin 系统管理插件：详情抽屉仅停用（无切换版本/卸载）→ 停用后 nav-settings 保留、/system 重定向 /settings、admin 内置分区消失并显示 settings-empty、users/audits 404、内核/ext 正常；启用恢复内置分区与接口', async ({ page, request }) => {
    const token = await apiLogin(request)
    const adminId = safeId('@epscheduler/plugin-admin')
    const adminPluginName = '@epscheduler/plugin-admin'
    const listRes = await request.get('/api/plugins', { headers: bearer(token) })
    expect(listRes.status(), await listRes.text()).toBe(200)
    const adminInfo = (await listRes.json()).items.find((p: any) => p.name === adminPluginName)
    expect(adminInfo, '内置 admin 应在插件列表').toBeTruthy()
    if (!adminInfo.enabled) {
      const en = await request.post('/api/plugins/enable', { headers: bearer(token), data: { name: adminPluginName } })
      expect(en.status(), await en.text()).toBe(200)
    }
    let disabled = false
    try {
      await uiLogin(page)
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await page.getByTestId('nav-plugins').click()
      await expect(page).toHaveURL(/\/plugins$/)
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      await expandBuiltinPlugins(page)
      const row = page.getByTestId(`plugin-card-${adminId}`)
      await expect(row).toBeVisible({ timeout: 10_000 })
      await expect(row).toContainText('系统管理')
      await expect(row).toContainText(adminPluginName)
      await expect(row).toContainText('内置')
      await expect(row).toContainText('1.0.0')
      await expect(row).toContainText(/已启用|active/i)
      await expect(row).toContainText('用户管理与审计查询')
      // 紧凑行只有详情按钮；操作按钮在抽屉内
      await expect(row.getByTestId(`plugin-disable-${adminId}`)).toHaveCount(0)
      await row.getByTestId(`plugin-detail-${adminId}`).click()
      const drawer = page.getByTestId('plugin-detail-drawer')
      await expect(drawer).toBeVisible()
      await expect(drawer).toContainText('系统管理')
      await expect(drawer).toContainText(adminPluginName)
      await expect(drawer).toContainText('内置')
      await expect(drawer).toContainText('用户管理与审计查询')
      await expect(page.getByTestId(`plugin-disable-${adminId}`)).toBeVisible()
      await expect(page.getByTestId(`plugin-enable-${adminId}`)).toHaveCount(0)
      // admin 为 canDisable:true 内置：无切换版本/卸载、无只读提示
      await expect(page.getByTestId(`plugin-rollback-${adminId}`)).toHaveCount(0)
      await expect(page.getByTestId(`plugin-remove-${adminId}`)).toHaveCount(0)
      await expect(page.getByTestId(`plugin-builtin-notice-${adminId}`)).toHaveCount(0)

      // 停用：确认弹窗 → 200；按钮切换、行/抽屉状态更新、导航「系统」即时消失
      const disResp = page.waitForResponse((r) => r.url().includes('/api/plugins/disable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-disable-${adminId}`).click()
      await confirmModal(page)
      expect((await disResp).status()).toBe(200)
      disabled = true
      await expect(page.getByTestId(`plugin-enable-${adminId}`)).toBeVisible({ timeout: 10_000 })
      await expect(row).toContainText(/已停用|disabled/i)
      await expect(drawer).toContainText(/已停用|disabled/i)
      // 设置页独立于 admin：停用 admin 后 nav-settings 保留，页面仍可打开并显示空态
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await page.locator('.ant-drawer-close').last().click()
      await expect(drawer).toHaveCount(0)

      // 直访 /system → 重定向 /settings；admin 内置分区消失；内核/扩展路由保持正常；users/audits 宿主路由 404 not_found
      await page.goto('/system')
      await expect(page).toHaveURL(/\/settings$/, { timeout: 10_000 })
      await expect(page.getByTestId('system-tab-info')).toHaveCount(0)
      await expect(page.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      for (const [method, path] of [['GET', '/api/users'], ['GET', '/api/system/audits']] as const) {
        const res = await request.fetch(path, { method, headers: bearer(token) })
        expect(res.status(), `admin 停用后 ${method} ${path}：${await res.text()}`).toBe(404)
        expect((await res.json()).error.code).toBe('not_found')
      }
      const postUsers = await request.post('/api/users', {
        headers: bearer(token),
        data: { username: unique('e2e-disabled'), displayName: '停用期间', password: 'Disabled-Pass-2026!', role: 'viewer' },
      })
      expect(postUsers.status(), await postUsers.text()).toBe(404)
      expect((await postUsers.json()).error.code).toBe('not_found')
      expect((await request.get('/api/health')).status()).toBe(200)
      expect((await request.get('/api/system/info', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/plugins', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/ext/ui', { headers: bearer(token) })).status()).toBe(200)
      expect((await (await request.get('/api/ext/ui', { headers: bearer(token) })).json()).items).toEqual([])

      // 启用：抽屉/行恢复启用，nav-settings 回来，/settings 与 users/audits 恢复
      await page.goto('/plugins')
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      await expandBuiltinPlugins(page)
      await expect(page.getByTestId(`plugin-card-${adminId}`)).toBeVisible({ timeout: 10_000 })
      await page.getByTestId(`plugin-detail-${adminId}`).click()
      await expect(page.getByTestId('plugin-detail-drawer')).toBeVisible()
      const enResp = page.waitForResponse((r) => r.url().includes('/api/plugins/enable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-enable-${adminId}`).click()
      await confirmModal(page)
      expect((await enResp).status()).toBe(200)
      disabled = false
      await expect(page.getByTestId(`plugin-disable-${adminId}`)).toBeVisible({ timeout: 10_000 })
      await expect(row).toContainText(/已启用|active/i)
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 10_000 })
      await page.locator('.ant-drawer-close').last().click()
      await expect(page.getByTestId('nav-settings')).toBeVisible()
      await page.getByTestId('nav-settings').click()
      await expect(page).toHaveURL(/\/settings$/)
      await expect(page.getByTestId('system-tab-info')).toBeVisible()
      expect((await request.get('/api/users', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/system/audits', { headers: bearer(token) })).status()).toBe(200)
    } finally {
      if (disabled) {
        try {
          await request.post('/api/plugins/enable', { headers: bearer(token), data: { name: adminPluginName } })
        } catch {
          /* ignore */
        }
      }
    }
  })

  test('细分内置插件与依赖/页面兜底：12 内置概览/行与 requires 展示、停用 jobs 被依赖 409 错误提示；按序 scheduler→backfill→alerts→runs→jobs→assets→catalog→admin 停用后 admin 兜底 /plugins、viewer 兜底 /settings 空态、业务路由分组 404 与内核正常；缺依赖启用 409 与按序恢复', async ({ page, browser, request }) => {
    const token = await apiLogin(request)
    const jobsId = safeId('@epscheduler/plugin-jobs')
    await restoreFineBuiltins(request, token)
    // 先创建 viewer（admin 停用后无法调用 /api/users，需在启用时创建）
    const viewerName = unique('e2e-fine-v')
    const viewerPass = 'E2E-fine-viewer-Pass-2026!'
    const createdViewer = await request.post('/api/users', {
      headers: bearer(token),
      data: { username: viewerName, displayName: 'E2E 细分插件只读用户', password: viewerPass, role: 'viewer' },
    })
    expect(createdViewer.status(), await createdViewer.text()).toBe(201)
    const viewer = await browser.newContext({ baseURL: BASE_URL })
    const viewerPage = await viewer.newPage()
    let viewerLoggedIn = false
    try {
      await uiLogin(page)
      await page.goto('/plugins')
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      // 12 内置概览与行（无外部时）
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      const builtinGroup = page.getByTestId('plugin-group-builtin')
      const builtinToggle = page.getByTestId('plugin-builtin-toggle')
      await expect(builtinGroup).toBeVisible()
      // 单一「内置插件」折叠组：默认折叠（12 行不在 DOM；无子分组 testid）
      await expect(builtinToggle).toBeVisible()
      await expect(builtinToggle).toContainText('内置插件')
      await expect(builtinToggle).toContainText('12 个')
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'false')
      await expect(page.getByTestId('plugin-builtin-content')).toHaveCount(0)
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(0)
      for (const oldSub of ['节点与资源', '作业与运行', '系统管理']) {
        await expect(page.getByTestId(`plugin-builtin-group-${oldSub}`)).toHaveCount(0)
        await expect(page.getByTestId(`plugin-builtin-group-content-${oldSub}`)).toHaveCount(0)
      }
      // 第三方不再有分组标题/计数/空态：无第三方时为轻量空态提示
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-group-third-party-empty')).toHaveCount(0)
      await expect(page.getByTestId('plugin-third-party-empty')).toBeVisible()
      await expect(page.getByTestId('plugin-third-party-empty')).toContainText('还没有安装其他插件')
      await expect(page.getByTestId('plugin-third-party-empty')).toContainText('安装后会显示在这里。')
      await expandBuiltinPlugins(page)
      await expect(builtinToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(builtinGroup.locator('.plugin-row')).toHaveCount(12)
      const names: Record<string, string> = {
        'epscheduler-plugin-general': '通用节点',
        'epscheduler-plugin-nodes': '节点注册表',
        'epscheduler-plugin-assets': '代码资源',
        'epscheduler-plugin-jobs': '作业管理',
        'epscheduler-plugin-runs': '运行与历史',
        'epscheduler-plugin-backfill': '批量运行',
        'epscheduler-plugin-alerts': '告警中心',
        'epscheduler-plugin-scheduler': '调度器',
        'epscheduler-plugin-catalog': '节点目录',
        'epscheduler-plugin-plugins': '插件管理',
        'epscheduler-plugin-settings': '设置',
        'epscheduler-plugin-admin': '系统管理',
      }
      for (const [id, label] of Object.entries(names)) {
        const row = page.getByTestId(`plugin-card-${id}`)
        await expect(row, `内置行 ${id} 应存在`).toBeVisible({ timeout: 10_000 })
        await expect(row).toContainText(label)
        await expect(row).toContainText('内置')
        await expect(row).toContainText(id === 'epscheduler-plugin-general' ? '1.2.2' : '1.0.0')
      }
      await expect(page.getByTestId('plugin-card-epscheduler-plugin-workspace')).toHaveCount(0)
      // 只读内置（nodes/plugins）行无操作按钮；jobs 行详情显示 requires 依赖（节点注册表/代码资源）且可停用
      await page.getByTestId(`plugin-detail-${jobsId}`).click()
      const drawer = page.getByTestId('plugin-detail-drawer')
      await expect(drawer).toBeVisible({ timeout: 10_000 })
      await expect(drawer).toContainText('作业管理')
      const requires = page.getByTestId(`plugin-requires-${jobsId}`)
      await expect(requires).toBeVisible()
      await expect(requires).toContainText('节点注册表')
      await expect(requires).toContainText('代码资源')
      await expect(page.getByTestId(`plugin-rollback-${jobsId}`)).toHaveCount(0)
      await expect(page.getByTestId(`plugin-remove-${jobsId}`)).toHaveCount(0)

      // UI 停用 jobs 被依赖拦截：409 plugin.required_by 错误提示（message + details 摘要）
      const blockedResp = page.waitForResponse((r) => r.url().includes('/api/plugins/disable') && r.request().method() === 'POST')
      await page.getByTestId(`plugin-disable-${jobsId}`).click()
      await confirmModal(page)
      expect((await blockedResp).status()).toBe(409)
      const msg = page.locator('.ant-message').last()
      await expect(msg).toBeVisible({ timeout: 10_000 })
      await expect(msg).toContainText(/required by active plugins|被以下插件依赖/)
      await expect(msg).toContainText(/plugin-runs|plugin-scheduler/)
      await expect(page.getByTestId(`plugin-card-${jobsId}`)).toContainText(/已启用|active/i)
      await page.locator('.ant-drawer-close').last().click()
      await expect(drawer).toHaveCount(0)

      // 按依赖链停用：scheduler → runs → jobs → assets → catalog → admin（admin 停用不影响 /plugins 控制面与 kernel）
      for (const name of [
        '@epscheduler/plugin-scheduler',
        '@epscheduler/plugin-backfill',
        '@epscheduler/plugin-alerts',
        '@epscheduler/plugin-runs',
        '@epscheduler/plugin-jobs',
        '@epscheduler/plugin-assets',
        '@epscheduler/plugin-catalog',
        '@epscheduler/plugin-admin',
      ]) {
        const res = await request.post('/api/plugins/disable', { headers: bearer(token), data: { name } })
        expect(res.status(), `停用 ${name}：${await res.text()}`).toBe(200)
      }
      // 被依赖时拦截仍生效（已停用插件再次停用 200/幂等；对 assets 被 jobs 依赖时已过）
      // workspace 业务页面消失：/jobs /runs /catalog /system /jobs/new / 均兜底到首个可用页（仅 plugins 可用）→ /plugins
      for (const path of ['/jobs', '/runs', '/catalog', '/jobs/new', '/']) {
        await page.goto(path)
        await expect(page, `${path} 应兜底到首个可用内置页 /plugins`).toHaveURL(/\/plugins$/, { timeout: 10_000 })
        await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      }
      // 旧 /system 重定向仍到 /settings；此时 admin 停用，设置页显示空态
      await page.goto('/system')
      await expect(page).toHaveURL(/\/settings$/, { timeout: 10_000 })
      await expect(page.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
      // 业务路由分组在对应内置停用后 404 not_found（Bearer admin）；内核壳保持可用
      for (const [method, path] of [
        ['GET', '/api/jobs'],
        ['GET', '/api/runs'],
        ['GET', '/api/backfills'],
        ['GET', '/api/alerts'],
        ['GET', '/api/nodetypes'],
        ['GET', '/api/runtime-environments'],
        ['GET', '/api/assets/code?path=jobs/x.py'],
        ['GET', '/api/users'],
        ['GET', '/api/system/audits'],
      ] as const) {
        const res = await request.fetch(path, { method, headers: bearer(token) })
        expect(res.status(), `停用后 ${method} ${path}：${await res.text()}`).toBe(404)
        expect((await res.json()).error.code).toBe('not_found')
      }
      const publicWebhook = await request.post('/webhook/none-token-fine', {})
      expect(publicWebhook.status()).toBe(404)
      expect((await request.get('/api/health')).status()).toBe(200)
      expect((await request.get('/api/auth/me', { headers: bearer(token) })).status()).toBe(200)
      const pluginsRes = await request.get('/api/plugins', { headers: bearer(token) })
      expect(pluginsRes.status()).toBe(200)
      expect((await request.get('/api/ext/ui', { headers: bearer(token) })).status()).toBe(200)
      const infoDown = await request.get('/api/system/info', { headers: bearer(token) })
      expect(infoDown.status()).toBe(200)
      expect((await infoDown.json()).plugins).toBe(4)
      expect((await request.get('/api/system/stats', { headers: bearer(token) })).status()).toBe(200)

      // viewer：settings 不可停用，始终有设置页可访问；无业务页面/插件设置时显示空态，不显示其它导航
      await uiLogin(viewerPage, viewerName, viewerPass)
      viewerLoggedIn = true
      for (const path of ['/', '/jobs']) {
        await viewerPage.goto(path)
        await expect(viewerPage).toHaveURL(/\/settings$/, { timeout: 10_000 })
        await expect(viewerPage.getByTestId('settings-empty')).toBeVisible({ timeout: 10_000 })
        for (const nav of ['nav-jobs', 'nav-runs', 'nav-catalog', 'nav-plugins']) {
          await expect(viewerPage.getByTestId(nav), `viewer 不应看到 ${nav}`).toHaveCount(0)
        }
        await expect(viewerPage.getByTestId('nav-settings')).toBeVisible()
      }

      // 缺依赖启用 409（API 错误码/details），再按序恢复
      for (const [name, missing] of [
        ['@epscheduler/plugin-jobs', ['assets']],
        ['@epscheduler/plugin-runs', ['assets', 'jobs']],
        ['@epscheduler/plugin-scheduler', ['jobs', 'runs']],
      ] as const) {
        const en = await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
        expect(en.status(), `缺依赖启用 ${name}：${await en.text()}`).toBe(409)
        const body = await en.json()
        expect(body.error.code).toBe('plugin.dependency_unavailable')
        for (const id of missing) expect(body.error.details.missing).toContain(id)
      }
      // 启用顺序：catalog 需先于 jobs（jobs 的 web:job-editor 启用组件 requires api:catalog）
      for (const name of [
        '@epscheduler/plugin-assets',
        '@epscheduler/plugin-catalog',
        '@epscheduler/plugin-jobs',
        '@epscheduler/plugin-runs',
        '@epscheduler/plugin-backfill',
        '@epscheduler/plugin-alerts',
        '@epscheduler/plugin-scheduler',
        '@epscheduler/plugin-admin',
      ]) {
        const en = await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
        expect(en.status(), `启用 ${name}：${await en.text()}`).toBe(200)
      }
      // 恢复：12 内置 active、业务页/路由回来；viewer / 回到首个可用页 /jobs
      const after = await request.get('/api/plugins', { headers: bearer(token) })
      expect((await after.json()).items.slice(0, 12).map((p: any) => p.name)).toEqual([...FINE_BUILTINS])
      expect((await after.json()).items.slice(0, 12).every((p: any) => p.enabled && p.status === 'active')).toBe(true)
      expect((await request.get('/api/system/info', { headers: bearer(token) }).then((r: any) => r.json())).plugins).toBe(12)
      await page.goto('/jobs')
      await expect(page).toHaveURL(/\/jobs$/)
      await expect(page.getByTestId('jobs-table')).toBeVisible({ timeout: 10_000 })
      await page.getByTestId('nav-runs').click()
      await expect(page.getByTestId('runs-table')).toBeVisible()
      await page.getByTestId('nav-catalog').click()
      await expect(inputFor(page, 'catalog-search')).toBeVisible()
      await page.getByTestId('nav-plugins').click()
      await expect(page.getByTestId('plugins-install-open')).toBeVisible()
      await page.getByTestId('nav-settings').click()
      await expect(page).toHaveURL(/\/settings$/)
      await expect(page.getByTestId('system-tab-info')).toBeVisible()
      await viewerPage.goto('/')
      await expect(viewerPage).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      await expect(viewerPage.getByTestId('jobs-table')).toBeVisible({ timeout: 10_000 })
      expect((await request.get('/api/jobs', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/nodetypes', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/users', { headers: bearer(token) })).status()).toBe(200)
    } finally {
      await restoreFineBuiltins(request, token)
      await viewer.close()
    }
  }, 90_000)

  test('同 id 外部替换内置 jobs E2E：停依赖链后安装 @fixture/plugin-jobs（id jobs）激活接管 nav-ext-jobs 页面/API、内置 jobs 停用且启用冲突 409；停外部后恢复内置页/路由', async ({ page, request }) => {
    const token = await apiLogin(request)
    const jobsId = safeId('@epscheduler/plugin-jobs')
    const fixtureId = safeId(REPLACE_JOBS_PKG)
    let fixture: ExtensionFixture | undefined
    await restoreFineBuiltins(request, token)
    try {
      fixture = buildExtensionFixture({
        packageName: REPLACE_JOBS_PKG,
        displayName: '外部替换作业插件',
        release: 'fixture.replace.jobs.e2e',
      })
      // 链式停用 scheduler→backfill→runs→jobs（backfill 依赖 jobs/runs）
      for (const name of ['@epscheduler/plugin-scheduler', '@epscheduler/plugin-backfill', '@epscheduler/plugin-runs', '@epscheduler/plugin-jobs']) {
        const res = await request.post('/api/plugins/disable', { headers: bearer(token), data: { name } })
        expect(res.status(), `停用 ${name}：${await res.text()}`).toBe(200)
      }
      const ac = await adminCookieClient()
      const installed = await installExtensionFixture(ac, fixture)
      expect([200, 201], JSON.stringify(installed.body)).toContain(installed.status)
      expect(installed.body.status).toBe('active')

      await uiLogin(page)
      await page.goto('/plugins')
      await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
      await expect(page.locator('.section-meta')).toContainText('共 13 个插件（内置 12 个）')
      await expandBuiltinPlugins(page)
      await expect(page.getByTestId('plugin-group-builtin').locator('.plugin-row')).toHaveCount(12)
      await expect(page.locator('.plugin-third-party-list .plugin-row')).toHaveCount(1)
      await expect(page.locator('.plugin-third-party-list')).toContainText('外部替换作业插件')
      await expect(page.getByTestId('plugin-group-third-party')).toHaveCount(0)
      await expect(page.getByTestId('plugin-third-party-empty')).toHaveCount(0)
      const builtinRow = page.getByTestId(`plugin-card-${jobsId}`)
      await expect(builtinRow).toContainText(/已停用|disabled/i)
      const extRow = page.getByTestId(`plugin-card-${fixtureId}`)
      await expect(extRow).toBeVisible({ timeout: 10_000 })
      await expect(extRow).toContainText('外部替换作业插件')
      await expect(extRow).toContainText(REPLACE_JOBS_PKG)
      await expect(extRow).toContainText(/已启用|active/i)
      await expect(extRow).not.toContainText('内置')

      // 外部插件接管 id=jobs 的扩展页面/导航
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-ext-jobs-home')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-ext-jobs-home')).toContainText('演示页')
      await page.getByTestId('nav-ext-jobs-home').click()
      await expect(page).toHaveURL(/\/ext\/jobs\/home$/)
      const frame = page.frameLocator('[data-testid="ext-page-iframe"]')
      await expect(frame.locator('p[data-testid="demo-marker"]')).toHaveText('demo-extension-home-marker', { timeout: 10_000 })
      expect((await request.get('/api/ext/api/jobs/ping', { headers: bearer(token) })).status()).toBe(200)
      expect((await request.get('/api/jobs', { headers: bearer(token) })).status()).toBe(404)

      // 外部 active 时启用内置 jobs → 409 plugin.extension_id_conflict
      const conflict = await request.post('/api/plugins/enable', { headers: bearer(token), data: { name: '@epscheduler/plugin-jobs' } })
      expect(conflict.status(), await conflict.text()).toBe(409)
      expect((await conflict.json()).error.code).toBe('plugin.extension_id_conflict')

      // 停用外部 → 页面/nav 消失；启用内置 jobs/runs/scheduler 恢复内置页与路由
      const disExt = await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: REPLACE_JOBS_PKG } })
      expect(disExt.status(), await disExt.text()).toBe(200)
      await page.goto('/jobs')
      await page.reload()
      await expect(page.getByTestId('nav-ext-jobs-home')).toHaveCount(0, { timeout: 10_000 })
      for (const name of ['@epscheduler/plugin-jobs', '@epscheduler/plugin-runs', '@epscheduler/plugin-backfill', '@epscheduler/plugin-scheduler']) {
        const en = await request.post('/api/plugins/enable', { headers: bearer(token), data: { name } })
        expect(en.status(), `启用 ${name}：${await en.text()}`).toBe(200)
      }
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-jobs')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('jobs-table')).toBeVisible({ timeout: 10_000 })
      expect((await request.get('/api/jobs', { headers: bearer(token) })).status()).toBe(200)
      const rm = await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: REPLACE_JOBS_PKG } })
      expect(rm.status(), await rm.text()).toBe(204)
      await page.goto('/plugins')
      await expect(page.locator('.section-meta')).toContainText('共 12 个插件（内置 12 个）')
      await expect(page.getByTestId('plugin-third-party-empty')).toBeVisible()
      await expect(page.getByTestId('plugin-third-party-empty')).toContainText('还没有安装其他插件')
      await expect(page.getByTestId('plugin-third-party-empty')).toContainText('安装后会显示在这里。')
      await expect(page.getByTestId(`plugin-card-${fixtureId}`)).toHaveCount(0)
    } finally {
      if (fixture) {
        try {
          await request.post('/api/plugins/disable', { headers: bearer(token), data: { name: REPLACE_JOBS_PKG } })
        } catch {
          /* ignore */
        }
        try {
          await request.post('/api/plugins/remove', { headers: bearer(token), data: { name: REPLACE_JOBS_PKG } })
        } catch {
          /* ignore */
        }
      }
      await restoreFineBuiltins(request, token)
      fixture?.cleanup()
    }
  }, 70_000)

  test('插件向导：经假 GitHub 解析 → 选择单包 → 确认安装 → 停用/启用/移除', async ({ page }) => {
    const fixture = readFixtureInfo()
    const pkg = '@fixture/eps-plugin-e2e'
    const otherPkg = '@fixture/eps-plugin-e2e-other'
    const id = safeId(pkg)
    const builtinId = safeId('@epscheduler/plugin-general')

    await uiLogin(page)
    await page.goto('/plugins')
    await expect(page.getByTestId('plugins-install-open')).toBeVisible()
    await page.getByTestId('plugins-install-open').click()
    await expect(page.getByTestId('wizard-url')).toBeVisible()
    await page.getByTestId('wizard-url').fill(fixture.repoUrl)
    const resolveResp = page.waitForResponse(
      (r) => r.url().includes('/api/plugins/resolve') && r.request().method() === 'POST',
    )
    await page.getByTestId('wizard-resolve').click()
    const resolved = await resolveResp
    expect(resolved.status(), `向导解析 GitHub release：${await resolved.text()}`).toBe(200)

    const radio = page.getByTestId(`wizard-package-input-${id}`)
    await expect(radio).toBeVisible({ timeout: 10_000 })
    await radio.click()
    await page.getByTestId('wizard-next').click()
    await expect(page.getByTestId('wizard-confirm-install')).toBeVisible()
    const installResp = page.waitForResponse(
      (r) => r.url().includes('/api/plugins/install') && r.request().method() === 'POST',
    )
    await page.getByTestId('wizard-confirm-install').click()
    const installed = await installResp
    expect([200, 201], `向导安装：${await installed.text()}`).toContain(installed.status())
    await expect(page.getByTestId('wizard-result')).toBeVisible({ timeout: 12_000 })
    await page.getByTestId('wizard-finish').click()

    const card = page.getByTestId(`plugin-card-${id}`)
    await expect(card).toBeVisible({ timeout: 12_000 })
    await expect(card).toContainText('1.0.0')
    await expect(card).toContainText(/已启用|active/i)
    await expandBuiltinPlugins(page)
    const builtinCard = page.getByTestId(`plugin-card-${safeId('@epscheduler/plugin-general')}`)
    await expect(builtinCard, '内置通用节点行应始终存在').toBeVisible()

    // 只装了所选包，同仓库其他包不在列表
    await expect(page.getByTestId(`plugin-card-${safeId(otherPkg)}`)).toHaveCount(0)
    // 列表行是紧凑只读行：操作按钮只在详情抽屉中（未打开抽屉时无启停/卸载按钮）
    for (const action of ['enable', 'disable', 'rollback', 'remove']) {
      await expect(page.getByTestId(`plugin-${action}-${id}`)).toHaveCount(0)
    }

    // 打开详情抽屉：完整信息 + 操作按钮位于抽屉内
    await page.getByTestId(`plugin-detail-${id}`).click()
    const drawer = page.getByTestId('plugin-detail-drawer')
    await expect(drawer).toBeVisible()
    await expect(drawer).toContainText('E2E 夹具插件')
    await expect(drawer).toContainText('@fixture/eps-plugin-e2e')
    await expect(drawer).toContainText('1.0.0')
    await expect(drawer).toContainText('E2E Echo')
    await expect(page.getByTestId(`plugin-disable-${id}`)).toBeVisible()
    await expect(page.getByTestId(`plugin-remove-${id}`)).toBeVisible()

    // 停用（确认弹窗，okText「停用插件」）：抽屉保持打开，按钮切换为启用，列表行状态更新
    const disableResp = page.waitForResponse(
      (r) => r.url().includes('/api/plugins/disable') && r.request().method() === 'POST',
    )
    await page.getByTestId(`plugin-disable-${id}`).click()
    await confirmModal(page)
    expect((await disableResp).status()).toBe(200)
    await expect(page.getByTestId(`plugin-enable-${id}`)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId(`plugin-disable-${id}`)).toHaveCount(0)
    await expect(card).toContainText(/已停用|disabled/i, { timeout: 10_000 })
    await expect(drawer).toContainText(/已停用|disabled/i)
    await expect(builtinCard).toContainText(/已启用|active/i)

    // 启用（确认弹窗，okText「启用插件」）
    const enableResp = page.waitForResponse(
      (r) => r.url().includes('/api/plugins/enable') && r.request().method() === 'POST',
    )
    await page.getByTestId(`plugin-enable-${id}`).click()
    await confirmModal(page)
    expect((await enableResp).status()).toBe(200)
    await expect(page.getByTestId(`plugin-disable-${id}`)).toBeVisible({ timeout: 10_000 })
    await expect(card).toContainText(/已启用|active/i, { timeout: 10_000 })
    await expect(drawer).toContainText(/已启用|active/i)
    // 单版本外部插件的切换版本按钮在抽屉内且禁用
    await expect(page.getByTestId(`plugin-rollback-${id}`)).toBeVisible()
    await expect(page.getByTestId(`plugin-rollback-${id}`)).toBeDisabled()

    // 移除：抽屉内的卸载按钮 → 自定义卸载确认 Modal，勾选知晓后点击「卸载插件」→ 抽屉关闭/行消失
    const removeResp = page.waitForResponse(
      (r) => r.url().includes('/api/plugins/remove') && r.request().method() === 'POST',
    )
    await page.getByTestId(`plugin-remove-${id}`).click()
    const ack = page.getByTestId('plugin-uninstall-ack')
    await expect(ack).toBeVisible()
    await ack.click()
    const confirmBtn = page.getByTestId('plugin-uninstall-confirm')
    await expect(confirmBtn).toBeEnabled()
    await confirmBtn.click()
    expect((await removeResp).status(), '移除未被修订引用的插件应 204').toBe(204)
    await expect(drawer).toHaveCount(0, { timeout: 10_000 })
    await expect(card).toHaveCount(0, { timeout: 10_000 })
    await expect(builtinCard).toBeVisible()
    await expect(builtinCard).toContainText(/已启用|active/i)
    // 重新打开列表仍只有内置行（外部包已卸载）；重新加载后内置分组默认再次折叠，需展开
    await page.reload()
    await expect(page.getByTestId('plugins-install-open')).toBeVisible({ timeout: 10_000 })
    await expandBuiltinPlugins(page)
    await expect(page.getByTestId(`plugin-card-${builtinId}`)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId(`plugin-card-${id}`)).toHaveCount(0)
    await expect(page.getByTestId(`plugin-card-${safeId(otherPkg)}`)).toHaveCount(0)
  })

  test('系统信息/用户/审计：创建只读用户并能在审计表看到记录', async ({ page, request }) => {
    const token = await apiLogin(request)
    const username = unique('e2e-u')
    expect(token).toBeTruthy()

    await uiLogin(page)
    await page.goto('/settings')
    await expect(page.getByTestId('system-tab-info')).toBeVisible()
    await expect(page.getByTestId('system-tab-users')).toBeVisible()

    await page.getByTestId('system-tab-users').click()
    await page.getByTestId('user-create').click()
    const dialog = page.getByRole('dialog', { name: '新建用户' })
    await expect(dialog).toBeVisible()
    await page.getByTestId('user-username').fill(username)
    await page.getByTestId('user-display-name').fill('E2E 用户')
    // 密码只要求至少 6 位：5 位被前端拦截，6 位可以创建。
    await page.getByTestId('user-password').fill('12345')
    await page.getByTestId('user-password-confirm').fill('12345')
    await dialog.getByRole('button', { name: '创建用户' }).click()
    await expect(dialog.getByText('密码长度至少 6 位', { exact: true })).toBeVisible()
    await page.getByTestId('user-password').fill('abc123')
    await page.getByTestId('user-password-confirm').fill('abc123')
    await expect(page.getByTestId('user-password-confirm')).toHaveValue('abc123')
    await expect(dialog.getByText('两次输入的密码不一致')).toHaveCount(0)
    const createResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/users') && r.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: '创建用户' }).click()
    const created = await createResp
    expect(created.status(), await created.text()).toBe(201)
    await expect(page.getByTestId(`user-row-${username}`)).toBeVisible({ timeout: 10_000 })

    // 审计表能看到刚才的用户创建记录
    await page.getByTestId('system-tab-audit').click()
    const auditPanel = page.getByRole('tabpanel', { name: /操作记录/ })
    await expect(auditPanel.getByRole('table')).toBeVisible({ timeout: 12_000 })
    await expect(auditPanel.getByRole('table')).toContainText(/创建用户|user\.create/i, { timeout: 12_000 })
  })
})
