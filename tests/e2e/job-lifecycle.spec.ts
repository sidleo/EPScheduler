import { expect, test } from '@playwright/test'
import { apiLogin, confirmModal, uiLogin, unique, waitRunViaApi } from './helpers.ts'

test.describe('作业全流程（真实后端）', () => {
  test('建作业→编辑器加节点→保存→校验→发布→测试运行→启用→真实运行→运行历史', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-flow')

    await uiLogin(page)
    await expect(page).toHaveURL(/\/jobs/)
    await page.getByTestId('jobs-create').click()
    const dialog = page.getByRole('dialog', { name: '新建作业' })
    await expect(dialog).toBeVisible()
    await page.getByTestId('job-create-code').fill(code)
    await page.getByTestId('job-create-name').fill('E2E 全流程作业')
    const createResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/jobs') && r.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: '创建作业' }).click()
    expect((await createResp).status()).toBe(201)

    // 创建后进入编辑器
    await expect(page).toHaveURL(new RegExp(`/jobs/${code}`))
    await expect(page.getByTestId('editor-canvas')).toBeVisible()

    // 从节点面板点击添加 general.noop
    await page.getByTestId('palette-item-general.noop').click()
    const node = page.locator('[data-testid^="flow-node-"]').first()
    await expect(node).toBeVisible()
    const nodeKey = ((await node.getAttribute('data-testid')) ?? '').replace('flow-node-', '')
    expect(nodeKey.length).toBeGreaterThan(0)

    // 保存草稿
    const saveResp = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT',
    )
    await page.getByTestId('editor-save').click()
    expect((await saveResp).status()).toBe(200)

    // 校验
    const validateResp = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${code}/validate`) && r.request().method() === 'POST',
    )
    await page.getByTestId('editor-validate').click()
    const validateJson = await (await validateResp).json()
    expect(validateJson.ok, `校验应通过：${JSON.stringify(validateJson)}`).toBe(true)

    // 发布：填写发布说明并确认
    await page.getByTestId('editor-publish').click()
    await expect(page.getByTestId('publish-message')).toBeVisible()
    await page.getByTestId('publish-message').fill('e2e publish')
    const publishResp = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${code}/publish`) && r.request().method() === 'POST',
    )
    await page.getByRole('dialog').getByRole('button', { name: /^发布第 \d+ 次修订$/ }).click()
    const publishRes = await publishResp
    expect(publishRes.status(), await publishRes.text()).toBe(200)
    await expect(page.getByTestId('publish-message')).toBeHidden({ timeout: 10_000 }).catch(() => {})

    // 测试运行：参数弹窗 → 开始测试运行 → 跳转运行详情
    const testRunResp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/jobs/${code}/runs`) && r.request().method() === 'POST',
    )
    await page.getByTestId('editor-run-test').click()
    await expect(page.getByTestId('run-params')).toBeVisible()
    await page.getByTestId('run-submit').click()
    const testRunRes = await testRunResp
    expect(testRunRes.status(), await testRunRes.text()).toBe(201)
    const testRun = await testRunRes.json()
    await expect(page).toHaveURL(new RegExp(`/runs/${code}/${testRun.runSeq}`))
    await expect(page.getByTestId(`run-node-${nodeKey}`)).toBeVisible()
    await expect(page.getByTestId('run-log')).toBeVisible()

    const doneTest = await waitRunViaApi(request, token, code, testRun.runSeq)
    expect(doneTest.status, `测试运行应成功：${JSON.stringify(doneTest)}`).toBe('success')
    await page.reload()
    await expect(page.getByTestId(`run-node-${nodeKey}`)).toContainText(/成功|success/i)

    // 回到编辑器启用作业（确认弹窗）
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-toggle')).toBeVisible()
    const enableResp = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${code}/enable`) && r.request().method() === 'POST',
    )
    await page.getByTestId('editor-toggle').click()
    await confirmModal(page)
    expect((await enableResp).status()).toBe(200)

    // 真实运行：参数弹窗 → 下一步 → 危险确认 → 跳转运行详情
    const realRunResp = page.waitForResponse(
      (r) => r.url().endsWith(`/api/jobs/${code}/runs`) && r.request().method() === 'POST',
    )
    await page.getByTestId('editor-run-real').click()
    await expect(page.getByTestId('run-params')).toBeVisible()
    await page.getByTestId('run-next').click()
    await expect(page.getByTestId('run-confirm-real')).toBeVisible()
    await page.getByTestId('run-confirm-real').click()
    const realRunRes = await realRunResp
    expect(realRunRes.status(), await realRunRes.text()).toBe(201)
    const realRun = await realRunRes.json()
    await expect(page).toHaveURL(new RegExp(`/runs/${code}/${realRun.runSeq}`))
    const doneReal = await waitRunViaApi(request, token, code, realRun.runSeq)
    expect(doneReal.status, `真实运行应成功：${JSON.stringify(doneReal)}`).toBe('success')
    expect(doneReal.revisionNo).toBe(1)
    expect(doneReal.triggerType).toBe('manual_real')

    // 运行历史列表包含该作业
    await page.goto('/runs')
    await expect(page.getByText(code).first()).toBeVisible({ timeout: 15_000 })
    // 作业列表也能看到该作业行
    await page.goto('/jobs')
    await expect(page.getByTestId(`job-row-${code}`)).toBeVisible({ timeout: 15_000 })
  })
})
