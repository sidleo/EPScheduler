import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ACKS_FILE_NAME,
  ALERTS_STALE_ENV,
  Alerts,
  WATCHDOG_PROVIDER_ID,
  readAlertAcks,
  readAlertsView,
  resolveAcksFile,
  resolveStaleAfterMs,
  resolveWatchdogStateFile,
  writeAlertAck,
} from '../src/index.js'

const ENV_KEYS = ['EPS_WATCHDOG_STATE_FILE', 'EPS_DATA_DIR', ALERTS_STALE_ENV, 'EPS_ALERTS_STALE_AFTER_SECONDS', 'EPS_ALERTS_STALE_MS'] as const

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
      expect(readAlertsView(missing)).toEqual({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: WATCHDOG_PROVIDER_ID,
        sources: [{ id: WATCHDOG_PROVIDER_ID, label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
      })

      mkdirSync(join(dir, 'watchdog'), { recursive: true })
      writeFileSync(missing, '{not json', 'utf8')
      expect(readAlertsView(missing)).toEqual({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: WATCHDOG_PROVIDER_ID,
        sources: [{ id: WATCHDOG_PROVIDER_ID, label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
      })

      for (const invalid of ['null', '[]', '"text"', '123']) {
        writeFileSync(missing, invalid, 'utf8')
        expect(readAlertsView(missing)).toEqual({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: WATCHDOG_PROVIDER_ID,
        sources: [{ id: WATCHDOG_PROVIDER_ID, label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
      })
      }

      // Even if acks.json exists next to a missing state file, the response stays empty/unavailable.
      writeFileSync(join(dir, 'watchdog', 'acks.json'), JSON.stringify({ a: { by: 'u', at: 't' } }), 'utf8')
      writeFileSync(missing, 'null', 'utf8')
      expect(readAlertsView(missing)).toEqual({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: WATCHDOG_PROVIDER_ID,
        sources: [{ id: WATCHDOG_PROVIDER_ID, label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }],
      })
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
      expect(readAlertsView(stateFile)).toEqual({
        available: true,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: WATCHDOG_PROVIDER_ID,
        sources: [{ id: WATCHDOG_PROVIDER_ID, label: 'Watchdog 状态文件', available: true, lastTickAt: null, stale: false }],
      })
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

describe('alerts: provider service, freshness and aggregation', () => {
  it('reads watchdog freshness: lastTickAt, stale threshold, explicit stale, mtime fallback, and missing state', async () => {
    const dir = tempDir('eps-alerts-fresh-')
    try {
      const stateDir = join(dir, 'watchdog')
      mkdirSync(stateDir, { recursive: true })
      const stateFile = join(stateDir, 'state.json')
      const now = Date.parse('2025-06-01T12:00:00.000Z')
      const fresh = new Date(now - 10_000).toISOString()
      const old = new Date(now - 200_000).toISOString()
      writeFileSync(stateFile, JSON.stringify({ alerts: { [sampleAlert.key]: sampleAlert }, lastTickAt: fresh }), 'utf8')
      const alerts = new Alerts({ stateFile, staleAfterMs: 180_000, now: () => now })
      let view = await alerts.read()
      expect(view).toMatchObject({
        available: true,
        active: [sampleAlert],
        history: [],
        acked: {},
        lastTickAt: fresh,
        stale: false,
        source: 'watchdogFile',
        sources: [{ id: 'watchdogFile', label: 'Watchdog 状态文件', available: true, lastTickAt: fresh, stale: false }],
      })

      // Tick older than the threshold -> stale.
      writeFileSync(stateFile, JSON.stringify({ alerts: [], last_tick_at: old }), 'utf8')
      view = await alerts.read()
      expect(view).toMatchObject({ available: true, lastTickAt: old, stale: true })
      expect(view.sources[0]).toMatchObject({ lastTickAt: old, stale: true })

      // Explicit stale in the state file overrides the timestamp calculation.
      writeFileSync(stateFile, JSON.stringify({ alerts: [], lastTickAt: fresh, stale: true }), 'utf8')
      expect((await alerts.read()).stale).toBe(true)

      // Configurable threshold via staleAfterSeconds.
      const short = new Alerts({ stateFile, staleAfterSeconds: 5, now: () => now })
      writeFileSync(stateFile, JSON.stringify({ alerts: [], lastTickAt: fresh }), 'utf8')
      expect((await short.read()).stale).toBe(true)

      // No tick timestamp: lastTickAt stays null; file mtime decides staleness.
      writeFileSync(stateFile, JSON.stringify({ history: [] }), 'utf8')
      const oldMtime = new Date(now - 600_000)
      utimesSync(stateFile, oldMtime, oldMtime)
      view = await alerts.read()
      expect(view.available).toBe(true)
      expect(view.lastTickAt).toBeNull()
      expect(view.stale).toBe(true)
      writeFileSync(stateFile, '{}', 'utf8')
      utimesSync(stateFile, new Date(now), new Date(now))
      view = await alerts.read()
      expect(view).toMatchObject({ available: true, lastTickAt: null, stale: false })

      // Missing state -> unavailable with source metadata, even if a custom provider is not available.
      rmSync(stateFile)
      view = await alerts.read()
      expect(view).toMatchObject({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: 'watchdogFile',
      })
      expect(view.sources).toEqual([{ id: 'watchdogFile', label: 'Watchdog 状态文件', available: false, lastTickAt: null, stale: false }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers providers with disposers, aggregates feeds preserving kind/extra fields, computes freshness, and tolerates failures', async () => {
    const dir = tempDir('eps-alerts-provider-')
    try {
      const now = Date.parse('2025-06-01T12:00:00.000Z')
      const stateFile = join(dir, 'watchdog', 'state.json')
      mkdirSync(join(dir, 'watchdog'), { recursive: true })
      writeFileSync(stateFile, JSON.stringify({ alerts: [], lastTickAt: new Date(now - 1000).toISOString() }), 'utf8')
      const alerts = new Alerts({ stateFile, now: () => now, staleAfterMs: 60_000 })
      const slotEntry = { ...sampleAlert, key: 'slot:job-x:10:16', kind: 'slot', extra: { nested: true } }
      const historyEntry = { ...sampleAlert, key: 'hist:key', kind: 'drift', resolvedAt: '2025-06-01T11:00:00.000Z', resolution: 'retry' }
      const recentTick = new Date(now - 5000).toISOString()
      const ackCalls: Array<[string, string]> = []
      let feedAvailable = true
      const disposePager = alerts.registerProvider({
        id: 'pager',
        label: 'Pager provider',
        read: () => ({
          available: feedAvailable,
          active: [slotEntry],
          history: [historyEntry],
          acked: { 'slot:job-x:10:16': { by: 'pager-user', at: '2025-06-01T11:30:00.000Z' } },
          lastTickAt: recentTick,
          stale: false,
        }),
        ack: (key, by) => {
          ackCalls.push([key, by])
          return { by: `pager:${by}`, at: '2025-06-01T11:59:00.000Z' }
        },
      })

      let view = await alerts.read()
      expect(view.available).toBe(true)
      expect(view.active).toEqual([slotEntry])
      expect(view.active[0]!.kind).toBe('slot')
      expect(view.active[0]!.extra).toEqual({ nested: true })
      expect(view.history).toEqual([historyEntry])
      expect(view.acked['slot:job-x:10:16']).toEqual({ by: 'pager-user', at: '2025-06-01T11:30:00.000Z' })
      expect(view.lastTickAt).toBe(new Date(now - 1000).toISOString()) // latest tick across available sources
      expect(view.stale).toBe(false)
      expect(view.source).toBe('aggregate')
      expect(view.sources).toEqual([
        { id: 'watchdogFile', label: 'Watchdog 状态文件', available: true, lastTickAt: new Date(now - 1000).toISOString(), stale: false },
        { id: 'pager', label: 'Pager provider', available: true, lastTickAt: recentTick, stale: false },
      ])

      // Single provider query + stale computation from lastTickAt (no explicit stale).
      const oldTick = new Date(now - 120_000).toISOString()
      alerts.registerProvider({
        id: 'stale-source',
        read: () => ({ available: true, active: [], history: [], acked: {}, lastTickAt: oldTick }),
      })
      const single = await alerts.read({ provider: 'stale-source' })
      expect(single.source).toBe('stale-source')
      expect(single.lastTickAt).toBe(oldTick)
      expect(single.stale).toBe(true)
      expect(single.sources).toEqual([{ id: 'stale-source', label: 'stale-source', available: true, lastTickAt: oldTick, stale: true }])
      await expect(alerts.read({ provider: 'missing' })).rejects.toMatchObject({ status: 404, code: 'alert_provider_not_found' })

      // A throwing / unavailable provider does not fail the aggregate read.
      alerts.registerProvider({
        id: 'broken',
        read: () => {
          throw new Error('boom')
        },
      })
      feedAvailable = false
      view = await alerts.read()
      expect(view.available).toBe(true) // watchdogFile still available
      expect(view.sources.find((s) => s.id === 'broken')).toEqual({ id: 'broken', label: 'broken', available: false, lastTickAt: null, stale: false })
      expect(view.active).toEqual([]) // pager unavailable contributes nothing
      expect(view.source).toBe('aggregate')

      // Provider ack is used when available (provider selected because its feed contains the key).
      const ack = await alerts.ack('hist:key', 'operator')
      expect(ack).toEqual({ by: 'pager:operator', at: '2025-06-01T11:59:00.000Z' })
      expect(ackCalls).toEqual([['hist:key', 'operator']])
      const ack2 = await alerts.ack('anything', 'operator', { provider: 'pager' })
      expect(ack2.by).toBe('pager:operator')

      // Disposer removes a provider idempotently; duplicate ids are rejected.
      disposePager()
      disposePager()
      view = await alerts.read()
      expect(view.sources.some((s) => s.id === 'pager')).toBe(false)
      alerts.registerProvider({ id: 'dup', read: () => ({ available: true, active: [], history: [], acked: {} }) })
      expect(() => alerts.registerProvider({ id: 'dup', read: () => ({ available: true, active: [], history: [], acked: {} }) })).toThrow()
      try {
        alerts.registerProvider({ id: 'dup', read: () => ({ available: true, active: [], history: [], acked: {} }) })
      } catch (err: any) {
        expect(err.code).toBe('alert_provider_conflict')
        expect(err.status).toBe(409)
      }
      expect(() => alerts.registerProvider({ id: '', read: () => ({ available: true, active: [], history: [], acked: {} }) })).toThrow()
      expect(() => alerts.registerProvider({ id: 'bad', read: 'nope' as any })).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to default acks.json for providers without ack(), and handles empty provider registries', async () => {
    const dir = tempDir('eps-alerts-ack-fallback-')
    try {
      const stateFile = join(dir, 'watchdog', 'state.json')
      mkdirSync(join(dir, 'watchdog'), { recursive: true })
      writeFileSync(stateFile, JSON.stringify({ alerts: [], history: [] }), 'utf8')
      const alerts = new Alerts({ stateFile })
      const entry = { ...sampleAlert, key: 'fallback:key', kind: 'api' }
      alerts.registerProvider({ id: 'custom-no-ack', read: () => ({ available: true, active: [entry], history: [], acked: {} }) })
      const ack = await alerts.ack('fallback:key', 'operator')
      expect(ack.by).toBe('operator')
      expect(readAlertAcks(stateFile)).toEqual({ 'fallback:key': ack })
      // The default watchdogFile feed now exposes the fallback ack.
      const view = await alerts.read()
      expect(view.acked['fallback:key']).toEqual(ack)
      expect(view.active.find((e) => e.key === 'fallback:key')?.kind).toBe('api')

      // Provider ack failure is wrapped as a generic alert_ack_failed error without leaking details.
      alerts.registerProvider({
        id: 'failing-ack',
        read: () => ({ available: true, active: [], history: [], acked: {} }),
        ack: () => {
          throw new Error('super-secret-path-value')
        },
      })
      let thrown: any
      try {
        await alerts.ack('some-key', 'operator', { provider: 'failing-ack' })
      } catch (err) {
        thrown = err
      }
      expect(thrown).toMatchObject({ status: 500, code: 'alert_ack_failed', message: 'Failed to persist alert acknowledgement' })
      expect(thrown.message).not.toContain('super-secret')

      // No providers at all: read is a stable unavailable aggregate; ack still uses default acks file.
      const empty = new Alerts({ stateFile, registerDefaultProvider: false })
      const emptyView = await empty.read()
      expect(emptyView).toEqual({
        available: false,
        active: [],
        history: [],
        acked: {},
        lastTickAt: null,
        stale: false,
        source: 'none',
        sources: [],
      })
      const emptyAck = await empty.ack('empty:key', 'operator')
      expect(readAlertAcks(stateFile)['empty:key']).toEqual(emptyAck)
      await expect(empty.ack('k', 'operator', { provider: 'nope' })).rejects.toMatchObject({ status: 404, code: 'alert_provider_not_found' })

      // Config/env staleness threshold resolution.
      withEnv({ [ALERTS_STALE_ENV]: '5' }, () => {
        expect(resolveStaleAfterMs()).toBe(5000)
        expect(new Alerts({ stateFile }).staleAfterMs).toBe(5000)
      })
      withEnv({ [ALERTS_STALE_ENV]: undefined }, () => {
        expect(resolveStaleAfterMs({ staleAfterMs: 1234 })).toBe(1234)
        expect(resolveStaleAfterMs({ staleAfterSeconds: 2 })).toBe(2000)
        expect(resolveStaleAfterMs()).toBe(180_000)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
