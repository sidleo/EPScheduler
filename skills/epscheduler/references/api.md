# EPScheduler API reference

This reference ships with the `epscheduler` agent skill (bundled CLI version {{VERSION}}); the
skill version follows the EPScheduler server release. It is written for agents. All API
paths are relative to the selected instance base URL.

Use the bundled CLI (`node scripts/eps.mjs`) for normal operations, and
`eps api <METHOD> <PATH> [--body <json>]` for any endpoint below without a dedicated CLI
command. The CLI adds `Authorization: Bearer <token>` from the instance config, so the token
does not need to appear in prompts or commands.

## Before you start

- Run `node scripts/eps.mjs skill check-update --all` at the start of a session. If
  `updateAvailable` is true, or an instance reports `skillNewer`, tell the human to download
  the current Agent Skill from the EPScheduler web console (top-bar Agent 接入 entry).
- Run `node scripts/eps.mjs instance list` to see configured instances. If the target
  instance is missing, ask the human for its base URL and an agent access token created in
  the web console (Agent 接入 -> Agent 访问令牌), then add it once:
  `node scripts/eps.mjs instance add <name> --server <url> --token-stdin` (or
  `--token <token>`; add `--use` to make it current). Adding an existing name requires
  `--replace`; confirm with the human before replacing. Never print the token or write it
  into files, job definitions, logs or replies.
- Every command targets the current instance unless `--instance <name>` is passed. Keep each
  instance base URL + token as a pair; never reuse a token across instances.
- The token acts as the user who created it: same role and same job visibility. Capability
  levels are `read`, `run`, `edit` and `admin`; a route call without the required capability
  returns 403 `forbidden`.
- Bearer requests do not need a CSRF header. Cookie-authenticated writes need `x-csrf-token`.
- Public endpoints need no token: `GET /api/health`,
  `GET /api/agent/skill/manifest`, `GET /api/agent/skill/download`, and the webhook trigger
  URLs `POST /webhook/:token` (aliases `/api/webhooks/:token` and `/api/hooks/:token`), which
  are authorized by the secret token in the URL itself.
- The token management endpoints (`/api/auth/ai-tokens`) require a login session; agent
  access tokens receive 403 `forbidden`. Create or revoke tokens only when the human asked
  for it.

## Response conventions

- JSON uses camelCase; times are ISO 8601 UTC strings.
- Paginated lists (`GET /api/jobs`, `GET /api/runs`, `GET /api/system/audits`) accept `page`
  (default 1) and `size` (default 20, maximum 200) and return `{items, total, page, size}`.
  Other lists return `{items: [...]}` or a single object.
- Errors have the shape `{ "error": { "code", "message", "details" } }`. Status 400 means
  invalid input, 401 unauthenticated, 403 forbidden or CSRF failure, 404 not found (also
  returned for jobs you cannot see and for routes of a disabled built-in plugin), 409
  conflict, 422 validation failed, 429 rate limited, 500 internal error.
  Read `error.code`, `error.message` and `error.details` (for 422, `details.issues` or
  `details.variables` when present), fix the request, and do not retry it unchanged.
- Job visibility: a user sees only jobs they own or are explicitly authorized for; admins
  see all. Jobs outside that visibility return 404.

## Data shapes

### ScheduleSpec

```text
ScheduleSpec =
  | { kind: "manual", timezone: string }
  | { kind: "cron", cron: string, timezone: string, misfireGraceSeconds: number, coalesce: boolean }
  | { kind: "interval", intervalSeconds: number, timezone: string, misfireGraceSeconds: number, coalesce: boolean }
  | { kind: "date", runDate: "YYYY-MM-DD", timezone: string }
```

- `timezone` defaults to `Asia/Shanghai`; `cron` takes 5 fields (or 6 with seconds first).
- For `cron` and `interval`, omitted `misfireGraceSeconds` defaults to `86340` and omitted
  `coalesce` defaults to `true`.
- `schedules` is a non-empty array. `schedule` is a legacy alias always equal to
  `schedules[0]`; when sending a draft, send `schedules` (canonical responses include both).

### ConcurrencySpec

```text
ConcurrencySpec = { policy: "allow" | "skip" | "queue", queueLimit: number, maxParallelNodes: number }
```

- Omitted on input: `{ policy: "allow", queueLimit: 0, maxParallelNodes: 4 }`.

### NodeSpec, EdgeSpec and HookSpec

```text
NodeSpec = { nodeKey, typeCode, title?, config, retryOverride?, retryIntervalSeconds?, timeoutOverride?, resource?, pos? }
EdgeSpec = { fromNodeKey, toNodeKey, condition? }
HookSpec = { event: "on_success" | "on_failure", typeCode, config, title? }
```

- `nodeKey` is unique inside a job; edges reference node keys. `config` must match the node
  type `configSchema` from `GET /api/nodetypes/:code` (do not guess node config fields).
- `EdgeSpec.condition` is an optional expression (for example `data.result == true`); empty or
  omitted means always. `resource` values gate nodes that share the same execution resource.
- Node optional overrides may be `null` (no override). `pos` is only editor placement `{x,y}`.

### JobDraft

```text
JobDraft = {
  name, description, group, tags, schedule, schedules, concurrency,
  defaultParams, variableDefs?, retryNum, nodeTimeoutSeconds, runTimeoutSeconds,
  graph: { nodes: NodeSpec[], edges: EdgeSpec[], hooks: HookSpec[] }
}
```

- Defaults when omitted on input: `description: ""`, `group: ""`, `tags: []`, one manual
  schedule in `Asia/Shanghai`, `concurrency: {policy:"allow",queueLimit:0,maxParallelNodes:4}`,
  `defaultParams: {}`, `retryNum: 0`, `nodeTimeoutSeconds: 300`, `runTimeoutSeconds: 3600`,
  empty graph arrays. The server normalizes the draft and returns the canonical `draft`.

### JobVariableDef and run params

```text
JobVariableDef = { key, type: "string" | "number" | "boolean" | "json", required?, secret?, secretRef?, description? }
```

- Ordinary variables: run params override `defaultParams` (`defaultParams <- run params`);
  values are strictly type-checked against `variableDefs`.
- `secretRef` declares a server-secret variable: never send a plaintext default or override for
  it; the value resolves from the server secret store and read surfaces show `***`.
- `variableDefs` is optional (old jobs may omit it and rely on `defaultParams`). Do not put
  credentials in plain `defaultParams`, node configs, files, logs or outputs.

### JobDetail, Issue and RunDetail

```text
Issue = { level: "error" | "warning", code, message, nodeKey?, field?, scope? }
JobDetail = JobSummary + { draft: JobDraft, revision: JobRevision | null, authorizations, webhookConfigured }
```

- `JobSummary` has: `code, name, description, group, tags, owner, ownerUserId, enabled,
  schedule, schedules, revisionNo, revisionDirty, nextRunAt, lastRun, updatedAt`.
- `RunSummary` has: `jobCode, runSeq, revisionNo, mode, triggerType, status, createdAt,
  startedAt, finishedAt, durationMs, error, parentJobCode, parentRunSeq, parentNodeKey,
  resourcesDigest, resourcesFrom`. `RunDetail` adds `params`, `nodes` and `rerunOf`.
- Run statuses: `pending`, `running`, `success`, `failed`, `cancelled`, `interrupted`.
  Modes: `test` and `real`. Trigger types: `manual_test`, `manual_real`, `cron`, `webhook`,
  `retry`, `rerun`, `backfill`, `plugin`.
- `NodeRun` in `RunDetail.nodes` has the node key/type/title/status, attempts, timing, error,
  output and reuse markers; read it to explain a run result.

### NodeTypeInfo (runtime node catalog)

- `GET /api/nodetypes` returns `{items: NodeTypeInfo[]}` with `code`, `category`,
  `displayName`, `description`, `version`, `configSchema` (JSON Schema for `config`),
  `outputs`, `docs`, `sideEffects`, `scopes`, `runInTestMode`, `available`, `error`.
  `available: false` means the node cannot run (see `error`).

## Complete route index

Capability in parentheses. Every route below requires authentication unless marked public;
use a bearer token.

Auth and system:

- `POST /api/auth/login` (public) body `{username, password}` -> `{user, csrfToken, accessToken}`; sets session cookies. An agent token flow does not need this.
- `GET /api/auth/me` (read) -> `{user, csrfToken}`.
- `POST /api/auth/logout` (read) ends the calling session; it does not revoke agent access tokens.
- `POST /api/auth/change-password` (read) body `{currentPassword, newPassword}` -> `{ok:true}`; revokes other sessions, not agent access tokens.
- `GET /api/auth/ai-tokens` (read) -> `{items:[{id,name,createdAt}]}` (own tokens, newest first).
- `POST /api/auth/ai-tokens` (read) body `{name}` -> 201 `{id,name,createdAt,token}`; the plaintext token is shown once.
- `DELETE /api/auth/ai-tokens/:id` (read) -> 204; removes one of the caller own tokens.
- `GET /api/health` (public) -> `{status:"ok", version, uptimeSeconds}`.
- `GET /api/agent/skill/manifest` (public) -> `{version, filename, bytes, sha256, downloadUrl}` for this Agent Skill archive; the version matches the server.
- `GET /api/agent/skill/download` (public) -> the Agent Skill ZIP archive (`application/zip`).
- `GET /api/system/info` (read) -> version, node, cordis, uptimeSeconds, plugins, nodes counts.
- `GET /api/system/stats` (read) -> job/run/plugin counts (plus user count for admins).
- `GET /api/events` (read) -> server-sent events (`run.updated`, `node.updated`, `log`, `plugin.updated`; data is JSON).

Node catalog and extensions:

- `GET /api/nodetypes` (read) -> `{items: NodeTypeInfo[]}`.
- `GET /api/nodetypes/:code` (read) -> one `NodeTypeInfo`.
- `GET /api/runtime-environments` (read) -> available Python and Node runtime commands for code/script nodes.
- `GET /api/plugins` (read) -> installed/built-in plugin metadata.
- `GET /api/ext/ui` and `GET /api/ext/pages` (read) -> Web page contributions visible to the caller.
- `GET /api/ext/slots` (read) -> UI slot contributions.
- `GET /api/ext/settings` (read) -> settings sections.
- `GET /api/ext/commands` (read) -> plugin CLI commands with `summary` and `usage`.
- `POST /api/ext/cli/:pluginId/:command` body `{args?: string[]}` -> command result.
- `GET|POST|PUT|PATCH|DELETE /api/ext/api/:pluginId/*` and `/api/ext/api/:pluginId` -> plugin API routes (each enforces its declared capability).
- `GET /api/ext/assets/:pluginId/*` (read) -> plugin static assets.

Jobs:

- `GET /api/jobs?page=&size=&search=&group=&enabled=` (read) -> paginated JobSummary list of visible jobs; `enabled` accepts `true`/`false`.
- `POST /api/jobs` (edit) body `{code, name, description?, group?}` -> 201 JobDetail; disabled, empty graph, one manual schedule; caller becomes owner. `code` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
- `GET /api/jobs/assignable-users` (read) -> `{items:[{id, username, displayName, role}]}` active users.
- `GET /api/jobs/:code` (read) -> JobDetail (includes `draft` and `revision`).
- `PUT /api/jobs/:code` (edit) body `JobDraft` -> JobDetail (saves the draft only).
- `DELETE /api/jobs/:code` (edit) -> 204; disable the job and stop active runs first.
- `POST /api/jobs/:code/validate` (edit) body optional `JobDraft` -> `{ok, issues: Issue[]}`.
- `POST /api/jobs/:code/publish` (edit) body `{message?}` -> JobRevision; validates and snapshots the draft.
- `GET /api/jobs/:code/revisions` (read) -> `{items: JobRevision[]}`.
- `POST /api/jobs/:code/rollback` (edit) body `{revNo}` -> JobDetail; restores that revision into the draft.
- `POST /api/jobs/:code/enable` / `POST /api/jobs/:code/disable` (edit) -> JobDetail; enabling re-validates the schedule.
- `PUT /api/jobs/:code/access` (read; owner or admin only) body `{ownerUserId?, authorizedUserIds?}` -> JobDetail.
- `POST /api/jobs/:code/copy` (edit) body `{code, name?}` -> 201 JobDetail; copies draft and draft resources, no history or webhook token; caller becomes owner.
- `GET /api/jobs/resource-archives` (read) -> `{items:[{id, jobCode, archivedAt, archivedBy, relativeDir, manifest}]}`.
- `POST /api/jobs/resource-archives/:id/restore` (edit) -> `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`; restored disabled with no webhook token.
- `GET /api/jobs/:code/export` (run) -> `{format:"yaml", yaml, definition}`; `?include=resources` returns an `eps-job-bundle` `{format, version, definition, resources}`.
- `POST /api/transfer/import/preview` (edit) and `POST /api/transfer/import/apply` (edit) accept `{yaml}`, `{yaml, resources}`, `{bundle}` or a bundle plus optional `code`; preview returns `{ok, issues, definition?}`, apply returns 201 JobDetail (`{jobs}` for a multi-job export); imports never overwrite and new jobs are disabled.
- `GET /api/jobs/:code/webhook-token` (run) -> `{configured}`; `POST /api/jobs/:code/webhook-token/rotate` (edit) -> `{webhookToken}` shown once.
- `POST /webhook/:token`, `POST /api/webhooks/:token`, `POST /api/hooks/:token` (public, authorized by the URL token) body = run params object -> 201 RunDetail; runs the latest published clean revision in real mode.

Job files (`job://<path>` references; draft files for test runs, revision snapshot for real runs):

- `GET /api/jobs/:code/resources/files` (read) -> `{items:[{path, bytes, sha256, modifiedAt}], resourcesDigest}`.
- `GET /api/jobs/:code/resources?path=` (read) -> `{path, content, sha256, bytes, modifiedAt}`.
- `PUT /api/jobs/:code/resources` (edit) body `{path, content, expectedSha256}` (`null` to create, current SHA-256 hex to overwrite) -> `{path, sha256, bytes, created}`.
- `DELETE /api/jobs/:code/resources?path=` (edit) -> 204.
- `POST /api/jobs/:code/resources/migrate` (edit) body `{items:[{fromPath, toPath?, expectedSha256?}], rewriteConfig?, dryRun?}` -> copies files from the caller personal files into job draft files.

Runs:

- `POST /api/jobs/:code/runs` (run) body `{mode:"test"|"real", params?: object}` -> 201 RunDetail; execution is asynchronous.
- `GET /api/runs?jobCode=&status=&triggerType=&rootOnly=&page=&size=` (read) -> paginated RunSummary; child runs can be filtered with `parentJobCode` + `parentRunSeq` (provide both).
- `GET /api/runs/:jobCode/:runSeq` (read) -> RunDetail.
- `POST /api/runs/:jobCode/:runSeq/stop` (run) -> RunDetail.
- `POST /api/runs/:jobCode/:runSeq/retry-failed` (run) -> 201 RunDetail; only `failed`, `cancelled` or `interrupted` runs.
- `POST /api/runs/:jobCode/:runSeq/rerun` (run) body `{nodeKey, scope?:"node"|"downstream", params?: object}` -> 201 RunDetail.
- `GET /api/runs/:jobCode/:runSeq/nodes/:nodeKey/log` (read) -> `{text}`.

Batch runs (backfill):

- `POST /api/jobs/:code/backfill/plan` (run) body `{dates:["YYYY-MM-DD"], slots:["HH:MM"], params?, skipExisting?}` -> `{items:[{date, slot, status, existingRunSeq?, reason?}]}`; creates no runs.
- `POST /api/jobs/:code/backfill` (run) same body -> 201 BackfillRecord; runs pending items serially as real runs with injected `params.batch`.
- `GET /api/backfills` (read) -> `{items: BackfillRecord[]}` of visible jobs.
- `GET /api/backfills/:id` (read) -> BackfillRecord.
- `POST /api/backfills/:id/cancel` (run) -> BackfillRecord.

Alerts:

- `GET /api/alerts?provider=` (read) -> `{available, active: AlertEntry[], history: AlertEntry[], acked, lastTickAt, stale, source, sources}`.
- `POST /api/alerts/:key/ack?provider=` (run) -> `{key, ack}`.

Personal files (the caller own scope only):

- `GET /api/assets/code?path=` (read) -> `{path, content, sha256, bytes}`.
- `GET /api/assets/code/files` (read) -> `{items:[{path, bytes, modifiedAt}], ...}`.
- `PUT /api/assets/code` (read) body `{path, content, expectedSha256}` (`null` to create, current SHA-256 hex to overwrite) -> `{path, sha256, bytes, created}`.
- `DELETE /api/assets/code?path=` (read) -> 204.

Admin-only routes (role `admin`; not needed for normal work):

- `GET /api/users`, `POST /api/users`, `PATCH /api/users/:id`, `DELETE /api/users/:id`.
- `GET /api/system/audits?page=&size=&action=&actor=`.
- `POST /api/plugins/resolve-upload`, `POST /api/plugins/resolve`, `POST /api/plugins/resolve-bundle`, `POST /api/plugins/install-upload`, `POST /api/plugins/install`, `POST /api/plugins/install-bundle`, `POST /api/plugins/enable`, `POST /api/plugins/disable`, `POST /api/plugins/rollback`, `POST /api/plugins/components/enable`, `POST /api/plugins/components/disable`, `POST /api/plugins/remove`.

## Worked example: create, publish and run a job

The draft below uses `general.noop` from the default general node pack. For any other node,
read its `configSchema` from `GET /api/nodetypes/:code` first.

```json
{
  "name": "hello-world",
  "description": "Minimal example job",
  "group": "",
  "tags": [],
  "schedule": { "kind": "manual", "timezone": "Asia/Shanghai" },
  "schedules": [{ "kind": "manual", "timezone": "Asia/Shanghai" }],
  "concurrency": { "policy": "allow", "queueLimit": 0, "maxParallelNodes": 4 },
  "defaultParams": {},
  "retryNum": 0,
  "nodeTimeoutSeconds": 300,
  "runTimeoutSeconds": 3600,
  "graph": {
    "nodes": [
      {
        "nodeKey": "hello",
        "typeCode": "general.noop",
        "title": "Hello",
        "config": { "message": "hello from the skill reference", "output": { "greeting": "hello" } }
      }
    ],
    "edges": [],
    "hooks": []
  }
}
```

1. `POST /api/jobs` with `{"code":"agent-hello","name":"hello-world"}` -> 201 JobDetail.
2. `PUT /api/jobs/agent-hello` with the draft above -> 200 JobDetail with canonical `draft`.
3. `POST /api/jobs/agent-hello/validate` -> `{"ok":true,"issues":[]}`. Fix any `issues`
   before publishing; do not publish a draft with error-level issues.
4. `POST /api/jobs/agent-hello/publish` with `{"message":"first version"}` -> 200 JobRevision.
5. `POST /api/jobs/agent-hello/runs` with `{"mode":"test"}` -> 201 RunDetail with `runSeq`.
   Poll `GET /api/runs/agent-hello/{runSeq}` (or subscribe to `/api/events`) until `status`
   is terminal (`success`, `failed`, `cancelled` or `interrupted`).
6. `GET /api/runs/agent-hello/{runSeq}/nodes/hello/log` -> `{"text":"..."}` for node logs.
7. For a real run, publish first so `revisionDirty` is false, then call `POST
   /api/jobs/agent-hello/runs` with `{"mode":"real"}`. Enable schedules only when the human
   wants automatic triggering (`POST /api/jobs/agent-hello/enable`).

Modifying an existing job: `GET /api/jobs/{code}`, copy its `draft`, change only what the
human asked for, `PUT /api/jobs/{code}`, `POST .../validate`, `POST .../publish`. Test runs
use the saved draft; real runs use the latest published revision and return 409
`revision_missing` or `revision_dirty` when it is missing or stale.

## Working rules

- Only perform state-changing actions (create, edit, publish, delete, enable, disable,
  `real` runs, batch runs, alert acks, webhook rotation) when the human asked for them.
- Start with a narrow read: list jobs or read the job in question, and read the node catalog
  before constructing a draft. Prefer `test` before `real` for changed graphs.
- Fix validation issues returned by `validate`, `publish` or a 422 response instead of
  guessing. Use the exact shapes above; extra unknown fields are not a reliable way to pass
  data.
- A 404 for a job may simply mean the token user cannot see it. A route that returns 404 for
  every caller may belong to a disabled built-in plugin.
- Do not print the token or put it into job parameters, files, logs or replies. Do not put
  credentials into plain job variables or node configs.
- Scheduling switch: `enable`/`disable` controls automatic schedules only; disabled jobs can
  still be run manually, by test, or by webhook.
- Deleting a job requires it to be disabled with no active run; prefer updating or disabling
  over deleting unless the human explicitly asked to delete.
