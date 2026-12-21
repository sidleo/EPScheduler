import { defineConfig } from '@playwright/test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..')
const PORT = Number(process.env.EPS_E2E_PORT ?? 4180)
const baseURL = process.env.EPS_E2E_BASE_URL ?? `http://127.0.0.1:${PORT}`
const reportsDir = join(REPO_ROOT, 'reports/tests')

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 12_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [
    ['list'],
    ['json', { outputFile: join(reportsDir, 'playwright-results.json') }],
    ['html', { outputFolder: join(reportsDir, 'playwright-html'), open: 'never' }],
  ],
  outputDir: join(REPO_ROOT, 'reports/tests/playwright-artifacts'),
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 12_000,
    navigationTimeout: 20_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node --import tsx tests/e2e/server-for-e2e.ts',
    cwd: REPO_ROOT,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      EPS_E2E_PORT: String(PORT),
      EPS_E2E_ADMIN_PASSWORD: process.env.EPS_E2E_ADMIN_PASSWORD ?? 'Test-Admin-Pass-2026!',
      EPS_WEB_DIST: process.env.EPS_WEB_DIST ?? join(REPO_ROOT, 'apps/web/dist'),
    },
  },
})
