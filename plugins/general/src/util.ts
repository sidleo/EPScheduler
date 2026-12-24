import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { isJobAssetRef, JobAssetError, parseJobAssetRef } from '@epscheduler/sdk'
import type { AssetsService, NodeExecutionContext, ProcessService } from '@epscheduler/sdk'

export const ENV_KEY_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function truncate(text: string, max = 600): string {
  return text.length > max ? `${text.slice(0, max)}…(${text.length} chars)` : text
}

/** Abort-aware sleep used by pure nodes; rejects with a clear message when cancelled. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return signal.aborted ? Promise.reject(new Error('节点已取消')) : Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('节点已取消'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('节点已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Safe relative path under the operator-managed assets root (lexical check). */
export function isSafeAssetRelativePath(relativePath: unknown): relativePath is string {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') return false
  if (relativePath.includes('\0') || relativePath.includes('\\')) return false
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return false
  return !relativePath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
}

/** Accept either legacy personal paths or explicit `job://<relative>` resource paths. */
export function isSafeResourcePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!isJobAssetRef(value)) return isSafeAssetRelativePath(value)
  try {
    parseJobAssetRef(value)
    return true
  } catch {
    return false
  }
}

/** Path used for extension checks (strips the `job://` scope prefix). */
export function resourceExtensionPath(value: string): string {
  return isJobAssetRef(value) ? parseJobAssetRef(value) : value
}

type JobScopeLike = { root: string; resolve(relativePath: string): string }

function requireJobAssets(ctx: { jobAssets?: JobScopeLike; jobCode?: string }): JobScopeLike {
  if (!ctx.jobAssets) {
    throw new JobAssetError('job_asset_unavailable', `job:// resource requested by job "${ctx.jobCode ?? ''}" but no job resource scope is available for this run`)
  }
  return ctx.jobAssets
}

/** Resolve a configured resource path: `job://` uses the run's immutable job scope, others keep personal semantics. */
export function resolveConfiguredFile(
  ctx: { assets: { resolve(relativePath: string): string }; userAssets?: { resolve(relativePath: string): string }; jobAssets?: JobScopeLike; jobCode?: string },
  value: string,
): string {
  if (isJobAssetRef(value)) {
    const rel = parseJobAssetRef(value)
    const scope = requireJobAssets(ctx)
    try {
      return scope.resolve(rel)
    } catch (err) {
      if (err instanceof JobAssetError) throw new JobAssetError(err.code, err.message)
      throw err
    }
  }
  return (ctx.userAssets ?? ctx.assets).resolve(value)
}

/** Root directory of the job scope, for read-only directory listing. */
export function resolveConfiguredDirectory(
  ctx: { assets: { root: string }; userAssets?: { root: string }; jobAssets?: JobScopeLike; jobCode?: string },
  value: string,
  allowRoot: boolean,
): { root: string; dir: string; display: string } {
  if (isJobAssetRef(value)) {
    const scope = requireJobAssets(ctx)
    const rel = parseJobAssetRef(value)
    const root = scope.root
    let current = root
    for (const segment of rel.split('/')) {
      current = join(current, segment)
      let st
      try { st = lstatSync(current) } catch { throw new JobAssetError('job_asset_not_found', `job resource directory "${rel}" was not found`) }
      if (st.isSymbolicLink()) throw new JobAssetError('invalid_asset_path', `job resource directory "${rel}" traverses a symbolic link`)
      if (!st.isDirectory()) throw new JobAssetError('job_asset_not_found', `job resource path "${rel}" is not a directory`)
    }
    return { root, dir: current, display: value }
  }
  if (value === '' && allowRoot) {
    const assets = (ctx.userAssets ?? ctx.assets) as { root: string }
    return { root: assets.root, dir: assets.root, display: '' }
  }
  if (!isSafeAssetRelativePath(value)) throw new Error(`path 必须是个人资源目录下的安全相对路径: ${String(value)}`)
  const assets = (ctx.userAssets ?? ctx.assets) as { root: string }
  return { root: assets.root, dir: join(assets.root, value), display: value }
}

/** Job resources are read-only from nodes: any write attempt is rejected with a code-bearing error. */
export function rejectJobAssetWrite(value: unknown): void {
  if (isJobAssetRef(value)) {
    throw new JobAssetError('job_resource_read_only', 'job:// resources are read-only for nodes; write to a personal path instead')
  }
}

/** Read a regular file referenced by `module_path` through the host's assets service. */
export function readAssetText(assets: AssetsService, relativePath: string, label: string): string {
  if (!isSafeAssetRelativePath(relativePath)) {
    throw new Error(`${label} 必须是资产目录下的安全相对路径: ${String(relativePath)}`)
  }
  const absolute = assets.resolve(relativePath)
  const stats = statSync(absolute)
  if (!stats.isFile()) throw new Error(`资产路径不是普通文件: ${relativePath}`)
  return readFileSync(absolute, 'utf8')
}

/** Resolve a directory that must live under the assets root (used by command cwd). */
export function resolveAssetDirectory(assets: AssetsService, cwd: string): string {
  const root = realpathSync(assets.root)
  let candidate: string
  if (isAbsolute(cwd)) {
    candidate = cwd
  } else {
    if (!isSafeAssetRelativePath(cwd)) throw new Error(`cwd 必须是资产根目录内的相对路径（禁止 .. 与反斜杠）: ${cwd}`)
    candidate = join(root, cwd)
  }
  let real: string
  try {
    real = realpathSync(candidate)
  } catch (error) {
    throw new Error(`cwd 不存在: ${cwd} (${(error as Error).message})`)
  }
  if (real !== root && !real.startsWith(`${root}${sep}`)) {
    throw new Error(`cwd 必须位于资产根目录 ${root} 内: ${cwd}`)
  }
  if (!statSync(real).isDirectory()) throw new Error(`cwd 不是目录: ${cwd}`)
  return real
}

export interface ProcessEnv {
  [key: string]: string | undefined
}

/** Context metadata passed to child processes, merged under user-supplied env. */
export function processEnv(ctx: NodeExecutionContext, extra: ProcessEnv | undefined): ProcessEnv {
  return {
    EPS_JOB_CODE: ctx.jobCode,
    EPS_RUN_SEQ: String(ctx.runSeq),
    EPS_NODE_KEY: ctx.nodeKey,
    EPS_CHANNEL: ctx.mode,
    EPS_ATTEMPT: String(ctx.attempt),
    EPS_MODE: ctx.mode,
    ...(extra ?? {}),
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function assertProcessSucceeded(
  result: Awaited<ReturnType<ProcessService['run']>>,
  ctx: NodeExecutionContext,
  label: string,
): void {
  if (result.error) throw new Error(`${label}启动失败: ${result.error}`)
  if (result.aborted || ctx.signal.aborted) throw new Error(`${label}已取消`)
  if (result.timedOut) throw new Error(`${label}执行超时`)
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() ? `: ${truncate(result.stderr.trim())}` : ''
    throw new Error(`${label}退出码为 ${result.exitCode === null ? 'null' : result.exitCode}${detail}`)
  }
}

const SENSITIVE_HEADER_RE = /authorization|cookie|token|secret|api[-_]?key|password/i

/** Header names whose values are masked in logs and dry-run previews. */
export function redactHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  const redacted: Record<string, string> = {}
  if (!headers || typeof headers !== 'object') return redacted
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = SENSITIVE_HEADER_RE.test(name) ? '***' : value === undefined || value === null ? '' : String(value)
  }
  return redacted
}

/** Shell-quote one argument for `shell: true` execution. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  if (process.platform === 'win32') return `"${arg.replace(/"/g, '""')}"`
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Characters that make a shell command line dangerous when injection is not allowed. */
export function hasShellMetaCharacters(command: string): boolean {
  return /[;&|`$(){}\[\]<>\\\n\r]/.test(command)
}

/** POSIX-like shlex split used for exec-mode command strings (quote aware, no variable expansion). */
export function shlexSplit(input: string, platform: NodeJS.Platform = process.platform): string[] {
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  const escapeEnabled = platform !== 'win32'
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!
    if (quote !== null) {
      if (char === quote) {
        quote = null
        continue
      }
      if (escapeEnabled && quote === '"' && char === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i += 1
          continue
        }
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      hasToken = true
      continue
    }
    if (escapeEnabled && char === '\\' && i + 1 < input.length) {
      current += input[i + 1]
      i += 1
      hasToken = true
      continue
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += char
    hasToken = true
  }
  if (quote !== null) throw new Error(`命令字符串引号未闭合: ${input}`)
  if (hasToken) tokens.push(current)
  return tokens
}

/** Environment variables for `pass_params_env` (EPS_PARAM_<UPPER>) plus the script contract. */
export function scriptEnv(
  ctx: { jobCode: string; runSeq: number; nodeKey: string; mode: string },
  params: Record<string, unknown>,
  upstream: Record<string, unknown>,
  passParamsEnv: boolean,
  paramsEnvKeys: string[] | undefined,
  extra?: ProcessEnv,
): ProcessEnv {
  const env: ProcessEnv = {
    EPS_JOB_CODE: ctx.jobCode,
    EPS_RUN_SEQ: String(ctx.runSeq),
    EPS_NODE_KEY: ctx.nodeKey,
    EPS_CHANNEL: ctx.mode,
    ...(extra ?? {}),
  }
  const allow = Array.isArray(paramsEnvKeys) && paramsEnvKeys.length > 0 ? [...new Set(paramsEnvKeys)] : undefined
  if (allow) {
    const invalid = allow.filter((key) => typeof key !== 'string' || !ENV_KEY_IDENTIFIER_RE.test(key))
    if (invalid.length > 0) throw new Error(`params_env_keys 含非法环境变量标识符: ${invalid.join(', ')}`)
  }
  if (passParamsEnv) {
    const merged: Record<string, unknown> = { ...(upstream ?? {}), ...(params ?? {}) }
    if (allow) {
      const missing = allow.filter((key) => !Object.prototype.hasOwnProperty.call(merged, key))
      if (missing.length > 0) throw new Error(`params_env_keys 声明了不存在的参数键: ${missing.join(', ')}`)
      const nullKeys = allow.filter((key) => merged[key] === undefined || merged[key] === null)
      if (nullKeys.length > 0) throw new Error(`params_env_keys 声明的参数键值为 null/undefined: ${nullKeys.join(', ')}`)
    }
    const emitted = new Map<string, string>()
    for (const [key, value] of Object.entries(merged)) {
      if (allow && !allow.includes(key)) continue
      if (!ENV_KEY_IDENTIFIER_RE.test(key)) continue
      if (value === undefined || value === null) continue
      const envName = `EPS_PARAM_${key.toUpperCase()}`
      const previous = emitted.get(envName)
      if (previous !== undefined && previous !== key) throw new Error(`参数环境变量名冲突: ${previous} 与 ${key} 都映射到 ${envName}`)
      emitted.set(envName, key)
      if (typeof value === 'string') env[envName] = value
      else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') env[envName] = String(value)
      else {
        try { env[envName] = JSON.stringify(value) } catch { env[envName] = String(value) }
      }
    }
  }
  return env
}

/** Parse the last non-empty stdout line as a JSON object; returns null otherwise. */
export function parseLastLineJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return null
  const last = lines[lines.length - 1]!
  try {
    const parsed: unknown = JSON.parse(last)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function secondsToTimeoutMs(seconds: unknown): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined
}

export const ANY_SCHEMA = {} as const
