import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ADMIN_USERNAME = process.env.EPS_E2E_ADMIN_USERNAME ?? 'admin'
export const ADMIN_PASSWORD = process.env.EPS_E2E_ADMIN_PASSWORD ?? 'Test-Admin-Pass-2026!'
export const E2E_PORT = process.env.EPS_E2E_PORT ?? '4180'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')

export interface E2eFixtureInfo {
  repoUrl: string
  tag: string
  commit: string
  packages: { name: string; version: string; sha256: string; nodes: string[] }[]
}

/** 读取 server-for-e2e.ts 写出的插件夹具信息（webServer 就绪后存在）。 */
export function readFixtureInfo(): E2eFixtureInfo {
  const file = join(REPO_ROOT, 'reports/tests/e2e-fixture.json')
  return JSON.parse(readFileSync(file, 'utf8')) as E2eFixtureInfo
}

/** 与 web 端 safeTestId 相同的规则：非 Unicode 字母/数字序列折叠为 '-'（保留中文分组名）。 */
export function safeId(name: string): string {
  return name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
}

/** 展开「内置插件」单一折叠组（默认折叠；12 个内置插件行平铺在 plugin-builtin-content 中）。 */
export async function expandBuiltinPlugins(page: Page): Promise<void> {
  const toggle = page.getByTestId('plugin-builtin-toggle')
  await expect(toggle).toBeVisible({ timeout: 10_000 })
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('plugin-builtin-content')).toBeVisible({ timeout: 10_000 })
}

/** 折叠「内置插件」组（若当前已折叠则保持）。 */
export async function collapseBuiltinPlugins(page: Page): Promise<void> {
  const toggle = page.getByTestId('plugin-builtin-toggle')
  await expect(toggle).toBeVisible({ timeout: 10_000 })
  if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByTestId('plugin-builtin-content')).toHaveCount(0)
}

export function unique(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`.toLowerCase()
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

export async function apiLogin(
  request: APIRequestContext,
  username = ADMIN_USERNAME,
  password = ADMIN_PASSWORD,
): Promise<string> {
  const res = await request.post('/api/auth/login', { data: { username, password } })
  if (res.status() !== 200) throw new Error(`API 登录失败：HTTP ${res.status()} ${await res.text()}`)
  const body = await res.json()
  return body.accessToken as string
}

/** UI 登录（默认管理员），等待离开 /login。 */
export async function uiLogin(
  page: Page,
  username = ADMIN_USERNAME,
  password = ADMIN_PASSWORD,
): Promise<void> {
  await page.goto('/login')
  await page.locator('#login-username, [data-testid="login-username"]').first().fill(username)
  await page.locator('#login-password, [data-testid="login-password"]').first().fill(password)
  await page.getByTestId('login-submit').click()
  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 })
}

/** 某些 antd 复合组件的 data-testid 在外层 wrapper 上，输入框是其内部 input/textarea。 */
export function inputFor(page: Page, testId: string) {
  return page.locator(`input[data-testid="${testId}"], textarea[data-testid="${testId}"], [data-testid="${testId}"] input, [data-testid="${testId}"] textarea`).first()
}

/** AntD Modal.confirm：点击主按钮（确定/动作词）。 */
export async function confirmModal(page: Page): Promise<void> {
  const modal = page.locator('.ant-modal-confirm').last()
  await expect(modal).toBeVisible({ timeout: 10_000 })
  await modal.locator('.ant-modal-confirm-btns .ant-btn-primary').click()
  await expect(modal).toBeHidden({ timeout: 15_000 }).catch(() => {})
}

export function makeDraft(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    name: 'E2E 合成作业',
    description: 'e2e fixture',
    group: 'e2e',
    tags: ['e2e'],
    owner: 'tester',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 },
    defaultParams: {},
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: { nodes: [], edges: [], hooks: [] },
    ...overrides,
  }
}

export function noopDraft(nodeConfig: Record<string, unknown> = { message: 'e2e' }, overrides: Record<string, unknown> = {}) {
  return makeDraft({
    ...overrides,
    graph: {
      nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', title: 'noop', config: { message: 'e2e', ...nodeConfig } }],
      edges: [],
      hooks: [],
    },
  })
}

/** 通过 API 创建作业 → 保存 draft → 发布，返回 code。 */
export async function createPublishedJobViaApi(
  request: APIRequestContext,
  token: string,
  code: string,
  draft: Record<string, unknown>,
): Promise<void> {
  const headers = bearer(token)
  const create = await request.post('/api/jobs', { headers, data: { code, name: `E2E ${code}` } })
  if (create.status() !== 201) throw new Error(`创建作业失败：HTTP ${create.status()} ${await create.text()}`)
  const put = await request.put(`/api/jobs/${code}`, { headers, data: draft })
  if (put.status() !== 200) throw new Error(`保存草稿失败：HTTP ${put.status()} ${await put.text()}`)
  const pub = await request.post(`/api/jobs/${code}/publish`, { headers, data: { message: 'e2e fixture' } })
  if (pub.status() !== 200) throw new Error(`发布失败：HTTP ${pub.status()} ${await pub.text()}`)
}

/** 轮询运行终态（通过 API）。 */
export async function waitRunViaApi(
  request: APIRequestContext,
  token: string,
  code: string,
  runSeq: number,
  timeoutMs = 20_000,
): Promise<any> {
  const end = Date.now() + timeoutMs
  let last: any = null
  while (Date.now() < end) {
    const res = await request.get(`/api/runs/${code}/${runSeq}`, { headers: bearer(token) })
    if (res.status() === 200) {
      last = await res.json()
      if (['success', 'failed', 'cancelled', 'interrupted'].includes(last.status)) return last
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待运行 ${code}/${runSeq} 终态超时；最后状态：${JSON.stringify(last)}`)
}
