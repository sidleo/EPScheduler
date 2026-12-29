import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'

export interface CliInstance {
  server: string
  accessToken?: string
}

/** Normalized runtime view of ~/.eps/config.json (multiple named instances). */
export interface CliConfig {
  current?: string
  instances: Record<string, CliInstance>
}

interface RawCliConfig extends Partial<CliConfig> {
  version?: number
  server?: string
  accessToken?: string
}

const DEFAULT_SERVER = 'http://127.0.0.1:9434'
export const INSTANCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

export class CliError extends Error {}

function configDir(): string {
  return process.env.EPS_CONFIG_DIR && process.env.EPS_CONFIG_DIR !== '' ? process.env.EPS_CONFIG_DIR : join(homedir(), '.eps')
}

export function configPath(): string {
  return join(configDir(), 'config.json')
}

function readRawConfig(): RawCliConfig {
  let text: string
  try {
    text = readFileSync(configPath(), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new CliError(`Failed to read config ${configPath()}: ${err instanceof Error ? err.message : String(err)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new CliError(
      `Config file ${configPath()} is not valid JSON: ${err instanceof Error ? err.message : String(err)}. Fix or remove it before continuing.`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Config file ${configPath()} must contain a JSON object. Fix or remove it before continuing.`)
  }
  return parsed as RawCliConfig
}

export function loadConfig(): CliConfig {
  const raw = readRawConfig()
  if (raw.instances && typeof raw.instances === 'object') {
    const instances: Record<string, CliInstance> = {}
    for (const [name, value] of Object.entries(raw.instances)) {
      if (!INSTANCE_NAME_RE.test(name) || !value || typeof value !== 'object') continue
      const server = typeof value.server === 'string' ? normalizeServer(value.server) : ''
      if (!server) continue
      const accessToken = typeof value.accessToken === 'string' && value.accessToken !== '' ? value.accessToken : undefined
      instances[name] = accessToken ? { server, accessToken } : { server }
    }
    const names = Object.keys(instances)
    const current = raw.current && Object.hasOwn(instances, raw.current) ? raw.current : names.length === 1 ? names[0] : undefined
    return current ? { current, instances } : { instances }
  }
  // Legacy single-instance layout: { server, accessToken } is read as the default instance.
  if (typeof raw.server === 'string' && raw.server.trim() !== '') {
    const server = normalizeServer(raw.server)
    const accessToken = typeof raw.accessToken === 'string' && raw.accessToken !== '' ? raw.accessToken : undefined
    return {
      current: 'default',
      instances: { default: accessToken ? { server, accessToken } : { server } },
    }
  }
  return { instances: {} }
}

export function saveConfig(config: CliConfig): void {
  const dir = configDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = configPath()
  const temp = join(dir, `.config.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  const payload = {
    version: 2,
    ...(config.current ? { current: config.current } : {}),
    instances: config.instances,
  }
  try {
    writeFileSync(temp, JSON.stringify(payload, null, 2), { mode: 0o600 })
    try {
      chmodSync(temp, 0o600)
    } catch {
      /* best effort */
    }
    renameSync(temp, target)
    try {
      chmodSync(target, 0o600)
    } catch {
      /* best effort */
    }
  } catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withConfigLock<T>(fn: () => T): T {
  const lock = `${configPath()}.lock`
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) {
          rmSync(lock, { recursive: true, force: true })
          continue
        }
      } catch {
        /* lock was released between check and stat */
      }
      if (Date.now() >= deadline) throw new CliError(`Timed out waiting for config lock ${lock}.`)
      sleepSync(50)
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

/** Serialize a config read-modify-write across CLI processes and persist atomically. */
export function updateConfig<T>(mutate: (config: CliConfig) => T): T {
  return withConfigLock(() => {
    const config = loadConfig()
    const result = mutate(config)
    saveConfig(config)
    return result
  })
}

export function normalizeServer(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

export function validateInstanceName(name: string): string {
  if (!INSTANCE_NAME_RE.test(name)) {
    throw new CliError('Invalid instance name: expected 1-32 characters starting with a letter or digit, containing only letters, digits, ".", "_" or "-".')
  }
  return name
}

export function validateServerUrl(raw: string): string {
  const server = normalizeServer(raw)
  let url: URL
  try {
    url = new URL(server)
  } catch {
    throw new CliError(`Invalid --server URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CliError(`Invalid --server URL: expected http:// or https:// (got ${raw})`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new CliError('Invalid --server URL: credentials must not be embedded in the URL.')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new CliError('Invalid --server URL: query strings and fragments are not supported.')
  }
  return server
}

export interface GlobalOptions {
  server?: string
  token?: string
  instance?: string
}

let globalOptions: GlobalOptions = {}

/** Merge global flags from the action command up to the root (child values win). */
export function collectGlobalOptions(actionCommand: Command): void {
  let cmd: Command | null = actionCommand
  while (cmd) {
    const opts = cmd.opts() as GlobalOptions
    if (opts.server && !globalOptions.server) globalOptions.server = opts.server
    if (opts.token && !globalOptions.token) globalOptions.token = opts.token
    if (opts.instance && !globalOptions.instance) globalOptions.instance = opts.instance
    cmd = cmd.parent
  }
}

export function resetGlobalOptions(): void {
  globalOptions = {}
}

export function globalInstanceOption(): string | undefined {
  return globalOptions.instance
}

export function globalOptionsSnapshot(): Readonly<GlobalOptions> {
  return { ...globalOptions }
}

function selectedInstanceConfig(): { name?: string; instance?: CliInstance } {
  const config = loadConfig()
  const requested = globalOptions.instance
  if (requested) {
    if (!Object.hasOwn(config.instances, requested)) {
      throw new CliError(`Unknown instance "${requested}". Run \`eps instance list\` to see configured instances.`)
    }
    const instance = config.instances[requested]!
    return { name: requested, instance }
  }
  if (config.current && Object.hasOwn(config.instances, config.current)) {
    return { name: config.current, instance: config.instances[config.current]! }
  }
  const names = Object.keys(config.instances)
  if (names.length === 1) return { name: names[0], instance: config.instances[names[0]!]! }
  return {}
}

export function selectedInstance(): { name: string | null; server: string } {
  const target = selectedInstanceConfig()
  return { name: target.name ?? null, server: resolveServer() }
}

export function resolveInstanceServerForLogin(name: string): string {
  const config = loadConfig()
  const instance = Object.hasOwn(config.instances, name) ? config.instances[name] : undefined
  const server = globalOptions.server ?? instance?.server ?? process.env.EPS_SERVER ?? DEFAULT_SERVER
  return validateServerUrl(server)
}

export function resolveServer(explicit?: string): string {
  let server = explicit ?? globalOptions.server
  if (!server) server = selectedInstanceConfig().instance?.server
  server = server ?? process.env.EPS_SERVER ?? DEFAULT_SERVER
  return validateServerUrl(server)
}

export function resolveToken(explicit?: string, targetServer?: string): string | undefined {
  if (explicit) return explicit
  if (globalOptions.token) return globalOptions.token
  const instance = selectedInstanceConfig().instance
  const server = targetServer ?? globalOptions.server
  if (instance?.accessToken && (!server || !instance.server || validateServerUrl(server) === instance.server)) {
    return instance.accessToken
  }
  const envToken = process.env.EPS_TOKEN
  return envToken && envToken !== '' ? envToken : undefined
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
  opts: { auth?: boolean; serverOverride?: string; tokenOverride?: string } = {},
): Promise<ApiResponse<T>> {
  const server = resolveServer(opts.serverOverride)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (opts.auth !== false) {
    const token = opts.tokenOverride ?? resolveToken(undefined, server)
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
  opts: { auth?: boolean; expect?: number[]; serverOverride?: string; tokenOverride?: string; any2xx?: boolean } = {},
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
        ? resolveToken(undefined, resolveServer(opts.serverOverride))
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
