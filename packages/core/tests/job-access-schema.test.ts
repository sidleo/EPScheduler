import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Audit, Db, Graph, JobResources, Jobs, NodeRegistry } from '../src/index.js'
import { runMigrations } from '../src/db.js'

describe('migration v5: job ownership and authorizations', () => {
  it('adds owner_user_id, creates job_authorizations, and backfills legacy draft owner text by exact username match', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
      const row = raw.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      for (const [version, name] of [
        [1, 'initial schema'],
        [2, 'builtin plugin state'],
        [3, 'plugin component state'],
        [4, 'job resources'],
      ] as const) {
        row.run(version, name, '2026-01-01T00:00:00.000Z')
      }
      raw.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE)')
      raw.exec("INSERT INTO users (id, username) VALUES (1, 'alice'), (2, 'bob')")
      raw.exec(`CREATE TABLE jobs (
        code TEXT PRIMARY KEY,
        draft_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        webhook_token_hash TEXT,
        next_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`)
      const insertJob = raw.prepare('INSERT INTO jobs (code, draft_json, created_at, updated_at) VALUES (?, ?, ?, ?)')
      insertJob.run('matched', JSON.stringify({ name: 'matched', owner: 'alice' }), 't', 't')
      insertJob.run('trimmed', JSON.stringify({ name: 'trimmed', owner: '  bob  ' }), 't', 't')
      insertJob.run('ghost', JSON.stringify({ name: 'ghost', owner: 'nobody' }), 't', 't')
      insertJob.run('missing', JSON.stringify({ name: 'missing' }), 't', 't')
      insertJob.run('malformed', '{bad-json', 't', 't')

      runMigrations(raw)

      const columns = (raw.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((c) => c.name)
      expect(columns).toContain('owner_user_id')
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='job_authorizations'").get()).toBeTruthy()
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_job_authorizations_user'").get()).toBeTruthy()
      const owners = Object.fromEntries(
        (raw.prepare('SELECT code, owner_user_id FROM jobs ORDER BY code').all() as Array<{ code: string; owner_user_id: number | null }>).map(
          (r) => [r.code, r.owner_user_id],
        ),
      )
      expect(owners).toEqual({ ghost: null, malformed: null, matched: 1, missing: null, trimmed: 2 })
      expect(raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r: any) => Number(r.version))).toEqual([1, 2, 3, 4, 5])
      // second open is idempotent and does not re-match an unowned job after a user appears later.
      raw.exec("INSERT INTO users (id, username) VALUES (3, 'nobody')")
      runMigrations(raw)
      expect((raw.prepare("SELECT owner_user_id FROM jobs WHERE code = 'ghost'").get() as any).owner_user_id).toBeNull()
    } finally {
      raw.close()
    }
  })

  it('setJobAccess re-checks visibility and owner inside the job lock when a viewer is supplied', async () => {
    const db = new Db(':memory:')
    try {
      const now = new Date().toISOString()
      for (const [username, displayName, role] of [
        ['alice', 'Alice', 'editor'],
        ['bob', 'Bob', 'editor'],
      ] as const) {
        db.run(
          'INSERT INTO users (username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
          [username, displayName, 'x', role, now, now],
        )
      }
      const aliceId = Number((db.get<{ id: number }>("SELECT id FROM users WHERE username = 'alice'") as { id: number }).id)
      const bobId = Number((db.get<{ id: number }>("SELECT id FROM users WHERE username = 'bob'") as { id: number }).id)
      const nodes = new NodeRegistry()
      const jobs = new Jobs({ db, graph: new Graph(nodes), nodes, audit: new Audit(db), hostVersion: '1.0.0' })
      await jobs.create({ code: 'job-a', name: 'A' }, 'alice')

      // Alice transfers ownership to Bob; a stale viewer context for Alice is no longer visible -> 404.
      await jobs.setJobAccess('job-a', { ownerUserId: bobId }, 'alice')
      await expect(
        jobs.setJobAccess('job-a', { ownerUserId: aliceId }, 'alice', { userId: aliceId, isAdmin: false }),
      ).rejects.toMatchObject({ status: 404 })

      // After Bob grants Alice access, Alice can see the job but is still not the owner -> 403.
      await jobs.setJobAccess('job-a', { authorizedUserIds: [aliceId] }, 'bob', { userId: bobId, isAdmin: false })
      await expect(
        jobs.setJobAccess('job-a', { ownerUserId: aliceId }, 'alice', { userId: aliceId, isAdmin: false }),
      ).rejects.toMatchObject({ status: 403 })

      // Admin bypass still works through the same guarded path.
      const detail = await jobs.setJobAccess('job-a', { ownerUserId: aliceId }, 'admin', { userId: 9999, isAdmin: true })
      expect(detail.ownerUserId).toBe(aliceId)
    } finally {
      db.close()
    }
  })

  it('archive restore falls back to the legacy draft owner only when manifest has no owner_user_id field', async () => {
    const db = new Db(':memory:')
    const root = mkdtempSync(join(tmpdir(), 'eps-job-access-archive-'))
    try {
      const now = new Date().toISOString()
      for (const [username, displayName] of [
        ['alice', 'Alice'],
        ['bob', 'Bob'],
      ] as const) {
        db.run(
          'INSERT INTO users (username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
          [username, displayName, 'x', 'editor', now, now],
        )
      }
      const bobId = Number((db.get<{ id: number }>("SELECT id FROM users WHERE username = 'bob'") as { id: number }).id)
      const jobs = new JobResources({ db, root })
      const insertJob = (code: string) =>
        db.run(
          'INSERT INTO jobs (code, draft_json, enabled, webhook_token_hash, next_run_at, created_at, updated_at, owner_user_id) VALUES (?, ?, 0, NULL, NULL, ?, ?, NULL)',
          [code, JSON.stringify({ name: code, owner: 'bob' }), now, now],
        )

      // Modern archive: owner_user_id is present (NULL means unowned) — restore must NOT re-match the draft text.
      insertJob('modern-unowned')
      const modernArchive = jobs.archiveJob('modern-unowned', 'admin')
      db.run('DELETE FROM jobs WHERE code = ?', ['modern-unowned'])
      await jobs.restoreArchive(modernArchive.id, 'admin')
      expect((db.get("SELECT owner_user_id FROM jobs WHERE code = 'modern-unowned'") as any).owner_user_id).toBeNull()

      // Legacy archive: manifest predates owner_user_id (field absent) — restore falls back to the old owner text.
      insertJob('legacy-owner')
      const legacyArchive = jobs.archiveJob('legacy-owner', 'admin')
      db.run('DELETE FROM jobs WHERE code = ?', ['legacy-owner'])
      const row = db.get<{ manifest_json: string }>('SELECT manifest_json FROM job_resource_archives WHERE id = ?', [legacyArchive.id])!
      const manifest = JSON.parse(row.manifest_json) as { job: Record<string, unknown> }
      delete manifest.job.owner_user_id
      db.run('UPDATE job_resource_archives SET manifest_json = ? WHERE id = ?', [JSON.stringify(manifest), legacyArchive.id])
      await jobs.restoreArchive(legacyArchive.id, 'admin')
      expect(Number((db.get("SELECT owner_user_id FROM jobs WHERE code = 'legacy-owner'") as any).owner_user_id)).toBe(bobId)
    } finally {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
