import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import {
  adminPlugin,
  apiPlugin,
  assetsFeaturePlugin,
  extensionsPlugin,
  auditPlugin,
  authPlugin,
  catalogFeaturePlugin,
  dbPlugin,
  eventsPlugin,
  jobsFeaturePlugin,
  migrateLegacyAssets,
  nodesPlugin,
  pluginsPlugin,
  runsFeaturePlugin,
  schedulerPlugin,
  type Fetcher,
  type Plugins,
  type Runner,
} from '@epscheduler/core'
import type { ApiService, DbService } from '@epscheduler/sdk'

export type LogLevel = 'info' | 'warn' | 'error'

export interface StartServerOptions {
  dataDir?: string
  host?: string
  port?: number
  adminUsername?: string
  adminPassword?: string
  githubToken?: string
  githubApiBase?: string
  fetcher?: Fetcher
  version?: string
  webDist?: string | null
  schedulerDisabled?: boolean
  schedulerTickMs?: number
  activationTimeoutMs?: number
  cookieSecure?: boolean
  /** EPS_TRUST_PROXY: '1'/'true' trusts the reverse proxy; otherwise a Fastify/Express trustProxy value. */
  trustProxy?: boolean | string
  assetsDir?: string
  defaultTimezone?: string
  /** Load the built-in `@epscheduler/plugin-general` node pack (default true). */
  loadGeneral?: boolean
  onLog?: (level: LogLevel, message: string) => void
}

export interface RunningServer {
  ctx: Context
  url: string
  host: string
  port: number
  version: string
  dataDir: string
  /** In-process API service (Fastify instance reachable via `(api as any).fastify`). */
  api: ApiService
  close(): Promise<void>
}

function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function resolveWebDist(option: string | null | undefined): string | null {
  const candidates: string[] = []
  if (typeof option === 'string' && option !== '') candidates.push(resolve(option))
  const fromEnv = env('EPS_WEB_DIST')
  if (fromEnv) candidates.push(resolve(fromEnv))
  candidates.push(resolve(process.cwd(), 'apps/web/dist'))
  candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../../../apps/web/dist'))
  for (const c of candidates) {
    try {
      if (existsSync(join(c, 'index.html'))) return c
    } catch {
      /* ignore malformed paths */
    }
  }
  if (option === null) return null
  return null
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const log: (level: LogLevel, message: string) => void =
    options.onLog ??
    ((level, message) => {
      if (level === 'error') console.error(`[eps] ${message}`)
      else if (level === 'warn') console.warn(`[eps] ${message}`)
    })

  const dataDir = resolve(options.dataDir ?? env('EPS_DATA_DIR') ?? './data')
  const assetsDir = resolve(options.assetsDir ?? env('EPS_ASSETS_DIR') ?? join(dataDir, 'assets'))
  const host = options.host ?? env('EPS_HOST') ?? '127.0.0.1'
  const port = options.port ?? (env('EPS_PORT') !== undefined ? Number(env('EPS_PORT')) : 9434)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid EPS_PORT: ${String(port)}`)
  const version = options.version ?? env('EPS_VERSION') ?? '1.0.0'
  const adminUsername = options.adminUsername ?? env('EPS_ADMIN_USERNAME') ?? 'admin'
  const adminPassword = options.adminPassword ?? env('EPS_ADMIN_PASSWORD') ?? 'admin123'
  const githubToken = options.githubToken ?? env('EPS_GITHUB_TOKEN')
  const githubApiBase = options.githubApiBase ?? env('EPS_GITHUB_API_BASE')
  const schedulerDisabled = options.schedulerDisabled ?? env('EPS_SCHEDULER_DISABLED') === '1'
  const rawTick = options.schedulerTickMs ?? (env('EPS_SCHEDULER_TICK_MS') !== undefined ? Number(env('EPS_SCHEDULER_TICK_MS')) : 1000)
  const schedulerTickMs = Number.isFinite(rawTick) && rawTick > 0 ? Math.max(10, Math.floor(rawTick)) : 1000
  const activationTimeoutMs =
    options.activationTimeoutMs ??
    (env('EPS_PLUGIN_ACTIVATION_TIMEOUT_MS') !== undefined ? Number(env('EPS_PLUGIN_ACTIVATION_TIMEOUT_MS')) : 10_000)
  const cookieSecure = options.cookieSecure ?? env('EPS_COOKIE_SECURE') === '1'
  const rawTrustProxy = options.trustProxy ?? env('EPS_TRUST_PROXY')
  const trustProxy: boolean | string =
    rawTrustProxy === undefined || rawTrustProxy === '' || rawTrustProxy === '0' || rawTrustProxy === 'false'
      ? false
      : rawTrustProxy === '1' || rawTrustProxy === 'true'
        ? true
        : rawTrustProxy
  const defaultTimezone = options.defaultTimezone ?? env('EPS_TIMEZONE') ?? 'Asia/Shanghai'
  const webDist = resolveWebDist(options.webDist)

  mkdirSync(dataDir, { recursive: true })
  mkdirSync(assetsDir, { recursive: true })

  const ctx = new Context()

  // Minimal kernel services. All business services (secrets/process/assets/nodes/graph/jobs/
  // runner/scheduler) and business APIs are provided by the built-in workspace plugin below.
  await ctx.plugin(dbPlugin, { dataDir })
  await ctx.plugin(eventsPlugin)
  await ctx.plugin(auditPlugin)
  await ctx.plugin(authPlugin)
  await ctx.plugin(extensionsPlugin)
  await ctx.plugin(pluginsPlugin, {
    dataDir,
    hostVersion: version,
    githubToken,
    githubApiBase,
    fetcher: options.fetcher,
    activationTimeoutMs,
    onLog: log,
  })
  await ctx.plugin(apiPlugin, { host, port, version, webDist, cookieSecure, trustProxy })

  // Seed the local development administrator only when the users table is empty.
  const usingDefaultAdmin = adminUsername === 'admin' && adminPassword === 'admin123'
  try {
    const seeded = ctx.auth.seedAdmin(adminUsername, adminPassword)
    if (seeded) {
      if (usingDefaultAdmin) {
        log('warn', 'Seeded default administrator admin/admin123 — local development only. Set EPS_ADMIN_USERNAME and EPS_ADMIN_PASSWORD before exposing the server.')
      } else {
        log('info', `Seeded administrator "${adminUsername}" from environment configuration.`)
      }
    }
  } catch (err) {
    log('error', `Failed to seed administrator: ${err instanceof Error ? err.message : String(err)}`)
  }

  // One-time copy of legacy global assets into personal roots of eligible users
  // (admin/editor + revision publishers). Legacy files stay on disk but APIs serve personal roots only.
  try {
    migrateLegacyAssets({ baseDir: assetsDir, db: ctx.db, log })
  } catch (err) {
    log('warn', `Legacy assets migration failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Built-in functional plugins, loaded/unloaded by the plugin manager in memory. Registration
  // order hints (order) keep the visible catalog as general → nodes → assets → jobs → runs →
  // scheduler → catalog → plugins → admin → external.
  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-nodes',
    version: '1.0.0',
    displayName: '节点注册表',
    description: '管理节点类型注册与可用性目录',
    permissions: [],
    nodes: [],
    canDisable: false,
    requires: [],
    order: 10,
    component: nodesPlugin,
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-assets',
    version: '1.0.0',
    displayName: '代码资源',
    description: '代码资源存储与在编辑器中的读取/写入',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: [],
    components: [{ id: 'web:files', type: 'web', label: '文件管理', requires: ['api:assets'] }],
    order: 20,
    component: assetsFeaturePlugin,
    config: { dir: assetsDir },
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-jobs',
    version: '1.0.0',
    displayName: '作业管理',
    description: '作业管理、在线编辑、发布回滚、导入导出与 Webhook 触发',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: ['nodes', 'assets'],
    components: [
      { id: 'web:jobs', type: 'web', label: '作业列表', requires: ['api:jobs'] },
      { id: 'web:job-editor', type: 'web', label: '在线编辑器', requires: ['api:assets', 'api:catalog', 'api:jobs'] },
    ],
    order: 30,
    component: jobsFeaturePlugin,
    config: { hostVersion: version, defaultTimezone },
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-runs',
    version: '1.0.0',
    displayName: '运行与历史',
    description: '运行触发、历史查询、停止重试与节点日志',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: ['nodes', 'assets', 'jobs'],
    components: [
      { id: 'web:runs', type: 'web', label: '运行历史', requires: ['api:runs'] },
      { id: 'web:run-detail', type: 'web', label: '运行详情', requires: ['api:runs'] },
    ],
    order: 40,
    component: runsFeaturePlugin,
    config: { hostVersion: version, dataDir },
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-scheduler',
    version: '1.0.0',
    displayName: '调度器',
    description: '定时调度与错过触发回收',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: ['jobs', 'runs'],
    order: 50,
    component: schedulerPlugin,
    config: { tickMs: schedulerTickMs, disabled: schedulerDisabled },
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-catalog',
    version: '1.0.0',
    displayName: '节点目录',
    description: '节点类型目录与运行时环境目录',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: ['nodes'],
    components: [{ id: 'web:catalog', type: 'web', label: '节点目录', requires: ['api:catalog'] }],
    order: 60,
    component: catalogFeaturePlugin,
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-plugins',
    version: '1.0.0',
    displayName: '插件管理',
    description: '内置插件目录与插件管理控制面（管理 API 常驻内核）',
    permissions: [],
    nodes: [],
    canDisable: false,
    requires: [],
    components: [{ id: 'web:plugins', type: 'web', label: '插件管理', canDisable: false }],
    order: 70,
  })

  ctx.plugins.registerBuiltin({
    name: '@epscheduler/plugin-admin',
    version: '1.0.0',
    displayName: '系统管理',
    description: '用户管理与系统设置（用户管理、审计查询）',
    permissions: [],
    nodes: [],
    canDisable: true,
    requires: [],
    components: [{ id: 'web:system', type: 'web', label: '系统管理', requires: ['api:audits', 'api:users'] }],
    order: 80,
    component: adminPlugin,
  })

  // Restore installed external plugins; built-in components load first (workspace provides the
  // node/graph/jobs/runner/etc services that installed plugins may depend on).
  await ctx.plugins.init()

  if (options.loadGeneral !== false) {
    try {
      const mod = (await import('@epscheduler/plugin-general')) as Record<string, unknown>
      const component = (mod.default ?? mod) as { name?: string; inject?: string[]; apply?: (ctx: unknown) => void }
      const before = new Set(ctx.nodes.list().map((d) => d.code))
      const fiber = (ctx as unknown as { plugin: (c: unknown, cfg?: unknown) => PromiseLike<unknown> }).plugin(component, {})
      await fiber
      const newCodes = ctx.nodes
        .list()
        .map((d) => d.code)
        .filter((c) => !before.has(c))
      const providerName = typeof mod.PLUGIN_NAME === 'string' ? mod.PLUGIN_NAME : '@epscheduler/plugin-general'
      const providerVersion = typeof mod.PLUGIN_VERSION === 'string' ? mod.PLUGIN_VERSION : '1.2.2'
      ;(ctx.nodes as unknown as { stampProvider: (codes: string[], p: { name: string; version: string }) => boolean }).stampProvider(newCodes, {
        name: providerName,
        version: providerVersion,
      })
      // Built-in plugins are listed with installed plugins but live only in memory (no DB row).
      ctx.plugins.registerBuiltin({
        name: providerName,
        version: providerVersion,
        displayName: '通用节点',
        description: '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点',
        permissions: ['subprocess', 'network'],
        nodes: newCodes.map((code) => ({ code, displayName: ctx.nodes.getInfo(code)?.displayName ?? code })),
        canDisable: false,
        requires: [],
        order: 0,
      })
    } catch (err) {
      log('warn', `General node pack could not be loaded: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Business services live in disableable built-in plugins; read them lazily so a persisted
  // disabled runs/scheduler built-in does not break startup or shutdown.
  const lazyService = <T>(name: string): T | undefined => {
    try {
      const getter = (ctx as unknown as { get?: (n: string) => unknown }).get
      return typeof getter === 'function' ? (getter.call(ctx, name) as T | undefined) : undefined
    } catch {
      return undefined
    }
  }
  const runnerService = lazyService<Runner>('runner')
  const schedulerService = lazyService<{ start(): void; stop(): void }>('scheduler')

  // Crash recovery: runs left pending/running by a previous process become interrupted.
  const recovered = runnerService ? runnerService.recoverInterrupted() : 0
  if (recovered > 0) log('warn', `Marked ${recovered} unfinished run(s) as interrupted after restart.`)

  // Start HTTP first, then the scheduler loop.
  await ctx.api.start()
  if (!schedulerDisabled && schedulerService) schedulerService.start()

  const db: DbService = ctx.db
  const runner = runnerService
  const plugins = ctx.plugins as unknown as Plugins
  const api = ctx.api
  const url = api.url ?? `http://${host}:${port}`
  const actualHost = host
  const parsedPort = Number(new URL(url).port || port)

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    try {
      schedulerService?.stop()
    } catch {
      /* ignore */
    }
    try {
      await plugins.dispose()
    } catch {
      /* ignore */
    }
    try {
      await runner?.shutdown(1500)
    } catch {
      /* ignore */
    }
    try {
      await api.stop()
    } catch {
      /* ignore */
    }
    try {
      await ctx.fiber.dispose()
    } catch {
      /* ignore */
    }
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }

  return {
    ctx,
    url,
    host: actualHost,
    port: parsedPort,
    version,
    dataDir,
    api,
    close,
  }
}
