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
})
