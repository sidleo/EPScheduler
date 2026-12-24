import type { Context } from 'cordis'
import type {
  AssetsService,
  Capability,
  PluginExtensionsService,
  PluginHostRouteContext,
  PluginRuntimeInfo,
} from '@epscheduler/sdk'
import { isPluginExtensionResponse } from '@epscheduler/sdk'
import { ERR } from './errors.js'
import { isPlainObject } from './util.js'
import type { CodeAssetListResult, CodeAssetReadResult, CodeAssetWriteResult } from './assets.js'

/** Shared config shape merged with `{ epsPlugin }` by the plugin manager for built-in components. */
export interface BuiltinFeatureConfig {
  epsPlugin?: PluginRuntimeInfo
  dir?: string
  hostVersion?: string
  defaultTimezone?: string
  /** Resolved data directory (used to locate the default watchdog state file next to it). */
  dataDir?: string
  /** Optional staleness threshold for the alerts plugin (seconds). */
  staleAfterSeconds?: number
}

export interface CodeAssetsService extends AssetsService {
  forUser(userId?: number): CodeAssetsService
  readCodeAsset(relativePath: string): CodeAssetReadResult
  listCodeAssets(): CodeAssetListResult
  writeCodeAsset(relativePath: string, content: string, expectedSha256: string | null): CodeAssetWriteResult
  deleteCodeAsset(relativePath: string): void
}

export class BuiltinHttpResult {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

export function asObject(body: unknown, what = 'request body'): Record<string, unknown> {
  if (body === undefined || body === null) return {}
  if (!isPlainObject(body)) throw ERR.invalidRequest(`${what} must be a JSON object`)
  return body
}

export function parseId(value: unknown, field = 'id'): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) throw ERR.invalidRequest(`${field} must be a positive integer`)
  return n
}

export function parseBooleanQuery(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === '') return undefined
  if (value === true || value === 'true' || value === '1') return true
  if (value === false || value === 'false' || value === '0') return false
  throw ERR.invalidRequest(`${field} must be true or false`)
}

export interface HostRuntime {
  extensions: PluginExtensionsService
  getService: <T>(name: string) => T
  getOptionalService: <T>(name: string) => T | undefined
  register: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    capability: Capability | 'public',
    defaultStatus: number,
    handler: (c: PluginHostRouteContext) => unknown | Promise<unknown>,
  ) => void
}

export function hostRuntime(ctx: Context, owner: PluginRuntimeInfo, resolveComponent?: (url: string) => string | undefined): HostRuntime {
  const getOptionalService = <T>(name: string): T | undefined => {
    try {
      const getter = (ctx as unknown as { get?: (n: string) => unknown }).get
      const value = typeof getter === 'function' ? getter.call(ctx, name) : undefined
      return value as T | undefined
    } catch {
      return undefined
    }
  }
  const getService = <T>(name: string): T => {
    const value = getOptionalService<T>(name)
    if (!value) throw new Error(`built-in plugin requires service "${name}"`)
    return value
  }
  const extensions = getService<PluginExtensionsService>('extensions')
  const register: HostRuntime['register'] = (method, url, capability, defaultStatus, handler) => {
    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method,
        url,
        capability,
        ...(resolveComponent?.(url) ? { component: resolveComponent(url) } : {}),
        handler: async (c: PluginHostRouteContext) => {
          const result = await handler(c)
          if ((c.reply as { sent?: boolean }).sent) return result
          if (isPluginExtensionResponse(result)) return result
          if (result instanceof BuiltinHttpResult) return extensions.reply(result.status, result.body)
          if (defaultStatus === 204) return extensions.reply(204)
          if (result === undefined) return extensions.reply(defaultStatus)
          return extensions.reply(defaultStatus, result)
        },
      }),
    )
  }
  return { extensions, getService, getOptionalService, register }
}

export function requireBuiltinOwner(componentName: string, config: BuiltinFeatureConfig | undefined): PluginRuntimeInfo {
  const owner = config?.epsPlugin
  if (!owner || owner.builtin !== true) throw new Error(`${componentName} requires a built-in runtime config`)
  return owner
}
