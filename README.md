# EPScheduler

English | [简体中文](README.zh-CN.md)

A plugin-first visual DAG scheduler built on [Cordis](https://github.com/cordiverse/cordis).

EPScheduler is a scheduler for humans and agents. Teams draw workflows on a
canvas, configure typed nodes from their JSON Schema, run them in a safe test
channel, publish immutable revisions and schedule or trigger them through a
REST API, CLI or webhooks.

> **Status:** version 1.0.0 release candidate. See
> [docs/plugin-spec.md](docs/plugin-spec.md) for the extension contract,
> [docs/architecture.md](docs/architecture.md) for the runtime design,
> [docs/api-contract.md](docs/api-contract.md) for the HTTP API and
> [SECURITY.md](SECURITY.md) for the trust model.

## Why "everything is a plugin"

EPScheduler keeps a minimal kernel: SQLite storage, events, audit,
authentication and sessions, the extension runtime, the plugin manager, and the
HTTP, Web and CLI shells. Business capabilities ship as twelve built-in Cordis
plugins: general (the `general.*` nodes), nodes (node registry), assets (code
assets), jobs (jobs, revisions, import/export and webhooks), runs (runs, logs,
reruns), backfill (batch runs), alerts (provider-based alert aggregation),
scheduler (scheduling; self-starts on enable), catalog (node catalog and
runtime environments), plugins (control-plane metadata), settings (the
settings shell) and admin (users and audit queries only). Built-in enable/disable state for disableable plugins is persisted in
the dedicated `builtin_plugin_state` table (migration v2), and dependencies are
declared with `requires`. The composition root in `apps/server` only wires the
kernel and these built-in plugins. This repository contains only EPScheduler's
own source and the built-in plugin packages under `plugins/*`: `plugins/general`,
`plugins/nodes`, `plugins/assets`, `plugins/jobs`, `plugins/runs`,
`plugins/backfill`, `plugins/alerts`, `plugins/scheduler`, `plugins/catalog` and
`plugins/admin` (`@epscheduler/plugin-*`; `general` is the default-loaded generic
node pack and the other nine are private built-in implementations imported by
the server). `plugins` and `settings` remain metadata-only built-in entries
without package directories, and the server registers twelve built-ins in total
(eleven from the built-in manifest plus the dynamically loaded general pack).
External plugins are not part of this repository: their source lives in
separate repositories (for example the sibling `EPScheduler_feishu` repository), and runtime installation copies live under
`<EPS_DATA_DIR>/plugins/` (default `data/plugins/`, which is git-ignored and
never committed). `plugins/` contains only these built-in packages — there is no
`plugins/builtin/` or `plugins/external/` subdirectory. Built-in implementation
packages are not installable plugin bundles and do not allow external takeover
of built-in host routes or compiled pages. `@epscheduler/core` keeps only base
service implementations and `feature-shared`; `packages/` contains only `core`,
`sdk` and `plugin-tooling` (the authoring/CLI package formerly named
`plugin-kit`; external plugin development should depend on
`@epscheduler/plugin-tooling`; the `eps-plugin-check`/`eps-plugin-pack` CLI
names are unchanged). `discoverPluginPackages` in `@epscheduler/plugin-tooling`
scans the root package and `plugins/*`, and keeps legacy `packages/*` discovery
compatibility (used by the legacy multi-plugin example layout).
`pnpm-workspace.yaml` includes `plugins/*`. `apps/server`'s `build:deps` builds
`plugin-tooling`, `plugins/general` and the nine built-in implementation
packages (nodes, assets, jobs, runs, backfill, alerts, scheduler, catalog,
admin); deployments must copy the built `@epscheduler/plugin-*` packages' `dist`
outputs into `node_modules` by package name alongside the server/core/sdk
outputs.

Installing a plugin gives it the server account's full privileges; a Cordis
fiber is a lifecycle boundary, not a sandbox. Read [SECURITY.md](SECURITY.md)
before installing third-party code.

## Quick start

Requirements: Node.js 24+ and pnpm 11+.

```bash
pnpm install
pnpm build
pnpm --filter @epscheduler/server start
```

Open <http://127.0.0.1:9434>. On a fresh data directory the local development
administrator is `admin` / `admin123` and a warning is printed. Set
`EPS_ADMIN_USERNAME` and `EPS_ADMIN_PASSWORD` before exposing the service to
any network.

For development with automatic rebuilds:

```bash
# terminal 1: server (builds SDK, core, plugin-tooling, general and the nine built-in implementation packages, then runs with tsx)
pnpm --filter @epscheduler/server dev

# terminal 2: Vite dev server on http://127.0.0.1:5173 (proxies /api)
pnpm --filter @epscheduler/web dev
```

`pnpm build` builds all workspace packages, including the web console in
`apps/web/dist`. When that directory exists the server serves it and applies
SPA fallback for non-API paths.

In the job editor's node inspector, the built-in `general.code` and
`general.script` nodes hide the raw `module_path`/`path` input and show a
代码文件 / 脚本文件 section with the current filename and logical path (or an
empty state) in the current user's personal file scope. Users who can edit
the job can use **上传文件**, **选择已有文件** or **在线编辑** (and follow
**管理我的文件** to `/files`): local uploads must match the node language's
extension, be valid UTF-8 text without NUL and at most 512 KiB, and are stored
as `jobs/<basename>` (code) or `scripts/<basename>` (script); a same-name
upload requires an explicit overwrite confirmation (Cancel/Esc changes
nothing and confirmation uses the current digest), and the picker lists only
the user's own files via `GET /api/assets/code/files`. Read-only roles in the
job editor see only the current file/empty state and no actions.
`general.code` requires an entry function and runs only that function;
`general.script` runs the whole file.

The **文件管理** page (`/files`, navigation order 35, all authenticated roles)
belongs to the built-in `assets` plugin through `web:files` (requiring
`api:assets`). It lists only the user's own files and browses them as a
directory tree automatically derived from their logical paths (for example
`jobs/a.py`, `jobs/sub/b.js`, `scripts/c.ts`, `files/x.py`): the root shows
only top-level directories plus any root-level files without `/`; entering a
directory shows only its direct subdirectories and direct files, with nested
levels up to 12 path segments and no recursive flattening. Directories come
before files (directories sorted by name ascending; files by file name
ascending). Each directory row shows a folder icon, name button, full path,
type 文件夹, recursive `N 个文件` count and subtree latest modified time, and
opens via the folder name or 进入 action. Breadcrumbs (`files-breadcrumb`) from
根目录 (`files-breadcrumb-root`) through each cumulative level
(`files-breadcrumb-{slug}`) navigate to ancestors or root. The summary reads
`当前目录：X 个文件夹，Y 个文件 · 仅你自己可见`, and the hint reads `上传的文件保存在 files/ 目录。`.
Search is scoped to the current directory's direct subdirectories and direct
files (placeholder `搜索当前目录`; switching directories clears it; root search
does not match deeper files), and no matches show `没有找到匹配的文件或目录`.
Empty root keeps `files-empty`/`files-empty-upload`; an empty non-root
directory shows `files-dir-empty`/`files-dir-empty-upload` with breadcrumbs
still usable. Loading/error/retry and file-row/edit/delete testids, column
layout and all permission/isolation/API rules are unchanged. Every role
including viewer and operator can upload to `files/<basename>` with the same
size/UTF-8/no-NUL and overwrite-confirmation rules, edit a file at its fixed
path, and delete after a confirmation warning that jobs using it may fail on
their next run while historical runs are unaffected. Successful upload or
overwrite confirmation enters the `files` directory and clears the search
query regardless of the current directory (uploads always save to
`files/<basename>`); upload failure, overwrite cancel, edit save and delete
keep the current directory. Toolbar refresh keeps the current directory while
a full page reload returns to root (directory state is local, not
URL-synchronized); deleting the last item in a directory stays in that
virtual directory showing `files-dir-empty` with breadcrumbs to ancestors/root. `/api/assets/code` supports `GET`/`PUT`/
`DELETE` and `GET /api/assets/code/files` for the caller's own files with the
`read` capability (`GET /api/assets/code/files` remains a flat recursive list
of all the user's personal file metadata; directory grouping is Web-page
behavior only) (anonymous 401, cookie writes need CSRF, cross-user access
returns 404 without leaking or modifying data, even for admins); there is no
separate upload endpoint, successful DELETE audits `asset.delete`, and
`web:files`/`api:assets`/the assets plugin gate both the page and APIs. Test
runs and retries use the initiating user's files; real runs and retries
(manual, scheduler, webhook, retry-failed) and hooks use the latest published
revision's publisher (`created_by`), regardless of trigger.
`general.code`/`general.script` resolve via `ctx.userAssets ?? ctx.assets`
without falling back to shared/legacy files when `userAssets` is provided; a
deleted/unavailable publisher fails safely with `asset_owner_unavailable`.
Other nodes (for example `general.command` cwd) keep the shared legacy root.
At startup after admin seeding, legacy base-root files are copied once
(no overwrite) into eligible existing users (admin/editor or revision
publishers) with marker `.legacy-assets-migrated-v1`; legacy files remain on
disk but personal APIs never serve them; this legacy-copy step adds no
database migration. Files are read at run time, so saves immediately affect
later runs (including published jobs); online editing keeps SHA-256 conflict
protection. See
[docs/api-contract.md](docs/api-contract.md#online-code-editing) for the API,
storage, migration and limits.

## Job ownership and access control

Each job has a real-account owner (`jobs.owner_user_id`, returned as
`owner`/`ownerUserId`) plus an explicit authorization list
(`job_authorizations`, returned as `JobDetail.authorizations`); the draft no
longer contains an `owner` field. Only the owner, authorized users and admins
can see a job and its related data (detail, revisions, resources, runs, logs,
backfills, alerts, events and statistics counts); other jobs are filtered out
or return 404. Visibility requires a valid owner account: a job with no valid
owner (unmatched legacy owner or a deleted owner) is admin-only, and other
users' authorization rows are retained but inert until a valid owner is
assigned. After visibility passes, editing still requires the `edit` role
capability and running/stopping/retrying/rerunning/backfill still require
`run`; authorization never elevates a role. Only the owner or an admin can
change the owner or authorization list (`PUT /api/jobs/:code/access`), and the
owner can do so even when their role cannot edit or run; access changes and
other job writes re-check visibility/ownership inside the per-job lock, and
access changes do not recompute schedules. Admins bypass all job-access checks
and may still appear in the authorization list without changing their effective
permissions. Scheduler, webhook and hook triggers do not check ownership, so
automatic runs continue even if the owner is deactivated or deleted. Creating,
copying or importing a job makes the acting user its owner; legacy jobs are
backfilled once by matching the old free-text owner to a username, and
unmatched jobs (and deleted owners) stay admin-only until an administrator
assigns an owner. SQLite migration v5 adds `jobs.owner_user_id` and
`job_authorizations` (altering the table and backfilling legacy owners in one
transaction); archive manifests record the owner and authorizations and
restore preserves them when those accounts exist, while only true pre-v5
manifests (job object without `owner_user_id`) fall back to matching the old
owner text and modern unowned archives remain unowned (restored grants stay
inert until an owner is assigned). The Web job editor shows an **访问权限**
section where the owner/admin can pick the owner and authorized users
(read-only for everyone else). See
[docs/api-contract.md](docs/api-contract.md#job-access-control) for the full
endpoint contract and error codes.

## Job-scoped resources

Each job has its own text resource scope addressed by the immutable job code,
alongside the personal shared files described above. The resource root is
`EPS_JOB_RESOURCES_DIR` (default `<dataDir>/job-resources`, git-ignored);
SQLite migration v4 adds `job_resources`, `job_resource_revisions`,
`job_resource_archives`, `job_revisions.resources_digest` and
`runs.resources_digest`/`runs.resources_from`; migration v5 adds
`jobs.owner_user_id` and `job_authorizations`.

Node and hook configurations can reference job files with
`job://<relative-path>` (for example `job://jobs/etl.py`,
`job://scripts/task.py`, `job://files/config.json`); unprefixed paths keep
meaning personal shared files. `general.code`, `general.script`,
`general.file_list` and `general.file_read` accept `job://`;
`general.file_write` rejects it with `job_resource_read_only`, and
`general.command` keeps shared `ctx.assets` for `cwd`. Test runs (including
test retries) read the draft tree; real runs, scheduler/webhook triggers,
retries, reruns and backfill read the latest published revision snapshot
(`resourcesFrom` is `draft`, `revision`, or `none` for legacy revisions); a
missing/corrupt snapshot fails with 409 `job_resource_missing` and never falls
back to the draft or personal files. Job resources are text-only: up to 2,000
files, 512 KiB per file, 32 MiB per job, 12 path segments, 240 characters,
strict UTF-8 without NUL, and no symlink traversal or unsafe Windows names;
per-job async mutexes serialize resource edits, draft saves, publish,
rollback, delete, copy, migrate and import. Each snapshot digest covers
sorted `<path>\0<sha256>\n` lines and participates in rerun node reuse.

Publishing validates `job://` references, snapshots the draft atomically, and
records revision/resource rows in one transaction (failures clean up staging);
missing/invalid references return 422 `job_resource_validation_failed`.
Rollback restores the selected revision's definition and draft resources
while leaving the latest revision unchanged. Deleting a disabled job without
active runs first writes an archive (`archive/<jobCode>-<archiveId>/` plus
manifest); restore creates a disabled job without a webhook token and refuses
an existing code. Copy duplicates the draft definition and draft resources
into a new disabled job without revisions, history or webhook token. Export
stays YAML by default; `?include=resources` returns an
`eps-job-bundle` (`format`, `version: 1`, `definition` without `code`,
`resources` entries with `path`, `sha256`, `bytes`, `content`). Import
preview/apply accepts YAML, `{yaml, resources}`, `{bundle}` or a direct bundle
plus a `code` override, creates draft resources and an imported revision-1
snapshot, and never overwrites an existing job. `POST
/api/jobs/:code/resources/migrate` copies selected personal files into the job
draft (dry-run/apply, optional `rewriteConfig` to `job://`), never deleting
the personal source files. See [docs/job-resources.md](docs/job-resources.md)
for the complete API, error codes, audit actions and limits.

In the Web console, `/files` exposes two roots, **作业资源** and **我的共享**:
作业资源 lists jobs and lets editor/admin browse each job's directory tree and
upload/edit/delete any safe UTF-8 text file; viewers/operators can browse but
do not see write actions. The job editor's code/script file section defaults
to the job scope (`job://jobs/<basename>` or `job://scripts/<basename>`),
allows switching to personal shared files, marks legacy unprefixed refs, and
offers migration preview/confirmation. CLI support: `eps job resource
list|get|put|delete|migrate|export|import` and `archive list|restore` (with
`--job`, `--path`, optimistic `--create`/`--sha`, `--dry-run`, export `--out`,
default-preview import with `--apply`, and archive restore by global id).
See [apps/web/DESIGN.md](apps/web/DESIGN.md) for UI/testid details.

The job editor's job settings include a **作业变量** row editor for
`JobDraft.variableDefs`: each row declares a key (`^[A-Za-z_][A-Za-z0-9_]*$`,
no duplicate, no built-in/reserved/node-key conflict), type
(`string|number|boolean|json`), an optional default value, required, secretRef
and description. Ordinary values remain in `defaultParams`; declarations may
have no default, and old drafts/revisions without `variableDefs` normalize to
`[]` (not dirty, no database migration; YAML export/import preserves the
field). Legacy `defaultParams` entries without definitions are shown as
inferred rows and kept unchanged until edited. References keep
`${params.key}` and `${key}`; declared keys count as defined even without a
default, while undeclared references fail with `unknown_variable`.
`validate`/`publish` report `invalid_variable_*`, `duplicate_variable_key`,
`reserved_variable_key`, `missing_variable_secret_ref` and
`secret_variable_default_not_allowed` (publish returns 422
`validation_failed`).

Real credentials use **`secretRef`**: a server secret name resolved through
`ctx.secrets`. Secret resolution precedence is in-memory overrides
(`ctx.secrets.set`) > registered `SecretProvider`s in registration order
(`registerProvider({id, label?, get})`; duplicate ids 409
`secret_provider_conflict`) > `EPS_SECRET_<NORMALIZED_NAME>` environment
variables; a provider returning a string wins, `undefined` falls through, and
a throwing provider is skipped. Nodes and hooks receive only a frozen read-only
`SecretReader` (`get`/`has`/`require`), never `set`/`delete`/provider
registration. It implies
`secret: true`, is required whenever `secret: true` is set, is limited to
`type: "string"`, cannot be given a plaintext default, and cannot be
overridden at runtime. `runs.params_json` stores only the `secret://<ref>`
marker; execution, hooks and templates resolve the value in memory, and the
resolved value never enters drafts, revisions, YAML, audit or logs. Start,
retry-failed and node rerun validate merged params against the effective
definition and return 422 `variable_validation_failed` with
`details.variables: [{key, reason}]`, where reason is `missing`,
`invalid_type`, `override_not_allowed` or `secret_unavailable`, before
creating a run or audit. Read surfaces (`RunDetail`/`getRun` params,
`run.updated` SSE params, node logs/`getNodeLog` and log SSE lines,
`run.start` audit params, backfill responses) mask secret values as `'***'`
and scrub resolved strings from log text. Node `output` is not automatically
masked and ordinary non-secret `defaultParams` remain plaintext in
drafts/revisions/YAML — never store real credentials as plaintext defaults or
put secrets in outputs. The variable picker lists all declared variables
(including declarations without defaults) with type/required/secret/description
markers (secretRef shows only the reference name). The run dialog still edits
runtime params as JSON (本次运行参数（高级）); secretRef variables are injected
by the server, never displayed and rejected as same-named override keys, while
legacy secret values remain masked as `***` (unchanged `***` omitted on
submit). See [docs/api-contract.md](docs/api-contract.md#job-variables).

**Trigger providers and run filters.** The root `ctx.triggers` service
(`triggersPlugin`, not a disableable built-in) exposes `registerProvider({id,
label?, description?, start?, stop?})` and `list()`. Invalid definitions return
400 `invalid_request`; duplicate ids return 409 `trigger_provider_conflict`; the
disposer is idempotent and stops the provider. Providers start on mount (or
immediately when registered while started), stop in reverse registration order
on shutdown with failures logged/tolerated, and launch runs through
`ctx.runner.startRun({triggerType: "plugin", ...})`. There is no
`/api/triggers` HTTP endpoint. `GET /api/runs` accepts single-value `status`
and `triggerType` filters (snake_case alias `trigger_type`; invalid/comma/
repeated values return 400 `invalid_request`); `triggerType: "plugin"` is a
valid value, and the SDK `listRuns` also accepts a `status` array. The Web
**运行历史** list exposes status and trigger-type filters synchronized with URL
query params (filter change resets to page 1; the Web client reads the
`trigger_type` query alias and normalizes it to `triggerType`), alongside the
existing rootOnly toggle and auto-refresh. The `plugin` trigger is labeled
"插件触发".

The **运行历史** run detail page supports rerunning from a node
(`POST /api/runs/:jobCode/:runSeq/rerun`, `triggerType: "rerun"` with
`rerunOf: {jobCode, runSeq, nodeKey, scope}`): by default the node and all its
downstream nodes run again, or only the selected node (downstream nodes are
then reused with a stale-reuse warning). Optional parameter overrides merge on
top of the previous run's parameters, and other terminal nodes are reused
(`NodeRun.reused`/`reusedFromRunSeq`, shown as `复用自 #N`) only when the
definition, plugin pins and hostVersion match; an override that affects a
referenced param of a would-be-reused node forces the whole graph fresh.
Retry-failed remains `triggerType: "retry"` with `rerunOf: null`. The page
lists only explicitly declared `output.artifacts` entries (`NodeArtifact`:
name/url/kind?/description?/rerun?:{nodeKey,params?}); only http/https URLs are
shown, invalid entries and duplicate URLs are skipped, and there is no
fallback guessing of `report_url`/`portal_report_url`/`url` or hardcoded
`force_resend`. There is no core artifact file store.

**Extension slots, page roles and Web protocol.** Plugins may register slots
with `ctx.extensions.registerSlot(owner, {id, slot, title?, pageId?, roles?,
description?})` for `run.detail.actions`, `run.artifact.renderer` or
`job.settings.sections`; `GET /api/ext/slots` returns role-gated
`PluginSlotInfo` items (authenticated `read`; anonymous 401; four roles 200),
sorted by kind then display/plugin/id. Slots are hidden when the owner is
inactive, the referenced page/component is missing or disabled, or page/slot
role allowlists exclude the caller (empty = all authenticated roles; non-empty
is strict and admin has no bypass). Invalid contributions return 422
`plugin.extension_invalid`; duplicate slot ids 409 `plugin.extension_conflict`;
slots are removed with the owner, referenced page removal or disposer.
External Web pages also accept `roles: Role[]`; `GET /api/ext/ui` and
`GET /api/ext/pages` filter server-side by role, and the Web shell hides
navigation, rejects direct `/ext/<pluginId>/<pageId>` with a no-permission view
without an iframe, excludes the page from landing fallback, and re-checks after
role/plugin changes.

External slots mount same-origin in an iframe at
`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`; on load the host
posts `eps:slot:context` (`slot`, `pluginId`, `jobCode`, `runSeq`, optional
`context`) with target origin `window.location.origin`. The iframe may post
`eps:slot:action` with optional matching `slot`/`pluginId`/`pageId` and action
`rerun-node` (`{nodeKey, params?}`), `open-url` (`{url}` http/https only) or
`navigate` (`{path}` safe internal path only). The host accepts messages only
from the same origin and the exact iframe `contentWindow`; unknown/mismatched/
invalid messages are ignored. Built-in React contributions (`artifact-card`,
`node-rerun-actions`) share the same slot kinds; the run detail page mounts
`run.detail.actions` and `run.artifact.renderer`, while
`job.settings.sections` is validated/listed/role-gated with protocol
definitions but has no host mount yet. Web DTOs in `apps/web/src/api/types.ts`
are type-only imports from the SDK `contract`, `extensions` and `services`
modules (no runtime SDK import; the web client's `RunListQuery` stays in
`apps/web/src/api/client.ts`), and the Vite mock reuses shared pure helpers for
job variables, backfill, extension pages/slots and format guards.

The **批量运行** (Batch runs) page (`/batch-runs`, navigation order 22, owned
by the disableable `backfill` built-in plugin, components `web:batch-runs` and
`api:backfill`; legacy `/backfill` redirects to `/batch-runs`, preserving
query string and hash) plans and runs batch runs: choose a job, dates (range or
list), slots (`HH:MM`), custom params and `skipExisting` (default on), preview
the plan (pending/skipped/invalid with reasons) and start/cancel; records and
progress are shown newest first. Each item runs as a real run with
`triggerType: "backfill"` and receives `params.batch = {date, dateCompact,
slot, slotCompact, runTs}` (legacy top-level `date`/`run_hhmm`/etc. are no
longer injected); custom params still support `{{date}}`, `{{date_compact}}`,
`{{slot}}`, `{{slot_compact}}` and `{{run_ts}}` placeholders. `skipExisting`
only matches successful real runs with `trigger_type IN ('cron','backfill')`,
prefers `params.batch`, then falls back to `createdAt` in the job timezone;
legacy top-level params and deploy/send_card fields are ignored. Batch-run
records/items are persisted in SQLite (`backfill_records`/`backfill_items`,
created idempotently without a new migration version; masked params only);
`GET /api/backfills` returns the latest 50 newest-first while older records
remain queryable by id; restart recovery marks interrupted `running` batches
`failed` (`pending` items `cancelled`) without auto-resume, and terminal
batches emit `backfill.finish` + `backfill.complete`/`backfill.failed`
(explicit cancel adds `backfill.cancel`). Pending items run serially; plugin
unload/shutdown cancels loops and rejects new batches with 503
`backfill_unavailable`. API paths remain
`/api/backfills*`, the trigger type `"backfill"`, and `ctx.backfill`/audit
names are unchanged. See [docs/api-contract.md](docs/api-contract.md#batch-runs).

The **告警中心** page (`/alerts`, navigation order 24, owned by the
disableable `alerts` built-in plugin; components `web:alerts`/`api:alerts`)
reads the provider-based alert service: the default `watchdogFile` provider
uses `<dataDir>/../watchdog/state.json` (override `EPS_WATCHDOG_STATE_FILE`),
shows active/history alerts (or an unavailable state), freshness
`lastTickAt`/`stale` and source metadata, links alerts to runs where
available, and lets an operator acknowledge an alert (audited `alert.ack`,
atomic `acks.json` write or provider `ack()`). The alert `kind` and extra
fields pass through unchanged; the Web maps `slot`/`drift`/`api` and legacy
kinds to labels and shows unknown kinds as-is. The stale threshold defaults to
180 s (`EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` /
`EPS_ALERTS_STALE_MS` override). Plugins may register additional providers
through `ctx.alerts.registerProvider()`; `GET /api/alerts?provider=<id>` queries
one source. While visible, the page silently auto-refreshes every 15 seconds (pauses when hidden, resumes when visible, cleans up on unmount), skips auto refresh while an ack is in flight, keeps manual refresh and shows the last refresh time. See [docs/api-contract.md](docs/api-contract.md#alerts).

## CLI

Build first, then run the `eps` client:

```bash
pnpm build
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 login \
  --username admin --password admin123

node apps/cli/bin/eps.js --server http://127.0.0.1:9434 health
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 job list
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 nodetypes
```

Login stores the access token in `~/.eps/config.json` (mode 0600). CLI calls
also accept `EPS_SERVER` and `EPS_TOKEN` environment variables, or
`--server`/`--token` flags. Use `eps <command> --help` for job, run and plugin
operations. `eps serve` starts a server process when a single binary is
convenient.

The CLI kernel provides `serve`, `login`, `health`, the global
`--server`/`--token` options and the `ext` host. Built-in CLI plugin modules
contribute the `job` group (`jobs`), `run` group (`runs`), `nodetypes` command
(`catalog`), and `plugin` group (`plugins`, the control plane). Server plugins
can expose CLI commands through the extension runtime; list them with
`eps ext list` and run them with `eps ext <pluginId> <command> [args...]`.
Those built-in modules expose English metadata display names `Jobs`, `Runs`,
`Catalog` and `Plugins`.

The CLI is agent-oriented: help text is concise imperative English with types,
defaults, environment variables and constraints; structured results use
deterministic JSON (`eps ext` prints plain string results raw unless `--json`
is given); failures preserve the HTTP status, stable error code and server message
and add actionable hints where possible (for 401, the login command; for
network failures, check `--server`/`EPS_SERVER` and that the server is
running). Command names, API endpoints and JSON shapes are unchanged.

## Plugins

- Publish a package as a GitHub Release with `eps-plugins.json`,
  built tarballs and SHA-256 checksums as defined in
  [docs/plugin-spec.md](docs/plugin-spec.md).
- Resolve a repository first, then install one selected package with the
  confirmed commit and digest:

```bash
eps plugin resolve https://github.com/acme/eps-plugins
eps plugin install https://github.com/acme/eps-plugins \
  --package @acme/eps-plugin-warehouse --ref v1.2.0 \
  --commit <40-char commit> --sha256 <64-char sha256> --yes
```

- One repository may contain several packages for one family. Installation
  always selects one package and never installs the whole repository.
- For hosts without GitHub egress, create an offline bundle on a connected
  machine and install it on the target:

```bash
eps plugin fetch https://github.com/acme/eps-plugins --ref v1.2.0 --out ./bundle
eps plugin resolve-bundle ./bundle
eps plugin install-bundle ./bundle --package @acme/eps-plugin-warehouse \
  --commit <commit> --sha256 <sha256> --yes
```

In the web console, **插件 → 安装插件** also accepts a local offline bundle
file (`.zip`, `.tgz` or `.tar.gz`, up to 64 MiB). The file must contain
`eps-plugins.json` and the plugin tarballs it lists, at the archive root or in
one top-level folder. Select the archive, resolve it, choose one package and
confirm the source, version, checksum and capabilities before installation.

### Build and deploy a plugin release

`scripts/release-plugin.mjs` is a dependency-free Node.js script (run it
directly with `node`; no package install or `packages/plugin-tooling` build is
required) that validates and packs one plugin package and can deploy the
offline bundle to an already-running server:

```bash
# validate, check git cleanliness and print the digest without writing files
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --check-only

# write eps-plugins.json + the deterministic tarball
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo

# install and activate on a running server (the server must be able to read --out)
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo \
  --deploy --server https://eps.example.com --token-file /secure/eps-token --activate
```

- By default the release fails when the package directory or the script itself
  has dirty, staged or untracked files in git; unrelated worktree changes do
  not block it. Generated output inside the package is excluded, and
  `--allow-dirty` skips the check explicitly.
- Validation covers `name`, `version`, `type: "module"`, `main` and `exports`
  (targets must exist and be packed), `engines.epscheduler` (checked against
  `--engine` or `$EPS_VERSION` when set), `epscheduler.apiVersion` (must be
  `1`), non-empty `displayName`, non-empty unique valid `nodes`, forbidden
  install-time lifecycle scripts and runtime dependencies, and `README.md`
  plus optional `README.zh-CN.md` version references. `files` is an allowlist
  of files or directories (for example `dist`, `src`, `web`, `files`);
  `package.json` and root README/LICENSE/CHANGELOG files are always included.
  Symlinks are refused.
- The tarball is deterministic: `package/` ustar entries sorted by path,
  `mtime=0`, `uid=gid=0`, normalized modes and gzip header. `eps-plugins.json`
  contains `format: 1`, `release`, the 40-character git `commit`, and one
  plugin entry with the manifest metadata, tarball name, SHA-256, engines,
  API version, permissions and node catalog. `--check-only` runs every check
  and computes the same digest without creating files.
- `--deploy` posts to `/api/plugins/resolve-bundle` and verifies the returned
  commit, release, version, SHA-256 and node catalog against the local bundle,
  then calls `install-bundle` with `confirm: true` and
  `expected: { commit, sha256 }`. With `--activate` it activates the target
  version through `POST /api/plugins/rollback` (skipped when already active),
  then checks `GET /api/plugins` for `activeVersion`, `enabled`, `status:
  "active"` and the exact manifest node catalog; without `--activate` it only
  installs and verifies `installedVersions`. Any failure after install
  attempts to restore the previous active version (or deactivate a first-time
  activation) and reports the rollback result. The bearer token is read from
  `--token-file` and is never printed, including in error output. Because the
  server resolves the bundle path itself, `--out` must be readable by the
  server process. The script never restarts the server and never deploys by
  itself to a real environment.

The external Feishu integration plugin (`@epscheduler/plugin-feishu`) is
developed and released from its own repository (for example the sibling
`EPScheduler_feishu` repository), not from this repository. Its own README
documents setup and node details; install its release bundle into the server's
plugin directory (`<EPS_DATA_DIR>/plugins/`, default `data/plugins/`).

The built-in general node pack in `plugins/general` (`@epscheduler/plugin-general` 1.2.2)
provides thirteen nodes: no-op, condition, field mapping (`general.glue`), HTTP request,
code, script, command, personal file list/read/write, table row transforms, and
synchronous sub-job `job_call`/`foreach` nodes. `general.code` previews by default in
the test channel (`test_mode=skip`); `general.script` injects `EPS_PARAM_*` variables
only when `pass_params_env=true`, optionally restricted by `params_env_keys`.
`general.http_request` supports secret-backed `auth` (`bearer`/`basic`/`header`/`query`)
resolved through `ctx.secrets`, never plaintext tokens in headers, and bounds
response bodies with `max_response_bytes` (default 10,000,000, max 500,000,000;
requests whose Content-Length or streamed body exceeds the limit abort with an error). See
[plugins/general/README.md](plugins/general/README.md) for node details.

The Web **Plugins** page (admin-only; direct access by other roles shows the
no-permission view) has one collapsible **内置插件** group containing all
twelve built-in plugins as a flat list sorted by package name; the group starts
collapsed on every page load (expansion is local, not persisted) and uses an
`aria-expanded` toggle. Other (third-party) plugins render directly below as a
flat, always-visible list sorted by package name, with no separate heading or
group; when none are installed, a subtle note reads "还没有安装其他插件"
("安装后会显示在这里。"). The summary reads "共 N 个插件（内置 M 个）",
appending "，有插件暂不可用" when any plugin failed. Selecting **Details**
opens a drawer with metadata, permissions,
`requires` dependencies, provided nodes and actions.
`PluginInfo.builtin` / `PluginInfo.canDisable` describe the
lifecycle: `rollback` and `remove` always return 409
`plugin.builtin_readonly` for built-ins; `enable`/`disable` are allowed only
when `canDisable: true` (assets, jobs, runs, backfill, alerts, scheduler, catalog, admin) and
persist in `builtin_plugin_state` (default enabled; restored after restart).
Built-ins declare `requires` dependency ids: enabling with missing active
dependencies returns 409 `plugin.dependency_unavailable`, and disabling a
plugin that active plugins still require returns 409 `plugin.required_by`
without cascading. A disabled built-in releases its derived plugin id, so an
external package with a different name but the same derived id (for example
`@acme/plugin-jobs` → `jobs`) can replace it; the replacement provides its own
`/api/ext/api/<id>/*` routes, `/ext/<id>/*` pages and `eps ext` commands
instead of the built-in host routes and compiled pages. Enabling the built-in
while such an external plugin is active returns 409
`plugin.extension_id_conflict`; same-name installs still return 409
`plugin.builtin_name_reserved`. `GET /api/plugins` is readable by every
signed-in role; plugin lifecycle writes remain admin-only. The plugin detail
drawer lists `requires` dependencies (including for read-only built-ins), and
dependency/conflict errors show the backend message plus details.

The detail drawer also contains a **组件** (`plugin-components`) section that
lists each plugin component as node, page, API or CLI (节点/页面/接口/命令) with
label, id and a switch. Components come from node definitions (`node:<code>`),
extension Web pages (`web:<pageId>`), extension CLI commands (`cli:<name>`),
API route groups (`api:<first segment>`, grouped explicitly where needed) and
declared built-in Web pages; every `PluginInfo` has 17 fields including
`components`, and each component exposes six fields including `requires`.
Component dependencies default to `web:<suffix>` → `api:<suffix>` when the
same plugin provides it and `node:*` → every `api:*` of the same plugin;
contributions can add `componentRequires`. Switches call
`POST /api/plugins/components/enable|disable`
(admin-only; body `{name, component}`), do not unload the parent plugin, and
persist in `plugin_component_state` (migration v3; default enabled, restored
after restart, preserved across parent plugin disable/enable; migration v4
adds job resources and migration v5 adds job ownership/authorizations while component gating remains on v3). Component toggles are dependency- and occupancy-checked: disabling
a component still required by enabled components returns 409
`plugin.component_required_by`, disabling a node component referenced by any
published revision or pending/running run returns 409 `plugin.component_in_use`
(without terminating runs), and enabling with missing dependencies returns 409
`plugin.component_dependency_unavailable`; plugin-level enable/disable also
validates component dependencies (`plugin.required_by` with
`componentDependents`; `plugin.dependency_unavailable` API details include
`componentMissing`; Web toasts show only `缺少依赖：missing`, which already
includes component ids).
Disabled components hide their Web/CLI/API/Nodetype surface immediately and
enabling restores it; read-only components (for example `web:plugins`) show
"不可停用（只读）", switches are disabled with a hint while the parent plugin
is disabled, and errors show message plus details. Component rows display
`依赖：<labels/ids>` (including for read-only plugins). Dependency validation
also runs when `install`/`install-bundle`/`install-upload` activates a package,
on `rollback`, and at startup: failed installs roll back to a removable
failed/inactive record, failed rollbacks restore the previous active version,
startup external plugins missing dependencies become failed/disabled, and
built-in components missing required components are persisted disabled in
`plugin_component_state`.

Plugins can also contribute server-side extensions through the host
`ctx.extensions` service: HTTP API routes under `/api/ext/api/<pluginId>/*`,
Web pages served from the package's `web/` directory and rendered in the
console inside an iframe, CLI commands listed by `eps ext list` and run
with `eps ext <pluginId> <command> [args...]`, and settings sections through
`ctx.extensions.registerSettings` backed by the plugin's own Web page.
Built-in plugins can register
full host routes under their original `/api/*` paths (and public webhook
paths) through `ctx.extensions.registerHostRoute`; external plugins cannot.
The Web console keeps compiled-in React pages for the jobs (including
`job-editor`), runs, backfill, alerts, catalog, assets, plugins and settings
built-ins (`/jobs`, `/jobs/new`, `/runs`, `/batch-runs`,
`/alerts`, `/catalog`, `/files`, `/plugins`, `/settings`) next to external
plugin iframe pages. The Runs list offers a 仅顶层运行 (`rootOnly`) filter, and
the run detail page links a child run to its parent run/node, lists its child
job runs, shows extracted artifacts and supports node/downstream rerun;
`/batch-runs` (批量运行, order 22, owned by the disableable `backfill` plugin)
and `/alerts` (告警中心, order 24, owned by the disableable `alerts` plugin)
each have their own plugin/components. The Settings page (`/settings`,
navigation label 设置; legacy `/system` redirects there preserving query and
hash) is owned by the always-active `@epscheduler/plugin-settings`
(`web:settings`, non-disableable) and is available to every authenticated role
independently of `admin`; disabling admin removes only `/api/users*` and
`/api/system/audits`. Admin users see the built-in sections 系统概览, 用户管理
and 操作记录 plus plugin sections;
non-admin users see only plugin sections, default to the first plugin section,
and `?tab=info|users|audit` (or any unknown or hidden tab) falls back to the
first plugin section. With no plugin sections, non-admins see the
`settings-empty` state ("暂无可配置的设置" / "目前没有可配置的插件设置。") and
make no admin API calls. All signed-in users can change their own login
password from the top-right user menu (修改密码): it verifies the current
password, accepts any new password of at least 6 characters, keeps the current
session valid, revokes that user's other sessions, and records an
`auth.password.change` audit entry. Plugin sections are listed by `GET /api/ext/settings`
for active plugins whose referenced Web page component is enabled; each embeds
the plugin-owned page in an iframe (settings UI and persistence belong to the
plugin). External plugin pages referenced by active settings sections
(matching `pluginId` and `pageId`) are hidden from the main sidebar while the
Settings page is available and the settings list has loaded successfully; if
settings loading fails or the Settings page is unavailable, external
navigation fails open (entries stay visible). Direct
`/ext/<pluginId>/<pageId>` routes and iframe pages remain available regardless
of navigation visibility, and unreferenced external pages still appear in
navigation. Settings and extension-page caches refresh on plugin
lifecycle/component actions and user switches. Plugin-provided account
settings (for example 账号设置) are reached through 设置 → 账号设置; no
account entry is added to the main navigation, and this integration adds no
database, key or account migration. Account-settings pages can deep-link to
their section with `/settings?tab=plugin:<pluginId>:<id>` (for example an
`accounts` section). Root `/` and
unavailable pages fall back to the first available built-in page for the
current role and plugin state, then the first external iframe page, and
finally a kernel empty state when no page is available. A built-in page is
available only when its parent plugin is active and its `web:<pageId>`
component is enabled (for example `web:jobs`, `web:job-editor`, `web:files`, `web:settings`;
`web:plugins` and `web:settings` are read-only). Component gating also filters extension pages and
CLI commands and makes disabled API/node components return 404 or report
`node_type_unknown`. Personal accounts are
not part of the core; a plugin that provides account-like features owns its
storage, APIs and pages. See
[docs/plugin-spec.md](docs/plugin-spec.md#extension-runtime) for the extension
contract,
[docs/architecture.md](docs/architecture.md#built-in-plugins) for the kernel
and built-in plugin layout, and
[docs/api-contract.md](docs/api-contract.md#plugin-extensions) for the
endpoints, errors and limits, and
[docs/api-contract.md](docs/api-contract.md#plugin-components) for component
controls.

Private repositories use `EPS_GITHUB_TOKEN` (or the system git credential
helper) on the fetching machine; tokens are never written to bundles, the
database or logs. See [docs/migration.md](docs/migration.md) for moving a
legacy deployment and the plugin authoring material under
[packages/plugin-tooling/README.md](packages/plugin-tooling/README.md) and
[plugins/general/README.md](plugins/general/README.md).

## Cron schedules and node hints

The scheduler's `cron` schedule kind uses croner: standard 5-field cron
(`minute hour day month weekday`) plus croner's optional 6-field form with
seconds; expressions run in the job's timezone. Seven-field or otherwise
invalid expressions are rejected with an `invalid_cron` issue. Enabling a job
now validates its current draft schedule: an invalid cron or unknown timezone
returns 422 `validation_failed` with `details.issues` (`invalid_cron` for a
malformed/never-firing expression, `invalid_timezone` for an unknown timezone)
and leaves the job disabled with no `nextRunAt`. The scheduler claims due cron
occurrences transactionally, starts a real run, advances `nextRunAt`, and
prevents duplicate firing for the same occurrence. A job may declare multiple
schedules in `schedules` (the legacy `schedule` field mirrors the first entry);
all schedules share the job's `defaultParams` (no per-schedule parameter
override) and timezone. `nextRunAt` is the earliest pending occurrence across
schedules, and schedules falling on the exact same instant fire only once.
In the job editor, each schedule can be added or removed and its schedule
selector shows an explicit **Cron 定时** option; selecting it always
shows the Cron expression field (with quick-fill presets and a preview of the
next three runs in the selected timezone). Invalid cron expressions or
timezones block saving, validation, publishing and running in the Web client.

For node configuration schemas, `description` is detailed technical
documentation for agents/API/CLI and is never rendered in the Web form or its
tooltips. An optional string extension `x-help` carries actionable, concise
tooltip guidance (format, example, default or consequence), a single line
typically at most 60 characters rather than a paragraph, and is shown next to
the field label as an info icon with a Tooltip on hover/focus; optional short
`placeholder` text provides inline examples, while required markers,
validation errors and loading states stay inline. The thirteen general nodes
provide 99 runtime `x-help` entries (97 definitions; shared language/runtime hints
counted on both code and script), while full `description` text is preserved
for agents. Account-settings plugins point
their help text and empty-state links to 设置 → 账号设置 via
`/settings?tab=plugin:<pluginId>:<id>`. External plugins should add
`x-help` when they want Web hints. Web UI copy is human-facing Simplified
Chinese, concise and consistent
with terms 作业/节点/运行/修订/连线/插件/设置 (graph nodes are 节点, not 步骤);
CLI copy targets agents in English. See
[docs/architecture.md](docs/architecture.md#web-and-cli-shells) for the
audience-specific copy conventions.

## Configuration

Server environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `EPS_DATA_DIR` | `./data` | SQLite database, plugin packages/uploads, monitoring state fallback (no core artifact store) |
| `EPS_WATCHDOG_STATE_FILE` | unset | Default watchdog provider state file for `GET /api/alerts` (default `<dataDir>/../watchdog/state.json`); acknowledgements use sibling `acks.json` unless the provider handles `ack()` |
| `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS` | `180` seconds | Alert freshness threshold (first positive finite value in the order listed; plugin config may override) |
| `EPS_ASSETS_DIR` | `<dataDir>/assets` | Asset root: per-user personal files under `users/<userId>/` plus the legacy shared root used by shared asset consumers |
| `EPS_JOB_RESOURCES_DIR` | `<dataDir>/job-resources` | Job-scoped resource root: draft trees, immutable revision snapshots and delete archives; git-ignored and must be backed up/deployed with `EPS_DATA_DIR` |
| `EPS_HOST` / `EPS_PORT` | `127.0.0.1` / `9434` | HTTP bind address and port |
| `EPS_WEB_DIST` | auto-detect `apps/web/dist` | Built web console directory |
| `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD` | `admin` / `admin123` (local only) | First-boot administrator; change in any real deployment |
| `EPS_COOKIE_SECURE` | unset | Set to `1` when served over HTTPS |
| `EPS_VERSION` | `1.0.0` | Reported host version and plugin compatibility engine |
| `EPS_TIMEZONE` | `Asia/Shanghai` | Default schedule timezone |
| `EPS_GITHUB_TOKEN` | unset | Read-only token for private GitHub plugin repositories |
| `EPS_GITHUB_API_BASE` | `https://api.github.com` | GitHub-compatible API base (tests/enterprise mirrors) |
| `EPS_SCHEDULER_DISABLED` | unset | Set to `1` to start without the scheduler loop |
| `EPS_SCHEDULER_TICK_MS` | `1000` | Scheduler polling interval |
| `EPS_PLUGIN_ACTIVATION_TIMEOUT_MS` | `10000` | Plugin fiber activation timeout |
| `EPS_TRUST_PROXY` | unset | Set to `1` (or a trusted proxy list) when behind a trusted reverse proxy so client IPs are recorded and rate-limited correctly |
| `EPS_PYTHON` | `python3` (`python` on Windows) | Default Python interpreter for the `general.code` / `general.script` nodes |
| `EPS_NODE` | the Node.js binary running the server | Default Node.js runtime for JavaScript / TypeScript code and scripts |
| `EPS_RUNTIME_ENVS` | unset | JSON map of named runtime environments for the node form, e.g. `{"python":{"生产环境":"/opt/app/venv/bin/python"},"node":{"Node 20":"/usr/local/bin/node20"}}` |
| `EPS_FEISHU_APP_ID` / `EPS_FEISHU_APP_SECRET` | unset | Feishu app credentials for the external Feishu plugin (`@epscheduler/plugin-feishu`) when installed; its source lives in a separate repository |
| `EPS_FEISHU_BASE_URL` | `https://open.feishu.cn` | Feishu/Lark Open Platform API base URL for the external Feishu plugin when installed |
| `EPS_SECRET_<KEY>` | unset | Secret value for reference `secret://<key>` (for example `EPS_SECRET_WAREHOUSE_TOKEN`) |

Node `secret` references accept `secret://name`, `secret:name` or plain
`name`. Secret values are resolved from memory or environment and are never
persisted; do not put secrets into node output, logs or exported job YAML.

The `general.code` and `general.script` nodes support Python, JavaScript and
TypeScript. Choose the language and optionally a configured runtime
environment (for example a Python virtualenv); leaving the runtime empty
uses `EPS_PYTHON` / `EPS_NODE` or the platform default. TypeScript runs
through Node 24's built-in type transformation, so `tsconfig` path aliases and
JSX are not supported. A selected runtime is a single executable name or path
(not a shell command with additional arguments).

## API and live events

The full HTTP contract is [docs/api-contract.md](docs/api-contract.md).
Authentication uses an HttpOnly session cookie plus CSRF header for browsers,
or a Bearer token for the CLI and agents. Live run/node/log/plugin updates are
available over `GET /api/events` (SSE). The minimal kernel serves health, auth,
plugin catalog and management, extension endpoints, system info/stats and
events; built-in plugins register the remaining host routes (assets code
assets and personal file management, jobs jobs/revisions/job resources/copy/import/export/webhooks, runs
runs/logs/reruns, backfill batch-run routes, alerts `/api/alerts*`, catalog
node catalog and runtime environments, admin users/audits; scheduler and
settings have no routes, and plugins is metadata-only), and routes of a
disabled built-in plugin return 404. `/api/health`, `POST /api/auth/login` and the tokenized
webhooks are public; all other API endpoints require an authenticated session.

## Repository layout

| Path | Purpose |
|---|---|
| `packages/sdk` | Public types: domain contract, node definitions, plugin manifest |
| `packages/core` | Minimal kernel, base service implementations, plugin manager, HTTP API and `feature-shared`; single built-in manifest remains in `apps/server/src/builtin-manifest.ts` (`plugins`/`settings` are metadata-only with no package directory) |
| `plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}` | Built-in plugin packages (`@epscheduler/plugin-*`): `general` is the default generic workflow node pack (13 nodes); the other nine are private built-in implementations (routes/feature components/services), not installable plugin bundles; built `dist` is required by the server |
| `packages/plugin-tooling` | `@epscheduler/plugin-tooling`: plugin manifest/index validation, safe tarball packing/extraction, author test helpers and `eps-plugin-check`/`eps-plugin-pack` CLI |
| `examples` | Single- and multi-package plugin repository templates |
| `apps/server` | Server composition root |
| `apps/cli` | `eps` CLI kernel and built-in `jobs`/`runs`/`catalog`/`plugins` command modules under `src/commands` |
| `apps/web` | React + Vite console shell (`src/pages`), feature components (`src/features/{job-editor,runs,plugins}`), built-in registry/slots (`src/registry`) and external iframe/slot host |
| `tests` | Independent black-box, plugin, migration and Playwright tests |
| `docs` | Architecture, API contract, plugin spec, job resources, migration guide |

External plugin source code is not stored in this repository (for example the sibling `EPScheduler_feishu` repository hosts external plugins). Runtime-installed copies live under `<EPS_DATA_DIR>/plugins/` (default `data/plugins/`), which is git-ignored and not version-controlled.

## Testing

```bash
pnpm install
pnpm build                 # builds workspace packages and apps/web/dist
pnpm typecheck
pnpm test                 # package tests + independent black-box suites
pnpm scan:public          # release hygiene scan (optional private denylist via env)

# Browser end-to-end (installs its own test dependencies under tests/)
cd tests && npm ci && npm run e2e
```

Set `EPS_DENYLIST_FILE` (outside this repository) to a newline-separated list
of internal terms when running `pnpm scan:public` or with `--history` before a
public release. Private migration rehearsal is described in
[docs/migration.md](docs/migration.md) and uses external private inputs.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and
[SECURITY.md](SECURITY.md) for the trust model and vulnerability reporting
process.

## License

[MIT](LICENSE)
