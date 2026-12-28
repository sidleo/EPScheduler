# 作业级资源域

[English](job-resources.md) | 简体中文

> **状态：已实现。** 本文描述当前作业级资源模型（存储、SDK 契约、执行、API、Web 与 CLI）。周边契约见
> [api-contract.zh-CN.md](api-contract.zh-CN.md)、[architecture.zh-CN.md](architecture.zh-CN.md)、
> [plugin-spec.zh-CN.md](plugin-spec.zh-CN.md) 与 [migration.zh-CN.md](migration.zh-CN.md)。

## 1. 概述与范围

作业级资源为每个作业提供独立、可编辑的文件作用域，以不可变的 `job_code`（作业主键）定位。测试运行读取
当前草稿资源树；正式运行、调度器/webhook 触发、重试、重跑与补数读取已发布修订的资源快照。个人共享文件
继续用于跨作业复用：无前缀路径（`jobs/...`、`scripts/...`、`files/...`）仍按个人 `userAssets ?? assets`
作用域解析。

目标：

- 作业资源既可用于测试运行，又保证正式运行可复现。
- 保留个人共享文件及全部旧的无前缀引用。
- 作业复制、导出/导入、删除/归档/恢复及个人资源迁入均显式、安全。

非目标（v1）：

- 不做沙箱：作业资源是受信任的数据，不是插件代码的隔离边界。
- 不存二进制/大数据湖，也不做通用产物存储；运行输出与产物仍在作业资源之外。
- 不自动搬移或删除已有个人文件。
- 不做作业改名；不可变的作业 code 即作用域键。
- 不提供批量迁移脚本，也不自动清理/限制归档保留策略。

## 2. 存储、模式与限制

`EPS_JOB_RESOURCES_DIR` 配置资源根目录，默认 `<EPS_DATA_DIR>/job-resources`（默认
`data/job-resources`，已被 `.gitignore` 忽略）。它独立于 `EPS_ASSETS_DIR`，旧资源迁移与 `ctx.assets`
永远看不到作业文件。磁盘布局：

```text
<EPS_JOB_RESOURCES_DIR>/
  jobs/<jobCode>/draft/...                 # 当前草稿树，可编辑
  jobs/<jobCode>/revisions/<revNo>/...     # 已发布不可变快照
  jobs/<jobCode>/.staging-*/               # 发布/写入的临时暂存目录
  archive/<jobCode>-<archiveId>/...        # 删除归档：草稿 + 修订 + manifest.json
```

SQLite migration 版本 4 新增：

- `job_resources`（`job_code`、`path`、`sha256`、`bytes`、`modified_at`、`modified_by`；主键
  `(job_code, path)`；随作业级联删除）。
- `job_resource_revisions`（`job_code`、`rev_no`、`path`、`sha256`、`bytes`；主键
  `(job_code, rev_no, path)`；随修订级联删除）。
- `job_resource_archives`（`id`、`job_code`、`archived_at`、`archived_by`、`manifest_json`、
  `relative_dir`）。
- `job_revisions.resources_digest`；`runs.resources_digest` 与 `runs.resources_from`。

Migration v4 在新库与旧库上都是幂等的 DDL/ALTER；`schema_migrations` 包含 `[1, 2, 3, 4, 5]`（v4 新增作业资源表/列，v5 新增作业负责人与授权）。已有修订/运行的
`resources_digest` 为 `''`、`resources_from` 为 `'none'`，直到产生新活动。

`resourcesDigest` 是快照按路径排序后各行 `<path>\0<sha256>\n`（UTF-8）拼接的 SHA-256；空资源集的摘要等于
空输入的 SHA-256。草稿行与修订行均使用该摘要形式。

限制与校验（默认值）：

- 每个作业最多 2,000 个文件、单个文件 512 KiB、作业总计 32 MiB。
- 逻辑相对 POSIX 路径最多 12 段、240 个字符，每段不超过 240 字节。拒绝空段、`.`/`..`、绝对路径、盘符、
  `~`、反斜杠、NUL/控制字符、段尾点/空格、`:*?"<>|` 与 Windows 保留设备名。
- 内容须为严格 UTF-8 文本且无 NUL；资源层接受任意扩展名，可执行节点仍按语言校验扩展名。
- 拒绝符号链接穿越及文件/目录冲突；写入会安全创建父目录并使用临时文件 + fsync + rename。草稿根目录
  按需创建（例如首次写入或测试运行时）。

每个作业有一个进程内 FIFO 异步互斥锁，串行化资源写/删、`saveDraft`、`migrate`、`publish`、`rollback`、
`remove`、`copy` 与 `applyImport`（多作业操作按 key 排序获取锁）。`publish` 在锁内校验后重新读取草稿，
若草稿已变化则返回 409 `job_resource_conflict`；修订快照/行原子写入，启动时清理残留 `.staging-*` 目录与
孤儿草稿作用域。

## 3. 引用语法与 SDK

存在两个显式作用域：

| 作用域 | 引用 | 归属 | 用途 |
|---|---|---|---|
| 作业资源 | `job://<relative-path>` | 作业（`job_code`） | 属于某个作业的代码、脚本、配置及其他文本文件 |
| 个人资源 | 无前缀路径（`jobs/...`、`scripts/...`、`files/...`） | 执行用户（沿用现有规则） | 共享/可复用文件与全部旧引用 |

规则：

- `job://` 仅在作业上下文中合法（草稿校验、发布、hooks 与为该作业执行的节点）。缺失/外部作业上下文返回
  `job_asset_unavailable`。`job://` 后的路径沿用子目录约定：`job://jobs/etl.py`、
  `job://scripts/task.py`，其他文件如 `job://files/config.json`。
- 无前缀路径绝不会静默切换到作业作用域；它继续按个人执行身份经 `userAssets` 解析，或由共享消费者经
  `assets` 解析。`general.command` 的相对 `cwd` 继续使用共享 `ctx.assets`。
- `NodeExecutionContext` 与 hook 上下文带有可选的 `jobAssets?: JobAssetsService`，由运行注入：
  `{ jobCode, root, readOnly: true, resolve(relativePath): string }`。`resolve()` 校验路径，遇到符号链接/
  越界/缺失文件时抛出带错误码的错误（`invalid_asset_path`、`job_asset_not_found`）。
- SDK 从 `@epscheduler/sdk` 导出 `JobAssetsService`、`JobAssetError`（含作业资产错误码）、
  `isJobAssetRef`、`parseJobAssetRef` 与 `assertSafeJobAssetPath`。
- 内置节点支持：`general.code`（`module_path`）、`general.script`（`path`）、`general.file_list`
  （`dir`）与 `general.file_read`（`path`）接受 `job://` 引用。`general.file_write` 对 `job://`
  一律返回 `job_resource_read_only`（校验期与运行期；运行请求返回 422 `validation_failed` 并带该 issue），
  因此运行不能修改草稿或已发布快照。不消费 `jobAssets` 的节点保持旧行为。
- Hooks 使用与节点相同的运行解析器。子作业运行到自身时解析自己的作业作用域；父作业的 `jobAssets`
  绝不传给子作业。个人引用保持既有身份：测试运行使用发起人的文件，正式运行与 hooks 使用最新已发布修订
  发布者的文件（`created_by`）。

## 4. 生命周期：草稿、发布、回滚、复制、归档

- **创建**：新作业从空作用域开始。删除后用相同 code 重建作业也从空草稿/资源作用域开始，绝不继承旧资源。
- **草稿编辑**：`PUT/DELETE /api/jobs/:code/resources` 在作业锁内更新草稿树与 `job_resources`。创建使用
  `expectedSha256: null`；更新要求当前小写 SHA-256。`migrate` 把选中的个人文件复制进草稿（见 API/CLI）。
- **校验**：`POST /api/jobs/:code/validate` 检查 `job://` 语法及在草稿资源中的存在性，报告
  `invalid_asset_path` 或 `job_resource_missing` issue（包括节点与 hooks）。节点级检查（例如
  `general.file_write` 拒绝 `job://`）也在这里暴露。
- **发布**：在作业锁内先校验，再重读草稿确认未变化（否则 409 `job_resource_conflict`），把所有草稿资源快照
  到暂存目录并计算摘要，原子重命名为 `revisions/<newRevNo>/`，然后在一个事务内插入 `job_revisions`
  （含 `resources_digest`）与 `job_resource_revisions`。事务失败会删除新快照；缺失/非法作业资源 issue
  转为 422 `job_resource_validation_failed`。`job.publish` 审计包含 `resourcesDigest` 与资源数量，不含内容。
- **回滚**：恢复目标修订定义，并用 `revisions/<targetRevNo>/` 替换草稿资源树（对于无资源的旧修订，草稿
  资源树清空）。最新已发布修订及其他快照均不变。有资源行的修订若快照缺失返回 409 `job_resource_missing`。
  `job.rollback` 审计包含恢复后的 `resourcesDigest`。
- **复制**：`POST /api/jobs/:code/copy` 把当前草稿定义与全部草稿资源复制到新作业（201 `JobDetail`），
  `code` 由调用者指定，`name` 可选。副本处于停用状态，没有修订/历史与 webhook token；绝不复制修订或运行。
  目标 code 已存在返回 409 `job_exists`；失败清理部分副本。审计：`job.copy`。
- **删除**：删除作业仍要求先停用且没有活动运行。在删除 DB 行之前，作业的草稿与修订树移动到
  `archive/<jobCode>-<archiveId>/` 并写入 `manifest.json`（作业行、修订、修订资源、草稿行与作业授权名单），同时插入
  `job_resource_archives` 行。若删除作业行失败，归档回滚。成功审计 `job.resource.archive`（archive id/code/
  relative dir）与 `job.delete`；归档一直保留直到被恢复（不执行保留策略）。
- **归档恢复**：`GET /api/jobs/resource-archives` 只列出调用者可见的归档（负责人、被授权人或管理员；其余过滤）；
  `POST /api/jobs/resource-archives/:id/restore` 恢复作业、草稿资源与修订快照（返回
  `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`）。恢复需要 `edit` 能力且归档作业
  对调用者可见。非管理员的归档可见性同样要求有效负责人：现代归档的 job 对象若 `owner_user_id` 为 null 或
  账号已删除，则仅管理员可见；只有真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退
  按旧 `draft_json.owner` 用户名匹配。恢复时会为仍存在的账号重建归档中的负责人与授权名单；现代无负责人
  归档恢复后保持无负责人（授权行恢复但在无负责人期间不生效），直到重新指定有效负责人。隐藏归档返回
  404 `job_resource_archive_not_found`。恢复后的作业固定为停用状态、没有 webhook token，并拒绝覆盖已存在
  的作业 code（409 `job_resource_archive_exists`）。成功恢复会消耗归档行/目录；审计：
  `job.resource.restore`。

## 5. 执行语义

| 运行类型 | 资源来源 | `resourcesFrom` | 写入 `job://` |
|---|---|---|---|
| 测试运行 / 测试重试 | 当前作业草稿 | `draft` | 拒绝（`job_resource_read_only`） |
| 正式 / 调度器 / webhook / 重试 / 重跑 / 补数 | 最新已发布修订快照 | `revision` | 拒绝（`job_resource_read_only`） |

- 创建运行时，`runs.resources_digest` 与 `runs.resources_from` 记录所用解析器：测试运行/测试重试为
  `draft`；正式运行及其重试/重跑/补数为 `revision`（按既有重试/重跑规则使用最新已发布修订，而不是旧运行
  的修订）；没有资源且没有 `job://` 引用的旧修订为 `none`。
- 修订引用 `job://` 但没有记录快照，或快照缺失/损坏的正式运行返回 409 `job_resource_missing`，绝不回退到
  当前草稿或个人文件。
- 重跑节点复用（`canReusePriorRun`）还要求 `resourcesDigest` 相同；仅资源变化的发布会产生不同摘要，阻止
  复用旧节点输出。
- `RunSummary` 与 `RunDetail` 包含 `resourcesDigest` 与 `resourcesFrom`；`JobRevision` 包含
  `resourcesDigest`（旧修订为 `''`）。
- 同一份定义中的个人引用保持旧行为：测试运行读取发起人的个人文件；正式运行读取发布者的个人文件。作业资源
  读取绑定到作业本身，不依赖调用者或发布者的个人作用域。

## 6. HTTP API

所有路由属于内置 `jobs` 插件（受 `api:jobs`/jobs 插件生命周期约束），要求已认证会话，Cookie 认证写请求
遵循标准 CSRF 规则。静态归档路由先于 `/api/jobs/:code` 匹配。权限：`GET` 路由使用 `read`；资源
`PUT`/`DELETE`、migrate、copy 与归档恢复使用 `edit`；export 保持既有 `run` 权限；import preview/apply
使用 `edit`。每个作业相关路由同样执行作业访问规则（负责人、被授权人或管理员；仍需角色能力），
不可见作业返回 404。复制作业归调用者所有且不继承源作业授权；导入的新作业归导入人所有。

| 方法与路径 | 请求 / 响应 |
|---|---|
| `GET /api/jobs/resource-archives` | 200 `{items: [{id, jobCode, archivedAt, archivedBy, relativeDir, manifest}]}`；按归档时间倒序 |
| `POST /api/jobs/resource-archives/:id/restore` | 200 `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`；job 固定 `disabled` 且无 webhook token；404 `job_resource_archive_not_found`；409 `job_resource_archive_exists` / `job_resource_missing` |
| `GET /api/jobs/:code/resources/files` | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`；来自草稿元数据的扁平递归列表，按路径排序；含 SHA-256、不含内容 |
| `GET /api/jobs/:code/resources?path=<path>` | 200 `{path, content, sha256, bytes, modifiedAt}`；`path` 必填（缺失 400 `invalid_request`）；404 `job_resource_not_found`；400 `invalid_asset_path`；422 `job_resource_not_text` |
| `PUT /api/jobs/:code/resources` | 请求体 `{path, content, expectedSha256}`（`expectedSha256: null` 仅创建；小写 64 位 SHA-256 仅在匹配当前值时更新）；200 `{path, sha256, bytes, created}`；错误见下；审计 `job.resource.create` / `job.resource.update` |
| `DELETE /api/jobs/:code/resources?path=<path>` | 204；`path` 必填；404 `job_resource_not_found`；审计 `job.resource.delete` |
| `POST /api/jobs/:code/resources/migrate` | 请求体 `{items: [{fromPath, toPath?, expectedSha256?}], rewriteConfig?, dryRun?}`；从调用者个人作用域复制到作业草稿（全有或全无）；200 `{dryRun, items: [{fromPath, toPath, action, sha256, bytes}], draft?, resourcesDigest}`；`action` 为 `create`、`update`、`unchanged`、`would_create`、`would_update` 或 `unchanged_dry_run`；`draft` 在 dryRun 或 rewriteConfig 时返回；审计 `job.resource.migrate` |
| `POST /api/jobs/:code/copy` | 请求体 `{code, name?}`；201 `JobDetail`；把草稿与草稿资源复制为停用作业，不含修订/历史/webhook token；409 `job_exists`；审计 `job.copy` |
| `GET /api/jobs/:code/export` | 默认仍是 `{format: "yaml", yaml, definition}`；`?include=resources` 返回 `{format: "eps-job-bundle", version: 1, definition, resources: [{path, sha256, bytes, content}]}`（definition 不含 `code`）；草稿 `job://` 引用缺失/非法时以 409 `job_resource_missing` 拒绝 |
| `POST /api/transfer/import/preview` / `apply` | 接受 `{yaml}`（原样）、`{yaml, resources}`、`{bundle}` 或直接 bundle 对象加可选 `code` 覆盖；preview 返回既有 `{ok, issues, definition?, jobs?}`；apply 返回 201 `JobDetail`（多作业为 `{jobs: JobDetail[]}`），存在资源时创建草稿资源与导入修订快照；绝不覆盖已有作业（409 `conflict`）；apply 路由上 `apply: false` 等同 preview |

migrate 细节：`toPath` 默认等于 `fromPath`；目标已存在且校验和相同为 `unchanged`（dryRun 为
`unchanged_dry_run`）；覆盖不同内容要求条目中的 `expectedSha256` 等于目标当前 SHA-256，否则 409
`job_resource_conflict`。dryRun 绝不写文件或草稿；apply 复制文件（部分失败时回滚），当 `rewriteConfig` 为
true 时把草稿节点/hook 配置中匹配的无前缀 `module_path`/`path` 改写为 `job://<toPath>`。源个人文件绝不
删除或修改。当 `dryRun` 或 `rewriteConfig` 为 true 时响应带 `draft`。

错误码：`invalid_asset_path`（400）、`invalid_request`（400，畸形 body/query/SHA 值）、
`job_resource_not_found`（404）、`job_resource_conflict`（409）、`job_resource_too_large` 与
`job_resource_quota_exceeded`（413）、`job_resource_not_text`（422）、`job_resource_validation_failed`
（422，校验/发布）、`job_resource_missing`（409，运行/导出/归档数据缺失）、`job_asset_not_found`、
`job_asset_unavailable` 与 `job_resource_read_only`（运行期/issue 码）、`job_resource_archive_not_found`
（404）、`job_resource_archive_exists`（409）、`job_exists`（409，复制）。校验/发布中的缺失/非法作业资源
表现为 `job_resource_missing` / `invalid_asset_path` issue 与 422 `job_resource_validation_failed` 响应；
`job_resources_unavailable`（500）表示宿主服务未配置。

审计动作（详情含路径、哈希、数量与标识，绝不含内容）：`job.resource.create`、`job.resource.update`、
`job.resource.delete`、`job.resource.migrate`、`job.copy`、`job.resource.archive`、
`job.resource.restore`；`job.publish` 含 `resourcesDigest`/资源数量，`job.rollback` 含恢复后的
`resourcesDigest`。

## 7. Web 与 CLI

**文件管理（`/files`）**：两个顶层作用域——**作业资源** 与 **我的共享**。作业资源列出作业（显示名、code、
资源数），进入作业后按其逻辑路径推导的目录树浏览（任意嵌套目录，目录优先于文件）；作业内可上传任意安全的
文本扩展名（固定路径位于当前进入的目录、UTF-8 无 NUL、≤512 KiB），并按固定路径编辑/删除；写操作仅对具有
`edit` 权限的角色可见（其他角色可浏览；服务端仍拒绝未授权写入）。我的共享保持既有个人目录树浏览/上传/编辑/
删除行为与个人限制。摘要/提示区分个人作用域（「仅你自己可见」，文件保存在 `files/` 下）与作业作用域
（「作业资源随作业发布并固定」，上传保存到当前作业目录）。完整 UI/testid 契约见
[`apps/web/DESIGN.zh-CN.md`](../apps/web/DESIGN.zh-CN.md)。

**作业编辑器（`NodeAssetSection`）**：对于 `general.code` / `general.script`，上传、选择已有文件与在线编辑
默认使用当前作业作用域，写入 `job://jobs/<basename>`（代码）或 `job://scripts/<basename>`（脚本）。可切换到
我的共享以选择/写入无前缀个人文件。旧无前缀引用显示兼容徽标，并提供显式迁移（预览 → 确认改写）；绝不自动
迁移。资源编辑器同时支持 `job://` 与个人引用，文案说明作业资源的草稿/发布快照语义，个人文件保持实时生效。
详见 [`apps/web/DESIGN.zh-CN.md`](../apps/web/DESIGN.zh-CN.md)。

**CLI**（`eps job resource ...`，确定性 JSON；`--job`/`--path` 等如下）：

- `list --job <code>` —— `GET /api/jobs/:code/resources/files`。
- `get --job <code> --path <path>` —— 读取含内容与 SHA-256 的 JSON；未找到时提示使用 `list`。
- `put --job <code> --path <path> (--file <path> | --content <text>) [--create | --sha <sha256>]` ——
  内容来源二选一；`--create` 与 `--sha` 互斥；两者都不传时发送 `expectedSha256: null`（仅创建），
  `--sha` 授权乐观更新。冲突错误包含状态/错误码与下一步提示，不回显内容。
- `delete --job <code> --path <path> -y|--yes` —— 必须带 `--yes`；204。
- `migrate --job <code> --from <path> [--to <path>] [--rewrite-config] [--dry-run]` —— 每次调用一个条目
  （多个条目重复调用）。
- `export --job <code> [--out <file>]` —— 调用
  `GET /api/jobs/:code/export?include=resources`；打印 bundle JSON，或把格式化 JSON 写入 `--out` 并打印
  确定性摘要。
- `import --file <bundle.json> --code <new-code> [--preview | --apply]` —— 默认预览（不写入）；
  `--preview`/`--apply` 互斥；`--apply` 以 `{bundle, code, apply: true}` 创建作业；调用服务端前在本地校验
  bundle 格式 `eps-job-bundle`/版本 1/definition/resources。
- `archive list [--job <code>]` —— 列出归档（可选客户端按 job 过滤）；`archive restore <id>` —— 恢复全局
  归档 id，遇到 409 时给出 code 已存在的处理提示。

既有 `eps job` 命令保持不变。

## 8. 迁移、备份与兼容性

- 升级新增 migration v4（作业资源）与 migration v5（作业负责人与授权）以及 `EPS_JOB_RESOURCES_DIR`；不重写任何已有个人文件或 DB 行。已有已发布修订的
  `resources_digest` 为 `''`；已有运行的 `resources_from` 为 `'none'`。
- 备份与部署时把 `EPS_JOB_RESOURCES_DIR` 与 `EPS_DATA_DIR` 一起处理；它位于被 git 忽略的数据目录下，
  绝不提交入库。
- 旧无前缀引用行为完全不变；没有资源且没有 `job://` 引用的旧修订继续工作（`resourcesFrom: "none"`）。
  引用 `job://` 但没有快照的修订以 `job_resource_missing` 失败关闭。
- 个人资源迁入作业按作业显式执行：先 dry-run/预览，再 apply；个人文件保留为源数据且不被删除。不执行自动
  迁移或改名。
- 回滚恢复目标修订的草稿资源，同时保留全部已发布修订；回滚到旧修订时因该快照没有资源而清空草稿资源。

## 9. 安全与失败处理

- 作业资源读取遵循作业 read 权限；写入需要作业 edit 权限并审计。作业作用域基于作业负责人/授权与作业能力，
  而非个人所有权；admin 绕过负责人/授权检查，作业资源仍只能经由作业路由访问，个人隔离不是针对受信任插件/
  服务端代码的沙箱。
- 路径穿越、符号链接逃逸、文件/目录冲突、重复路径、配额溢出与并发草稿变更均失败关闭；publish 在作业锁内
  重查草稿并删除失败快照。
- 已发布快照对节点只读；`general.file_write` 以 `job_resource_read_only` 拒绝 `job://`。正式运行遇到缺失/
  损坏快照以 `job_resource_missing` 失败，绝不回退到当前草稿或个人文件。
- 归档/恢复保留资源快照与修订；恢复后的作业停用且绝不恢复 webhook token。覆盖已有 code 的恢复被拒绝。
- 绝不在作业资源中存放密钥；审计记录与日志包含路径、哈希与数量，绝不包含文件内容。

## 10. 测试与参考

契约覆盖位于 `tests/contract/job-resources.test.ts`（CRUD、校验、RBAC/审计、发布/测试/正式快照、
资源摘要复用、回滚/复制/导出/导入/归档/恢复、迁移与节点作用域、每作业异步互斥锁、code/script/file_list/
hook/subjob 的 `job://` 端到端）。`apps/cli/tests/jobResources.test.ts` 覆盖 CLI 命令，
`apps/web/tests/jobResources.test.ts` 覆盖 Web 资源辅助函数、mock CRUD、迁移与 bundle 校验。E2E
`files-manager.spec.ts`、`asset-editor.spec.ts` 与 `asset-upload.spec.ts` 覆盖 Web 作业资源流程。计数与命令
见 [tests/README.zh-CN.md](../tests/README.zh-CN.md)。

相关文档：[architecture.zh-CN.md](architecture.zh-CN.md)、[api-contract.zh-CN.md](api-contract.zh-CN.md)、
[plugin-spec.zh-CN.md](plugin-spec.zh-CN.md)、[migration.zh-CN.md](migration.zh-CN.md)、
[SECURITY.zh-CN.md](../SECURITY.zh-CN.md) 与 [`apps/web/DESIGN.zh-CN.md`](../apps/web/DESIGN.zh-CN.md)。
