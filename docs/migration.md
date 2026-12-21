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
