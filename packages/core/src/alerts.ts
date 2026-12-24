import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Component, Context } from 'cordis'
import type {
  AlertAck,
  AlertEntry,
  AlertFeed,
  AlertProvider,
  AlertSourceInfo,
  AlertsResponse,
  AlertsService,
} from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { isPlainObject } from './util.js'

export const WATCHDOG_STATE_ENV = 'EPS_WATCHDOG_STATE_FILE'
export const ALERTS_STALE_ENV = 'EPS_ALERTS_STALE_SECONDS'
export const ACKS_FILE_NAME = 'acks.json'
export const DEFAULT_STALE_AFTER_MS = 180_000
export const WATCHDOG_PROVIDER_ID = 'watchdogFile'
export const WATCHDOG_PROVIDER_LABEL = 'Watchdog 状态文件'

/**
 * Resolve the watchdog state file: `EPS_WATCHDOG_STATE_FILE` wins; otherwise
 * `<dataDir>/../watchdog/state.json` (dataDir defaults to EPS_DATA_DIR or ./data).
 * The acknowledgement file always lives next to it as `acks.json`.
 */
export function resolveWatchdogStateFile(dataDir?: string): string {
  const explicit = process.env[WATCHDOG_STATE_ENV]
  if (typeof explicit === 'string' && explicit.trim() !== '') return resolve(explicit.trim())
  const envDataDir = process.env.EPS_DATA_DIR
  const base =
    typeof dataDir === 'string' && dataDir.trim() !== ''
      ? dataDir
      : typeof envDataDir === 'string' && envDataDir.trim() !== ''
        ? envDataDir
        : './data'
  return resolve(base, '..', 'watchdog', 'state.json')
}

export function resolveAcksFile(stateFile: string): string {
  return join(dirname(stateFile), ACKS_FILE_NAME)
}

/** Read acks.json; missing/corrupt/non-object yields an empty map. Never throws. */
export function readAlertAcks(stateFile: string): Record<string, AlertAck> {
  try {
    const raw = readFileSync(resolveAcksFile(stateFile), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isPlainObject(parsed) ? (parsed as Record<string, AlertAck>) : {}
  } catch {
    return {}
  }
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Resolve the staleness threshold: explicit ms/seconds, then env, then 180s. */
export function resolveStaleAfterMs(options: { staleAfterMs?: number; staleAfterSeconds?: number } = {}): number {
  const ms = positiveNumber(options.staleAfterMs)
  if (ms !== undefined) return ms
  const seconds = positiveNumber(options.staleAfterSeconds)
  if (seconds !== undefined) return Math.floor(seconds * 1000)
  const parseEnv = (name: string): number | undefined => {
    const raw = process.env[name]
    if (typeof raw !== 'string' || raw.trim() === '') return undefined
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  const envSeconds = parseEnv(ALERTS_STALE_ENV) ?? parseEnv('EPS_ALERTS_STALE_AFTER_SECONDS')
  if (envSeconds !== undefined) return Math.floor(envSeconds * 1000)
  const envMs = parseEnv('EPS_ALERTS_STALE_MS')
  if (envMs !== undefined) return Math.floor(envMs)
  return DEFAULT_STALE_AFTER_MS
}

function coerceTimestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? null : value.trim()
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  return null
}

function extractLastTickAt(state: Record<string, unknown>): string | null {
  for (const key of ['lastTickAt', 'last_tick_at', 'lastRunAt', 'last_run_at', 'tickAt', 'tick_at', 'updatedAt', 'updated_at', 'generatedAt']) {
    if (!Object.prototype.hasOwnProperty.call(state, key)) continue
    const ts = coerceTimestamp(state[key])
    if (ts !== null) return ts
  }
  return null
}

function computeStale(lastTickAt: string | null, now: number, staleAfterMs: number): boolean {
  if (lastTickAt === null) return false
  const ms = Date.parse(lastTickAt)
  if (Number.isNaN(ms)) return true
  return now - ms > staleAfterMs
}

export interface WatchdogFeedOptions {
  staleAfterMs?: number
  now?: number
}

/**
 * Read the watchdog state file into an AlertFeed. Missing/unreadable/corrupt/non-object
 * state returns `available:false` with empty collections. `lastTickAt` prefers the state's
 * tick timestamp (several legacy aliases accepted); when absent, file mtime is used only
 * to decide `stale` (lastTickAt remains null).
 */
export function readWatchdogFeed(stateFile: string, options: WatchdogFeedOptions = {}): AlertFeed {
  const unavailable: AlertFeed = { available: false, active: [], history: [], acked: {}, lastTickAt: null, stale: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return unavailable
  }
  if (!isPlainObject(parsed)) return unavailable
  const alerts = parsed.alerts
  let active: AlertEntry[]
  if (Array.isArray(alerts)) active = alerts as AlertEntry[]
  else if (isPlainObject(alerts)) active = Object.values(alerts) as AlertEntry[]
  else active = []
  const history = Array.isArray(parsed.history) ? (parsed.history as AlertEntry[]) : []
  const acked = readAlertAcks(stateFile)
  const lastTickAt = extractLastTickAt(parsed)
  const staleAfterMs = positiveNumber(options.staleAfterMs) ?? resolveStaleAfterMs()
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  let stale: boolean
  if (typeof parsed.stale === 'boolean') stale = parsed.stale
  else if (lastTickAt !== null) stale = computeStale(lastTickAt, now, staleAfterMs)
  else {
    try {
      stale = now - statSync(stateFile).mtimeMs > staleAfterMs
    } catch {
      stale = false
    }
  }
  return { available: true, active, history, acked, lastTickAt, stale }
}

/** Default alert provider backed by the watchdog state/acks files. */
export class WatchdogFileAlertProvider implements AlertProvider {
  readonly id = WATCHDOG_PROVIDER_ID
  readonly label = WATCHDOG_PROVIDER_LABEL
  private readonly staleAfterMs: number
  private readonly now: () => number

  constructor(
    private readonly stateFile: string,
    options: { staleAfterMs?: number; now?: () => number } = {},
  ) {
    this.staleAfterMs = positiveNumber(options.staleAfterMs) ?? resolveStaleAfterMs()
    this.now = options.now ?? (() => Date.now())
  }

  async read(): Promise<AlertFeed> {
    return readWatchdogFeed(this.stateFile, { staleAfterMs: this.staleAfterMs, now: this.now() })
  }
}

/**
 * Read the watchdog alerts as an AlertsResponse for backwards compatibility with the
 * single-source helper. Includes the new freshness/source fields.
 */
export function readAlertsView(stateFile: string, options: WatchdogFeedOptions & { staleAfterMs?: number } = {}): AlertsResponse {
  const feed = readWatchdogFeed(stateFile, options)
  const sourceInfo: AlertSourceInfo = {
    id: WATCHDOG_PROVIDER_ID,
    label: WATCHDOG_PROVIDER_LABEL,
    available: feed.available,
    lastTickAt: feed.lastTickAt ?? null,
    stale: feed.stale === true,
  }
  return {
    available: feed.available,
    active: feed.active,
    history: feed.history,
    acked: feed.acked,
    lastTickAt: feed.lastTickAt ?? null,
    stale: feed.stale === true,
    source: WATCHDOG_PROVIDER_ID,
    sources: [sourceInfo],
  }
}

/**
 * Persist an acknowledgement into acks.json next to the watchdog state file, using a
 * write-to-temp + rename in the same directory (atomic replacement). Synchronous read-
 * modify-write so concurrent requests in one process cannot interleave partial updates.
 */
export function writeAlertAck(stateFile: string, key: string, username: string): AlertAck {
  if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
    throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
  }
  const file = resolveAcksFile(stateFile)
  const dir = dirname(file)
  const ack: AlertAck = { by: username, at: new Date().toISOString() }
  const current = readAlertAcks(stateFile)
  const next = { ...current, [key]: ack }
  let tmp: string | undefined
  try {
    mkdirSync(dir, { recursive: true })
    tmp = join(dir, `.acks.json.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    tmp = undefined
  } catch {
    if (tmp) {
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore cleanup failure */
      }
    }
    throw new AppError(500, 'alert_ack_failed', 'Failed to persist alert acknowledgement')
  }
  return ack
}

interface ProviderRecord {
  provider: AlertProvider
  id: string
  label: string
}

export interface AlertsOptions {
  dataDir?: string
  stateFile?: string
  watchdogStateFile?: string
  staleAfterMs?: number
  staleAfterSeconds?: number
  registerDefaultProvider?: boolean
  now?: () => number
}

interface ReadOneResult {
  info: AlertSourceInfo
  feed: AlertFeed
}

function normalizeFeed(raw: unknown, rec: ProviderRecord, staleAfterMs: number, now: number): ReadOneResult {
  const obj = isPlainObject(raw) ? raw : {}
  const available = obj.available === true
  const active = Array.isArray(obj.active) ? (obj.active as AlertEntry[]) : []
  const history = Array.isArray(obj.history) ? (obj.history as AlertEntry[]) : []
  const acked = isPlainObject(obj.acked) ? (obj.acked as Record<string, AlertAck>) : {}
  const lastTickAt = coerceTimestamp(obj.lastTickAt)
  let stale: boolean
  if (typeof obj.stale === 'boolean') stale = obj.stale
  else stale = available && lastTickAt !== null ? computeStale(lastTickAt, now, staleAfterMs) : false
  const feed: AlertFeed = { available, active, history, acked, lastTickAt, stale }
  return {
    feed,
    info: { id: rec.id, label: rec.label, available, lastTickAt, stale },
  }
}

/**
 * Alert service: provider registry + aggregate reader + ack dispatcher. A default
 * `watchdogFile` provider is registered unless `registerDefaultProvider: false`.
 */
export class Alerts implements AlertsService {
  private readonly providers: ProviderRecord[] = []
  readonly staleAfterMs: number
  private readonly defaultStateFile: string
  private readonly now: () => number

  constructor(options: AlertsOptions = {}) {
    this.staleAfterMs = resolveStaleAfterMs(options)
    this.now = options.now ?? (() => Date.now())
    this.defaultStateFile = options.stateFile ?? options.watchdogStateFile ?? resolveWatchdogStateFile(options.dataDir)
    if (options.registerDefaultProvider !== false) {
      this.registerProvider(new WatchdogFileAlertProvider(this.defaultStateFile, { staleAfterMs: this.staleAfterMs, now: this.now }))
    }
  }

  registerProvider(provider: AlertProvider): () => void {
    if (!isPlainObject(provider)) throw new AppError(400, 'invalid_request', 'Alert provider must be an object')
    const id = typeof provider.id === 'string' ? provider.id.trim() : ''
    if (id === '') throw new AppError(400, 'invalid_request', 'Alert provider id must be a non-empty string')
    if (provider.label !== undefined && typeof provider.label !== 'string') {
      throw new AppError(400, 'invalid_request', 'Alert provider label must be a string when provided')
    }
    if (typeof provider.read !== 'function') throw new AppError(400, 'invalid_request', 'Alert provider read must be a function')
    if (provider.ack !== undefined && typeof provider.ack !== 'function') {
      throw new AppError(400, 'invalid_request', 'Alert provider ack must be a function when provided')
    }
    if (this.providers.some((p) => p.id === id)) {
      throw new AppError(409, 'alert_provider_conflict', `Alert provider "${id}" is already registered`)
    }
    const label = typeof provider.label === 'string' && provider.label.trim() !== '' ? provider.label.trim() : id
    const rec: ProviderRecord = { provider, id, label }
    this.providers.push(rec)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.providers.indexOf(rec)
      if (index >= 0) this.providers.splice(index, 1)
    }
  }

  async read(options: { provider?: string } = {}): Promise<AlertsResponse> {
    let targets: ProviderRecord[] = this.providers
    if (options.provider !== undefined) {
      if (typeof options.provider !== 'string' || options.provider.trim() === '') {
        throw new AppError(400, 'invalid_request', 'provider must be a non-empty string')
      }
      const id = options.provider.trim()
      targets = this.providers.filter((p) => p.id === id)
      if (targets.length === 0) throw new AppError(404, 'alert_provider_not_found', `Alert provider "${id}" not found`)
    }
    const now = this.now()
    const results = await Promise.all(
      targets.map(async (rec): Promise<ReadOneResult> => {
        try {
          const raw = await rec.provider.read()
          return normalizeFeed(raw, rec, this.staleAfterMs, now)
        } catch {
          return {
            feed: { available: false, active: [], history: [], acked: {}, lastTickAt: null, stale: false },
            info: { id: rec.id, label: rec.label, available: false, lastTickAt: null, stale: false },
          }
        }
      }),
    )
    const availableResults = results.filter((r) => r.feed.available === true)
    const active: AlertEntry[] = []
    const history: AlertEntry[] = []
    const acked: Record<string, AlertAck> = {}
    for (const r of availableResults) {
      for (const entry of r.feed.active) active.push(entry)
      for (const entry of r.feed.history) history.push(entry)
      for (const [key, ack] of Object.entries(r.feed.acked)) acked[key] = ack
    }
    let lastTickAt: string | null = null
    let lastTickMs = Number.NEGATIVE_INFINITY
    for (const r of availableResults) {
      const ts = r.feed.lastTickAt ?? null
      if (ts === null) continue
      const ms = Date.parse(ts)
      if (!Number.isNaN(ms) && ms > lastTickMs) {
        lastTickMs = ms
        lastTickAt = ts
      }
    }
    const sources = results.map((r) => r.info)
    const source = results.length === 0 ? 'none' : results.length === 1 ? results[0]!.info.id : 'aggregate'
    return {
      available: availableResults.length > 0,
      active,
      history,
      acked,
      lastTickAt,
      stale: availableResults.some((r) => r.feed.stale === true),
      source,
      sources,
    }
  }

  async ack(key: string, by: string, options: { provider?: string } = {}): Promise<AlertAck> {
    if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
      throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
    }
    if (typeof by !== 'string' || by.trim() === '') throw ERR.invalidRequest('by must be a non-empty string')
    let selected: ProviderRecord | undefined
    if (options.provider !== undefined) {
      if (typeof options.provider !== 'string' || options.provider.trim() === '') {
        throw new AppError(400, 'invalid_request', 'provider must be a non-empty string')
      }
      const id = options.provider.trim()
      selected = this.providers.find((p) => p.id === id)
      if (!selected) throw new AppError(404, 'alert_provider_not_found', `Alert provider "${id}" not found`)
    } else {
      for (const rec of this.providers) {
        try {
          const raw = await rec.provider.read()
          if (!isPlainObject(raw) || raw.available === false) continue
          const active = Array.isArray(raw.active) ? (raw.active as AlertEntry[]) : []
          const history = Array.isArray(raw.history) ? (raw.history as AlertEntry[]) : []
          if ([...active, ...history].some((entry) => entry && entry.key === key)) {
            selected = rec
            break
          }
        } catch {
          /* ignore failing provider while selecting ack target */
        }
      }
      if (!selected) {
        selected =
          this.providers.find((p) => typeof p.provider.ack === 'function') ??
          this.providers.find((p) => p.id === WATCHDOG_PROVIDER_ID) ??
          this.providers[0]
      }
    }
    if (selected && typeof selected.provider.ack === 'function') {
      try {
        const ack = await selected.provider.ack(key, by)
        if (!isPlainObject(ack) || typeof ack.by !== 'string' || typeof ack.at !== 'string') {
          throw new Error('Invalid ack result from alert provider')
        }
        return { by: ack.by, at: ack.at }
      } catch (err) {
        if (err instanceof AppError) throw err
        throw new AppError(500, 'alert_ack_failed', 'Failed to persist alert acknowledgement')
      }
    }
    return writeAlertAck(this.defaultStateFile, key, by)
  }
}

export interface AlertsPluginConfig {
  dataDir?: string
  stateFile?: string
  watchdogStateFile?: string
  staleAfterMs?: number
  staleAfterSeconds?: number
  registerDefaultProvider?: boolean
}

/** Cordis plugin providing `ctx.alerts` (and the default watchdogFile provider). */
export const alertsPlugin: Component<AlertsPluginConfig> = {
  name: 'eps-alerts',
  apply(ctx: Context, config: AlertsPluginConfig = {}) {
    const alerts = new Alerts({
      dataDir: config.dataDir,
      stateFile: config.stateFile,
      watchdogStateFile: config.watchdogStateFile,
      staleAfterMs: config.staleAfterMs,
      staleAfterSeconds: config.staleAfterSeconds,
      registerDefaultProvider: config.registerDefaultProvider,
    })
    ctx.provide('alerts', alerts)
  },
}
