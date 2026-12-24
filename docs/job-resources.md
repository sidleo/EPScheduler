# Job-scoped Resource Design (Proposal)

English | [简体中文](job-resources.zh-CN.md)

> **Status: proposed design, not implemented.** This document defines the target model for per-job resources. Code, API names and tests below are implementation targets, not current behavior.

## 1. Goals and non-goals

Goals:

- Give every job its own resource scope, addressed by the immutable `job_code` (job codes are primary keys and are not editable through the job API).
- Keep job resources usable for test runs and deterministic for real runs: test runs read the current draft, while real runs, retries, reruns and backfills read the published revision snapshot.
- Keep personal shared files working for cross-job reuse; legacy paths continue to mean personal resources.
- Make job copy, export/import, delete/archive and resource migration explicit and safe.

Non-goals (v1):

- No sandbox: job resources are trusted data, not an isolation boundary for plugin code.
- No binary/large data lake and no general artifact storage; run outputs/artifacts remain outside job resources.
- No automatic move or deletion of existing personal files.
- No job rename; if rename is introduced later, a separate immutable `job_uid` must become the scope key before rename ships.

## 2. Current state

- `Jobs` keys jobs by `code` (`jobs.code`), stores the draft in `jobs.draft_json`, and stores immutable revisions in `job_revisions` with `definition_json`, `plugin_pins_json` and `host_version`.
- Real runs require the draft to equal the latest revision; test runs execute the draft. Published revisions currently read code/script files from disk at execution time.
- Personal assets live under `EPS_ASSETS_DIR` (`<dataDir>/assets` by default), in `users/<userId>/`. Logical paths such as `jobs/a.py`, `scripts/b.js` and `files/c.py` are resolved through `AssetsService` (`ctx.userAssets` for personal execution identity, otherwise `ctx.assets`).
- Personal execution identity: test runs use the initiator's files; real runs use the latest revision publisher's files (`created_by`).
- `runner.canReusePriorRun` currently compares definition, plugin pins and host version only; it does not include any resource digest.
- Node plugins that read assets today: `general.code` (`module_path`), `general.script` (`path`), `general.file_list` / `general.file_read` (`dir` / `path`). `general.file_write` writes through `ctx.userAssets ?? ctx.assets`; `general.command` uses shared `ctx.assets` for `cwd`.

## 3. Ownership, scopes and reference syntax

Two explicit scopes exist after this change:

| Scope | Reference | Owner | Used for |
|---|---|---|---|
| Job resources | `job://<relative-path>` | The job (`job_code`) | Code, scripts, configuration and other files that belong to one job |
| Personal resources | Existing unprefixed paths (`jobs/...`, `scripts/...`, `files/...`) | The acting user (existing rules) | Shared/reusable files; all legacy references |

Rules:

- `job://` is only valid inside a job context (draft validation, publish, hooks and nodes executing for that job). A missing or foreign job context returns `job_asset_unavailable`.
- Paths after `job://` preserve the existing subfolder conventions: `job://jobs/etl.py` for code, `job://scripts/task.py` for scripts, `job://files/config.json` for other files. Relative path validation is the existing asset path rules: no absolute path, `..`, backslash, NUL/control characters, Windows reserved names, trailing spaces/dots; at most 12 segments and 240 characters.
- Storage v1 accepts UTF-8 text without NUL up to 512 KiB per file. Executable node validation still enforces language-matching extensions. Other extensions are allowed at the resource layer so `general.file_read`/`file_list` can read configuration and text data from a job.
- Unprefixed paths never silently switch to the job scope. Legacy references keep resolving to personal resources, so existing jobs and revisions behave identically.
- Node plugin additions: `NodeExecutionContext` (and hook context) gains optional `jobAssets?: JobAssetsService` with `{ jobCode, root, readOnly: true, resolve(relativePath): string }`. `job://` handling is available through a small SDK/core helper shared by built-in nodes. Nodes that do not consume `jobAssets` keep their old behavior; passing `job://` to them fails validation.
- `general.code`, `general.script`, `general.file_list` and `general.file_read` accept `job://` references. `general.file_write` rejects `job://` with `job_resource_read_only` (the published snapshot and the running draft must not be mutated by a run). `general.command` keeps shared `ctx.assets` for `cwd` in v1.
- Subjobs resolve their own job scope when the child job executes; a parent job's `jobAssets` is never inherited by a child job. Hooks run with the job's resolver (draft for tests, revision snapshot for real runs).

## 4. Storage

New environment variable: `EPS_JOB_RESOURCES_DIR`, default `<EPS_DATA_DIR>/job-resources`. It is separate from `EPS_ASSETS_DIR` so legacy asset migration and `ctx.assets` paths never see job files.

```text
<EPS_JOB_RESOURCES_DIR>/
  jobs/<jobCode>/draft/...                 # live draft tree, editable
  jobs/<jobCode>/revisions/<revNo>/...     # immutable published snapshot tree
  jobs/<jobCode>/.staging-*/               # temporary publish/write staging
  archive/<jobCode>-<archiveId>/...        # job delete archive (draft + snapshots + manifest)
```

Directory safety: validate every segment, reject symlinks and path escapes, create parent directories on write, use write-temp + fsync + rename for file updates, and never follow symlinks when snapshotting.

SQLite schema (new migration version 4):

```sql
CREATE TABLE job_resources (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  modified_at TEXT NOT NULL,
  modified_by TEXT,
  PRIMARY KEY (job_code, path)
);

CREATE TABLE job_resource_revisions (
  job_code TEXT NOT NULL,
  rev_no INTEGER NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (job_code, rev_no, path),
  FOREIGN KEY (job_code, rev_no) REFERENCES job_revisions(job_code, rev_no) ON DELETE CASCADE
);

CREATE TABLE job_resource_archives (
  id TEXT PRIMARY KEY,
  job_code TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  archived_by TEXT,
  manifest_json TEXT NOT NULL,
  relative_dir TEXT NOT NULL
);

ALTER TABLE job_revisions ADD COLUMN resources_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN resources_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN resources_from TEXT NOT NULL DEFAULT 'none';
```

`resources_digest` is SHA-256 over the sorted lines `<path>\0<sha256>\n` of the snapshot; the empty resource set has the digest of empty input. Draft writes update `job_resources` and the draft tree under a per-job in-process lock. The DB row is canonical metadata; startup verifies/repairs missing or orphaned draft rows and removes stale `.staging-*` directories.

Limits (defaults, configurable): 2000 files per job, 512 KiB per file, 12 path segments, total 32 MiB per job. Exceeding a limit returns `job_resource_quota_exceeded` or `job_resource_too_large`; publish fails with `job_resource_validation_failed` and lists offending paths.

## 5. Publish, rollback and deletion

**Publish** (`POST /api/jobs/:code/publish`) takes the job lock and:

1. Validates the draft and checks every `job://` reference resolves to an existing draft resource with a valid extension for executable nodes.
2. Snapshots the whole current job draft tree into a staged directory, computes each file's SHA-256 and the aggregate `resources_digest`, and builds the resource manifest.
3. Atomically renames the staged snapshot to `revisions/<newRevNo>/`.
4. In one SQLite transaction inserts `job_revisions` (with `resources_digest`) and `job_resource_revisions` rows. If the transaction fails, removes the staged/new snapshot and leaves the job unchanged.
5. Records `job.publish` audit with `revNo`, `resourcesDigest` and resource count (no file contents).

The snapshot directory and all its files are treated as read-only by the resolver. Resources referenced by a published revision remain immutable even if the draft is edited later. Existing revisions with no resource rows have an empty digest and keep working.

**Rollback** (`POST /api/jobs/:code/rollback`) keeps its current definition behavior and additionally restores the draft resource tree from `revisions/<targetRevNo>/` (staging + replace draft tree), updates `job_resources`, and records the restored `resourcesDigest`. The latest published revision and its snapshot are untouched; the job becomes dirty until published again.

**Delete** (`DELETE /api/jobs/:code`) still requires the job to be disabled and have no active runs. Before deleting the DB row, move the job's draft and revision trees into `archive/<jobCode>-<archiveId>/`, write a `job_resource_archives` row containing the manifest and revision digests, then delete the job. If the DB delete fails, move the archive back. A later job created with the same `job_code` starts with an empty draft resource scope and never inherits an archive. Restore is an explicit operator action (`POST /api/jobs/resources/archives/:id/restore`) and refuses to overwrite an existing job.

## 6. Execution semantics

| Run kind | Resource source | Resolver root | Writes to `job://` |
|---|---|---|---|
| Test / test retry | Current job draft | `jobs/<jobCode>/draft/` | Rejected (`job_resource_read_only`) |
| Real / scheduler / webhook / retry / rerun / backfill | Latest published revision (for rerun/retry the selected revision snapshot) | `jobs/<jobCode>/revisions/<revNo>/` | Rejected |

- On run creation, store `runs.resources_from` (`draft`, `revision` or `none`) and `runs.resources_digest` from the resolver used by that run. Real runs use the snapshot selected for that run; test runs record the draft digest at start.
- A job's nodes receive a `jobAssets` resolver bound to that run's job code and root; `resolve('jobs/a.py')` is only called after the node strips `job://`. The resolver also rejects `..`, paths escaping the root and missing files with `job_asset_not_found`.
- Rerun reuse (`canReusePriorRun`) additionally requires equal `resources_digest`. Publishing a resource-only change creates a new revision with a different digest, so old node outputs are not reused.
- Personal references in the same definition keep existing behavior: test runs use the initiator's personal files and real runs use the publisher's personal files. A job resource reference is independent of the caller and publisher.
- Existing `runs` without the new columns have `resources_digest=''` and `resources_from='none'`; their rerun behavior is unchanged unless they reference `job://` (which legacy runs never do).

## 7. HTTP API

All job-resource routes require an authenticated session, task capability `read` for GET and `edit` for PUT/DELETE, CSRF for cookie-authenticated writes, and target the job's own scope; unauthorized/nonexistent job returns existing job errors. Audit actions: `job.resource.create`, `job.resource.update`, `job.resource.delete`, `job.resource.migrate`, `job.resource.archive`, `job.resource.restore`.

| Method and path | Request / response |
|---|---|
| `GET /api/jobs/:code/resources/files` | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`; flat recursive list (Web builds directories), max 2000 entries; 404 job/resource unavailable |
| `GET /api/jobs/:code/resources?path=<path>` | 200 `{path, content, sha256, bytes, modifiedAt}`; text only, 404 `job_resource_not_found` |
| `PUT /api/jobs/:code/resources` | Body `{path, content, expectedSha256}` (`null` = create only); 200 `{path, sha256, bytes, created}`; conflicts 409 `job_resource_conflict`; invalid path 400 `invalid_asset_path`; invalid content 422 `job_resource_not_text`; too large/quota 413 |
| `DELETE /api/jobs/:code/resources?path=<path>` | 204 and audit on success; 404 `job_resource_not_found` on missing |
| `POST /api/jobs/:code/resources/migrate` | Body `{items: [{fromPath, toPath?}], rewriteConfig?: boolean, dryRun?: boolean}`; copies selected personal files (`users/<actorId>/...`) into the job draft using expectedSha256 semantics, optionally rewrites matching `module_path`/`path` in draft nodes from unprefixed path to `job://<path>`; returns per-item results; never deletes personal originals; no partial apply on validation failure |
| `POST /api/jobs/:code/copy` | Body `{code, name?}`; copies current draft definition and draft resources into a new disabled job; does not copy revisions/history/webhook token; audit `job.copy` |
| `GET /api/jobs/:code/export?include=resources` | Default remains existing YAML export. With `include=resources`, returns bundle `{format:"eps-job-bundle", version:1, definition, resources:[{path, sha256, bytes, content}]}`; text files only, quota enforced; refuses jobs whose refs are invalid |
| `POST /api/transfer/import/preview` / `apply` | Existing YAML flow unchanged. Accepts optional `resources` bundle array (or bundle document) with the same path/digest validation; apply creates draft resources, a snapshot/imported revision with matching digest, and never overwrites an existing job or resource path; missing `job://` resources are preview errors `job_resource_missing` |
| `GET /api/jobs/resource-archives` / `POST /api/jobs/resource-archives/:id/restore` | Admin/operator list and explicit restore of archived job resources; restore fails 409 if the job code already exists |

Error codes: `job_resource_not_found`, `job_resource_conflict`, `job_resource_too_large`, `job_resource_quota_exceeded`, `job_resource_not_text`, `job_resource_read_only`, `job_resource_missing`, `job_resource_validation_failed`, `job_resource_archive_not_found`, `job_resource_archive_exists`. All reuse the standard error envelope `{error:{code,message,details}}`.

## 8. Web and CLI

- **File manager (`/files`)**: top-level scope roots become `作业资源` and `我的共享`. `作业资源` lists jobs (display name/code, resource count), entering a job shows its directory tree (existing `jobs/`, `scripts/`, `files/` and any nested subdirectories); entering a directory shows only direct subdirectories/files. `我的共享` is the existing personal tree (`jobs/`, `scripts/`, `files/` legacy paths). Breadcrumb includes scope (`根目录 / 作业资源 / <job> / scripts / ...`). New test ids: `files-scope-jobs`, `files-scope-personal`, `files-job-row-{jobSlug}`, `files-job-{jobSlug}`, `files-breadcrumb-*` (extended with scope segment). Search remains scoped to the current directory. Upload in the shared scope keeps the existing `files/<basename>` target; upload inside a job's `files/`/`scripts/`/`jobs/` directory writes to `job://...` for that job (`edit` capability required). Empty job scope shows a job empty state.
- **Job editor file section (`NodeAssetSection`)**: for `general.code` / `general.script`, upload, existing-file picker and online editor default to the current job scope and write `job://jobs/<basename>` or `job://scripts/<basename>`. A visible scope selector or secondary action switches to `我的共享` (personal assets) for legacy/shared references. Configs containing unprefixed paths keep working and show a "个人共享文件" badge; a "迁入当前作业" action calls the migrate API, shows the affected paths, copies files and rewrites only the selected draft refs. Existing personal-picker behavior remains for shared scope.
- **Job settings/file manager docs**: UI copy distinguishes "作业资源（随作业发布并固定）" from "我的共享（个人文件，跨作业复用）"; no automatic migration.
- **CLI**: add `eps job resource list|get|put|delete|migrate|export|import` with deterministic JSON; `--job` is required; writes follow the same edit capability. Existing `eps job` commands remain unchanged.
- **Design docs**: `apps/web/DESIGN*.md` adds the new scope roots, job rows, empty states and test ids; `README`, `docs/architecture`, `docs/api-contract`, `docs/plugin-spec`, `docs/migration` and `tests/README` update after implementation, not in this proposal.

## 9. Compatibility and migration

- No database rows or files are rewritten on upgrade. Existing personal files remain in `users/<userId>/`; all existing unprefixed refs resolve exactly as today. Existing published revisions have `resources_digest=''`.
- New tables/columns are added by migration version 4 (idempotent DDL on existing databases); the resources directory is created lazily on first job resource write/publish.
- `EPS_JOB_RESOURCES_DIR` must be included in backups and deployment copies alongside `EPS_DATA_DIR`; `.gitignore` already excludes `data/`, and the new directory is never inside any Git-tracked path.
- Deployment sequence: upgrade server/core/sdk + plugin packages with resolver support; run migration; deploy Web with scope roots; jobs without job resources show an empty `作业资源` scope. Old client versions ignore `resources_digest` and continue to read personal paths.
- Migration tools: explicit per-job migrate API/UI only. Operators can audit old `jobs/`/`scripts/` references in drafts; new uploads in job editor go to job scope. A bulk migration script is out of scope for v1.

## 10. Failure modes and security

- Path traversal/symlink escapes, file/directory collisions, duplicate paths and concurrent draft writes must fail closed; use the per-job lock and `expectedSha256`.
- Publish crash windows: stale staging/snapshot directories are cleaned on startup; DB commit failure removes the new snapshot; a committed revision with missing snapshot is treated as corrupt and fails real runs with `job_resource_missing` rather than falling back to the live draft or personal files.
- A published snapshot is read-only; nodes cannot write to it. `general.file_write`/future writable nodes targeting `job://` fail with `job_resource_read_only`. Personal/shared writes keep existing behavior.
- Job resource reads follow job read permissions (not the owner's personal isolation); writes require job edit permission and are audited. Admin does not bypass the job scope; permissions are based on job capability, not filesystem ownership.
- Snapshots count against per-job quota; total archive/retention policy should be configurable (default retain archives until manually purged). No secrets should be stored in job resources; audit/logs contain paths and hashes, never content.

## 11. Implementation plan and acceptance criteria

1. **Phase 1 — storage + API + execution resolver**
   - Add migration v4, `JobResources` service, `EPS_JOB_RESOURCES_DIR`, path/limit validation, atomic writes and draft listing/read/write/delete APIs; add SDK `JobAssetsService` and `job://` helper; inject resolver into test/real runs, hooks and subjobs; publish snapshot + digest; rollback restores draft resources; reuse key adds digest; `general.code`/`script`/`file_list`/`file_read` accept `job://`, `file_write` rejects it.
   - Acceptance: old path tests unchanged; new tests cover ownership isolation, path traversal, publish immutability (edit draft after publish does not change real run), test-vs-real source, resource-only revision disables rerun reuse, rollback/restore, quota and permissions; existing backfill/rerun/execution suites green.
2. **Phase 2 — Web/CLI scopes**
   - File manager scope roots and job folders; job editor job-scope upload/picker/editor + shared switch; migrate action with preview; legacy badge; update DESIGN/E2E (job resource upload/edit, browse both scopes, publish then edit doesn't affect old revision, migrate).
   - Acceptance: Web unit + E2E green; personal files and legacy picker unchanged; no auto-move.
3. **Phase 3 — lifecycle + bundles**
   - Job copy, export/import bundle with resources, archive/restore API/UI, docs and migration guide; optional cleanup/retention job.
   - Acceptance: copy/export/import round-trip preserves digest and content; delete archives and restore refuses collisions; admin can audit archive list; backup/restore test.

Open questions to confirm before coding: (a) keep `jobs/`, `scripts/`, `files/` subfolders inside each job scope (recommended for path compatibility), (b) restrict v1 job resources to UTF-8 text ≤512 KiB (recommended), (c) reject all node writes to `job://` (recommended). All other defaults in this document are proposed for confirmation.
