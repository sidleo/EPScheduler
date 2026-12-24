# 作业级资源域设计（提案）

[English](job-resources.md) | 简体中文

> **状态：提案设计，尚未实现。** 本文定义作业级资源域的目标模型；下文的代码、API 名称与测试均为实施目标，不是当前行为。

## 1. 目标与非目标

目标：

- 每个作业拥有自己的资源作用域，以不可变的 `job_code` 定位（作业 code 是主键，当前作业 API 不允许修改它）。
- 作业资源既可用于测试运行，又保证正式运行可复现：测试运行读取当前草稿，正式运行、重试、重跑与补数读取已发布修订对应的资源快照。
- 保留个人共享文件用于跨作业复用；旧的无前缀路径继续表示个人资源。
- 作业复制、导出/导入、删除/归档与资源迁移必须显式、安全。

非目标（v1）：

- 不做沙箱：作业资源是受信任的数据，不是插件代码的隔离边界。
- 不做二进制/大数据湖，也不做通用产物存储；运行输出与产物仍在作业资源之外。
- 不自动搬移或删除已有个人文件。
- 不做作业改名；如未来引入改名，必须先引入独立的不可变 `job_uid` 并以其作为作用域键。

## 2. 当前状态

- `Jobs` 以 `code` 作为作业主键（`jobs.code`），草稿存于 `jobs.draft_json`，不可变修订存于 `job_revisions`（含 `definition_json`、`plugin_pins_json` 与 `host_version`）。
- 正式运行要求草稿与最新修订一致；测试运行执行草稿。当前已发布修订在运行时仍从磁盘读取代码/脚本文件。
- 个人资源位于 `EPS_ASSETS_DIR`（默认 `<dataDir>/assets`）下的 `users/<userId>/`。逻辑路径如 `jobs/a.py`、`scripts/b.js`、`files/c.py` 通过 `AssetsService` 解析（测试运行使用 `ctx.userAssets`，否则使用 `ctx.assets`）。
- 个人执行身份：测试运行使用发起人的文件；正式运行使用最新修订发布者的文件（`created_by`）。
- `runner.canReusePriorRun` 目前只比较定义、插件 pins 与宿主版本，不包含任何资源摘要。
- 当前读取资源的节点插件：`general.code`（`module_path`）、`general.script`（`path`）、`general.file_list` / `general.file_read`（`dir` / `path`）。`general.file_write` 通过 `ctx.userAssets ?? ctx.assets` 写入；`general.command` 使用共享 `ctx.assets` 解析 `cwd`。

## 3. 归属、作用域与引用语法

本变更后存在两个显式作用域：

| 作用域 | 引用 | 归属 | 用途 |
|---|---|---|---|
| 作业资源 | `job://<relative-path>` | 作业（`job_code`） | 属于某一个作业的代码、脚本、配置及其他文件 |
| 个人资源 | 现有无前缀路径（`jobs/...`、`scripts/...`、`files/...`） | 执行用户（沿用现有规则） | 共享/可复用文件；全部旧引用 |

规则：

- `job://` 仅在作业上下文中合法（草稿校验、发布、hooks 与为该作业执行的节点）。缺失或外部作业上下文返回 `job_asset_unavailable`。
- `job://` 后的路径沿用现有子目录约定：代码用 `job://jobs/etl.py`，脚本用 `job://scripts/task.py`，其他文件用 `job://files/config.json`。相对路径校验沿用现有资源路径规则：禁止绝对路径、`..`、反斜杠、NUL/控制字符、Windows 保留名、结尾空格/点；最多 12 段、240 个字符。
- v1 存储接受 UTF-8 文本、无 NUL、单文件不超过 512 KiB。可执行节点的校验仍强制语言对应的扩展名；其他扩展名在资源层允许，便于 `general.file_read`/`file_list` 读取作业内的配置与文本数据。
- 无前缀路径绝不会静默切换到作业作用域。旧引用继续解析到个人资源，因此已有作业与修订行为完全不变。
- 节点插件扩展：`NodeExecutionContext`（及 hook 上下文）增加可选的 `jobAssets?: JobAssetsService`，形如 `{ jobCode, root, readOnly: true, resolve(relativePath): string }`。`job://` 的处理由 SDK/core 提供的小型共享辅助函数完成，内置节点统一使用。不消费 `jobAssets` 的节点保持旧行为；传入 `job://` 会在校验阶段失败。
- `general.code`、`general.script`、`general.file_list` 与 `general.file_read` 支持 `job://` 引用。`general.file_write` 对 `job://` 返回 `job_resource_read_only`（已发布快照与运行中的草稿不得被运行写入）。`general.command` 的 `cwd` 在 v1 继续使用共享 `ctx.assets`。
- 子作业执行时解析子作业自己的作用域；父作业的 `jobAssets` 绝不传给子作业。Hooks 使用所属作业的解析器（测试用草稿，正式用修订快照）。

## 4. 存储

新增环境变量：`EPS_JOB_RESOURCES_DIR`，默认 `<EPS_DATA_DIR>/job-resources`。它独立于 `EPS_ASSETS_DIR`，这样旧资源迁移与 `ctx.assets` 路径永远不会看到作业文件。

```text
<EPS_JOB_RESOURCES_DIR>/
  jobs/<jobCode>/draft/...                 # 当前草稿树，可编辑
  jobs/<jobCode>/revisions/<revNo>/...     # 已发布不可变快照树
  jobs/<jobCode>/.staging-*/               # 发布/写入的临时暂存目录
  archive/<jobCode>-<archiveId>/...        # 作业删除归档（草稿 + 快照 + 清单）
```

目录安全：校验每一段路径，拒绝符号链接与路径逃逸，写入时创建父目录，文件更新使用写临时文件 + fsync + rename，生成快照时不跟随符号链接。

SQLite 模式（新迁移版本 4）：

```sql
CREATE TABLE job_resources (
  job_code TEXT NOT NULL REFERENCES jobs(code) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  modified_at TEXT NOT NULL,
  modified_by TEXT,
  PRIMARY KEY (job_code, path)
);

CREATE TABLE job_resource_revisions (
  job_code TEXT NOT NULL,
  rev_no INTEGER NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (job_code, rev_no, path),
  FOREIGN KEY (job_code, rev_no) REFERENCES job_revisions(job_code, rev_no) ON DELETE CASCADE
);

CREATE TABLE job_resource_archives (
  id TEXT PRIMARY KEY,
  job_code TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  archived_by TEXT,
  manifest_json TEXT NOT NULL,
  relative_dir TEXT NOT NULL
);

ALTER TABLE job_revisions ADD COLUMN resources_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN resources_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN resources_from TEXT NOT NULL DEFAULT 'none';
```

`resources_digest` 是对排序后的行 `<path>\0<sha256>\n` 计算的 SHA-256；空资源集合使用空输入的摘要。草稿写入在每作业进程内锁保护下更新 `job_resources` 与 `draft/` 树。数据库行是权威元数据；启动时校验/修复缺失或孤立的草稿行，并清理残留的 `.staging-*` 目录。

默认限制（可配置）：每作业最多 2000 个文件、单文件 512 KiB、12 段路径、每作业总计 32 MiB。超限返回 `job_resource_quota_exceeded` 或 `job_resource_too_large`；发布失败返回 `job_resource_validation_failed` 并列出违规路径。

## 5. 发布、回滚与删除

**发布**（`POST /api/jobs/:code/publish`）获取作业锁后执行：

1. 校验草稿，检查每个 `job://` 引用解析到草稿中存在的资源，且可执行节点的扩展名有效。
2. 将当前作业草稿树完整快照到暂存目录，计算每个文件 SHA-256 与聚合 `resources_digest`，生成资源清单。
3. 将暂存快照原子重命名为 `revisions/<newRevNo>/`。
4. 在一个 SQLite 事务中写入 `job_revisions`（含 `resources_digest`）与 `job_resource_revisions` 行；事务失败则删除暂存/新快照，作业保持不变。
5. 记录 `job.publish` 审计，包含 `revNo`、`resourcesDigest` 与资源数量（不含文件内容）。

快照目录及其所有文件由解析器视为只读。已发布修订引用的资源保持不可变，即使之后编辑草稿。没有资源行的旧修订具有空摘要，继续可用。

**回滚**（`POST /api/jobs/:code/rollback`）保持现有定义回滚行为，并额外从 `revisions/<targetRevNo>/` 恢复草稿资源树（暂存后替换草稿树）、更新 `job_resources`、记录恢复的 `resourcesDigest`。最新已发布修订及其快照不变；作业变为 dirty，重新发布后生效。

**删除**（`DELETE /api/jobs/:code`）仍要求作业已停用且没有活动运行。删除数据库行前，把该作业的草稿与修订树移入 `archive/<jobCode>-<archiveId>/`，写入包含清单与修订摘要的 `job_resource_archives` 行，然后删除作业。若数据库删除失败，把归档移回。之后以相同 `job_code` 新建的作业从空草稿资源作用域开始，绝不继承旧归档。恢复是显式运维操作（`POST /api/jobs/resources/archives/:id/restore`），目标已存在时拒绝覆盖。

## 6. 执行语义

| 运行类型 | 资源来源 | 解析器根目录 | 写入 `job://` |
|---|---|---|---|
| 测试 / 测试重试 | 当前作业草稿 | `jobs/<jobCode>/draft/` | 拒绝（`job_resource_read_only`） |
| 正式 / 调度 / webhook / 重试 / 重跑 / 补数 | 最新已发布修订（重试/重跑使用选定的修订快照） | `jobs/<jobCode>/revisions/<revNo>/` | 拒绝 |

- 创建运行时记录 `runs.resources_from`（`draft`、`revision` 或 `none`）与 `runs.resources_digest`（该次运行使用的解析器摘要）。正式运行使用所选修订快照；测试运行记录开始时的草稿摘要。
- 作业节点收到绑定到该次运行 job code 与根目录的 `jobAssets` 解析器；节点去掉 `job://` 前缀后调用 `resolve('jobs/a.py')`。解析器还须拒绝 `..`、逃出根目录的路径与不存在文件，错误分别为 `invalid_asset_path` 与 `job_asset_not_found`。
- 重跑复用（`canReusePriorRun`）额外要求 `resources_digest` 相同。发布仅资源变化的新修订会得到不同的摘要，因此不会复用旧节点输出。
- 同一份定义中的个人引用保持现有行为：测试使用发起人的个人文件，正式使用发布者的个人文件。作业资源引用与调用者、发布者无关。
- 无新列的旧 `runs` 具有 `resources_digest=''` 与 `resources_from='none'`；除非引用 `job://`（旧运行不会引用），重跑行为不变。

## 7. HTTP API

所有作业资源路由要求已登录会话；GET 使用 `read` 任务能力，PUT/DELETE 使用 `edit` 能力；Cookie 写请求需 CSRF；只访问作业自身作用域；不存在或无权作业返回现有作业错误。审计动作：`job.resource.create`、`job.resource.update`、`job.resource.delete`、`job.resource.migrate`、`job.resource.archive`、`job.resource.restore`。

| 方法与路径 | 请求 / 响应 |
|---|---|
| `GET /api/jobs/:code/resources/files` | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`；扁平递归列表（Web 构建目录树），最多 2000 条；作业/资源不可用返回 404 |
| `GET /api/jobs/:code/resources?path=<path>` | 200 `{path, content, sha256, bytes, modifiedAt}`；仅文本，不存在 404 `job_resource_not_found` |
| `PUT /api/jobs/:code/resources` | Body `{path, content, expectedSha256}`（`null` 仅新建）；200 `{path, sha256, bytes, created}`；冲突 409 `job_resource_conflict`；非法路径 400 `invalid_asset_path`；非文本内容 422 `job_resource_not_text`；过大/超配额 413 |
| `DELETE /api/jobs/:code/resources?path=<path>` | 成功 204 并审计；不存在 404 `job_resource_not_found` |
| `POST /api/jobs/:code/resources/migrate` | Body `{items: [{fromPath, toPath?}], rewriteConfig?: boolean, dryRun?: boolean}`；把选中的个人文件（`users/<actorId>/...`）复制到作业草稿，使用 expectedSha256 语义，可把草稿节点中匹配的 `module_path`/`path` 无前缀引用改写为 `job://<path>`；返回逐项结果；绝不删除个人原文件；校验失败不部分应用 |
| `POST /api/jobs/:code/copy` | Body `{code, name?}`；把当前草稿定义与草稿资源复制为新停用作业；不复制修订/历史/webhook token；审计 `job.copy` |
| `GET /api/jobs/:code/export?include=resources` | 默认仍为现有 YAML 导出。带 `include=resources` 返回 bundle `{format:"eps-job-bundle", version:1, definition, resources:[{path, sha256, bytes, content}]}`；仅文本文件，受配额限制；引用无效的作业拒绝导出 |
| `POST /api/transfer/import/preview` / `apply` | 现有 YAML 流程不变。接受可选的 `resources` bundle 数组（或 bundle 文档），使用同样的路径/摘要校验；apply 创建草稿资源、导入修订快照及对应摘要，绝不覆盖已有作业或资源路径；缺失的 `job://` 资源在预览中报错 `job_resource_missing` |
| `GET /api/jobs/resource-archives` / `POST /api/jobs/resource-archives/:id/restore` | 管理员/运维列出并显式恢复归档作业资源；作业 code 已存在时恢复返回 409 |

错误码：`job_resource_not_found`、`job_resource_conflict`、`job_resource_too_large`、`job_resource_quota_exceeded`、`job_resource_not_text`、`job_resource_read_only`、`job_resource_missing`、`job_resource_validation_failed`、`job_resource_archive_not_found`、`job_resource_archive_exists`。全部沿用统一错误结构 `{error:{code,message,details}}`。

## 8. Web 与 CLI

- **文件管理（`/files`）**：顶层作用域入口变为 `作业资源` 与 `我的共享`。`作业资源` 按作业列出（显示名/code、资源数），进入某作业后显示其目录树（现有 `jobs/`、`scripts/`、`files/` 及任意嵌套子目录）；进入目录后只显示直接子目录与直接文件。`我的共享` 是现有的个人树（`jobs/`、`scripts/`、`files/` 旧路径）。面包屑包含作用域（`根目录 / 作业资源 / <作业> / scripts / ...`）。新增 testid：`files-scope-jobs`、`files-scope-personal`、`files-job-row-{jobSlug}`、`files-job-{jobSlug}`、`files-breadcrumb-*`（扩展作用域段）。搜索仍限定在当前目录。共享作用域上传保持现有 `files/<basename>` 目标；在作业的 `files/`、`scripts/`、`jobs/` 目录中上传则写入该作业的 `job://...`（需要 `edit` 能力）。作业空作用域显示作业空态。
- **作业编辑器文件区（`NodeAssetSection`）**：`general.code` / `general.script` 的上传、选择已有文件与在线编辑默认使用当前作业作用域，写入 `job://jobs/<basename>` 或 `job://scripts/<basename>`。可见的作用域切换或次级动作可以切到 `我的共享`（个人资源）使用旧/共享引用。包含无前缀路径的配置继续可用并显示“个人共享文件”徽标；“迁入当前作业”动作调用 migrate API，展示受影响的路径，复制文件且仅改写选中的草稿引用。共享作用域继续使用现有个人文件选择器。
- **作业设置/文件管理文档**：文案区分“作业资源（随作业发布并固定）”与“我的共享（个人文件，跨作业复用）”；不自动迁移。
- **CLI**：新增 `eps job resource list|get|put|delete|migrate|export|import`，输出确定性 JSON；`--job` 必填；写操作遵循相同 edit 能力。现有 `eps job` 命令不变。
- **设计文档**：实施后更新 `apps/web/DESIGN*.md`（新作用域根、作业行、空态与 testid），以及 `README`、`docs/architecture`、`docs/api-contract`、`docs/plugin-spec`、`docs/migration`、`tests/README`，不在本提案中修改。

## 9. 兼容与迁移

- 升级不重写任何数据库行或文件。已有个人文件留在 `users/<userId>/`；全部无前缀旧引用行为不变。已有发布修订 `resources_digest=''`。
- 通过迁移版本 4 添加新表/列（对旧数据库幂等）；资源目录在首次作业资源写入/发布时按需创建。
- `EPS_JOB_RESOURCES_DIR` 必须与 `EPS_DATA_DIR` 一起纳入备份和部署复制；`.gitignore` 已忽略 `data/`，新目录不得位于任何 Git 跟踪路径内。
- 部署顺序：升级带解析器支持的 server/core/sdk 与插件包；执行迁移；部署带作用域根的 Web；没有作业资源的作业显示空的 `作业资源` 作用域。旧客户端忽略 `resources_digest`，继续读取个人路径。
- 迁移工具：仅显式逐作业 migrate API/UI。运维可审计草稿中旧的 `jobs/`、`scripts/` 引用；作业编辑器的新上传进入作业作用域。批量迁移脚本不在 v1 范围。

## 10. 失败模式与安全

- 路径穿越/符号链接逃逸、文件与目录冲突、重复路径与并发草稿写入必须安全失败；使用每作业锁与 `expectedSha256`。
- 发布崩溃窗口：残留暂存/快照目录在启动时清理；数据库事务提交失败会删除新快照；已提交修订若快照缺失视为损坏，正式运行返回 `job_resource_missing`，绝不回退到实时草稿或个人文件。
- 已发布快照只读；节点不能写入。`general.file_write` 及未来可写节点写 `job://` 返回 `job_resource_read_only`。个人/共享写入保持现有行为。
- 作业资源读取遵循作业读取权限（不再按个人文件所有者隔离）；写入需要作业编辑权限并记审计。管理员不绕过作业作用域；权限基于作业能力而非文件系统归属。
- 快照计入每作业配额；归档保留策略应可配置（默认保留归档直至手动清理）。作业资源中不应保存密钥；审计/日志只记录路径与哈希，不记录内容。

## 11. 实施计划与验收标准

1. **阶段 1 — 存储 + API + 执行解析器**
   - 增加迁移 v4、`JobResources` 服务、`EPS_JOB_RESOURCES_DIR`、路径/限制校验、原子写入与草稿列表/读/写/删 API；增加 SDK `JobAssetsService` 与 `job://` 辅助函数；将解析器注入测试/正式运行、hooks 与子作业；发布快照 + 摘要；回滚恢复草稿资源；复用键加入摘要；`general.code`/`script`/`file_list`/`file_read` 支持 `job://`，`file_write` 拒绝它。
   - 验收：旧路径测试保持不变；新增测试覆盖归属隔离、路径穿越、发布不可变（发布后改草稿不影响正式运行）、测试与正式来源、仅资源变化的修订禁用重跑复用、回滚/恢复、配额与权限；现有补数/重跑/执行套件通过。
2. **阶段 2 — Web/CLI 作用域**
   - 文件管理作用域根与作业目录；作业编辑器作业作用域上传/选择/编辑 + 共享切换；带预览的迁移动作；旧引用徽标；更新 DESIGN/E2E（作业资源上传/编辑、两种作用域浏览、发布后编辑不影响旧修订、迁移）。
   - 验收：Web 单测 + E2E 通过；个人文件与旧选择器不变；不自动搬移。
3. **阶段 3 — 生命周期 + bundle**
   - 作业复制、带资源的导出/导入 bundle、归档/恢复 API/UI、文档与迁移指南；可选清理/保留任务。
   - 验收：复制/导出/导入往返保持摘要与内容；删除归档且恢复拒绝冲突；管理员可审计归档列表；备份/恢复测试。

编码前待确认的开放问题：(a) 每个作业作用域内保留 `jobs/`、`scripts/`、`files/` 子目录（推荐，便于路径兼容）；(b) v1 作业资源仅限 UTF-8 文本 ≤512 KiB（推荐）；(c) 拒绝所有节点对 `job://` 的写操作（推荐）。本文档其余默认值同样有待确认。
