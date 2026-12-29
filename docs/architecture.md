# EPScheduler v1 Architecture

English | [简体中文](architecture.zh-CN.md)

This is the implementation baseline for the Cordis-based rewrite.

## Runtime

- Node.js 24, TypeScript in strict mode, ESM.
- Upstream `cordis` pinned exactly to `4.0.0-rc.16`. Do not depend on
  `@deepseek-ai/cordis`.
- Each capability is a Cordis plugin. A plugin may provide a service with
  `ctx.provide(name, value)` or use another service through `inject` and
  `ctx.<name>`. Every registration must be disposed when its fiber unloads
  (`ctx.effect` or a disposer returned from `apply`).
- Only `apps/server` is the composition root. Core services, API routes,
  built-in host routes, plugin management and node packs use the same plugin
  contract as installed plugins. It loads the minimal kernel plugins and
  registers the built-in functional plugins.

## Core services

The kernel keeps only the services required to boot, authenticate, audit,
extend and manage plugins. Built-in plugin packages expose and wire the
business services, while their base implementations remain in
`@epscheduler/core` (`admin` and `scheduler` were moved in full to
`plugins/admin` and `plugins/scheduler`).

| Service | Owner | Responsibility |
|---|---|---|
| `ctx.db` | kernel | SQLite connection, transaction helper and migrations (v1 initial schema, v2 built-in plugin state, v3 component state, v4 job resources, v5 job ownership/authorizations) |
| `ctx.events` | kernel | Server-sent-event fanout on `/api/events` for run, node, log and plugin updates |
| `ctx.audit` | kernel | Append-only audit records with secret redaction |
| `ctx.auth` | kernel | Users, sessions, agent access tokens, password hashing, RBAC and CSRF checks; `/api/auth/*` |
| `ctx.extensions` | kernel | In-memory registry for extension Web pages (role allowlists), slots, settings sections, `/api/ext/api` routes, CLI commands and built-in host routes, gated by component state, page component state and role allowlists |
| `ctx.plugins` | kernel | Built-in registration/component lifecycle, component-level enable/disable state and external package discovery, install, activation, rollback and health |
| `ctx.api` | kernel | Fastify HTTP server, kernel/extension routes, dynamic host-route dispatcher, static Web hosting and SPA fallback |
| `ctx.nodes` | `@epscheduler/plugin-nodes` (nodes built-in) | Node type registry; plugins register node definitions here; disabled node components are hidden |
| `ctx.assets` | `@epscheduler/plugin-assets` (assets built-in) | Legacy shared asset scope under `EPS_ASSETS_DIR` plus per-user personal scopes (`users/<userId>/`) for code/script editing, file management and runtime execution |
| `ctx.graph` | `@epscheduler/plugin-jobs` (jobs built-in) | Graph normalization, job variable/reference analysis and validation (including secretRef rules) |
| `ctx.jobs` | `@epscheduler/plugin-jobs` (jobs built-in) | Jobs, drafts, immutable revisions, publishing and version pins |
| `ctx.jobResources` | `@epscheduler/plugin-jobs` (jobs built-in; core `eps-job-resources` plugin) | Job-scoped resource drafts, immutable revision snapshots, archives, read-only `JobAssetsService` resolvers and per-job async mutexes (see [job-resources.md](job-resources.md)) |
| `ctx.secrets` | kernel (root bootstrap) | `SecretsService`: in-memory overrides (`set`/`delete`) > registered `SecretProvider`s in registration order > `EPS_SECRET_*` env; provider errors skipped, duplicate ids 409 `secret_provider_conflict`. Nodes/hooks receive only a frozen read-only `SecretReader` (`get`/`has`/`require`); values never enter storage, logs or audit |
| `ctx.triggers` | kernel (root bootstrap) | Trigger provider registry (`TriggerProvider` SPI: `registerProvider`/`list`); starts on mount, immediately starts providers registered while started, stops active providers in reverse registration order on shutdown/disposer, tolerates failures; duplicate ids 409 `trigger_provider_conflict`; providers start runs through `ctx.runner.startRun` with `triggerType: "plugin"` |
| `ctx.process` | kernel (root bootstrap) | Bounded subprocess execution with process-tree termination; loaded by the composition root, independent of disableable runs |
| `ctx.runner` | `@epscheduler/plugin-runs` (runs built-in) | DAG execution, retries, per-node/downstream reruns (triggerType `rerun`, provenance, conservative prior-node reuse), timeouts, cancellation, hooks, resource gates and graceful shutdown (503 `runner_shutdown`) |
| `ctx.backfill` | `@epscheduler/plugin-backfill` (backfill built-in) | Batch-run manager: plan, serial execution, cancel/cancelAll/dispose, abort signals, SQLite persistence (`backfill_records`/`backfill_items`), restart recovery and latest-50 in-memory view |
| `ctx.scheduler` | `@epscheduler/plugin-scheduler` (scheduler built-in) | Durable DB-backed cron/interval/date scheduling; the scheduler plugin self-starts on enable, restarts ticking after disable→enable, and stops on fiber dispose; server bootstrap `start()` is idempotent |
| `ctx.alerts` | `@epscheduler/plugin-alerts` (alerts built-in) | Alert provider registry, aggregate read/freshness (`lastTickAt`/`stale`/`sources`) and ack dispatch; default `watchdogFile` provider; `ctx.alerts.registerProvider()` SPI |

In this table, Owner identifies the kernel or built-in plugin package that
exposes or wires the service at runtime; it does not mean the base
implementation moved out of `@epscheduler/core`. Base implementations for
nodes, assets, graph, jobs, runs, backfill and alerts remain in
`packages/core/src`; `admin` and `scheduler` are the full-migration exceptions
and live in `plugins/admin` and `plugins/scheduler`.

The implementation may split these services across files or packages, but the
names above are the public seam. Kernel routes are `GET /api/health`,
`GET /api/agent/skill/manifest`, `GET /api/agent/skill/download`, `/api/auth/*`, `/api/plugins*`, `/api/ext/*`, `/api/system/info`,
`/api/system/stats` and `/api/events`. All other API routes are host routes
registered by built-in plugins (`/api/users*` and `/api/system/audits` by
admin; code assets by assets; jobs, revisions, import and public webhooks by
jobs; runs by runs; `/api/jobs/:code/backfill*` and `/api/backfills*` by
backfill; `/api/alerts*` by alerts; node catalog and runtime environments by
catalog; scheduler and settings have no routes; plugins is metadata-only).
The single built-in manifest lives in `apps/server/src/builtin-manifest.ts`.
This repository contains only EPScheduler's own source and built-in plugin
packages directly under
`plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`:
`plugins/general` is the default-loaded generic node pack (13 nodes), and
`plugins/{nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}` are
private built-in implementation packages imported by `apps/server`
(`@epscheduler/plugin-*` package names unchanged). `plugins` and `settings`
remain metadata-only entries without package directories. The built-in manifest
defines eleven entries; `general` is loaded dynamically at startup and appended
as the twelfth built-in, for twelve built-ins total. `plugins/` contains only
built-in packages: there is no `plugins/builtin/` or `plugins/external/`
subdirectory. External plugins are not part of this repository: their source
lives in separate repositories/directories (for example the sibling `EPScheduler_feishu` repository), and runtime
installation copies live under `<EPS_DATA_DIR>/plugins/` (default
`data/plugins/`, git-ignored and never committed). `@epscheduler/core` keeps
only base service implementations and `feature-shared`; `plugins/admin` owns
the admin plugin code and `plugins/scheduler` owns the scheduler plugin
(including its class). `pnpm-workspace.yaml` includes `plugins/*`. `packages/`
contains only `core`, `sdk` and `plugin-tooling`
(`@epscheduler/plugin-tooling`, formerly `plugin-kit`; CLI command names
`eps-plugin-check`/`eps-plugin-pack` are unchanged and external plugin
development should depend on the new name). `discoverPluginPackages` scans the
root package and `plugins/*`, while retaining legacy `packages/*` discovery
compatibility. Built-in implementation packages are not installable plugin
bundles and do not allow external takeover of built-in host routes or compiled
pages. The plugin manager wires manifest metadata/config to each component.
`apps/server` build (`build:deps`) builds `plugin-tooling`, `plugins/general`
and the nine built-in implementation packages (nodes, assets, jobs, runs,
backfill, alerts, scheduler, catalog, admin); deployments must copy the built
`@epscheduler/plugin-*` `dist` outputs into `node_modules` by package name
alongside the server/core/sdk outputs, with source directories under
`plugins/*` (retired `packages/plugin-*` paths no longer exist).
`ctx.secrets`, `ctx.process` and `ctx.triggers` are bootstrapped at the
composition root and are not disableable with the runs plugin.

### Job ownership and access control

Jobs are owned by real user accounts (`jobs.owner_user_id`) and may carry
explicit authorizations in `job_authorizations` (`job_code`, `user_id`,
`granted_by`, `created_at`). `JobSummary` exposes `owner`/`ownerUserId` and
`JobDetail` exposes `authorizations`; `JobDraft` no longer contains an owner
field. Create, copy and import set the acting user as owner; legacy jobs are
backfilled once from the old free-text `draft_json.owner` by exact username
match (the v5 `ALTER TABLE` and one-time backfill run in the same transaction),
and unmatched jobs stay unowned (admin-only) until assigned. Visibility requires
a valid owner account: an unowned job is admin-only, and other users'
authorization rows are retained but inert until a valid owner is assigned.
Admins may still appear in the authorization list without changing their
effective permissions.

Enforcement is layered: host routes keep the global `read`/`run`/`edit`
capability check, and job-scoped handlers additionally require the caller to
be an admin or the job's owner/authorized user. Non-visible jobs return 404
and are filtered from `GET /api/jobs`, `/api/runs`, `/api/backfills`,
`/api/alerts`, `/api/jobs/resource-archives`, `/api/events`, and the
job/run counts in `/api/system/stats`. Runs plugin routes, backfill plugin
routes, alerts plugin routes, the kernel event stream and stats, and job
resource archives all use the same visibility check; the event stream
re-authenticates and reloads the role on every event. Only the owner or an
admin can update the owner/authorization list through
`PUT /api/jobs/:code/access`; that handler runs under the `read` capability so
an owner whose role lacks edit/run can still manage access, while actual job
edits/runs still require the corresponding role capability. Access management
and other job write operations re-check visibility/ownership inside the
per-job FIFO lock, so queued requests cannot outlive a concurrent ownership
transfer or grant revocation; access changes do not recompute schedules.
Deactivated users keep their owner/grant rows but cannot log in; deleting a
user clears that user's owned-job `owner_user_id` rows and its own
authorizations in the same transaction as the user deletion, while other
users' grants remain inert while the job is unowned. Automatic triggers
(scheduler, webhooks, hooks) do not consult the job ACL, so they keep running
even when the owner is unavailable. Archive manifests snapshot the owner and
authorizations; restore re-creates them for accounts that still exist. Only
true pre-v5 manifests (whose `job` object has no `owner_user_id` property) fall
back to matching the old free-text owner; modern manifests whose
`owner_user_id` is null or points to a deleted account restore unowned, with
restored grants inert until a valid owner is assigned.

### Job variables, secretRef and masking

`JobDraft.variableDefs?: JobVariableDef[]` declares job-level variables
(`key`, `type` `string|number|boolean|json`, optional `required`, `secret`,
`description`, and `secretRef`) while ordinary values stay in `defaultParams`
and runtime params. A declared ordinary variable may have no default.
`normalizeForComparison` defaults a missing `variableDefs` to `[]`, so legacy
drafts/revisions do not become dirty; the field lives in existing draft/
revision JSON and YAML export (no database migration). `Graph.validate` checks
shape, key pattern, duplicates, reserved names (built-ins, `params`/`run`/
`_eps`, node keys), types, metadata booleans/strings, strict ordinary default
types and secretRef rules, reporting `invalid_variable_*`,
`duplicate_variable_key`, `reserved_variable_key`,
`missing_variable_secret_ref` and `secret_variable_default_not_allowed`;
publish rejects with 422 `validation_failed`. Declared keys count as defined
for `${params.key}` / `${key}` references even without a default; undeclared
references still fail with `unknown_variable`.

`secretRef` is the true-credential path: non-empty, no whitespace/control
characters, implies `secret: true`, string type only, required whenever
`secret: true` is set, and it forbids a plaintext `defaultParams` entry.
`prepareRunParams` (used by startRun, retryFailed and rerunFromNode) rejects
plaintext defaults/overrides for secretRef keys as `override_not_allowed`,
ignores prior persisted markers, and resolves the value from
`ctx.secrets.require(ref)` (`secret_unavailable` on failure). Only the
`secret://<ref>` marker is written to `runs.params_json`; execution, hooks and
templates resolve the actual string in memory. Failures return 422
`variable_validation_failed` with `details.variables: [{key, reason:
"missing" | "invalid_type" | "override_not_allowed" | "secret_unavailable"}]`
before creating a run or audit.

Read surfaces mask secret values (`secret: true` or `secretRef`) as `'***'`:
`RunDetail`/`getRun` params, `run.updated` SSE params, node log text
(`getNodeLog` and log SSE lines scrub resolved secret strings, longer first),
`run.start` audit params and backfill records returned by the API. Drafts,
revisions and YAML contain `secretRef` definitions but no secret values from
the secret store. Limits: ordinary non-secret `defaultParams` remain plaintext
in drafts/revisions/YAML/`GET /api/jobs`; node `output` is not automatically
masked — never put real credentials in plaintext defaults or outputs.

### Secrets, triggers and extension slots

`SecretReader` exposes only `get`/`has`/`require` over normalized names
(`secret://name`, `secret:name`, plain `name`) and is the only facade injected
into node/hook execution contexts. The host/plugin-facing `ctx.secrets`
(`SecretsService extends SecretReader`) adds `set`/`delete`,
`registerProvider({id, label?, get})` and `listProviders()`. Resolution is
in-memory overrides > registered providers in registration order > environment
`EPS_SECRET_<NORMALIZED_NAME>`; a provider returning a string wins, `undefined`
falls through, and a throwing provider is tolerated/skipped. Invalid provider
definitions return 400 `invalid_request`, duplicate ids 409
`secret_provider_conflict`; the disposer is idempotent. Resolved values are
never persisted, logged or audited and remain masked on read surfaces.

`ctx.triggers` is a root service (`triggersPlugin`, not a disableable built-in).
`TriggerProvider` is `{id, label?, description?, start?, stop?}`; invalid
definitions return 400 `invalid_request` and duplicate ids 409
`trigger_provider_conflict`. Registration returns an idempotent disposer that
stops and removes the provider; `list()` returns `{id, label?, description?}` in
registration order. Providers are started on mount, immediately when registered
while started, and stopped in reverse registration order on shutdown (failures
are logged/tolerated; app shutdown calls `triggers.stop()`). Providers create
runs through `ctx.runner.startRun({triggerType: "plugin", ...})`; there is no
HTTP trigger-provider endpoint. `GET /api/runs?triggerType=plugin` and
`ctx.runner.listRuns({triggerType: "plugin"})` are supported.

`ctx.extensions.registerSlot(owner, {id, slot, title?, pageId?, roles?,
description?})` registers in-memory slots of three kinds:
`run.detail.actions`, `run.artifact.renderer` and
`job.settings.sections`. `GET /api/ext/slots` returns role-gated
`PluginSlotInfo` items (anonymous 401, `read` for all four roles), ordered by
kind then display/plugin/id; a slot is hidden when its owner is inactive, its
referenced page/component is missing or disabled, or page/slot role allowlists
exclude the caller (admin has no bypass). `GET /api/ext/ui` (and the identical
alias `GET /api/ext/pages`) likewise filters external pages by role allowlists
and enabled page components. Invalid contributions return 422
`plugin.extension_invalid`, duplicate slot ids 409 `plugin.extension_conflict`;
slots are removed with the owner, referenced page removal or disposer.
External slots render same-origin in a sandboxed iframe whose URL is
`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`; the host posts
`eps:slot:context` on load and accepts `eps:slot:action` only from the same
origin and that iframe, with `rerun-node`, `open-url` (http/https) and
`navigate` (safe internal path) payloads. The Web host mounts
`run.detail.actions` and `run.artifact.renderer` on the run detail page
(built-in React contributions `node-rerun-actions`/`artifact-card` share the
same kinds); `job.settings.sections` is validated/listed/role-gated and has
protocol definitions but no host mount yet. See
[plugin-spec.md](plugin-spec.md#extension-slots-and-roles) for the exact
protocol and validation.

## Built-in plugins

The composition root registers eleven built-ins in memory from the single
declarative manifest `apps/server/src/builtin-manifest.ts` via
`ctx.plugins.registerBuiltin(input)` with fields `name`, `version`,
`displayName`, `description`, `permissions`, `nodes`, and optional
`canDisable`, `component`, `config`, `order`, `requires` and `components`, and
appends the dynamically loaded `general` node pack as the twelfth built-in.
A built-in with a `component` is applied by the plugin manager in a child fiber
(its `config` merged with `{epsPlugin}` runtime info, `builtin: true`) on
`init()`/`enable()` and disposed on `disable()` or failure; all of its
registrations and id claim are cleared. `order` (default 1000) controls list
order and registration order breaks ties. Built-ins are never written to the
`plugins`/`plugin_versions` tables. Enable/disable state for `canDisable: true`
built-ins is stored in `builtin_plugin_state` (migration v2) and restored after
a restart; a missing row means enabled and `canDisable: false` built-ins ignore
stored state. `PluginInfo` has 17 fields; the Web plugin list uses a fixed
presentation (one built-in collapsible group and a flat third-party list)
rather than grouping metadata.
Built-ins with `canDisable: false` (general, nodes, plugins, settings)
reject enable/disable/rollback/remove with 409 `plugin.builtin_readonly`;
built-ins with `canDisable: true` (assets, jobs, runs, backfill, alerts,
scheduler, catalog, admin) allow enable/disable while rollback/remove still
return 409 `plugin.builtin_readonly`. The settings shell is independent of
admin: `@epscheduler/plugin-settings` provides `web:settings` and admin keeps
only `api:users`/`api:audits`.

Dependencies are declared as derived plugin ids in `requires`. Enabling a
built-in with missing active dependencies returns 409
`plugin.dependency_unavailable` with `{name, requires, missing}`; disabling a
built-in that active built-in or external plugins require returns 409
`plugin.required_by` with `{name, id, dependents}` and never cascades. For
example, scheduler → runs → jobs → assets must be disabled in that order to
stop assets, and enabled in reverse order. External packages may declare
`epscheduler.requires` in their manifest; the ids are exposed as
`PluginInfo.requires` (default `[]`) and active external dependents also block
disabling the target.

Built-ins may declare static component metadata with
`components: [{id, type, label, canDisable?, requires?}]` (for example compiled Web pages).
`PluginInfo.components` merges those declarations, `node:<code>` entries from
the node catalog and inferred extension contributions, sorted `node` → `web` →
`api` → `cli` then by id ascending, and each component carries a sorted
`requires` list. Dependencies merge explicit declarations/extension
`componentRequires` with the default rules: `web:<suffix>` requires
`api:<suffix>` when the same plugin provides it, and `node:*` requires every
`api:*` component of the same plugin; API/CLI components default to `[]`.
Component enable/disable state is
persisted separately in `plugin_component_state` (migration v3; no row means
enabled, only `canDisable: true` components write state, `canDisable: false`
components stay enabled and ignore stored state). Parent plugin disable keeps
component rows and the saved state applies again on enable or restart;
toggling a component never unloads the parent plugin; inferred extension
components refresh from live registrations while the owner is active (fiber
loaded), and a fresh set — including an empty set — replaces the cache so
upgrade/rollback leaves no stale ghost components; inactive owners retain the
last cache. Migration v4 adds the job-resource tables/columns and migration v5 adds job ownership/authorizations; component gating itself remains on v3. Default static Web
components are assets `web:files` (文件管理), jobs `web:jobs`/`web:job-editor`,
runs `web:runs`/`web:run-detail`, backfill `web:batch-runs`/`api:backfill`,
alerts `web:alerts`/`api:alerts`, catalog `web:catalog`, plugins `web:plugins`
(`canDisable: false`) and settings `web:settings` (`canDisable: false`); API
components are grouped as `api:assets`, `api:jobs`, `api:transfer`,
`api:webhooks`, `api:runs`, `api:backfill`, `api:alerts`, `api:catalog`,
`api:users` and `api:audits`. Admin has no `web:system` component. Built-in
dependency matrix: assets `web:files` → `['api:assets']`; jobs `web:jobs` →
`['api:jobs']` and `web:job-editor` → `['api:assets', 'api:catalog',
'api:jobs']`; runs `web:runs`/`web:run-detail` → `['api:runs']`; backfill
`web:batch-runs` → `['api:backfill']` and plugin `requires: ['jobs', 'runs']`;
alerts `web:alerts` → `['api:alerts']`; catalog `web:catalog` →
`['api:catalog']`; API groups, assets `api:assets`, plugins `web:plugins`,
settings `web:settings` and general's thirteen `node:*` components are `[]`. See
[api-contract.md](api-contract.md#plugin-components) for the toggle API and
error codes.

A disabled built-in releases its derived plugin id so an external package with
the same derived id but a different package name (for example
`@acme/plugin-jobs` → `jobs`) can take over only the extension surface. The
replacement is listed next to the disabled built-in and persists across
restarts; it owns `/api/ext/api/<id>/*`, `/ext/<id>/*` pages and `eps ext`
commands, but never the built-in host routes (`/api/jobs*`, `/api/runs*`,
etc.) or compiled console pages. Being disableable / replaceable on the
extension surface does not mean the built-in as a whole can be replaced. Installing a same-id external
package while the built-in is enabled fails with 409
`plugin.extension_id_conflict` and keeps a removable failed record; enabling a
built-in while an active external plugin owns the id also returns 409
`plugin.extension_id_conflict` with details `{name, id, owner}`. Installing a
package with a built-in's package name still returns 409
`plugin.builtin_name_reserved`.

Default built-ins:

- `@epscheduler/plugin-general` (id `general`, "通用节点", order 0,
  `canDisable: false`) — metadata for the thirteen `general.*` nodes; the server
  loads its component directly and it stays active.
- `@epscheduler/plugin-nodes` (id `nodes`, "节点注册表", order 10,
  `canDisable: false`, `requires: []`) — the `nodesPlugin` component, providing
  `ctx.nodes`.
- `@epscheduler/plugin-assets` (id `assets`, "代码资源", order 20,
  `canDisable: true`, `requires: []`) — the `assetsFeaturePlugin` component;
  provides `ctx.assets` and the per-user `/api/assets/code` (`GET`/`PUT`/`DELETE`)
  and `/api/assets/code/files` (`GET`) routes, and declares `web:files`
  (文件管理, requires `api:assets`).
- `@epscheduler/plugin-jobs` (id `jobs`, "作业管理", order 30,
  `canDisable: true`, `requires: ['nodes', 'assets']`) — the
  `jobsFeaturePlugin` component; provides `ctx.graph`, `ctx.jobs` and
  `ctx.jobResources` and registers job, revision, job-resource, copy,
  archive, import/export and public webhook host routes (static archive routes
  precede `/api/jobs/:code`).
- `@epscheduler/plugin-runs` (id `runs`, "运行与历史", order 40,
  `canDisable: true`, `requires: ['nodes', 'assets', 'jobs']`) — the
  `runsFeaturePlugin` component; provides `ctx.runner` and registers
  `POST /api/jobs/:code/runs` and `/api/runs*`; declares `web:runs` and
  `web:run-detail` (requires `api:runs`). `ctx.secrets`/`ctx.process` are
  root-bootstrapped, not owned by runs.
- `@epscheduler/plugin-backfill` (id `backfill`, "批量运行", order 45,
  `canDisable: true`, `requires: ['jobs', 'runs']`) — `backfillFeaturePlugin`;
  provides `ctx.backfill` and registers `/api/jobs/:code/backfill*` and
  `/api/backfills*`; components `web:batch-runs` (批量运行, requires
  `api:backfill`) and `api:backfill`.
- `@epscheduler/plugin-alerts` (id `alerts`, "告警中心", order 47,
  `canDisable: true`, `requires: []`) — `alertsFeaturePlugin` with `dataDir`;
  provides `ctx.alerts` (provider registry/aggregation/freshness/ack) and
  `/api/alerts*`, plus the built-in `alerts.notify` alert node (multi-channel
  fixed-copy sending, `scopes: ["flow","hook"]`, `runInTestMode: true`);
  components `node:alerts.notify` (requires `api:alerts`), `web:alerts` and
  `api:alerts`.
- `@epscheduler/plugin-scheduler` (id `scheduler`, "调度器", order 50,
  `canDisable: true`, `requires: ['jobs', 'runs']`) — the `schedulerPlugin`
  component; provides `ctx.scheduler`, self-starts its ticker while active
  (disabled config stays idle), restarts on re-enable, stops on dispose, and
  has no HTTP routes.
- `@epscheduler/plugin-catalog` (id `catalog`, "节点目录", order 60,
  `canDisable: true`, `requires: ['nodes']`) — the `catalogFeaturePlugin`
  component; registers `/api/nodetypes*` and `/api/runtime-environments`.
- `@epscheduler/plugin-plugins` (id `plugins`, "插件管理", order 70,
  `canDisable: false`, `requires: []`) — metadata-only control-plane entry; the
  plugin management API remains in the kernel.
- `@epscheduler/plugin-settings` (id `settings`, "设置", order 75,
  `canDisable: false`, `requires: []`) — metadata-only settings shell providing
  compiled page `web:settings` (non-disableable); the Settings page is
  independent of admin.
- `@epscheduler/plugin-admin` (id `admin`, "系统管理", order 80,
  `canDisable: true`, `requires: []`) — the `adminPlugin` component, which
  registers only user and audit host routes (`/api/users*`,
  `/api/system/audits`, components `api:users`/`api:audits`; no `web:system`).
  Disabling it removes only those APIs; the Settings page remains available.

`GET /api/plugins` is readable by every authenticated role (`read`); all other
plugin management endpoints require `admin`.

## Node plugin contract

Node packs are Cordis plugins. They inject `nodes` and call
`ctx.nodes.register(definition)`. Registration is reversible. The `nodes`
registry is provided by the nodes built-in plugin. The generic node pack is
loaded by the server composition root and registered as the built-in `general`
plugin; installed node packs are loaded by the plugin manager in a child Cordis
fiber. A child fiber is a lifecycle and dependency-injection boundary, not a
process or security sandbox.

The Web console shell renders login, layout/navigation, guards and the external
iframe host. Page components live under `apps/web/src/pages` (for example
`BatchRunsPage.tsx`, `SettingsPage.tsx`), reusable editor/run/plugin components
under `apps/web/src/features/{job-editor,runs,plugins}`, and the built-in
registry/slot components under `apps/web/src/registry`; built-in pages are
React components compiled into the Web bundle from
`apps/web/src/registry/builtinRegistry.tsx`; external plugin pages are
loaded only inside an iframe from same-origin assets (see Trust model). The
host renders node forms from JSON Schema and documentation from the node
definition.

Schema `description` is detailed technical documentation for agents, API and
CLI consumers and is never rendered in the Web form or tooltips. An optional
string extension `x-help` provides actionable, concise tooltip guidance
(format, example, default or consequence), a single line typically at most 60
characters rather than a paragraph, displayed next to the field label as an
info icon with a Tooltip on hover/focus; optional short `placeholder` values
give inline examples, while required markers, errors and loading remain
inline. The thirteen general nodes carry 99 runtime `x-help` field entries (97 definitions;
shared language/runtime hints counted on both code and script). Full
`description` text is preserved, and external plugins add `x-help` when they
want Web hints.

## Persistence

SQLite is the only source of truth for job definitions, revisions, runs,
users and installed plugins. Run state and node logs are stored in SQLite
(with their JSON payloads); there is no core artifact store under the data
directory — a node may emit explicit `output.artifacts` links in its output,
which the host stores verbatim and the Web only displays as external http/https
links. The database schema is created by ordered SQL migrations: v1
is the initial schema and v2 creates `builtin_plugin_state` (`name`, `enabled`
with CHECK 0/1, `updated_at`) for enable/disable state of disableable built-in
plugins; v3 creates `plugin_component_state` (`plugin_name`, `component_id`,
`enabled` CHECK 0/1, `updated_at`, primary key `(plugin_name, component_id)`)
for component-level state; v4 adds `job_resources`,
`job_resource_revisions`, `job_resource_archives`, `job_revisions.resources_digest`
and `runs.resources_digest`/`resources_from` for job-scoped resources; v5 adds
`jobs.owner_user_id` and `job_authorizations` for job ownership/access
(`job_code`, `user_id`, `granted_by`, `created_at`, cascading on job/user
delete). The
migrations are idempotent, so a legacy database with old v2 "user accounts" or
v3 "account providers" rows is relabelled in place and upgraded; legacy
account/provider tables are left untouched.
Run records also store nullable `parent_job_code`, `parent_run_seq` and
`parent_node_key` columns for synchronous subjob runs. Startup adds missing
columns to older databases idempotently and creates the parent index; this is
an in-place schema compatibility step, so `schema_migrations` includes
`[1, 2, 3, 4, 5]` and legacy runs read back with `null` parent fields.

Batch-run records and items are persisted in SQLite (`backfill_records` and
`backfill_items`, created idempotently at startup; backfill itself adds no
migration version, and `schema_migrations` includes `[1, 2, 3, 4, 5]` after v4
adds job resources and v5 adds job ownership), with `params_json` storing only the
masked public params snapshot. Every state change/finish writes the record and
rebuilds items in a transaction (a persistence failure is logged, not fatal).
The DB retains all records; `Backfill.list()`/`GET /api/backfills` still return
the latest 50 newest-first while `get(id)` can retrieve older persisted
records. Startup first recovers records left `running`: the batch becomes
`failed`, its `running` items become `failed`, `pending` items become
`cancelled` with `error: "Interrupted by server restart"`/`finishedAt = now`,
other statuses stay unchanged; recovery is written back, never auto-resumes,
and does not touch `runs`; then the latest 50 are loaded. Terminal batches emit
`backfill.finish` once plus `backfill.complete`/`backfill.failed`; explicit
cancel adds `backfill.cancel`; audit details contain ids/status/counts only
(no params/secrets). API paths/identifiers remain `/api/backfills*` and
`backfill.*`; `dispose`/`cancelAll` abort loops and reject new batches with 503
`backfill_unavailable`. Alert data is external and provider-based
(`ctx.alerts`): the default `watchdogFile` provider reads the watchdog state
file (`EPS_WATCHDOG_STATE_FILE`, otherwise `<dataDir>/../watchdog/state.json`)
and sibling `acks.json`; acknowledgements are merged with a same-directory
temp file and atomic rename, and providers may supply their own `read`/`ack`.
The API never modifies the watchdog state file and adds no schema migration.
Job variables add no table or migration either: `variableDefs` (including
`secretRef` names) is stored in existing draft/revision JSON and YAML, with
legacy rows normalizing to `[]`; secret values are resolved from
`ctx.secrets`, only `secret://<ref>` markers are stored in `runs.params_json`,
and `secretRef` values never appear in drafts, revisions, YAML, audit or logs.
Ordinary non-secret `defaultParams` remain plaintext there.

Extensions are an in-memory registry served as `ctx.extensions`: active
plugins register Web pages, slots, extension API routes, CLI commands, settings
sections and (for built-ins) full host routes against their runtime identity
(`config.epsPlugin`), and the host tracks ownership of the derived plugin id.
The registry is not persisted; registrations and id claims are removed when a
plugin is disabled, removed or fails to activate. Built-in entries themselves
live in memory and are never written to `plugins`/`plugin_versions`; enable
state for disableable built-ins is kept in `builtin_plugin_state` and restored
at startup, and a disabled built-in releases its derived plugin id. Any data a
plugin needs is stored and encrypted by the plugin itself. Accounts and similar
business features are not built into the core; a plugin provides them through
this runtime.

Settings sections use
`ctx.extensions.registerSettings(owner, {id, title, description?, order?, pageId})`:
the id is unique per plugin, title is trimmed
non-empty, description defaults to `""`, order defaults to 100, and `pageId`
references a Web page registered by the same plugin. The page reference is
resolved at list time, so a page may be registered later and a missing page
omits the section; the referenced page's Web component (`web:<pageId>` or its
explicit `component`) must be enabled, and only active plugins' sections are
listed. `GET /api/ext/settings` returns 12-field `PluginSettingsInfo` items
(including the referenced page's `url`, `path` and `label`) sorted by `order`,
`pluginDisplayName`, `pluginName` and `id`. Settings are not components and do
not enter `PluginInfo.components`; the host registry is in-memory and cleaned
with the owner on disable/remove/failure. The plugin owns settings UI,
persistence and data; the host only lists sections and iframe-embeds the
referenced page.

Component gating is applied by the plugin manager (`syncRuntimeComponents`):
disabled component ids are pushed into `ctx.extensions` (filtering extension
pages/CLI commands and making extension API and host routes return 404) and
into `ctx.nodes` (hiding disabled node components from `listInfo`/`get`/`has`,
so validation reports `node_type_unknown`). Component toggles are
safety-checked: disabling a component required by enabled components of active
plugins returns `plugin.component_required_by`; disabling a `node:*` component
referenced by any published `job_revisions` row (all revisions, including
disabled jobs and history) or by a `pending`/`running` run returns
`plugin.component_in_use` with sorted `jobs`/`runs` lists without terminating
runs; enabling with missing component dependencies returns
`plugin.component_dependency_unavailable`. Plugin-level disable/enable also
consider component dependencies (`plugin.required_by` with
`componentDependents`; `plugin.dependency_unavailable` with `componentMissing`
and rollback on failure). Disabling a component is still an availability gate,
not a sandbox; the parent plugin stays loaded.

Dependency validation also runs outside enable/toggle: after activation during
`install`, `install-bundle` and `install-upload` (when no active version exists
to keep), failing plugin or enabled-component `requires` deactivates the
plugin and returns 409 `plugin.dependency_unavailable` with
`{name, requires, missing, componentMissing?}`, retaining a removable
`status: "failed"`, `enabled: false`, `active_version: null` record with no
extensions/nodes exposed. `rollback` validates the target after activation and
restores the previous active version on failure (otherwise leaves failed),
returning 409 `plugin.dependency_unavailable`. On startup (`init`), persisted
external plugins are validated after activation and missing dependencies mark
them failed/disabled with `active_version: null`; they are retried in multiple
rounds as other external plugins load until a full round makes no progress
(multi-level reverse-ordered dependency chains converge), and unresolved
plugins remain failed/disabled. Active built-in components persisted as enabled but requiring
missing components are auto-disabled by writing `enabled=0` to
`plugin_component_state` (migration v3).

`job_revisions` contains an immutable graph/definition snapshot, the host
version and a `pluginPins` map of provider name to exact version and (for
externally installed packages) tarball SHA-256. Pins cover the providers
actually used by the revision's nodes and hooks, including the default
built-in node pack. Before execution the runner compares only those providers
against the active versions; a mismatch or missing provider is a blocking
error rather than a silent behavior change. Unrelated installed plugins never
block a job.

The runner also records the host version on the revision. A change in the
host's major version blocks real runs until the job is revalidated and
republished; minor and patch host changes are recorded but allowed.

Job-scoped resources are stored under `EPS_JOB_RESOURCES_DIR` (default
`<dataDir>/job-resources`, git-ignored): `jobs/<jobCode>/draft`,
`jobs/<jobCode>/revisions/<revNo>` and `archive/<jobCode>-<archiveId>`.
`job_resources` and `job_resource_revisions` hold metadata/SHA-256 rows;
`job_resource_archives` holds delete manifests. Limits are 2,000 files,
512 KiB/file, 32 MiB/job, 12 segments and 240 characters; content is strict
UTF-8 text without NUL and symlink/unsafe paths are rejected. A per-job FIFO
async mutex serializes resource edits, draft saves, migrate, publish,
rollback, remove, copy and import; startup removes stale staging directories
and orphan draft scopes. Snapshot digests use sorted `<path>\0<sha256>\n`
lines and empty resources use the empty-input digest. See
[job-resources.md](job-resources.md) for the full API and lifecycle.

Test runs execute the current draft and do not require a published revision;
their `revisionNo` is null; test retries use the draft and record
`resourcesFrom: "draft"`. Real, scheduled and webhook runs execute the latest
published revision and require the draft not to be dirty; their retries,
reruns and backfills also use the latest published revision snapshot
(`resourcesFrom: "revision"`), not the prior run's revision. Legacy revisions
with no resources and no `job://` refs use `resourcesFrom: "none"`. A
referenced snapshot that is missing or corrupt fails with 409
`job_resource_missing` and never falls back to the draft. Comparing a
stored revision with the draft uses normalized definitions, so adding an
optional field with a default must not mark existing revisions dirty.

Node-level rerun (`POST /api/runs/:jobCode/:runSeq/rerun`) creates a new
`triggerType: "rerun"` run (`RunDetail.rerunOf = {jobCode, runSeq, nodeKey,
scope}`) in the prior run's mode; `retryFailed` remains `triggerType:
"retry"` with `rerunOf: null`. Rerun targets the node plus, by default
(`scope: "downstream"`), its transitive descendants; `scope: "node"` reruns
only the target and reuses downstream rows too (the Web marks such stale
reuse). Other terminal node rows from the prior run are copied as-is
(`NodeRun.reused = true`, `reusedFromRunSeq = prior runSeq`) only when the
normalized effective definition, plugin pins, host version and
`resourcesDigest` all match. If an
override param affects a top-level param referenced by a node that would be
reused (conservative scan of node config templates for `${params.x}` / `${x}`
/ `${params}`), the whole graph runs fresh instead; an unused override keeps
reuse. Fresh nodes carry `reused: false`, `reusedFromRunSeq: null`. Params
merge `defaultParams <- prior params <- override params`, with secretRef values
re-resolved rather than overridden. Test reruns use the current draft and
rerunning user identity; real reruns require the clean latest revision, host
version and provider pins, and run as the publisher. Reruns record a
`run.rerun` audit entry with `fromRunSeq`, `nodeKey`, `scope`, `mode`,
`revisionNo` and `paramsOverride` (override key list). A runner shutting down
rejects new runs (including reruns/retries) with 503 `runner_shutdown` and
aborts active runs with a shutdown reason.

Scheduling uses croner for `kind: "cron"`: standard 5-field expressions
(`minute hour day month weekday`) and croner's optional 6-field form with
seconds are accepted, evaluated in the job timezone; 7-field or invalid
expressions fail with `invalid_cron`. Schedule validation runs on validate,
publish and enable; enabling re-validates the current draft schedule and
returns 422 `validation_failed` with `details.issues` (`invalid_cron` for a
malformed/never-firing expression, `invalid_timezone` for an unknown timezone)
without enabling or setting `nextRunAt` when invalid. The scheduler claims due
cron occurrences transactionally, starts a real run with `triggerType: "cron"`,
advances `nextRunAt`, and prevents duplicate firing of the same occurrence.
A job may declare multiple schedules in `schedules` (legacy `schedule` mirrors
the first entry); all schedules share `defaultParams` and the same timezone.
The scheduler persists each schedule's next occurrence in
`jobs.schedule_states_json`, exposes the earliest pending instant as
`nextRunAt`, and merges schedules that fall on the exact same instant into a
single run.

v1 has no custom `ScheduleProvider` SPI. `ScheduleSpec` is fixed to the four
built-in kinds `manual`, `cron`, `interval` and `date`; adding another kind
requires changing the built-in scheduler and schema.

## Web and CLI shells

**Web console (`apps/web`).** The shell keeps login, layout/navigation, route
guards, NotFound and the external iframe host (`/ext/:pluginId/:pageId`).
Business pages are compiled React pages registered in
`apps/web/src/registry/builtinRegistry.tsx`:

- jobs: `/jobs` (navigation, order 10) and the job editor shared by `/jobs/new`
  and `/jobs/:code` (not in navigation);
- runs: `/runs` (navigation, order 20) and `/runs/:jobCode/:runSeq` (not in
  navigation), owned by the disableable `runs` plugin (`web:runs`,
  `web:run-detail`, `api:runs`); the list has a **仅顶层运行** (`rootOnly`)
  toggle plus status (`status`) and trigger-type (`triggerType`, legacy
  `trigger_type` normalized on change) filters synced to URL query params
  (changing a filter resets `page` to 1; auto-refresh defaults on), the detail
  page links a child run to its parent run/node and lists its child job runs,
  offers node/downstream rerun with optional parameter overrides, marks reused
  nodes (`复用自 #N`) and warns about stale reuse for `scope: "node"` downstream
  nodes, shows explicit output artifacts, and mounts external/built-in
  `run.detail.actions` and `run.artifact.renderer` slots;
- backfill: `/batch-runs` (批量运行, navigation order 22; internal page id
  remains `backfill`, owned by the disableable `backfill` plugin; component
  `web:batch-runs` requires `api:backfill`; legacy `/backfill` redirects to
  `/batch-runs` preserving query string and hash);
- alerts: `/alerts` (告警中心, navigation order 24, owned by the disableable
  `alerts` plugin; component `web:alerts`, internal page id `alerts`); while
  visible, the page silently refreshes every 15 seconds (`ALERTS_POLL_INTERVAL_MS`
  / `startVisibilityPolling`), pauses when hidden and resumes when visible,
  cleans up on unmount, skips automatic refreshes while an ack is in flight,
  keeps the manual refresh control and shows `最后刷新` time;
- catalog: `/catalog` (navigation, order 30);
- assets: `/files` (navigation label 文件管理, order 35, all authenticated roles,
  owned by the disableable `assets` plugin; internal page id `files`, component
  `web:files` requiring `api:assets`);
- plugins: `/plugins` (navigation, order 40, admin-only, built-in read-only);
- settings: `/settings` (navigation label 设置, order 50, all authenticated
  roles, owned by the non-disableable `settings` plugin; internal page id
  `settings`, component `web:settings`; independent of `admin`, whose plugin
  now exposes only `api:users`/`api:audits`).

In the job editor, job settings present **作业变量** as rows (key, type,
default value or “no default”, required, secretRef and description) for
variables declared in `variableDefs`; legacy `defaultParams` without
definitions appear as rows with inferred types and are preserved until edited.
`secretRef` variables require a server secret name, are string-only and cannot
have a default; legacy `secret: true` without `secretRef` is rejected. The
variable picker lists every declared variable, including declarations without
defaults, with type/required/secret/description markers (never previewing a
secret default; secretRef variables show the reference name only). The run
dialog keeps editing runtime params as JSON (本次运行参数（高级）); secretRef
variables are injected by the server, never displayed and rejected if entered
as same-named override keys, while legacy secret values remain masked as
`***` (unchanged `***` omitted on submit).

Navigation order is jobs 10, runs 20, batch runs 22, alerts 24, catalog 30, files 35,
plugins 40, settings 50, followed by external iframe pages (1000+). Navigation visibility and route
guards use the built-in plugin's `enabled`/`status` from `GET /api/plugins`
(read for every signed-in role) **and** the matching page component
`web:<pageId>` (`enabled`, treating a missing component as available), plus
page role restrictions: a disabled or missing built-in page hides its
navigation entry; root `/` and unavailable pages fall back to the first
available built-in navigation page for the current role and plugin state, then
the first external iframe page, and otherwise render the kernel empty state
(`builtin-pages-empty`: "当前没有可用的功能页面，请联系管理员启用或安装插件。").
`web:jobs` and `web:job-editor` toggle independently, as do `web:runs`,
`web:run-detail`, `web:batch-runs`, `web:alerts`, `web:catalog`, `web:files`
and `web:settings`; `web:batch-runs` requires `api:backfill` (`api:backfill`
must be enabled); `web:alerts` requires `api:alerts`; `web:files` requires
`api:assets` (disable `web:files` before disabling `api:assets`); `web:plugins`
and `web:settings` are read-only. Disabling the `backfill` or `alerts` plugin
removes its routes/page together with its components.
The legacy `/system` path redirects to `/settings` (preserving query string and
hash), so `?tab=info|users|audit` deep links keep working. The Settings page is
provided by the always-active `@epscheduler/plugin-settings` (`web:settings`)
and is available to every authenticated role independently of `admin`; the
header reads 管理用户、查看操作记录，并配置插件。 for admins and 管理个人设置与插件提供的设置。
for other roles. Disabling `admin` removes only `/api/users*` and
`/api/system/audits`; the Settings shell remains. Admins see
three fixed built-in sections in order — 系统概览 (`info`), 用户管理 (`users`)
and 操作记录 (`audit`) — plus a 插件设置 group listing plugin sections from
`GET /api/ext/settings`; non-admins see only plugin sections, default to the
first plugin section, fall back to it for `?tab=info|users|audit` or any
unknown/hidden tab, and make no admin API calls. With no plugin sections,
non-admins see `settings-empty` ("暂无可配置的设置" / "目前没有可配置的插件设置。");
for admins the fallback tab remains `info`. A plugin section tab is keyed
`plugin:<pluginId>:<id>` in `?tab=` and shows the plugin's title/description,
plugin display name, version and package before iframe-embedding the
referenced page with the same sandbox
(`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`, no
referrer) as plugin Web pages;
the host does not execute plugin JS outside the iframe and leaves settings UI
and persistence to the plugin. If the plugin settings list fails, an error
with retry is shown (admin header notes that built-in settings remain usable;
non-admin copy offers retry) and admin built-in sections remain usable.
Sections follow plugin/page lifecycle:
plugin inactive, referenced page absent, or its Web component disabled hides
the section immediately.
External plugin pages referenced by active settings sections (matching
`pluginId` + `pageId`) are hidden from the main sidebar only while the
Settings page is available and the settings list loaded successfully. During
the initial settings request, external entries wait for the result; on a
settings error or when the Settings page is unavailable, external navigation
fails open and entries remain visible. Direct
`/ext/<pluginId>/<pageId>` routes and iframe pages remain available regardless
of navigation visibility, unreferenced external pages remain in navigation,
and extension-page/settings caches refresh after plugin lifecycle/component
actions or user switches. Plugin-provided account settings (for example
账号设置) are reached via 设置 → 账号设置; no main-nav account entry is added,
and the integration adds no database, key or account migration. Plugin pages
can deep-link a section with `/settings?tab=plugin:<pluginId>:<id>` (for
example an `accounts` section).
Pages reached by a disallowed role render the page's own no-permission view.
`/jobs/new` is a new-draft mode: it starts from a local blank draft, and saving
creates the job, updates it and navigates to `/jobs/:code`. External plugin
pages (including `PluginWebPageInfo.roles` allowlists; empty means all
authenticated roles, non-empty is strict with no admin bypass) are listed by
`GET /api/ext/ui` / `GET /api/ext/pages`, filtered server-side by role and
rendered in the iframe host; the Web shell additionally hides disallowed
navigation entries, rejects direct `/ext/<pluginId>/<pageId>` access with a
no-permission view without rendering the iframe, excludes the page from
landing fallback, and refreshes after role/plugin changes. Unavailable or
disallowed external pages use the same fallback, and entries disappear
immediately when the plugin, its web component or role access changes.
External slots use the same-origin iframe + `postMessage` protocol described
under Secrets, triggers and extension slots; the host mounts
`run.detail.actions`/`run.artifact.renderer` on the run detail page (the
`job.settings.sections` kind is listed and role-gated but has no mount yet).
Web DTOs are imported type-only from the SDK contract (`api/types.ts`, no
runtime SDK import); the Vite mock reuses shared pure helpers (job variables,
backfill, extension page/slot normalization, `isRunStatus`/`isTriggerType`,
etc.) instead of duplicating validation logic.

The 文件管理 page (`/files`, navigation order 35) is owned by the `assets`
built-in through component `web:files` (requiring `api:assets`), visible to
every authenticated role. It has two top-level scopes: **作业资源**
(per-job resources; write actions require `edit`, so viewer/operator can
browse jobs but do not see upload/edit/delete; the job scope exposes a jobs
list then each job's directory tree and supports any safe UTF-8 text
extension) and **我的共享** (personal files; existing directory-tree browsing
and upload/edit/delete rules). The personal tree derives directories from
logical paths (for example `jobs/a.py`, `jobs/sub/b.js`, `scripts/c.ts`,
`files/x.py`): the root shows only top-level directories plus any root-level
files without `/`; entering a directory shows only its direct subdirectories
and direct files, with nested levels up to 12 path segments and no recursive
flattening. Directories come before files; directories sort by name ascending
and files by file name ascending. Each directory row shows a folder icon, name
button, full path, type 文件夹, recursive `N 个文件` count and subtree latest
modified time, and opens via the folder name or 进入 action; directory-row
testids are `files-folder-row-{slug}` (+ `data-dir`), `files-folder-{slug}`
and `files-open-{slug}`. The `files-breadcrumb` nav contains root
`files-breadcrumb-root` and cumulative levels `files-breadcrumb-{slug}` to
return to ancestors or root. Summary `files-summary` reads
`当前目录：X 个文件夹，Y 个文件 · 仅你自己可见`; `files-upload-hint` states
`上传的文件保存在 files/ 目录。`. Search placeholder is `搜索当前目录`; it
filters only the current directory's direct subdirectories and direct files
(name/path contains query, case-insensitive), switching directories clears
the query, root search never matches deeper files, and no matches show
`没有找到匹配的文件或目录`. Loading, error/retry, file-row/edit/delete testids
and file-row columns (filename/path, language, size, modified time, actions)
are unchanged; empty root uses `files-empty`/`files-empty-upload`, while an
empty non-root directory uses `files-dir-empty`/`files-dir-empty-upload` with
the breadcrumb still visible and usable. All roles including viewer and
operator can upload local files to `files/<basename>` (all supported code
extensions, basename rules, ≤512 KiB valid UTF-8 without NUL), with the
same-name destructive overwrite confirmation reading the existing SHA-256
and defaulting focus to Cancel (Esc/Cancel no change); this does not grant
job editing rights. **在线编辑** opens the fixed-path editor (full path
read-only, no filename/path editing, language inferred from extension,
SHA-256 conflict protection and unsaved-edit confirmation retained); **删除**
requires a destructive confirmation warning that jobs using the file
(including published ones) may fail next run while historical runs are
unaffected, defaults to Cancel (Esc/Cancel no change), calls
`DELETE /api/assets/code?path=<path>` and refreshes. Successful upload or
overwrite confirmation enters the `files` directory and clears search from
any current directory (uploads always save to `files/<basename>`); upload
failure, overwrite cancel, edit save and delete keep the current directory.
Toolbar refresh keeps the current directory while a full page reload resets
to root (directory state is local, not URL-synchronized); deleting the last
item in a directory stays in that virtual directory showing
`files-dir-empty` with breadcrumbs to ancestors/root.
`GET /api/assets/code/files` is unchanged and still returns flat metadata for
all personal files; directory grouping is Web-page behavior. Disabling
`web:files`, `api:assets` or the assets plugin hides `nav-files` and `/files`
falls back like other built-in pages. Personal scope applies to these files
and runtime execution; it is not a sandbox against trusted plugin/server
code.

The Plugins page (`/plugins`, owned by the read-only `plugins` built-in and
admin-only) has exactly one collapsible 内置插件 group containing all twelve
built-in plugins as flat rows sorted by package name; the group starts
collapsed on every page load (expansion state is local and not persisted) and
uses an `aria-expanded`/`aria-controls` toggle. Other plugins render directly
below as a flat, always-visible list sorted by package name, with no separate
heading, group or empty block; when none are installed, a subtle note reads
"还没有安装其他插件" ("安装后会显示在这里。"). The summary reads
"共 N 个插件（内置 M 个）", appending "，有插件暂不可用" when any plugin is
failed. The detail drawer shows `requires` dependencies (including for read-only built-ins)
and a `plugin-components` section listing components as `node` → `web` → `api`
→ `cli` with type labels (节点/页面/接口/命令), id and a switch
(`plugin-component-<componentId>` /
`plugin-component-toggle-<safeId(pluginName)>-<safeId(componentId)>`);
switches call the component enable/disable API, update `PluginInfo` and
invalidate the plugin catalog and extension page cache so navigation changes
immediately.
They are disabled with a hint while the parent plugin is disabled, read-only
components show "不可停用（只读）", and errors show message plus details.
Each component row also shows `依赖：<labels/ids>` (testid
`plugin-component-requires-<componentId>`), resolving labels from the plugin
catalog and falling back to ids when unavailable; this is shown for read-only
plugins too. Error formatting includes details for
`plugin.component_required_by` (`被以下组件依赖：<plugin> 的 <component>…`),
`plugin.component_dependency_unavailable` (`缺少依赖组件：…`),
`plugin.component_in_use` (`节点 <code> 被作业/运行引用：作业…；运行…`),
plugin-level `plugin.required_by` (merged `被以下插件依赖` +
`被以下组件依赖`), and `plugin.dependency_unavailable` (the toast appends only
`缺少依赖：missing`, where `missing` already includes component ids; the API
still returns `componentMissing` detail entries and the Web UI does not expand
them). Existing messages remain unchanged.

The Web UI is for human operators: copy is concise Simplified Chinese with
consistent terms 作业/节点/运行/修订/连线/插件/设置 (graph nodes are always 节点,
never 步骤), action-verb buttons, errors that say what happened and the next
step, secondary details in tooltips or advanced sections, and safety
confirmations that state consequences and recoverability.

The Vite demo mock (`VITE_USE_MOCK=true`) mirrors the core for the 16 mock
plugins (12 built-in + 4 external), their `requires`, single built-in group/flat third-party list, component dependency resolution and
checks, node in-use protection (with simplified seed data), plugin-level
dependency validation, plugin settings listing (mock settings sections default
to empty and can be injected for UI tests), extension page/slot normalization
and role filtering, and runs `status`/`triggerType` filtering; it imports
shared pure helpers from `utils` (job variables, backfill, extension
pages/slots, format guards) rather than re-implementing them. Mock business API
routes remain ungated for demo purposes.

**CLI (`apps/cli`).** The shell keeps `serve`, `login`, `health`, the global
`--server`/`--token` options, HTTP/output helpers, the `ext` host
(`eps ext list [--json]`, `eps ext <pluginId> <command> [args...]`) and a
built-in CLI module registry. Command modules live under
`apps/cli/src/commands` (for example `commands/plugins.ts` and `registry.ts`);
command groups come from compiled-in modules:
`jobs` (display name `Jobs`) provides `job`, `runs` (`Runs`) provides `run`,
`catalog` (`Catalog`) provides `nodetypes`, and `plugins` (`Plugins`, the
control plane) provides the `plugin` group. Server-declared
plugin CLI commands are contributed by external plugins through
`ctx.extensions.registerCliCommand` and are listed and invoked through
`eps ext`; the compiled-in CLI modules are not listed by `/api/ext/commands`
and are not controlled by server component state. Server CLI commands are
gated by their `cli:<name>` component (hidden from `/api/ext/commands` and
404 from `/api/ext/cli/...` while disabled).

The CLI is for agents: help text is concise imperative English with types,
defaults, environment variables and constraints; structured command results
are deterministic JSON (pretty-printed by `print`), while `eps ext` prints raw
string results unless `--json` is given; errors preserve the HTTP
status, stable error code and server message and may add actionable hints (401
suggests the login command; network failure suggests checking
`--server`/`EPS_SERVER` and that the server is running). Built-in module
metadata display names are English; command names, API endpoints and JSON
shapes are unchanged.

## Code assets and subprocesses

The assets root (`EPS_ASSETS_DIR`, default `<dataDir>/assets`) contains
per-user personal roots `users/<userId>/`. Code-asset APIs and the
`general.code`/`general.script` runtime use only personal scopes; logical
paths remain relative (`jobs/x.py`, `scripts/y.py`, `files/z.py`) and the
`users/<id>/` prefix is internal, never exposed in node configs or API
responses. Other nodes (for example `general.command` relative `cwd`) and
legacy `ctx.assets` consumers still use the shared legacy base root unchanged;
personal isolation covers code/script nodes and the code-asset APIs, not every
asset consumer. Both nodes declare `language` (`python`, `javascript` or
`typescript`) and accept an optional `runtime` command; `general.code` calls
an exported/entry function in a module, `general.script` runs a script file,
and `general.command` executes an arbitrary command/executable. User assets
are not plugins and are not installed through the plugin manager.

Runtime identity is set per run: test runs and retries use the initiating user;
real runs and retries (manual, scheduler, webhook and retry-failed) use the
latest published revision's publisher (`created_by`), regardless of who or
what triggered them; hooks use the same run identity. The optional
`NodeExecutionContext.userAssets` selects this scope; `general.code` and
`general.script` resolve through `ctx.userAssets ?? ctx.assets` and never fall
back to the legacy/shared assets when `userAssets` is present but the file is
missing or the scope unavailable. If the publisher was deleted or no valid
user identity exists, the scope is unavailable: resolve/read/write/delete
throw 403 `asset_owner_unavailable`, lists are empty, and the run fails safely.
Test runs cannot see another user's files.

Job-scoped resources use a separate root/resolver (`job://`, `JobAssetsService`,
`EPS_JOB_RESOURCES_DIR`) and do not change personal `ctx.assets` resolution;
see [job-resources.md](job-resources.md). `general.file_write` remains
personal-only and rejects `job://`; `general.command` keeps shared `ctx.assets`.

The code-asset endpoints are `GET`/`PUT`/`DELETE /api/assets/code` and
`GET /api/assets/code/files`, all with `read` capability: every authenticated
role can manage only their own files; anonymous requests return 401, cookie
PUT/DELETE require CSRF, and cross-user access returns 404/no data or
conflicts without leaking or modifying another user's file (including for
admins). GET/PUT response shapes and the file-list response
`{items:[{path,bytes,modifiedAt}]}` are unchanged; validation (paths,
supported extensions, UTF-8/no NUL, 512 KiB, atomic writes, SHA-256 conflicts)
is unchanged and applies inside the caller's personal scope. The file list
still returns only supported code extensions, recursively, sorted by path code
points, skipping symlinks/non-regular/unsafe/unreadable entries with
`maxFiles=2000`, `maxDepth=12`, and never includes content or SHA-256. DELETE
returns 204, audits `asset.delete` with target path and details `{path}` after
success only, and uses the same errors (missing/non-string path 400
`invalid_request`; invalid path/symlink/non-regular 400 `invalid_asset_path`;
unsupported extension 422 `asset_unsupported_type`; missing file 404
`asset_not_found`). `api:assets` gates every route (404 when disabled or when
the assets plugin is off); there is no separate upload endpoint. Successful
PUT still audits `asset.write`; content never enters audit records or logs.
Files are read at execution time, so saved edits apply to later runs even when
the revision is unchanged.

Legacy migration runs once at startup after the administrator seed: it copies
(never moves or overwrites) every regular safe legacy file under the base root
— excluding top-level `users/`, the marker `.legacy-assets-migrated-v1`, stale
`.eps-asset-write-*.tmp` files, symlinks, non-regular, unsafe or unreadable
entries — into the personal roots of existing users whose current role is
`admin` or `editor`, plus existing users whose username appears in
`job_revisions.created_by`. Relative paths are preserved and existing
destination files are skipped. The marker is written after the attempt even
with partial failures, so later startups neither recopy nor resurrect deleted
copies; legacy files stay on disk but personal APIs never serve the base root.
Startup logs a summary. This uses a filesystem marker, not a new database
migration.

In the Web inspector for `general.code` and `general.script`, the raw
`module_path`/`path` field is hidden; a 代码文件 / 脚本文件 section shows the
current filename and logical path (or empty state) and, for users who can edit
the job, **上传文件**, **选择已有文件**, **在线编辑** and a **管理我的文件**
link to `/files`. Read-only job roles see only the current file/empty state,
with no actions or raw path input; the online-editor modal in node mode takes
a filename only (resolved under `jobs/` or `scripts/`), requires
reopen/create when the name changes, keeps SHA-256 conflict protection and
unsaved-edit confirmation, and saves apply immediately to later runs including
published jobs. Node uploads use the existing PUT endpoint, must match the
node language extension (no automatic conversion), be valid UTF-8 without NUL
up to 512 KiB, and target `jobs/<basename>` (code) or `scripts/<basename>`
(script) in the user's personal scope; same-name overwrite needs the
destructive confirmation using the existing SHA-256, and the draft is marked
dirty only when the path changed. The picker lists only the user's own files
and filters to language-compatible extensions. In the 文件管理 page
(`/files`, owned by assets builtin via `web:files` requiring `api:assets`), the
user browses a directory tree derived from logical paths (root top-level only,
direct children per directory up to 12 segments, directories before files,
breadcrumb navigation, search scoped to the current directory); all
authenticated roles including viewer/operator can upload to
`files/<basename>` (all supported code extensions, basename, ≤512 KiB valid
UTF-8 without NUL, overwrite confirmation defaulting to Cancel and using the
current SHA-256), edit a fixed path (full path read-only, no filename/path
editing, language inferred from extension, conflict protection and unsaved
confirmation retained), and delete after a destructive confirmation warning
that jobs using the file (including published ones) may fail next run while
historical runs are unaffected (Cancel/Esc makes no change; DELETE then
refresh). Successful upload or overwrite confirmation enters `files/` and
clears search; upload failure, overwrite cancel, edit save and delete keep the
current directory. Toolbar refresh keeps the current directory while a full
page reload resets to root; deleting a directory's last item keeps that
virtual directory visible with `files-dir-empty` and usable breadcrumbs. The assets plugin's `/api/assets/code` and `/api/assets/code/files`
host routes are owned by the built-in assets plugin;
`/api/runtime-environments` is owned by the built-in catalog plugin. The
per-user scope is API/runtime isolation, not a sandbox against trusted
plugin/server code.

Python runs through the configured Python interpreter (`runtime`, then
`EPS_PYTHON`, then the platform default). JavaScript runs through Node;
TypeScript uses Node 24's built-in type transformation (`--experimental-transform-types`),
which supports type annotations, interfaces, type aliases and enums but not
`tsconfig` path aliases or JSX. The default Node runtime is `EPS_NODE` or the
Node binary running the server. `runtime` may point at an operator-configured
interpreter/runtime such as a Python virtual environment or a specific Node.js
installation; the web form lists options exposed by
`GET /api/runtime-environments`. `runtime` is a single executable name or
path (not a shell command with arguments). Default runtime selection is empty
in the stored config so the server default can change without rewriting jobs.

Adding another language later extends the language enum and the matching
validation/runtime adapter in these built-in nodes (or is contributed as a
separate node/plugin with its own schema). `general.command` remains the
generic escape hatch for arbitrary commands.

Subprocess nodes run with bounded output capture, timeouts and process-tree
termination. That is a reliability boundary for job code, not a sandbox for
untrusted plugins or hostile code.

## Trust model

Plugins execute in the server process with the server account's privileges.
The manifest `permissions` list is disclosure for the install confirmation,
not enforcement. An installed plugin can read the server environment
(including `EPS_GITHUB_TOKEN`), the SQLite database and the filesystem, and
can inject any service exposed on the Cordis context. The composition root
decides which plugins are loaded; it is not more privileged than plugin code.
Only administrators should install plugins, and only from trusted
repositories. Running EPScheduler under a dedicated operating-system account
or container is the way to obtain a real isolation boundary.

Plugin server code and plugin-contributed Web pages are trusted alike. Web
pages are served same-origin from the plugin's `web/` directory and run in an
iframe with the signed-in user's session, so they can call plugin API routes
with that user's capabilities. The host enforces authentication, capability
checks and CSRF on cookie-authenticated writes for those routes, and serves
assets only from active plugins' `web/` directories with strict path and
symlink checks. Settings sections embed the same plugin Web pages in the
Settings iframe with the same sandbox and trust rules; `/api/ext/settings`
exposes section metadata (title, description, referenced page url/path/label)
to authenticated roles and only lists active plugins whose referenced Web
component is enabled. Only install trusted plugins.

External slots are listed with strict page/slot role allowlists (admin has no
bypass) and, when page-backed, render that plugin's Web page in the
same-origin sandboxed iframe with the same trust rules; slots without a page
are not mounted. Slots are removed with their owner, referenced-page
unregistration, or disposer.

Built-in plugins (general, nodes, assets, jobs, runs, backfill, alerts,
scheduler, catalog, plugins, settings and admin) are trusted host code loaded
by the plugin manager or the composition root; only built-in owners may
register full host routes. The read-only built-ins (general, nodes, plugins,
settings) cannot be disabled through the API; disableable built-ins (assets,
jobs, runs, backfill, alerts, scheduler, catalog, admin) can be enabled or
disabled, persist that choice in `builtin_plugin_state`, and lose their host
routes and any compiled console pages while disabled. Disabling a
built-in releases its derived plugin id: an external plugin with the same
derived id but a different package name can take over only extension routes
(`/api/ext/api/<id>/*`), iframe pages and CLI commands; it never takes over
the built-in host routes or compiled console pages. Disableability and
extension-surface replacement do not mean the built-in as a whole can be
replaced; built-in host routes/pages return only when the built-in is enabled
again (after the conflicting external plugin is disabled or removed).
Component-level enable/disable is an admin-only, audited availability gate
(`POST /api/plugins/components/*`), not a sandbox: plugin code remains loaded
and other components continue running. Disabling a node component is blocked
while any published revision or `pending`/`running` run references it
(`plugin.component_in_use`); disabling a required component or plugin is
blocked by `plugin.component_required_by` / `plugin.required_by`, without
terminating existing runs. `PluginInfo.components` (including labels, `requires`
and state) is
readable by every authenticated role; keep sensitive details out of labels.
`GET /api/plugins` is readable by every authenticated role and exposes
`source`, `error`, permissions, node metadata and components for
installed plugins: do not store secrets or sensitive configuration in plugin
metadata, component/settings labels or error text, and run only trusted
plugins in a controlled deployment.

GitHub credentials come from the server environment (`EPS_GITHUB_TOKEN`) or
the system git credential helper. They are never accepted in a persisted URL
or written to logs, audit or the database.

## Deployment assumptions

The first release supports one server process per SQLite database. It is not
an active/active or distributed scheduler. SQLite WAL and a busy timeout are
enabled; the scheduler claims due work transactionally so a second process
would still not be a supported deployment.

`EPS_JOB_RESOURCES_DIR` (default `<dataDir>/job-resources`) must be included
in backups and deployment copies together with `EPS_DATA_DIR`; it is
git-ignored and never part of a tracked directory. On upgrade, migration v4
(job resources) and migration v5 (job ownership/authorizations) are applied
idempotently and existing personal files are untouched.

Some internal deployment hosts have no GitHub egress. Plugin installation
therefore also supports an offline bundle created on a connected machine
(`eps plugin fetch`) and installed on the target with the same digest,
compatibility and manifest verification. TLS is expected to be terminated by
a reverse proxy in production; set `EPS_COOKIE_SECURE=1` when serving over
HTTPS. The default local HTTP mode is for development and trusted networks.
