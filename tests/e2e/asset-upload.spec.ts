/**
 * E2E：代码/脚本节点文件 UX（task-100）。
 * - raw path 字段隐藏；node-asset-section 显示当前文件/空态与操作
 * - 上传文件：≤512KiB、UTF-8/NUL、扩展名匹配语言、jobs/ 或 scripts/ 目标路径、覆盖确认（默认取消/Esc/危险按钮带 sha 覆盖）
 * - 选择已有文件 picker：兼容扩展名过滤、搜索、加载/错误重试/空态、选择回填、新上传文件可见
 * - 隐藏路径字段校验错误仍在文件区可见
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiLogin, bearer, inputFor, makeDraft, uiLogin, unique, waitRunViaApi } from './helpers.ts'

async function createJobWithNode(
  request: APIRequestContext,
  token: string,
  typeCode: 'general.code' | 'general.script',
  config: Record<string, unknown> = { language: 'python' },
): Promise<string> {
  const code = unique(typeCode === 'general.code' ? 'e2e-upload-code' : 'e2e-upload-script')
  const headers = bearer(token)
  const create = await request.post('/api/jobs', { headers, data: { code, name: `E2E ${code}` } })
  expect(create.status(), await create.text()).toBe(201)
  const put = await request.put(`/api/jobs/${code}`, {
    headers,
    data: makeDraft({
      graph: {
        nodes: [{ nodeKey: 'n1', typeCode, title: '文件节点', config }],
        edges: [],
        hooks: [],
      },
    }),
  })
  expect(put.status(), await put.text()).toBe(200)
  return code
}

async function openNodeInspector(page: Page, code: string): Promise<void> {
  await page.goto(`/jobs/${code}`)
  await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
  await page.getByTestId('flow-node-n1').click()
  const nodeTab = page.getByTestId('inspector-tab-node')
  if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
  await expect(page.getByTestId('node-asset-section')).toBeVisible({ timeout: 10_000 })
}

async function getAssetViaApi(request: APIRequestContext, token: string, path: string): Promise<any> {
  const res = await request.get(`/api/assets/code?path=${encodeURIComponent(path)}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function getDraft(request: APIRequestContext, token: string, code: string): Promise<any> {
  const res = await request.get(`/api/jobs/${code}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

async function putAssetViaApi(request: APIRequestContext, token: string, path: string, content: string): Promise<void> {
  const res = await request.put('/api/assets/code', {
    headers: bearer(token),
    data: { path, content, expectedSha256: null },
  })
  expect(res.status(), await res.text()).toBe(200)
}

async function putJobResourceViaApi(request: APIRequestContext, token: string, code: string, path: string, content: string): Promise<void> {
  const res = await request.put(`/api/jobs/${code}/resources`, {
    headers: bearer(token),
    data: { path, content, expectedSha256: null },
  })
  expect(res.status(), await res.text()).toBe(200)
}

async function getJobResourceViaApi(request: APIRequestContext, token: string, code: string, path: string): Promise<any> {
  const res = await request.get(`/api/jobs/${code}/resources?path=${encodeURIComponent(path)}`, { headers: bearer(token) })
  expect(res.status(), await res.text()).toBe(200)
  return res.json()
}

test.describe('代码/脚本节点文件上传与选择（真实隔离后端）', () => {
  test('general.code 上传：raw path 隐藏/空态；扩展名不匹配、超 512KiB、非 UTF-8、NUL 均报错且无 PUT；合法 Python 上传到 jobs/<basename> 并回填/保存/校验/可重开；同名覆盖默认焦点取消、Esc/取消不改、确认带当前 sha 覆盖；上传 API 失败错误+重试成功，新文件进入列表', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = await createJobWithNode(request, token, 'general.code', { language: 'python' })
    await uiLogin(page)
    await openNodeInspector(page, code)

    const uploadInput = page.getByTestId('node-asset-upload-input')
    const uploadError = page.getByTestId('node-asset-error')
    const currentPath = page.getByTestId('node-asset-current-path')
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    await expect(currentPath).toContainText('还没有代码文件')
    await expect(page.getByTestId('node-asset-upload')).toBeVisible()
    await expect(page.getByTestId('node-asset-pick')).toBeVisible()
    await expect(page.getByTestId('node-open-asset-editor')).toBeVisible()

    const putBodies: any[] = []
    page.on('request', (r) => {
      if (r.method() === 'PUT' && new URL(r.url()).pathname === `/api/jobs/${code}/resources`) {
        try { putBodies.push(r.postDataJSON()) } catch { /* ignore */ }
      }
    })

    // 1) 扩展名与语言不匹配：Python 节点上传 .js → 错误、无 PUT、当前路径仍为空
    await uploadInput.setInputFiles({ name: 'wrong_lang.js', mimeType: 'text/javascript', buffer: Buffer.from('console.log(1)\n') })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('当前节点语言是 Python')
    await expect(uploadError).toContainText('.py')
    expect(putBodies.length, '扩展名不匹配不应发起 PUT').toBe(0)
    await expect(currentPath).toContainText('还没有代码文件')

    // 2) 超过 512KiB
    await uploadInput.setInputFiles({ name: 'too_big.py', mimeType: 'text/x-python', buffer: Buffer.alloc(512 * 1024 + 1, 0x61) })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件超过 512 KB')
    expect(putBodies.length, '超大文件不应发起 PUT').toBe(0)

    // 3) 非 UTF-8
    await uploadInput.setInputFiles({ name: 'not_utf8.py', mimeType: 'text/x-python', buffer: Buffer.from([0xff, 0xfe, 0xfd, 0x80]) })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件不是 UTF-8 编码')
    expect(putBodies.length, '非 UTF-8 不应发起 PUT').toBe(0)

    // 4) 含 NUL 字节
    await uploadInput.setInputFiles({ name: 'has_nul.py', mimeType: 'text/x-python', buffer: Buffer.from('print(1)\u0000\n', 'utf8') })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('文件包含无法识别的二进制内容')
    expect(putBodies.length, '含 NUL 不应发起 PUT').toBe(0)

    // 5) 合法上传：jobs/<basename>，expectedSha256=null，回填文件区与成功提示
    const tag = Date.now().toString(36)
    const fileName = `upload_ok_${tag}.py`
    const contentV1 = 'def run(params):\n    return {"from": "upload-e2e-v1", "value": 1}\n'
    const targetPath = `jobs/${fileName}`
    const put1 = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await uploadInput.setInputFiles({ name: fileName, mimeType: 'text/x-python', buffer: Buffer.from(contentV1, 'utf8') })
    const put1Res = await put1
    expect(put1Res.status(), await put1Res.text()).toBe(200)
    expect(putBodies.at(-1)).toMatchObject({ path: targetPath, content: contentV1, expectedSha256: null })
    await expect(currentPath).toContainText(targetPath)
    await expect(page.getByTestId('node-asset-success')).toContainText(`已上传并选用「${fileName}」`)
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    expect((await getJobResourceViaApi(request, token, code, targetPath)).content).toBe(contentV1)
    const filesAfterUpload = await (await request.get(`/api/jobs/${code}/resources/files`, { headers: bearer(token) })).json()
    expect(filesAfterUpload.items.some((i: any) => i.path === targetPath), '上传后的文件应出现在列表 API').toBe(true)

    // 入口函数 + 保存草稿 + 校验通过 + 重开保留
    await inputFor(page, 'node-config-entry').fill('run')
    const saveDraft = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await page.getByTestId('editor-save').click()
    expect((await saveDraft).status()).toBe(200)
    const draft = await getDraft(request, token, code)
    expect(draft.draft.graph.nodes.find((n: any) => n.nodeKey === 'n1').config).toMatchObject({ module_path: `job://${targetPath}`, entry: 'run' })
    const validateResp = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}/validate`) && r.request().method() === 'POST')
    await page.getByTestId('editor-validate').click()
    expect((await (await validateResp).json()).ok).toBe(true)
    await page.reload()
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await openNodeInspector(page, code)
    await expect(page.getByTestId('node-asset-current-path')).toContainText(targetPath)

    // 6) 同名文件：显示破坏性覆盖确认，默认焦点取消；Esc 取消不修改文件/路径
    const contentV2 = 'def run(params):\n    return {"from": "upload-e2e-v2", "value": 2}\n'
    const shaV1 = (await getJobResourceViaApi(request, token, code, targetPath)).sha256
    await uploadInput.setInputFiles({ name: fileName, mimeType: 'text/x-python', buffer: Buffer.from(contentV2, 'utf8') })
    const confirm = page.getByTestId('code-asset-overwrite-confirm')
    await expect(confirm).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(`覆盖已有文件「${fileName}」？`)).toBeVisible()
    await expect(confirm).toContainText('覆盖它的全部内容')
    await expect(confirm).toContainText('再次运行时也会读到新内容')
    await expect(confirm).toContainText('无法恢复')
    await expect(page.getByTestId('code-asset-overwrite-cancel')).toBeFocused({ timeout: 5_000 })
    expect(putBodies.length, '确认前不应发起覆盖 PUT').toBe(1)
    await page.keyboard.press('Escape')
    await expect(confirm).toBeHidden({ timeout: 10_000 })
    expect((await getJobResourceViaApi(request, token, code, targetPath)).content).toBe(contentV1)
    await expect(currentPath).toContainText(targetPath)
    expect(putBodies.length, 'Esc 取消不应发起 PUT').toBe(1)

    // 再次上传 → 点取消：同样不改文件
    await uploadInput.setInputFiles({ name: fileName, mimeType: 'text/x-python', buffer: Buffer.from(contentV2, 'utf8') })
    await expect(confirm).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('code-asset-overwrite-cancel').click()
    await expect(confirm).toBeHidden({ timeout: 10_000 })
    expect((await getJobResourceViaApi(request, token, code, targetPath)).content).toBe(contentV1)
    expect(putBodies.length, '取消覆盖不应发起 PUT').toBe(1)

    // 再次上传 → 危险按钮「覆盖文件」：带当前 sha 覆盖成功
    await uploadInput.setInputFiles({ name: fileName, mimeType: 'text/x-python', buffer: Buffer.from(contentV2, 'utf8') })
    await expect(confirm).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('code-asset-overwrite-ok')).toHaveText('覆盖文件')
    const overwriteResp = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('code-asset-overwrite-ok').click()
    const overwriteRes = await overwriteResp
    expect(overwriteRes.status(), await overwriteRes.text()).toBe(200)
    expect(putBodies.at(-1)).toMatchObject({ path: targetPath, content: contentV2, expectedSha256: shaV1 })
    await expect(confirm).toBeHidden({ timeout: 10_000 })
    await expect(currentPath).toContainText(targetPath)
    const afterOverwrite = await getJobResourceViaApi(request, token, code, targetPath)
    expect(afterOverwrite.content).toBe(contentV2)
    expect(afterOverwrite.sha256).not.toBe(shaV1)
    // 节点配置路径保持同一路径
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)

    // 7) 上传 API 失败（如代码资源组件停用 → 404）显示人类可读错误，不改变路径；解除后重试同一文件成功
    await page.route(`**/api/jobs/${code}/resources*`, async (route) => {
      const req = route.request()
      if (req.method() === 'PUT' && new URL(req.url()).pathname === `/api/jobs/${code}/resources`) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'not_found', message: 'assets component unavailable' } }),
        })
      } else {
        await route.continue()
      }
    })
    const retryFile = `upload_retry_${tag}.py`
    const retryContent = 'def run(params):\n    return {"from": "upload-retry"}\n'
    try {
      await uploadInput.setInputFiles({ name: retryFile, mimeType: 'text/x-python', buffer: Buffer.from(retryContent, 'utf8') })
      await expect(uploadError).toBeVisible({ timeout: 10_000 })
      await expect(uploadError).toContainText('无法上传文件')
      await expect(uploadError).toContainText('assets component unavailable')
      await expect(currentPath).toContainText(targetPath)
    } finally {
      await page.unroute(`**/api/jobs/${code}/resources*`)
    }
    // 解除故障后重试上传成功
    const retryResp = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await uploadInput.setInputFiles({ name: retryFile, mimeType: 'text/x-python', buffer: Buffer.from(retryContent, 'utf8') })
    expect((await retryResp).status()).toBe(200)
    const retryPath = `jobs/${retryFile}`
    await expect(currentPath).toContainText(retryPath)
    expect((await getJobResourceViaApi(request, token, code, retryPath)).content).toBe(retryContent)
  }, 80_000)

  test('general.script（819×614）：raw path 隐藏/脚本空态；扩展名不匹配报错无 PUT；合法 Python 上传到 scripts/<basename> 并保存/校验/发布真实运行输出生效', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = await createJobWithNode(request, token, 'general.script', { language: 'python' })
    await uiLogin(page)
    await page.goto(`/jobs/${code}`)
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('flow-node-n1').click()
    // 819：Inspector 收进抽屉
    await page.setViewportSize({ width: 819, height: 614 })
    const openInspector = page.getByTestId('editor-open-inspector')
    await expect(openInspector).toBeVisible({ timeout: 10_000 })
    await openInspector.click()
    const section = page.getByTestId('node-asset-section')
    await expect(section).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('node-config-path')).toHaveCount(0)
    const currentPath = page.getByTestId('node-asset-current-path')
    await expect(currentPath).toContainText('还没有脚本文件')
    for (const id of ['node-asset-upload', 'node-asset-pick', 'node-open-asset-editor']) {
      await expect(page.getByTestId(id)).toBeVisible()
    }

    const uploadInput = page.getByTestId('node-asset-upload-input')
    const uploadError = page.getByTestId('node-asset-error')
    let putCount = 0
    page.on('request', (r) => {
      if (r.method() === 'PUT' && new URL(r.url()).pathname === `/api/jobs/${code}/resources`) putCount++
    })
    // 脚本节点 Python 语言上传 .js → 扩展名不匹配
    await uploadInput.setInputFiles({ name: 'script_wrong.js', mimeType: 'text/javascript', buffer: Buffer.from('console.log(1)\n') })
    await expect(uploadError).toBeVisible({ timeout: 10_000 })
    await expect(uploadError).toContainText('当前节点语言是 Python')
    expect(putCount, '扩展名不匹配不应发起 PUT').toBe(0)

    const tag = Date.now().toString(36)
    const fileName = `script_upload_${tag}.py`
    const targetPath = `scripts/${fileName}`
    const scriptContent = `print('{"from": "upload-script-e2e"}')\n`
    const putResp = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await uploadInput.setInputFiles({ name: fileName, mimeType: 'text/x-python', buffer: Buffer.from(scriptContent, 'utf8') })
    const put = await putResp
    expect(put.status(), await put.text()).toBe(200)
    expect(put.request().postDataJSON()).toMatchObject({ path: targetPath, expectedSha256: null })
    await expect(currentPath).toContainText(targetPath)
    expect((await getJobResourceViaApi(request, token, code, targetPath)).content).toBe(scriptContent)

    // 保存草稿（819 抽屉内底部保存按钮可用）
    await page.setViewportSize({ width: 1440, height: 900 })
    if ((await page.locator('.ant-drawer-open').count()) > 0) {
      await page.keyboard.press('Escape')
      await expect(page.locator('.ant-drawer-open')).toHaveCount(0, { timeout: 5000 }).catch(() => {})
    }
    if (!(await page.getByTestId('node-asset-section').isVisible().catch(() => false))) {
      await page.getByTestId('flow-node-n1').click()
      const nodeTab = page.getByTestId('inspector-tab-node')
      if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
    }
    const saveDraft = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await page.getByTestId('editor-save').click()
    expect((await saveDraft).status()).toBe(200)
    const draft = await getDraft(request, token, code)
    expect(draft.draft.graph.nodes.find((n: any) => n.nodeKey === 'n1').config).toMatchObject({ path: `job://${targetPath}` })

    // 校验 → 发布 → 真实运行：上传的脚本生效
    const validate = await request.post(`/api/jobs/${code}/validate`, { headers: bearer(token) })
    expect(validate.status(), await validate.text()).toBe(200)
    expect((await validate.json()).ok).toBe(true)
    const publish = await request.post(`/api/jobs/${code}/publish`, { headers: bearer(token), data: { message: 'e2e upload script' } })
    expect(publish.status(), await publish.text()).toBe(200)
    const runResp = await request.post(`/api/jobs/${code}/runs`, { headers: bearer(token), data: { mode: 'real', params: {} } })
    expect(runResp.status(), await runResp.text()).toBe(201)
    const run = await waitRunViaApi(request, token, code, (await runResp.json()).runSeq, 20_000)
    expect(run.status).toBe('success')
    expect(run.nodes[0].output.returncode).toBe(0)
    expect(run.nodes[0].output.stdout).toContain('upload-script-e2e')
  }, 70_000)

  test('选择已有文件 picker：加载中→列表、仅兼容扩展名过滤、搜索/无结果、错误重试、空态；新上传文件可见；选中回填 config 保存并重开保留', async ({ page, request }) => {
    const token = await apiLogin(request)
    const tag = unique('pick').replace(/[^A-Za-z0-9]/g, '') || Date.now().toString(36)
    const pyA = `jobs/pick_a_${tag}.py`
    const pyB = `scripts/pick_b_${tag}.py`
    const pyNew = `jobs/pick_new_${tag}.py`
    const mjs = `jobs/pick_js_${tag}.mjs`
    const ts = `scripts/pick_ts_${tag}.ts`
    const js = `jobs/pick_js2_${tag}.js`
    const code = await createJobWithNode(request, token, 'general.code', { language: 'python' })
    const personalPick = `jobs/personal_pick_${tag}.py`
    await putAssetViaApi(request, token, personalPick, 'def run(params):\n    return {"pick": "PERSONAL"}\n')
    await putJobResourceViaApi(request, token, code, pyA, 'def run(params):\n    return {"pick": "A"}\n')
    await putJobResourceViaApi(request, token, code, pyB, 'def run(params):\n    return {"pick": "B"}\n')
    await putJobResourceViaApi(request, token, code, mjs, 'export default async () => ({ pick: "MJS" })\n')
    await putJobResourceViaApi(request, token, code, ts, 'export default async () => ({ pick: "TS" })\n')
    await putJobResourceViaApi(request, token, code, js, 'export default async () => ({ pick: "JS" })\n')
    await uiLogin(page)
    await openNodeInspector(page, code)
    const currentPath = page.getByTestId('node-asset-current-path')
    const editSave = page.getByTestId('editor-save')

    // 1) 加载中：延迟 /api/assets/code/files
    let markStarted!: () => void
    let release!: () => void
    const started = new Promise<void>((res) => { markStarted = res })
    const gate = new Promise<void>((res) => { release = res })
    await page.route(`**/api/jobs/${code}/resources/files`, async (route) => {
      markStarted()
      await gate
      await route.continue()
    })
    await page.getByTestId('node-asset-pick').click()
    const picker = page.getByTestId('code-asset-picker')
    await expect(picker).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('code-asset-picker-loading')).toBeVisible({ timeout: 10_000 })
    await started
    const filesLoaded = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}/resources/files`) && r.status() === 200)
    release()
    await filesLoaded
    await page.unroute(`**/api/jobs/${code}/resources/files`)
    const list = page.getByTestId('code-asset-picker-list')
    await expect(list).toBeVisible({ timeout: 10_000 })
    await expect(picker).toContainText('仅显示当前作业资源')
    await expect(picker).toContainText('仅 .py 文件（当前语言：Python）')
    // 仅 .py 兼容文件：.mjs/.js/.ts 不渲染
    await expect(list.locator(`[data-path="${pyA}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="${pyB}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="${mjs}"]`)).toHaveCount(0)
    await expect(list.locator(`[data-path="${js}"]`)).toHaveCount(0)
    await expect(list.locator(`[data-path="${ts}"]`)).toHaveCount(0)

    // 1b) 保持个人共享作用域兼容：切换到「我的共享」只看到个人文件，再切回当前作业
    await page.getByTestId('code-asset-picker-scope-personal').click()
    await expect(picker).toContainText('仅显示你自己的文件')
    await expect(list.locator(`[data-path="${personalPick}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="${pyA}"]`)).toHaveCount(0)
    await page.getByTestId('code-asset-picker-scope-job').click()
    await expect(picker).toContainText('仅显示当前作业资源')
    await expect(list.locator(`[data-path="${pyA}"]`)).toBeVisible()

    // 2) 搜索：命中一个 / 无结果 / 清空恢复
    const search = page.getByTestId('code-asset-picker-search')
    await search.fill(`pick_b_${tag}`)
    await expect(list.locator(`[data-path="${pyB}"]`)).toBeVisible()
    await expect(list.locator(`[data-path="${pyA}"]`)).toHaveCount(0)
    await search.fill('zzz_no_such_file_zzz')
    await expect(page.getByTestId('code-asset-picker-no-results')).toBeVisible()
    await expect(page.getByTestId('code-asset-picker-no-results')).toContainText('没有找到匹配的文件')
    await search.fill('')
    await expect(list.locator(`[data-path="${pyA}"]`)).toBeVisible()

    // 3) 选中 pyB：关闭 picker、回填当前路径；保存草稿 → API module_path 更新；重开保留
    await list.locator(`[data-path="${pyB}"]`).click()
    await expect(picker).toBeHidden({ timeout: 10_000 })
    await expect(currentPath).toContainText(pyB)
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    const savePicked = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}`) && r.request().method() === 'PUT')
    await editSave.click()
    expect((await savePicked).status()).toBe(200)
    expect((await getDraft(request, token, code)).draft.graph.nodes[0].config.module_path).toBe(`job://${pyB}`)
    await page.reload()
    await expect(page.getByTestId('editor-canvas')).toBeVisible({ timeout: 10_000 })
    await openNodeInspector(page, code)
    await expect(page.getByTestId('node-asset-current-path')).toContainText(pyB)

    // 4) 新上传文件进入 picker 列表（无需刷新）
    const putNew = page.waitForResponse((r) => r.url().endsWith(`/api/jobs/${code}/resources`) && r.request().method() === 'PUT')
    await page.getByTestId('node-asset-upload-input').setInputFiles({
      name: pyNew.split('/').pop()!, mimeType: 'text/x-python', buffer: Buffer.from('def run(params):\n    return {"pick": "NEW"}\n'),
    })
    expect((await putNew).status()).toBe(200)
    await expect(page.getByTestId('node-asset-current-path')).toContainText(pyNew)
    await page.getByTestId('node-asset-pick').click()
    await expect(picker).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('code-asset-picker-list').locator(`[data-path="${pyNew}"]`)).toBeVisible({ timeout: 10_000 })

    // 5) 错误 + 重试：拦截列表接口返回 500 → 错误态与重试按钮；解除后点重试恢复列表
    await page.keyboard.press('Escape')
    await expect(picker).toBeHidden({ timeout: 10_000 })
    await page.route(`**/api/jobs/${code}/resources/files`, (route) => route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'internal_error', message: 'list failed' } }),
    }))
    await page.getByTestId('node-asset-pick').click()
    await expect(page.getByTestId('code-asset-picker-error')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('code-asset-picker-error')).toContainText('加载文件列表失败')
    await page.unroute(`**/api/jobs/${code}/resources/files`)
    await page.getByTestId('code-asset-picker-retry').click()
    await expect(page.getByTestId('code-asset-picker-list')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('code-asset-picker-list').locator(`[data-path="${pyB}"]`)).toBeVisible()

    // 6) 空态：列表接口返回空 → 空态提示；关闭
    await page.keyboard.press('Escape')
    await expect(picker).toBeHidden({ timeout: 10_000 })
    await page.route(`**/api/jobs/${code}/resources/files`, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    }))
    try {
      await page.getByTestId('node-asset-pick').click()
      const empty = page.getByTestId('code-asset-picker-empty')
      await expect(empty).toBeVisible({ timeout: 10_000 })
      await expect(empty).toContainText('你还没有代码文件')
      await expect(empty).toContainText('先上传一个，或到「文件管理」中新建。')
    } finally {
      await page.unroute(`**/api/jobs/${code}/resources/files`)
    }
  }, 80_000)

  test('隐藏路径字段校验错误仍显示：general.code 缺 module_path 校验 → node-asset-path-error（可见）且 raw path 输入不存在；节点问题仍可见', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = await createJobWithNode(request, token, 'general.code', { language: 'python' })
    await uiLogin(page)
    await openNodeInspector(page, code)
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    const validateResp = page.waitForResponse((r) => r.url().includes(`/api/jobs/${code}/validate`) && r.request().method() === 'POST')
    await page.getByTestId('editor-validate').click()
    const payload = await (await validateResp).json()
    expect(payload.ok, `缺 module_path 的草稿校验应失败：${JSON.stringify(payload)}`).toBe(false)
    // 校验后若 Inspector 自动切到问题页签，切回节点配置页
    const nodeTab = page.getByTestId('inspector-tab-node')
    if (await nodeTab.isVisible().catch(() => false)) await nodeTab.click().catch(() => {})
    const pathError = page.getByTestId('node-asset-path-error')
    await expect(pathError).toBeVisible({ timeout: 10_000 })
    await expect(pathError).toContainText(/module_path|代码文件|路径|必填/)
    await expect(page.getByTestId('node-config-module_path')).toHaveCount(0)
    // 校验结果也仍进入节点问题区（issues tab 可见）
    const issuesTab = page.getByTestId('inspector-tab-issues')
    if (await issuesTab.isVisible().catch(() => false)) {
      await issuesTab.click()
      await expect(page.locator('.issues-panel')).toContainText(/module_path|代码文件|路径|必填/, { timeout: 10_000 })
    }
  }, 50_000)
})
