# EPScheduler v1 HTTP Contract

English | [简体中文](api-contract.zh-CN.md)

This contract is shared by the server, CLI, web UI and independent tests.
Fields and query parameters are camelCase. Times are ISO 8601 UTC strings
(`Z`) in storage/API; timezone rules apply only to scheduling. Errors use:

```json
{ "error": { "code": "invalid_request", "message": "human readable", "details": null } }
```

HTTP status codes: 400 invalid input, 401 unauthenticated, 403 forbidden/CSRF,
404 not found, 409 conflict, 413 payload too large, 415 unsupported archive,
422 schema validation, 429 rate limited, 500 internal, 502/503/504 upstream
plugin source unavailable (503 `skill_unavailable` when the built Agent Skill
archive is absent).

Paginated list endpoints (`GET /api/jobs`, `GET /api/runs`, `GET /api/system/audits`)
accept `page` (default 1) and `size` (default 20, max 200) and return
`{items, total, page, size}`. Other list endpoints return an unpaginated
`{items}` shape as documented in their sections.

Stable error codes include `invalid_request`, `unauthenticated`, `forbidden`,
`csrf_failed`, `not_found`, `conflict`, `revision_dirty`,
`revision_missing`, `host_version_mismatch`, `plugin_version_mismatch`,
`plugin_unavailable`, `plugin.already_installed`,
`plugin.unsupported_url`, `plugin.unreachable`, `plugin.private_repository`,
`plugin.no_release`, `plugin.invalid_index`, `plugin.digest_mismatch`,
`plugin.release_mismatch`, `plugin.incompatible`, `plugin.invalid_package`,
`plugin.duplicate_node`, `plugin.activation_failed`, `plugin.active_runs`,
`plugin.referenced_by_revision`, `plugin.upload_too_large`,
`plugin.unsupported_archive`, `plugin.upload_expired`,
`plugin.builtin_readonly`, `plugin.builtin_name_reserved`,
`plugin.builtin_conflict`, `plugin.extension_invalid`,
`plugin.extension_conflict`, `plugin.extension_id_conflict`,
`plugin.dependency_unavailable`, `plugin.required_by`, `plugin.disabled`,
`plugin.component_not_found`, `plugin.component_readonly`,
`plugin.component_required_by`, `plugin.component_dependency_unavailable`,
`plugin.component_in_use`, `skill_unavailable`, `alert_not_found` and `internal_error`.
Asset editing adds `invalid_asset_path`, `asset_not_found`,
`asset_unsupported_type`, `asset_too_large`, `asset_not_text`,
`asset_conflict` and `asset_owner_unavailable` (unavailable personal
execution scope).

## Agent skill

- `GET /api/agent/skill/manifest` requires no authentication and returns
  `{version, filename, bytes, sha256, downloadUrl}` with `cache-control: no-cache`.
  `version` is the running server version, `filename` is
  `epscheduler-skill-<version>.zip`, `downloadUrl` is
  `/api/agent/skill/download`, and `bytes`/`sha256` describe the ZIP archive.
- `GET /api/agent/skill/download` requires no authentication and returns the ZIP
  archive as `application/zip` with `content-disposition: attachment;
  filename="epscheduler-skill-<version>.zip"`, the exact `content-length` and
  `cache-control: no-cache`. The archive contains `epscheduler/SKILL.md`,
  `epscheduler/scripts/eps.mjs` (a single-file ESM `eps` CLI) and
  `epscheduler/references/api.md` (the HTTP reference for this version). It
  exposes no credentials, user data or installed-plugin list. When the archive
  is not built into the server package, both routes return 503
  `skill_unavailable`. An explicitly configured archive path that is missing,
  unreadable, or not built for the running server version fails startup instead
  of serving a stale archive.
- The skill version follows the server release. Its bundled CLI requires
  Node.js 24 or newer and stores named instances in `~/.eps/config.json` (mode
  0600; override the directory with `EPS_CONFIG_DIR`). `eps instance add <name>
  --server <url> --token <token>|--token-stdin [--use] [--replace]` validates
  an agent token with `GET /api/auth/me` before saving; an existing name is
  rejected unless `--replace` is passed. `instance list`, `instance use <name>`
  and `instance remove <name>` manage instances, and a command can target one
  with `--instance <name>`. `eps api <METHOD> <PATH> [--body <json>]` calls any
  endpoint with the selected instance's stored token, and `eps skill
  check-update [--all]` compares the bundled CLI version with each instance's
  manifest (`updateAvailable` reports a newer server skill; unreachable
  instances are reported per instance as `error`). `eps login` stores a session
  token for a named instance. Explicit `--token` overrides the selected
  instance token; `EPS_SERVER`/`EPS_TOKEN` are fallback settings. An explicit
  `--server` targeting another origin does not reuse the selected instance's
  stored token.
- Signed-in users download the skill and manage Agent access tokens from the
  Web "Agent 接入" dialog (top-bar icon next to the user avatar, also in the
  user menu). Tokens remain manageable through `/api/auth/ai-tokens`. After
  creating a token, the dialog can copy a one-time setup prompt containing the
  skill download URL, instance URL, suggested instance name and token.

## Auth and roles

Roles: `admin`, `editor`, `operator`, `viewer`.

- `POST /api/auth/login` body `{username, password}`. Sets an HttpOnly
  `eps_session` cookie (`SameSite=Lax`, `Path=/`, 30-day max age, `Secure`
  when `EPS_COOKIE_SECURE=1`) and a readable `eps_csrf` cookie. Returns
  `{user, csrfToken, accessToken}`. `accessToken` can be sent as
  `Authorization: Bearer <token>` by CLI/agents. Session tokens are random
  opaque values stored hashed in SQLite; logout revokes the session.
- `GET /api/auth/me` returns `{user, csrfToken}`.
- `POST /api/auth/logout` clears the session.
- `POST /api/auth/change-password` (any active session, own password only)
  body `{currentPassword, newPassword}` → `{ok:true}`. The current password
  must match (`400 invalid_current_password` otherwise); the new password
  follows the same at-least-6-character policy as user creation/reset. The
  current session stays valid, all other sessions of the user are revoked,
  and a successful change is audited as `auth.password.change`. Cookie
  requests require CSRF; Bearer requests do not.
- `GET /api/auth/ai-tokens` (active login session only; own tokens only) →
  `{items: [{id, name, createdAt}]}`, newest first; never returns plaintext
  tokens or hashes.
- `POST /api/auth/ai-tokens` (active login session only; own tokens only) body
  `{name}` (1–100 characters after trimming, otherwise 400 `invalid_request`)
  → 201 `{id, name, createdAt, token}`. `token` is a random opaque value
  prefixed with `eps_ai_`, returned only once in the creation response; the
  server stores only its hash. The token carries the owning user's role and
  job visibility, works long-term as `Authorization: Bearer <token>`, has no
  fixed expiry, and Bearer writes need no CSRF header. Creation is audited as
  `auth.ai_token.create` (target is the token id, details `{name}`, never the
  token).
- `DELETE /api/auth/ai-tokens/:id` (active login session only; own tokens only) → 204; a missing token or
  one owned by another user returns 404 `not_found`. Revocation takes effect
  immediately and is audited as `auth.ai_token.revoke` (target is the token
  id).
- Changing the password or logging out does not revoke existing agent access
  tokens. Disabling the user revokes their agent access tokens (old tokens stay
  invalid after re-enabling), and deleting the user removes them. Only hashes
  are stored, so plaintext tokens cannot be viewed again.
- Agent access tokens cannot list, create or revoke agent access tokens; those
  management routes require a login session (cookie or login access token) and
  return 403 `forbidden` for an agent access token.
- Cookie-authenticated writes require `x-csrf-token` equal to `csrfToken`.
  Bearer-authenticated writes do not need a CSRF header. CSRF and webhook
  token comparisons are constant-time.
- Password hashing uses a memory-hard salted hash (`scrypt`). The local
  development seed is `admin` / `admin123` unless overridden by
  `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD`; deployments MUST change it.
  Repeated failed logins are throttled in memory per username and source IP.
- Login responses are identical for unknown users and wrong passwords.
- `user` shape: `{id, username, displayName, role, active}`.

Capability matrix (anything not listed is denied):

| Capability | viewer | operator | editor | admin |
|---|:--:|:--:|:--:|:--:|
| Public: `/api/health`, `POST /api/auth/login`, `GET /api/agent/skill/manifest`, `GET /api/agent/skill/download` | ✓ | ✓ | ✓ | ✓ |
| `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/change-password` (any active session; own password only) | ✓ | ✓ | ✓ | ✓ |
| Manage own agent access tokens (`GET`/`POST /api/auth/ai-tokens`, `DELETE /api/auth/ai-tokens/:id`; login session only, own tokens only) | ✓ | ✓ | ✓ | ✓ |
| Read jobs, revisions, node types, runs, logs, events, system info/stats (jobs/runs restricted to visible jobs for non-admins) | ✓ | ✓ | ✓ | ✓ |
| Read extension catalog/UI/slots/settings/commands and static extension assets (`/api/ext/ui`, `/api/ext/pages`, `/api/ext/slots`, `/api/ext/settings`, `/api/ext/commands`, `/api/ext/assets/*`) | ✓ | ✓ | ✓ | ✓ |
| Create/read/update/delete own personal code assets (`/api/assets/code*`, own scope only) | ✓ | ✓ | ✓ | ✓ |
| Read assignable active accounts (`GET /api/jobs/assignable-users`) | ✓ | ✓ | ✓ | ✓ |
| Read visible job resources and resource archives (`GET /api/jobs/:code/resources*`, `GET /api/jobs/resource-archives`) | ✓ | ✓ | ✓ | ✓ |
| Create/update/delete/migrate visible job resources, copy visible jobs and restore visible archives (`PUT`/`DELETE /api/jobs/:code/resources*`, `POST /api/jobs/:code/resources/migrate`, `POST /api/jobs/:code/copy`, `POST /api/jobs/resource-archives/:id/restore`) | | | ✓ | ✓ |
| Manage job owner/authorizations (`PUT /api/jobs/:code/access`; owner or admin only) | owner only | owner only | owner only | ✓ |
| Call extension API/CLI routes (each enforces its declared capability) | ✓ | ✓ | ✓ | ✓ |
| Start test/real runs, stop runs, retry failed runs on visible jobs | | ✓ | ✓ | ✓ |
| Export visible jobs | | ✓ | ✓ | ✓ |
| Create/edit/delete visible jobs, validate, publish, rollback draft, enable/disable, import, rotate webhook token | | | ✓ | ✓ |
| Read webhook configured status of visible jobs | | ✓ | ✓ | ✓ |
| Read the plugin catalog: `GET /api/plugins` | ✓ | ✓ | ✓ | ✓ |
| Manage plugins: resolve/install/enable/disable/rollback/remove/install bundle | | | | ✓ |
| List/create/update/delete users; read audit log | | | | ✓ |

The last active administrator cannot be disabled, deleted or demoted
(including by self-demotion), and a user cannot delete their own account
through the API.

### Job access control

Every job has a real-account owner (`jobs.owner_user_id`, set to the creator
on create/copy/import and returned as `owner`/`ownerUserId`) and an optional
list of explicit authorizations (`job_authorizations`, returned as
`JobDetail.authorizations`). Unless the caller is an admin:

- **Read visibility:** only the owner and authorized users can see a job or
  its related data — `GET /api/jobs`, job detail/revisions/export, job
  resources and resource archives, runs/logs/events, backfills and alerts.
  Other jobs are filtered out of lists, streams and statistics counts, and
  direct access returns 404. Visibility requires a valid owner account
  (`owner_user_id` references an existing user): a job with no valid owner
  (`ownerUserId: null`, `owner: ""`) is visible and operable by admins only
  until an admin assigns an owner. Other users' authorization rows are kept
  but inert while the job is unowned, and become effective again after a
  valid owner is assigned. Legacy jobs whose old free-text `owner` did not
  match a username migrate as unowned.
- **Effective operations:** after visibility passes, the caller's global role
  capability still applies. Editing, publishing, deleting, resource writes
  and access-independent job mutations require `edit`; manual/test runs,
  stop/retry/rerun and backfill require `run`. Authorization does not elevate
  the role: a viewer grantee can read, an operator grantee can run, and an
  editor grantee can edit and run. Job access management and other job write
  operations re-check visibility/ownership inside the per-job FIFO lock, so a
  queued request cannot outlive a concurrent ownership transfer or grant
  revocation.
- **Access management:** only the current owner or an admin may transfer the
  owner or replace the authorization list through `PUT
  /api/jobs/:code/access`. The owner can do this regardless of whether their
  role allows editing or running. For an unowned job, an admin must assign an
  owner together with any non-empty authorization list (otherwise 400
  `invalid_request`). Access changes do not recompute schedules.
- **Admin bypass:** admins can read, operate and manage every job without
  being explicitly authorized. They may still appear in the authorization
  list, but that does not change their effective permissions.
- **Automatic runs:** scheduler, webhook and hook triggers do not perform the
  owner/grant check; disabling or deleting an owner does not stop automatic
  triggers.

The webhook routes `/webhook/:token`, `/api/webhooks/:token` and
`/api/hooks/:token` are intentionally unauthenticated: possession of the
high-entropy token is the capability. They are not part of the session-role
matrix and still run the latest published clean revision in real mode.

## Kernel and plugin API ownership

The kernel serves only the routes needed to authenticate, serve the public
Agent Skill archive, manage plugins, expose extensions, report system status and
stream events. Business and administration routes are full host routes
registered by built-in plugins; they are available only while the owning
built-in plugin is enabled.

| Surface | Owner | Availability |
|---|---|---|
| `GET /api/health`, `/api/auth/*` | Kernel (`ctx.auth` / `ctx.api`) | Always |
| `GET /api/agent/skill/manifest`, `GET /api/agent/skill/download` | Kernel (`ctx.api`) | Public; always; versioned Agent Skill manifest and ZIP archive (`application/zip`) |
| `GET /api/plugins` | Kernel (`ctx.plugins`) | `read`; anonymous 401 |
| `/api/plugins/*` management, resolve and upload endpoints | Kernel (`ctx.plugins`) | `admin`; always |
| `/api/ext/ui`, `/api/ext/pages`, `/api/ext/slots`, `/api/ext/settings`, `/api/ext/commands`, `/api/ext/assets/*`, `/api/ext/api/*`, `/api/ext/cli/*` | Kernel (`ctx.extensions`) | Always present; contributions follow plugin lifecycle, component state and role allowlists |
| `/api/system/info`, `/api/system/stats`, `GET /api/events` | Kernel (`ctx.api`) | Always |
| `/api/assets/code` (`GET`/`PUT`/`DELETE`, `read`), `/api/assets/code/files` (`GET`, `read`) | Built-in `@epscheduler/plugin-assets` (id `assets`) | Disableable and `api:assets`-gated; 404 for every caller while disabled; each user accesses only their own personal scope |
| `/api/jobs*`, `/api/transfer/import/*`, `/webhook/:token`, `/api/webhooks/:token`, `/api/hooks/:token` | Built-in `@epscheduler/plugin-jobs` (id `jobs`, requires `nodes`, `assets`) | Disableable; 404 while disabled; public webhooks return 409 `plugin.dependency_unavailable` while `runs` is disabled |
| `/api/jobs/resource-archives*`, `/api/jobs/:code/resources*`, `POST /api/jobs/:code/copy` | Built-in `@epscheduler/plugin-jobs` (`ctx.jobs` / `ctx.jobResources`) | Disableable and `api:jobs`-gated; 404 while disabled; static archive routes precede `/api/jobs/:code` |
| `POST /api/jobs/:code/runs`, `/api/runs*` | Built-in `@epscheduler/plugin-runs` (id `runs`, requires `nodes`, `assets`, `jobs`) | Disableable; 404 for every caller while disabled |
| `/api/jobs/:code/backfill*`, `/api/backfills*` | Built-in `@epscheduler/plugin-backfill` (id `backfill`, requires `jobs`, `runs`) | Disableable; 404 while disabled; 503 `backfill_unavailable` after manager shutdown |
| `/api/alerts*` | Built-in `@epscheduler/plugin-alerts` (id `alerts`, requires none) | Disableable; 404 for every caller while disabled |
| No HTTP routes (compiled Settings page `web:settings`) | Built-in `@epscheduler/plugin-settings` (id `settings`) | Always active (`canDisable: false`); independent of `admin` |
| `/api/nodetypes*`, `/api/runtime-environments` | Built-in `@epscheduler/plugin-catalog` (id `catalog`, requires `nodes`) | Disableable; 404 for every caller while disabled |
| No HTTP routes (scheduling only) | Built-in `@epscheduler/plugin-scheduler` (id `scheduler`, requires `jobs`, `runs`) | Disableable |
| No HTTP routes (control-plane metadata) | Built-in `@epscheduler/plugin-plugins` (id `plugins`) | Always active (read-only); plugin management API stays in the kernel |
| `/api/users`, `/api/users/:id`, `/api/system/audits` | Built-in `@epscheduler/plugin-admin` (id `admin`) | `admin`; enabled by default; 404 for every caller while disabled |
| `/api/ext/api/<pluginId>/*` | Active plugin routes registered through `ctx.extensions` | Declared route capability while the plugin is active |

The API also installs dynamic `/api/*` and `/webhook/*` fallbacks for built-in
host routes registered through `ctx.extensions.registerHostRoute`. Specific
kernel and extension routes take precedence; within host routes literal
segments win over `:param` segments; unmatched requests return 404
`not_found`. Host routes belong to built-in plugins and disappear immediately
when the plugin is disabled, removed or fails to activate.
Routes of a disabled built-in plugin return 404 `not_found` for every caller,
including unauthenticated requests, and return when the plugin is enabled
again. The public webhook paths belong to the jobs plugin; if `jobs` is enabled
while `runs` is disabled, they return 409 `plugin.dependency_unavailable` with
`details.missing: ["runs"]`.

## Jobs and revisions

```ts
type ScheduleSpec =
  | { kind: "manual"; timezone: string }
  | { kind: "cron"; cron: string; timezone: string; misfireGraceSeconds: number; coalesce: boolean }
  | { kind: "interval"; intervalSeconds: number; timezone: string; misfireGraceSeconds: number; coalesce: boolean }
  | { kind: "date"; runDate: string; timezone: string }
```

Default timezone is `Asia/Shanghai`; when omitted for cron/interval,
`misfireGraceSeconds` defaults to `86340` and `coalesce` to `true` (the legacy
safe defaults). An explicitly supplied `misfireGraceSeconds` for cron/interval
must be non-negative. The scheduler always tolerates at least one polling
tick, so `misfireGraceSeconds: 0` with `coalesce: false` still fires a
due occurrence within one tick instead of silently skipping it; occurrences
later than the effective grace window are skipped when coalescing is off.

The `cron` kind uses croner with the standard 5-field form
(`minute hour day month weekday`) or croner's optional 6-field form with
seconds (second field first); the expression is evaluated in the job's
timezone. Seven-field expressions, malformed syntax and expressions that never
fire are rejected with an `invalid_cron` issue; unknown timezones produce
`invalid_timezone`. Validation (`POST /api/jobs/:code/validate`), publishing
and enabling run schedule validation. Enabling a job re-validates its current
draft schedule and returns 422 `validation_failed` with `details.issues`
(including `invalid_cron`) without enabling the job or setting `nextRunAt`
when invalid. The scheduler claims each due cron occurrence transactionally,
starts a real run with `triggerType: "cron"`, advances `nextRunAt` and prevents
duplicate firing of the same occurrence.

A job may define multiple schedules in the non-empty `schedules` array. `schedule`
is the legacy single-schedule alias: on input it is used only when `schedules` is
absent; canonical drafts and responses always include both fields, with `schedule`
mirroring `schedules[0]`. Legacy drafts and revisions that only contain `schedule`
normalize to `schedules: [schedule]`, so introducing the field never marks a
published revision dirty. New jobs start with a single `manual` schedule. All
schedules of a job share `defaultParams` and the other job-level settings; there
is no per-schedule parameter override (unknown fields inside a schedule entry are
dropped by normalization). A `manual` schedule cannot be combined with other
schedules (`manual_schedule_combination`), and all schedules of a job must use
the same timezone (`schedule_timezone_mismatch`); repeated identical schedules are
allowed. `nextRunAt` is the earliest pending occurrence across all schedules.

The scheduler keeps each schedule's next occurrence internally (`jobs.schedule_states_json`,
exposed only through behavior). When several schedules fall on exactly the same
instant, the transactional claim advances them together and starts a single real
run for that instant (deduplicated trigger). When merged schedules at that instant
have different misfire settings, the occurrence fires if any due schedule is
eligible (within its grace window or coalescing); it is skipped only if every due
schedule skips it. `schedule.fire` and `schedule.skipped` audit details include
`scheduleIndexes`. Validation of a job with multiple schedules reports issue
fields as `schedules[i].<field>`; single-schedule jobs keep the historical field
names (`cron`, `timezone`, ...).

v1 has no custom `ScheduleProvider` SPI: `ScheduleSpec` is fixed to the four
built-in kinds above (`manual`, `cron`, `interval`, `date`); adding another
kind requires modifying the built-in scheduler and schema.

```ts
interface ConcurrencySpec {
  policy: "allow" | "skip" | "queue"
  queueLimit: number
  maxParallelNodes: number
}

interface NodeSpec {
  nodeKey: string
  typeCode: string
  title?: string
  config: Record<string, unknown>
  retryOverride?: number | null
  retryIntervalSeconds?: number | null
  timeoutOverride?: number | null
  /** Generic serialization key(s), e.g. `{ warehouse: "account-a" }`. Keys are plugin-defined; values gate concurrent execution. */
  resource?: Record<string, string>
  pos?: { x: number; y: number }
}

interface EdgeSpec {
  fromNodeKey: string
  toNodeKey: string
  condition?: string | null
}

interface HookSpec {
  event: "on_success" | "on_failure"
  typeCode: string
  config: Record<string, unknown>
  title?: string
}

type JobVariableType = "string" | "number" | "boolean" | "json"

interface JobVariableDef {
  key: string
  type: JobVariableType
  required?: boolean   // default false
  secret?: boolean     // default false
  secretRef?: string   // server secret name; implies secret: true
  description?: string
}

interface JobDraft {
  name: string
  description: string
  group: string
  tags: string[]
  /** Legacy single-schedule alias; mirrors `schedules[0]` in canonical drafts and is ignored on input when `schedules` is present. */
  schedule: ScheduleSpec
  /** All schedules of the job (non-empty). Multiple schedules share `defaultParams`; identical trigger instants fire once. */
  schedules: ScheduleSpec[]
  concurrency: ConcurrencySpec
  defaultParams: Record<string, unknown>
  /** Optional job-level variable metadata; values remain in defaultParams / run params. */
  variableDefs?: JobVariableDef[]
  retryNum: number
  nodeTimeoutSeconds: number
  runTimeoutSeconds: number
  graph: { nodes: NodeSpec[]; edges: EdgeSpec[]; hooks: HookSpec[] }
}

interface JobSummary {
  code: string
  name: string
  description: string
  group: string
  tags: string[]
  /** Username of the owning account; "" when the job has no valid owner. */
  owner: string
  /** Owning account id; null when unassigned (admins only). */
  ownerUserId: number | null
  enabled: boolean
  /** Legacy single-schedule alias; mirrors `schedules[0]`. */
  schedule: ScheduleSpec
  /** All schedules of the job. */
  schedules: ScheduleSpec[]
  revisionNo: number | null
  revisionDirty: boolean
  nextRunAt: string | null
  lastRun: {
    runSeq: number
    status: RunStatus
    startedAt: string | null
    finishedAt: string | null
    durationMs: number | null
  } | null
  updatedAt: string
}

interface JobDetail extends JobSummary {
  draft: JobDraft
  webhookConfigured: boolean
  revision: JobRevision | null
  authorizations: JobAuthorization[]
}

interface JobAuthorization {
  userId: number
  username: string
  displayName: string
  role: Role
  active: boolean
  grantedBy: string | null
  createdAt: string
}

interface JobAssignableUser {
  id: number
  username: string
  displayName: string
  role: Role
}

interface JobRevision {
  id: number
  jobCode: string
  revNo: number
  message: string
  definition: JobDraft
  hostVersion: string
  /** Digest of the job-resource snapshot captured at publish time; "" for legacy revisions. */
  resourcesDigest: string
  /** Provider name -> exact version; installed providers also carry the tarball SHA-256. */
  pluginPins: Record<string, { version: string; sha256?: string }>
  createdAt: string
  createdBy: string
}
```

Validation issues:

```ts
interface Issue {
  level: "error" | "warning"
  code: string
  message: string
  nodeKey?: string
  field?: string
  scope?: "graph" | "node" | "edge" | "schedule" | "hook"
}
```

Endpoints:

- `GET /api/jobs?page=1&size=20&search=&group=&enabled=` →
  `{items: JobSummary[], total, page, size}`. Non-admin callers receive only
  jobs with a valid owner that they own or are authorized to see (jobs without
  a valid owner are admin-only); filtering happens before pagination.
- `GET /api/jobs/assignable-users` → `{items: JobAssignableUser[]}` for active
  accounts sorted by id (static route; any authenticated role).
- `POST /api/jobs` body `{code, name, description?, group?}` → `JobDetail`.
  New jobs start disabled with an empty graph and a single manual schedule;
  the creator becomes `owner`/`ownerUserId`.
- `GET /api/jobs/:code` → `JobDetail` (visible jobs only; hidden or missing
  return 404).
- `PUT /api/jobs/:code` body `JobDraft` → `JobDetail` (saves draft only;
  hidden jobs return 404; the draft has no `owner` field).
- `PUT /api/jobs/:code/access` body `{ownerUserId?: number,
  authorizedUserIds?: number[]}` → `JobDetail`. Requires the current owner or
  an admin (route capability is `read`; grantee/non-owner callers get 403
  `forbidden`; hidden jobs get 404). Validates positive integer user ids that
  exist, ignores/removes the owner from the authorization list, and audits
  `job.owner.update` (`{code, fromUserId, toUserId}`) and
  `job.authorization.update` (`{code, userIds, added, removed}`). At least one
  field must be present; invalid fields return 400 `invalid_request`. Visibility
  and ownership are re-checked inside the per-job FIFO lock, so a request queued
  behind a concurrent ownership transfer or grant revocation fails (404 when no
  longer visible, 403 when no longer the owner). For an unowned job, a
  non-empty `authorizedUserIds` requires `ownerUserId` in the same request
  (otherwise 400 `invalid_request`). Access changes do not recompute schedules.
- `DELETE /api/jobs/:code` → 204. Enabled jobs must be disabled first. Requires no active run; the job draft/revision resources are archived before the DB delete (`job.resource.archive` plus `job.delete` audits).
- `POST /api/jobs/:code/validate` body optional `JobDraft`; validates the
  supplied draft or the saved draft → `{ok: boolean, issues: Issue[]}`.
- `POST /api/jobs/:code/publish` body `{message?: string}` → `JobRevision`.
  Validates (including `job://` references), snapshots the draft job resources
  and computes `resourcesDigest`, creates the next immutable revision and
  resource rows atomically, pins the host and providers actually used by the
  graph/hooks, and clears dirty state. Missing/invalid job resources return
  422 `job_resource_validation_failed`; a draft changed during publish returns
  409 `job_resource_conflict`.
- `GET /api/jobs/:code/revisions` → `{items: JobRevision[]}`.
- `POST /api/jobs/:code/rollback` body `{revNo}` → `JobDetail`; restores that
  revision definition and its draft job-resource tree into the draft (the
  caller publishes to make it effective). The latest published revision and
  other snapshots are unchanged; a legacy revision with no resources clears
  draft resources. `job.rollback` audit includes `resourcesDigest`.
- `POST /api/jobs/:code/enable` / `disable` → `JobDetail`. Enabling
  re-validates the current draft schedule and returns 422 `validation_failed`
  with `details.issues` (for example `invalid_cron`) without enabling or
  setting `nextRunAt` when invalid; otherwise it switches the schedule without
  changing the revision or draft. A disabled job may still be run manually or
  by webhook.
- `POST /api/jobs/:code/webhook-token/rotate` → `{webhookToken}` (editor);
  only this create/rotate response reveals the plaintext token once.
  `GET /api/jobs/:code/webhook-token` → `{configured: boolean}`.
- `POST /webhook/:token`, `POST /api/webhooks/:token` and the legacy alias
  `POST /api/hooks/:token` start a real run with the latest published clean
  revision and the request JSON body as run parameters. Webhook tokens are
  high-entropy random values stored hashed and compared in constant time.
  They are capability secrets: do not log URLs containing them. The
  enable/disable schedule switch does not disable webhook or manual runs.
- `GET /api/jobs/:code/export` → default `{format: "yaml", yaml, definition}`
  unchanged. `?include=resources` returns a self-contained bundle
  `{format: "eps-job-bundle", version: 1, definition, resources: [{path,
  sha256, bytes, content}]}` where `definition` omits `code`; missing/invalid
  draft `job://` references return 409 `job_resource_missing`. Export keeps
  the existing `run` capability.
- `POST /api/transfer/import/preview` accepts `{yaml, apply?: boolean}`,
  `{yaml, resources}` (array or bundle), `{bundle}`, or a direct bundle object
  plus an optional `code` override → `{ok, issues, definition?}`. For a
  multi-job legacy export `definition` is omitted and `jobs` is returned as
  `{code, ok, issues, definition?}[]`; `ok` is true only when every job is
  valid, all `job://` references resolve in the supplied resources, and the
  preview is non-mutating. Resource validation issues use
  `job_resource_missing` / `invalid_asset_path` / resource error codes.
- `POST /api/transfer/import/apply` accepts the same bodies → 201 `JobDetail`
  for a single-job document, or `{jobs: JobDetail[]}` for a multi-job legacy
  export. When resources are supplied it creates draft resources and an
  imported revision-1 snapshot with the matching digest; new jobs are
  disabled and imports never overwrite an existing job (409 `conflict`).
  `apply: false` returns 200 and behaves as preview for legacy clients.
  Imported jobs are owned by the importing user; the YAML `owner` field is
  ignored. Copied jobs likewise belong to the user who copied them and do not
  inherit the source authorizations.

Draft comparisons used for `revisionDirty` are against normalized definitions:
missing optional fields equal their defaults. Adding a new optional field
must not mark existing published revisions dirty.

### Job-scoped resources

Job resources use explicit `job://<relative-path>` references in node/hook
configs (for example `job://jobs/etl.py`, `job://scripts/task.py`,
`job://files/config.json`); unprefixed paths remain personal shared resources.
`general.code`, `general.script`, `general.file_list` and `general.file_read`
accept `job://`; `general.file_write` rejects it (`job_resource_read_only`),
and `general.command` keeps shared `ctx.assets` for `cwd`. Test runs read the
draft tree; real/scheduler/webhook/retry/rerun/backfill read the latest
published revision snapshot; legacy revisions with no resources and no
`job://` refs record `resourcesFrom: "none"`. A missing/corrupt snapshot for
a real run fails with 409 `job_resource_missing` and never falls back to the
draft. `JobRevision.resourcesDigest`, `RunSummary.resourcesDigest` and
`RunSummary.resourcesFrom` expose the provenance; rerun reuse additionally
requires equal `resourcesDigest`. See [job-resources.md](job-resources.md)
for storage, limits, lifecycle, Web/CLI and full error semantics.

All routes require an authenticated session, use CSRF for cookie writes and
are owned by the built-in `jobs` plugin. Static archive routes precede
`/api/jobs/:code` (and `/api/jobs/assignable-users`). Every job-scoped route
also applies the job access rules above: hidden (or missing) jobs return 404.
Resource archives are filtered to archived jobs visible to the caller, and
restore requires `edit` plus visibility of the archived job. Non-admin archive
visibility also requires a valid owner account: modern manifests whose job has
`owner_user_id` null or a deleted account are admin-only, while only true
pre-v5 manifests (whose `job` object has no `owner_user_id` property) fall back
to matching the legacy `draft_json.owner` username. The manifest captures the
owner and authorization list; restore preserves them for accounts that still
exist, keeping modern unowned archives unowned (restored grants remain inert
until an owner is assigned).

| Method and path | Request / response |
|---|---|
| `GET /api/jobs/resource-archives` (`read`) | 200 `{items: [{id, jobCode, archivedAt, archivedBy, relativeDir, manifest}]}` |
| `POST /api/jobs/resource-archives/:id/restore` (`edit`) | 200 `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`; restored job is disabled with no webhook token; 404 `job_resource_archive_not_found`; 409 `job_resource_archive_exists` / `job_resource_missing` |
| `GET /api/jobs/:code/resources/files` (`read`) | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`; flat recursive draft list sorted by path |
| `GET /api/jobs/:code/resources?path=<path>` (`read`) | 200 `{path, content, sha256, bytes, modifiedAt}`; required `path`; 404 `job_resource_not_found`, 400 `invalid_asset_path`, 422 `job_resource_not_text` |
| `PUT /api/jobs/:code/resources` (`edit`) | Body `{path, content, expectedSha256}` (`null` creates only; lowercase 64-hex updates when current); 200 `{path, sha256, bytes, created}`; 409 `job_resource_conflict`, 400 `invalid_asset_path` / `invalid_request`, 413 `job_resource_too_large` / `job_resource_quota_exceeded`, 422 `job_resource_not_text`; audits `job.resource.create` / `job.resource.update` |
| `DELETE /api/jobs/:code/resources?path=<path>` (`edit`) | 204; required `path`; 404 `job_resource_not_found`; audit `job.resource.delete` |
| `POST /api/jobs/:code/resources/migrate` (`edit`) | Body `{items: [{fromPath, toPath?, expectedSha256?}], rewriteConfig?, dryRun?}`; 200 `{dryRun, items: [{fromPath, toPath, action, sha256, bytes}], draft?, resourcesDigest}`; actions `create`/`update`/`unchanged`/`would_create`/`would_update`/`unchanged_dry_run`; returns `draft` for dry runs or `rewriteConfig`; copies from caller personal scope without deleting source files; audit `job.resource.migrate` |
| `POST /api/jobs/:code/copy` (`edit`) | Body `{code, name?}`; 201 `JobDetail`; copies draft definition + draft resources into a disabled job without revisions/history/webhook token; 409 `job_exists`; audit `job.copy` |
| `GET /api/jobs/:code/export?include=resources` (`run`) | 200 `eps-job-bundle` `{format, version: 1, definition, resources: [{path, sha256, bytes, content}]}`; 409 `job_resource_missing` for missing/invalid draft refs |
| `POST /api/transfer/import/preview` / `apply` (`edit`) | Accepts `{yaml}`, `{yaml, resources}`, `{bundle}`, or direct bundle plus optional `code`; preview 200, apply 201 `JobDetail` (`{jobs}` for multi); resources create draft files and imported revision-1 snapshot; 409 `conflict` if the job exists; `apply: false` behaves as preview |

Resource errors: `invalid_asset_path` (400), `job_resource_not_found` (404),
`job_resource_conflict` (409), `job_resource_too_large` and
`job_resource_quota_exceeded` (413), `job_resource_not_text` (422),
`job_resource_validation_failed` (422 on validate/publish),
`job_resource_missing` (409 on real runs/export/archive),
`job_asset_not_found`, `job_asset_unavailable`, `job_resource_read_only`
(runtime/issue codes), `job_resource_archive_not_found` (404),
`job_resource_archive_exists` (409), `job_exists` (409 on copy), and
`invalid_request` (400). Audits: `job.resource.create`, `job.resource.update`,
`job.resource.delete`, `job.resource.migrate`, `job.copy`,
`job.resource.archive`, `job.resource.restore`; none contain file content.

### Job variables

Job variables declare metadata for values kept in `defaultParams` and runtime
`params`; they do not move ordinary values. `variableDefs` is optional: old
drafts and revisions without it normalize to `[]` and stay comparable (not
dirty), no database migration is needed, and YAML export/import round-trips
`variableDefs` (legacy YAML without it imports as `[]`). A declared ordinary
variable may omit its default value; `defaultParams` remains the source of
defaults. Validation rules:

- `key` must match `^[A-Za-z_][A-Za-z0-9_]*$`; duplicate keys are rejected.
  Reserved names cannot be declared: built-in variables (`date`, `sdate`,
  `yesterday`, `edate`, `today_dash`, `yyyymm`, `yyyy`, `mm`, `dd`, `now`,
  `ts`, `job_code`, `run_seq`, `trigger_type`), namespaces `params`, `run`
  and `_eps`, and every node key in the graph.
- `type` must be `string`, `number`, `boolean` or `json`; `required` and
  `secret` are optional booleans; `description` is an optional string.
- `secretRef` is an optional server secret name resolved through
  `ctx.secrets.require(ref)` (normalizing `secret://`/`secret:`/plain names;
  the environment form is `EPS_SECRET_<NORMALIZED_NAME>`). Resolution
  precedence is in-memory overrides (`ctx.secrets.set`) > registered
  providers in registration order > `EPS_SECRET_*` environment variables;
  providers return `string | undefined` and a throwing provider is skipped
  (later providers/environment still resolve). Nodes and hooks receive only a
  frozen read-only `SecretReader` (`get`/`has`/`require`); `set`/`delete`/
  `registerProvider`/`listProviders` exist only on the host/plugin-facing
  `ctx.secrets` (`SecretProvider` SPI, duplicate id 409
  `secret_provider_conflict`). It must be a non-empty
  string with no whitespace or control characters, implies `secret: true`,
  is only supported for `type: "string"`, and is required whenever
  `secret: true` is declared. A `secretRef` variable must not have a plaintext
  entry in `defaultParams`.
- A `defaultParams[key]` value for an ordinary variable, when present, must
  strictly match the declared type: `string` requires a string, `number` a
  finite number, `boolean` a boolean and `json` any JSON value (including
  `null`, arrays and objects). No implicit string/number coercion is performed.
- References keep the usual `${params.key}` and `${key}` syntax (including
  nested paths where resolvable). A key declared in `variableDefs` counts as
  defined even without a `defaultParams` entry; references to undeclared
  parameters/nodes/built-ins still fail validation with `unknown_variable`.

Validation reports these issue codes (scope `graph`; `field` points to the
offending location) from `POST /api/jobs/:code/validate`, and publishing fails
with 422 `validation_failed` and `details.issues`:

| Issue code | Meaning | `field` |
|---|---|---|
| `invalid_variable_defs` | `variableDefs` is not an array | `variableDefs` |
| `invalid_variable_def` | entry is not an object | `variableDefs[i]` |
| `invalid_variable_key` | key fails the allowed pattern | `variableDefs[i].key` |
| `duplicate_variable_key` | key repeats an earlier declaration | `variableDefs[i].key` |
| `reserved_variable_key` | built-in, reserved namespace or node-key conflict | `variableDefs[i].key` |
| `invalid_variable_type` | unsupported type | `variableDefs[i].type` |
| `invalid_variable_required` | `required` is not a boolean | `variableDefs[i].required` |
| `invalid_variable_secret` | `secret` is not a boolean | `variableDefs[i].secret` |
| `invalid_variable_secret_ref` | `secretRef` is invalid or used with a non-string type | `variableDefs[i].secretRef` |
| `missing_variable_secret_ref` | `secret: true` without `secretRef` | `variableDefs[i].secretRef` |
| `secret_variable_default_not_allowed` | a `secretRef` variable has a plaintext default | `defaultParams.<key>` |
| `invalid_variable_description` | `description` is not a string | `variableDefs[i].description` |
| `invalid_variable_default` | ordinary default value does not match declared type | `defaultParams.<key>` |

Runtime validation uses `prepareRunParams`: ordinary variables merge
`defaultParams <- prior params <- override params` (the existing retry/rerun
rules); `secretRef` keys are never accepted from plaintext defaults or
runtime overrides, prior persisted markers are ignored and the value is
re-resolved from `ctx.secrets.require(ref)` on every start/retry/rerun. Start
(manual/cron/webhook/subjob), retry-failed and node rerun validate against the
effective definition's `variableDefs` (test runs use the current validated
draft; real runs use the latest clean published revision). Failures return
**422 `variable_validation_failed`** with `details: {variables: [{key, reason}]}`,
no run and no `run.start`/`run.retry`/`run.rerun` audit record. Reasons:
`missing` (`required: true` and absent/undefined), `invalid_type` (present
ordinary value fails strict type rules), `override_not_allowed` (plaintext
default or runtime override supplied for a `secretRef` key), and
`secret_unavailable` (secretRef invalid or `ctx.secrets.require` fails / does
not resolve to a string). Extra undeclared params remain allowed; legacy jobs
without `variableDefs` keep using `defaultParams`. The error message lists
failing keys and reasons.

Secret handling: `runs.params_json` stores only the `secret://<ref>` marker
for `secretRef` variables — never the resolved value. Execution, hooks,
templates and log scrubbing resolve the marker in memory via `ctx.secrets`;
logs and SSE `log` lines replace the actual resolved string value with `***`
(longer values first). Read surfaces show `'***'` for every secret variable
(`secret: true` or `secretRef`) with a value: `RunDetail`/`getRun` params
(start/stop/retry/rerun responses), `run.updated` SSE params,
`GET /api/runs/:jobCode/:runSeq/nodes/:nodeKey/log`, `run.start` audit params,
and backfill records returned by `POST /api/jobs/:code/backfill`,
`GET /api/backfills`, `GET /api/backfills/:id`,
`POST /api/backfills/:id/cancel`. Old drafts/revisions with the legacy
`secret: true`-only shape fail validation until migrated to `secretRef`.
Job drafts, revisions and YAML export contain variable definitions
(`secretRef` names) but no secret values; a `secretRef` value coming from the
secret store is never written to the database, audit or job YAML. **Limits:**
ordinary non-secret `defaultParams` remain plaintext in drafts/revisions/YAML
and `GET /api/jobs`; node `output` is not automatically masked or redacted.
Do not store real credentials as plaintext defaults or write them to outputs.

## Runs

```ts
type RunStatus =
  | "pending" | "running" | "success" | "failed" | "cancelled" | "interrupted"
type NodeStatus =
  | "pending" | "running" | "success" | "failed" | "skipped" | "cancelled"
type RunTriggerType =
  | "manual_test" | "manual_real" | "cron" | "webhook" | "retry" | "rerun" | "backfill" | "plugin"
type RerunScope = "node" | "downstream"
```

Job access control applies to runs: non-admins can start, view, stop,
retry, rerun or read logs only for jobs visible to them (owner, authorized,
or admin), and the `run` role capability is still required. Hidden or
missing jobs return 404 for run routes; `GET /api/runs` lists only runs of
visible jobs.

- `POST /api/jobs/:code/runs` body `{mode: "test" | "real", params?: object}`
  → 201 `RunDetail`. Runs asynchronously; poll or follow `/api/events`.
- `GET /api/runs?jobCode=&status=&triggerType=&page=&size=` →
  `{items: RunSummary[], total, page, size}`. Runs created synchronously by
  `general.job_call`/`general.foreach` carry `parentJobCode`, `parentRunSeq`
  and `parentNodeKey`; top-level and legacy runs have `null` in all three.
  Optional filters:
  - `status` filters by one run status (`pending`, `running`, `success`,
    `failed`, `cancelled`, `interrupted`); `triggerType` filters by one trigger value
    (`manual_test`, `manual_real`, `cron`, `webhook`, `retry`, `rerun`,
    `backfill`, `plugin`); `trigger_type` is the accepted snake_case alias.
    Values are single values: comma lists, repeated query keys, unknown values
    or non-strings return 400 `invalid_request` (empty is ignored). Filters
    combine with `jobCode`, `rootOnly` and the parent pair and affect
    `items`/`total`. `triggerType: "plugin"` runs are created internally via
    `ctx.runner.startRun({triggerType: "plugin", ...})` by registered
    trigger providers (there is no `/api/triggers` HTTP endpoint and manual
    start endpoints still create `manual_test`/`manual_real`).
  - SDK `ctx.runner.listRuns` additionally accepts `status` as a single value
    or an array (empty array = no status filter); an invalid array/value
    rejects with 400 `invalid_request`. The HTTP list accepts a single value
    only.
  - `parentJobCode` + `parentRunSeq` must be supplied together and return only
    child runs of that parent run; `jobCode`, when also present, matches the
    listed run's own job code.
  - `rootOnly=1` (or `true`) returns only top-level runs
    (`parentJobCode` is `null`); it cannot be combined with
    `parentJobCode`/`parentRunSeq`.
  - `job_code`, `parent_job_code`, `parent_run_seq` and `root_only` are
    accepted snake_case aliases; `rootOnly` accepts `1`/`0`/`true`/`false`
    (an empty `rootOnly` value is ignored).
  - Supplying only one parent parameter, an empty `parentJobCode`, a
    non-positive/non-integer `parentRunSeq`, an invalid boolean for `rootOnly`,
    or combining `rootOnly` with the parent pair returns 400 `invalid_request`.
  - Examples: `GET /api/runs?rootOnly=1&page=1&size=20`;
    `GET /api/runs?parentJobCode=daily-metrics&parentRunSeq=42`;
    `GET /api/runs?parent_job_code=daily-metrics&parent_run_seq=42`.
- `GET /api/runs/:jobCode/:runSeq` → `RunDetail`.
- `POST /api/runs/:jobCode/:runSeq/stop` → `RunDetail`.
- `POST /api/runs/:jobCode/:runSeq/retry-failed` → 201 `RunDetail` (new run,
  same mode, `triggerType: "retry"`, `rerunOf: null`; test uses the current
  draft, real requires the latest published revision to be clean). Only
  `failed`, `cancelled` or `interrupted` runs can be retried; `pending` and
  `running` runs return 409. Retry also reuses prior terminal node rows when
  reuse conditions hold and marks them with `reused`/`reusedFromRunSeq`.
- `POST /api/runs/:jobCode/:runSeq/rerun` body
  `{nodeKey, scope?: "node" | "downstream", params?: object}` → 201
  `RunDetail` (new run, same mode as the prior run, `triggerType: "rerun"`,
  `rerunOf: {jobCode, runSeq, nodeKey, scope}`). Reruns from `nodeKey`: the
  default `scope: "downstream"` reruns the target and all its transitive
  descendants; `scope: "node"` reruns only the target (downstream nodes are
  then reused with a stale-reuse hint in the Web UI). Reuse of the prior run's
  other terminal node rows (success outputs, or terminal failure/skip/cancel
  outcome, copied as-is with `reused: true` and `reusedFromRunSeq`) requires
  all of: normalized effective definition equal to the prior run definition,
  equal plugin pins, equal `hostVersion`, and equal `resourcesDigest`. If any override param affects a
  top-level param referenced by a node that would be reused (conservative
  `${params.x}` / `${x}` / `${params}` template scan of node config), the
  whole graph runs fresh instead; an unused override keeps reuse. On fresh
  fallback every node has `reused: false`, `reusedFromRunSeq: null`. Params
  merge as `defaultParams <- previous run params <- params override` with
  `secretRef` values re-resolved (never overridden). Test reruns validate and
  execute the current draft using the rerunning user's identity; real reruns
  require the latest clean published revision, verify host version and
  provider pins, and run as the revision publisher. `NodeRun` fresh rows also
  carry `reused: false` and `reusedFromRunSeq: null`; legacy rows map missing
  values to false/null.
  Errors: 400 `invalid_request` (missing/empty `nodeKey`, invalid `scope`,
  non-object `params`), 404 `run_not_found`, 404 `job_not_found`, 404
  `node_not_found` (`details {jobCode, nodeKey}`), 409 `conflict` while the
  prior run is `pending`/`running` (`details {reason:
  "run_not_terminal", status}`), 422 `validation_failed` for an invalid test
  draft, 422 `variable_validation_failed` for variable failures (see Job
  variables), 503 `runner_shutdown` when the runner is shutting down, and the
  same real-run errors as starting a run (`revision_missing`, `revision_dirty`,
  `host_version_mismatch`, `plugin_version_mismatch`, `plugin_unavailable`).
  Audit: action `run.rerun`, target `<jobCode>/<newRunSeq>`, details
  `{jobCode, fromRunSeq, runSeq, nodeKey, scope, mode, revisionNo,
  paramsOverride (override key list)}`. `retryFailed` remains the separate
  `triggerType: "retry"` path with `rerunOf: null`.
- `GET /api/runs/:jobCode/:runSeq/nodes/:nodeKey/log` → `{text: string}`.

Run definition rules:

- `mode: "test"` always executes the current draft and does not require a
  published revision. Its `revisionNo` is `null`; job-level hooks are skipped
  in test mode unless the hook node declares `runInTestMode: true`, in which
  case the node's `execute` path runs instead of dry-run/skip. Cancellation and
  shutdown abort hooks and never trigger them.
- `mode: "real"`, cron, webhook and batch-run items execute the latest
  published revision. They return 409 `revision_missing` when no revision
  exists and 409 `revision_dirty` when the current draft differs from it.
- Before starting, every provider actually used by the revision (nodes and
  hooks) must match its pinned version/SHA-256. Otherwise start returns 409
  `plugin_version_mismatch` or `plugin_unavailable`; installed but unused
  plugins are ignored.
- A real run also checks the recorded `hostVersion` major version. A different
  major host version is refused with `host_version_mismatch`; minor/patch
  differences are allowed and only recorded for traceability.
- Run start, retry and rerun validate merged params against the job's
  `variableDefs` before creating a run (see [Job variables](#job-variables));
  failures return 422 `variable_validation_failed` with `details.variables`.
- Job resource provenance: test runs and test retries use the draft
  (`resourcesFrom: "draft"`, digest of `job_resources`); real runs and their
  retries/reruns/backfills use the latest published revision snapshot
  (`resourcesFrom: "revision"`; retry/rerun follow the existing latest
  published revision rule, not the prior run revision); legacy revisions with
  no resources and no `job://` refs use `resourcesFrom: "none"` and digest
  `""`. A referenced snapshot missing or corrupt for a real run fails with 409
  `job_resource_missing` and never falls back to draft/personal files.
- New runs are rejected while the runner is shutting down (`closed`) with 503
  `runner_shutdown`; existing active runs are aborted with a shutdown reason.
- Cancellation is cooperative for in-process node code via `AbortSignal` and
  kills the process tree for subprocess nodes. Runs left `running`/`pending`
  at startup become `interrupted`.

```ts
interface RunSummary {
  jobCode: string
  runSeq: number
  revisionNo: number | null
  mode: "test" | "real"
  triggerType: RunTriggerType
  status: RunStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  error: string | null
  /** Parent run for synchronous subjob runs; null for top-level and legacy runs. */
  parentJobCode: string | null
  parentRunSeq: number | null
  parentNodeKey: string | null
  /** Digest of the job resource tree used by this run; "" when it had none. */
  resourcesDigest: string
  /** Where run resources came from: draft (test), revision snapshot (real), or none. */
  resourcesFrom: RunResourcesFrom
}

type RunResourcesFrom = "draft" | "revision" | "none"

interface NodeRun {
  nodeKey: string
  typeCode: string
  title: string
  status: NodeStatus
  attempts: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  output: unknown
  error: string | null
  logs: string[]
  /** True when this row was copied from a prior run instead of executing in this run. */
  reused: boolean
  /** Source run sequence for a reused row; null for fresh nodes and legacy responses. */
  reusedFromRunSeq: number | null
}

interface RerunOf {
  jobCode: string
  runSeq: number
  nodeKey: string
  scope: "node" | "downstream"
}

interface RunDetail extends RunSummary {
  params: Record<string, unknown>
  nodes: NodeRun[]
  /** Provenance for a rerunFromNode run; null for all other runs (including retry). */
  rerunOf: RerunOf | null
}

/** Optional item inside a node's `output.artifacts` array. Stored verbatim in node output;
 *  the host does not validate URLs, store files or expose these as core artifacts. */
interface NodeArtifact {
  name: string
  url: string
  kind?: string
  description?: string
  rerun?: { nodeKey: string; params?: Record<string, unknown> }
}
```

Run output artifacts: a node may return `output.artifacts: NodeArtifact[]`; the
host stores the node output verbatim and performs no artifact validation or
persistence. The Web console reads only this explicit array (http/https `url`,
non-empty `name`; invalid entries skipped; duplicate URLs kept once, first
wins), renders open links in a new window, and offers a rerun action using the
declared `rerun.nodeKey` and optional `rerun.params`; it does not guess
`report_url`, `portal_report_url` or `url` fields and has no hardcoded
`force_resend` parameter. There is no core artifact store under `dataDir`.

## Batch runs

Batch runs (the Web label 批量运行; routes are still under `/api/backfills*`
and the plugin/service/trigger identifiers remain `backfill`) are managed by
the built-in `@epscheduler/plugin-backfill` plugin (`ctx.backfill`; `GET`
routes use `read`, plan/create/cancel use `run`). Records and items are
persisted in SQLite tables `backfill_records` and `backfill_items` (created
idempotently at startup; backfill itself adds no migration version, so
`schema_migrations` includes `[1, 2, 3, 4, 5]` after migration v4 adds job resources and v5 adds job ownership/authorizations). `params_json` stores only the masked public params
snapshot (`secretRef`/secret values are `'***'` or absent; no plaintext secret
is persisted). The DB keeps all records within its retention window policy
(no 50-row deletion), while `Backfill.list()` / `GET /api/backfills` return
the latest 50 records newest-first and `get(id)` / `GET /api/backfills/:id`
can still retrieve older records. Each state change/finish updates the DB in a
transaction; a persistence failure is logged without crashing the manager.
The plugin is disableable independently (requires `jobs`, `runs`); routes
return 404 while disabled, and creating a batch after manager shutdown returns
503 `backfill_unavailable`.

```ts
type BackfillStatus = "running" | "completed" | "failed" | "cancelled"
type BackfillPlanItemStatus = "pending" | "skipped" | "invalid"
type BackfillItemStatus =
  | "pending" | "running" | "success" | "failed"
  | "skipped" | "invalid" | "cancelled"

interface BackfillRequest {
  dates: string[]                  // 1..31 date strings (YYYY-MM-DD)
  slots: string[]                  // 1..12 slot strings (HH:MM)
  params?: Record<string, unknown> // JSON-serializable custom params
  skipExisting?: boolean           // default true
}
interface BackfillPlanItem {
  date: string
  slot: string
  status: BackfillPlanItemStatus
  existingRunSeq?: number
  reason?: string
}
interface BackfillPlan { items: BackfillPlanItem[] }

interface BackfillItem {
  date: string
  slot: string
  status: BackfillItemStatus
  existingRunSeq?: number
  reason?: string
  runSeq?: number
  error?: string | null
  startedAt?: string | null
  finishedAt?: string | null
}
interface BackfillRecord {
  id: string
  jobCode: string
  status: BackfillStatus
  actor: string
  dates: string[]
  slots: string[]
  params: Record<string, unknown>
  skipExisting: boolean
  items: BackfillItem[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}
```

- Request validation is structural: `dates` must be an array of 1–31 strings,
  `slots` an array of 1–12 strings, `params` a plain JSON-serializable object,
  and `skipExisting` a boolean (default `true`). Violations return 400
  `invalid_request`; an unknown job returns 404 `job_not_found`.
- Planning expands `dates` outer and `slots` inner in input order (date-major).
  Invalid calendar dates, dates after today in the job timezone (draft
  `schedule.timezone`, falling back to `UTC`), and malformed slots become
  per-item `invalid` with `reason` `invalid_date`, `future_date`, or
  `invalid_slot` (date errors take precedence). When `skipExisting` is true, a
  valid item is `skipped` with `existingRunSeq` if a matching successful real
  run exists; otherwise `pending`. Existing slots consider only
  `mode: "real"`, `status: "success"`, `trigger_type IN ("cron", "backfill")`
  (highest `runSeq` wins). Matching prefers the injected
  `params.batch.dateCompact` + `params.batch.slotCompact` (valid `YYYYMMDD` /
  `HHMM`), and otherwise converts the run's `createdAt` to the job timezone.
  Legacy top-level `params.date` / `params.run_hhmm` are not parsed, and
  `deploy`, `send_card` or similar fields are ignored when matching.
- Backfill routes follow job visibility: hidden jobs/records return 404 and
  `GET /api/backfills` lists only records whose jobs the caller can see; plan,
  create and cancel still require the `run` capability.
- `POST /api/jobs/:code/backfill/plan` body `BackfillRequest` → 200
  `BackfillPlan` (`{items: BackfillPlanItem[]}`); creates no runs.
- `POST /api/jobs/:code/backfill` body `BackfillRequest` → 201
  `BackfillRecord` with `status: "running"`. Pending items run serially in the
  background; skipped and invalid items never run. Each started item calls the
  runner with `mode: "real"`, `triggerType: "backfill"`, and the caller as
  actor. The injected params namespace is **`params.batch`**:
  `{date: "YYYY-MM-DD", dateCompact: "YYYYMMDD", slot: "HH:MM", slotCompact:
  "HHMM", runTs: "YYYYMMDDHHMM"}`. Legacy top-level `date`, `run_hhmm`,
  `run_ts` and `run_date` are no longer injected. Custom params support
  recursive string placeholders `{{date}}`, `{{date_compact}}`, `{{slot}}`,
  `{{slot_compact}}` and `{{run_ts}}` in strings, arrays and objects (up to 10
  passes); custom top-level keys override injected top-level keys (a custom
  `batch` object replaces the injected `batch` object, shallow merge). Item
  failures do not stop later pending items; item `error` records the
  run/start failure and `runSeq` is set once a run is created. Secret variables
  in custom params are rejected as `override_not_allowed` at run time and read
  surfaces mask secret values as `'***'`.
- Record status becomes `completed` when no item failed, `failed` when any
  item failed (or the loop failed), or `cancelled` when cancellation was
  requested. `GET /api/backfills` → `{items: BackfillRecord[]}`, newest first,
  limited to the latest 50 records; `GET /api/backfills/:id` →
  `BackfillRecord` for any persisted record (including records older than the
  50-item list window), 404 `backfill_not_found` when absent.
- Restart recovery: on startup the manager first recovers records left
  `status: "running"`: the record becomes `failed` with `finishedAt = now`;
  its `running` items become `failed` and `pending` items become `cancelled`,
  both with `error: "Interrupted by server restart"` and `finishedAt = now`;
  other item statuses are unchanged. Recovery is written back to the DB (a
  second restart does not re-recover), does not auto-resume items, and does
  not modify the `runs` table (normal runs are handled by runner
  `recoverInterrupted`). It then loads the latest 50 records into memory.
- `POST /api/backfills/:id/cancel` → 200 `BackfillRecord`. For a running
  record it requests cancellation, aborts its wait loop, stops the active run
  through the runner, marks pending items `cancelled`, waits for the loop to
  finish, and returns the final record; cancelling an already terminal record
  returns it unchanged (idempotent). Missing id returns 404
  `backfill_not_found`. Plugin unload/server shutdown calls the manager's
  `dispose`: it rejects new batches (503 `backfill_unavailable`), aborts waits
  and cancels running loops so no further items start; `cancelAll` cancels all
  current batches without closing the manager.
- All returned backfill records mask present secret variable values in
  `params` as `'***'` (see [Job variables](#job-variables)); execution uses
  the raw values internally.
- Audits: `backfill.start` stays `{backfillId, jobCode, dates, slots,
  skipExisting, paramsKeys, itemCount, pendingCount, skippedCount,
  invalidCount}`. Terminal batches emit `backfill.finish` once with details
  `{backfillId, jobCode, status, itemCount, pendingCount, runningCount,
  successCount, failedCount, cancelledCount, skippedCount, invalidCount}`
  (restart recovery adds `{interrupted: true, reason: "Interrupted by server
  restart"}` and `actor: "system"`). Completed emits `backfill.complete`;
  failed (including recovery) emits `backfill.failed`; both use the same
  counts details and the batch actor (recovery uses `system`). Explicit
  cancel additionally emits `backfill.cancel` with the cancelling operator and
  `{backfillId, jobCode, status, ...counts}`; dispose/cancelAll cancellation
  is recorded once by the finish path with the batch creator as actor. An
  explicit cancel therefore produces `backfill.cancel` + `backfill.finish`;
  completed/failed produce `backfill.finish` + `backfill.complete`/
  `backfill.failed`. No audit event includes params or secret values.

## Alerts

Alerts are served by the built-in `@epscheduler/plugin-alerts` plugin (id
`alerts`, requires none, `canDisable: true`, config `dataDir`): it provides
`ctx.alerts` (`AlertsService`) and the `/api/alerts*` routes (404 while the
plugin is disabled; `GET` uses `read`, `POST` ack uses `run`). The default
provider `watchdogFile` reads an external watchdog state file; the API never
writes or modifies that state file. State file resolution: non-empty
`EPS_WATCHDOG_STATE_FILE`, otherwise `<dataDir>/../watchdog/state.json`
(`dataDir` is the configured server data directory, falling back to
`EPS_DATA_DIR` or `./data`). Default acknowledgements live in sibling
`acks.json`, created on first ack.

The same built-in plugin registers node `alerts.notify` (`告警`, version `1.0.0`,
`sideEffects: true`, `scopes: ["flow","hook"]`, `runInTestMode: true`). It is a
fixed-copy multi-channel alert node: the only config is `channels`, a non-empty
array (1–20) of `{type: "feishu_group"|"feishu_user"|"webhook", target}`.
Feishu groups take a `chat_id` (`oc_...`), personal targets take an email or
`open_id` (`ou_...`), and webhooks take an http(s) URL. There is no message
body, card, template, header or secret field. Targets are supplied per task by
design (there is no central destination registry).

Feishu channels use `EPS_FEISHU_APP_ID`, `EPS_FEISHU_APP_SECRET` and optional
`EPS_FEISHU_BASE_URL`; the node obtains a tenant token per execution and calls
`POST /open-apis/im/v1/messages` with `receive_id_type` `chat_id`, `email` or
`open_id` and a fixed `text` message. Webhook channels receive a fixed JSON
payload (`schemaVersion: 1`, `event: "epscheduler.alert"`, `text`, `job`,
`run`, `source`, `outcome`). The full node-generated text and webhook payload
are documented by the node's `docs` field. When `EPS_PUBLIC_WEB_URL` is set,
the fixed text includes
`[查看运行详情](<base>/runs/<jobCode>/<runSeq>)` and the webhook `run.url`
contains that URL; otherwise the link line is omitted and `run.url` is null.

Every selected channel is attempted; one failure does not block the rest. The
node output is `{ok, sent, failed, results}` with `results[].index` zero-based.
A partial failure returns normally with `ok: false`; if all channels fail the
node throws an aggregate error. The node is registered atomically with the
alerts plugin (provider pin `@epscheduler/plugin-alerts@1.0.0`) and uses the
standard node/hook execution context plus `runInfo` described below.

The service is a provider registry: `ctx.alerts.registerProvider(provider)`
accepts `{id, label?, read(), ack?(key, by)}`, returns an idempotent disposer,
rejects invalid arguments with 400 `invalid_request` and duplicate ids with
409 `alert_provider_conflict`; provider reads may be async. `read({provider?})`
aggregates all registered providers (or one by id); `ack(key, by, {provider?})`
routes the acknowledgement to the matching provider (see below).

```ts
interface AlertEntry {
  key: string
  kind: string
  job: string
  slot: string
  issue: string
  firstAt: string
  lastAt: string
  runSeq: number | null
  resolvedAt?: string
  resolution?: string
  [key: string]: unknown
}
interface AlertAck { by: string; at: string }
interface AlertSourceInfo {
  id: string
  label: string
  available: boolean
  lastTickAt: string | null
  stale: boolean
}
interface AlertFeed {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt?: string | null
  stale?: boolean
}
interface AlertProvider {
  id: string
  label?: string
  read(): AlertFeed | Promise<AlertFeed>
  ack?(key: string, by: string): AlertAck | Promise<AlertAck>
}
interface AlertsResponse {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt: string | null
  stale: boolean
  /** Single provider id (e.g. `watchdogFile`), `aggregate` for multiple, `none` for zero. */
  source: string
  sources: AlertSourceInfo[]
}
```

- `GET /api/alerts?provider=<id>` → `AlertsResponse`. Non-admin responses
  include only active/history entries whose `job` is visible to the caller;
  `acked` is filtered to those entries' keys. For non-admins, acknowledging an
  alert is allowed only when the key exists in the caller's current
  active/history visible feed; hidden and unknown keys both return 404
  `alert_not_found` (admins keep the legacy unknown-key behavior). Without
  `provider`, the
  service reads every registered provider in parallel; a throwing/unavailable
  provider contributes `available: false` and does not fail the aggregate.
  `available` is true when at least one targeted provider is available;
  `active`/`history` concatenate available feeds in provider order; `acked`
  merges available feeds (later provider wins on duplicate keys);
  `lastTickAt` is the latest timestamp across available feeds; `stale` is true
  when any available feed is stale; `sources` lists every targeted provider's
  `{id, label, available, lastTickAt, stale}`; `source` is the provider id for
  a single target, `aggregate` for multiple targets, `none` for zero targets.
  Unknown `provider` returns 404 `alert_provider_not_found`; an empty
  `provider` query value is treated as absent.
- The default `watchdogFile` provider (`label: "Watchdog 状态文件"`) returns
  `{available: false, active: [], history: [], acked: {}, lastTickAt: null,
  stale: false}` when the state file is missing, unreadable, corrupt or not an
  object. Otherwise `active` comes from `state.alerts` (array as-is, object
  values, else empty), `history` from `state.history` when array, `acked` from
  sibling `acks.json` (missing/corrupt/non-object → `{}`). State entries
  (`kind` and all extra fields) are passed through unchanged; the API does not
  restrict `kind` values. `lastTickAt` reads the first valid timestamp among
  `lastTickAt`, `last_tick_at`, `lastRunAt`, `last_run_at`, `tickAt`,
  `tick_at`, `updatedAt`, `updated_at`, `generatedAt`. Freshness: an explicit
  boolean `state.stale` wins; else if `lastTickAt` exists it is stale when
  older than the threshold; else the state file's mtime decides `stale` while
  `lastTickAt` stays `null`. The threshold defaults to 180 seconds and can be
  overridden by plugin `staleAfterSeconds`/`staleAfterMs`, or environment
  `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` /
  `EPS_ALERTS_STALE_MS` (in that order; positive finite values only).
- `POST /api/alerts/:key/ack?provider=<id>` → 200 `{key, ack: {by, at}}`.
  `key` must be non-empty (not whitespace-only) and at most 200 characters
  (400 `invalid_request` otherwise); URL-encode it in the path. With
  `provider`, that provider is selected (404 `alert_provider_not_found` when
  absent); without it, the service selects the first available provider whose
  active/history contains `key`, else the first provider with an `ack()`
  method, else `watchdogFile`, else the first registered provider. A provider
  `ack()` is used when present (its result must be `{by, at}`; failures become
  500 `alert_ack_failed` unless already an `AppError`); otherwise (or for the
  default watchdog provider without `ack`) it merges `{by: current username,
  at: ISO-8601}` into the default `acks.json` using a same-directory temp file
  and atomic rename. A write failure returns 500 `alert_ack_failed` with a
  generic message (no paths). Audit: action `alert.ack`, target `key`, details
  `{key, by, at}`.

## Node catalog

- `GET /api/nodetypes` → `{items: NodeTypeInfo[]}`
- `GET /api/nodetypes/:code` → `NodeTypeInfo`

```ts
interface NodeTypeInfo {
  code: string
  category: string
  displayName: string
  description: string
  version: string
  configSchema: Record<string, unknown>
  outputs: string[]
  docs: string
  sideEffects: boolean
  scopes: ("flow" | "hook")[]
  runInTestMode: boolean
  available: boolean
  error: string | null
  plugin: { name: string; version: string } | null
}
```

`scopes` states where a node type may be placed. A normal flow node requires
`"flow"`; a hook requires `"hook"`. Invalid placements fail validation with
`node_scope_invalid` / `hook_scope_invalid`, and the runner enforces the same
gate. Definitions that omit `scopes` default to both for compatibility.
`runInTestMode: true` means test runs execute the node for real (including as a
hook); ordinary side-effecting nodes retain dry-run/skip semantics.

Node `configSchema` may carry non-validating Web form hints: `x-hidden: true`
keeps a legacy field stored without rendering it (server validation errors are
still shown), and `x-widget: "remote-select"` with `x-options-url` renders a
generic dropdown loaded with a same-origin cookie-authenticated `GET` that
returns `{items: [{value, label}]}`. `x-empty-text`, `x-empty-link` and
`x-empty-link-label` customize the empty state; an unknown current value is
kept as a disabled option and never silently cleared. `description` is
detailed technical documentation for agents/API/CLI and is never rendered in
the Web form or its tooltips. An optional string extension `x-help` is a
concise human hint shown as an info icon with a hover/focus Tooltip next to
the field label; required markers, validation errors and loading states stay
inline. `x-help` is actionable, concise tooltip guidance (format, example,
default or consequence), a single line typically at most 60 characters rather
than a paragraph. Optional short `placeholder` values give inline examples
(for example a URL, path or identifier). Built-in schemas use `x-help`
(general's thirteen nodes: 99 entries [97 definitions; shared language/runtime hints
counted on both code and script]), while full `description` text is preserved;
external plugins add `x-help` when they want Web hints.
These hints do not change JSON Schema validation. Node validation and
execution contexts receive `userId` (the acting user for validation and test
runs, the published revision's publisher for real runs, absent for non-user
actors); execution contexts also receive optional `userAssets` (the effective
personal asset scope, see [Code assets](#code-assets)). See
[plugin-spec.md](plugin-spec.md#5-node-definitions) for the full semantics.

## Plugins

`GET /api/plugins` requires `read` (every active session; anonymous requests
return 401). All other plugin management endpoints require `admin`.

- `GET /api/plugins` → `{items: PluginInfo[]}`. The list starts with
  in-memory built-in plugins sorted by ascending `order` (default 1000;
  registration order breaks ties), followed by installed external plugins
  sorted by package name. Built-in entries have `builtin: true`,
  `source: null`, `activeVersion: version` and `installedVersions: [version]`;
  `enabled`/`status` reflect their current state (default enabled/active) and
  persist for disableable built-ins. They are never written to `plugins` or
  `plugin_versions`. The built-in manifest defines eleven entries; `general` is
  loaded dynamically and appended as the twelfth, for twelve built-ins total:
  `@epscheduler/plugin-general` (order 0, `canDisable: false`, thirteen
  `general.*` nodes), `@epscheduler/plugin-nodes` (order 10,
  `canDisable: false`), `@epscheduler/plugin-assets` (order 20, `canDisable: true`),
  `@epscheduler/plugin-jobs` (order 30, `canDisable: true`, requires `nodes`,
  `assets`), `@epscheduler/plugin-runs` (order 40, `canDisable: true`,
  requires `nodes`, `assets`, `jobs`), `@epscheduler/plugin-backfill`
  (order 45, `canDisable: true`, requires `jobs`, `runs`, components
  `web:batch-runs` and `api:backfill`), `@epscheduler/plugin-alerts`
  (order 47, `canDisable: true`, requires `[]`, components
  `node:alerts.notify`, `web:alerts` and `api:alerts`),
  `@epscheduler/plugin-scheduler` (order 50,
  `canDisable: true`, requires `jobs`, `runs`),
  `@epscheduler/plugin-catalog` (order 60, `canDisable: true`, requires
  `nodes`), `@epscheduler/plugin-plugins` (order 70, `canDisable: false`),
  `@epscheduler/plugin-settings` (order 75, `canDisable: false`, metadata-only,
  component `web:settings`) and `@epscheduler/plugin-admin` (order 80,
  `canDisable: true`, components `api:users` and `api:audits`, no
  `web:system`). Each entry
  includes `requires: string[]` (external plugins expose optional manifest
  `epscheduler.requires`, default `[]`). Enable/disable state of disableable
  built-ins is persisted in `builtin_plugin_state` and restored after restart.
  Every entry has 17 fields and also includes `components: PluginComponentInfo[]`
  (see [Plugin components](#plugin-components)).
- `POST /api/plugins/resolve` body `{url, ref?}` → `PluginResolveResult`:
  `{release: {tag, commit, url}, plugins: PluginCandidate[]}`. `release.commit`
  is the authoritative full commit used as `expected.commit`.
- `POST /api/plugins/install` body
  `{url, ref?, package, confirm: true, expected: {commit, sha256}}` →
  `PluginInfo`. `expected` binds the installation to the exact release and
  tarball shown by resolve; a changed release, commit, digest or manifest is
  rejected. If installation activates the package, plugin-level `requires` and
  enabled component `requires` are validated after activation; failure
  deactivates it and returns 409 `plugin.dependency_unavailable` (see
  [Plugin components](#plugin-components)). `install-bundle` and
  `install-upload` use the same activation path and validation.
- `POST /api/plugins/resolve-bundle` body `{path}` → `PluginResolveResult`
  for a server-local offline bundle. The bundle's index commit is reported as
  `release.commit` (and `tag` is its release train name).
- `POST /api/plugins/enable` / `disable` body `{name}` → `PluginInfo`. For a
  built-in plugin these are allowed only when `canDisable: true` (assets,
  jobs, runs, backfill, alerts, scheduler, catalog, admin); the state is persisted in
  `builtin_plugin_state` (migration v2), disabling disposes the built-in
  component and removes its host routes immediately, and enabling loads them
  again. Enabling a built-in with missing active `requires` returns 409
  `plugin.dependency_unavailable` with details `{name, requires, missing}`.
  Disabling a built-in required by active plugins returns 409
  `plugin.required_by` with details `{name, id, dependents}` and does not
  cascade; disable dependents first (for example scheduler → runs → jobs →
  assets before stopping assets) and enable in reverse order.
  `canDisable: false` built-ins reject both with 409
  `plugin.builtin_readonly`.
- `POST /api/plugins/rollback` body `{name, version}` → `PluginInfo`. After
  activating the target version, plugin-level and enabled component
  dependencies are validated; failure deactivates the target, restores the
  previous active version when one exists (otherwise leaves the plugin
  failed), and returns 409 `plugin.dependency_unavailable`.
- `POST /api/plugins/remove` body `{name}` → 204
  (`rollback` and `remove` always return 409 `plugin.builtin_readonly` for a
  built-in plugin and leave its state, nodes and the database unchanged.
  Installing or uploading an external package whose name is reserved by a
  built-in plugin returns 409 `plugin.builtin_name_reserved`.)
- `POST /api/plugins/install-bundle` body
  `{path, package, confirm: true, expected: {commit, sha256}}` → `PluginInfo`.
  `path` is a server-local offline bundle directory or deterministic `.tgz`
  (or `.zip`) containing `eps-plugins.json` and its tarballs. The same validation,
  extraction and activation path is used; admin/CLI only. The path must be
  absolute and is never accepted from a non-admin. A `.tgz` bundle is itself
  subject to the same entry-count/path/size extraction limits as a plugin
  tarball. Bundle checksums provide integrity, not signer authenticity; an
  operator may verify the digest out of band before installation.

### Local file upload

The web console can send a local offline bundle to the server without placing
it in a server directory first:

- `POST /api/plugins/resolve-upload?filename=<name>` (admin). The request body
  is the raw archive bytes with `Content-Type: application/zip`,
  `application/gzip`, `application/x-gzip` or `application/octet-stream`.
  Accepted bundles are `.zip`, `.tgz` or `.tar.gz` archives containing
  `eps-plugins.json` and its tarballs at the archive root or inside one
  top-level directory. Maximum upload size is 64 MiB. The response is
  `{uploadId, release, plugins}`: `uploadId` is an unguessable 32-character
  lowercase hex id valid for one hour and is used by the install call;
  `release`/`plugins` have the same shapes as the GitHub resolve response.
  For uploaded bundles `release.url` is `upload:<filename>` (not a remote
  URL) and is recorded as the installed plugin's source.
  Archive entries are validated and extracted with the same limits and path
  rules as plugin tarballs (no absolute paths, `..`, backslashes, links,
  devices, duplicate paths, oversized entries or files). Unsupported archive
  types return 415 `plugin.unsupported_archive`; files larger than the limit
  return 413 `plugin.upload_too_large`.
- `POST /api/plugins/install-upload` body
  `{uploadId, package, confirm: true, expected: {commit, sha256}}` →
  `PluginInfo`. The server resolves the staged bundle, verifies expected
  commit/SHA-256, validates the package and activates it through the same
  installation path as GitHub releases. Unknown or expired upload ids return
  404 `plugin.upload_expired`. A successful install removes the staged upload;
  failed attempts may be retried until expiry.

Local uploads are subject to the same trust model as GitHub installation:
the operator confirms a specific package version and checksum before any code
is activated. The uploaded archive is stored under the server data directory
only for the short staging window and is never committed or logged.

Installing a version that is already present in the immutable version store
returns 409 `plugin.already_installed`; the host never deletes or overwrites a
directory that may still be active. Install a new version or remove a
disabled/unreferenced package first.

Scoped package names contain `/`, so plugin names are passed in request
bodies or selected from the list rather than placed in path segments.

```ts
interface PluginCandidate {
  name: string
  version: string
  displayName: string
  description: string
  engines: { epscheduler: string }
  apiVersion: number
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  tarball: string
  sha256: string
}

interface PluginInfo {
  name: string
  /** Active version when enabled; otherwise the last/selected installed version shown to the operator. */
  version: string
  activeVersion: string | null
  installedVersions: string[]
  enabled: boolean
  status: "active" | "disabled" | "failed"
  error: string | null
  displayName: string
  description: string
  source: { url: string; ref: string; commit: string; sha256: string } | null
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  installedAt: string
  /** True for server-provided plugins registered in memory; false for installed external packages. */
  builtin: boolean
  /** Whether enable/disable operations are allowed. Built-ins set this per plugin (general, nodes, plugins and settings are false; assets, jobs, runs, backfill, alerts, scheduler, catalog and admin are true); rollback/remove are never allowed for built-ins. */
  canDisable: boolean
  /** Plugin ids (derived ids) that must be active for this plugin; built-ins declare this and external plugins expose optional manifest `epscheduler.requires` (default []). */
  requires: string[]
  /** Component-level metadata and state: nodes, Web pages, API groups and CLI commands. */
  components: PluginComponentInfo[]
}
```

`enable` activates the version currently shown in `version` (the last active
version after a disable, or the highest installed version if none was ever
active). `rollback` installs/activates exactly the requested installed
`{version}` and marks the plugin enabled. `disable` keeps installed versions
and the last active version for a later enable. Multiple installed versions
remain available for rollback; v1 never garbage-collects versions referenced
by a published revision. Removing a plugin is refused while referenced;
disabling is the supported retirement action.

For built-in plugins, `enable`/`disable` toggle in-memory state and persist
the choice for `canDisable: true` built-ins in the `builtin_plugin_state`
table (migration v2: `name`, `enabled`, `updated_at`; no row means enabled;
`canDisable: false` built-ins ignore stored state). Built-ins are never written
to `plugins` or `plugin_versions`, and their enable state is restored after a
restart. A built-in with a component is applied by the plugin manager with its
configured `config` merged with `{epsPlugin}` runtime info (`builtin: true`);
its registrations, including host routes, exist only while enabled. Built-ins
cannot be rolled back or removed.

A disabled built-in releases its derived plugin id. An external package with a
different package name but the same derived id (for example
`@acme/plugin-jobs` → `jobs`) can then be installed and activated; the list
shows both the disabled built-in entry and the active external plugin, and the
state survives a restart. The replacement owns that id for extension
contributions only: its `/api/ext/api/<id>/*` routes, `/ext/<id>/*` pages and
`eps ext` CLI commands. It never takes over the built-in's original host
routes (`/api/jobs*`, `/api/runs*`, etc.) or compiled console pages:
disableability / replaceability of the extension surface does not mean the
built-in as a whole can be replaced. Installing a same-id external package while
the built-in is enabled fails with 409 `plugin.extension_id_conflict`; the
failed install record is kept with `status: "failed"` and `enabled: false`
(removable) so it can be retried after the built-in is disabled. Enabling a
built-in while an active external plugin owns the same id also returns 409
`plugin.extension_id_conflict` with details `{name, id, owner}`. Installing an
external package with a built-in plugin's package name (enabled or disabled)
still returns 409 `plugin.builtin_name_reserved`.

### Plugin components

Every `PluginInfo` exposes `components: PluginComponentInfo[]`:

```ts
interface PluginComponentInfo {
  id: string
  type: "node" | "web" | "api" | "cli"
  label: string
  enabled: boolean
  canDisable: boolean
  requires: string[]
}
```

Components are sorted by type `node` → `web` → `api` → `cli`, then by `id`
ascending. `enabled` defaults to true; `canDisable: false` components are
read-only and always enabled. Each component has six fields:
`id`, `type`, `label`, `enabled`, `canDisable` and `requires` (sorted,
deduplicated component ids); the outer `PluginInfo` has 17 fields.
Component ids and dependencies are derived from contributions:

- node definitions → `node:<code>`, with the node `displayName` as `label`;
- extension Web pages (`registerWebPage`) → `web:<pageId>`, unless the
  contribution sets an explicit `component`;
- extension CLI commands (`registerCliCommand`) → `cli:<name>`, unless an
  explicit `component` is set;
- extension API routes and built-in host routes → `api:<first path segment>`
  after an optional `/api/` prefix (for example `/api/jobs` → `api:jobs`,
  `/webhook/:token` → `api:webhook`, `/api/hooks/...` → `api:hooks`,
  `/api/webhooks/...` → `api:webhooks`); an explicit `component` groups
  related routes (built-in jobs uses `api:webhooks` for the three public
  webhook paths);
- built-ins may declare extra static components (for example compiled Web
  pages) through `registerBuiltin` `components`, where each declaration may
  also carry `requires?: string[]`. Extension contributions
  (`registerWebPage`, `registerApiRoute`, `registerCliCommand`,
  `registerHostRoute`) accept optional `componentRequires?: string[]`; values
  must be arrays of non-empty component ids (deduplicated and sorted), and
  invalid values fail registration with 422 `plugin.extension_invalid`.
  Declared dependencies are merged with the default rules and deduplicated:
  `web:<suffix>` requires `api:<suffix>` when the same plugin provides it;
  `node:*` requires every `api:*` component of the same plugin; `api` and
  `cli` components have no default dependencies.

The default built-ins expose:

- general: `node:general.code`, `node:general.command`,
  `node:general.condition`, `node:general.file_list`, `node:general.file_read`,
  `node:general.file_write`, `node:general.foreach`, `node:general.glue`,
  `node:general.http_request`, `node:general.job_call`, `node:general.noop`,
  `node:general.rows_transform`, `node:general.script` (all `requires: []`);
- nodes and scheduler: no components;
- assets: `web:files` ("文件管理") requires `['api:assets']`; `api:assets`
  has `requires: []`;
- jobs: `web:jobs` ("作业列表") requires `['api:jobs']`;
  `web:job-editor` ("在线编辑器") requires
  `['api:assets', 'api:catalog', 'api:jobs']`; `api:jobs`, `api:transfer` and
  `api:webhooks` have `requires: []`;
- runs: `web:runs` ("运行历史") and `web:run-detail` ("运行详情") require
  `['api:runs']`; `api:runs` has `requires: []`;
- backfill: `web:batch-runs` ("批量运行") requires `['api:backfill']`;
  `api:backfill` has `requires: []`;
- alerts: `node:alerts.notify` ("告警") and `web:alerts` ("告警中心")
  require `['api:alerts']`; `api:alerts` has `requires: []`;
- catalog: `web:catalog` ("节点目录") requires `['api:catalog']`;
  `api:catalog` has `requires: []`;
- plugins: `web:plugins` ("插件管理", `canDisable: false`, `requires: []`);
- settings: `web:settings` ("设置", `canDisable: false`, `requires: []`);
- admin: `api:audits` and `api:users` (`requires: []`); no Web component
  (the former `web:system` is gone — the Settings page belongs to
  `@epscheduler/plugin-settings` and is independent of admin).

External plugins infer components from their node catalog and live extension
registrations; for example a page `accounts`, an API route `/accounts`, a CLI
command `accounts` and node definitions yield `web:accounts` (requires `['api:accounts']`),
`api:accounts` (`[]`), `cli:accounts` (`[]`) and
`node:<code>` entries (`requires: ['api:accounts']` when the plugin has that
API group).

- `POST /api/plugins/components/enable` / `disable` (admin-only;
  cookie-authenticated writes require `x-csrf-token`, Bearer writes are exempt)
  body `{name, component}` → the updated `PluginInfo`. Toggling a component
  does not unload, disable or cascade to its parent plugin.
- Errors: a non-object body, missing/non-string/empty `name` or `component`, or
  malformed JSON returns 400 `invalid_request`; an unknown plugin returns 404
  `not_found` with details `{reason: "plugin_not_found", name}`; a disabled or
  non-active parent plugin returns 409 `plugin.disabled` with details `{name}`
  (checked before component lookup); an unknown component returns 404
  `plugin.component_not_found` with details `{name, component}`; disabling a
  `canDisable: false` component returns 409 `plugin.component_readonly` with
  details `{name, component}` (enabling a read-only component is an idempotent
  200 and writes no state).
- Disable checks run in this order after the checks above: read-only
  components return `plugin.component_readonly`; then enabled components of
  active plugins (including the same plugin, excluding the target itself)
  whose `requires` contains the target return 409
  `plugin.component_required_by` with details
  `{name, component, dependents: [{plugin, component}]}` (sorted by plugin
  then component, no cascade); then, for a `node:*` target referenced by any
  `job_revisions` row (all revisions, including disabled jobs and history) or
  by a `pending`/`running` run definition, return 409 `plugin.component_in_use`
  with details `{name, component, code, jobs, runs}` (`jobs` is the sorted job
  code list; `runs` lists `jobCode/runSeq`; empty lists do not block).
  Disabling a node component never terminates runs; enabling does not perform
  the in-use check.
- Enabling a component checks that every id in its `requires` is an enabled
  component of an active plugin (or of the same plugin) and returns 409
  `plugin.component_dependency_unavailable` with details
  `{name, component, missing}` while any target is missing, disabled or its
  parent plugin is inactive.
- Successful toggles audit `plugin.component.enable` /
  `plugin.component.disable` with target equal to the plugin name, details
  `{component}`, actor and client IP; failed operations are not audited.
- Component state is persisted in `plugin_component_state` (migration v3:
  `plugin_name`, `component_id`, `enabled` CHECK 0/1, `updated_at`, primary
  key `(plugin_name, component_id)`). No row means enabled; only
  `canDisable: true` components store state; `canDisable: false` components
  ignore stored state and stay enabled. Disabling the parent plugin keeps the
  component rows and the saved state is applied again when the parent is
  enabled or the host restarts. Built-ins are never written to
  `plugins`/`plugin_versions`. Migration v3 is idempotent: a legacy database
  with an old v3 "account providers" row is relabelled in place and upgraded,
  and its legacy tables are left untouched.
- Gating is immediate. Disabled Web page components are filtered from
  `GET /api/ext/ui` (and built-in console pages check the matching
  `web:<pageId>` component; a missing component is treated as available for
  backward compatibility). Disabled CLI commands are filtered from
  `GET /api/ext/commands` and `POST /api/ext/cli/...` returns 404 `not_found`.
  Disabled API components make their `/api/ext/api/<pluginId>/*` routes and
  built-in host routes return 404 `not_found`. Disabled node components are
  hidden from `/api/nodetypes` and `/api/nodetypes/:code` (404) and graph
  validation reports `node_type_unknown` for validate, publish and test runs.
  Enabling a component restores its surface immediately. Component disabling
  is an availability gate, not a sandbox: the parent plugin remains loaded.
  Disabling a node component is blocked by the in-use check above, while other
  components can be disabled independently once their dependents are disabled.
  Migration v4 adds the job-resource tables/columns and migration v5 adds job ownership/authorizations; component state itself stays on v3.

Plugin-level enable/disable also respects component dependencies. Disabling a
plugin returns 409 `plugin.required_by` with details
`{name, id, dependents, componentDependents}` when either active plugins
require it (`dependents`), or enabled components of other active plugins
require any of its components (`componentDependents: [{plugin, component}]`);
both arrays are sorted and present (empty when none), and a plugin's own
components requiring its own components do not block its disable. Enabling a
plugin first checks plugin-level dependencies (`{name, requires, missing}`);
after activation it validates enabled components' `requires` and returns 409
`plugin.dependency_unavailable` with `missing` (merged and sorted) and
`componentMissing: [{component, requires, missing}]` when component
dependencies are unavailable; the enable rolls back (built-in returns to
disabled; external is deactivated back to disabled/failed state) without
leaving active routes. For example, disabling `web:job-editor` first allows
`jobs` to be enabled while `catalog` is disabled.
The web console formats `plugin.dependency_unavailable` from `missing` only
(`缺少依赖：missing`, which already includes component ids) and does not expand
`componentMissing` detail entries; the API still returns the full
`componentMissing` array.

Dependency validation applies beyond enable/component toggles. `install`,
`install-bundle` and `install-upload`, whenever they activate the package,
validate plugin-level `requires` and enabled component `requires` after
activation; on failure the plugin is deactivated and the API returns 409
`plugin.dependency_unavailable` with details
`{name, requires, missing, componentMissing?}` (`componentMissing` is present
when component dependencies fail; `missing` merges plugin and component
missing ids sorted). The installation record is retained with
`status: "failed"`, `enabled: false` and `active_version: null` (removable,
no extensions/nodes exposed). If an already active version exists, a newly
installed version is stored inactive without switching, so no activation or
dependency check runs until it is enabled/rolled back. `rollback` validates
the target version after activation and restores the previous active version
on failure (or leaves the plugin failed when none exists); the failed target
version is not active and its routes/pages are not exposed. On startup (`init`),
persisted external plugins are activated and validated in order: missing
plugin/component dependencies mark them `enabled: false`, `status: "failed"`,
`error: ...`, `active_version: null`; they are retried in multiple rounds as
other external plugins load until a full round makes no progress (multi-level
reverse-ordered dependency chains converge), and plugins still unresolved
remain failed/disabled. Active built-in components persisting `enabled` whose required
components are missing are automatically disabled by writing `enabled=0` to
`plugin_component_state` (migration v3), so no unavailable component is
advertised as active. Inferred extension components refresh from live
registrations while the owner is active, and an empty fresh set replaces the
cache (so upgrade/rollback removing all contributions leaves `components: []`);
inactive owners retain the last cache.

### Plugin settings

A plugin may contribute settings sections backed by its own Web pages through
`ctx.extensions.registerSettings(owner, {id, title, description?, order?, pageId})`:

- `id` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique within the plugin;
  duplicate ids return 409 `plugin.extension_conflict`. `title` is required
  and trimmed non-empty; `description` is an optional string (trimmed, default
  `""`); `order` is an optional finite number (default 100); `pageId` matches
  the same id pattern and names a Web page registered by the same plugin.
  Invalid values or an owner mismatch return 422 `plugin.extension_invalid`.
- Registration returns an idempotent disposer; `clearOwner`, plugin disable,
  removal or activation failure removes the owner's settings sections. The page
  reference is resolved at list time, not registration time: the page may be
  registered later, a missing page omits the section, and the referenced page's
  Web component (`web:<pageId>` or its explicit `component`) must be enabled.
  Disabling that component hides the section; enabling it restores the
  section. Only sections of active plugins are listed. Settings are not
  components and do not appear in `PluginInfo.components`.
- `GET /api/ext/settings` requires an authenticated session with `read`
  capability (admin, editor, operator and viewer all receive 200; anonymous
  requests return 401) and returns `{items: PluginSettingsInfo[]}`. Items are
  sorted by `order` ascending, then `pluginDisplayName`, `pluginName` and `id`
  (string comparison).

```ts
interface PluginSettingsInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  title: string
  description: string
  order: number
  pageId: string
  url: string
  path: string
  label: string
}
```

`url`, `path` and `label` come from the referenced page (`url` is the versioned
asset URL, `path` the SPA path and `label` the page label). Settings UI and
data persistence belong to the plugin; the host only lists sections and embeds
the referenced page in an iframe with the same sandbox attributes as plugin
Web pages
(`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`, no
referrer). The Web console exposes these sections on its
Settings page (`/settings`; legacy `/system` redirects there preserving query
and hash), provided by the always-active `@epscheduler/plugin-settings`
(`web:settings`, non-disableable) and available to every authenticated role
independently of the `admin` plugin (the settings page itself is not an admin
component). Admin users see the built-in system sections 系统概览 (`info`),
用户管理 (`users`) and 操作记录 (`audit`) plus plugin sections; disabling the
`admin` plugin removes only its `/api/users*`/`/api/system/audits` APIs and
leaves the Settings page in place. Non-admin users see only plugin sections, default to the
first plugin section, and `?tab=info|users|audit` (or any unknown or hidden
tab) falls back to the first plugin section; with no plugin sections they see
the `settings-empty` state ("暂无可配置的设置" / "目前没有可配置的插件设置。")
and make no admin API calls. The header description reads "管理用户、查看操作记录，并配置插件。"
for admins and "管理个人设置与插件提供的设置。" for other roles.

External plugin Web pages referenced by an active settings section
(matching `pluginId` + `pageId`) are hidden from the main console navigation
while the Settings page is available and the settings list has loaded
successfully. If the settings request fails or the Settings page is
unavailable, external navigation fails open (entries remain visible);
direct `/ext/<pluginId>/<pageId>` routes and iframe pages remain available
regardless of navigation visibility, and unreferenced external pages still
appear in navigation. Settings and extension-page caches refresh after plugin
lifecycle/component actions and user switches. Plugin-provided account
settings are reached through 设置 → 账号设置 instead of a main navigation
entry; moving them adds no database, key or account migration.

Plugin installation errors are distinguishable by `error.code` (see the
stable code list at the top): unsupported URL, repository unreachable/private,
no release, invalid index, digest mismatch, release mismatch, incompatible
engine/api version, invalid package, activation failed.

Release index entries and the package manifest inside the tarball must agree
on `name`, `version`, `engines.epscheduler`, `apiVersion`, `permissions` and
`nodes`. Activation verifies that the node codes actually registered equal the
static catalog. A node code already owned by another active provider causes
activation to fail without disturbing the existing provider. Disabling,
switching or removing a package with active/queued runs using it returns 409
`plugin.active_runs`; removing a package referenced by any published revision
returns 409 `plugin.referenced_by_revision`.

## Events

`GET /api/events` streams `run.updated`, `node.updated`, `log` and
`plugin.updated`. Each event re-authenticates the session and reads the
user's current role; deactivation, deletion, session expiry or a role
downgrade takes effect immediately on an already-open stream. For non-admin
subscribers, events carrying a `jobCode` that the caller cannot see are
dropped; `plugin.updated` is global. Visibility is evaluated per event, so a
grant or owner transfer takes effect on the existing stream.

- `GET /api/events` (authenticated) → `text/event-stream`.
- Named events `run.updated`, `node.updated`, `log`, `plugin.updated`.
  `data` is JSON. A `log` event has
  `{jobCode, runSeq, nodeKey, line}`; other events carry the updated object.
- Browser `EventSource` uses the same-origin session cookie; CLI/test clients
  may use `Authorization: Bearer`. A 15-second heartbeat comment keeps
  intermediaries open. Events are best-effort live notifications without
  replay: after reconnecting, clients refetch the run (or list) to recover
  missed state. SSE applies the same active-user check as HTTP.
- The SSE endpoint is part of the kernel and remains available independently
  of built-in enable state; the jobs/runs services publish run, node and log
  events.

## System and users

- `GET /api/health` (public) → `{status:"ok", version, uptimeSeconds}`.
- `GET /api/system/info` → `{version, node, cordis, uptimeSeconds, plugins, nodes}`
  where `plugins` is the number of active plugins including built-in plugins
  (twelve by default; the count changes as built-in or external plugins are
  enabled or disabled) and `nodes` is the number of available registered node
  types, read lazily from the nodes built-in registry (0 when unavailable).
- `GET /api/system/stats` → `{jobs, enabledJobs, runs, plugins, users?}`;
  for non-admins `jobs`/`enabledJobs`/`runs` count only jobs visible to the
  caller (admins get global counts);
  `plugins` counts installed external plugins recorded in the database
  (built-ins are not counted); `users` is present only for admins.

The user and audit endpoints below are host routes owned by the built-in
`@epscheduler/plugin-admin`. They require `admin`, enforce the original RBAC,
CSRF and audit behaviour, and return 404 `not_found` for every caller
(including unauthenticated requests) while the admin plugin is disabled. They
are restored when it is re-enabled.

- `GET /api/system/audits?page=&size=` (admin) → paginated audit records:
  `{id, at, actor, action, target, details, ip}`. `details` is recursively
  redacted for keys such as password, secret, token, cookie, authorization,
  apiKey, accessToken and refreshToken; standalone `eps_ai_`-prefixed agent
  access tokens are masked as well. Required audited actions include
  login success/failure, logout, password change, agent access token create/revoke, job create/update/delete, validate/publish/
  rollback/enable/disable, run start/stop/retry, webhook trigger, user
  create/update/delete, plugin resolve/install/enable/disable/rollback/remove/
  install-bundle, component enable/disable, asset write/delete, and schedule/
  hook events. Audit rows are append-only.
- `GET /api/users` (admin) → `{items: User[]}`.
- `POST /api/users` (admin) body `{username, displayName, password, role}` → 201 `User`.
- `PATCH /api/users/:id` (admin) body partial user/password → `User`.
- Passwords must be strings of at least 6 characters; there are no other
  composition or maximum-length restrictions, and values are not trimmed.
- `DELETE /api/users/:id` (admin) → 204.

## Plugin extensions

Enabled plugins can contribute server API routes, Web pages, slots, CLI
commands and settings sections through the host `ctx.extensions` service (SDK
`PluginExtensionsService`). These use `registerWebPage`, `registerSlot`,
`registerApiRoute`, `registerCliCommand`, `registerHostRoute` (built-in owners
only) and `registerSettings`.
The registry is in memory and owned by each plugin's runtime identity
(`config.epsPlugin = {name, version, id, dir, dataDir, builtin?}`; `builtin` is
true for built-in plugins); it holds Web pages, slots, extension API routes,
CLI commands, built-in host routes and settings sections. When a plugin is
disabled, removed or fails activation, all of its pages, slots, routes,
commands and settings sections disappear immediately and are restored when the
plugin is activated again.
Plugins store any data they need themselves. Personal accounts are not part of
the core: `/api/accounts*` paths are not routed and return 404 `not_found`,
and the core ships no account UI; a plugin may provide account pages and
register them as settings sections (for example 账号设置 under 设置).
Current migrations (v1 initial schema, v2 built-in plugin state, v3 plugin
component state) create no account tables, while
legacy `user_accounts`/account provider tables in an old database are left
untouched. A plugin that provides account-like features owns its storage, API,
pages and encryption keys. Moving account configuration into Settings adds no
database, key or account migration.

All extension endpoints require an authenticated session (at least the `read`
capability); anonymous requests return 401 `unauthenticated`. Plugin API
routes check their declared capability, and cookie-authenticated writes on
every extension endpoint require `x-csrf-token`; Bearer-authenticated writes
are exempt.

- `GET /api/ext/ui` and `GET /api/ext/pages` → 200 `{items: PluginWebPageInfo[]}`
  (identical responses) in registration order, filtered server-side to the
  authenticated caller's role. Each page has `pluginId`, `pluginName`,
  `pluginVersion`, `pluginDisplayName`, `id`, `label`, `title` (defaults to
  `label`), `roles` (normalized allowlist array; `[]` means all authenticated
  roles), `path` (`/ext/<pluginId>/<pageId>`) and `url`
  (`/api/ext/assets/<pluginId>/<entry>?v=<pluginVersion>`). These are pages
  registered through `ctx.extensions.registerWebPage`; built-in console pages
  are compiled into the Web app and are not listed here: jobs (including
  `job-editor`), runs, backfill, alerts, catalog, assets/files, plugins and
  settings. Admin has no compiled page or `web:system` component. `roles` is an optional
  `Role[]` allowlist (`admin`, `editor`, `operator`, `viewer`); omitted or
  empty means all authenticated roles, a non-empty list is strict (admin has
  no bypass), invalid/non-array values fail page registration with 422
  `plugin.extension_invalid`, and duplicate roles are removed preserving order.
  Only active plugins' pages whose `web:<pageId>` component is enabled and
  whose `roles` allow the caller are listed; the Web console hides navigation
  for disallowed roles, rejects direct `/ext/<pluginId>/<pageId>` access with
  a no-permission view (no iframe), excludes them from landing fallback, and
  refreshes after plugin lifecycle/role changes. `GET /api/ext/assets/*` is
  not a role-gated page listing; pages still load inside the authenticated
  iframe only after the host role check.
- `GET /api/ext/slots` → 200 `{items: PluginSlotInfo[]}` (authenticated
  `read`; anonymous 401; all four roles 200; no query parameters). Each item
  has `pluginId`, `pluginName`, `pluginVersion`, `pluginDisplayName`, `id`,
  `slot` (`run.detail.actions` | `run.artifact.renderer` |
  `job.settings.sections`), `title`, `description`, `pageId` (`string | null`),
  `pagePath` (`/ext/<pluginId>/<pageId>` or `null`) and `roles`. Items are
  sorted by slot order (`run.detail.actions` → `run.artifact.renderer` →
  `job.settings.sections`), then `pluginDisplayName`, `pluginName` and `id`
  (string comparison). Only active owners' slots are listed; a slot with `pageId` is
  omitted when its referenced page is missing, its page Web component is
  disabled, or the caller's role is disallowed by the page's `roles`; the
  slot's own non-empty `roles` allowlist must also include the caller (empty
  means all authenticated roles; admin has no bypass). Invalid contributions
  fail registration with 422 `plugin.extension_invalid`; duplicate id within
  a plugin returns 409 `plugin.extension_conflict`. Slots are removed when
  their owner is cleared/disabled/uninstalled, when a referenced page is
  unregistered, or when their disposer runs. See
  [docs/plugin-spec.md](plugin-spec.md#extension-runtime) for registration
  fields and the iframe `postMessage` protocol.
- `GET /api/ext/commands` → 200 `{items: PluginCliCommandInfo[]}` in
  registration order, with `pluginId`, `pluginName`, `pluginVersion`,
  `pluginDisplayName`, `name`, `summary` and `usage`. Commands whose
  `cli:<name>` component is disabled are filtered out.
- `GET /api/ext/assets/:pluginId/*` → the raw file from an active plugin's
  `web/` directory, requiring `read`. Only regular files with an allowlisted
  extension are served: `.html`, `.js`, `.css`, `.json`, `.svg`, `.png`,
  `.jpg`, `.jpeg`, `.ico`, `.woff2` and `.txt`, with the matching
  `Content-Type` and `Cache-Control: no-cache`. Traversal, backslashes, NUL,
  symlinks, directories, unsupported extensions, unknown or inactive plugins,
  and plugins without a registered Web page return 404 `not_found`.
- `/api/ext/api/:pluginId/*` and `/api/ext/api/:pluginId` accept `GET`, `POST`,
  `PUT`, `PATCH` and `DELETE` and dispatch to the matching plugin route.
  Routes support `:param` segments; parameter values are URL-decoded and
  trailing slashes are ignored. An unknown plugin, unknown path or unmatched
  method returns 404 `not_found` after authentication. The handler receives
  `{params, query, body, user, csrfToken?}`; `user` is the authenticated
  caller and `csrfToken` is present only for cookie authentication. A plain
  return value is sent as 200 JSON (an empty 200 for `undefined`);
  `reply(status, body?)` selects another status (204 or an omitted body sends
  no body); `error(status, code, message, details?)` returns the standard
  error envelope with `details` defaulting to `null`. A thrown error returns
  500 `internal_error` without exposing its message or stack. Malformed JSON
  bodies return 400 `invalid_request`. A route whose API component is disabled
  returns 404 `not_found`.
- `POST /api/ext/cli/:pluginId/:command` body `{args?: string[]}` → the plugin
  CLI handler's result with the same response rules as plugin API routes.
  `args` defaults to `[]`; a non-object body or non-string `args` entries
  return 400 `invalid_request`; an unknown plugin or command returns 404
  `not_found`. This endpoint requires `read` and enforces CSRF for
  cookie-authenticated calls; it grants no capability beyond `read` unless the
  plugin implements its own checks.

Built-in plugins can register full host routes through
`ctx.extensions.registerHostRoute(owner, {method?, url, capability?, handler})`.
Only built-in owners are accepted; external plugins receive 422
`plugin.extension_invalid`. `url` must be an absolute path under `/api/`
(`/webhook/` is also accepted for public webhook routes) and supports
`:param` segments; it rejects `*`, `?`, `#`, backslashes, whitespace and
empty/`.`/`..` segments. `capability` defaults to `read` and accepts `public`,
`read`, `run`, `edit`, `admin`; `public` skips authentication. The handler
receives `{req, reply, user, csrfToken, ip, params, query, body, audit}`;
`user` and `csrfToken` are null for public routes, and
`audit(actor, action, target, details?, ip?)` records an audit entry with host
redaction. Plain return values, `reply()`, `error()` and thrown-error handling
follow the plugin API rules. Duplicate method+path shapes among host routes
(parameter names ignored) return 409 `plugin.extension_conflict`. Host routes
are matched only while their built-in plugin is enabled; specific kernel and
`/api/ext/*` routes take precedence and unmatched `/api/*` or `/webhook/*`
paths return 404 `not_found`. Host routes are also gated by their API
component: disabling it makes the route group return 404 `not_found`.

The CLI exposes these commands as `eps ext list [--json]` and
`eps ext <pluginId> <command> [args...]`. Arguments after `<command>` are sent
to the plugin unchanged; use `--` before values that look like CLI options.
`eps ext list` prints JSON; for a command result, objects are pretty-printed
JSON while plain strings are printed raw by default, and a leading `--json`
forces JSON output for string results.

```ts
interface PluginWebPageInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  label: string
  title: string
  path: string
  url: string
  roles: Role[]
}

interface PluginCliCommandInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  name: string
  summary: string
  usage: string
}
```

Registration errors are 422 `plugin.extension_invalid` (invalid owner,
contribution, ids or paths, or an external caller of `registerHostRoute`), 409
`plugin.extension_conflict` (duplicate page id, CLI command name or API route
method+path shape within one plugin, or duplicate host route method+path
shape across built-ins; parameter names do not affect route conflict
detection) and 409 `plugin.extension_id_conflict`
(the derived plugin id is already owned by another active plugin or a
built-in). Plugin ids derive from the package name: last segment, strip a
leading `eps-plugin-` or `plugin-`, non-alphanumerics to `-`, lowercase
(`@acme/eps-plugin-warehouse` → `warehouse`). During install or enable, the
plugin manager reports an activation failure as 422 `plugin.activation_failed`
with the original message.

Limits and security:

- Plugin page ids and CLI command names match `^[a-z0-9][a-z0-9_-]{0,31}$`.
  Route paths are relative, start with `/`, and allow literal segments and
  `:param` names (`[A-Za-z0-9_]+`) only (no `*`, `?`, `#` or backslashes).
  Route and command capability defaults to `read` and accepts `read`, `run`,
  `edit` or `admin`.
- JSON request bodies use the host limit of 10 MiB.
- Plugin Web pages are same-origin assets loaded in an iframe
  (`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`,
  no referrer). The host never evaluates plugin JavaScript in its own document,
  but the iframe runs with the signed-in user's session and can call
  `/api/ext/api/<pluginId>/*` under the host's capability and CSRF checks. Only
  install trusted plugins; see [SECURITY.md](../SECURITY.md).

## Code assets

The assets root (`EPS_ASSETS_DIR`, default `<EPS_DATA_DIR>/assets`) contains
per-user personal directories `users/<userId>/`. Code-asset APIs resolve paths
only inside the authenticated caller's personal directory (created on demand),
and execution uses the executing user's personal directory. Logical paths
remain relative (`jobs/x.py`, `scripts/y.py`, `files/z.py`); the `users/<id>/`
prefix is internal and never appears in node configs or API responses/paths.
The `general.code` (entry function in a module) and `general.script` (script
file) nodes accept `language` (`python`, `javascript`, `typescript`, default
`python`) and optional `runtime`, and resolve their `module_path`/`path` in the
personal scope: test runs/retries use the initiating user, while real runs and
retries (manual, scheduler, webhook and retry-failed) use the latest published
revision's publisher (`created_by`), regardless of the triggering actor; hooks
use the same run identity. The optional `NodeExecutionContext.userAssets`
selects this scope; `general.code`/`general.script` resolve via
`ctx.userAssets ?? ctx.assets` and do not fall back to the shared/legacy assets
when `userAssets` is provided but the file is missing or the scope is
unavailable. If the publisher was deleted or no valid user identity exists,
the scope is unavailable: resolve/read/write/delete throw 403
`asset_owner_unavailable`, listing is empty, and the run fails safely. Test
runs never see another user's files. Other nodes (for example
`general.command` with a relative `cwd`) and legacy `ctx.assets` consumers
continue to use the shared legacy root under `EPS_ASSETS_DIR` unchanged;
personal isolation applies to code/script nodes and the code-asset APIs, not
to every asset consumer. The assets service and `/api/assets/code` endpoints
belong to the built-in assets plugin; `/api/runtime-environments` belongs to
catalog.

Legacy files directly under the base root are copied once on startup, after
the administrator seed, into personal roots of eligible existing users:
users whose current role is `admin` or `editor`, plus any existing user whose
username appears in `job_revisions.created_by`. The copy is filesystem-only
(this legacy-copy step adds no database migration; migration v4 is for job resources and migration v5 is for job ownership/authorizations): all regular safe files under the base root except
top-level `users/`, the marker `.legacy-assets-migrated-v1` and stale
`.eps-asset-write-*.tmp` files are copied preserving relative paths; symlinks,
non-regular files, unsafe/unreadable entries are skipped; existing destination
files are never overwritten. The marker is written after the attempt even when
some copies failed, so later startups do not recopy or resurrect deleted
copies. Legacy files stay on disk but personal APIs never serve the base root;
startup logs a summary. No new DB migration is added.

### Online code editing

All authenticated roles (`viewer`, `operator`, `editor`, `admin`) have the
`read` capability and may create/read/list/update/delete only their own code
assets; anonymous requests return 401. Cross-user access resolves inside the
caller's own scope and returns 404/no data (or conflicts) without leaking or
modifying another user's file, including for admins; there is no admin bypass.
Cookie-authenticated PUT/DELETE requests require `x-csrf-token`; Bearer writes
are exempt; GET requires no CSRF. The browser editor uses the following
endpoints (all belong to the built-in `assets` plugin and are gated by its
`api:assets` component: when `api:assets` is disabled or the `assets` plugin is
off, every endpoint returns 404 `not_found` for every caller):

In the Web node inspector for `general.code` and `general.script`, the raw
`module_path` / `path` field is hidden and replaced by a 代码文件 / 脚本文件
section showing the current filename and logical path (or an empty state) with
**上传文件**, **选择已有文件**, **在线编辑** and a **管理我的文件** link to
`/files` for users who can edit the job. Read-only roles in the job editor see
only the current file/empty state, with no action buttons or raw path input.
The underlying node configuration still stores `module_path` (`general.code`)
or `path` (`general.script`); API, CLI and agent schemas are unchanged.
`general.code` requires an entry function and runs only that function;
`general.script` runs the whole file and has no function name.

- `GET /api/assets/code?path=<relative-path>` → 200
  `{path, content, sha256, bytes}` for a file in the caller's personal scope.
  Missing/non-string `path` query returns 400 `invalid_request`; the file must
  be UTF-8 text without NUL bytes, at most 512 KiB (524288 bytes), and use one
  of `.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.mts` or `.cts`. Missing files
  return 404 `asset_not_found`; unsupported extensions return 422
  `asset_unsupported_type`; binary or invalid UTF-8 files return 422
  `asset_not_text`; oversized files return 413 `asset_too_large`; invalid
  paths or symlink/non-regular targets return 400 `invalid_asset_path`.
- `GET /api/assets/code/files` (GET requires no CSRF) → 200
  `{items: [{path, bytes, modifiedAt}]}` for the caller's own personal scope,
  for all four authenticated roles (anonymous 401). It recursively scans that
  personal root and returns only supported code extensions (case-insensitive
  `.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`) as relative POSIX
  paths, sorted by path Unicode code points. `bytes` is the on-disk size and
  `modifiedAt` is an ISO timestamp; no `content` or `sha256` is returned. It
  skips symlinks (file or directory), non-regular files, unsafe paths and
  unreadable entries; limits are `maxFiles = 2000` and `maxDepth = 12` path
  segments; an empty personal root returns `{items: []}`. The response remains
  a flat recursive list of all personal file metadata (no directory entries);
  directory grouping and browsing are Web-page behavior only.
- `PUT /api/assets/code` with body
  `{path, content, expectedSha256}` → 200
  `{path, sha256, bytes, created}` in the caller's personal scope. Missing or
  non-string `path`/`content`, missing `expectedSha256`, or an invalid
  `expectedSha256` value returns 400 `invalid_request`. `path` follows the
  safe logical-path rules (no absolute paths, drive prefixes, `~`,
  backslashes, NUL, empty/`.`/`..` segments or symlink traversal; Windows
  reserved names and trailing dots/spaces in segments are rejected; path at
  most 240 characters with segments at most 255 bytes); invalid paths or
  symlink/non-regular targets return 400 `invalid_asset_path`; unsupported
  extensions return 422 `asset_unsupported_type`. `content` is UTF-8 text
  (empty allowed) up to 512 KiB without NUL (`413 asset_too_large`,
  `422 asset_not_text`). Missing parent directories are created without
  following symlinks; the write is atomic.
  `expectedSha256: null` creates a new file and fails with 409
  `asset_conflict` if it already exists. A 64-character lowercase hex value
  overwrites only when it matches the current file's SHA-256; a missing file
  or different hash also returns 409 `asset_conflict`. Clients must re-read
  before overwriting; the server never forces an overwrite.
- `DELETE /api/assets/code?path=<relative-path>` → 204 with no body. Deletes a
  regular supported code asset in the caller's personal scope. A
  missing/non-string `path` query returns 400 `invalid_request`; invalid
  paths, symlink traversal or non-regular targets return 400
  `invalid_asset_path`; unsupported extensions return 422
  `asset_unsupported_type`; missing files return 404 `asset_not_found`.
  Cross-user paths stay in the caller's own scope and return 404 (never
  delete another user's file, including for admins). Cookie-authenticated
  DELETE requires CSRF.

Every successful PUT records an `asset.write` audit event with `path`,
`sha256`, `bytes` and `created`; every successful DELETE records an
`asset.delete` audit event whose target is the logical path and whose details
are `{path}`. Failed operations are not audited; code content is never stored
in audit records or logs. Node execution reads asset files at run time, so
saving an edit applies to subsequent runs (including already-published
revisions); currently running executions keep the content they already
loaded.

In the Web node inspector, uploading a local file uses the existing
`PUT /api/assets/code` endpoint (there is no separate upload endpoint) into
the user's own personal scope. The browser accepts `.py`, `.js`, `.mjs`,
`.cjs`, `.ts`, `.mts` and `.cts` files matching the node language (no automatic
language conversion), requires at most 512 KiB of valid UTF-8 text without NUL
bytes, and derives the target path `jobs/<basename>` for `general.code` or
`scripts/<basename>` for `general.script`; `<basename>` must satisfy the asset
path rules. If that path already exists, the UI reads the existing file's
SHA-256 with `GET /api/assets/code` and shows a destructive overwrite
confirmation explaining that other jobs of the same user using the file will
also read the new content; default focus is Cancel, Esc/Cancel makes no
changes, and confirming overwrites with `expectedSha256` set to the current
digest. Successful uploads write the path into the node config (`module_path`
or `path`), marking the draft dirty only when the path changed; failures show
human-readable reasons. The existing-file picker calls
`GET /api/assets/code/files`, lists only the user's own files, supports
loading/error/retry/empty/search and filters to extensions matching the
current language; selecting a file updates the config path. The node's
online editor continues to use `GET/PUT /api/assets/code` with SHA-256
conflict protection: in node mode its modal accepts a filename only (resolved
under `jobs/` or `scripts/`), requires re-opening when the filename changes,
confirms before discarding unsaved edits, and saves apply immediately to later
runs including published jobs.

The **文件管理** page (`/files`, navigation order 35, all authenticated roles)
is owned by the built-in `assets` plugin through the `web:files` component
(which requires `api:assets` and `web:files` component gating); disabling the
assets plugin, `web:files` or `api:assets` hides `nav-files` and makes
`/files` fall back like other built-in pages. It lists only the current user's
own files and browses them as a directory tree automatically derived from
their logical paths (for example `jobs/a.py`, `jobs/sub/b.js`,
`scripts/c.ts`, `files/x.py`): the root shows only top-level directories plus
root-level files without `/`; entering a directory shows only that
directory's direct subdirectories and direct files, supporting nested levels
up to 12 path segments and never recursively flattening deeper files.
Directories precede files; directories sort by name ascending and files by
file name ascending. Each directory row shows a folder icon, name button,
full directory path with trailing `/`, type 文件夹, recursive `N 个文件`
count and the subtree's latest modified time; it opens via the folder name
button or the 进入 action. Directory row testids are
`files-folder-row-{slug}` (with `data-dir={dirPath}`), main button
`files-folder-{slug}` (`aria-label="进入目录 <dirPath>"`) and action
`files-open-{slug}`, where slug is `codeAssetSlug(dirPath)`. Breadcrumb nav
`files-breadcrumb` (aria-label `文件目录`) contains root
`files-breadcrumb-root` and cumulative levels `files-breadcrumb-{slug}`, with
`aria-current="page"` on the current segment and clickable ancestors/root;
it remains usable in an empty non-root directory. The toolbar search
(placeholder `搜索当前目录`) filters only the current directory's direct
subdirectories (name/path contains query) and direct files (file name/path
contains query), case-insensitively; it never reveals deeper files from root,
switching directories clears the query, and no matches show `files-no-results`
with `没有找到匹配的文件或目录`. `files-summary` reads
`当前目录：X 个文件夹，Y 个文件 · 仅你自己可见` (counts of direct
subdirectories/direct files), and `files-upload-hint` states
`上传的文件保存在 files/ 目录。`. Loading, error/retry, empty root
(`files-empty`/`files-empty-upload`) and file-row/edit/delete testids and
columns (filename/path, language, size, modified time, actions) are unchanged;
an empty non-root directory shows `files-dir-empty`/`files-dir-empty-upload`
with the breadcrumb still visible. All roles including `viewer` and `operator`
can manage their own files here: **上传文件** accepts all supported code
extensions (not limited to a node language) into `files/<basename>` with the
same basename, ≤512 KiB, valid UTF-8/no-NUL and same-name overwrite
confirmation rules (existing SHA-256; default Cancel, Esc/Cancel no change);
successful upload or overwrite confirmation enters the `files` directory and
clears the search query from any current directory (uploads always save to
`files/<basename>`), while upload failure, overwrite cancel, edit save and
delete keep the current directory. Toolbar refresh keeps the current
directory; a full page reload resets to root (state is local, not
URL-synchronized). Deleting the last item in a directory leaves that virtual
current directory showing `files-dir-empty`, with breadcrumbs still returning
to ancestors/root. **在线编辑** opens the fixed-path editor (full path
read-only, no filename/path editing, language inferred from the extension;
conflict protection and unsaved-edit confirmation retained); **删除** requires
a destructive confirmation warning that jobs (including published ones) using
the file may fail on their next run while historical runs are unaffected,
defaults focus to Cancel, makes no change on Esc/Cancel, calls
`DELETE /api/assets/code?path=<relative-path>` and refreshes the list.
Ownership isolation applies to the APIs and runtime; it is not a sandbox
against trusted plugin/server code. `GET /api/assets/code/files` remains a
flat recursive metadata list of all personal files; directory grouping and
browsing are Web-page behavior only.

### Runtime environments

`GET /api/runtime-environments` (any authenticated user, read capability)
returns the runtime commands available to the code/script node form:

```json
{
  "python": [{ "label": "默认 Python（python3）", "value": "", "command": "python3", "isDefault": true }],
  "node": [{ "label": "默认 Node.js（v24.24.0）", "value": "", "command": "/usr/bin/node", "isDefault": true }]
}
```

The default option has `value: ""`; leaving `runtime` empty in a node uses
the server default (`EPS_PYTHON` or the platform Python command for Python;
`EPS_NODE` or `process.execPath` for JavaScript/TypeScript). Additional
options come from the optional `EPS_RUNTIME_ENVS` environment variable, a
JSON object mapping labels to commands:
`{"python": {"生产环境": "/opt/app/venv/bin/python"}, "node": {"Node 20": "/usr/local/bin/node20"}}`.
Malformed JSON or invalid entries are ignored. A selected option stores its
command string in the node's `runtime` field. Legacy jobs using
`general.script` with a `python` config field are mapped to `runtime` on
import, and `language` defaults to `python` when omitted.
`runtime` is spawned as a single executable (name or path); additional
arguments are not parsed, and the value is not an allow-list at the API layer.

## Security notes and explicit v1 limits

- **Outbound HTTP is unrestricted by design.** `general.http_request` and
  plugins can reach loopback, private networks and metadata endpoints because
  private integrations require that. Only trusted editors may author such
  nodes; run the service in a network you control. v1 does not provide an
  SSRF allow/deny list. `general.http_request` supports secret-backed `auth`
  and caps response bodies with `max_response_bytes` (default 10,000,000
  bytes, maximum 500,000,000); overly large responses abort instead of being
  buffered. Plugin installation itself is restricted to canonical
  GitHub HTTPS URLs (or an admin-supplied local bundle).
- **Secret references.** `secret://name`, `secret:name` and plain `name` all
  resolve the same logical key. Values resolve in order from in-memory
  overrides (`ctx.secrets.set`), registered `SecretProvider`s in registration
  order, then the environment variable `EPS_SECRET_<NORMALIZED_NAME>`
  (uppercase, runs of non-alphanumerics become `_`); a throwing provider is
  skipped and later providers/environment can still resolve. Values are never
  persisted. Node `output` and error messages are not automatically redacted;
  node logs scrub resolved `secretRef` strings, and read surfaces/audit mask
  secrets as described under [Job variables](#job-variables). Do not treat
  outputs, logs or errors as a secret store.
- **Plugin extensions.** Plugins can serve same-origin Web pages from their
  `web/` directory inside an iframe with the signed-in user's session, and
  register extension API routes (`/api/ext/api/<pluginId>/*`), CLI commands,
  settings sections and slots. Built-in plugins may additionally register full
  host routes (`/api/*` and public `/webhook/*`) through
  `ctx.extensions.registerHostRoute`; the host enforces authentication, the
  declared capability or `public` access and CSRF on cookie-authenticated
  writes, and serves assets only for active plugins with strict path and
  symlink checks. Plugin Web pages, slots and compiled-in built-in console
  pages have the same trust level as plugin server code; plugin settings
  sections and page-backed slots are plugin Web pages embedded under the same
  iframe sandbox and trust rules. Slots are listed by `GET /api/ext/slots`
  (anonymous 401, `read` for all authenticated roles); page-backed slots are
  hidden when the owner is inactive, the referenced page/component is missing
  or disabled, or the page or slot `roles` allowlist excludes the caller
  (empty means all authenticated roles; admin has no bypass). Slots are removed
  when their owner is cleared, disabled or uninstalled, when the referenced
  page is unregistered, or when their disposer runs. `GET
  /api/ext/settings` exposes settings section metadata to every authenticated
  role (anonymous 401) for active plugins whose referenced Web page component
  is enabled; only install trusted plugins.
- **Job resources.** Job resource routes follow job `read`/`edit`
  capabilities rather than personal file ownership; admins bypass owner and
  authorization checks, while job resources remain reachable only through
  job-scoped routes (not personal asset APIs). Reads of published snapshots are read-only; `general.file_write`
  rejects `job://` (`job_resource_read_only`) and real runs never fall back to
  the live draft when a referenced snapshot is missing (`job_resource_missing`).
  Path traversal, symlink escapes, file/directory collisions, quotas (2,000
  files, 512 KiB/file, 32 MiB/job, 12 segments, 240 characters) and unsafe
  names fail closed; audit records/logs contain paths, hashes and counts,
  never content. Archived/restored jobs are disabled and do not regain a
  webhook token; restoring over an existing code is refused.
- **Plugin catalog visibility.** `GET /api/plugins` is readable by every
  authenticated role and includes `source`, `error`, permissions and node
  metadata plus `components` (ids, labels and state). Do not store secrets
  or sensitive configuration in plugin metadata, component labels,
  settings-section titles/descriptions or error text; run only trusted plugins
  in a controlled deployment.
- **Plugin component gates.** Component enable/disable is an admin-only
  availability control (`POST /api/plugins/components/*`, audited, persisted
  in `plugin_component_state`), not a security boundary: the plugin code stays
  loaded and its other components keep running. Disabling a node component is
  blocked when any published revision or `pending`/`running` run references
  it (`plugin.component_in_use`), and disabling a required component or plugin
  is blocked with `plugin.component_required_by` / `plugin.required_by`; these
  checks protect references without terminating existing runs.
- **Webhooks.** Tokens have at least 256 bits of entropy, are stored hashed
  and are not rate-limited or idempotent in v1; put a reverse proxy in front
  for rate limiting and do not replay duplicate triggers blindly. A 429
  response is used for throttled login attempts and any future webhook
  limiter. Legacy-imported tokens are kept for cutover compatibility even if
  they are shorter; preview emits a `legacy_webhook_token_weak` warning and
  the operator MUST rotate them before exposing the job. Only tokens issued
  or rotated by v1 guarantee 256-bit entropy.
- **Reverse proxy.** Set `EPS_TRUST_PROXY=1` (or a trusted proxy CIDR/list
  accepted by Fastify) only when requests arrive through a trusted reverse
  proxy, so login throttling and audit records use the real client IP.
  Successful login clears that user's and source IP's failure buckets.
- **Job variable secrets.** `secretRef` variables resolve real credentials
  from `ctx.secrets` (in-memory override > registered `SecretProvider`s > `EPS_SECRET_*`); only the
  `secret://<ref>` marker is stored in `runs.params_json`, and drafts,
  revisions and YAML contain no secret value. Plaintext defaults/overrides are
  rejected, read surfaces/logs/`run.start` audit/backfill responses mask values
  as `'***'`; node `output` is not automatically redacted, and non-secret
  `defaultParams` remain plaintext. See [Job variables](#job-variables).
- **Subprocess nodes** run under the server account with the server
  environment. The assets root and work directory checks prevent accidental
  path escapes by configuration; they are not an OS sandbox.

## Legacy compatibility

The old FastAPI response shapes are not a contract for v1. Compatibility is
deliberately limited to what is needed to migrate jobs and preserve trigger
URLs:

| Legacy surface | v1 disposition |
|---|---|
| Legacy YAML export (`jobs:[{schema_version,job,graph}]`) | accepted by the import preview/apply endpoints; snake_case maps to camelCase, node codes and `nodeKey` names are preserved |
| `POST /api/hooks/:token` and `POST /webhook/:token` | kept (same token semantics; token stored hashed) |
| `POST /api/transfer/import/preview` / `apply` | kept; `{yaml}` remains accepted unchanged, plus `{yaml, resources}`, `{bundle}` or a direct `eps-job-bundle` object with optional `code`; `apply:false` is treated as preview |
| `POST /api/transfer/export`, job diff/params/duplicate/lock, code-asset editor, WebSocket `/ws/events`, `/api/agent-guide`, `/llms.txt`, `/api/system/settings` | not part of v1; inventory any caller and migrate it to the CLI/REST contract before cutover |
| Cookie/CSRF header names, snake_case fields and FastAPI error shape | changed; clients must use this contract |

Migration out of scope for the public repository: the exact list of internal
callers, business job names, private code assets and production cutover
evidence are maintained in a private operations repository. Public acceptance
is based on synthetic legacy fixtures and generic nodes; production cutover
requires separate approval.
