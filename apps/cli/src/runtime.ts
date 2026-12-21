import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'

export interface CliConfig {
  server?: string
  accessToken?: string
}

const DEFAULT_SERVER = 'http://127.0.0.1:9434'

export class CliError extends Error {}

function configDir(): string {
  return process.env.EPS_CONFIG_DIR && process.env.EPS_CONFIG_DIR !== '' ? process.env.EPS_CONFIG_DIR : join(homedir(), '.eps')
}

export function configPath(): string {
  return join(configDir(), 'config.json')
}

export function loadConfig(): CliConfig {
  try {
    const text = readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(text) as CliConfig
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function saveConfig(config: CliConfig): void {
  const dir = configDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(configPath(), JSON.stringify(config, null, 2), { mode: 0o600 })
  try {
    chmodSync(configPath(), 0o600)
  } catch {
    /* best effort */
  }
}

export interface GlobalOptions {
  server?: string
  token?: string
}

let globalOptions: GlobalOptions = {}

/** Merge global flags from the action command up to the root (child values win). */
export function collectGlobalOptions(actionCommand: Command): void {
  let cmd: Command | null = actionCommand
  while (cmd) {
    const opts = cmd.opts() as GlobalOptions
    if (opts.server && !globalOptions.server) globalOptions.server = opts.server
    if (opts.token && !globalOptions.token) globalOptions.token = opts.token
    cmd = cmd.parent
  }
}

export function resolveServer(explicit?: string): string {
  const server = explicit ?? globalOptions.server ?? process.env.EPS_SERVER ?? loadConfig().server ?? DEFAULT_SERVER
  return server.replace(/\/+$/, '')
}

export function resolveToken(explicit?: string): string | undefined {
  return explicit ?? globalOptions.token ?? process.env.EPS_TOKEN ?? loadConfig().accessToken ?? undefined
}

export interface ApiResponse<T = unknown> {
  status: number
  body: T
  text: string
}

export async function api<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { auth?: boolean; serverOverride?: string } = {},
): Promise<ApiResponse<T>> {
  const server = resolveServer(opts.serverOverride)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.auth !== false) {
    const token = resolveToken()
    if (token) headers.authorization = `Bearer ${token}`
  }
  let payload: string | undefined
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let res: Response
  try {
    res = await fetch(`${server}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(60_000) })
  } catch (err) {
    throw new CliError(
      `Cannot reach EPScheduler at ${server}: ${err instanceof Error ? err.message : String(err)}. Check --server/EPS_SERVER and that the server is running.`,
    )
  }
  const text = await res.text()
  let parsed: unknown = undefined
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }
  return { status: res.status, body: parsed as T, text }
}

export async function call<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { auth?: boolean; expect?: number[]; serverOverride?: string; any2xx?: boolean } = {},
): Promise<T> {
  const res = await api<T>(method, path, body, opts)
  const expect = opts.expect ?? [200, 201, 204]
  const ok = opts.any2xx ? res.status >= 200 && res.status < 300 : expect.includes(res.status)
  if (!ok) {
    const errObj = (res.body as { error?: { code?: string; message?: string } } | undefined)?.error
    const message = errObj?.message ?? (typeof res.body === 'string' ? res.body : res.text || `HTTP ${res.status}`)
    const code = errObj?.code ? ` [${errObj.code}]` : ''
    const hint =
      res.status === 401 && opts.auth !== false
        ? resolveToken()
          ? ' Check --token/EPS_TOKEN or run `eps login --username <username> --password <password>`.'
          : ' Run `eps login --username <username> --password <password>` or pass --token/EPS_TOKEN.'
        : ''
    throw new CliError(`Request failed (${res.status})${code}: ${message}${hint}`)
  }
  return res.body
}

export function print(value: unknown): void {
  if (value === undefined || value === null) return
  if (typeof value === 'string') process.stdout.write(value.endsWith('\n') ? value : `${value}\n`)
  else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

export function parseJsonArg(raw: string | undefined, label: string): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new CliError(`Invalid JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function parseParams(opts: { params?: string; paramsFile?: string }): Record<string, unknown> | undefined {
  if (opts.params !== undefined && opts.paramsFile !== undefined) throw new CliError('Use only one of --params or --params-file.')
  let raw: unknown
  if (opts.paramsFile) {
    if (!existsSync(opts.paramsFile)) throw new CliError(`Invalid --params-file: file not found (${opts.paramsFile}).`)
    raw = parseJsonArg(readFileSync(opts.paramsFile, 'utf8'), '--params-file')
  } else if (opts.params !== undefined) {
    raw = parseJsonArg(opts.params, '--params')
  } else {
    return undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CliError('Run parameters must be a JSON object (--params or --params-file).')
  return raw as Record<string, unknown>
}
