import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { Context } from 'cordis'
import {
  apiPlugin,
  extensionsPlugin,
  auditPlugin,
  authPlugin,
  dbPlugin,
  eventsPlugin,
  jobResourcesPlugin,
  migrateLegacyAssets,
  pluginsPlugin,
  processPlugin,
  secretsPlugin,
  triggersPlugin,
  type Fetcher,
  type Plugins,
  type Runner,
} from '@epscheduler/core'
import { builtinManifest } from './builtin-manifest.js'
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
  /** Path to the built agent skill archive (epscheduler-skill.zip). */
  skillZipPath?: string | null
  schedulerDisabled?: boolean
  schedulerTickMs?: number
  activationTimeoutMs?: number
  cookieSecure?: boolean
  /** EPS_TRUST_PROXY: '1'/'true' trusts the reverse proxy; otherwise a Fastify/Express trustProxy value. */
  trustProxy?: boolean | string
  assetsDir?: string
  /** EPS_JOB_RESOURCES_DIR; default `<dataDir>/job-resources`. */
  jobResourcesDir?: string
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

function resolveSkillZip(option: string | null | undefined): string | null {
  if (option === null) return null
  if (typeof option === 'string' && option !== '') {
    const explicit = resolve(option)
    if (!existsSync(explicit)) throw new Error(`Agent Skill archive not found: ${explicit}`)
    return explicit
  }
  if (env('EPS_SKILL_DISABLED') === '1') return null
  const explicit = env('EPS_SKILL_PATH') ? resolve(env('EPS_SKILL_PATH')!) : null
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`Agent Skill archive not found: ${explicit}`)
    return explicit
  }
  const candidates: string[] = []
  const here = dirname(fileURLToPath(import.meta.url))
  candidates.push(resolve(here, 'agent-skill/epscheduler-skill.zip'))
  candidates.push(resolve(here, '../dist/agent-skill/epscheduler-skill.zip'))
  candidates.push(resolve(process.cwd(), 'apps/server/dist/agent-skill/epscheduler-skill.zip'))
  return candidates.find((p) => existsSync(p)) ?? null
}

function packageVersion(): string {
  try {
    const file = resolve(dirname(fileURLToPath(import.meta.url)), '../package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  } catch {
    /* fall through */
  }
  return '1.0.0'
}

/** Read the version stamped into SKILL.md inside the deterministic skill ZIP. */
function readSkillArchiveVersion(zipPath: string): string | null {
  try {
    const buf = readFileSync(zipPath)
    let offset = 0
    while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
      const method = buf.readUInt16LE(offset + 8)
      const compressedSize = buf.readUInt32LE(offset + 18)
      const nameLen = buf.readUInt16LE(offset + 26)
      const extraLen = buf.readUInt16LE(offset + 28)
      const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
      const dataStart = offset + 30 + nameLen + extraLen
      if (dataStart + compressedSize > buf.length) return null
      if (name === 'epscheduler/SKILL.md') {
        const compressed = buf.subarray(dataStart, dataStart + compressedSize)
        const data = method === 8 ? inflateRawSync(compressed) : method === 0 ? compressed : null
        if (!data) return null
        const match = /^Bundled CLI version:\s*(\S+)/m.exec(data.toString('utf8'))
        return match?.[1] ?? null
      }
      offset = dataStart + compressedSize
    }
  } catch {
    /* malformed archive */
  }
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
  const jobResourcesDir = resolve(options.jobResourcesDir ?? env('EPS_JOB_RESOURCES_DIR') ?? join(dataDir, 'job-resources'))
  const host = options.host ?? env('EPS_HOST') ?? '127.0.0.1'
  const port = options.port ?? (env('EPS_PORT') !== undefined ? Number(env('EPS_PORT')) : 9434)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid EPS_PORT: ${String(port)}`)
  const version = options.version ?? env('EPS_VERSION') ?? packageVersion()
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
  const skillZipPath = resolveSkillZip(options.skillZipPath)
  if (skillZipPath) {
    const archiveVersion = readSkillArchiveVersion(skillZipPath)
    if (!archiveVersion) {
      throw new Error(`Cannot read the Agent Skill version from ${skillZipPath}. Rebuild it with pnpm build:skill.`)
    }
    if (archiveVersion !== version) {
      throw new Error(
        `Agent Skill archive version ${archiveVersion} does not match server version ${version}. Rebuild it with EPS_VERSION=${version} pnpm build:skill.`,
      )
    }
  }

  mkdirSync(dataDir, { recursive: true })
  mkdirSync(assetsDir, { recursive: true })

  const ctx = new Context()

  // Minimal kernel services. All business services (secrets/process/assets/nodes/graph/jobs/
  // runner/scheduler) and business APIs are provided by the built-in workspace plugin below.
  await ctx.plugin(dbPlugin, { dataDir })
  await ctx.plugin(jobResourcesPlugin, { root: jobResourcesDir })
  await ctx.plugin(eventsPlugin)
  await ctx.plugin(auditPlugin)
  await ctx.plugin(authPlugin)
  await ctx.plugin(extensionsPlugin)
  // Foundational runtime capabilities are loaded by the composition root (not owned by the
  // disableable runs plugin) so node packs/other plugins can rely on them independently.
  await ctx.plugin(processPlugin)
  await ctx.plugin(secretsPlugin)
  await ctx.plugin(triggersPlugin)
  await ctx.plugin(pluginsPlugin, {
    dataDir,
    hostVersion: version,
    githubToken,
    githubApiBase,
    fetcher: options.fetcher,
    activationTimeoutMs,
    onLog: log,
  })
  await ctx.plugin(apiPlugin, { host, port, version, webDist, skillZipPath, cookieSecure, trustProxy })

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

  // Built-in functional plugins, loaded/unloaded by the plugin manager in memory. A single
  // declarative manifest defines names, order, dependencies, components and config; register
  // in manifest order so list order and init activation order agree.
  for (const builtin of builtinManifest({ assetsDir, dataDir, version, defaultTimezone, schedulerTickMs, schedulerDisabled })) {
    ctx.plugins.registerBuiltin(builtin)
  }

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
    // Teardown order: stop producers (scheduler + backfill loops) before unloading plugins and
    // shutting down the runner, so no new runs can be created while services are being removed.
    try {
      schedulerService?.stop()
      lazyService<{ stop(): void }>('scheduler')?.stop()
    } catch {
      /* ignore */
    }
    try {
      await lazyService<{ stop?: () => Promise<void> | void }>('triggers')?.stop?.()
    } catch {
      /* ignore */
    }
    try {
      await lazyService<{ dispose?: (waitMs?: number) => Promise<void> }>('backfill')?.dispose?.(1500)
    } catch {
      /* ignore */
    }
    try {
      await plugins.dispose()
    } catch {
      /* ignore */
    }
    try {
      await (runner ?? lazyService<Runner>('runner'))?.shutdown(1500)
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
