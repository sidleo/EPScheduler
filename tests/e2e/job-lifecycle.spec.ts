import { expect, test } from '@playwright/test'
import { ADMIN_USERNAME, E2E_PORT, apiLogin, bearer, confirmModal, uiLogin, unique, waitRunViaApi } from './helpers.ts'

const BASE_URL = process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.EPS_E2E_PORT ?? E2E_PORT}`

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

  test('作业负责人/授权：未授权用户看不到作业；授权后只读可见；负责人/管理员在作业设置中管理访问权限', async ({ page, browser, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-access')
    const created = await request.post('/api/jobs', {
      headers: bearer(token),
      data: { code, name: 'E2E 访问控制作业' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const username = unique('e2e-access-editor')
    const password = 'Access-Pass-2026!'
    const createdUser = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E 授权编辑者', password, role: 'editor' },
    })
    expect(createdUser.status(), await createdUser.text()).toBe(201)
    const editorUser = await createdUser.json()

    const editorContext = await browser.newContext({ baseURL: BASE_URL })
    const editorPage = await editorContext.newPage()
    try {
      await uiLogin(editorPage, username, password)
      await editorPage.goto('/jobs')
      await expect(editorPage.getByTestId('jobs-table')).toBeVisible()
      await expect(editorPage.getByTestId(`job-row-${code}`)).toHaveCount(0)
      await editorPage.goto(`/jobs/${code}`)
      await expect(editorPage.getByText('没有找到这个作业')).toBeVisible()

      const grant = await request.put(`/api/jobs/${code}/access`, {
        headers: bearer(token),
        data: { authorizedUserIds: [editorUser.id] },
      })
      expect(grant.status(), await grant.text()).toBe(200)
      await editorPage.goto('/jobs')
      await expect(editorPage.getByTestId(`job-row-${code}`)).toBeVisible()
      await editorPage.goto(`/jobs/${code}`)
      await expect(editorPage.getByTestId('editor-canvas')).toBeVisible()
      await editorPage.getByTestId('inspector-tab-settings').click()
      await expect(editorPage.getByTestId('job-access-section')).toBeVisible()
      await expect(editorPage.getByTestId('job-access-owner-readonly')).toContainText(ADMIN_USERNAME)
      await expect(editorPage.getByTestId('job-access-users-readonly')).toContainText(username)
      await expect(editorPage.getByTestId('job-access-save')).toHaveCount(0)
    } finally {
      await editorContext.close()
    }

    // 管理员在作业设置中把负责人转让给刚被授权的编辑者。
    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible()
    await page.getByTestId('inspector-tab-settings').click()
    await expect(page.getByTestId('job-access-section')).toBeVisible()
    await expect(page.getByTestId('job-access-owner-readonly')).toHaveCount(0)
    await page.getByTestId('job-access-owner').click()
    await page
      .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
      .filter({ hasText: username })
      .first()
      .click()
    const saveResp = page.waitForResponse(
      (r) => r.url().includes(`/api/jobs/${code}/access`) && r.request().method() === 'PUT',
    )
    await page.getByTestId('job-access-save').click()
    const saved = await saveResp
    expect(saved.status(), await saved.text()).toBe(200)
    const detail = await (await request.get(`/api/jobs/${code}`, { headers: bearer(token) })).json()
    expect(detail.owner).toBe(username)
    expect(detail.ownerUserId).toBe(editorUser.id)

    // 非管理员负责人（editor）即使没有管理员角色，也能在访问权限区保存授权成员。
    const ownerContext = await browser.newContext({ baseURL: BASE_URL })
    const ownerPage = await ownerContext.newPage()
    try {
      await uiLogin(ownerPage, username, password)
      await ownerPage.goto(`/jobs/${code}`)
      await expect(ownerPage.getByTestId('editor-canvas')).toBeVisible()
      await ownerPage.getByTestId('inspector-tab-settings').click()
      await expect(ownerPage.getByTestId('job-access-owner')).toBeVisible()
      await expect(ownerPage.getByTestId('job-access-owner-readonly')).toHaveCount(0)
      await ownerPage.getByTestId('job-access-users').click()
      await ownerPage
        .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
        .filter({ hasText: ADMIN_USERNAME })
        .first()
        .click()
      await ownerPage.keyboard.press('Escape')
      await expect(ownerPage.getByTestId('job-access-save')).toBeEnabled()
      const saveResp2 = ownerPage.waitForResponse(
        (r) => r.url().includes(`/api/jobs/${code}/access`) && r.request().method() === 'PUT',
      )
      await ownerPage.getByTestId('job-access-save').click()
      const saved2 = await saveResp2
      expect(saved2.status(), await saved2.text()).toBe(200)
      const detail2 = await (await request.get(`/api/jobs/${code}`, { headers: bearer(token) })).json()
      expect(detail2.authorizations.some((a: any) => a.username === ADMIN_USERNAME)).toBe(true)

      // 非管理员负责人把负责人转给他人且未把自己加入授权成员：先二次确认，确认后失去可见性并回到作业列表。
      await ownerPage.getByTestId('job-access-owner').click()
      await ownerPage
        .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden):visible')
        .last()
        .locator('.ant-select-item-option')
        .filter({ hasText: ADMIN_USERNAME })
        .first()
        .click()
      await expect(ownerPage.getByTestId('job-access-save')).toBeEnabled()
      const transferResp = ownerPage.waitForResponse(
        (r) => r.url().includes(`/api/jobs/${code}/access`) && r.request().method() === 'PUT',
      )
      await ownerPage.getByTestId('job-access-save').click()
      const confirm = ownerPage.locator('.ant-modal-confirm')
      await expect(confirm).toBeVisible()
      await expect(confirm).toContainText('转让后你将不再拥有这个作业的访问权限')
      await confirm.getByRole('button', { name: '确认转让' }).click()
      const transferred = await transferResp
      expect(transferred.status(), await transferred.text()).toBe(200)
      await expect(ownerPage).toHaveURL(/\/jobs$/)
    } finally {
      await ownerContext.close()
    }
  })
})
