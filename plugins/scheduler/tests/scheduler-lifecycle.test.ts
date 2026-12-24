import { describe, expect, it } from 'vitest'
import { Audit, Db, normalizeForComparison, nowIso } from '@epscheduler/core'
import { schedulerPlugin } from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(5)
  }
}

describe('schedulerPlugin lifecycle', () => {
  it('starts itself when enabled, starts again after being re-enabled, and stops on dispose', async () => {
    const db = new Db(':memory:')
    try {
      const audit = new Audit(db)
      const now = nowIso()
      const draft = normalizeForComparison({
        name: 'scheduler lifecycle',
        schedule: { kind: 'cron', cron: '* * * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: true },
        graph: { nodes: [], edges: [], hooks: [] },
      })
      const dueIso = new Date(Date.now() - 1000).toISOString()
      db.run(
        'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at) VALUES (?, ?, 1, NULL, ?, ?, ?)',
        ['sched-life', JSON.stringify(draft), dueIso, now, now],
      )
      db.run(
        'INSERT INTO job_revisions (job_code, rev_no, message, definition_json, host_version, plugin_pins_json, created_at, created_by) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
        ['sched-life', 'fixture', JSON.stringify(draft), '1.0.0', '{}', now, 'publisher'],
      )
      let runs = 0
      const runner = {
        startRun: async () => {
          runs += 1
          return { runSeq: runs }
        },
      }
      const mount = (disabled: boolean): { service: any; dispose: () => void } => {
        let service: any
        const disposers: Array<() => void> = []
        const ctx = {
          db,
          audit,
          jobs: { bindScheduler: () => undefined },
          runner,
          provide: (_name: string, value: unknown) => {
            service = value
          },
          effect: (fn: () => unknown) => {
            const disposer = fn()
            if (typeof disposer === 'function') disposers.push(disposer as () => void)
          },
        }
        ;(schedulerPlugin as any).apply(ctx, { tickMs: 10, disabled })
        return {
          service,
          dispose: () => {
            for (const d of disposers) d()
          },
        }
      }

      // disabled config: mounted but not ticking.
      const disabledMount = mount(true)
      await sleep(60)
      expect(runs).toBe(0)
      expect(disabledMount.service.status.running).toBe(false)
      disabledMount.dispose()

      // enabled: apply() self-starts without any external start() call.
      const first = mount(false)
      await waitFor(() => runs >= 1, 2000, 'self-started scheduler tick')
      expect(first.service.status.running).toBe(true)
      first.dispose()
      expect(first.service.status.running).toBe(false)

      // Simulate disable -> enable: a fresh Scheduler instance self-starts and fires a due job.
      const beforeReenable = runs
      db.run('UPDATE jobs SET next_run_at = ? WHERE code = ?', [new Date(Date.now() - 1000).toISOString(), 'sched-life'])
      const second = mount(false)
      await waitFor(() => runs > beforeReenable, 2000, 're-enabled scheduler tick')
      expect(second.service.status.running).toBe(true)
      second.dispose()
      expect(second.service.status.running).toBe(false)
    } finally {
      db.close()
    }
  })
})
