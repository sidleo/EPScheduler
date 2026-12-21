/**
 * 独立黑盒测试的隔离实例管理器。
 *
 * 只通过进程边界与 HTTP 交互：不 import 任何 packages/** 内部实现。
 * 隔离要素：临时 EPS_DATA_DIR、临时端口、测试管理员、最小环境变量（不继承 EPS_*）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export const TEST_ADMIN = {
  username: 'admin',
  password: 'Test-Admin-Pass-2026!',
  displayName: 'Test Admin',
}

export class WaitingForImplementationError extends Error {
  readonly code = 'WAITING_FOR_IMPLEMENTATION'
  constructor(message: string) {
    super(`[等待实现] ${message}`)
    this.name = 'WaitingForImplementationError'
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr && typeof addr === 'object') {
        const port = addr.port
        srv.close(() => resolvePort(port))
      } else {
        srv.close(() => reject(new Error('无法获取空闲端口')))
      }
    })
  })
}

interface ServerCommand {
  argv: string[]
  cwd: string
  label: string
}

/**
 * 解析 server 启动入口（优先构建产物，其次 tsx 直跑 TS 源码）。
 * 可用 EPS_SERVER_ENTRY 相对仓库根覆盖入口文件。
 */
export function resolveServerCommand(): ServerCommand {
  const override = process.env.EPS_SERVER_ENTRY
  const candidates: { file: string; label: string }[] = override
    ? [{ file: override, label: override }]
    : [
        { file: 'apps/server/dist/index.js', label: 'dist/index.js' },
        { file: 'apps/server/dist/main.js', label: 'dist/main.js' },
        { file: 'apps/server/src/index.ts', label: 'src/index.ts' },
        { file: 'apps/server/src/main.ts', label: 'src/main.ts' },
      ]
  for (const c of candidates) {
    const abs = resolve(REPO_ROOT, c.file)
    if (!existsSync(abs)) continue
    if (abs.endsWith('.ts')) {
      // 根 node_modules 里有 tsx；node --import tsx 直接跑 TS 入口。
      const tsxLoader = resolve(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')
      const args = ['--import', existsSync(tsxLoader) ? 'tsx' : 'tsx', abs]
      return { argv: [process.execPath, ...args], cwd: REPO_ROOT, label: c.label }
    }
    return { argv: [process.execPath, abs], cwd: REPO_ROOT, label: c.label }
  }
  throw new WaitingForImplementationError(
    '未找到可启动的 server 入口（apps/server/dist/index.js 或 apps/server/src/index.ts）；' +
      'core-dev 尚未交付可启动的 @epscheduler/server。',
  )
}

export interface InstanceOptions {
  /** 复用已有数据目录（重启恢复测试）；省略则新建临时目录。 */
  dataDir?: string
  /** 复用端口（重启恢复测试）；省略则分配空闲端口。 */
  port?: number
  /** 额外环境变量（会覆盖默认值）。 */
  env?: Record<string, string>
}

export interface ServerInstance {
  baseUrl: string
  port: number
  dataDir: string
  pid: number | undefined
  running: () => boolean
  logs: () => string
  /** 优雅停止（SIGTERM，超时后退 SIGKILL）。 */
  stop: () => Promise<void>
  /** 模拟崩溃（SIGKILL），用于重启恢复测试。 */
  kill: () => Promise<void>
  /** 仅清理临时数据目录（非复用目录）。 */
  cleanup: () => void
}

const MAX_LOG_CHARS = 64_000

export async function startInstance(options: InstanceOptions = {}): Promise<ServerInstance> {
  const ownsDataDir = !options.dataDir
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'eps-blackbox-'))
  const port = options.port ?? (await getFreePort())
  const cmd = resolveServerCommand()

  // 不继承外部的 EPS_* 变量，避免误连生产数据或生产凭证。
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
    EPS_PORT: String(port),
    EPS_HOST: '127.0.0.1',
    EPS_ADMIN_USERNAME: TEST_ADMIN.username,
    EPS_ADMIN_PASSWORD: TEST_ADMIN.password,
    ...options.env,
  }

  let logs = ''
  const child: ChildProcess = spawn(cmd.argv[0]!, cmd.argv.slice(1), {
    cwd: cmd.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const append = (chunk: Buffer, stream: 'out' | 'err') => {
    logs += `[${stream}] ${chunk.toString('utf8')}`
    if (logs.length > MAX_LOG_CHARS) logs = logs.slice(-MAX_LOG_CHARS)
  }
  child.stdout?.on('data', (d: Buffer) => append(d, 'out'))
  child.stderr?.on('data', (d: Buffer) => append(d, 'err'))

  let exited = false
  let exitInfo = ''
  child.on('exit', (code, signal) => {
    exited = true
    exitInfo = `exit code=${code} signal=${signal}`
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30_000
  let healthy = false
  let lastErr = ''
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `EPScheduler server 提前退出（${exitInfo}，入口 ${cmd.label}）。\n----- server logs -----\n${logs}`,
      )
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) })
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { status?: string } | null
        if (body && body.status === 'ok') {
          healthy = true
          break
        }
        lastErr = `health 返回非 ok: ${JSON.stringify(body)}`
      } else {
        lastErr = `health HTTP ${res.status}`
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await sleep(100)
  }
  if (!healthy) {
    child.kill('SIGKILL')
    throw new Error(
      `EPScheduler server 在 30s 内未就绪（${baseUrl}/api/health：${lastErr}，入口 ${cmd.label}）。\n` +
        `----- server logs -----\n${logs}`,
    )
  }

  const waitExit = async (signal: NodeJS.Signals, forceAfterMs: number) => {
    if (exited) return
    child.kill(signal)
    const end = Date.now() + forceAfterMs
    while (!exited && Date.now() < end) await sleep(50)
    if (!exited) {
      child.kill('SIGKILL')
      const end2 = Date.now() + 3000
      while (!exited && Date.now() < end2) await sleep(50)
    }
  }

  return {
    baseUrl,
    port,
    dataDir,
    pid: child.pid,
    running: () => !exited,
    logs: () => logs,
    stop: async () => {
      await waitExit('SIGTERM', 5000)
    },
    kill: async () => {
      await waitExit('SIGKILL', 3000)
    },
    cleanup: () => {
      if (ownsDataDir) rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

export interface WaitOptions {
  timeoutMs?: number
  intervalMs?: number
  label?: string
}

/** 轮询直到 check 返回非 undefined；超时抛出带最后状态的错误。 */
export async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  options: WaitOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const intervalMs = options.intervalMs ?? 100
  const deadline = Date.now() + timeoutMs
  let last: unknown
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined) return value
      last = value
    } catch (err) {
      lastErr = err
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `waitFor 超时（${options.label ?? 'condition'}，${timeoutMs}ms）；最后值=${JSON.stringify(last)}` +
      (lastErr ? `；最后错误=${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ''),
  )
}
