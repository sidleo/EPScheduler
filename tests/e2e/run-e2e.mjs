/**
 * Playwright E2E 入口：先确保 Web 已构建，再启动 Playwright（其 webServer 会起隔离后端）。
 * 用法：node tests/e2e/run-e2e.mjs [额外的 playwright 参数]
 * 环境：EPS_E2E_SKIP_BUILD=1 跳过 web 构建；EPS_E2E_GREP=xxx 只跑匹配测试。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TESTS_DIR = resolve(HERE, '..')
const REPO_ROOT = resolve(TESTS_DIR, '..')
const WEB_DIST = process.env.EPS_WEB_DIST ?? join(REPO_ROOT, 'apps/web/dist')

if (process.env.EPS_E2E_SKIP_BUILD !== '1' || !existsSync(join(WEB_DIST, 'index.html'))) {
  console.log('[e2e] 构建 Web：pnpm --filter @epscheduler/web build')
  const build = spawnSync('pnpm', ['--filter', '@epscheduler/web', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: process.env,
  })
  if (build.status !== 0) {
    console.error(`[e2e] Web 构建失败（exit ${build.status}）`)
    process.exit(build.status ?? 1)
  }
}

const pwBin = join(TESTS_DIR, 'node_modules', '.bin', 'playwright')
const args = ['test', '-c', join(TESTS_DIR, 'playwright.config.ts')]
if (process.env.EPS_E2E_GREP) args.push('-g', process.env.EPS_E2E_GREP)
args.push(...process.argv.slice(2))

const result = spawnSync(pwBin, args, {
  cwd: TESTS_DIR,
  stdio: 'inherit',
  env: {
    ...process.env,
    EPS_WEB_DIST: WEB_DIST,
  },
})
process.exit(result.status ?? 1)
