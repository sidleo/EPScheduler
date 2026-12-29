# Security Policy

English | [简体中文](SECURITY.zh-CN.md)

## Trust model

EPScheduler plugins execute in the server process with the privileges of the
server account. Installing a plugin is equivalent to running that
repository's code on the host. The permissions listed in a plugin manifest
are shown to the operator for informed consent; they are **not** enforced by
a sandbox.

Only install plugins from repositories you trust. For stronger isolation,
run EPScheduler under a dedicated operating-system account or container and
limit its filesystem, network and credential access.

Job code, scripts and commands run in bounded child processes. That protects
the scheduler event loop and allows cancellation, but it is not a sandbox for
untrusted plugins.

Extension providers registered through host SPIs execute in the host process
with the server account's full privileges and trust:
`SecretProvider` implementations run in `ctx.secrets` and can supply secret
values; `TriggerProvider` implementations run in `ctx.triggers` and can start
runs through `ctx.runner.startRun({triggerType: "plugin", ...})`;
`AlertProvider` implementations run in `ctx.alerts` and can supply and
acknowledge alert feeds. Registering any provider is equivalent to running
trusted code in the host; tolerated provider failures are reliability handling,
not a sandbox. Register providers only from trusted plugins.

Node `output` and error messages are visible to authorized users and are not
automatically redacted; logs scrub resolved `secretRef` strings, and run
parameters/audit details mask secrets as documented in the API contract, but
credentials must never be written to outputs or errors. Artifacts are only the
explicit `output.artifacts` array; the host stores it verbatim, does not
validate URLs or store files, and the Web console renders only explicit
`http:`/`https:` URLs. There is no core artifact store under the data directory.

agent access tokens are credentials like session tokens: the server stores only
their SHA-256 hashes in `ai_tokens` (rows are deleted with the owning user),
and the plaintext is returned once by the creation response. A token
authenticates as its creator through `Authorization: Bearer` with the same
role and job visibility, has no fixed expiry, and can be listed or revoked by
that user from the "Agent 接入" icon next to the user avatar in the top bar, the Web user menu, or through
`/api/auth/ai-tokens`. Changing the
password or logging out does not revoke tokens automatically; disabling the
user revokes all of their agent access tokens.

Agent access tokens cannot list, create or revoke agent access tokens; token
management requires a login session, so a leaked token cannot mint a
replacement token that survives revocation.

The public Agent Skill download (`GET /api/agent/skill/manifest`,
`GET /api/agent/skill/download`) contains only the skill instructions, API
reference and CLI bundle for the running version — no credentials, user data
or installed-plugin list. The bundled CLI keeps each named instance's base URL
and agent token in `~/.eps/config.json` (mode 0600; `EPS_CONFIG_DIR` overrides
the directory). Prefer `--token-stdin` over `--token`, and never write tokens
into skill files, job configurations, logs or repositories. The dialog's
one-time setup prompt contains the token; send it only to the intended agent
and do not save or reuse it as a permanent prompt. Keep each base URL + token
pair bound to one instance.

## Plugin extensions

Plugin server code runs in the host process and is trusted once installed.
External plugin source code is not stored in this repository; it lives in
separate repositories/directories (for example the sibling `EPScheduler_feishu` repository). Installed copies of external plugins
live under `<EPS_DATA_DIR>/plugins/` (default `data/plugins/`, git-ignored and
not committed). Treat every installed plugin package as trusted host code.
Plugins can also contribute same-origin Web pages, slots, server API routes
(`/api/ext/api/<pluginId>/*`), CLI commands (`/api/ext/cli/...`) and settings
sections backed by their Web pages. The host
authenticates each request, enforces the route's declared capability and
requires the CSRF header for cookie-authenticated writes; Bearer-authenticated
writes are exempt. Plugin API routes and CLI commands execute in the host
process with the plugin's full privileges.

The server also ships twelve built-in plugins: general, nodes, assets, jobs,
runs, backfill, alerts, scheduler, catalog, plugins, settings and admin. The
server loads the general node pack directly; the component-based built-ins are
loaded in-process by the plugin manager, while `plugins` and `settings` are
metadata-only entries (the compiled settings page belongs to `settings`). Only
built-in plugins may
register full host routes under `/api/*` (and public `/webhook/*`); the host
enforces each route's declared capability and CSRF rules, except that
explicitly public webhook routes skip authentication. Read-only
built-ins (general, nodes, plugins, settings) cannot be disabled; disableable
built-ins (assets, jobs, runs, backfill, alerts, scheduler, catalog, admin)
can be enabled or disabled, with the choice persisted in
`builtin_plugin_state` (migration v2). Disabling one removes its host routes
and any compiled console page it owns while the kernel and remaining plugins
keep running. Dependencies declared in `requires` block
disabling a still-required plugin (409 `plugin.required_by`) and enabling with
missing active dependencies (409 `plugin.dependency_unavailable`), without
cascading.

A disabled built-in releases its derived plugin id, allowing an external
plugin with a different package name but the same derived id to replace it for
extension routes (`/api/ext/api/<id>/*`), iframe pages (`/ext/<id>/*`) and CLI
commands. The replacement does not restore the built-in host routes or
compiled console pages and runs with the full trust of any installed plugin;
enabling the built-in while such an external plugin is active fails with 409
`plugin.extension_id_conflict`, and same-name packages remain reserved. Review
replacements deliberately and install only trusted plugins.

Component-level enable/disable is a separate admin-only, audited availability
gate (`POST /api/plugins/components/enable|disable`), persisted in
`plugin_component_state` (migration v3; an old v3 "account providers" row is
relabelled idempotently and legacy tables are retained). It is not a sandbox:
the plugin code remains loaded and its other components keep running. Disabling
a component required by enabled components of active plugins is blocked with
409 `plugin.component_required_by`; disabling a `node:*` component referenced
by any published revision (all history, including disabled jobs) or a
`pending`/`running` run is blocked with 409 `plugin.component_in_use` without
terminating runs; enabling a component with missing required components is
blocked with 409 `plugin.component_dependency_unavailable`. Plugin-level
enable/disable also validates component dependencies (`plugin.required_by`
includes `componentDependents`; `plugin.dependency_unavailable` includes
`componentMissing` and rolls back failed enables). `canDisable: false`
components (for example `web:plugins`) remain enabled. Disabled components
make their routes, pages, CLI commands and node types unavailable immediately
while the parent plugin stays active. Migration v4 adds job resources and migration v5 adds job ownership/authorizations; component gating itself remains on v3.
Dependency validation also runs on activation during `install`,
`install-bundle` and `install-upload`, on `rollback`, and at startup (`init`):
failed installs are rolled back to an inactive failed record (no
extensions/nodes exposed), failed rollbacks restore the previous active version
(or leave the plugin failed), startup external plugins missing dependencies are
marked failed/disabled, and built-in components missing required components are
persisted disabled in `plugin_component_state`. Inferred component caches are
replaced by the fresh set (including empty) while an owner is active, so
upgrade/rollback cannot leave stale components advertised as available.

Plugin Web pages are served from the active plugin's `web/` directory at
`/api/ext/assets/<pluginId>/*` and rendered in an iframe with
`allow-scripts allow-same-origin` (plus form, popup and download allowances)
and no referrer. They run on the same origin with the signed-in user's session
and can call `/api/ext/api/<pluginId>/*` with that user's capabilities. They
are therefore trusted like the plugin's server code, not sandboxed from the
host origin or the user's session; only install trusted plugins. Assets are
limited to active plugins' `web/` directories and an allowlist of MIME types,
with strict path checks that reject traversal and symlinks.

Plugin settings sections embed the referenced plugin Web page in the Settings
page iframe with the same sandbox and trust rules (plugin code and page UI are
trusted like the plugin's server code). The host only lists sections and
embeds the page; UI and persistence remain plugin-owned.
`GET /api/ext/settings` is readable by every authenticated role (anonymous
401) and exposes section metadata only for active plugins whose referenced Web
page component is enabled; disabling the plugin or that component hides the
section immediately.
The Settings page (`/settings`) belongs to the always-active built-in
`settings` plugin (`web:settings`, non-disableable) and is available to every
authenticated role independently of `admin`; disabling `admin` removes only
its `/api/users*` and `/api/system/audits` APIs and leaves the Settings page in
place. Admins see built-in system sections plus plugin settings sections;
non-admins see only plugin settings sections and make no admin API calls.
Hiding referenced external plugin pages from the main navigation is a UI
convenience, not an access-control boundary: direct `/ext/<pluginId>/<pageId>`
routes and iframe pages remain reachable while their plugin is active, and
navigation fails open on settings errors or when the Settings page is
unavailable. This integration adds no database, key or account migration.

Plugin slots are contributed through `ctx.extensions.registerSlot` and listed
by `GET /api/ext/slots` only for active owners. A slot with a `pageId` is
rendered from the referenced plugin Web page in the same-origin sandboxed
iframe with the same trust rules as other plugin pages; slots without a page
are not mounted. Page and slot `roles` allowlists are strict: an empty list
allows every authenticated role, a non-empty list excludes everyone else, and
admins get no bypass. Slots disappear when their owner is disabled, removed or
cleared, when the referenced page is unregistered, or when their disposer
runs; page/component/role gating hides them from listings and mounting.

Personal code assets provide per-user API/runtime scoping, not a sandbox
against trusted plugin or server code: plugins with server filesystem access
can still read anything the server process can read. The assets root keeps
personal directories under `users/<userId>/`; logical paths (`jobs/...`,
`scripts/...`, `files/...`) never expose that prefix. All code-asset endpoints
(`GET`/`PUT`/`DELETE /api/assets/code`, `GET /api/assets/code/files`) require
an authenticated session with the `read` capability and operate only on the
caller's own scope: any role may manage its own files, anonymous requests
return 401, cookie-authenticated PUT/DELETE require CSRF, and cross-user
access resolves inside the caller's scope and returns 404/no data or
conflicts without leaking or modifying another user's file (including for
admins; there is no admin bypass). All routes are gated by `api:assets` (404
when disabled or the assets plugin is off), and there is no separate upload
endpoint: Web uploads reuse PUT with path/extension/UTF-8/no-NUL/512 KiB
validation, personal targets (`jobs/`/`scripts/` in the node inspector;
`files/` in the file manager), and same-name overwrite confirmation sending
the existing SHA-256 while the server keeps optimistic conflict protection.
`GET /api/assets/code/files` returns metadata only (`path`, `bytes`,
`modifiedAt`; never content or SHA-256), lists only the caller's files,
skips symlinks/non-regular/unsafe/unreadable entries, and is bounded by
`maxFiles=2000`/`maxDepth=12`. Successful PUT audits `asset.write`;
successful DELETE (204) audits `asset.delete` with target path and details
`{path}`; failures are not audited and content never enters audit records or
logs. Existing audit redaction rules and job-editing RBAC are unchanged.
The 文件管理 page (`/files`, `web:files` component requiring
`api:assets`, all authenticated roles) has two scopes: **作业资源**
(job-scoped resources; any safe UTF-8 text file; write actions require
`edit`, are audited and are hidden from roles without edit permission, while
the server still rejects unauthorized writes) and **我的共享** (personal
files; every role may upload/edit fixed paths/delete only its own files).
Personal deletion warns that jobs using the file may fail next run while
historical runs are unaffected. Job resource writes require the job `edit`
capability and follow the job-resource rules below rather than personal ownership. Read-only job roles in the node inspector see only the
current file and no actions; file-management permission does not grant job
editing rights. Disabling `web:files`, `api:assets` or the assets plugin hides
`nav-files` and APIs return 404.

Job ownership and access control (migration v5) adds a real-account
owner (`jobs.owner_user_id`) and explicit `job_authorizations` rows. The v5
`ALTER TABLE jobs ADD COLUMN owner_user_id` and the one-time legacy-owner
backfill run in the same transaction. For non-admins, job lists and every
job-scoped read surface — revisions, job resources and archives,
runs/logs/events, backfills, alerts, and the job/run counts in
`/api/system/stats` — include only jobs with a valid owner account that the
caller owns or is authorized for; hidden jobs return 404 on direct access.
Visibility requires a valid owner account: a job without one (legacy owner
text matching no username, or a deleted owner) is admin-only, and other
users' authorization rows are retained but inert while unowned; they become
effective again after a valid owner is assigned. Admins may still appear in
the authorization list without changing their effective permissions.
Visibility does not grant capabilities: editing/job mutations still require
`edit`, and manual runs/stop/retry/rerun/backfill still require `run`;
authorization never elevates the role. Only the current owner or an admin may
change the owner or authorization list via `PUT /api/jobs/:code/access` (the
owner may manage access even without edit/run capability; admins bypass all
job checks). Job access management and other job writes re-check
visibility/ownership inside the per-job FIFO lock, so queued requests after a
concurrent ownership transfer or grant revocation are rejected; access changes
do not recompute schedules. Deleting a user clears that user's owned-job
`owner_user_id` rows and its own authorizations in the same transaction as the
user deletion (other users' grants remain, inert while unowned). Scheduler,
webhook and hook triggers do not consult the job ACL, so automatic runs
continue if the owner is deactivated or deleted. Alert acknowledgement by
non-admins requires the key to exist in their currently visible active/history
feed; hidden and unknown keys both return 404 `alert_not_found` (admins keep
the legacy unknown-key behavior). Each `/api/events` event re-authenticates
the session and reloads the current role, so deactivation, deletion, session
expiry or role downgrade takes effect immediately on an open stream; hidden
job events are dropped. Job archives snapshot the owner/authorizations and
restore preserves them for existing accounts. Only true pre-v5 manifests
(whose `job` object has no `owner_user_id` property) fall back to matching the
old free-text owner; modern manifests whose `owner_user_id` is null or points
to a deleted account restore unowned, with restored grants inert until a valid
owner is assigned. Like the personal asset scope, this is API/runtime access
control, not a sandbox against trusted plugin or server code.

Job resources (`job://`, `EPS_JOB_RESOURCES_DIR`, default
`<dataDir>/job-resources`) are trusted data, not a sandbox. Job resource
routes require an authenticated session with job `read`/`edit` capabilities
(admins bypass owner/authorization checks but still use job-scoped routes); GET uses `read`, while resource
mutations, copy, migrate and archive restore use `edit`; export keeps `run`
and import uses `edit`. Paths are validated safe relative POSIX paths (no
absolute/drive/`..`/backslash/control characters/unsafe Windows names; at most
12 segments and 240 characters); symlink traversal and file/directory
collisions are rejected; content is strict UTF-8 text without NUL and limited
to 512 KiB per file, 2,000 files and 32 MiB per job. Draft edits, publish,
rollback, delete, copy, migrate and import are serialized by a per-job async
mutex; publish re-reads the draft under the lock and writes revision/resource
rows atomically, removing failed snapshots/staging. Published snapshots are
read-only to nodes: `general.file_write` rejects `job://` with
`job_resource_read_only`, and real runs with a missing/corrupt referenced
snapshot fail with 409 `job_resource_missing` and never fall back to draft or
personal files. Delete archives draft/revision resources before removing the
DB row (rolling back on failure); restore is disabled, has no webhook token
and refuses an existing code. Audit actions (`job.resource.create/update/
delete/migrate`, `job.copy`, `job.resource.archive/restore`, plus publish/
rollback digests) contain paths, hashes and counts, never content. Do not
store secrets in job resources; include `EPS_JOB_RESOURCES_DIR` in backups
with `EPS_DATA_DIR` (it is git-ignored).

Execution identity uses optional `NodeExecutionContext.userAssets`: test runs
and retries use the initiating user, while real runs and retries (manual,
scheduler, webhook, retry-failed) use the latest published revision's
publisher (`created_by`) regardless of trigger; hooks use the same identity.
`general.code` and `general.script` resolve personal paths through
`ctx.userAssets ?? ctx.assets` and never fall back to the shared/legacy root when `userAssets` is
present but the file is missing or the scope unavailable; `job://` references use the run's
read-only `jobAssets` resolver (draft for tests, published snapshot for real runs) and
`job_asset_unavailable` when no job context exists. Deleted or invalid
publishers/identities yield an unavailable scope: resolve/read/write/delete
throw 403 `asset_owner_unavailable`, lists are empty, and execution fails
safely. Test runs cannot see other users' files. Other nodes (for example
`general.command` with a relative `cwd`) and legacy `ctx.assets` consumers
remain on the shared legacy base root; only code/script personal assets and
the code-asset APIs are isolated.

Legacy migration runs once at startup after the administrator seed using
filesystem marker `.legacy-assets-migrated-v1` (this legacy-copy step adds no database migration; migration v4 is for job resources and migration v5 is for job ownership/authorizations).
It copies (never moves or overwrites) every regular safe legacy file under
the base root — excluding top-level `users/`, the marker, stale
`.eps-asset-write-*.tmp` files, symlinks, non-regular, unsafe or unreadable
entries — preserving relative paths into personal roots of existing users
whose current role is `admin` or `editor`, plus existing users named in
`job_revisions.created_by`. Existing files are skipped; the marker is written
even after partial failures, so later startups do not recopy or resurrect
deleted copies. Legacy files remain on disk but personal APIs never serve the
base root; a summary is logged.

Built-in console pages (jobs including its job editor, runs, backfill, alerts,
catalog, assets/files, plugins and settings) are compiled into the Web app and
are trusted host code; admin has no compiled page or `web:system` component
and exposes only `/api/users*` and `/api/system/audits`. `GET /api/plugins` is readable by
every authenticated role and exposes plugin metadata including `source`,
`error`, `permissions`, `requires`, nodes and `components` (ids, labels,
`requires` and state): do not put secrets or sensitive configuration in plugin
metadata, component/settings labels, schema `x-help` hints or error text, and
install only trusted plugins in a controlled deployment. Schema `description`
is technical API documentation and is not rendered by the Web form.

Plugins that implement account or credential features own their storage,
encryption keys, backups and any environment configuration; the core stores no
accounts and current migrations (v1–v5) create no account tables.

## Credentials

- Never commit `.env`, tokens, passwords, private keys, service-account files
  or real customer data.
- GitHub installation credentials are read from `EPS_GITHUB_TOKEN` or the git
  credential helper and are never stored in job definitions, plugin records
  or audit logs.
- Credentials are passed to nodes by reference. Audit records redact keys
  whose names indicate secrets.
- Secret references resolve in order from in-memory overrides
  (`ctx.secrets.set`), registered `SecretProvider`s in registration order, then
  `EPS_SECRET_*` environment variables; a throwing provider is skipped and
  later providers/environment variables still resolve. `SecretProvider`s are
  trusted host-process code. Resolved values are never persisted; read
  surfaces and logs mask them as documented, while node `output` and error
  messages are not automatically redacted.

## Release checks

Before a public release:

- run the full test suite and independent test suite;
- scan the working tree and complete git history for credentials and private
  business data;
- verify the release artifacts with a clean clone;
- review changes to the plugin installer, authentication, CSRF, file
  extraction, subprocess handling, provider SPIs and extension slot/role
  gating.

## Reporting a vulnerability

Please report vulnerabilities privately to the maintainers through GitHub's
private vulnerability reporting on the repository rather than opening a
public issue. Include affected version, reproduction steps and impact. Do not
include live credentials or production data; rotate any exposed secret
immediately.
