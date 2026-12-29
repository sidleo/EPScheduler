# Getting Started

English | [简体中文](getting-started.zh-CN.md)

This guide assumes you have started EPScheduler with the
[README quick start](../README.md#quick-start) and opened
<http://127.0.0.1:9434>. On a fresh data directory, sign in as `admin` /
`admin123`. The console is currently in Simplified Chinese; the labels below
include their English meanings.

## Before you start

- The server runs on Node.js 24+. Nodes that execute code or commands also
  need their selected runtime on the server host: Python 3 for
  `general.code`/`general.script`, Node.js for JavaScript/TypeScript, and the
  configured executable for `general.command`.
- Jobs use the timezone stored in their schedules. The default is
  `Asia/Shanghai` unless `EPS_TIMEZONE` is set.
- On a fresh installation there are no jobs, files or installed plugins yet.

## Core concepts

| Concept | Meaning |
|---|---|
| Job (作业) | A workflow with a unique, immutable code and a mutable draft. Only its owner, authorized users and administrators can see it. |
| Node (节点) | One step in a job. Each node has a type code such as `general.http_request` and configuration validated by that node's JSON Schema. |
| Revision (修订) | An immutable published snapshot of a job's graph and job resources. Real runs always use the latest published revision. |
| Run (运行) | One execution of a job in test or real mode, with per-node status, logs and outputs. |
| Trigger (触发) | What starts a run: manual test, manual real run, cron schedule, webhook, batch run, retry or rerun. |
| Schedule (排期) | One or more cron or manual schedules per job. Enabling a job validates its cron expression and timezone. |
| Personal files (个人文件) | Per-user files managed on the 文件管理 page. Other users cannot read them, even administrators. |
| Job resources (作业资源) | Files stored with a job and referenced as `job://...`. They travel with the job and are snapshotted on publish. |
| Plugin (插件) | The extension unit for nodes, web pages, APIs, CLI commands and settings. Built-in and external plugins share one contract. |

## Console tour

After signing in, the left navigation contains these pages:

| Page | What you can do |
|---|---|
| 作业 (Jobs) | Search and filter jobs, create a job, edit or run it, enable or disable its schedule, and delete it. |
| 作业编辑器 (Job editor) | Add and arrange nodes, connect and configure them, check the draft, run test or real runs, publish revisions, manage schedules and job access. |
| 运行历史 (Runs) | Inspect runs, open node logs and outputs, and retry or rerun work. |
| 批量运行 (Batch runs) | Plan and execute a job across dates and time slots, with a preview of pending, skipped and invalid items. |
| 告警中心 (Alerts) | View alerts from configured providers and acknowledge them. |
| 节点目录 (Node catalog) | Browse every available node and read its configuration help. |
| 文件管理 (Files) | Upload, edit, search and delete your own files as a folder tree. |
| 插件 (Plugins) | Administrators inspect built-in and installed plugins, their components, and install, enable, disable or roll back plugins. |
| 设置 (Settings) | Configure plugin settings; administrators also see the system overview, users and audit records. Change your password from the account menu in the top-right corner. |

![EPScheduler job list](assets/jobs.png)

## Build your first workflow

The steps below use only built-in nodes and do not call external services.

1. **Create the job.** Open 作业 → 新建作业. Choose a 作业编号 such as
   `daily-report` (2–64 lowercase letters, digits, `.`, `_` or `-`; it cannot
   change later), a 作业名称, and optionally a description and group. Click
   创建作业; the editor opens.
2. **Add nodes.** In the 节点目录 panel (use the 节点目录 button on narrow
   windows), click 添加 next to 空操作 (`general.noop`) and 字段映射
   (`general.glue`). Drag nodes on the canvas to arrange them.
3. **Connect them.** Select a node, open 属性 (the 属性 button on narrow
   windows), and use 添加连线 to pick the start and end nodes; you can also
   drag from a node's output handle to another node's input handle. An edge
   can carry an execution condition, for example a branch name returned by a
   condition node.
4. **Configure the nodes.** Select each node and edit its fields in 属性.
   Field help icons explain formats and defaults. For example, give the
   `general.noop` node a small output object and let `general.glue` extract a
   field from it.
5. **Save and check.** Click 保存, then 检查. Resolve any errors before
   publishing; warnings are reminders and do not block publishing.
6. **Run a test.** Click 试运行. Test runs use the saved draft. Pure nodes
   execute, while side-effecting nodes preview by default; if you change a
   node's test mode to execute or run it, that node performs its real action
   in the test channel.
7. **Publish.** Click 发布 and confirm. This creates the next immutable
   revision. Real runs use the latest published revision, not the draft.
8. **Schedule and enable.** Open the 作业设置 tab, choose a schedule type
   (手动运行 for manual, Cron 定时 for cron; use 添加排期 to configure more than
   one) and a timezone, then save and publish. Click 启用 to activate scheduled
   runs; enabling validates the cron expression and timezone.
9. **Inspect the result.** Open 运行历史, select a run, and inspect node
   status, logs and outputs. Failed runs and nodes can be retried or rerun
   from the run view.

## Test runs vs. real runs

| Aspect | Test run (试运行) | Real run (正式运行) |
|---|---|---|
| Definition | Saved draft | Latest published revision |
| Job resources | Draft job-resource tree | Snapshot captured by the published revision |
| Personal files | Initiating user's personal files | Publisher's personal files from the published revision |
| Side-effecting nodes | Preview by default; a node's test mode can opt in to execute | Execute normally |
| Started from | 试运行 button, or `POST /api/jobs/:code/runs` with `{"mode":"test"}` | 正式运行, cron schedule, webhook, retry/rerun, batch run, or `{"mode":"real"}` |

Publishing and enabling are independent: publishing creates a revision, while
启用/停用 controls scheduled runs. A disabled job can still be run manually or
through its webhook.

## CLI and API

```bash
# after pnpm build
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 login \
  --username admin --password admin123
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 job list
```

The CLI stores its token in `~/.eps/config.json` (mode 0600) and also reads
`EPS_SERVER` and `EPS_TOKEN`. Command groups include `job`, `run`,
`nodetypes`, `plugin`, `ext`, `health`, `login` and `serve`; use
`eps <command> --help` for details. Results are deterministic JSON and errors
keep the HTTP status, stable error code and an actionable hint where possible.

The HTTP API follows the same model. `GET /api/health` and
`POST /api/auth/login` are public; after login, send
`Authorization: Bearer <token>`. Browsers use an HttpOnly session cookie plus
a CSRF header instead. Runs, node status, logs and plugin updates stream over
`GET /api/events` (SSE). See the [HTTP API contract](api-contract.md) for every
endpoint.

## Where data lives

- `EPS_DATA_DIR` (default `./data`) contains the SQLite database, installed
  plugins and the default roots for files and job resources. The default
  directory is git-ignored.
- `EPS_ASSETS_DIR` (default `<EPS_DATA_DIR>/assets`) stores personal files
  under `users/<userId>/`.
- `EPS_JOB_RESOURCES_DIR` (default `<EPS_DATA_DIR>/job-resources`) stores
  job-resource drafts, revision snapshots and delete archives.
- Back up `EPS_DATA_DIR` and `EPS_JOB_RESOURCES_DIR`; if you move
  `EPS_ASSETS_DIR` outside the data directory, include it in backups too. See
  [Deployment and configuration](deployment.md) for the operational details.

## Next steps

- [Deployment and configuration](deployment.md) — run EPScheduler behind a
  reverse proxy, configure environment variables and plan backups.
- [General node pack](../plugins/general/README.md) — every built-in
  `general.*` node, its configuration fields and test-channel behavior.
- [Job-scoped resources](job-resources.md) — how job files are stored,
  snapshotted and migrated.
- [HTTP API contract](api-contract.md) — authentication, jobs, runs, webhooks,
  batch runs, alerts, plugins and extensions.
- [Plugin specification](plugin-spec.md) — package, publish and install
  plugins.
- [Architecture](architecture.md) — how the kernel, plugins and persistence
  fit together.
