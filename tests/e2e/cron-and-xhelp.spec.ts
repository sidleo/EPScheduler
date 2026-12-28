/**
 * task-86/87/90 E2E：Cron 一等公民（JobSettingsForm）+ 节点配置 x-help Tooltip（长 description 不再内联）。
 */
import { expect, test, type Request } from '@playwright/test'
import { apiLogin, bearer, uiLogin, unique } from './helpers.ts'

test.describe('Cron 运行安排 + 节点配置 x-help', () => {
  test('Cron：选择「Cron 定时」→ 表达式输入始终可见/默认 0 8 * * *、tooltip 可聚焦查看、快捷预设填充、非法表达式显示错误并阻止保存/检查、合法自定义表达式保存并在重开后保留', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-cron')
    const create = await request.post('/api/jobs', { headers: bearer(token), data: { code, name: 'E2E Cron 作业' } })
    expect(create.status(), await create.text()).toBe(201)
    const putCalls: Request[] = []
    const validateCalls: Request[] = []
    page.on('request', (r) => {
      if (r.url().includes(`/api/jobs/${code}`) && r.method() === 'PUT') putCalls.push(r)
      if (r.url().includes(`/api/jobs/${code}/validate`) && r.method() === 'POST') validateCalls.push(r)
    })
    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('inspector-tab-settings').click()
    await expect(page.getByTestId('settings-schedule-kind')).toBeVisible({ timeout: 10_000 })

    // 选择 Cron 选项：Cron 定时
    await page.getByText('Cron 定时', { exact: true }).click()
    const cronInput = page.getByTestId('settings-cron')
    await expect(cronInput).toBeVisible()
    await expect(cronInput).toHaveValue('0 8 * * *')
    await expect(page.getByTestId('settings-cron-preset')).toBeVisible()
    // tooltip 帮助（Tooltip 不在主界面内联）：聚焦信息图标可见 5 段说明
    const help = page.getByTestId('settings-cron-help')
    await expect(help).toBeVisible()
    await help.focus()
    const tooltip = page.locator('.ant-tooltip-container').filter({ hasText: '常用 5 段' }).last()
    await expect(tooltip).toBeVisible({ timeout: 10_000 })
    await expect(tooltip).toContainText(/分 时 日 月 周/)
    await page.keyboard.press('Escape')

    // 快捷预设填充：每天 02:00 → 0 2 * * *
    await page.getByTestId('settings-cron-preset').click()
    await expect(page.getByRole('option', { name: '每天 02:00' })).toBeAttached({ timeout: 10_000 })
    // 下拉在 Inspector 内可能超出视口：用键盘选择上一项（当前值 0 8 * * * 为第 2 项 → 每天 02:00 第 1 项）
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(cronInput).toHaveValue('0 2 * * *')
    const preview = page.getByTestId('settings-cron-preview')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText(/接下来 3 次运行/)
    await expect(preview.locator('li')).toHaveCount(3)

    // 非法表达式：客户端错误提示 + 预览隐藏；保存/检查被阻止（无 PUT/validate 请求 + 错误提示）
    await cronInput.fill('61 * * * *')
    const cronError = page.getByTestId('settings-cron-error')
    await expect(cronError).toBeVisible({ timeout: 10_000 })
    await expect(cronError).not.toHaveText('')
    await expect(cronError).toHaveAttribute('role', 'alert')
    await expect(preview).toHaveCount(0)
    const putBefore = putCalls.length
    const validateBefore = validateCalls.length
    await page.getByTestId('editor-save').click()
    const saveErrorMsg = page.locator('.ant-message').last()
    await expect(saveErrorMsg).toBeVisible({ timeout: 10_000 })
    await expect(saveErrorMsg).toContainText(/格式有误|请先修正/)
    expect(putCalls.length, '非法 Cron 时保存不应发出 PUT').toBe(putBefore)
    await page.getByTestId('editor-validate').click()
    const validateErrorMsg = page.locator('.ant-message').last()
    await expect(validateErrorMsg).toBeVisible({ timeout: 10_000 })
    await expect(validateErrorMsg).toContainText(/格式有误|请先修正/)
    expect(validateCalls.length, '非法 Cron 时检查不应发出 validate 请求').toBe(validateBefore)

    // 合法自定义表达式：错误消失/预览恢复；保存 200 并落库
    await cronInput.fill('*/15 * * * *')
    await expect(cronError).toHaveCount(0, { timeout: 10_000 })
    await expect(preview).toBeVisible()
    await expect(preview.locator('li')).toHaveCount(3)
    const saveResp = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await page.getByTestId('editor-save').click()
    const saved = await saveResp
    expect(saved.status(), await saved.text()).toBe(200)
    // API 草稿已保存合法 cron
    const job = await (await request.get(`/api/jobs/${code}`, { headers: bearer(token) })).json()
    expect(job.draft.schedule).toMatchObject({ kind: 'cron', cron: '*/15 * * * *' })

    // 重新打开编辑器：Cron 选项/表达式/预览保留
    await page.reload()
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('inspector-tab-settings').click()
    await expect(page.getByTestId('settings-schedule-kind-0')).toContainText('Cron 定时')
    await expect(cronInput).toHaveValue('*/15 * * * *')
    await expect(preview).toBeVisible()
    await expect(preview.locator('li')).toHaveCount(3)
  }, 70_000)

  test('节点配置 x-help：general.code 关键字段显示信息图标（aria-label「<字段>说明」），悬停/键盘聚焦显示精简 x-help Tooltip；长技术 description 不再内联渲染；在线编辑入口仍存在', async ({ page }) => {
    await uiLogin(page)
    await page.goto('/jobs/new')
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('palette-item-general.code').click()
    const node = page.locator('[data-testid^="flow-node-"]').first()
    await expect(node).toBeVisible()
    const nodeTab = page.getByTestId('inspector-tab-node')
    if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click()
    // task-100：module_path raw 输入隐藏（由文件区承载），不再渲染「模块路径」标签/信息图标；长 description 也不内联
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    await expect(page.getByTestId('node-config-module_path-help')).toHaveCount(0)
    await expect(page.getByText('模块路径', { exact: true })).toHaveCount(0)
    await expect(page.getByText(/资产目录（EPS_ASSETS_DIR）内的模块相对路径/)).toHaveCount(0)
    await expect(page.getByText(/禁止绝对路径、\.\. 与反斜杠/)).toHaveCount(0)
    // 文件区可见
    await expect(page.getByTestId('node-asset-section')).toBeVisible({ timeout: 10_000 })
    // 键盘聚焦「入口函数」信息图标 → Tooltip 显示精简 x-help
    const entryHelp = page.getByTestId('node-config-entry-help')
    await expect(page.getByText('入口函数', { exact: true }).first()).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('button', { name: '入口函数说明' })).toBeVisible()
    await expect(entryHelp).toBeVisible()
    await entryHelp.focus()
    const tipEntry = page.locator('.ant-tooltip-container').filter({ hasText: '入口函数名，如 main 或 Task.run；需在代码中定义。' }).last()
    await expect(tipEntry).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')
    // 悬停「函数参数」信息图标 → 对应 x-help
    const paramsHelp = page.getByTestId('node-config-params-help')
    await expect(page.getByText('函数参数', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: '函数参数说明' })).toBeVisible()
    await expect(paramsHelp).toBeVisible()
    await paramsHelp.hover()
    const tipParams = page.locator('.ant-tooltip-container').filter({ hasText: '传给入口函数的参数（键值对）；与上游同名时以这里为准。' }).last()
    await expect(tipParams).toBeVisible({ timeout: 10_000 })
    // 入口函数/函数参数长 description 不内联
    await expect(page.getByText(/模块内的入口名（支持点号属性路径/)).toHaveCount(0)
    await expect(page.getByText(/传给入口函数的参数对象；运行器先对整份配置/)).toHaveCount(0)
    // 文件区在线编辑入口保持
    await expect(page.getByTestId('node-open-asset-editor')).toBeVisible()
  }, 50_000)
})
