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
  makeDraft,
  noopDraft,
  uiLogin,
  unique,
  waitRunViaApi,
} from './helpers.ts'

test.describe('运行详情与运行历史', () => {
  test('长运行在运行详情页停止：确认弹窗 → 终态 cancelled，停止按钮隐藏', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-stop')
    await createPublishedJobViaApi(
      request,
      token,
      code,
      noopDraft({ sleep_seconds: 15 }, { concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 } }),
    )
    const started = await request.post(`/api/jobs/${code}/runs`, {
      headers: bearer(token),
      data: { mode: 'test', params: {} },
    })
    expect(started.status(), await started.text()).toBe(201)
    const { runSeq } = await started.json()

    // 等运行进入 running
    const end = Date.now() + 8000
    let running = false
    while (Date.now() < end) {
      const cur = await (await request.get(`/api/runs/${code}/${runSeq}`, { headers: bearer(token) })).json()
      if (cur.status === 'running') {
        running = true
        break
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(running, '长运行应进入 running').toBe(true)

    await uiLogin(page)
    await page.goto(`/runs/${code}/${runSeq}`)
    await expect(page.getByTestId('run-node-n1')).toBeVisible()
    await expect(page.getByTestId('run-stop')).toBeEnabled()
    const stopResp = page.waitForResponse(
      (r) => r.url().includes(`/api/runs/${code}/${runSeq}/stop`) && r.request().method() === 'POST',
    )
    await page.getByTestId('run-stop').click()
    await confirmModal(page)
    expect((await stopResp).status()).toBe(200)

    const done = await waitRunViaApi(request, token, code, runSeq, 12_000)
    expect(done.status, `停止后终态应为 cancelled：${JSON.stringify(done)}`).toBe('cancelled')

    await page.reload()
    await expect(page.getByText(/已取消|cancelled/i).first()).toBeVisible({ timeout: 12_000 })
    // 终态运行不再显示停止按钮（或保持禁用）
    const stopCount = await page.getByTestId('run-stop').count()
    if (stopCount > 0) await expect(page.getByTestId('run-stop')).toBeDisabled()
  })

  test('失败运行的运行详情页可重试（retry-failed 新 run，同 mode）', async ({ page, request }) => {
    const token = await apiLogin(request)
    const code = unique('e2e-retry')

    // task-108：资产按用户隔离；通过 API 以 admin 本人身份写入必败 Python 模块（文件名 e2e/fail.py）
    const putAsset = await request.put('/api/assets/code', {
      headers: bearer(token),
      data: {
        path: 'e2e/fail.py',
        content: ['def run(params):', '    raise RuntimeError("e2e-intentional-failure")', ''].join('\n'),
        expectedSha256: null,
      },
    })
    expect(putAsset.status(), await putAsset.text()).toBe(200)
    const draft = makeDraft({
      graph: {
        nodes: [
          {
            nodeKey: 'fail',
            typeCode: 'general.code',
            title: '必败代码节点',
            config: { module_path: 'e2e/fail.py', entry: 'run' },
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJobViaApi(request, token, code, draft)
    const started = await request.post(`/api/jobs/${code}/runs`, {
      headers: bearer(token),
      data: { mode: 'real', params: {} },
    })
    expect(started.status(), await started.text()).toBe(201)
    const first = await started.json()
    const failed = await waitRunViaApi(request, token, code, first.runSeq, 15_000)
    expect(failed.status, `首次运行应失败：${JSON.stringify(failed)}`).toBe('failed')

    await uiLogin(page)
    await page.goto(`/runs/${code}/${first.runSeq}`)
    await expect(page.getByTestId('run-node-fail')).toBeVisible()
    const retryBtn = page.getByTestId('run-retry')
    await expect(retryBtn).toBeEnabled()
    const retryResp = page.waitForResponse(
      (r) => r.url().includes(`/api/runs/${code}/${first.runSeq}/retry-failed`) && r.request().method() === 'POST',
    )
    await retryBtn.click()
    // 重试为确认弹窗（okText「重试失败节点」）
    await confirmModal(page)
    const retryRes = await retryResp
    expect([200, 201], await retryRes.text()).toContain(retryRes.status())
    const retried = await retryRes.json()
    expect(retried.runSeq).toBeGreaterThan(first.runSeq)
    expect(retried.triggerType).toBe('retry')
    expect(retried.mode).toBe('real')

    // 新运行最终可查询到（仍会失败，但 retry 记录为失败终态）
    const retriedDone = await waitRunViaApi(request, token, code, retried.runSeq, 15_000)
    expect(retriedDone.triggerType).toBe('retry')
    expect(['failed', 'success']).toContain(retriedDone.status)

    // 运行历史列表列出失败运行与重试运行
    await page.goto('/runs')
    await expect(page.getByText(code).first()).toBeVisible({ timeout: 15_000 })
  })
})
