# Migrating a Legacy EPScheduler Deployment

English | [简体中文](migration.zh-CN.md)

This guide covers the public v1 migration contract. Organization-specific
job names, code assets, provider implementations and production evidence
belong in a private operations repository, not here.

## Scope

The migration moves:

- job definitions and revisions through the legacy YAML export format;
- node types by installing matching node packages: generic nodes ship in
  `plugins/general`, organization-specific nodes come from a private plugin
  repository with the same `engines.epscheduler` / `apiVersion` contract;
- job code and SQL assets by deploying files to each user's personal scope
  under `EPS_ASSETS_DIR/users/<userId>/` on the v1 host (on upgrade, all
  regular files placed in the legacy base root are copied once at startup to
  eligible users' personal roots; see
  [api-contract.md](api-contract.md#code-assets));
- credentials through the deployment environment or secret references, never
  through exported job YAML in a public repository.

Run history and audit history are not rewritten into the new database. Keep
the legacy database as a read-only archive until the cutover is accepted.

## Legacy YAML import

`POST /api/transfer/import/preview` accepts the legacy export shape:

```yaml
schema_version: 1
jobs:
  - schema_version: 1
    job:
      code: example_job
      name: Example
      group_name: Examples
      schedule: { kind: cron, cron: "0 9 * * *", timezone: Asia/Shanghai }
      # ...
    graph:
      nodes:
        - node_key: n1
          type_code: general.noop
          config: {}
      edges: []
      hooks: []
```

Import maps snake_case fields to the v1 camelCase draft, preserves job codes,
node keys and node type codes, and leaves a new job disabled. For
`general.script` nodes, the legacy `python` config field is renamed to
`runtime` (the selected Python interpreter); legacy configs without a
`language` field use `python`. `enabled` in a legacy file is metadata for the
operator; enable only after validation, test runs and publishing in v1.

Legacy YAML `owner` fields are informational and ignored on import: the
importing user becomes the new job's owner (see api-contract.md「Job access
control」). Existing jobs upgraded from earlier v1 databases keep their
legacy `draft_json.owner` only as migration input; it is not returned or
editable.

Existing v1 development databases created before the multi-language nodes may
contain drafts with the old `general.script` config field `python`. Re-import
the legacy YAML (or save the draft with `runtime`) before validating and
publishing; stored revisions are immutable and are not rewritten on upgrade
(runs simply ignore the replaced `python` field and use the default runtime
when `runtime` is absent).

Legacy node-specific validation rules are not automatically loaded with a
graph. The v1 graph validator checks types, schema, variable sources,
conditions, hooks and schedule; additional provider validations run where a
plugin implements them. Compare validation results during migration and
migrate any missing provider-level rule into the private plugin.

## Behavior changes in 1.2.2

Upgrading to `@epscheduler/plugin-general` 1.2.2 changes two safe defaults.
Review jobs that rely on the previous behavior before cutover:

- `general.code` now defaults to `test_mode=skip` in the test channel (preview
  only, no entry execution). Set `test_mode: execute` explicitly on code nodes
  whose test runs must execute the entry function; `check` only imports the
  module and verifies the entry is callable (module top-level code still runs).
  Real runs are not affected by `test_mode`.
- `general.script` now defaults to `pass_params_env=false`; parameter values
  are no longer injected as `EPS_PARAM_<NAME>` variables unless
  `pass_params_env: true` is set. When enabled, `params_env_keys` restricts
  injection to the listed keys (an empty list keeps the legacy inject-all
  behavior); declared keys that are missing or collide after case folding fail
  validation rather than being silently dropped. `EPS_JOB_CODE`,
  `EPS_RUN_SEQ`, `EPS_NODE_KEY` and `EPS_CHANNEL` are always injected.

`@epscheduler/plugin-general` 1.2.2 also adds six nodes (`general.file_list`,
`general.file_read`, `general.file_write`, `general.rows_transform`,
`general.job_call`, `general.foreach`) and renames the display name of
`general.glue` to 字段映射. `general.job_call`/`general.foreach` require the
server runtime `subjobs` capability; older servers fail with a clear error.
The built-in general plugin cannot be installed or replaced as an external
package (`plugin.builtin_name_reserved`), so these nodes require the matching
server release. `general.http_request` supports `auth` (`bearer`/`basic`/
`header`/`query`) resolved from `ctx.secrets` (`EPS_SECRET_<NAME>`), never
plaintext tokens in headers; `max_response_bytes` (default 10,000,000, max
500,000,000) aborts responses whose Content-Length or streamed body exceeds
the limit instead of buffering them.

External plugins are developed and released from their own repositories. The
external Feishu plugin (including setup and node documentation) is documented
in its own repository README (for example the sibling `EPScheduler_feishu`
repository); its version and node documentation is not maintained in this
repository.

## Job-scoped resources upgrade

Upgrading applies migration v4 idempotently: it creates `job_resources`,
`job_resource_revisions` and `job_resource_archives`, and adds
`job_revisions.resources_digest` plus `runs.resources_digest`/`resources_from`.
Existing personal files and database rows are not rewritten; legacy revisions
have `resources_digest: ""` and existing runs have `resources_from: "none"`.
Job resources live in `EPS_JOB_RESOURCES_DIR` (default
`<dataDir>/job-resources`, git-ignored) and must be included in backups and
deployment copies together with `EPS_DATA_DIR`.

Existing unprefixed references continue to resolve as personal shared
resources. New editor uploads/picks default to the job scope
(`job://jobs/<basename>` or `job://scripts/<basename>`), while legacy
unprefixed refs show a compatibility badge. Migrate them explicitly per job
with `POST /api/jobs/:code/resources/migrate` (or the Web preview/confirm flow
or `eps job resource migrate --dry-run` then without `--dry-run`); migration
copies personal files into the job draft and never deletes the personal
originals. Publishing snapshots job resources and records `resourcesDigest`;
rollback restores the target revision's draft resources; legacy revisions with
no resources clear draft resources on rollback. Real runs and retries/reruns
with `job://` references require a recorded snapshot and fail with
`job_resource_missing` if it is absent or corrupt rather than falling back to
the draft.

Default YAML export/import remains unchanged. To move job resources together
with a job, use `GET /api/jobs/:code/export?include=resources` (or
`eps job resource export`), then `POST /api/transfer/import/preview|apply`
(or `eps job resource import` with `--apply`) with the bundle; imports never
overwrite an existing job. Deleting a job archives its draft/revision
resources; `GET /api/jobs/resource-archives` and
`POST /api/jobs/resource-archives/:id/restore` (or
`eps job resource archive list|restore`) list and restore archives as a
disabled job without a webhook token. See
[job-resources.md](job-resources.md) for details.

## Job ownership and authorizations upgrade

Migration v5 adds `jobs.owner_user_id` and the `job_authorizations` table
(`job_code`, `user_id`, `granted_by`, `created_at`; foreign keys cascade on
job/user deletion). On the first upgrade that adds the column, the
`ALTER TABLE jobs ADD COLUMN owner_user_id` statement and the one-time backfill
run in the same transaction; existing jobs are backfilled by matching the
legacy free-text `draft_json.owner` (trimmed) against `users.username`
exactly. Unmatched, empty or malformed owners stay `owner_user_id = NULL`:
those jobs and their runs/resources are admin-only until an administrator
assigns an owner via `PUT /api/jobs/:code/access`. Other users' authorization
rows are retained but inert while a job is unowned, and become effective again
after a valid owner is assigned. The backfill runs only when the column is
added, so a later user with the same username does not silently inherit an
unowned job. Authorization rows start empty for existing jobs. Deleting a
user clears that user's owned-job `owner_user_id` rows and its own
authorizations in the same transaction as the user deletion; other users'
grants remain (inert while unowned). Job deletion archives include the owner
and authorization list, and restoring an archive preserves them when the
accounts still exist. Only true pre-v5 manifests (whose `job` object has no
`owner_user_id` property) fall back to matching the old free-text owner;
modern manifests whose `owner_user_id` is null or points to a deleted account
restore unowned, and their restored grants stay inert until an owner is
assigned.

## Run history schema compatibility

Upgrading adds nullable `parent_job_code`, `parent_run_seq` and
`parent_node_key` columns to the existing `runs` table at startup if they are
missing, plus the `(parent_job_code, parent_run_seq)` index. This is an
idempotent in-place compatibility step: `schema_migrations` includes
`[1, 2, 3, 4, 5]` (v4 adds job resources, v5 adds job ownership and authorizations), legacy runs keep their data and read
back with `null` parent fields, and no separate migration command is required. `RunSummary`/`RunDetail` always
include the three fields (nullable), and `GET /api/runs` accepts
`parentJobCode`+`parentRunSeq` (paired) or `rootOnly=1` to inspect the run
tree.

## Private providers

A private plugin repository publishes one `eps-plugins.json` and one tarball
per package. A first migration release can wrap existing Python SDK behavior
through a bundled worker process while keeping node type codes, config
schemas and output keys unchanged. The worker and its dependencies are
operator-provided; the public host does not install Python packages.

The private repository is also responsible for:

- keeping deployment runbooks and real job exports out of the public repo;
- documenting required interpreter/runtime and environment variables;
- checking that every active node code and hook used by migrated jobs is
  available and healthy before cutover.

## Acceptance gates

1. **Import parity**: every migrated job has the same normalized graph,
   schedule, default parameters, retry/timeout settings, resources and hooks
   as the legacy definition (ignoring fields explicitly declared unsupported).
2. **Provider health**: every `typeCode` used by the migrated jobs resolves to
   an available provider; pinned versions are recorded on publish.
3. **Validation**: graph validation passes; any expected differences from
   legacy provider validation are reviewed and documented.
4. **Test channel**: test runs produce the expected data flow and never
   trigger external side effects for nodes marked `sideEffects`.
5. **Controlled real runs**: run representative jobs against non-production
   targets first, verify outputs and side effects, and record evidence.
6. **Scheduler parity**: a controlled short-interval/cron check confirms
   timezone, next-run calculation, concurrency policy and restart recovery.
7. **RBAC/audit**: role restrictions for trigger/edit/publish/admin plugin
   management are exercised; audit records contain no secrets.
8. **Rollback**: the legacy service and database remain runnable, and the
   documented rollback returns traffic to them without data loss.

Production cutover is a separate, explicitly approved operation. The public
repository only provides the mechanisms above and synthetic fixtures that
exercise the same import/validation/run pipeline.
