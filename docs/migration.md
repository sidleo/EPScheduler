# Migrating a Legacy EPScheduler Deployment

English | [简体中文](migration.zh-CN.md)

This guide covers the public v1 migration contract. Organization-specific
job names, code assets, provider implementations and production evidence
belong in a private operations repository, not here.

## Scope

The migration moves:

- job definitions and revisions through the legacy YAML export format;
- node types by installing matching node packages: generic nodes ship in
  `plugins/builtin/general`, organization-specific nodes come from a private plugin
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

`@epscheduler/plugin-feishu` 1.2.2 adds `feishu.bitable_write` (full or
incremental table writes with row-count assertions, 500-record batches, and a
preview-only test channel) and table output formats for `feishu.sheets` and
`feishu.bitable_read`. `feishu.bitable_read` also supports official structured
`filter_conditions` (`[{field_name, operator, value}]`) with
`filter_conjunction` (`and`/`or`, default `and`); non-empty
`filter_conditions` and legacy `filter_formula` are mutually exclusive.
`feishu.bitable_write` rejects non-object rows, full-mode
empty `rows` unless `allow_empty=true` or `expect_rows=0`, and incremental rows
with missing/empty update keys in validation, test previews and real runs
before reading or modifying the target table.

## Run history schema compatibility

Upgrading adds nullable `parent_job_code`, `parent_run_seq` and
`parent_node_key` columns to the existing `runs` table at startup if they are
missing, plus the `(parent_job_code, parent_run_seq)` index. This is an
idempotent in-place compatibility step: `schema_migrations` stays `[1, 2, 3]`,
legacy runs keep their data and read back with `null` parent fields, and no
separate migration command is required. `RunSummary`/`RunDetail` always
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
