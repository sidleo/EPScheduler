import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import {
  apiLogin,
  bearer,
  confirmModal,
  inputFor,
  makeDraft,
  uiLogin,
  unique,
  waitRunViaApi,
} from './helpers.ts'

async function selectNode(page: Page, nodeKey: string): Promise<void> {
  await expect(page.getByTestId(`flow-node-${nodeKey}`)).toBeVisible({ timeout: 12_000 })
  await page.getByTestId(`flow-node-${nodeKey}`).click()
  const nodeTab = page.getByTestId('inspector-tab-node')
  if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
}

async function createDraftJob(request: APIRequestContext, token: string, code: string, draft: Record<string, unknown>): Promise<void> {
  const headers = bearer(token)
  const create = await request.post('/api/jobs', { headers, data: { code, name: `E2E ${code}` } })
  expect(create.status(), await create.text()).toBe(201)
  const put = await request.put(`/api/jobs/${code}`, { headers, data: draft })
  expect(put.status(), await put.text()).toBe(200)
}

async function publishViaApi(request: APIRequestContext, token: string, code: string): Promise<void> {
  const res = await request.post(`/api/jobs/${code}/publish`, { headers: bearer(token), data: { message: 'e2e asset editor' } })
  expect(res.status(), await res.text()).toBe(200)
}

async function realRunViaApi(request: APIRequestContext, token: string, code: string): Promise<any> {
  const res = await request.post(`/api/jobs/${code}/runs`, { headers: bearer(token), data: { mode: 'real', params: {} } })
  expect(res.status(), await res.text()).toBe(201)
  return waitRunViaApi(request, token, code, (await res.json()).runSeq, 20_000)
}

async function getAssetViaApi(request: APIRequestContext, token: string, path: string): Promise<any> {
  const res = await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function getJobResourceViaApi(request: APIRequestContext, token: string, code: string, path: string): Promise<any> {
  const res = await request.get(`/api/jobs/${code}/resources?path=${encodeURIComponent(path)}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

test.describe('在线代码编辑（真实隔离后端）', () => {
  test('general.code：新建 jobs/<key>.py → 保存回填 → 校验发布真实运行 → 重开内容保留 → Ctrl+S 修改保存并生效', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-asset-code')

    await uiLogin(page)
    await page.getByTestId('jobs-create').click()
    const dialog = page.getByRole('dialog', { name: '新建作业' })
    await expect(dialog).toBeVisible()
    await page.getByTestId('job-create-code').fill(code)
    await page.getByTestId('job-create-name').fill('E2E 在线代码作业')
    await dialog.getByRole('button', { name: '创建作业' }).click()
    await expect(page).toHaveURL(new RegExp(`/jobs/${code}`))
    await expect(page.getByTestId('editor-canvas')).toBeVisible()

    // 添加 general.code 节点并打开在线编辑器
    await page.getByTestId('palette-item-general.code').click()
    const flowNode = page.locator('[data-testid^="flow-node-"]').first()
    await expect(flowNode).toBeVisible()
    const nodeKey = ((await flowNode.getAttribute('data-testid')) ?? '').replace('flow-node-', '')
    expect(nodeKey.length).toBeGreaterThan(0)
    await selectNode(page, nodeKey)

    // raw 路径字段已隐藏；文件区显示空态与操作入口
    await expect(page.getByTestId('node-asset-section')).toBeVisible()
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-current-path')).toContainText('还没有代码文件')
    await expect(page.getByTestId('node-asset-upload')).toBeVisible()
    await expect(page.getByTestId('node-asset-pick')).toBeVisible()
    const openBtn = page.getByTestId('node-open-asset-editor')
    await expect(openBtn).toBeVisible({ timeout: 10_000 })
    await openBtn.click()
    await expect(page.getByTestId('asset-editor')).toBeVisible()

    // 自动建议路径 jobs/<nodeKey>.py；新文件自动进入可编辑态
    const suggested = `jobs/${nodeKey}.py`
    await expect(inputFor(page, 'asset-editor-path')).toHaveValue(suggested.split('/').pop()!)
    const content1 = 'def run(params):\n    return {"from": "e2e-online-code", "value": 1}\n'
    await expect(page.getByTestId('asset-editor-content')).toBeEditable({ timeout: 10_000 })
    await page.getByTestId('asset-editor-content').fill(content1)

    const save1 = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-save').click()
    const save1Res = await save1
    expect(save1Res.status(), await save1Res.text()).toBe(200)
    expect((await save1Res.json()).created).toBe(true)
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })

    // 弹窗关闭、节点文件区展示当前路径（raw module_path 输入已隐藏）
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-current-path')).toContainText(suggested)
    await expect(page.getByTestId('node-asset-current-full-path')).toContainText(`job://${suggested}`)
    // 入口函数名（general.code 必填）在节点表单中填写
    await inputFor(page, 'node-config-entry').fill('run')

    // 保存草稿 → 校验通过 → 发布 → real 运行：验证在线保存的代码真实生效
    const saveDraft = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await page.getByTestId('editor-save').click()
    expect((await saveDraft).status()).toBe(200)
    const validateResp = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}/validate`) && r.request().method() === 'POST')
    await page.getByTestId('editor-validate').click()
    const validateJson = await (await validateResp).json()
    expect(validateJson.ok, `保存代码资产后草稿校验应通过：${JSON.stringify(validateJson)}`).toBe(true)

    await publishViaApi(request, token, code)
    const run1 = await realRunViaApi(request, token, code)
    expect(run1.status, `在线保存的代码运行应成功：${JSON.stringify(run1)}`).toBe('success')
    expect(run1.nodes.find((n: any) => n.nodeKey === nodeKey).output).toMatchObject({ from: 'e2e-online-code', value: 1 })

    // 重新打开编辑器：内容保留（检查后 Inspector 可能停在问题页签，重新选中节点回到节点配置）
    await selectNode(page, nodeKey)
    await expect(openBtn).toBeVisible({ timeout: 10_000 })
    await openBtn.click()
    await expect(page.getByTestId('asset-editor')).toBeVisible()
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(content1)

    // 修改后 Ctrl+S 保存：弹窗关闭，服务端内容更新
    const content2 = 'def run(params):\n    # edited in browser\n    return {"from": "e2e-online-code", "value": 2}\n'
    await page.getByTestId('asset-editor-content').fill(content2)
    const save2 = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await page.keyboard.press('Control+s')
    const save2Res = await save2
    expect(save2Res.status(), await save2Res.text()).toBe(200)
    expect((await save2Res.json()).created).toBe(false)
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })
    const got = await getJobResourceViaApi(request, token, code, suggested)
    expect(got.content).toBe(content2)

    // 作业资源进入修订快照：仅保存草稿时，已发布修订的正式运行仍读取发布时的旧快照
    const run2 = await realRunViaApi(request, token, code)
    expect(run2.status, `编辑后再次运行应成功：${JSON.stringify(run2)}`).toBe('success')
    expect(run2.nodes.find((n: any) => n.nodeKey === nodeKey).output, '未重新发布前正式运行应保持已发布快照').toMatchObject({
      from: 'e2e-online-code',
      value: 1,
    })

    // 重新发布后再次正式运行，读取到 Ctrl+S 保存后的新资源快照
    await publishViaApi(request, token, code)
    const run3 = await realRunViaApi(request, token, code)
    expect(run3.status, `重新发布后运行应成功：${JSON.stringify(run3)}`).toBe('success')
    expect(run3.nodes.find((n: any) => n.nodeKey === nodeKey).output, '重新发布后应执行 Ctrl+S 保存后的新代码').toMatchObject({
      from: 'e2e-online-code',
      value: 2,
    })
  })

  test('general.script（819×614 视口）：新建 scripts/<key>.py → 保存回填 path → 校验发布真实运行', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-asset-script')
    await createDraftJob(request, token, code, makeDraft({ graph: { nodes: [], edges: [], hooks: [] } }))

    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible()

    await page.getByTestId('palette-item-general.script').click()
    const flowNode = page.locator('[data-testid^="flow-node-"]').first()
    await expect(flowNode).toBeVisible()
    const nodeKey = ((await flowNode.getAttribute('data-testid')) ?? '').replace('flow-node-', '')
    await selectNode(page, nodeKey)

    // raw 路径字段已隐藏；文件区空态 + 操作入口（脚本节点标题/空态为脚本文件）
    await expect(page.getByTestId('node-asset-section')).toBeVisible()
    await expect(page.getByTestId('node-config-path')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-current-path')).toContainText('还没有脚本文件')
    await expect(page.getByTestId('node-asset-upload')).toBeVisible()
    await expect(page.getByTestId('node-asset-pick')).toBeVisible()

    // 819 视口（<1360）：属性面板收进抽屉，先通过「属性」入口打开抽屉，再进入在线编辑器
    await page.setViewportSize({ width: 819, height: 614 })
    const openInspector = page.getByTestId('editor-open-inspector')
    await expect(openInspector).toBeVisible({ timeout: 10_000 })
    await openInspector.click()
    const openBtn = page.getByTestId('node-open-asset-editor')
    await expect(openBtn).toBeVisible({ timeout: 10_000 })
    await openBtn.click()
    await expect(page.getByTestId('asset-editor')).toBeVisible()

    const suggested = `scripts/${nodeKey}.py`
    await expect(inputFor(page, 'asset-editor-path')).toHaveValue(suggested.split('/').pop()!)
    const scriptContent = 'print(\'{"from": "e2e-online-script"}\')\n'
    await expect(page.getByTestId('asset-editor-content')).toBeEditable({ timeout: 10_000 })
    await page.getByTestId('asset-editor-content').fill(scriptContent)

    const saveBtn = page.getByTestId('asset-editor-save')
    await expect(saveBtn).toBeVisible()
    await expect(saveBtn).toBeEnabled()
    const box = await saveBtn.boundingBox()
    expect(box, '819 视口下保存按钮应有可点击区域').toBeTruthy()
    expect(box!.x, '保存按钮应在视口内（左）').toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width, '保存按钮应在视口内（右）').toBeLessThanOrEqual(819)
    expect(box!.y, '保存按钮应在视口内（上）').toBeGreaterThanOrEqual(0)
    expect(box!.y + box!.height, '保存按钮应在视口内（下）').toBeLessThanOrEqual(614)

    const save1 = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await saveBtn.click()
    const save1Res = await save1
    expect(save1Res.status(), await save1Res.text()).toBe(200)
    expect((await save1Res.json()).created).toBe(true)
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })

    // 恢复视口并关闭响应式属性抽屉；路径回填到节点配置 path
    await page.setViewportSize({ width: 1440, height: 900 })
    if ((await page.locator('.ant-drawer-open').count()) > 0) {
      await page.keyboard.press('Escape')
      await expect(page.locator('.ant-drawer-open')).toHaveCount(0, { timeout: 5000 }).catch(() => {})
    }
    if (!(await page.getByTestId('node-open-asset-editor').isVisible().catch(() => false))) {
      // 抽屉关闭后若属性面板因宽屏切换未激活，重新选中节点
      await selectNode(page, nodeKey)
    }
    await expect(page.getByTestId('node-config-path')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-current-path')).toContainText(suggested)
    await expect(page.getByTestId('node-asset-current-full-path')).toContainText(`job://${suggested}`)

    // 保存草稿 → 校验 → 发布 → real 运行执行脚本
    const saveDraft = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await page.getByTestId('editor-save').click()
    expect((await saveDraft).status()).toBe(200)
    const validateResp = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}/validate`) && r.request().method() === 'POST')
    await page.getByTestId('editor-validate').click()
    const validateJson = await (await validateResp).json()
    expect(validateJson.ok, `保存脚本后草稿校验应通过：${JSON.stringify(validateJson)}`).toBe(true)

    await publishViaApi(request, token, code)
    const run = await realRunViaApi(request, token, code)
    expect(run.status, `在线保存的脚本运行应成功：${JSON.stringify(run)}`).toBe('success')
    const scriptNode = run.nodes.find((n: any) => n.nodeKey === nodeKey)
    expect(scriptNode.typeCode).toBe('general.script')
    expect(scriptNode.output.returncode, `脚本退出码：${JSON.stringify(scriptNode.output)}`).toBe(0)
    expect(scriptNode.output.stdout).toContain('e2e-online-script')
  })

  test('冲突：API 先改动文件 → UI 保存显示冲突提示且不覆盖服务端内容 → 重新读取最新内容', async ({ page, request }) => {
    const token = await apiLogin(request)
    const base = `jobs/e2e_conflict_${Date.now().toString(36)}`
    const assetPath = `${base}.py`
    const v1 = 'def run(params):\n    return {"conflict": "v1"}\n'
    const serverV2 = 'def run(params):\n    return {"conflict": "server-v2"}\n'
    const uiEdit = 'def run(params):\n    return {"conflict": "ui-local-edit"}\n'

    // 先经 API 创建代码资产与引用它的作业草稿
    const created = await request.put('/api/assets/code', {
      headers: bearer(token),
      data: { path: assetPath, content: v1, expectedSha256: null },
    })
    expect(created.status(), await created.text()).toBe(200)
    const code = unique('e2e-asset-conflict')
    await createDraftJob(request, token, code, makeDraft({
      graph: {
        nodes: [{ nodeKey: 'c1', typeCode: 'general.code', title: 'conflict node', config: { language: 'python', module_path: assetPath, entry: 'run' } }],
        edges: [],
        hooks: [],
      },
    }))

    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible()
    await selectNode(page, 'c1')
    await page.getByTestId('node-open-asset-editor').click()
    await expect(page.getByTestId('asset-editor')).toBeVisible()
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(v1)

    // 本地修改但尚未保存；期间另一端（API）覆盖了服务端文件
    await page.getByTestId('asset-editor-content').fill(uiEdit)
    const current = await getAssetViaApi(request, token, assetPath)
    const putV2 = await request.put('/api/assets/code', {
      headers: bearer(token),
      data: { path: assetPath, content: serverV2, expectedSha256: current.sha256 },
    })
    expect(putV2.status(), await putV2.text()).toBe(200)

    const conflictResp = page.waitForResponse((r) => r.url().endsWith('/api/assets/code') && r.request().method() === 'PUT')
    await page.getByTestId('asset-editor-save').click()
    const conflict = await conflictResp
    expect(conflict.status(), `UI 保存应收到 409 冲突：${conflict.status()}`).toBe(409)
    expect((await conflict.json()).error.code).toBe('asset_conflict')

    // 显示冲突提示，弹窗保留本地编辑内容，服务端文件未被覆盖
    const errBox = page.getByTestId('asset-editor-error')
    await expect(errBox).toBeVisible({ timeout: 10_000 })
    await expect(errBox).toContainText(/冲突|已被|修改|重新读取/)
    await expect(page.getByTestId('asset-editor')).toBeVisible()
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(uiEdit)
    const afterServer = await getAssetViaApi(request, token, assetPath)
    expect(afterServer.content, '冲突时不得覆盖服务端内容').toBe(serverV2)

    // 重新读取最新内容需确认丢弃本地修改 → 编辑器显示服务端内容
    await page.getByTestId('asset-editor-reload').click()
    await confirmModal(page)
    await expect(page.getByTestId('asset-editor-content')).toHaveValue(serverV2, { timeout: 10_000 })
    await expect(page.getByTestId('asset-editor-error')).toHaveCount(0)
    await page.getByTestId('asset-editor-cancel').click()
    await expect(page.getByTestId('asset-editor')).toBeHidden({ timeout: 10_000 })
  })

  test('只读角色（viewer）不显示在线编辑入口', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-asset-viewer')
    await createDraftJob(request, token, code, makeDraft({
      graph: {
        nodes: [{ nodeKey: 'v1', typeCode: 'general.code', title: 'viewer node', config: { language: 'python', module_path: 'jobs/viewer_demo.py', entry: 'run' } }],
        edges: [],
        hooks: [],
      },
    }))
    const username = unique('e2e-asset-viewer-u')
    const password = 'Viewer-Pass-2026!'
    const createUser = await request.post('/api/users', {
      headers: bearer(token),
      data: { username, displayName: 'E2E 只读资产用户', password, role: 'viewer' },
    })
    expect(createUser.status(), await createUser.text()).toBe(201)
    const viewerUser = await createUser.json()
    const grant = await request.put(`/api/jobs/${code}/access`, {
      headers: bearer(token),
      data: { authorizedUserIds: [viewerUser.id] },
    })
    expect(grant.status(), await grant.text()).toBe(200)

    await uiLogin(page, username, password)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible()
    await page.getByTestId('flow-node-v1').click()
    const nodeTab = page.getByTestId('inspector-tab-node')
    if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
    // 只读角色：文件区展示当前路径、无上传/选择/在线编辑按钮、无 raw 路径输入
    await expect(page.getByTestId('node-asset-section')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('node-asset-current-path')).toContainText('jobs/viewer_demo.py')
    await expect(inputFor(page, 'node-config-module_path')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-upload')).toHaveCount(0)
    await expect(page.getByTestId('node-asset-pick')).toHaveCount(0)
    await expect(page.getByTestId('node-open-asset-editor')).toHaveCount(0)
  })
})
