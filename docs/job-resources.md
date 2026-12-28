# Job-scoped Resources

English | [简体中文](job-resources.zh-CN.md)

> **Status: implemented.** This document describes the current job-scoped
> resource model (storage, SDK contract, execution, API, Web and CLI). See
> [api-contract.md](api-contract.md), [architecture.md](architecture.md),
> [plugin-spec.md](plugin-spec.md) and [migration.md](migration.md) for the
> surrounding contracts.

## 1. Overview and scope

Job-scoped resources give every job its own editable files, addressed by the
immutable `job_code` (the job primary key). Test runs read the live draft
tree; real runs, scheduler/webhook runs, retries, reruns and backfill read the
published revision's resource snapshot. Personal shared files remain
unchanged for cross-job reuse: an unprefixed path (`jobs/...`, `scripts/...`,
`files/...`) still resolves through the personal `userAssets ?? assets` scope.

Goals:

- Keep job resources usable for test runs and deterministic for real runs.
- Preserve personal shared files and all legacy unprefixed references.
- Make job copy, export/import, delete/archive/restore and personal-to-job
  migration explicit and safe.

Non-goals (v1):

- No sandbox: job resources are trusted data, not an isolation boundary for
  plugin code.
- No binary or large data-lake storage and no general artifact storage; run
  outputs/artifacts remain outside job resources.
- No automatic move or deletion of existing personal files.
- No job rename; the immutable job code is the scope key.
- No bulk migration script or automatic purge/retention policy for archives.

## 2. Storage, schema and limits

`EPS_JOB_RESOURCES_DIR` configures the resource root; its default is
`<EPS_DATA_DIR>/job-resources` (default `data/job-resources`, which is
git-ignored). It is separate from `EPS_ASSETS_DIR` so legacy asset migration
and `ctx.assets` never see job files. On disk:

```text
<EPS_JOB_RESOURCES_DIR>/
  jobs/<jobCode>/draft/...                 # live draft tree, editable
  jobs/<jobCode>/revisions/<revNo>/...     # immutable published snapshots
  jobs/<jobCode>/.staging-*/               # temporary publish/write staging
  archive/<jobCode>-<archiveId>/...        # delete archive: draft + revisions + manifest.json
```

SQLite migration version 4 adds:

- `job_resources` (`job_code`, `path`, `sha256`, `bytes`, `modified_at`,
  `modified_by`; primary key `(job_code, path)`; cascades with the job).
- `job_resource_revisions` (`job_code`, `rev_no`, `path`, `sha256`, `bytes`;
  primary key `(job_code, rev_no, path)`; cascades with the revision).
- `job_resource_archives` (`id`, `job_code`, `archived_at`, `archived_by`,
  `manifest_json`, `relative_dir`).
- `job_revisions.resources_digest`; `runs.resources_digest` and
  `runs.resources_from`.

Migration v4 is idempotent DDL/ALTER on new and legacy databases;
`schema_migrations` includes `[1, 2, 3, 4, 5]` (v4 adds the job-resource tables/columns; v5 adds job ownership/authorizations). Existing revisions/runs keep
`resources_digest = ''` and `resources_from = 'none'` until new activity.

`resourcesDigest` is SHA-256 over the sorted lines
`<path>\0<sha256>\n` (UTF-8) for a snapshot; an empty resource set has the
digest of empty input. Draft and revision rows both use this digest form.

Limits and validation (defaults):

- At most 2,000 files per job, 512 KiB per file and 32 MiB total per job.
- Logical relative POSIX paths: at most 12 segments and 240 characters, each
  segment at most 240 bytes. Reject empty, `.` or `..` segments, absolute
  paths, drive prefixes, `~`, backslashes, NUL/control characters, trailing
  dots/spaces, `:*?"<>|`, and Windows reserved device names.
- Content must be strict UTF-8 text without NUL bytes; any extension is
  accepted at the resource layer, while executable nodes still enforce their
  language extension rules.
- Reject symlink traversal and file/directory collisions; writes create safe
  parent directories and use temp file + fsync + rename. Draft roots are
  created lazily (for example on first write or test run).

A per-job in-process FIFO async mutex serializes resource writes/deletes,
`saveDraft`, `migrate`, `publish`, `rollback`, `remove`, `copy` and
`applyImport` (multi-job operations acquire keys in sorted order).
`publish` validates under the lock, re-reads the draft and rejects a changed
draft with 409 `job_resource_conflict`; revision snapshots/rows are written
atomically, and startup cleans leftover `.staging-*` directories and orphan
draft scopes.

## 3. Reference syntax and SDK

Two explicit scopes exist:

| Scope | Reference | Owner | Used for |
|---|---|---|---|
| Job resources | `job://<relative-path>` | The job (`job_code`) | Code, scripts, configuration and other text files belonging to one job |
| Personal resources | Unprefixed paths (`jobs/...`, `scripts/...`, `files/...`) | The acting user (existing rules) | Shared/reusable files and all legacy references |

Rules:

- `job://` is valid only in a job context (draft validation, publish, hooks
  and nodes executing for that job). A missing/foreign job context returns
  `job_asset_unavailable`. Paths after `job://` preserve the subfolder
  conventions: `job://jobs/etl.py`, `job://scripts/task.py`,
  `job://files/config.json` for other files.
- Unprefixed paths never silently switch to the job scope; they keep
  resolving through `userAssets` for personal execution or `assets` for shared
  consumers. `general.command` continues to use shared `ctx.assets` for
  relative `cwd`.
- `NodeExecutionContext` and hook contexts have an optional
  `jobAssets?: JobAssetsService` injected for the run:
  `{ jobCode, root, readOnly: true, resolve(relativePath): string }`.
  `resolve()` validates the path, rejects symlinks/escapes and missing files
  with code-bearing errors (`invalid_asset_path`, `job_asset_not_found`).
- SDK exports `JobAssetsService`, `JobAssetError` (with the job-asset error
  codes), `isJobAssetRef`, `parseJobAssetRef` and `assertSafeJobAssetPath`
  from `@epscheduler/sdk`.
- Built-in node support: `general.code` (`module_path`), `general.script`
  (`path`), `general.file_list` (`dir`) and `general.file_read` (`path`)
  accept `job://` references. `general.file_write` rejects `job://` with
  `job_resource_read_only` (at validation and runtime; a run request returns
  422 `validation_failed` with that issue) so runs cannot mutate the draft or
  published snapshot. Nodes that do not consume `jobAssets` keep their old
  behavior.
- Hooks use the same run resolver as nodes. Subjobs resolve their own job
  scope when the child runs; a parent's `jobAssets` is never inherited.
  Personal references keep existing identities: test runs use the initiator's
  files, real runs and hooks use the latest published revision publisher's
  files (`created_by`).

## 4. Lifecycle: draft, publish, rollback, copy, archive

- **Create**: a new job starts with an empty scope. Recreating a deleted job
  with the same code starts from an empty draft/resource scope; it never
  inherits the old resources.
- **Draft edits**: `PUT/DELETE /api/jobs/:code/resources` update the draft
  tree and `job_resources` under the job lock. Creates use
  `expectedSha256: null`; updates require the current lowercase SHA-256.
  `migrate` copies selected personal files into the draft (see API/CLI).
- **Validate**: `POST /api/jobs/:code/validate` checks `job://` syntax and
  existence in the draft resources, reporting `invalid_asset_path` or
  `job_resource_missing` issues (including nodes and hooks). Node-level checks
  such as `general.file_write` rejecting `job://` also surface here.
- **Publish**: under the job lock, validate, re-read the draft to confirm it
  did not change (else 409 `job_resource_conflict`), snapshot every draft
  resource into a staged directory, compute the digest, atomically rename to
  `revisions/<newRevNo>/`, then insert `job_revisions` (with
  `resources_digest`) and `job_resource_revisions` in one transaction. A
  transaction failure removes the new snapshot; missing/invalid job
  resource issues become 422 `job_resource_validation_failed`. `job.publish`
  audit includes `resourcesDigest` and resource count, never content.
- **Rollback**: restores the target revision definition and replaces the
  draft resource tree from `revisions/<targetRevNo>/` (or an empty draft
  tree for a legacy revision with no resources). The latest published
  revision and all other snapshots are unchanged. Missing snapshot data for a
  revision with resource rows is 409 `job_resource_missing`. The
  `job.rollback` audit includes the restored `resourcesDigest`.
- **Copy**: `POST /api/jobs/:code/copy` copies the current draft definition and
  all draft resources into a new job (201 `JobDetail`) with a caller-supplied
  `code` and optional `name`. The copy is disabled, has no revisions/history
  and no webhook token; it never copies revisions or runs. An existing target
  code returns 409 `job_exists`; failure cleans up the partial copy. Audit:
  `job.copy`.
- **Delete**: deleting a job still requires disabled state and no active
  runs. Before deleting the DB row, the job's draft and revision trees are
  moved to `archive/<jobCode>-<archiveId>/` with `manifest.json` (job row,
  revisions, revision resources, draft rows and the job's authorizations), and a `job_resource_archives`
  row is inserted. If deleting the job row fails, the archive is rolled back.
  Success audits `job.resource.archive` (archive id/code/relative dir) and
  `job.delete`; the archive is retained until restored (no retention policy is
  enforced).
- **Archive restore**: `GET /api/jobs/resource-archives` lists archives
  visible to the caller (owner, authorized user or admin; non-visibles are
  filtered out); `POST /api/jobs/resource-archives/:id/restore` restores the
  job, draft resources and revision snapshots (returning
  `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`).
  Restore requires the `edit` capability and visibility of the archived job.
  Non-admin archive visibility also requires a valid owner account: modern
  manifests whose job has `owner_user_id` null or a deleted account are
  admin-only. Only true pre-v5 manifests (whose `job` object has no
  `owner_user_id` property) fall back to matching the legacy `draft_json.owner`
  username. Restore re-creates the archived owner and authorizations for
  accounts that still exist; modern unowned archives remain unowned, with
  restored grants inert until a valid owner is assigned. Hidden archives return
  404 `job_resource_archive_not_found`. The restored job is always disabled,
  has no webhook token, and refuses to overwrite an existing job code (409
  `job_resource_archive_exists`). A successful restore consumes the archive
  row/directory; audit: `job.resource.restore`.

## 5. Execution semantics

| Run kind | Resource source | `resourcesFrom` | Writes to `job://` |
|---|---|---|---|
| Test run / test retry | Current job draft | `draft` | Rejected (`job_resource_read_only`) |
| Real / scheduler / webhook / retry / rerun / backfill | Latest published revision snapshot | `revision` | Rejected (`job_resource_read_only`) |

- On run creation, `runs.resources_digest` and `runs.resources_from` record the
  resolver used: `draft` for test runs/test retries, `revision` for real
  runs and their retries/reruns/backfills (the latest published revision per
  existing retry/rerun rules, not the prior run's revision), or `none` for
  legacy revisions without resources and without `job://` references.
- Real runs whose revision references `job://` but has no recorded snapshot,
  or whose snapshot is missing/corrupt, fail with 409 `job_resource_missing`
  and never fall back to the live draft or personal files.
- Rerun node reuse (`canReusePriorRun`) additionally requires equal
  `resourcesDigest`; a resource-only publish changes the digest and prevents
  reusing prior node outputs.
- `RunSummary` and `RunDetail` include `resourcesDigest` and `resourcesFrom`;
  `JobRevision` includes `resourcesDigest` (`''` for legacy revisions).
- Personal references in the same definition keep existing behavior: test
  runs read the initiator's personal files; real runs read the publisher's
  personal files. Job resource reads are bound to the job and do not depend
  on the caller's or publisher's personal scope.

## 6. HTTP API

All routes are owned by the built-in `jobs` plugin (`api:jobs`/jobs plugin
lifecycle applies), require an authenticated session and use standard CSRF
rules for cookie-authenticated writes. Static archive routes precede
`/api/jobs/:code`. Capabilities: `GET` routes use `read`; resource
`PUT`/`DELETE`, migrate, copy and archive restore use `edit`; export keeps its
existing `run` capability; import preview/apply use `edit`. Every job-scoped
route also enforces the job access rules (owner, authorized grantee or admin;
role capability still required); hidden jobs return 404. Copying creates a job
owned by the caller without the source authorizations; importing likewise
owns the new job by the importer.

| Method and path | Request / response |
|---|---|
| `GET /api/jobs/resource-archives` | 200 `{items: [{id, jobCode, archivedAt, archivedBy, relativeDir, manifest}]}`; newest archived first |
| `POST /api/jobs/resource-archives/:id/restore` | 200 `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`; job is fixed `disabled` with no webhook token; 404 `job_resource_archive_not_found`; 409 `job_resource_archive_exists` / `job_resource_missing` |
| `GET /api/jobs/:code/resources/files` | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`; flat recursive list from draft metadata, sorted by path; includes SHA-256 and no content |
| `GET /api/jobs/:code/resources?path=<path>` | 200 `{path, content, sha256, bytes, modifiedAt}`; `path` required (400 `invalid_request`); 404 `job_resource_not_found`; 400 `invalid_asset_path`; 422 `job_resource_not_text` |
| `PUT /api/jobs/:code/resources` | Body `{path, content, expectedSha256}` (`expectedSha256: null` creates only; a lowercase 64-hex SHA-256 updates only when current); 200 `{path, sha256, bytes, created}`; errors below; audits `job.resource.create` / `job.resource.update` |
| `DELETE /api/jobs/:code/resources?path=<path>` | 204; `path` required; 404 `job_resource_not_found`; audit `job.resource.delete` |
| `POST /api/jobs/:code/resources/migrate` | Body `{items: [{fromPath, toPath?, expectedSha256?}], rewriteConfig?, dryRun?}`; copies from the caller's personal scope into the job draft all-or-nothing; 200 `{dryRun, items: [{fromPath, toPath, action, sha256, bytes}], draft?, resourcesDigest}`; `action` is `create`, `update`, `unchanged`, `would_create`, `would_update` or `unchanged_dry_run`; `draft` is returned for dry runs or `rewriteConfig`; audit `job.resource.migrate` |
| `POST /api/jobs/:code/copy` | Body `{code, name?}`; 201 `JobDetail`; copies draft + draft resources into a disabled job without revisions/history/webhook token; 409 `job_exists`; audit `job.copy` |
| `GET /api/jobs/:code/export` | Default existing `{format: "yaml", yaml, definition}`; `?include=resources` returns `{format: "eps-job-bundle", version: 1, definition, resources: [{path, sha256, bytes, content}]}` (definition omits `code`); refuses missing/invalid draft `job://` refs with 409 `job_resource_missing` |
| `POST /api/transfer/import/preview` / `apply` | Accepts `{yaml}` unchanged, `{yaml, resources}`, `{bundle}`, or a direct bundle object plus optional `code` override; preview returns existing `{ok, issues, definition?, jobs?}`; apply returns 201 `JobDetail` (or `{jobs: JobDetail[]}`) and creates draft resources plus an imported revision snapshot when resources are present; never overwrites an existing job (409 `conflict`); `apply: false` on the apply route behaves as preview |

Migrate details: `toPath` defaults to `fromPath`; an existing target with the
same checksum is `unchanged` (`unchanged_dry_run` for dry runs); overwriting
different content requires the item's `expectedSha256` to equal the current
target SHA-256, otherwise 409 `job_resource_conflict`. Dry runs never write
files or the draft; apply copies files (with rollback for partial failure)
and, when `rewriteConfig` is true, rewrites matching unprefixed
`module_path`/`path` values in draft node/hook configs to `job://<toPath>`.
The source personal files are never deleted or modified. `draft` is present
in the response when `dryRun` or `rewriteConfig` is set.

Error codes: `invalid_asset_path` (400), `invalid_request` (400 for malformed
bodies/queries/SHA values), `job_resource_not_found` (404),
`job_resource_conflict` (409), `job_resource_too_large` and
`job_resource_quota_exceeded` (413), `job_resource_not_text` (422),
`job_resource_validation_failed` (422 on validation/publish),
`job_resource_missing` (409 for missing run/export/archive data),
`job_asset_not_found`, `job_asset_unavailable` and `job_resource_read_only`
(runtime/issue codes), `job_resource_archive_not_found` (404),
`job_resource_archive_exists` (409), `job_exists` (409 on copy). Missing job
resources on validate/publish surface as `job_resource_missing` /
`invalid_asset_path` issues and a 422 `job_resource_validation_failed`
response; `job_resources_unavailable` (500) indicates the host service was
not configured.

Audit actions (details contain paths, hashes, counts and identifiers, never
content): `job.resource.create`, `job.resource.update`,
`job.resource.delete`, `job.resource.migrate`, `job.copy`,
`job.resource.archive`, `job.resource.restore`; `job.publish` includes
`resourcesDigest`/resource count and `job.rollback` includes the restored
`resourcesDigest`.

## 7. Web and CLI

**File manager (`/files`)**: two top-level scopes, **作业资源** and **我的共享**.
作业资源 lists jobs (display name, code, resource count) and enters a job to
browse its directory tree derived from logical paths (any nested directories,
directories before files); within a job, any safe text extension can be
uploaded (fixed path under the entered directory, UTF-8 without NUL, ≤512 KiB)
and fixed-path edited/deleted, with write actions visible only to roles with
`edit` (other roles browse; the server still rejects unauthorized writes).
我的共享 keeps the existing personal directory-tree browsing/upload/edit/delete
behavior and personal limits. Summary/hint copy distinguishes personal
("仅你自己可见", files saved under `files/`) from job scope ("作业资源随作业发布
并固定", uploads saved in the current job directory). See
[`apps/web/DESIGN.md`](../apps/web/DESIGN.md) for the full UI/testid contract.

**Job editor (`NodeAssetSection`)**: for `general.code` / `general.script`,
upload, the existing-file picker and online editing default to the current
job scope, writing `job://jobs/<basename>` (code) or `job://scripts/<basename>`
(script). Users can switch to 我的共享 to pick/write unprefixed personal
files. Legacy unprefixed references show a compatibility badge and explicit
migration (preview → confirm rewrite); migration is never automatic. The
asset editor accepts both `job://` and personal references with copy
explaining draft vs published-snapshot semantics for job resources, while
personal files keep immediate-effect behavior. See
[`apps/web/DESIGN.md`](../apps/web/DESIGN.md).

**CLI** (`eps job resource ...`, deterministic JSON; `--job`/`--path` etc. as
shown):

- `list --job <code>` — `GET /api/jobs/:code/resources/files`.
- `get --job <code> --path <path>` — read JSON including content and SHA-256;
  not-found hints to `list`.
- `put --job <code> --path <path> (--file <path> | --content <text>)
  [--create | --sha <sha256>]` — exactly one content source; `--create` and
  `--sha` are mutually exclusive; omitting both sends `expectedSha256: null`
  (create only), while `--sha` authorizes an optimistic update. Conflict
  errors include status/code and a next-step hint without echoing content.
- `delete --job <code> --path <path> -y|--yes` — requires `--yes`; 204.
- `migrate --job <code> --from <path> [--to <path>] [--rewrite-config]
  [--dry-run]` — one item per invocation (repeat the command for more).
- `export --job <code> [--out <file>]` — calls
  `GET /api/jobs/:code/export?include=resources`; prints the bundle JSON, or
  writes pretty JSON to `--out` and prints a deterministic summary.
- `import --file <bundle.json> --code <new-code> [--preview | --apply]` —
  defaults to preview (no mutation); `--preview`/`--apply` are mutually
  exclusive; `--apply` creates the job with `{bundle, code, apply: true}`;
  validates local bundle format `eps-job-bundle`/version 1/definition/resources
  before calling the server.
- `archive list [--job <code>]` — lists archives (optional client-side job
  filter); `archive restore <id>` — restores a global archive id and reports
  code-exists guidance on 409.

Existing `eps job` commands remain unchanged.

## 8. Migration, backup and compatibility

- Upgrade adds migration v4 (job resources) and migration v5 (job ownership/authorizations) and `EPS_JOB_RESOURCES_DIR`; no existing personal
  files or DB rows are rewritten. Existing published revisions have
  `resources_digest = ''`; existing runs have `resources_from = 'none'`.
- Back up and deploy `EPS_JOB_RESOURCES_DIR` together with `EPS_DATA_DIR`; it
  lives under the git-ignored data directory and must never be committed.
- Existing unprefixed references behave exactly as before; old revisions with
  no resources and no `job://` references keep working with `resourcesFrom:
  "none"`. A revision that references `job://` without a snapshot fails
  closed (`job_resource_missing`).
- Personal-to-job migration is explicit per job via the migrate API/Web/CLI:
  dry-run/preview first, then apply; personal files remain as the source of
  truth and are not deleted. No automatic migration or rename is performed.
- Rollback restores the target revision's draft resources and keeps all
  published revisions intact; rollback of a legacy revision clears draft
  resources because that snapshot had none.

## 9. Security and failure handling

- Job resource reads follow job read permission; writes require job edit
  permission and are audited. The job scope is based on job ownership/authorization
  plus job capability, not personal ownership; admins bypass the owner/authorization
  check, job resources remain reachable only through job-scoped routes, and personal
  isolation is not a sandbox against trusted plugin/server code.
- Path traversal, symlink escapes, file/directory collisions, duplicate
  paths, quota overflow and concurrent draft changes fail closed; publish
  re-checks the draft under the job lock and removes failed snapshots.
- Published snapshots are read-only to nodes; `general.file_write` rejects
  `job://` with `job_resource_read_only`. Real runs with a missing or corrupt
  snapshot fail with `job_resource_missing` and never fall back to the live
  draft or personal files.
- Archive/restore preserves resource snapshots and revisions; restored jobs
  are disabled and never regain a webhook token. Restoring over an existing
  code is refused.
- Never store secrets in job resources; audit records and logs include paths,
  hashes and counts, never file content.

## 10. Tests and references

Contract coverage lives in `tests/contract/job-resources.test.ts` (CRUD,
validation, RBAC/audit, publish/test/real snapshots, resource-digest reuse,
rollback/copy/export/import/archive/restore, migrate and node scope, per-job
async mutex, `job://` end-to-end for code/script/file_list/hook/subjob).
`apps/cli/tests/jobResources.test.ts` covers the CLI commands and
`apps/web/tests/jobResources.test.ts` covers Web resource helpers, mock CRUD,
migration and bundle validation. E2E `files-manager.spec.ts`,
`asset-editor.spec.ts` and `asset-upload.spec.ts` cover the Web job-resource
flows. See [tests/README.md](../tests/README.md) for counts and commands.

Related documents: [architecture.md](architecture.md),
[api-contract.md](api-contract.md), [plugin-spec.md](plugin-spec.md),
[migration.md](migration.md), [SECURITY.md](../SECURITY.md) and
[`apps/web/DESIGN.md`](../apps/web/DESIGN.md).
