import { expect, test } from '@playwright/test'
import { ADMIN_PASSWORD, ADMIN_USERNAME, apiLogin, bearer, uiLogin, unique } from './helpers.ts'

test.describe('登录与会话', () => {
  test('未登录访问受保护页面被重定向到 /login', async ({ page }) => {
    await page.goto('/jobs')
    await expect(page).toHaveURL(/\/login/)
    await expect(page.getByTestId('login-submit')).toBeVisible()
  })

  test('错误密码显示错误提示且停留在登录页', async ({ page }) => {
    await page.goto('/login')
    await page.locator('#login-username, [data-testid="login-username"]').first().fill(ADMIN_USERNAME)
    await page.locator('#login-password, [data-testid="login-password"]').first().fill('wrong-password-xyz')
    await page.getByTestId('login-submit').click()
    await expect(page.getByTestId('login-error')).toBeVisible()
    await expect(page).toHaveURL(/\/login/)
  })

  test('管理员登录进入作业列表，刷新保持会话，退出登录回到登录页', async ({ page }) => {
    await uiLogin(page)
    await expect(page).toHaveURL(/\/jobs/)
    await expect(page.getByTestId('jobs-search')).toBeVisible()
    await expect(page.getByRole('table').first()).toBeVisible()
    await page.reload()
    await expect(page).toHaveURL(/\/jobs/)
    await expect(page.getByRole('table').first()).toBeVisible()

    // 退出登录：用户菜单 → 退出登录
    await page.getByRole('button', { name: /用户菜单/ }).click()
    await page.getByRole('menuitem', { name: /退出登录/ }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
    await page.goto('/jobs')
    await expect(page).toHaveURL(/\/login/)
  })

  test('只读用户界面不提供新建作业、插件与系统管理入口', async ({ page, request }) => {
    const token = await apiLogin(request)
    const username = unique('e2e-viewer')
    const password = 'Viewer-Pass-2026!'
    const created = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E 只读用户', password, role: 'viewer' },
    })
    expect(created.status(), await created.text()).toBe(201)

    await uiLogin(page, username, password)
    await expect(page).toHaveURL(/\/jobs/)
    await expect(page.getByRole('table').first()).toBeVisible()
    await expect(page.getByTestId('jobs-create'), '只读用户不应看到新建作业按钮').toHaveCount(0)

    // 直接访问管理页也不出现管理操作入口
    await page.goto('/plugins')
    await page.waitForLoadState('networkidle').catch(() => {})
    await expect(page.getByTestId('plugins-install-open'), '只读用户不应看到安装插件入口').toHaveCount(0)
    await page.goto('/system')
    await page.waitForLoadState('networkidle').catch(() => {})
    await expect(page.getByTestId('user-create'), '只读用户不应看到创建用户入口').toHaveCount(0)
  })

  test('普通用户可在用户菜单修改自己的密码：校验原密码与最短 6 位，成功后保持登录，新密码可登录', async ({ page, request }) => {
    const token = await apiLogin(request)
    const username = unique('e2e-selfpw')
    const oldPassword = 'OldPass-2026!'
    const newPassword = 'NewPass-2026!'
    const created = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E 自助改密用户', password: oldPassword, role: 'viewer' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const userId = (await created.json()).id
    try {
      await uiLogin(page, username, oldPassword)
      await expect(page).toHaveURL(/\/jobs/)
      await page.getByRole('button', { name: /用户菜单/ }).click()
      await page.getByRole('menuitem', { name: /修改密码/ }).click()
      const dialog = page.getByRole('dialog', { name: '修改密码' })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByText('修改后当前登录保持有效，其他设备上的登录会失效。')).toBeVisible()
      await expect(dialog.getByText('新密码至少 6 位，不限制字符组成。')).toBeVisible()
      // 三个密码输入框的垂直间距一致（说明文字放在顶部提示，不撑高单个字段）。
      // 等待弹窗入场动画/布局稳定后再测量，避免在动画帧中取到瞬时位置。
      await expect.poll(async () => {
        const currentBox = await page.getByTestId('change-password-current').boundingBox()
        const newBox = await page.getByTestId('change-password-new').boundingBox()
        const confirmBox = await page.getByTestId('change-password-confirm').boundingBox()
        if (!currentBox || !newBox || !confirmBox) return Number.POSITIVE_INFINITY
        return Math.abs((newBox.y - currentBox.y) - (confirmBox.y - newBox.y))
      }, { timeout: 5_000, message: '三个密码输入框垂直间距应一致' }).toBeLessThanOrEqual(1)

      await page.getByTestId('change-password-current').fill(oldPassword)
      await page.getByTestId('change-password-new').fill('12345')
      await page.getByTestId('change-password-confirm').fill('12345')
      await dialog.getByTestId('change-password-submit').click()
      await expect(dialog.getByText('密码长度至少 6 位', { exact: true })).toBeVisible()

      await page.getByTestId('change-password-new').fill(newPassword)
      await page.getByTestId('change-password-confirm').fill(newPassword)
      await page.getByTestId('change-password-current').fill('WrongPass-2026!')
      await dialog.getByTestId('change-password-submit').click()
      await expect(dialog.getByText('原密码不正确，请重新输入')).toBeVisible()

      await page.getByTestId('change-password-current').fill(oldPassword)
      const changedResp = page.waitForResponse(
        (r) => r.url().endsWith('/api/auth/change-password') && r.request().method() === 'POST',
      )
      await dialog.getByTestId('change-password-submit').click()
      const changed = await changedResp
      expect(changed.status(), await changed.text()).toBe(200)
      await expect(dialog).toBeHidden()
      await expect(page).toHaveURL(/\/jobs/)
      await expect(page.getByRole('table').first()).toBeVisible()

      await page.getByRole('button', { name: /用户菜单/ }).click()
      await page.getByRole('menuitem', { name: /退出登录/ }).click()
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
      await page.getByTestId('login-username').fill(username)
      await page.getByTestId('login-password').fill(oldPassword)
      await page.getByTestId('login-submit').click()
      await expect(page.getByTestId('login-error')).toBeVisible()
      await page.getByTestId('login-password').fill(newPassword)
      await page.getByTestId('login-submit').click()
      await expect(page).toHaveURL(/\/jobs/)
    } finally {
      const adminToken = await apiLogin(request)
      await request.delete(`/api/users/${encodeURIComponent(String(userId))}`, { headers: bearer(adminToken) })
    }
  })

  test('普通用户可在用户菜单创建 Agent 访问令牌并用它访问 API；关闭后令牌不再显示，撤销后立即失效', async ({ page, request }) => {
    const token = await apiLogin(request)
    const username = unique('e2e-aitoken')
    const password = 'Viewer-Pass-2026!'
    const created = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E Agent 令牌用户', password, role: 'viewer' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const userId = (await created.json()).id
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await uiLogin(page, username, password)
      await expect(page).toHaveURL(/\/jobs/)
      await page.getByRole('button', { name: /用户菜单/ }).click()
      await page.getByRole('menuitem', { name: /Agent 接入/ }).click()
      const dialog = page.getByRole('dialog', { name: 'Agent 接入' })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('ai-token-empty')).toBeVisible()
      await expect(dialog.getByTestId('agent-skill-download')).toHaveAttribute('href', '/api/agent/skill/download')

      await dialog.getByTestId('ai-token-name').fill('我的 Agent')
      const createResp = page.waitForResponse(
        (r) => r.url().endsWith('/api/auth/ai-tokens') && r.request().method() === 'POST',
      )
      await dialog.getByTestId('ai-token-create').click()
      const createdResp = await createResp
      expect(createdResp.status(), await createdResp.text()).toBe(201)
      const secretInput = dialog.getByTestId('ai-token-secret')
      await expect(secretInput).toBeVisible()
      const aiToken = await secretInput.inputValue()
      expect(aiToken.startsWith('eps_ai_')).toBe(true)
      await expect(dialog.getByTestId('ai-token-row')).toHaveText('我的 Agent')
      await dialog.getByTestId('ai-token-copy-prompt').click()
      await expect(page.getByText('已复制接入提示词')).toBeVisible()
      const prompt = await page.evaluate(() => navigator.clipboard.readText())
      const origin = new URL(page.url()).origin
      expect(prompt).toContain(`下载 ${origin}/api/agent/skill/download`)
      expect(prompt).toContain('instance add')
      expect(prompt).toContain(`--server ${origin} --token-stdin --use`)
      expect(prompt).toContain(aiToken)
      expect(prompt).toMatch(/实例名：[A-Za-z0-9][A-Za-z0-9._-]{0,31}/)
      expect(prompt).toContain('instance list')
      expect(prompt).toContain('不要回显令牌')

      const meResp = await request.get('/api/auth/me', { headers: { authorization: `Bearer ${aiToken}` } })
      expect(meResp.status(), await meResp.text()).toBe(200)
      expect((await meResp.json()).user.username).toBe(username)
      const manifest = await request.get('/api/agent/skill/manifest')
      expect(manifest.status()).toBe(200)
      expect((await manifest.json()).version).toBeTruthy()

      // 关闭后重新打开：一次性明文不再显示，但令牌仍在列表中
      await dialog.getByTestId('ai-token-close').click()
      await expect(dialog).toBeHidden()
      await page.getByRole('button', { name: /用户菜单/ }).click()
      await page.getByRole('menuitem', { name: /Agent 接入/ }).click()
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('ai-token-secret')).toHaveCount(0)
      await expect(dialog.getByTestId('ai-token-row')).toHaveText('我的 Agent')

      // 撤销后令牌立即失效
      await dialog.getByTestId('ai-token-revoke').click()
      const revokeResp = page.waitForResponse(
        (r) => /\/api\/auth\/ai-tokens\/\d+$/.test(r.url()) && r.request().method() === 'DELETE',
      )
      await page.getByRole('button', { name: '撤销', exact: true }).last().click()
      expect((await revokeResp).status()).toBe(204)
      await expect(dialog.getByTestId('ai-token-empty')).toBeVisible()
      const after = await request.get('/api/auth/me', { headers: { authorization: `Bearer ${aiToken}` } })
      expect(after.status()).toBe(401)
    } finally {
      const adminToken = await apiLogin(request)
      await request.delete(`/api/users/${encodeURIComponent(String(userId))}`, { headers: bearer(adminToken) })
    }
  })

  test('创建令牌期间禁用关闭；撤销刚创建的令牌后一次性明文与提示词立即清除', async ({ page, request }) => {
    const token = await apiLogin(request)
    const username = unique('e2e-aitoken-close')
    const password = 'Viewer-Pass-2026!'
    const created = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E 令牌边界用户', password, role: 'viewer' },
    })
    expect(created.status(), await created.text()).toBe(201)
    const userId = (await created.json()).id
    try {
      await uiLogin(page, username, password)
      await page.getByRole('button', { name: /用户菜单/ }).click()
      await page.getByRole('menuitem', { name: /Agent 接入/ }).click()
      const dialog = page.getByRole('dialog', { name: 'Agent 接入' })
      await dialog.getByTestId('ai-token-name').fill('即将撤销')
      await page.route(
        '**/api/auth/ai-tokens',
        async (route) => {
          if (route.request().method() === 'POST') await new Promise<void>((resolve) => setTimeout(resolve, 400))
          await route.continue()
        },
        { times: 1 },
      )
      const createResp = page.waitForResponse(
        (r) => r.url().endsWith('/api/auth/ai-tokens') && r.request().method() === 'POST',
      )
      await dialog.getByTestId('ai-token-create').click()
      await expect(dialog.getByTestId('ai-token-close')).toBeDisabled()
      expect((await createResp).status()).toBe(201)
      await expect(dialog.getByTestId('ai-token-secret')).toBeVisible()

      await dialog.getByTestId('ai-token-revoke').click()
      const revokeResp = page.waitForResponse(
        (r) => /\/api\/auth\/ai-tokens\/\d+$/.test(r.url()) && r.request().method() === 'DELETE',
      )
      await page.getByRole('button', { name: '撤销', exact: true }).last().click()
      expect((await revokeResp).status()).toBe(204)
      await expect(dialog.getByTestId('ai-token-secret')).toHaveCount(0)
      await expect(dialog.getByTestId('ai-token-copy-prompt')).toHaveCount(0)
      await expect(dialog.getByTestId('ai-token-empty')).toBeVisible()
    } finally {
      const adminToken = await apiLogin(request)
      await request.delete(`/api/users/${encodeURIComponent(String(userId))}`, { headers: bearer(adminToken) })
    }
  })

  test('顶栏头像旁的「Agent 接入」入口在全站可见，打开 Skill 下载与访问令牌弹窗', async ({ page }) => {
    await uiLogin(page)
    await expect(page).toHaveURL(/\/jobs/)
    const entry = page.getByTestId('ai-entry')
    await expect(entry).toBeVisible()
    await expect(entry).toHaveAttribute('aria-label', 'Agent 接入')
    await entry.click()
    const dialog = page.getByRole('dialog', { name: 'Agent 接入' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('agent-skill-download')).toBeVisible()
    await expect(dialog.getByTestId('agent-skill-download')).toHaveAttribute('href', '/api/agent/skill/download')
    expect(await dialog.locator('code').evaluate((el) => Array.from(el.getClientRects()).length)).toBe(1)
    await dialog.getByTestId('ai-token-close').click()
    await expect(dialog).toBeHidden()

    // 不只作业页：换到其他页面入口仍在
    await page.goto('/runs')
    await expect(page.getByTestId('ai-entry')).toBeVisible()
    await page.getByTestId('ai-entry').click()
    await expect(page.getByRole('dialog', { name: 'Agent 接入' })).toBeVisible()
  })
})
