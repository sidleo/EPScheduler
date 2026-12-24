import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { AlertAck, AlertEntry, AlertsResponse } from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { isPlainObject } from './util.js'

export const WATCHDOG_STATE_ENV = 'EPS_WATCHDOG_STATE_FILE'
export const ACKS_FILE_NAME = 'acks.json'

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

/**
 * Read watchdog alerts for `GET /api/alerts`. Missing/unreadable/corrupt state returns
 * `{available:false, active:[], history:[], acked:{}}` without exposing paths or errors.
 */
export function readAlertsView(stateFile: string): AlertsResponse {
  const unavailable: AlertsResponse = { available: false, active: [], history: [], acked: {} }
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
  return { available: true, active, history, acked: readAlertAcks(stateFile) }
}

/**
 * Persist an acknowledgement into acks.json next to the watchdog state file, using a
 * write-to-temp + rename in the same directory (atomic replacement). Returns the ack entry.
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
