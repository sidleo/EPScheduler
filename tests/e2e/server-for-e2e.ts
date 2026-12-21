/**
 * Playwright webServer（TS 版）：
 *  1) 生成 E2E 插件夹具 release（@fixture/eps-plugin-e2e + @fixture/eps-plugin-e2e-other）
 *  2) 起本地假 GitHub API（EPS_GITHUB_API_BASE），供插件向导 resolve/install 走真实链路（不访问外网）
 *  3) 起隔离后端（临时 EPS_DATA_DIR、临时端口），托管已构建的 apps/web/dist
 *  4) 写 reports/tests/e2e-fixture.json 供用例读取（repo URL / 包名 / 版本 / tag）
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRelease, echoNode } from '../helpers/plugin-fixtures.ts'
import { startFakeGithub } from '../helpers/fake-github.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const PORT = process.env.EPS_E2E_PORT ?? '4180'
const ADMIN_USERNAME = process.env.EPS_E2E_ADMIN_USERNAME ?? 'admin'
const ADMIN_PASSWORD = process.env.EPS_E2E_ADMIN_PASSWORD ?? 'Test-Admin-Pass-2026!'
const WEB_DIST = process.env.EPS_WEB_DIST ?? join(REPO_ROOT, 'apps/web/dist')
const REPORTS = join(REPO_ROOT, 'reports/tests')

if (!existsSync(join(WEB_DIST, 'index.html'))) {
  console.error(`[e2e] 未找到 Web 构建产物：${WEB_DIST}/index.html；请先运行 pnpm --filter @epscheduler/web build`)
  process.exit(3)
}

mkdirSync(REPORTS, { recursive: true })

// 1) 插件夹具 release
const releaseDir = join(tmpdir(), `eps-e2e-release-${PORT}`)
rmSync(releaseDir, { recursive: true, force: true })
const release = buildRelease(
  [
    {
      name: '@fixture/eps-plugin-e2e',
      version: '1.0.0',
      displayName: 'E2E 夹具插件',
      description: 'e2e synthetic plugin',
      nodes: [echoNode('fixture.e2e.echo', 'E2E Echo')],
    },
    {
      name: '@fixture/eps-plugin-e2e-other',
      version: '1.0.0',
      displayName: 'E2E 其他插件',
      description: 'e2e synthetic plugin (must not be installed implicitly)',
      nodes: [echoNode('fixture.e2e.other', 'E2E Other')],
    },
  ],
  { release: 'e2e.v1.0.0', dir: releaseDir },
)

// 2) 假 GitHub
const assets = [
  { name: 'eps-plugins.json', body: readFileSync(release.indexFile) },
  ...release.plugins.map((p) => ({ name: p.tarball, body: readFileSync(p.tarballPath) })),
]
const fake = await startFakeGithub([
  {
    owner: 'fixture-org',
    repo: 'eps-plugins',
    releases: [{ tag: 'v1.0.0', commit: release.index.commit, assets }],
  },
])

const fixtureInfo = {
  repoUrl: 'https://github.com/fixture-org/eps-plugins',
  tag: 'v1.0.0',
  commit: release.index.commit,
  packages: release.plugins.map((p) => ({
    name: p.spec.name,
    version: p.spec.version,
    sha256: p.sha256,
    nodes: (p.spec.nodes ?? []).map((n) => n.code),
  })),
}
writeFileSync(join(REPORTS, 'e2e-fixture.json'), JSON.stringify(fixtureInfo, null, 2))

// 3) 后端实例
function resolveEntry(): string {
  const override = process.env.EPS_SERVER_ENTRY
  const candidates = override
    ? [override]
    : ['apps/server/dist/index.js', 'apps/server/dist/main.js', 'apps/server/src/index.ts', 'apps/server/src/main.ts']
  for (const rel of candidates) {
    const abs = resolve(REPO_ROOT, rel)
    if (existsSync(abs)) return abs
  }
  console.error('[e2e] 未找到 server 入口（apps/server/dist/index.js 或 apps/server/src/index.ts）')
  process.exit(2)
}

const entry = resolveEntry()
const argv = entry.endsWith('.ts') ? [process.execPath, '--import', 'tsx', entry] : [process.execPath, entry]

const dataDir = process.env.EPS_E2E_DATA_DIR ?? join(tmpdir(), `eps-e2e-data-${PORT}`)
rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const baseEnv: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue
  if (k.startsWith('EPS_')) continue
  baseEnv[k] = v
}
const env: Record<string, string> = {
  ...baseEnv,
  NODE_ENV: 'test',
  EPS_DATA_DIR: dataDir,
  EPS_PORT: String(PORT),
  EPS_HOST: '127.0.0.1',
  EPS_ADMIN_USERNAME: ADMIN_USERNAME,
  EPS_ADMIN_PASSWORD: ADMIN_PASSWORD,
  EPS_WEB_DIST: WEB_DIST,
  EPS_SCHEDULER_TICK_MS: '200',
  EPS_GITHUB_API_BASE: fake.baseUrl,
}

const child = spawn(argv[0]!, argv.slice(1), { cwd: REPO_ROOT, env, stdio: 'inherit' })
let closing = false
const shutdown = (code: number) => {
  if (closing) return
  closing = true
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
  // 兜底：最多等 800ms 清理，然后强制退出（避免 keep-alive 连接让 fake server close 挂住、遗留进程占用端口）
  const hardExit = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    process.exit(code)
  }, 800)
  hardExit.unref?.()
  void fake
    .close()
    .catch(() => {})
    .finally(() => {
      clearTimeout(hardExit)
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      process.exit(code)
    })
}
child.on('exit', (code, signal) => {
  console.error(`[e2e] server 已退出 code=${code} signal=${signal}`)
  shutdown(code ?? 0)
})
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    shutdown(0)
  })
}
