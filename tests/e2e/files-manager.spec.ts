/**
 * E2E：个人文件管理页（/files，nav-files）与跨用户隔离（task-106/108）。
 * - 所有已登录角色可管理自己的文件：列表/搜索/空态/加载/错误重试、上传到 files/<basename>、覆盖确认默认取消/Esc/确认带旧 sha、
 *   在线编辑固定路径（无 path 输入/load 按钮；冲突/未保存确认）、删除确认默认取消/Esc/danger 删除并刷新
 * - viewer/operator 可管理自己的文件但不能编辑作业；同逻辑路径不同用户内容互相隔离；picker 只列自己的文件 + 管理我的文件跳转
 * - web:files 组件禁用或 assets 插件停用：nav-files 消失、/files fallback；恢复后回来
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import {
  E2E_PORT,
  apiLogin,
  bearer,
  confirmModal,
  makeDraft,
  uiLogin,
  unique,
} from './helpers.ts'
import { ApiClient } from '../helpers/client.ts'

const BASE_URL = process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${process.env.EPS_E2E_PORT ?? E2E_PORT}`
const ASSETS = '@epscheduler/plugin-assets'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const SCHEDULER = '@epscheduler/plugin-scheduler'

function slugOf(path: string): string {
  return path.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function rowFor(page: Page, path: string) {
  return page.locator(`[data-testid="files-table"] [data-path="${path}"]`)
}

function folderRowFor(page: Page, dirPath: string) {
  return page.getByTestId(`files-folder-row-${slugOf(dirPath)}`)
}

function breadcrumbFor(page: Page, dirPath: string) {
  return page.getByTestId(`files-breadcrumb-${slugOf(dirPath)}`)
}

async function getAssetViaApi(request: APIRequestContext, token: string, path: string): Promise<any> {
  const res = await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function putAssetViaApi(request: APIRequestContext, token: string, path: string, content: string): Promise<any> {
  const res = await request.put('/api/assets/code', {
    headers: bearer(token),
    data: { path, content, expectedSha256: null },
  })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function createUserViaApi(request: APIRequestContext, token: string, role: 'viewer' | 'operator', prefix: string): Promise<{ username: string; password: string; id: number | string }> {
  const username = unique(prefix)
  const password = `${role}-Pass-2026!`
  const res = await request.post('/api/users', {
    headers: bearer(token),
    data: { username, displayName: `E2E 文件管理 ${role}`, password, role },
  })
  expect(res.status(), await res.text()).toBe(201)
  return { username, password, id: (await res.json()).id }
}

async function loginApi(username: string, password: string): Promise<ApiClient> {
  const client = new ApiClient(BASE_URL)
  const res = await client.login(username, password, 'bearer')
  expect(res.status, `API login ${username}`).toBe(200)
  return client
}

test.describe('个人文件管理（/files）与跨用户隔离', () => {
  test('admin：nav-files/标题/说明/运行时身份 InfoTip；加载/错误重试/空态/搜索无结果；上传合法与非法校验（上传后自动进入 files 目录）；同名覆盖默认焦点取消+Esc+取消不改+确认带旧 sha；在线编辑固定路径/未保存确认/保存刷新/冲突保护；819 删除确认默认焦点取消+Esc+取消不改+确认删除刷新', async ({ page, request }) => {
    const token = await apiLogin(request)
    const tag = unique('files_ui').replace(/[^A-Za-z0-9]/g, '')
    const file = `files_ui_${tag}.py`
    const path = `files/${file}`
    const v1 = 'def run(params):\n    return {"from": "files-page-v1"}\n'
    const v2 = 'def run(params):\n    return {"from": "files-page-v2"}\n'
    const v3 = 'def run(params):\n    return {"from": "files-page-v3-edited"}\n'
    const v4 = 'def run(params):\n    return {"from": "files-page-v4-server"}\n'
    const uiEdit = 'def run(params):\n    return {"from": "files-page-ui-conflict"}\n'
    const slug = slugOf(path)
    const puts: any[] = []
    page.on('request', (r) => {
      if (r.method() === 'PUT' && new URL(r.url()).pathname === '/api/assets/code') {
        try { puts.push(r.postDataJSON()) } catch { /* ignore */ }
      }
    })

    await uiLogin(page)
    await expect(page.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('nav-files').click()
    await expect(page).toHaveURL(/\/files$/, { timeout: 10_000 })
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('文件管理', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('管理自己的代码、脚本与作业配置文本；作业资源按作业隔离并随作业发布固定，我的共享仅你自己可见。')).toBeVisible()
    await expect(page.getByTestId('files-runtime-help')).toHaveAttribute('aria-label', '运行使用谁的文件说明')
    await page.getByTestId('files-runtime-help').focus()
    const tip = page.locator('.ant-tooltip-container').filter({ hasText: '测试运行使用当前操作人的文件；正式运行（含定时、外部触发）使用作业发布人的文件。' }).last()
    await expect(tip).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')

    // 1) 加载中（延迟）→ 列表
    let markStarted!: () => void
    let release!: () => void
    const started = new Promise<void>((res) => { markStarted = res })
    const gate = new Promise<void>((res) => { release = res })
    await page.route('**/api/assets/code/files*', async (route) => {
      markStarted()
      await gate
      await route.continue()
    })
    await page.reload()
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-scope-jobs')).toBeVisible()
    await expect(page.getByTestId('files-scope-personal')).toBeVisible()
    await page.getByTestId('files-scope-personal').click()
    await expect(page.getByTestId('files-loading')).toBeVisible({ timeout: 10_000 })
    await started
    const loaded = page.waitForResponse((r) => r.url().includes('/api/assets/code/files') && r.status() === 200)
    release()
    await loaded
    await page.unroute('**/api/assets/code/files*')
    await expect(page.getByTestId('files-table').or(page.getByTestId('files-empty'))).toBeVisible({ timeout: 10_000 })

    // 2) 错误 + 重试
    await page.route('**/api/assets/code/files*', (route) => route.fulfill({
      status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal_error', message: 'files failed' } }),
    }))
    await page.reload()
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-scope-personal').click()
    await expect(page.getByTestId('files-error')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-error')).toContainText('加载文件失败')
    await page.unroute('**/api/assets/code/files*')
    await page.getByTestId('files-retry').click()
    await expect(page.getByTestId('files-table').or(page.getByTestId('files-empty'))).toBeVisible({ timeout: 10_000 })

    // 3) 空态（拦截返回空列表）
    await page.route('**/api/assets/code/files*', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }),
    }))
    await page.reload()
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-scope-personal').click()
    const empty = page.getByTestId('files-empty')
    await expect(empty).toBeVisible({ timeout: 10_000 })
    await expect(empty).toContainText('还没有文件')
    await expect(empty).toContainText('上传代码或脚本文件；这些文件只有你能看到和使用。')
    await expect(page.getByTestId('files-empty-upload')).toBeVisible()
    await page.unroute('**/api/assets/code/files*')
    await page.reload()
    await expect(page.getByTestId('files-scope-jobs')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-table')).toBeVisible()

    // 4) 上传校验：扩展名/超大/非 UTF-8/NUL → 错误且无 PUT
    const uploadInput = page.getByTestId('files-upload-input')
    const uploadError = page.getByTestId('files-upload-error')
    const putCountBefore = puts.length
    await uploadInput.setInputFiles({ name: 'bad_ext.md', mimeType: 'text/markdown', buffer: Buffer.from('# md\n') })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('只支持')
    expect(puts.length, '非法扩展名不应 PUT').toBe(putCountBefore)
    await uploadInput.setInputFiles({ name: 'too_big_files.py', mimeType: 'text/x-python', buffer: Buffer.alloc(512 * 1024 + 1, 0x61) })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件超过 512 KB')
    expect(puts.length, '超大文件不应 PUT').toBe(putCountBefore)
    await uploadInput.setInputFiles({ name: 'bad_utf8_files.py', mimeType: 'text/x-python', buffer: Buffer.from([0xff, 0xfe, 0xfd, 0x80]) })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件不是 UTF-8 编码')
    expect(puts.length, '非 UTF-8 不应 PUT').toBe(putCountBefore)
    await uploadInput.setInputFiles({ name: 'has_nul_files.py', mimeType: 'text/x-python', buffer: Buffer.from('print(1)\u0000\n', 'utf8') })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件包含无法识别的二进制内容')
    expect(puts.length, '含 NUL 不应 PUT').toBe(putCountBefore)

    // 5) 合法上传 files/<basename>；列表出现（文件名/路径/语言/大小/时间）
    const up1 = page.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
    await uploadInput.setInputFiles({ name: file, mimeType: 'text/x-python', buffer: Buffer.from(v1, 'utf8') })
    expect((await up1).status()).toBe(200)
    expect(puts.at(-1)).toMatchObject({ path, content: v1, expectedSha256: null })
    const row = rowFor(page, path)
    await expect(row).toBeVisible({ timeout: 10_000 })
    await expect(row).toContainText(file)
    await expect(row).toContainText(path)
    await expect(row).toContainText('Python')
    expect((await getAssetViaApi(request, token, path)).content).toBe(v1)
    // 上传成功后自动进入 files 目录并清空搜索；提示保存在 files/ 目录
    await expect(page.getByTestId('files-breadcrumb')).toBeVisible()
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('files-upload-hint')).toContainText('上传的文件保存在 files/ 目录。')
    await expect(page.getByTestId('files-search')).toHaveAttribute('placeholder', '搜索当前目录')
    await expect(page.getByTestId('files-summary')).toContainText('当前目录：')

    // 搜索命中 / 无结果 / 清空恢复（仅当前目录）
    const search = page.getByTestId('files-search')
    await search.fill(`files_ui_${tag}`)
    await expect(row).toBeVisible()
    await search.fill('zzz_no_such_file_zzz')
    await expect(page.getByTestId('files-no-results')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-no-results')).toContainText('没有找到匹配的文件或目录')
    await search.fill('')
    await expect(row).toBeVisible()

    // 6) 同名覆盖确认：默认焦点取消；Esc 不改；取消不改；确认带旧 sha 覆盖生效
    const putsAfterFirst = puts.length
    await uploadInput.setInputFiles({ name: file, mimeType: 'text/x-python', buffer: Buffer.from(v2, 'utf8') })
    const overwrite = page.getByTestId('files-overwrite-confirm')
    await expect(overwrite).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(`覆盖已有文件「${file}」？`)).toBeVisible()
    await expect(overwrite).toContainText('上传会覆盖它的全部内容')
    await expect(overwrite).toContainText('再次运行时也会读到新内容')
    await expect(overwrite).toContainText('无法恢复')
    await expect(page.getByTestId('files-overwrite-cancel')).toBeFocused({ timeout: 5_000 })
    expect(puts.length, '确认前不应 PUT 覆盖').toBe(putsAfterFirst)
    await page.keyboard.press('Escape')
    await expect(overwrite).toBeHidden({ timeout: 10_000 })
    expect((await getAssetViaApi(request, token, path)).content, 'Esc 取消不改内容').toBe(v1)
    expect(puts.length, 'Esc 取消无 PUT').toBe(putsAfterFirst)

    await uploadInput.setInputFiles({ name: file, mimeType: 'text/x-python', buffer: Buffer.from(v2, 'utf8') })
    await expect(overwrite).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-overwrite-cancel').click()
    await expect(overwrite).toBeHidden({ timeout: 10_000 })
    expect((await getAssetViaApi(request, token, path)).content, '点击取消不改内容').toBe(v1)
    expect(puts.length, '取消覆盖无 PUT').toBe(putsAfterFirst)
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    await expect(row).toBeVisible()

    const shaV1 = (await getAssetViaApi(request, token, path)).sha256
    await uploadInput.setInputFiles({ name: file, mimeType: 'text/x-python', buffer: Buffer.from(v2, 'utf8') })
    await expect(overwrite).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-overwrite-ok')).toHaveText('覆盖文件')
    const overwriteResp = page.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
    await page.getByTestId('files-overwrite-ok').click()
    expect((await overwriteResp).status()).toBe(200)
    expect(puts.at(-1)).toMatchObject({ path, content: v2, expectedSha256: shaV1 })
    await expect(overwrite).toBeHidden({ timeout: 10_000 })
    await expect(row).toBeVisible()
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    expect((await getAssetViaApi(request, token, path)).content).toBe(v2)

    // 7) 在线编辑固定路径：无 path 输入/无 load 按钮；只读路径块显示 filename+完整路径；未保存确认默认继续编辑；保存后刷新
    await page.getByTestId(`files-edit-${slug}`).click()
    const editor = page.getByTestId('asset-editor')
    await expect(editor).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('dialog').filter({ hasText: '在线编辑文件' }).first()).toBeVisible()
    await expect(page.getByTestId('asset-editor-path')).toHaveCount(0)
    await expect(page.getByTestId('asset-editor-load')).toHaveCount(0)
    const locked = page.getByTestId('asset-editor-locked-path')
    await expect(locked).toBeVisible()
    await expect(locked).toContainText(file)
    await expect(locked).toContainText(path)
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(v2)
    // 未保存关闭确认
    await page.getByTestId('asset-editor-content').fill(v3)
    await page.getByTestId('asset-editor-cancel').click()
    const discardDialog = page.getByRole('dialog').filter({ hasText: '要放弃未保存的修改吗？' })
    await expect(discardDialog).toBeVisible({ timeout: 10_000 })
    await expect(discardDialog.getByRole('button', { name: '继续编辑' })).toBeFocused({ timeout: 5_000 })
    await discardDialog.getByRole('button', { name: '继续编辑' }).click()
    await expect(editor).toBeVisible()
    await page.getByTestId('asset-editor-cancel').click()
    await discardDialog.getByRole('button', { name: '放弃修改并关闭' }).click()
    await expect(editor).toBeHidden({ timeout: 10_000 })
    expect((await getAssetViaApi(request, token, path)).content, '放弃修改不保存').toBe(v2)
    // 重新打开并保存
    await page.getByTestId(`files-edit-${slug}`).click()
    await expect(editor).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(v2)
    await page.getByTestId('asset-editor-content').fill(v3)
    const saveEdit = page.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-save').click()
    expect((await saveEdit).status()).toBe(200)
    await expect(editor).toBeHidden({ timeout: 10_000 })
    await expect.poll(async () => (await getAssetViaApi(request, token, path)).content).toBe(v3)
    await expect(row).toBeVisible()
    // 冲突保护：编辑期间 API 覆盖服务端 → UI 保存 409，不覆盖，重新读取最新内容
    await page.getByTestId(`files-edit-${slug}`).click()
    await expect(editor).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(v3)
    await page.getByTestId('asset-editor-content').fill(uiEdit)
    const curSha = (await getAssetViaApi(request, token, path)).sha256
    const apiV4 = await request.put('/api/assets/code', { headers: bearer(token), data: { path, content: v4, expectedSha256: curSha } })
    expect(apiV4.status(), await apiV4.text()).toBe(200)
    const conflictResp = page.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-save').click()
    expect((await conflictResp).status()).toBe(409)
    await expect(page.getByTestId('asset-editor-error')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-error')).toContainText(/冲突|已被|修改|重新读取/)
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(uiEdit)
    expect((await getAssetViaApi(request, token, path)).content, '冲突不覆盖服务端').toBe(v4)
    await page.getByTestId('asset-editor-reload').click()
    await confirmModal(page)
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(v4, { timeout: 10_000 })
    await page.getByTestId('asset-editor-cancel').click()
    await expect(editor).toBeHidden({ timeout: 10_000 })
    expect((await getAssetViaApi(request, token, path)).content).toBe(v4)

    // 8) 删除：819×614 弹窗 footer 在视口内；默认焦点取消；Esc/取消不改；danger 删除 204 → 行消失/API 404
    await page.setViewportSize({ width: 819, height: 614 })
    await expect(row).toBeVisible({ timeout: 10_000 })
    await page.getByTestId(`files-delete-${slug}`).click()
    const delConfirm = page.getByTestId('files-delete-confirm')
    await expect(delConfirm).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(`删除文件「${file}」？`)).toBeVisible()
    await expect(delConfirm).toContainText('删除后无法恢复')
    await expect(delConfirm).toContainText('下次运行时可能会失败')
    await expect(page.getByTestId('files-delete-cancel')).toBeFocused({ timeout: 5_000 })
    await expect(page.getByTestId('files-delete-cancel')).toBeInViewport()
    await expect(page.getByTestId('files-delete-ok')).toBeInViewport()
    await expect(page.getByTestId('files-delete-ok')).toHaveText('删除文件')
    await page.keyboard.press('Escape')
    await expect(delConfirm).toBeHidden({ timeout: 10_000 })
    expect((await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })).status(), 'Esc 取消删除后文件仍在').toBe(200)
    await expect(row).toBeVisible()
    await page.getByTestId(`files-delete-${slug}`).click()
    await expect(delConfirm).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-delete-cancel').click()
    await expect(delConfirm).toBeHidden({ timeout: 10_000 })
    expect((await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })).status(), 'Esc 取消删除后文件仍在').toBe(200)
    await expect(row).toBeVisible()
    await page.getByTestId(`files-delete-${slug}`).click()
    await expect(delConfirm).toBeVisible({ timeout: 10_000 })
    const delResp = page.waitForResponse((r) => r.url().includes('/api/assets/code?path=') && r.request().method() === 'DELETE')
    await page.getByTestId('files-delete-ok').click()
    const delRes = await delResp
    expect(delRes.status()).toBe(204)
    await expect(delConfirm).toBeHidden({ timeout: 10_000 })
    await expect(row).toHaveCount(0, { timeout: 10_000 })
    expect((await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })).status(), '删除后 API GET 404').toBe(404)
    await expect(page.getByTestId('files-breadcrumb')).toBeVisible()
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    await page.setViewportSize({ width: 1440, height: 900 })
  }, 100_000)

  test('viewer/operator 可管理自己的文件；A/B 同逻辑路径隔离不可见；NodeAssetSection picker 仅列自己的文件 + 管理我的文件→/files（进入 files 目录后断言）', async ({ page, browser, request }) => {
    const token = await apiLogin(request)
    const tag = unique('iso').replace(/[^A-Za-z0-9]/g, '')
    const viewer = await createUserViaApi(request, token, 'viewer', `e2e-files-v-${tag}`)
    const operator = await createUserViaApi(request, token, 'operator', `e2e-files-o-${tag}`)
    const viewerClient = await loginApi(viewer.username, viewer.password)
    const operatorClient = await loginApi(operator.username, operator.password)

    // admin 自己的文件
    const adminKeep = `files/admin_keep_${tag}.py`
    const adminJob = `jobs/admin_jobs_${tag}.py`
    const samePath = `files/same_iso_${tag}.py`
    const sameAdmin = `def run(params):\n    return {"owner": "admin"}\n`
    const sameViewer = `def run(params):\n    return {"owner": "viewer"}\n`
    await putAssetViaApi(request, token, adminKeep, `def run(params):\n    return {"owner": "admin-only"}\n`)
    await putAssetViaApi(request, token, adminJob, `def run(params):\n    return {"owner": "admin-job-file"}\n`)
    await putAssetViaApi(request, token, samePath, sameAdmin)

    // viewer：/files 初始空态；上传自己的文件；在线编辑固定路径保存；同逻辑路径上传 viewer 内容；删除自己的文件
    const viewerCtx = await browser.newContext({ baseURL: BASE_URL })
    const viewerPage = await viewerCtx.newPage()
    const viewerFile = `viewer_own_${tag}.py`
    const viewerPath = `files/${viewerFile}`
    try {
      await uiLogin(viewerPage, viewer.username, viewer.password)
      await expect(viewerPage.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })
      await viewerPage.getByTestId('nav-files').click()
      await expect(viewerPage).toHaveURL(/\/files$/, { timeout: 10_000 })
      await expect(viewerPage.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
      // 新 viewer 与 admin 隔离：看不到 admin 的文件；初始可为空态
      await expect(viewerPage.getByTestId('files-empty').or(viewerPage.getByTestId('files-table'))).toBeVisible({ timeout: 10_000 })
      await expect(rowFor(viewerPage, adminKeep)).toHaveCount(0)
      await expect(rowFor(viewerPage, adminJob)).toHaveCount(0)
      await expect(rowFor(viewerPage, samePath)).toHaveCount(0)

      const v1 = 'def run(params):\n    return {"owner": "viewer-v1"}\n'
      const v2 = 'def run(params):\n    return {"owner": "viewer-v2"}\n'
      const upViewer = viewerPage.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
      await viewerPage.getByTestId('files-upload-input').setInputFiles({ name: viewerFile, mimeType: 'text/x-python', buffer: Buffer.from(v1, 'utf8') })
      expect((await upViewer).status()).toBe(200)
      await expect(rowFor(viewerPage, viewerPath)).toBeVisible({ timeout: 10_000 })
      expect((await viewerClient.get(`/api/assets/code?path=${encodeURIComponent(viewerPath)}`)).body.content).toBe(v1)

      // viewer 可在线编辑自己的文件（固定路径），保存生效
      const vSlug = slugOf(viewerPath)
      await viewerPage.getByTestId(`files-edit-${vSlug}`).click()
      await expect(viewerPage.getByTestId('asset-editor')).toBeVisible({ timeout: 10_000 })
      await expect(viewerPage.getByTestId('asset-editor-path')).toHaveCount(0)
      await expect(viewerPage.getByTestId('asset-editor-locked-path')).toContainText(viewerPath)
      await viewerPage.getByTestId('asset-editor-content').fill(v2)
      const saveViewer = viewerPage.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
      await viewerPage.getByTestId('asset-editor-save').click()
      expect((await saveViewer).status()).toBe(200)
      await expect(viewerPage.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })
      await expect.poll(async () => (await viewerClient.get(`/api/assets/code?path=${encodeURIComponent(viewerPath)}`)).body.content).toBe(v2)

      // viewer 上传同逻辑路径（与 admin 不同内容）→ 各自独立
      const upSame = viewerPage.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
      await viewerPage.getByTestId('files-upload-input').setInputFiles({ name: `same_iso_${tag}.py`, mimeType: 'text/x-python', buffer: Buffer.from(sameViewer, 'utf8') })
      expect((await upSame).status()).toBe(200)
      await expect(rowFor(viewerPage, samePath)).toBeVisible({ timeout: 10_000 })
      expect((await viewerClient.get(`/api/assets/code?path=${encodeURIComponent(samePath)}`)).body.content, 'viewer 看到自己的同路径内容').toBe(sameViewer)
      expect((await getAssetViaApi(request, token, samePath)).content, 'admin 同路径仍是自己的内容').toBe(sameAdmin)
      // viewer 不能读取 admin 独有文件（API 404）与不能访问列表里
      expect((await viewerClient.get(`/api/assets/code?path=${encodeURIComponent(adminKeep)}`)).status).toBe(404)

      // viewer 删除自己的文件：取消保留；确认后删除
      await viewerPage.getByTestId(`files-delete-${vSlug}`).click()
      await expect(viewerPage.getByTestId('files-delete-confirm')).toBeVisible({ timeout: 10_000 })
      await viewerPage.getByTestId('files-delete-cancel').click()
      await expect(viewerPage.getByTestId('files-delete-confirm')).toBeHidden({ timeout: 10_000 })
      await expect(rowFor(viewerPage, viewerPath)).toBeVisible()
      await viewerPage.getByTestId(`files-delete-${vSlug}`).click()
      const delViewer = viewerPage.waitForResponse((r) => r.url().includes('/api/assets/code?path=') && r.request().method() === 'DELETE')
      await viewerPage.getByTestId('files-delete-ok').click()
      expect((await delViewer).status()).toBe(204)
      await expect(rowFor(viewerPage, viewerPath)).toHaveCount(0, { timeout: 10_000 })
      expect((await viewerClient.get(`/api/assets/code?path=${encodeURIComponent(viewerPath)}`)).status).toBe(404)
      // viewer 不能新建作业（拥有文件管理权限不等于可编辑作业）
      const deniedJob = await viewerClient.post('/api/jobs', { code: unique('deny-v'), name: 'denied' })
      expect([403, 404]).toContain(deniedJob.status)
      // 保留一个 viewer-only 文件用于 admin picker 不可见断言
      const viewerOnly = `files/viewer_only_${tag}.py`
      expect((await viewerClient.put('/api/assets/code', { path: viewerOnly, content: 'def run(params):\n    return {"owner": "viewer-only"}\n', expectedSha256: null })).status).toBe(200)
    } finally {
      await viewerCtx.close()
    }

    // operator：独立 context，初始不看到 admin/viewer 文件；上传/删除自己的文件
    const opCtx = await browser.newContext({ baseURL: BASE_URL })
    const opPage = await opCtx.newPage()
    const opFile = `operator_own_${tag}.py`
    const opPath = `files/${opFile}`
    try {
      await uiLogin(opPage, operator.username, operator.password)
      await expect(opPage.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })
      await opPage.getByTestId('nav-files').click()
      await expect(opPage.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
      await expect(rowFor(opPage, adminKeep)).toHaveCount(0)
      await expect(rowFor(opPage, `files/viewer_only_${tag}.py`)).toHaveCount(0)
      const upOp = opPage.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
      await opPage.getByTestId('files-upload-input').setInputFiles({ name: opFile, mimeType: 'text/x-python', buffer: Buffer.from('def run(params):\n    return {"owner": "operator"}\n', 'utf8') })
      expect((await upOp).status()).toBe(200)
      await expect(rowFor(opPage, opPath)).toBeVisible({ timeout: 10_000 })
      expect((await operatorClient.get(`/api/assets/code?path=${encodeURIComponent(opPath)}`)).status).toBe(200)
      const opSlug = slugOf(opPath)
      await opPage.getByTestId(`files-delete-${opSlug}`).click()
      const delOp = opPage.waitForResponse((r) => r.url().includes('/api/assets/code?path=') && r.request().method() === 'DELETE')
      await opPage.getByTestId('files-delete-ok').click()
      expect((await delOp).status()).toBe(204)
      await expect(rowFor(opPage, opPath)).toHaveCount(0, { timeout: 10_000 })
      // 删除目录最后一项：保持当前目录，显示目录空态与可返回的面包屑
      await expect(opPage.getByTestId('files-dir-empty')).toBeVisible({ timeout: 10_000 })
      await expect(opPage.getByTestId('files-dir-empty')).toContainText('这个目录还是空的')
      await expect(opPage.getByTestId('files-dir-empty-upload')).toBeVisible()
      await expect(opPage.getByTestId('files-breadcrumb')).toBeVisible()
      await expect(breadcrumbFor(opPage, 'files')).toHaveAttribute('aria-current', 'page')
      await opPage.getByTestId('files-breadcrumb-root').click()
      await expect(opPage.getByTestId('files-scope-personal')).toBeVisible({ timeout: 10_000 })
      await opPage.getByTestId('files-scope-personal').click()
      await expect(opPage.getByTestId('files-empty')).toBeVisible({ timeout: 10_000 })
    } finally {
      await opCtx.close()
    }

    // admin：根只显示两个作用域；进入「我的共享」后才是个人目录树（files/jobs），不直接平铺文件
    await uiLogin(page)
    await page.goto('/files')
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-scope-jobs')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-scope-personal')).toBeVisible()
    await expect(page.getByTestId('files-breadcrumb-root')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('files-upload-hint')).toContainText('上传的文件保存在 files/ 目录。')
    for (const hiddenPath of [adminKeep, adminJob, samePath, `files/viewer_only_${tag}.py`, opPath]) {
      await expect(rowFor(page, hiddenPath)).toHaveCount(0)
    }
    // 根目录搜索深层文件名不显示子目录文件
    const rootSearch = page.getByTestId('files-search')
    await rootSearch.fill(`admin_jobs_${tag}.py`)
    await expect(page.getByTestId('files-no-results')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-no-results')).toContainText('没有找到匹配的文件或目录')
    await rootSearch.fill('')

    // 进入「我的共享」：现有个人目录树（files/jobs）与深层导航保持
    await page.getByTestId('files-scope-personal').click()
    await expect(breadcrumbFor(page, 'files')).toHaveCount(0) // 仍在个人作用域根
    await expect(page.getByTestId('files-breadcrumb-scope-personal')).toHaveAttribute('aria-current', 'page')
    await expect(folderRowFor(page, 'files')).toBeVisible({ timeout: 10_000 })
    await expect(folderRowFor(page, 'jobs')).toBeVisible()
    await expect(rowFor(page, adminKeep)).toHaveCount(0)
    await expect(rowFor(page, adminJob)).toHaveCount(0)
    await expect(rowFor(page, samePath)).toHaveCount(0)
    await expect(rowFor(page, `files/viewer_only_${tag}.py`)).toHaveCount(0)
    await expect(rowFor(page, opPath)).toHaveCount(0)
    const personalSearch = page.getByTestId('files-search')
    await personalSearch.fill(`admin_jobs_${tag}.py`)
    await expect(page.getByTestId('files-no-results')).toBeVisible({ timeout: 10_000 })
    await personalSearch.fill('')

    // 进入 files 目录：只显示 files 的直接文件
    await page.getByTestId('files-folder-files').click()
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('files-breadcrumb-scope-personal')).toBeVisible()
    await expect(page.getByTestId('files-breadcrumb-root')).toBeVisible()
    await expect(rowFor(page, adminKeep)).toBeVisible({ timeout: 10_000 })
    await expect(rowFor(page, samePath)).toBeVisible()
    await expect(rowFor(page, adminJob)).toHaveCount(0)
    await expect(rowFor(page, `files/viewer_only_${tag}.py`)).toHaveCount(0)
    await expect(rowFor(page, opPath)).toHaveCount(0)

    // 返回「我的共享」根，进入 jobs 目录：直接显示 jobs 的直接文件/直接子目录
    await page.getByTestId('files-breadcrumb-scope-personal').click()
    await expect(folderRowFor(page, 'jobs')).toBeVisible()
    await page.getByTestId('files-folder-jobs').click()
    await expect(breadcrumbFor(page, 'jobs')).toHaveAttribute('aria-current', 'page')
    await expect(rowFor(page, adminJob)).toBeVisible({ timeout: 10_000 })
    await expect(rowFor(page, adminKeep)).toHaveCount(0)
    await expect(rowFor(page, samePath)).toHaveCount(0)

    // 用 API 创建个人共享嵌套目录文件：jobs 目录直接显示子目录而非深层文件，进入子目录后才可见
    const nestedDir = `e2e_sub_${tag}`
    const nestedDirPath = `jobs/${nestedDir}`
    const nestedLeaf = `nested_${tag}.py`
    const nestedPath = `${nestedDirPath}/${nestedLeaf}`
    const nestedContent = 'def run(params):\n    return {"from": "nested-dir"}\n'
    await putAssetViaApi(request, token, nestedPath, nestedContent)
    await page.getByTestId('files-refresh').click()
    await expect(folderRowFor(page, nestedDirPath)).toBeVisible({ timeout: 10_000 })
    await expect(folderRowFor(page, nestedDirPath)).toContainText('文件夹')
    await expect(folderRowFor(page, nestedDirPath)).toContainText('1 个文件')
    await expect(folderRowFor(page, nestedDirPath)).toContainText(`${nestedDirPath}/`)
    await expect(rowFor(page, nestedPath)).toHaveCount(0)
    await page.getByTestId(`files-open-${slugOf(nestedDirPath)}`).click()
    await expect(breadcrumbFor(page, nestedDirPath)).toHaveAttribute('aria-current', 'page')
    await expect(breadcrumbFor(page, 'jobs')).toBeVisible()
    await expect(breadcrumbFor(page, 'jobs')).not.toHaveAttribute('aria-current', 'page')
    await expect(rowFor(page, nestedPath)).toBeVisible({ timeout: 10_000 })

    // 删除嵌套目录最后一项：当前目录显示 files-dir-empty，面包屑仍可返回祖先/根
    await page.getByTestId(`files-delete-${slugOf(nestedPath)}`).click()
    const nestedDel = page.waitForResponse((r) => r.url().includes('/api/assets/code?path=') && r.request().method() === 'DELETE')
    await page.getByTestId('files-delete-ok').click()
    expect((await nestedDel).status()).toBe(204)
    await expect(rowFor(page, nestedPath)).toHaveCount(0, { timeout: 10_000 })
    await expect(page.getByTestId('files-dir-empty')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-dir-empty')).toContainText('这个目录还是空的')
    await expect(page.getByTestId('files-dir-empty-upload')).toBeVisible()
    await expect(breadcrumbFor(page, nestedDirPath)).toHaveAttribute('aria-current', 'page')
    await page.getByTestId('files-breadcrumb-root').click()
    await expect(page.getByTestId('files-scope-jobs')).toBeVisible()
    expect((await getAssetViaApi(request, token, samePath)).content).toBe(sameAdmin)

    // NodeAssetSection：创建 general.code 草稿作业；文件区 link；picker 只列自己的文件 + 管理我的文件→/files
    const jobCode = unique('e2e-files-picker')
    const create = await request.post('/api/jobs', { headers: bearer(token), data: { code: jobCode, name: 'E2E 文件 picker' } })
    expect(create.status()).toBe(201)
    const putDraft = await request.put(`/api/jobs/${jobCode}`, {
      headers: bearer(token),
      data: makeDraft({ graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.code', title: '文件节点', config: { language: 'python' } }], edges: [], hooks: [] } }),
    })
    expect(putDraft.status()).toBe(200)
    await page.goto(`/jobs/${jobCode}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('flow-node-n1').click()
    const nodeTab = page.getByTestId('inspector-tab-node')
    if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
    await expect(page.getByTestId('node-asset-section')).toBeVisible({ timeout: 10_000 })
    const manage = page.getByTestId('node-asset-manage-files')
    await expect(manage).toBeVisible()
    await expect(manage).toHaveAttribute('href', '/files')
    // 默认作业作用域：picker 列出当前作业资源（该作业尚未有资源 → 空态），可切到「我的共享」
    await page.getByTestId('node-asset-pick').click()
    const picker = page.getByTestId('code-asset-picker')
    await expect(picker).toBeVisible({ timeout: 10_000 })
    await expect(picker).toContainText('仅显示当前作业资源')
    await expect(picker).toContainText('只列出当前作业的资源文件')
    await expect(page.getByTestId('code-asset-picker-empty')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('code-asset-picker-scope-personal').click()
    await expect(picker).toContainText('仅显示你自己的文件')
    await expect(picker).toContainText('只列出你自己的共享文件')
    const list = page.getByTestId('code-asset-picker-list')
    const adminOwnRow = list.locator(`[data-path="${adminKeep}"]`)
    await expect(adminOwnRow).toBeVisible({ timeout: 10_000 })
    await expect(list.locator(`[data-path="${adminJob}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="${samePath}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="files/viewer_only_${tag}.py"]`)).toHaveCount(0)
    const pickerManage = page.getByTestId('node-asset-picker-manage-files')
    await expect(pickerManage).toBeVisible()
    await expect(pickerManage).toHaveAttribute('href', '/files')
    await pickerManage.click()
    await expect(page).toHaveURL(/\/files$/, { timeout: 10_000 })
    await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
    // 重新加载回到作用域根：进入「我的共享」→ files 目录再断言同路径行
    await expect(page.getByTestId('files-scope-personal')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-scope-personal').click()
    await expect(folderRowFor(page, 'files')).toBeVisible({ timeout: 10_000 })
    await expect(rowFor(page, samePath)).toHaveCount(0)
    await page.getByTestId('files-folder-files').click()
    await expect(breadcrumbFor(page, 'files')).toHaveAttribute('aria-current', 'page')
    await expect(rowFor(page, samePath)).toBeVisible()
    await expect(rowFor(page, adminKeep)).toBeVisible()

    // 作业资源作用域：进入作业后列出其 jobs/ 目录树；用 API 写入作业资源并验证浏览/编辑/删除/空态与面包屑
    const jobResourcePath = 'jobs/nested/job_only.py'
    const putJobResource = await request.put(`/api/jobs/${jobCode}/resources`, {
      headers: bearer(token),
      data: { path: jobResourcePath, content: 'def run(params):\n    return {"from": "job-resource"}\n', expectedSha256: null },
    })
    expect(putJobResource.status(), await putJobResource.text()).toBe(200)
    await page.getByTestId('files-breadcrumb-root').click()
    await page.getByTestId('files-scope-jobs').click()
    await expect(page.getByTestId(`files-job-row-${slugOf(jobCode)}`)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId(`files-job-row-${slugOf(jobCode)}`)).toContainText(jobCode)
    await expect(page.getByTestId(`files-job-row-${slugOf(jobCode)}`)).toContainText('1 个资源', { timeout: 10_000 })
    // 根搜索当前目录（作业名）命中；搜索深层路径不显示文件
    await page.getByTestId('files-search').fill('job_only')
    await expect(page.getByTestId('files-no-results')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('files-search').fill('')
    await page.getByTestId(`files-job-${slugOf(jobCode)}`).click()
    await expect(page.getByTestId(`files-breadcrumb-job-${slugOf(jobCode)}`)).toHaveAttribute('aria-current', 'page')
    await expect(folderRowFor(page, 'jobs')).toBeVisible({ timeout: 10_000 })
    await expect(rowFor(page, jobResourcePath)).toHaveCount(0)
    await page.getByTestId('files-folder-jobs').click()
    await expect(folderRowFor(page, 'jobs/nested')).toBeVisible({ timeout: 10_000 })
    await expect(rowFor(page, jobResourcePath)).toHaveCount(0)
    await page.getByTestId('files-folder-jobs-nested').click()
    await expect(page.getByTestId(`files-row-${slugOf(jobResourcePath)}`)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-breadcrumb')).toBeVisible()
    await expect(page.getByTestId('files-summary')).toContainText('作业资源随作业发布并固定')
    await expect(page.getByTestId('files-upload-hint')).toContainText('当前作业的 jobs/nested/ 目录')
    await expect(page.getByTestId('files-breadcrumb-root')).toBeVisible()
    // 作业作用域在线编辑：走 job resource API，不出现真实路径输入
    await page.getByTestId(`files-edit-${slugOf(jobResourcePath)}`).click()
    await expect(page.getByTestId('asset-editor')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-path')).toHaveCount(0)
    await expect(page.getByTestId('asset-editor-locked-path')).toContainText(`job://${jobResourcePath}`)
    const jobSave = page.waitForResponse((r) => r.url().includes(`/api/jobs/${jobCode}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-content').fill('def run(params):\n    return {"from": "job-resource-v2"}\n')
    await page.getByTestId('asset-editor-save').click()
    expect((await jobSave).status()).toBe(200)
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })
    await expect(page.getByTestId(`files-row-${slugOf(jobResourcePath)}`)).toBeVisible({ timeout: 10_000 })

    // 作业目录内搜索：仅过滤当前目录，命中/无结果/清空恢复
    const jobSearch = page.getByTestId('files-search')
    await jobSearch.fill('job_only')
    await expect(page.getByTestId(`files-row-${slugOf(jobResourcePath)}`)).toBeVisible()
    await jobSearch.fill('zzz_no_such_job_file')
    await expect(page.getByTestId('files-no-results')).toBeVisible({ timeout: 10_000 })
    await jobSearch.fill('')
    await expect(page.getByTestId(`files-row-${slugOf(jobResourcePath)}`)).toBeVisible()

    // 作业目录在线新建（上传文本）→ 走作业资源 API，出现在当前目录
    const jobUploadName = `job_upload_${tag}.json`
    const jobUploadPath = `jobs/nested/${jobUploadName}`
    const jobUploadContent = '{"from": "job-upload"}\n'
    const jobUploadResp = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${jobCode}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('files-upload-input').setInputFiles({ name: jobUploadName, mimeType: 'text/x-python', buffer: Buffer.from(jobUploadContent, 'utf8') })
    expect((await jobUploadResp).status()).toBe(200)
    await expect(page.getByTestId(`files-row-${slugOf(jobUploadPath)}`)).toBeVisible({ timeout: 10_000 })
    const uploadedJobResource = await request.get(`/api/jobs/${jobCode}/resources?path=${encodeURIComponent(jobUploadPath)}`, { headers: bearer(token) })
    expect(uploadedJobResource.status(), await uploadedJobResource.text()).toBe(200)
    expect((await uploadedJobResource.json()).content).toBe(jobUploadContent)

    // 任意扩展名的作业文本资源可在线编辑（固定路径 job://，不按节点语言限制扩展名；提示草稿/发布快照语义）
    await page.getByTestId(`files-edit-${slugOf(jobUploadPath)}`).click()
    await expect(page.getByTestId('asset-editor')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-locked-path')).toContainText(`job://${jobUploadPath}`)
    await expect(page.getByTestId('asset-editor')).toContainText('保存到作业草稿')
    await expect(page.getByTestId('asset-editor')).toContainText('重新发布后生效')
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(jobUploadContent, { timeout: 10_000 })
    const jobUploadSave = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${jobCode}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-content').fill('{"from": "job-upload-v2"}\n')
    await page.getByTestId('asset-editor-save').click()
    expect((await jobUploadSave).status()).toBe(200)
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })
    await expect(page.getByTestId(`files-row-${slugOf(jobUploadPath)}`)).toBeVisible({ timeout: 10_000 })
    expect((await (await request.get(`/api/jobs/${jobCode}/resources?path=${encodeURIComponent(jobUploadPath)}`, { headers: bearer(token) })).json()).content).toBe('{"from": "job-upload-v2"}\n')

    // 上传文件删除确认走作业资源 API；再删除原来的迁移文件 → 作业目录空态
    await page.getByTestId(`files-delete-${slugOf(jobUploadPath)}`).click()
    const jobUploadDel = page.waitForResponse((r) => r.url().includes(`/api/jobs/${jobCode}/resources?path=`) && r.request().method() === 'DELETE')
    await page.getByTestId('files-delete-ok').click()
    expect((await jobUploadDel).status()).toBe(204)
    await expect(page.getByTestId(`files-row-${slugOf(jobUploadPath)}`)).toHaveCount(0, { timeout: 10_000 })
    await page.getByTestId(`files-delete-${slugOf(jobResourcePath)}`).click()
    const jobDel = page.waitForResponse((r) => r.url().includes(`/api/jobs/${jobCode}/resources?path=`) && r.request().method() === 'DELETE')
    await page.getByTestId('files-delete-ok').click()
    expect((await jobDel).status()).toBe(204)
    await expect(page.getByTestId('files-dir-empty')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('files-breadcrumb-root')).toBeVisible()
    await page.getByTestId('files-breadcrumb-root').click()
    await expect(page.getByTestId('files-scope-jobs')).toBeVisible({ timeout: 10_000 })

    // 旧无前缀配置仍为个人共享引用：徽标可见；迁移先 dry-run 预览，取消不改；确认后改写草稿并保留原个人文件
    const legacyCode = unique('e2e-files-migrate')
    const legacyCreate = await request.post('/api/jobs', { headers: bearer(token), data: { code: legacyCode, name: 'E2E 旧个人文件引用迁移' } })
    expect(legacyCreate.status(), await legacyCreate.text()).toBe(201)
    const legacyDraft = await request.put(`/api/jobs/${legacyCode}`, {
      headers: bearer(token),
      data: makeDraft({ graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.code', title: '旧引用节点', config: { module_path: adminKeep, entry: 'run', language: 'python' } }], edges: [], hooks: [] } }),
    })
    expect(legacyDraft.status(), await legacyDraft.text()).toBe(200)
    await page.goto(`/jobs/${legacyCode}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('flow-node-n1').click()
    const legacyNodeTab = page.getByTestId('inspector-tab-node')
    if (await legacyNodeTab.isVisible().catch(() => false)) await legacyNodeTab.click().catch(() => {})
    await expect(page.getByTestId('node-asset-section')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('node-asset-current-path')).toContainText(adminKeep.split('/').pop()!)
    await expect(page.getByTestId('node-asset-current-full-path')).toContainText(adminKeep)
    await expect(page.getByTestId('node-asset-current-full-path')).not.toContainText('job://')
    await expect(page.getByTestId('node-asset-legacy-badge')).toBeVisible()
    await expect(page.getByTestId('node-asset-legacy-badge')).toContainText('个人共享文件')
    await page.getByTestId('node-asset-migrate').click()
    const migratePreview = page.getByTestId('node-asset-migrate-preview')
    await expect(migratePreview).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('node-asset-migrate-from')).toContainText(adminKeep)
    await expect(page.getByTestId('node-asset-migrate-to')).toContainText(`job://${adminKeep}`)
    await page.getByTestId('node-asset-migrate-cancel').click()
    await expect(migratePreview).toBeHidden({ timeout: 10_000 })
    await expect(page.getByTestId('node-asset-current-full-path')).not.toContainText('job://')
    await page.getByTestId('node-asset-migrate').click()
    await expect(migratePreview).toBeVisible({ timeout: 10_000 })
    const migrateResp = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${legacyCode}/resources/migrate`) && r.request().method() === 'POST')
    await page.getByTestId('node-asset-migrate-confirm').click()
    expect((await migrateResp).status()).toBe(200)
    await expect(migratePreview).toBeHidden({ timeout: 10_000 })
    await expect(page.getByTestId('node-asset-current-full-path')).toContainText(`job://${adminKeep}`)
    await expect(page.getByTestId('node-asset-legacy-badge')).toHaveCount(0)
    const legacyDetail = await (await request.get(`/api/jobs/${legacyCode}`, { headers: bearer(token) })).json()
    expect(legacyDetail.draft.graph.nodes[0].config.module_path).toBe(`job://${adminKeep}`)
    const originalPersonal = await request.get(`/api/assets/code?path=${encodeURIComponent(adminKeep)}`, { headers: bearer(token) })
    expect(originalPersonal.status(), '迁移不删除原个人共享文件').toBe(200)
    const migratedJobResource = await request.get(`/api/jobs/${legacyCode}/resources?path=${encodeURIComponent(adminKeep)}`, { headers: bearer(token) })
    expect(migratedJobResource.status(), await migratedJobResource.text()).toBe(200)
    expect((await migratedJobResource.json()).content).toBe((await originalPersonal.json()).content)
  }, 90_000)

  test('web:files 组件禁用 / assets 插件停用：nav-files 消失、/files 走 BuiltinPageHost fallback；恢复后导航与文件页回来', async ({ page, request }) => {
    const token = await apiLogin(request)
    const auth = bearer(token)
    let filesCompDisabled = false
    let pluginChainDisabled = false
    try {
      await uiLogin(page)
      await expect(page.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })
      await page.goto('/files')
      await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })

      // 1) 禁用 web:files 组件（api:assets 仍启用）：nav-files 隐藏；/files fallback /jobs
      const disFiles = await request.post('/api/plugins/components/disable', { headers: auth, data: { name: ASSETS, component: 'web:files' } })
      expect(disFiles.status(), await disFiles.text()).toBe(200)
      filesCompDisabled = true
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-files')).toHaveCount(0)
      await page.goto('/files')
      await expect(page).toHaveURL(/\/jobs$/, { timeout: 10_000 })
      await expect(page.getByTestId('jobs-table')).toBeVisible({ timeout: 10_000 })
      // 恢复 web:files → nav-files 与 /files 回来
      expect((await request.post('/api/plugins/components/enable', { headers: auth, data: { name: ASSETS, component: 'web:files' } })).status()).toBe(200)
      filesCompDisabled = false
      await page.goto('/files')
      await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })

      // 2) 停用 assets 插件（按依赖链 scheduler→runs→jobs→assets）：nav-files 消失 & /files fallback（非 /files）
      for (const name of [SCHEDULER, '@epscheduler/plugin-backfill', RUNS, JOBS, ASSETS]) {
        const res = await request.post('/api/plugins/disable', { headers: auth, data: { name } })
        expect(res.status(), `停用 ${name}：${await res.text()}`).toBe(200)
      }
      pluginChainDisabled = true
      await page.goto('/jobs')
      await expect(page.getByTestId('nav-files')).toHaveCount(0)
      await page.goto('/files')
      await expect(page).not.toHaveURL(/\/files$/, { timeout: 10_000 })
      await expect(page).toHaveURL(/\/(alerts|catalog|plugins|settings)$/, { timeout: 10_000 })
      await expect(page.getByTestId('files-page')).toHaveCount(0)
      await expect(page.getByTestId('nav-files')).toHaveCount(0)
      // 按依赖顺序恢复：assets → jobs → runs → scheduler
      for (const name of [ASSETS, JOBS, RUNS, '@epscheduler/plugin-backfill', SCHEDULER]) {
        const res = await request.post('/api/plugins/enable', { headers: auth, data: { name } })
        expect(res.status(), `启用 ${name}：${await res.text()}`).toBe(200)
      }
      pluginChainDisabled = false
      await page.goto('/files')
      await expect(page.getByTestId('files-page')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId('nav-files')).toBeVisible({ timeout: 10_000 })
    } finally {
      if (filesCompDisabled) {
        try { await request.post('/api/plugins/components/enable', { headers: auth, data: { name: ASSETS, component: 'web:files' } }) } catch { /* ignore */ }
      }
      if (pluginChainDisabled) {
        for (const name of [ASSETS, JOBS, RUNS, '@epscheduler/plugin-backfill', SCHEDULER]) {
          try { await request.post('/api/plugins/enable', { headers: auth, data: { name } }) } catch { /* ignore */ }
        }
      }
    }
  }, 70_000)
})
