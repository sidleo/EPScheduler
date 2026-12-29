import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Component, Context } from 'cordis'
import type { DbService, SqlValue } from '@epscheduler/sdk'

interface Migration {
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  ip TEXT
);
CREATE INDEX idx_audits_at ON audits(at DESC);

CREATE TABLE jobs (
  code TEXT PRIMARY KEY,
  draft_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  webhook_token_hash TEXT UNIQUE,
  next_run_at TEXT,
  schedule_states_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE job_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  rev_no INTEGER NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  definition_json TEXT NOT NULL,
  host_version TEXT NOT NULL DEFAULT '',
  plugin_pins_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE(job_code, rev_no)
);

CREATE TABLE runs (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  run_seq INTEGER NOT NULL,
  revision_no INTEGER,
  mode TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  status TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  definition_json TEXT NOT NULL,
  plugin_pins_json TEXT NOT NULL DEFAULT '{}',
  host_version TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER,
  error TEXT,
  rerun_of_json TEXT,
  PRIMARY KEY (job_code, run_seq)
);
CREATE INDEX idx_runs_job ON runs(job_code, run_seq DESC);
CREATE INDEX idx_runs_status ON runs(status);

CREATE TABLE node_runs (
  job_code TEXT NOT NULL,
  run_seq INTEGER NOT NULL,
  node_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  type_code TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER,
  output_json TEXT,
  error TEXT,
  logs_json TEXT NOT NULL DEFAULT '[]',
  reused INTEGER NOT NULL DEFAULT 0,
  reused_from_run_seq INTEGER,
  PRIMARY KEY (job_code, run_seq, node_key),
  FOREIGN KEY (job_code, run_seq) REFERENCES runs(job_code, run_seq) ON DELETE CASCADE
);

CREATE TABLE plugins (
  name TEXT PRIMARY KEY,
  active_version TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'disabled',
  error TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  permissions_json TEXT NOT NULL DEFAULT '[]',
  nodes_json TEXT NOT NULL DEFAULT '[]',
  source_json TEXT,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE plugin_versions (
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  dir TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  index_entry_json TEXT NOT NULL,
  source_json TEXT,
  installed_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
`,
  },
  {
    version: 2,
    name: 'builtin plugin state',
    sql: `
CREATE TABLE IF NOT EXISTS builtin_plugin_state (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 3,
    name: 'plugin component state',
    sql: `
CREATE TABLE IF NOT EXISTS plugin_component_state (
  plugin_name TEXT NOT NULL,
  component_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_name, component_id)
);
`,
  },
  {
    version: 4,
    name: 'job resources',
    sql: `
CREATE TABLE IF NOT EXISTS job_resources (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  modified_at TEXT NOT NULL,
  modified_by TEXT,
  PRIMARY KEY (job_code, path)
);
CREATE TABLE IF NOT EXISTS job_resource_revisions (
  job_code TEXT NOT NULL,
  rev_no INTEGER NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (job_code, rev_no, path),
  FOREIGN KEY (job_code, rev_no) REFERENCES job_revisions(job_code, rev_no) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS job_resource_archives (
  id TEXT PRIMARY KEY,
  job_code TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  archived_by TEXT,
  manifest_json TEXT NOT NULL,
  relative_dir TEXT NOT NULL
);
`,
  },
  {
    version: 5,
    name: 'job ownership',
    sql: `
CREATE TABLE IF NOT EXISTS job_authorizations (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_code, user_id)
);
CREATE INDEX IF NOT EXISTS idx_job_authorizations_user ON job_authorizations(user_id);
`,
  },
]

/** Idempotent job-resource columns for new and legacy databases (migration v4). */
export function ensureJobResourceColumns(db: DatabaseSync): void {
  const revisionTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_revisions'").get()
  if (revisionTable) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(job_revisions)').all() as Array<{ name: string }>).map((c) => String(c.name)),
    )
    if (!columns.has('resources_digest')) db.exec("ALTER TABLE job_revisions ADD COLUMN resources_digest TEXT NOT NULL DEFAULT ''")
  }
  const runsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get()
  if (runsTable) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
    )
    if (!columns.has('resources_digest')) db.exec("ALTER TABLE runs ADD COLUMN resources_digest TEXT NOT NULL DEFAULT ''")
    if (!columns.has('resources_from')) db.exec("ALTER TABLE runs ADD COLUMN resources_from TEXT NOT NULL DEFAULT 'none'")
  }
}

/**
 * Idempotent per-schedule state for multi-schedule jobs: JSON array parallel to
 * `JobDraft.schedules`, each `{nextRunAt}`. `jobs.next_run_at` remains the earliest pending
 * occurrence across all schedules.
 */
export function ensureScheduleStateColumns(db: DatabaseSync): void {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get()
  if (!table) return
  const columns = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
  )
  if (!columns.has('schedule_states_json')) db.exec('ALTER TABLE jobs ADD COLUMN schedule_states_json TEXT')
}

/**
 * Idempotent ALTER for subjob parent provenance on `runs`. Applied on every open (outside the
 * versioned migration list) so existing databases and legacy fixtures gain the nullable columns
 * without rewriting rows; old runs keep NULL parents. Each column/index is added only if missing.
 */
export function ensureRunParentColumns(db: DatabaseSync): void {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get()
  if (!table) return
  const columns = new Set(
    (db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
  )
  if (!columns.has('parent_job_code')) db.exec('ALTER TABLE runs ADD COLUMN parent_job_code TEXT')
  if (!columns.has('parent_run_seq')) db.exec('ALTER TABLE runs ADD COLUMN parent_run_seq INTEGER')
  if (!columns.has('parent_node_key')) db.exec('ALTER TABLE runs ADD COLUMN parent_node_key TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_job_code, parent_run_seq)')
}

/**
 * Idempotent provenance columns for rerun/reuse: `runs.rerun_of_json` and
 * `node_runs.reused` / `node_runs.reused_from_run_seq`. Applied on every open so old
 * databases gain nullable/defaulted columns without a new versioned migration.
 */
export function ensureRunProvenanceColumns(db: DatabaseSync): void {
  const runsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get()
  if (runsTable) {
    const runColumns = new Set(
      (db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
    )
    if (!runColumns.has('rerun_of_json')) db.exec('ALTER TABLE runs ADD COLUMN rerun_of_json TEXT')
  }
  const nodeRunsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_runs'").get()
  if (nodeRunsTable) {
    const nodeColumns = new Set(
      (db.prepare('PRAGMA table_info(node_runs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
    )
    if (!nodeColumns.has('reused')) db.exec('ALTER TABLE node_runs ADD COLUMN reused INTEGER NOT NULL DEFAULT 0')
    if (!nodeColumns.has('reused_from_run_seq')) db.exec('ALTER TABLE node_runs ADD COLUMN reused_from_run_seq INTEGER')
  }
}

/**
 * Idempotent backfill persistence tables (no versioned migration): records keep their public
 * (masked) params only; items live in a child table keyed by (backfill_id, item_index).
 * Applied on every open so old databases gain the tables without changing schema_migrations.
 */
export function ensureBackfillTables(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS backfill_records (
  id TEXT PRIMARY KEY,
  job_code TEXT NOT NULL,
  status TEXT NOT NULL,
  actor TEXT NOT NULL,
  dates_json TEXT NOT NULL,
  slots_json TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  skip_existing INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backfill_records_created ON backfill_records(created_at DESC);
CREATE TABLE IF NOT EXISTS backfill_items (
  backfill_id TEXT NOT NULL REFERENCES backfill_records(id) ON DELETE CASCADE,
  item_index INTEGER NOT NULL,
  date TEXT NOT NULL,
  slot TEXT NOT NULL,
  status TEXT NOT NULL,
  existing_run_seq INTEGER,
  reason TEXT,
  run_seq INTEGER,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (backfill_id, item_index)
);
`)
}

/**
 * Idempotent job ownership schema for migration v5: add `jobs.owner_user_id` when missing,
 * ensure the authorization table exists, and backfill existing jobs from the legacy free-text
 * `draft_json.owner` by matching usernames exactly. Jobs whose legacy owner matches no account
 * stay unowned (admin-only) until an administrator assigns an owner. The legacy text is left in
 * the stored draft JSON but ignored by API responses and normalization.
 */
export function ensureJobAccessSchema(db: DatabaseSync): void {
  const jobsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get()
  if (jobsTable) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((c) => String(c.name)),
    )
    if (!columns.has('owner_user_id')) {
      // ALTER TABLE and the one-time legacy-owner backfill must commit atomically; otherwise a
      // crash after ALTER would leave the column present and permanently skip backfill on restart.
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec('ALTER TABLE jobs ADD COLUMN owner_user_id INTEGER')
        const rows = db.prepare('SELECT code, draft_json FROM jobs WHERE owner_user_id IS NULL').all() as Array<{ code: string; draft_json: string }>
        const findUser = db.prepare('SELECT id FROM users WHERE username = ?')
        const setOwner = db.prepare('UPDATE jobs SET owner_user_id = ? WHERE code = ? AND owner_user_id IS NULL')
        for (const row of rows) {
          let legacyOwner = ''
          try {
            const parsed = JSON.parse(row.draft_json) as { owner?: unknown }
            if (typeof parsed?.owner === 'string') legacyOwner = parsed.owner.trim()
          } catch {
            /* malformed legacy draft: leave unowned */
          }
          if (!legacyOwner) continue
          const user = findUser.get(legacyOwner) as { id: number } | undefined
          if (user) setOwner.run(Number(user.id), row.code)
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  }
  db.exec(`
CREATE TABLE IF NOT EXISTS job_authorizations (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_code, user_id)
);
CREATE INDEX IF NOT EXISTS idx_job_authorizations_user ON job_authorizations(user_id);
`)
}

/**
 * Idempotent agent access token table (no versioned migration): only the SHA-256 hash of each
 * token is stored, and rows are removed with the owning user. Applied on every open so old
 * databases gain the table without changing schema_migrations.
 */
export function ensureAiTokenTables(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS ai_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_tokens_user ON ai_tokens(user_id);
`)
}

export function runMigrations(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)
  const appliedRows = db.prepare('SELECT version, name FROM schema_migrations').all() as { version: number; name: string }[]
  const applied = new Map(appliedRows.map((r) => [Number(r.version), String(r.name)]))
  const insert = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
  const rename = db.prepare('UPDATE schema_migrations SET name = ?, applied_at = ? WHERE version = ?')
  for (const migration of MIGRATIONS) {
    const existingName = applied.get(migration.version)
    if (existingName === migration.name) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      // Migrations are written idempotently (CREATE TABLE IF NOT EXISTS) so a legacy row with
      // the same version number but a different name (e.g. an old removed v2 account migration)
      // does not suppress the current migration; the version row is relabelled in place.
      db.exec(migration.sql)
      if (existingName !== undefined) rename.run(migration.name, new Date().toISOString(), migration.version)
      else insert.run(migration.version, migration.name, new Date().toISOString())
      applied.set(migration.version, migration.name)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  ensureRunParentColumns(db)
  ensureRunProvenanceColumns(db)
  ensureJobResourceColumns(db)
  ensureScheduleStateColumns(db)
  ensureBackfillTables(db)
  ensureJobAccessSchema(db)
  ensureAiTokenTables(db)
}

export class Db implements DbService {
  readonly sqlite: DatabaseSync
  private txDepth = 0
  private closed = false

  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true })
    this.sqlite = new DatabaseSync(filename)
    this.sqlite.exec('PRAGMA journal_mode = WAL')
    this.sqlite.exec('PRAGMA foreign_keys = ON')
    this.sqlite.exec('PRAGMA busy_timeout = 5000')
    this.sqlite.exec('PRAGMA synchronous = NORMAL')
    runMigrations(this.sqlite)
  }

  exec(sql: string): void {
    this.sqlite.exec(sql)
  }

  get<T = any>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    const stmt = this.sqlite.prepare(sql)
    return stmt.get(...(params as never[])) as T | undefined
  }

  all<T = any>(sql: string, params: readonly SqlValue[] = []): T[] {
    const stmt = this.sqlite.prepare(sql)
    return stmt.all(...(params as never[])) as T[]
  }

  run(sql: string, params: readonly SqlValue[] = []): { changes: number; lastInsertRowid: number } {
    const stmt = this.sqlite.prepare(sql)
    const result = stmt.run(...(params as never[]))
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++
      try {
        return fn()
      } finally {
        this.txDepth--
      }
    }
    this.sqlite.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = fn()
      this.sqlite.exec('COMMIT')
      return result
    } catch (err) {
      try {
        this.sqlite.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
      throw err
    } finally {
      this.txDepth = 0
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.sqlite.close()
    } catch {
      /* ignore */
    }
  }
}

export interface DbPluginConfig {
  /** SQLite database file path (usually `<dataDir>/eps.db`). Default `./data/eps.db`. */
  filename?: string
  dataDir?: string
}

export const dbPlugin: Component<DbPluginConfig> = {
  name: 'eps-db',
  apply(ctx: Context, config: DbPluginConfig = {}) {
    const filename = config.filename ?? `${config.dataDir ?? './data'}/eps.db`
    const db = new Db(filename)
    ctx.provide('db', db)
    return () => db.close()
  },
}
