import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ACKS_FILE_NAME,
  readAlertAcks,
  readAlertsView,
  resolveAcksFile,
  resolveWatchdogStateFile,
  writeAlertAck,
} from '../src/index.js'

const ENV_KEYS = ['EPS_WATCHDOG_STATE_FILE', 'EPS_DATA_DIR'] as const

function withEnv(patch: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  try {
    for (const key of ENV_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const value = patch[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    fn()
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

const sampleAlert = {
  key: 'missed:job-a:2025-01-01:10:16',
  kind: 'missed_run',
  job: 'job-a',
  slot: '10:16',
  issue: 'no run detected',
  firstAt: '2025-01-01T02:16:00.000Z',
  lastAt: '2025-01-01T02:21:00.000Z',
  runSeq: null,
}

describe('alerts: watchdog state file resolution', () => {
  it('prefers EPS_WATCHDOG_STATE_FILE, then dataDir/../watchdog, then EPS_DATA_DIR/../watchdog, then ./data/../watchdog', () => {
    withEnv({ EPS_WATCHDOG_STATE_FILE: undefined, EPS_DATA_DIR: undefined }, () => {
      expect(resolveWatchdogStateFile('/srv/eps/data')).toBe(resolve('/srv/eps/data', '..', 'watchdog', 'state.json'))
      expect(resolveWatchdogStateFile()).toBe(resolve('./data', '..', 'watchdog', 'state.json'))
    })
    withEnv({ EPS_WATCHDOG_STATE_FILE: undefined, EPS_DATA_DIR: '/env/eps/data' }, () => {
      expect(resolveWatchdogStateFile()).toBe(resolve('/env/eps/data', '..', 'watchdog', 'state.json'))
      expect(resolveWatchdogStateFile('/arg/eps/data')).toBe(resolve('/arg/eps/data', '..', 'watchdog', 'state.json'))
    })
    withEnv({ EPS_WATCHDOG_STATE_FILE: '  /explicit/watch/state.json  ', EPS_DATA_DIR: '/env/eps/data' }, () => {
      expect(resolveWatchdogStateFile('/arg/eps/data')).toBe(resolve('/explicit/watch/state.json'))
      expect(resolveAcksFile('/explicit/watch/state.json')).toBe(join('/explicit/watch', ACKS_FILE_NAME))
    })
  })
})

describe('alerts: reading', () => {
  it('returns available:false and empty sets when the state file is missing, corrupt or not an object', () => {
    const dir = tempDir('eps-alerts-missing-')
    try {
      const missing = join(dir, 'watchdog', 'state.json')
      expect(readAlertsView(missing)).toEqual({ available: false, active: [], history: [], acked: {} })

      mkdirSync(join(dir, 'watchdog'), { recursive: true })
      writeFileSync(missing, '{not json', 'utf8')
      expect(readAlertsView(missing)).toEqual({ available: false, active: [], history: [], acked: {} })

      for (const invalid of ['null', '[]', '"text"', '123']) {
        writeFileSync(missing, invalid, 'utf8')
        expect(readAlertsView(missing)).toEqual({ available: false, active: [], history: [], acked: {} })
      }

      // Even if acks.json exists next to a missing state file, the response stays empty/unavailable.
      writeFileSync(join(dir, 'watchdog', 'acks.json'), JSON.stringify({ a: { by: 'u', at: 't' } }), 'utf8')
      writeFileSync(missing, 'null', 'utf8')
      expect(readAlertsView(missing)).toEqual({ available: false, active: [], history: [], acked: {} })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns active alerts as values, history as-is, and acks from the sibling acks.json', () => {
    const dir = tempDir('eps-alerts-valid-')
    try {
      const stateFile = join(dir, 'watchdog', 'state.json')
      mkdirSync(join(dir, 'watchdog'), { recursive: true })
      const second = { ...sampleAlert, key: 'late:job-b:2025-01-02:18:20', job: 'job-b', slot: '18:20', issue: 'finished late' }
      const historyEntry = {
        ...sampleAlert,
        key: 'missed:job-c:2024-12-31:09:30',
        job: 'job-c',
        resolvedAt: '2025-01-01T03:00:00.000Z',
        resolution: 'backfill',
      }
      writeFileSync(stateFile, JSON.stringify({ alerts: { [sampleAlert.key]: sampleAlert, [second.key]: second }, history: [historyEntry] }), 'utf8')
      writeFileSync(
        join(dir, 'watchdog', 'acks.json'),
        JSON.stringify({ [second.key]: { by: 'admin', at: '2025-01-01T04:00:00.000Z' } }),
        'utf8',
      )
      const view = readAlertsView(stateFile)
      expect(view.available).toBe(true)
      expect(view.active).toEqual([sampleAlert, second])
      expect(view.history).toEqual([historyEntry])
      expect(view.acked).toEqual({ [second.key]: { by: 'admin', at: '2025-01-01T04:00:00.000Z' } })

      // Missing or corrupt acks.json -> empty acked map (state still available).
      writeFileSync(join(dir, 'watchdog', 'acks.json'), 'broken', 'utf8')
      expect(readAlertsView(stateFile).acked).toEqual({})
      rmSync(join(dir, 'watchdog', 'acks.json'))
      expect(readAlertsView(stateFile).acked).toEqual({})

      // alerts as an array and missing history are also tolerated.
      writeFileSync(stateFile, JSON.stringify({ alerts: [sampleAlert] }), 'utf8')
      expect(readAlertsView(stateFile)).toMatchObject({ available: true, active: [sampleAlert], history: [] })

      // Empty object is available with empty collections.
      writeFileSync(stateFile, '{}', 'utf8')
      expect(readAlertsView(stateFile)).toEqual({ available: true, active: [], history: [], acked: {} })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('alerts: acknowledgement persistence', () => {
  it('atomically adds an ack entry while preserving existing acks and leaves no temp files', () => {
    const dir = tempDir('eps-alerts-ack-')
    try {
      const stateDir = join(dir, 'watchdog')
      mkdirSync(stateDir, { recursive: true })
      const stateFile = join(stateDir, 'state.json')
      const acksFile = join(stateDir, 'acks.json')
      const existing = { 'old:key': { by: 'admin', at: '2025-01-01T00:00:00.000Z' } }
      writeFileSync(acksFile, JSON.stringify(existing), 'utf8')
      const ack = writeAlertAck(stateFile, 'missed:job-a:2025-01-01:10:16', 'operator')
      expect(ack.by).toBe('operator')
      expect(ack.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      const written = JSON.parse(readFileSync(acksFile, 'utf8'))
      expect(written).toEqual({ ...existing, 'missed:job-a:2025-01-01:10:16': ack })
      expect(readAlertAcks(stateFile)).toEqual(written)
      // No temporary files remain beside acks.json.
      expect(readdirSync(stateDir).filter((name) => name.includes('.tmp-'))).toEqual([])
      expect(readdirSync(stateDir).sort()).toEqual(['acks.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates the watchdog directory on demand and safely handles special keys', () => {
    const dir = tempDir('eps-alerts-mkdir-')
    try {
      const stateFile = join(dir, 'nested', 'watchdog', 'state.json')
      expect(existsSync(join(dir, 'nested'))).toBe(false)
      const ack = writeAlertAck(stateFile, '__proto__', 'operator')
      const acksFile = join(dir, 'nested', 'watchdog', 'acks.json')
      const raw = readFileSync(acksFile, 'utf8')
      const parsed = JSON.parse(raw)
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true)
      expect(parsed['__proto__']).toEqual(ack)
      expect(({} as any).by).toBeUndefined()
      expect(Object.keys(readAlertAcks(stateFile))).toEqual(['__proto__'])
      // A 200-character key is accepted.
      const longKey = 'k'.repeat(200)
      const longAck = writeAlertAck(stateFile, longKey, 'operator')
      expect(readAlertAcks(stateFile)[longKey]).toEqual(longAck)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects empty/overlong keys and reports write failures without leaking paths or leaving temp files', () => {
    const dir = tempDir('eps-alerts-invalid-')
    try {
      const stateDir = join(dir, 'watchdog')
      mkdirSync(stateDir, { recursive: true })
      const stateFile = join(stateDir, 'state.json')
      for (const key of ['', '   ', 'k'.repeat(201)]) {
        expect(() => writeAlertAck(stateFile, key, 'operator')).toThrow()
        try {
          writeAlertAck(stateFile, key, 'operator')
        } catch (err: any) {
          expect(err.code).toBe('invalid_request')
          expect(err.status).toBe(400)
        }
      }
      // Make acks.json a directory so the atomic rename fails.
      mkdirSync(join(stateDir, 'acks.json'))
      let thrown: any
      try {
        writeAlertAck(stateFile, 'some:key', 'operator')
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeTruthy()
      expect(thrown.code).toBe('alert_ack_failed')
      expect(thrown.status).toBe(500)
      expect(thrown.message).toBe('Failed to persist alert acknowledgement')
      expect(thrown.message).not.toContain(dir)
      expect(readdirSync(stateDir).filter((name) => name.includes('.tmp-'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
