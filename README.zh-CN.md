# EPScheduler

[English](README.md) | 简体中文

一个以插件为先的可视化 DAG 调度器，构建于 [Cordis](https://github.com/cordiverse/cordis)。

EPScheduler 是面向人与智能体（Agent）的调度器。团队可以在画布上绘制工作流，依据 JSON Schema 配置带类型的节点，在安全的测试通道中试运行，发布不可变的修订，并通过 REST API、CLI 或 Webhook 安排调度或触发运行。

> **状态：** 1.0.0 候选发布版。扩展契约见
> [docs/plugin-spec.md](docs/plugin-spec.zh-CN.md)，
> 运行时设计见 [docs/architecture.md](docs/architecture.zh-CN.md)，
> HTTP API 见 [docs/api-contract.md](docs/api-contract.zh-CN.md)，
> 信任模型见 [SECURITY.md](SECURITY.zh-CN.md)。

## 为什么「一切皆插件」

EPScheduler 只保留最小内核：SQLite 存储、事件、审计、认证与会话、扩展运行时、插件管理器，以及 HTTP、Web 与 CLI 承载壳。业务能力以内置 Cordis 插件提供，共十二个：general（`general.*` 节点）、nodes（节点注册表）、assets（代码资源）、jobs（作业、修订、导入导出与 webhook）、runs（运行、日志、重跑）、backfill（批量运行）、alerts（基于 provider 的告警聚合）、scheduler（定时调度，启用时自启动）、catalog（节点与运行时环境目录）、plugins（控制面元数据）、settings（设置壳）与 admin（仅用户与审计查询）。可停用内置插件的启停状态保存在独立的 `builtin_plugin_state` 表（migration v2），依赖通过 `requires` 声明。`apps/server` 中的组合根只负责装配内核与这些内置插件。当前仓库只包含 EPScheduler 自身源码与 `plugins/*` 下的内置插件包：`plugins/general`、`plugins/nodes`、`plugins/assets`、`plugins/jobs`、`plugins/runs`、`plugins/backfill`、`plugins/alerts`、`plugins/scheduler`、`plugins/catalog` 与 `plugins/admin`（`@epscheduler/plugin-*`；`general` 是默认加载的通用节点包，其余九个是服务端导入的私有内置实现）。`plugins` 与 `settings` 仍为无独立包目录的 metadata-only 内置项，服务端共注册十二个内置插件（内置清单十一项，加动态加载的 general 节点包）。外置插件不在本仓库：其源码在独立仓库/目录（例如兄弟目录 `EPScheduler_feishu` 仓库）中维护，运行时安装副本位于 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`，被 `.gitignore` 忽略，不进 Git）。`plugins/` 根下只有这些内置插件包，没有 `plugins/builtin/` 或 `plugins/external/` 子层。内置实现包不是可安装的插件 bundle，也不允许外部接管内置宿主路由或编译页面。`@epscheduler/core` 只保留基础服务实现与 `feature-shared`；`packages/` 只剩 `core`、`sdk` 与 `plugin-tooling`（原 `plugin-kit`，外部插件开发依赖应改为 `@epscheduler/plugin-tooling`；CLI 命令 `eps-plugin-check`/`eps-plugin-pack` 不变）。`@epscheduler/plugin-tooling` 的 `discoverPluginPackages` 扫描根 package 与 `plugins/*`，并保留旧 `packages/*` 扫描兼容（供旧式多包示例布局使用）。`pnpm-workspace.yaml` 包含 `plugins/*`。`apps/server` 的 `build:deps` 会构建 `plugin-tooling`、`plugins/general` 以及九个内置实现包（nodes、assets、jobs、runs、backfill、alerts、scheduler、catalog、admin）；部署时必须把构建后的 `@epscheduler/plugin-*` 各包 `dist` 按包名复制到 `node_modules`，并与 server/core/sdk 产物一起携带。

安装插件即赋予它服务器账号的全部权限；Cordis fiber 只是生命周期边界，不是沙箱。安装第三方代码前请阅读 [SECURITY.md](SECURITY.zh-CN.md)。

## 快速开始

环境要求：Node.js 24+ 与 pnpm 11+。

```bash
pnpm install
pnpm build
pnpm --filter @epscheduler/server start
```

打开 <http://127.0.0.1:9434>。在全新的数据目录上，本地开发管理员为 `admin` / `admin123`，并会打印一条警告。在将服务暴露到任何网络之前，请先设置 `EPS_ADMIN_USERNAME` 和 `EPS_ADMIN_PASSWORD`。

带自动重建的开发方式：

```bash
# 终端 1：服务端（构建 SDK、core、plugin-tooling、general 与九个内置实现包，并用 tsx 运行）
pnpm --filter @epscheduler/server dev

# 终端 2：http://127.0.0.1:5173 上的 Vite 开发服务器（代理 /api）
pnpm --filter @epscheduler/web dev
```

`pnpm build` 会构建所有工作区包，包括 `apps/web/dist` 中的 Web 控制台。该目录存在时，服务端会托管它，并对非 API 路径应用 SPA 回退。

作业编辑器的节点属性面板为内置 `general.code` 与 `general.script` 隐藏原始 `module_path`/`path` 输入，展示「代码文件 / 脚本文件」区（当前文件名与逻辑路径，或空态），文件位于当前用户的个人作用域。可编辑作业的用户可使用 **上传文件**、**选择已有文件** 或 **在线编辑**（并可通过 **管理我的文件** 前往 `/files`）：本地上传须匹配节点语言的扩展名、为无 NUL 的有效 UTF-8 文本且不超过 512 KiB，保存为 `jobs/<basename>`（代码）或 `scripts/<basename>`（脚本）；同名上传必须经过明确覆盖确认（取消/Esc 不改变文件，确认时使用当前摘要），选择已有文件弹窗通过 `GET /api/assets/code/files` 只列出当前用户自己的文件。作业编辑器中的只读角色只看到当前文件/空态，不显示操作按钮。`general.code` 需要入口函数且只运行该函数；`general.script` 运行整个文件。

**文件管理** 页面（`/files`，导航顺序 35，所有已认证角色）属于内置 `assets` 插件，通过 `web:files` 组件提供（requires `api:assets`）。页面只列出用户自己的文件，并按用户逻辑路径自动推导的目录树浏览（例如 `jobs/a.py`、`jobs/sub/b.js`、`scripts/c.ts`、`files/x.py`）：根目录只显示顶层目录以及根级文件（无 `/`）；进入目录后只显示该目录的直接子目录与直接文件，支持最多 12 段路径的嵌套，不递归平铺。目录优先于文件（目录按名称升序，文件按文件名升序）；目录行显示文件夹图标、名称、完整路径、类型「文件夹」、递归 `N 个文件` 与子树最近修改时间，可通过目录名按钮或「进入」打开。面包屑（`files-breadcrumb`）从「根目录」（`files-breadcrumb-root`）到各级累积路径（`files-breadcrumb-{slug}`），可返回祖先或根。摘要为 `当前目录：X 个文件夹，Y 个文件 · 仅你自己可见`，提示为 `上传的文件保存在 files/ 目录。`。搜索仅作用于当前目录的直接子目录与直接文件（占位符「搜索当前目录」，切换目录会清空，根目录搜索不匹配深层文件）；无匹配时显示 `没有找到匹配的文件或目录`。根目录空态仍为 `files-empty`/`files-empty-upload`；非根空目录显示 `files-dir-empty`/`files-dir-empty-upload`，面包屑仍可用。加载/错误/重试与文件行/编辑/删除 testid、列布局及权限/隔离/API 规则不变。包括 viewer、operator 在内的所有角色都可上传到 `files/<basename>`（同样的大小/UTF-8/无 NUL 与同名覆盖确认规则）、按固定路径在线编辑，并在确认后删除（提示使用该文件的作业下次运行可能失败，历史运行不受影响）。上传或覆盖确认成功后，无论当前在哪个目录，都会自动进入 `files` 目录并清空搜索（上传始终保存到 `files/<basename>`）；上传失败、覆盖取消、编辑保存与删除保持当前目录。工具栏刷新保持当前目录，整页重载回到根目录（目录状态为组件本地状态，不与 URL 同步）；删除目录最后一项后留在该虚拟当前目录并显示 `files-dir-empty`，面包屑仍可返回祖先/根。`/api/assets/code` 支持自己的文件的 `GET`/`PUT`/`DELETE`，`/api/assets/code/files` 支持 `GET`（仍返回全部个人文件元数据的扁平递归列表；目录分组仅是 Web 页面行为），均使用 `read` 权限（匿名 401、Cookie 写请求需 CSRF、跨用户访问返回 404 且不泄漏/不修改数据，管理员也一样）；没有独立上传端点；成功 DELETE 审计 `asset.delete`；`web:files`/`api:assets`/assets 插件同时门控页面与 API。测试运行与重试使用发起用户的文件；正式运行与重试（手动、调度器、webhook、retry-failed）及钩子使用最新已发布修订的发布者（`created_by`），与触发者无关。`general.code`/`general.script` 通过 `ctx.userAssets ?? ctx.assets` 解析；提供 `userAssets` 时不会回退到共享/旧文件；发布者已删除或不可用时以 `asset_owner_unavailable` 安全失败。其他节点（例如 `general.command` 的 `cwd`）继续使用共享旧根目录。启动时在管理员种子创建后，会把旧基础根目录文件一次性复制（不覆盖）到符合条件的现有用户（admin/editor 或修订发布者）的个人根，使用标记 `.legacy-assets-migrated-v1`；旧文件保留在磁盘上但个人 API 绝不从基础根目录提供；这一旧文件复制步骤本身不新增数据库迁移（migration v4 用于作业资源，migration v5 用于作业负责人与授权）。文件在运行时读取，因此保存后立即作用于后续运行（包括已发布作业）；在线编辑保留 SHA-256 冲突保护。API、存储、迁移与限制见 [docs/api-contract.md](docs/api-contract.zh-CN.md#在线代码编辑)。

## 作业负责人与访问控制

每个作业都有真实账号负责人（`jobs.owner_user_id`，返回为 `owner`/`ownerUserId`）与显式授权名单
（`job_authorizations`，返回为 `JobDetail.authorizations`）；草稿不再包含 `owner` 字段。只有负责人、
被授权人与管理员可以查看作业及其相关数据（详情、修订、资源、运行、日志、批量运行、告警、事件与统计
计数），其他作业被过滤或返回 404。可见性要求存在有效负责人账号：无有效负责人（存量未匹配或负责人
已删除）的作业仅管理员可见/可操作，其他用户的授权行保留但在重新指定有效负责人前不生效。可见性通过后，
编辑仍需 `edit` 角色能力，运行/停止/重试/重跑/补数仍需 `run`；授权不提升角色。只有负责人或管理员可以
修改负责人或授权名单（`PUT /api/jobs/:code/access`），负责人即使角色不能编辑/运行也可以管理访问权限；
访问权限管理与其他作业写操作在每作业锁内复核可见性/负责人，访问权限变更不重算排期。管理员始终绕过
负责人/授权检查，也可能出现在授权名单中，但不影响其实际权限。调度器、webhook 与钩子触发不检查负责人，
因此负责人停用或删除后自动运行照常执行。创建、复制与导入都会把操作者设为新作业的负责人；存量作业按旧
自由文本负责人匹配用户名回填一次，未匹配的作业（以及负责人被删除的作业）在管理员重新指定前仅管理员
可见可操作。SQLite migration v5 新增 `jobs.owner_user_id` 与 `job_authorizations`（改表与旧负责人回填在
同一事务）；归档清单记录负责人与授权，恢复时在账号仍存在时一并恢复；只有真正 pre-v5 的归档 manifest
（job 对象没有 `owner_user_id`）才回退按旧负责人文本匹配，现代无负责人归档保持无负责人（恢复的授权在
指定负责人前不生效）。Web 作业编辑器提供「访问权限」区，负责人/管理员可选择负责人与授权成员（其他
角色只读）。完整端点契约与错误码见
[docs/api-contract.zh-CN.md](docs/api-contract.zh-CN.md#作业访问控制)。

## 作业级资源

每个作业拥有按不可变作业 code 定位的独立文本资源作用域，并与上述个人共享文件并存。资源根目录为
`EPS_JOB_RESOURCES_DIR`（默认 `<dataDir>/job-resources`，被 `.gitignore` 忽略）；SQLite migration v4 新增
`job_resources`、`job_resource_revisions`、`job_resource_archives`、`job_revisions.resources_digest` 与
`runs.resources_digest`/`runs.resources_from`；migration v5 新增 `jobs.owner_user_id` 与 `job_authorizations`。

节点与 hook 配置可用 `job://<relative-path>` 引用作业文件（例如 `job://jobs/etl.py`、
`job://scripts/task.py`、`job://files/config.json`）；无前缀路径仍表示个人共享文件。`general.code`、
`general.script`、`general.file_list` 与 `general.file_read` 接受 `job://`；`general.file_write` 以
`job_resource_read_only` 拒绝，`general.command` 的相对 `cwd` 继续使用共享 `ctx.assets`。测试运行（含测试重试）
读取草稿树；正式运行、调度器/webhook、重试、重跑与补数读取最新已发布修订快照（`resourcesFrom` 为 `draft`、
`revision`，旧修订为 `none`）；快照缺失/损坏返回 409 `job_resource_missing`，绝不回退到草稿或个人文件。
作业资源仅接受文本：每作业最多 2,000 个文件、单文件 512 KiB、总计 32 MiB、12 段路径、240 字符，严格
UTF-8 无 NUL，拒绝符号链接穿越与不安全 Windows 名称；每作业异步互斥锁串行化资源编辑、草稿保存、发布、
回滚、删除、复制、迁移与导入。快照摘要对按路径排序的 `<path>\0<sha256>\n` 行计算，并参与重跑节点复用。

发布校验 `job://` 引用，原子快照草稿，并在一个事务内写入修订/资源行（失败清理暂存）；缺失/非法引用返回
422 `job_resource_validation_failed`。回滚恢复目标修订定义与草稿资源，不变更最新修订。删除已停用且无活动
运行的作业前先写入归档（`archive/<jobCode>-<archiveId>/` 与 manifest）；恢复创建停用且无 webhook token 的
作业，并拒绝已有 code。复制把草稿定义与草稿资源复制到停用新作业，不复制修订/历史/webhook token。导出默认
仍是 YAML；`?include=resources` 返回 `eps-job-bundle`（`format`、`version: 1`、不含 `code` 的 `definition`，
以及含 `path`、`sha256`、`bytes`、`content` 的 `resources` 条目）。导入 preview/apply 接受 YAML、
`{yaml, resources}`、`{bundle}` 或直接 bundle 加 `code` 覆盖，创建草稿资源与导入修订 1 快照，绝不覆盖已有
作业。`POST /api/jobs/:code/resources/migrate` 把选中的个人文件复制进作业草稿（dry-run/apply，可选
`rewriteConfig` 改为 `job://`），绝不删除个人源文件。完整 API、错误码、审计与限制见
[docs/job-resources.zh-CN.md](docs/job-resources.zh-CN.md)。

Web 控制台 `/files` 提供两个根作用域：**作业资源** 与 **我的共享**。作业资源列出作业，editor/admin 可浏览
每个作业的目录树并上传/编辑/删除任意安全 UTF-8 文本文件；viewer/operator 可浏览但看不到写操作。作业编辑器
的代码/脚本文件区默认使用作业作用域（`job://jobs/<basename>` 或 `job://scripts/<basename>`），可切回个人
共享，旧无前缀引用显示徽标，并提供迁移预览/确认。CLI 支持 `eps job resource list|get|put|delete|migrate|export|import`
与 `archive list|restore`（`--job`、`--path`、乐观 `--create`/`--sha`、`--dry-run`、export `--out`、默认预览的
import 与 `--apply`、按全局 id 的归档恢复）。UI/testid 细节见 [apps/web/DESIGN.zh-CN.md](apps/web/DESIGN.zh-CN.md)。

作业编辑器的作业设置提供**作业变量**行式管理，对应 `JobDraft.variableDefs`：每行声明变量名（`^[A-Za-z_][A-Za-z0-9_]*$`，不可重复，不可与内置变量/保留名/节点键冲突）、类型（`string|number|boolean|json`）、可选默认值、必填、secretRef 与说明。普通变量的值仍保存在 `defaultParams`；声明可以不设默认值；缺少 `variableDefs` 的旧草稿/旧修订归一化为 `[]`（不会变为 dirty，无数据库迁移；YAML 导出导入保留该字段）。没有定义的旧 `defaultParams` 会按值推断类型显示为行，未编辑时原样保留。引用仍为 `${params.key}` 与 `${key}`；已声明的 key 即使没有默认值也算已定义，未声明引用仍报告 `unknown_variable`。`validate`/`publish` 报告 `invalid_variable_*`、`duplicate_variable_key`、`reserved_variable_key`、`missing_variable_secret_ref` 与 `secret_variable_default_not_allowed`（发布返回 422 `validation_failed`）。

真实凭据通过 **`secretRef`** 使用：它是服务器密钥名，由 `ctx.secrets` 解析。密钥解析优先级为内存覆盖（`ctx.secrets.set`）> 按注册顺序的 `SecretProvider`（`registerProvider({id, label?, get})`；重复 id 返回 409 `secret_provider_conflict`）> `EPS_SECRET_<NORMALIZED_NAME>` 环境变量；provider 返回字符串即命中，返回 `undefined` 继续，抛错被跳过。节点与钩子只收到冻结只读的 `SecretReader`（`get`/`has`/`require`），没有 `set`/`delete`/provider 注册能力。`secretRef` 隐含 `secret: true`，声明 `secret: true` 时必须提供，仅支持 `type: "string"`，不能设明文默认值，也不能在运行时覆盖。`runs.params_json` 只保存 `secret://<ref>` 标记；执行、钩子与模板在内存中解析实际值，解析后的值绝不写入草稿、修订、YAML、审计或日志。启动、重试失败运行与按节点重跑会按有效定义校验合并后的参数，失败时在创建运行或审计前返回 422 `variable_validation_failed`，`details.variables` 为 `[{key, reason}]`，`reason` 为 `missing`、`invalid_type`、`override_not_allowed` 或 `secret_unavailable`。读取面（`RunDetail`/`getRun` params、`run.updated` SSE params、节点日志/`getNodeLog` 与 log SSE 行、`run.start` 审计 params、批量运行响应）把敏感值显示为 `'***'`，日志文本擦除解析后的密钥字符串。节点 `output` 不会自动掩码，普通非敏感 `defaultParams` 在草稿/修订/YAML 中仍为明文——不要把真实凭据设为明文默认值或写入输出。变量选择器列出全部已声明变量（含无默认值的声明），标注类型/必填/敏感/说明（secretRef 仅显示引用名）。运行弹窗仍以 JSON 编辑本次运行参数（本次运行参数（高级））；secretRef 变量由服务端注入、不回显，输入同名覆盖 key 会被拒绝；旧敏感值仍以 `***` 掩码（未修改的 `***` 提交时省略）。详见 [docs/api-contract.md](docs/api-contract.zh-CN.md#作业变量)。

**触发器与运行过滤。** 根服务 `ctx.triggers`（`triggersPlugin`，不是可停用内置插件）提供 `registerProvider({id, label?, description?, start?, stop?})` 与 `list()`。非法定义返回 400 `invalid_request`；重复 id 返回 409 `trigger_provider_conflict`；disposer 幂等并停止该 provider。provider 在服务挂载时启动（服务已启动时注册立即启动），关闭时按注册逆序停止并记录/容忍失败，通过 `ctx.runner.startRun({triggerType: "plugin", ...})` 启动运行；没有 `/api/triggers` HTTP 端点。`GET /api/runs` 接受单值 `status` 与 `triggerType` 过滤（别名 `trigger_type`；非法值、逗号列表或重复值返回 400 `invalid_request`）；`triggerType: "plugin"` 是合法值，SDK `listRuns` 的 `status` 还接受数组。Web **运行历史**列表提供与 URL 查询参数同步的状态与触发方式过滤（切换过滤重置到第 1 页；Web 读取 `trigger_type` 查询别名并规范化为 `triggerType`），并保留原有的仅顶层运行开关与自动刷新；`plugin` 触发的标签为「插件触发」。

**运行历史**的运行详情页支持从指定节点重跑（`POST /api/runs/:jobCode/:runSeq/rerun`，`triggerType: "rerun"`，`rerunOf: {jobCode, runSeq, nodeKey, scope}`）：默认重跑该节点及其全部下游节点，也可只重跑所选节点（此时下游节点会被复用并给出陈旧复用提示）。可选参数覆盖合并到旧运行参数之上；其余已终态节点只有在定义、插件 pins 与 hostVersion 全部相同时才复用（`NodeRun.reused`/`reusedFromRunSeq`，显示为 `复用自 #N`）；若覆盖参数影响待复用节点引用的参数，则整图重新执行。retry-failed 仍为 `triggerType: "retry"` 且 `rerunOf: null`。页面只读取显式声明的 `output.artifacts` 条目（`NodeArtifact`：name/url/kind?/description?/rerun?:{nodeKey,params?}），仅展示 http/https 地址，跳过非法条目与重复 URL；不再猜测 `report_url`/`portal_report_url`/`url` 字段，也没有硬编码 `force_resend`。core 不存在产物文件存储。

**扩展 slot、页面角色与 Web 协议。** 插件可通过 `ctx.extensions.registerSlot(owner, {id, slot, title?, pageId?, roles?, description?})` 注册 `run.detail.actions`、`run.artifact.renderer` 或 `job.settings.sections`；`GET /api/ext/slots` 返回按角色门控的 `PluginSlotInfo`（已认证 `read`；匿名 401；四种角色 200），按 kind 再按 display/plugin/id 排序。owner 非活动、引用页面/组件缺失或停用、或页面/slot 角色白名单排除调用者时隐藏（空数组=所有已认证角色；非空为严格白名单、admin 不豁免）。非法贡献返回 422 `plugin.extension_invalid`；重复 slot id 返回 409 `plugin.extension_conflict`；slot 随 owner、引用页面移除或 disposer 移除。外部 Web 页面也接受 `roles: Role[]`；`GET /api/ext/ui` 与 `GET /api/ext/pages` 在服务端按角色过滤，Web 壳层隐藏导航、直达 `/ext/<pluginId>/<pageId>` 显示无权限视图且不渲染 iframe、从落地页兜底中排除，并在角色/插件变化后重新检查。

外部 slot 以同源 iframe 挂载于 `<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`；加载后宿主以 target origin `window.location.origin` 发送 `eps:slot:context`（`slot`、`pluginId`、`jobCode`、`runSeq`、可选 `context`）。iframe 可回发 `eps:slot:action`（可选匹配 `slot`/`pluginId`/`pageId`），action 支持 `rerun-node`（`{nodeKey, params?}`）、`open-url`（`{url}` 仅 http/https）或 `navigate`（`{path}` 仅安全站内路径）。宿主只接受同源且来自当前 iframe `contentWindow` 的消息；未知/不匹配/非法消息被忽略。内置 React 贡献（`artifact-card`、`node-rerun-actions`）共享同一 slot kind；运行详情页挂载 `run.detail.actions` 与 `run.artifact.renderer`，`job.settings.sections` 已校验、列出、角色门控并定义协议，但尚无宿主挂载点。`apps/web/src/api/types.ts` 的 Web DTO 以 type-only 方式从 SDK 的 `contract`、`extensions`、`services` 模块导入（无运行时 SDK 导入；`RunListQuery` 仍定义在 Web 客户端 `apps/web/src/api/client.ts`）；Vite mock 复用作业变量、批量运行、扩展页面/slot 与格式守卫等共享纯函数。

**批量运行**（`/batch-runs`，导航顺序 22，属于可停用的 `backfill` 内置插件，组件 `web:batch-runs` 与 `api:backfill`；旧路径 `/backfill` 兼容跳转到 `/batch-runs`，保留查询参数与 hash）用于规划与执行批量运行：选择作业、日期（范围或列表）、档位（`HH:MM`）、自定义参数与 `skipExisting`（默认开启），预览计划（pending/skipped/invalid 及原因），然后启动或取消；记录与进度按最新在前展示。每项以 `triggerType: "backfill"` 的真实运行执行，并注入 `params.batch = {date, dateCompact, slot, slotCompact, runTs}`（不再注入旧顶层 `date`/`run_hhmm` 等）；自定义参数仍支持 `{{date}}`、`{{date_compact}}`、`{{slot}}`、`{{slot_compact}}`、`{{run_ts}}` 占位符。`skipExisting` 只匹配 `trigger_type IN ('cron','backfill')` 的成功真实运行，优先 `params.batch`，否则按作业时区回退 `createdAt`，不解析旧顶层参数，也忽略 deploy/send_card 判断。批量运行记录/明细持久化到 SQLite（`backfill_records`/`backfill_items`，幂等建表且不新增 migration 版本，仅保存 masked 参数）；`GET /api/backfills` 返回最近 50 条、最新在前，更早记录仍可按 id 回查；重启恢复把遗留 `running` 批次标为 `failed`（`pending` 项为 `cancelled`），不自动续跑；终态批次写 `backfill.finish` 与 `backfill.complete`/`backfill.failed`（显式取消另写 `backfill.cancel`）；`pending` 项串行执行，插件卸载/关闭会取消循环并以 503 `backfill_unavailable` 拒绝新批次。API 路径仍为 `/api/backfills*`、`triggerType` 仍为 `"backfill"`，`ctx.backfill` 与 `backfill.*` 审计动作名不变。见 [docs/api-contract.md](docs/api-contract.zh-CN.md#批量运行)。

**告警中心**（`/alerts`，导航顺序 24，属于可停用的 `alerts` 内置插件，组件 `web:alerts`/`api:alerts`）读取基于 provider 的告警服务：默认 `watchdogFile` provider 使用 `<dataDir>/../watchdog/state.json`（可用 `EPS_WATCHDOG_STATE_FILE` 覆盖），展示活动/历史告警（不可用时显示不可用状态）、新鲜度 `lastTickAt`/`stale` 与来源元数据，在有对应运行时链接运行详情，并允许操作者确认告警（审计 `alert.ack`，写入原子 `acks.json` 或调用 provider `ack()`）。告警 `kind` 与额外字段原样透传；Web 将 `slot`/`drift`/`api` 与旧 kind 映射为标签，未知 kind 原样显示。新鲜度阈值默认 180 秒（`EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS` 覆盖）。插件可通过 `ctx.alerts.registerProvider()` 注册额外 provider；`GET /api/alerts?provider=<id>` 查询单个来源。页面可见时每 15 秒静默自动刷新（隐藏时暂停、恢复可见后继续、卸载时清理），确认操作进行中跳过自动刷新，保留手动刷新并显示最后刷新时间。详见 [docs/api-contract.md](docs/api-contract.zh-CN.md#告警)。

## CLI

先构建，再运行 `eps` 客户端：

```bash
pnpm build
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 login \
  --username admin --password admin123

node apps/cli/bin/eps.js --server http://127.0.0.1:9434 health
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 job list
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 nodetypes
```

登录会把访问令牌保存到 `~/.eps/config.json`（权限 0600）。CLI 调用同样接受 `EPS_SERVER` 和 `EPS_TOKEN` 环境变量，或者 `--server`/`--token` 参数。用 `eps <command> --help` 查看作业、运行和插件相关操作。如果需要单个二进制文件，可以用 `eps serve` 启动一个服务进程。

CLI 内核提供 `serve`、`login`、`health`、全局 `--server`/`--token` 选项与 `ext` 宿主。内置 CLI 插件模块贡献 `job` 命令组（`jobs`）、`run` 命令组（`runs`）、`nodetypes` 命令（`catalog`）以及 `plugin` 命令组（`plugins`，控制面）。服务端插件可以通过扩展运行时暴露 CLI 命令；用 `eps ext list` 列出，用 `eps ext <pluginId> <command> [args...]` 运行。

内置 CLI 模块的元数据使用英文显示名 `Jobs`、`Runs`、`Catalog` 与 `Plugins`。CLI 面向智能体：帮助文案为简洁的英文祈使句，说明类型、默认值、环境变量与约束；结构化结果输出确定性 JSON（`eps ext` 默认原样打印字符串结果，除非传入 `--json`）；错误保留 HTTP 状态码、稳定错误码与服务端 message，并尽可能附带可操作提示（401 提示登录命令；网络失败提示检查 `--server`/`EPS_SERVER` 及服务是否运行）。命令名、API 端点与 JSON 形状保持不变。

## 插件

- 按 [docs/plugin-spec.md](docs/plugin-spec.zh-CN.md) 的定义，将插件包发布为 GitHub Release，其中包含 `eps-plugins.json`、构建好的 tarball 和 SHA-256 校验和。
- 先解析仓库，再用确认过的 commit 与摘要安装所选的那一个包：

```bash
eps plugin resolve https://github.com/acme/eps-plugins
eps plugin install https://github.com/acme/eps-plugins \
  --package @acme/eps-plugin-warehouse --ref v1.2.0 \
  --commit <40-char commit> --sha256 <64-char sha256> --yes
```

- 一个仓库可以包含同一系列的多个包。安装时始终只选择一个包，绝不会安装整个仓库。
- 对于无法访问 GitHub 的主机，可以在联网的机器上制作离线包，再到目标主机上安装：

```bash
eps plugin fetch https://github.com/acme/eps-plugins --ref v1.2.0 --out ./bundle
eps plugin resolve-bundle ./bundle
eps plugin install-bundle ./bundle --package @acme/eps-plugin-warehouse \
  --commit <commit> --sha256 <sha256> --yes
```

在 Web 控制台中，**插件 → 安装插件**同样支持选择本地离线包文件（`.zip`、`.tgz` 或 `.tar.gz`，最大 64 MiB）。该文件必须包含 `eps-plugins.json` 以及它列出的插件 tarball，可位于压缩包根目录，或位于唯一的顶层文件夹内。选择压缩包并解析后，选择一个包，并在安装前确认来源、版本、校验值与能力说明。

### 构建与部署插件发布包

`scripts/release-plugin.mjs` 是零依赖 Node.js 脚本（直接用 `node` 运行，无需安装依赖或先构建 `packages/plugin-tooling`），用于校验并打包单个插件包，也可把离线 bundle 部署到已运行的服务：

```bash
# 只做校验、git clean 检查并打印摘要，不写任何文件
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --check-only

# 写出 eps-plugins.json 与确定性 tarball
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo

# 安装并激活到已运行的服务（服务进程必须能读取 --out 路径）
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo \
  --deploy --server https://eps.example.com --token-file /secure/eps-token --activate
```

- 默认要求插件包目录与本脚本自身在 git 中没有已修改、已暂存或未跟踪文件；工作树其他无关改动不会阻塞发布。包内生成的输出目录会被排除；`--allow-dirty` 可显式跳过该检查。
- 校验内容：`name`、`version`、`type: "module"`、`main` 与 `exports`（目标必须存在且被打进 tarball）、`engines.epscheduler`（设置 `--engine` 或 `$EPS_VERSION` 时检查宿主版本兼容）、`epscheduler.apiVersion`（必须为 `1`）、非空 `displayName`、非空且 code 唯一合法的 `nodes`、禁止的安装期生命周期脚本与运行时依赖，以及 `README.md` 与可选 `README.zh-CN.md` 中的版本号。`files` 是文件或目录白名单（如 `dist`、`src`、`web`、`files`）；`package.json` 与根目录 README/LICENSE/CHANGELOG 始终包含。拒绝符号链接。
- tarball 具有确定性：`package/` 下的 ustar 条目按路径排序，`mtime=0`、`uid=gid=0`、文件权限归一化且 gzip 头固定。`eps-plugins.json` 包含 `format: 1`、`release`、40 位 git `commit`，以及一个插件条目（清单元数据、tarball 名称、SHA-256、engines、API 版本、permissions 与节点目录）。`--check-only` 执行全部校验并计算相同摘要，但不创建文件。
- `--deploy` 调用 `/api/plugins/resolve-bundle`，核对服务端返回的 commit、release、版本、SHA-256 与节点目录是否与本地 bundle 一致，然后以 `confirm: true` 与 `expected: { commit, sha256 }` 调用 `install-bundle`。带 `--activate` 时通过 `POST /api/plugins/rollback` 激活目标版本（已激活则跳过），再用 `GET /api/plugins` 验证 `activeVersion`、`enabled`、`status: "active"` 以及节点目录与清单完全一致；不带 `--activate` 时只安装并验证 `installedVersions`。安装后的任一步失败都会尝试恢复上一活动版本（首次安装激活失败则尝试停用），并报告回滚结果。Bearer token 从 `--token-file` 读取，绝不打印（错误输出也包含在内）。服务端自行解析 bundle 路径，因此 `--out` 必须对服务进程可读。脚本不会重启服务，也不会自行向真实环境部署。

外置飞书集成插件（`@epscheduler/plugin-feishu`）在独立仓库/目录（例如兄弟目录 `EPScheduler_feishu`）中开发和发布，不在本仓库中；其配置与节点细节见该仓库的 README。安装时把它的发布 bundle 安装到服务端插件目录（`<EPS_DATA_DIR>/plugins/`，默认 `data/plugins/`）。

内置通用节点包位于 `plugins/general`（`@epscheduler/plugin-general` 1.2.2），提供 13 个节点：空操作、条件判断、字段映射（`general.glue`）、HTTP 请求、代码、脚本、命令、个人文件列表/读取/写入、表格行变换，以及同步子作业调用 `job_call`/`foreach`。`general.code` 的测试通道默认只预览（`test_mode=skip`）；`general.script` 仅在 `pass_params_env=true` 时注入 `EPS_PARAM_*` 变量，并可用 `params_env_keys` 限定注入键；`general.http_request` 支持通过 `ctx.secrets` 解析的 `auth`（`bearer`/`basic`/`header`/`query`），不要把明文令牌写进请求头，并用 `max_response_bytes` 限制响应体（默认 10,000,000，最大 500,000,000；Content-Length 或流式读取超限会中止并报错）。节点细节见 [plugins/general/README.zh-CN.md](plugins/general/README.zh-CN.md)。

Web **插件** 页面仅管理员可访问（其他角色直达时显示无权限视图），只有一个可折叠的 **内置插件** 分组，以扁平列表展示全部十二个内置插件（按包名排序）；该分组每次页面加载默认收起（展开状态仅本地、不持久化），折叠按钮使用 `aria-expanded` 并提供键盘支持。第三方插件在其下方直接渲染为扁平、始终可见的列表（按包名排序），没有单独标题或分组；没有时显示轻量提示「还没有安装其他插件」（「安装后会显示在这里。」）。概览文案为「共 N 个插件（内置 M 个）」，有插件失败时追加「，有插件暂不可用」。点击 **详情** 打开抽屉，查看元数据、权限、`requires` 依赖、提供的节点与操作。`PluginInfo.builtin` / `PluginInfo.canDisable` 表达生命周期：对内置插件执行 `rollback` 与 `remove` 始终返回 409 `plugin.builtin_readonly`；仅当 `canDisable: true`（assets、jobs、runs、backfill、alerts、scheduler、catalog、admin）时允许 `enable`/`disable`，状态持久化到 `builtin_plugin_state`（默认启用；重启后恢复用户选择）。内置插件声明 `requires` 依赖 id：缺少活动依赖时启用返回 409 `plugin.dependency_unavailable`；仍被活动插件依赖时停用返回 409 `plugin.required_by`，不会级联停用。停用内置插件会释放派生 id，因此不同包名但派生 id 相同的外部包（例如 `@acme/plugin-jobs` → `jobs`）只能在扩展面上接替它：只提供自己的 `/api/ext/api/<id>/*` 路由、`/ext/<id>/*` 页面与 `eps ext` 命令，绝不能接管内置宿主路由或编译页面；“可停用/扩展面可替换”不等于内置插件整体可替换。外部替换插件活动期间重新启用该内置插件返回 409 `plugin.extension_id_conflict`；同名包安装仍返回 409 `plugin.builtin_name_reserved`。插件详情抽屉列出 `requires` 依赖（只读内置插件也显示），依赖/冲突错误展示后端 message 与 details。`GET /api/plugins` 对所有已登录角色可读；插件生命周期写操作仍仅限 admin。

详情抽屉还包含 **组件**（`plugin-components`）区域，按 node、web、api、cli 显示每个组件的 label、类型标签（节点/页面/接口/命令）、id 与开关。组件来自节点定义（`node:<code>`）、扩展 Web 页面（`web:<pageId>`）、扩展 CLI 命令（`cli:<name>`）、API 路由组（`api:<first segment>`，需要时显式归组）与声明式内置 Web 页面；每个 `PluginInfo` 共 17 个字段（含 `components`），每个组件包含 `requires` 在内的 6 个字段。组件依赖默认规则：同插件存在 `api:<suffix>` 时 `web:<suffix>` 依赖它，`node:*` 依赖同插件全部 `api:*`；贡献可额外声明 `componentRequires`。开关调用 `POST /api/plugins/components/enable|disable`（仅 admin；请求体 `{name, component}`），不会卸载父插件，状态持久化在 `plugin_component_state`（migration v3；默认启用，重启恢复，父插件停用/启用后保持；migration v4 新增作业资源、migration v5 新增作业负责人与授权，组件门控本身仍使用 v3）。组件启停带依赖与占用校验：停用仍被启用组件依赖的组件返回 409 `plugin.component_required_by`；停用被任何已发布修订或 pending/running 运行引用的节点组件返回 409 `plugin.component_in_use`（不终止运行）；启用缺少依赖返回 409 `plugin.component_dependency_unavailable`；插件级启停也校验组件依赖（`plugin.required_by` 带 `componentDependents`，`plugin.dependency_unavailable` 的 API details 包含 `componentMissing`；Web toast 仅拼接 `缺少依赖：missing`，missing 已包含组件 id）。停用组件会立即隐藏其 Web/CLI/API/节点目录接口面，启用后恢复；只读组件（例如 `web:plugins`）显示「不可停用（只读）」，父插件停用时开关禁用并提示先启用插件，错误展示 message 与 details。组件行显示 `依赖：<labels/ids>`（只读插件也显示）。依赖校验也会在 `install`/`install-bundle`/`install-upload` 激活包时、`rollback` 以及启动时执行：安装失败回滚为可移除的 failed/非活动记录，回滚失败恢复上一活动版本，启动时缺少依赖的外部插件置为 failed/disabled，缺少依赖的内置组件在 `plugin_component_state` 中持久化为 disabled。

插件还可以通过宿主 `ctx.extensions` 服务提供运行时扩展：`/api/ext/api/<pluginId>/*` 下的 HTTP API 路由、由插件包 `web/` 目录提供并在控制台 iframe 中显示的 Web 页面、通过 `eps ext list` 列出并用 `eps ext <pluginId> <command> [args...]` 运行的 CLI 命令，以及通过 `ctx.extensions.registerSettings` 贡献、由插件自身 Web 页面承载的设置分区。内置插件可通过 `ctx.extensions.registerHostRoute` 注册原始 `/api/*` 路径（以及公共 webhook 路径）的完整宿主路由；外部插件不能。Web 控制台在外部插件 iframe 页面旁保留 jobs（含 `job-editor`）、runs、backfill、alerts、catalog、assets（文件管理）、plugins 与 settings 内置插件的编译期 React 页面（`/jobs`、`/jobs/new`、`/runs`、`/batch-runs`、`/alerts`、`/catalog`、`/files`、`/plugins`、`/settings`）；运行历史列表提供「仅顶层运行」（`rootOnly`）筛选，运行详情页可跳转到父运行/子运行、展示显式产物、标记复用节点并对 `scope:"node"` 的下游复用给出陈旧提示；`/batch-runs`（批量运行，顺序 22，归可停用的 `backfill` 插件）与 `/alerts`（告警中心，顺序 24，归可停用的 `alerts` 插件）拥有各自插件与组件；设置页（`/settings`，导航「设置」；旧 `/system` 链接重定向到 `/settings` 并保留查询参数与 hash）由始终启用的 `@epscheduler/plugin-settings`（`web:settings`，不可停用）提供，对所有已登录角色可用且独立于 `admin`；停用 admin 只移除 `/api/users*` 与 `/api/system/audits`；内部页面 id 为 `settings`。admin 看到内置分区系统概览、用户管理、操作记录及插件设置分区；非 admin 只看到插件设置分区，默认选中第一个插件分区，`?tab=info|users|audit`（以及未知或隐藏的 tab）回退到第一个插件分区；没有插件分区时显示 `settings-empty` 状态（「暂无可配置的设置」/「目前没有可配置的插件设置。」）且不发起管理 API 调用。所有已登录用户都可以在右上角用户菜单通过 **修改密码** 修改自己的登录密码：校验原密码，新密码只要求至少 6 个字符；当前会话保持有效、该用户其他会话全部失效，并记录 `auth.password.change` 审计。插件分区由 `GET /api/ext/settings` 列出（仅活动插件且被引用 Web 页面组件启用），在 iframe 中嵌入插件自有页面，设置 UI 与持久化归插件所有。被活动设置分区引用（`pluginId` 与 `pageId` 同时匹配）的外部插件页面，在设置页可用且设置列表成功加载后隐藏于主导航；设置加载失败或设置页不可用时外部导航 fail-open（入口保持显示）。直接访问 `/ext/<pluginId>/<pageId>` 与 iframe 页面不受导航隐藏影响，未被引用的外部页面仍在导航中。插件生命周期/组件操作与用户切换后刷新设置与扩展页面缓存。插件提供的账号设置（如「账号设置」）通过「设置 → 账号设置」进入，不再新增主导航账号入口；该整合不新增数据库、密钥或账号迁移。账号设置页面可用 `/settings?tab=plugin:<pluginId>:<id>` 深链到对应分区（例如 `accounts` 分区）。根路径 `/` 与不可用页面会依次兜底到当前角色与插件状态下第一个可用内置页、第一个外部 iframe 页，全部没有时显示内核空态。内置页面只有父插件 active 且 `web:<pageId>` 组件启用时才可用（例如 `web:jobs`、`web:job-editor`、`web:files`、`web:settings`；`web:plugins` 与 `web:settings` 只读）。组件门控还会过滤扩展页面与 CLI 命令，并使停用的 API/节点组件返回 404 或报告 `node_type_unknown`。个人账号不再属于核心功能；提供账号类能力的插件自行负责其存储、API 与页面。扩展契约见 [docs/plugin-spec.md](docs/plugin-spec.zh-CN.md#扩展运行时)，内核与内置插件布局见 [docs/architecture.md](docs/architecture.zh-CN.md#内置插件)，端点、错误码与限制见 [docs/api-contract.md](docs/api-contract.zh-CN.md#插件扩展)，组件控制见 [docs/api-contract.md](docs/api-contract.zh-CN.md#插件组件)。

私有仓库需要在获取端机器上配置 `EPS_GITHUB_TOKEN`（或使用系统 git 凭据助手）；令牌绝不会写入离线包、数据库或日志。迁移旧部署及插件编写资料见 [docs/migration.md](docs/migration.zh-CN.md)，相关资料位于 [packages/plugin-tooling/README.zh-CN.md](packages/plugin-tooling/README.zh-CN.md) 与 [plugins/general/README.zh-CN.md](plugins/general/README.zh-CN.md)。

## Cron 调度与节点提示

调度器的 `cron` 调度类型使用 croner：支持标准 5 段（分 时 日 月 周）与 croner 可选的 6 段（含秒），表达式按作业时区运行；7 段或非法表达式会以 `invalid_cron` issue 拒绝。启用作业现在会校验当前草稿的调度：Cron 非法或时区未知时返回 422 `validation_failed`（`details.issues` 分别为 `invalid_cron` / `invalid_timezone`），作业保持禁用且不产生 `nextRunAt`。调度器以事务方式认领到期的 cron 运行，启动真实运行、推进 `nextRunAt`，并避免同一发生的重复触发。一个作业可在 `schedules` 中配置多组排期（旧的 `schedule` 字段始终等于第一组）；多组排期共用作业的 `defaultParams`（不支持按排期覆盖参数）与时区，`nextRunAt` 为各组排期中最早的下一次触发，完全相同时刻的多组排期只运行一次。作业编辑器可添加或移除多组排期，每组都明确提供 **Cron 定时** 选项；选中后始终显示 Cron 表达式输入（含快捷预设与所选时区下未来三次运行预览）。非法 Cron 表达式或时区会在 Web 端阻止保存、检查、发布与运行。

节点配置 Schema 的 `description` 是面向智能体/API/CLI 的完整技术文档，Web 表单与 Tooltip 都不渲染它；可选字符串扩展 `x-help` 承载可操作的简洁 Tooltip 指引（格式、示例、默认值或后果），单行且通常不超过 60 字，而不是一段长说明；在字段 label 旁以信息图标和 hover/focus Tooltip 展示；可选短 `placeholder` 提供就地示例；必填星号、校验错误与 loading 状态仍就地展示。general 的 13 个节点共提供 99 处运行时 `x-help`（97 个定义处，code/script 共享的 language/runtime 提示各计一次）；完整 `description` 保留给智能体。账号设置类插件在帮助文案与空态链接中指向「设置 → 账号设置」，并用 `/settings?tab=plugin:<pluginId>:<id>` 深链到对应分区。外部插件若希望 Web 显示提示需自行添加 `x-help`。Web 文案面向人工操作者，使用简洁的简体中文，统一术语为作业/节点/运行/修订/连线/插件/设置（画布节点称「节点」而非「步骤」）；CLI 文案面向智能体，使用英文。具体约定见 [docs/architecture.md](docs/architecture.zh-CN.md#web-与-cli-承载壳)。

## 配置

服务端环境变量：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `EPS_DATA_DIR` | `./data` | SQLite 数据库、插件包/上传暂存与监控状态回退（无 core 产物存储） |
| `EPS_WATCHDOG_STATE_FILE` | 未设置 | `GET /api/alerts` 默认 watchdog provider 状态文件（默认 `<dataDir>/../watchdog/state.json`）；确认写入同目录 `acks.json`（或由 provider 的 `ack()` 处理） |
| `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS` | `180` 秒 | 告警新鲜度阈值（按所列顺序取首个正有限值；插件配置可覆盖） |
| `EPS_ASSETS_DIR` | `<dataDir>/assets` | 资产根目录：`users/<userId>/` 下的个人文件，以及共享资产消费者使用的旧版共享根目录 |
| `EPS_JOB_RESOURCES_DIR` | `<dataDir>/job-resources` | 作业级资源根目录：草稿树、不可变修订快照与删除归档；被 `.gitignore` 忽略，必须与 `EPS_DATA_DIR` 一起备份/部署 |
| `EPS_HOST` / `EPS_PORT` | `127.0.0.1` / `9434` | HTTP 监听地址与端口 |
| `EPS_WEB_DIST` | 自动探测 `apps/web/dist` | 构建好的 Web 控制台目录 |
| `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD` | `admin` / `admin123`（仅限本地） | 首次启动时的管理员；任何真实部署都应修改 |
| `EPS_COOKIE_SECURE` | 未设置 | 通过 HTTPS 提供服务时设为 `1` |
| `EPS_VERSION` | `1.0.0` | 上报的主机版本与插件兼容性判断基准 |
| `EPS_TIMEZONE` | `Asia/Shanghai` | 默认调度时区 |
| `EPS_GITHUB_TOKEN` | 未设置 | 用于读取私有 GitHub 插件仓库的只读令牌 |
| `EPS_GITHUB_API_BASE` | `https://api.github.com` | 兼容 GitHub 的 API 基址（测试 / 企业镜像） |
| `EPS_SCHEDULER_DISABLED` | 未设置 | 设为 `1` 后启动时不运行调度循环 |
| `EPS_SCHEDULER_TICK_MS` | `1000` | 调度器轮询间隔 |
| `EPS_PLUGIN_ACTIVATION_TIMEOUT_MS` | `10000` | 插件 fiber 激活超时时间 |
| `EPS_TRUST_PROXY` | 未设置 | 位于可信反向代理之后时设为 `1`（或可信代理列表），以便正确记录客户端 IP 并执行限流 |
| `EPS_PYTHON` | `python3`（Windows 上为 `python`） | `general.code` / `general.script` 节点默认使用的 Python 解释器 |
| `EPS_NODE` | 运行服务端的 Node.js 二进制文件 | JavaScript / TypeScript 代码与脚本默认使用的 Node.js 运行时 |
| `EPS_RUNTIME_ENVS` | 未设置 | 节点表单可选命名运行环境的 JSON 映射，例如 `{"python":{"生产环境":"/opt/app/venv/bin/python"},"node":{"Node 20":"/usr/local/bin/node20"}}` |
| `EPS_FEISHU_APP_ID` / `EPS_FEISHU_APP_SECRET` | 未设置 | 供外置飞书插件（`@epscheduler/plugin-feishu`，源码在独立仓库）安装后使用的飞书应用凭据 |
| `EPS_FEISHU_BASE_URL` | `https://open.feishu.cn` | 供外置飞书插件安装后使用的飞书/Lark 开放平台 API 基址 |
| `EPS_SECRET_<KEY>` | 未设置 | 供 `secret://<key>` 引用的密钥值（例如 `EPS_SECRET_WAREHOUSE_TOKEN`） |

节点的 `secret` 引用可写成 `secret://name`、`secret:name` 或纯 `name`。密钥值从内存或环境变量中解析，绝不持久化；不要把密钥写进节点输出、日志或导出的作业 YAML。

`general.code` 与 `general.script` 节点支持 Python、JavaScript 和 TypeScript。可以选择语言，并可选地指定已配置的运行环境（例如 Python 虚拟环境）；运行环境留空时使用 `EPS_PYTHON` / `EPS_NODE` 或平台默认值。TypeScript 通过 Node 24 内置的类型转换运行，因此不支持 `tsconfig` 路径别名与 JSX。选定的运行环境是一个可执行文件名或路径（不是带附加参数的 shell 命令）。

## API 与实时事件

完整的 HTTP 契约见 [docs/api-contract.md](docs/api-contract.zh-CN.md)。浏览器端认证使用 HttpOnly 会话 Cookie 加 CSRF 请求头，CLI 与智能体使用 Bearer 令牌。运行、节点、日志和插件的实时更新通过 `GET /api/events`（SSE）提供。最小内核提供健康检查、认证、插件目录与管理、扩展端点、系统信息/统计和事件；其余宿主路由由内置插件注册（assets 代码资源与个人文件管理、jobs 作业/修订/作业资源/复制/导入/导出/webhook、runs 运行/日志/重跑、backfill 批量运行路由、alerts 的 `/api/alerts*`、catalog 节点与运行时环境目录、admin 用户/审计；scheduler 与 settings 无宿主路由，plugins 仅元数据），内置插件停用后其路由返回 404。`/api/health`、`POST /api/auth/login` 与携带 token 的 webhook 是公开端点；其余所有 API 端点都要求已认证的会话。

## 仓库结构

| 路径 | 用途 |
|---|---|
| `packages/sdk` | 公共类型：领域契约、节点定义、插件清单 |
| `packages/core` | 最小内核、基础服务实现、插件管理器、HTTP API 与 `feature-shared`；单一内置清单仍在 `apps/server/src/builtin-manifest.ts`（`plugins`/`settings` 为无独立目录的 metadata-only 项） |
| `plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}` | 内置插件包（`@epscheduler/plugin-*`）：`general` 为默认的通用工作流节点包（13 个节点）；其余九个是私有内置实现（路由/功能组件/服务），不是可安装插件 bundle；服务端运行需要其构建后的 `dist` |
| `packages/plugin-tooling` | `@epscheduler/plugin-tooling`：插件清单/索引校验、tarball 安全打包与解压、作者测试辅助工具及 `eps-plugin-check`/`eps-plugin-pack` CLI |
| `examples` | 单包与多包插件仓库模板 |
| `apps/server` | 服务端组合根 |
| `apps/cli` | `eps` CLI 内核与 `src/commands` 下的内置 `jobs`/`runs`/`catalog`/`plugins` 命令模块 |
| `apps/web` | React + Vite 控制台壳（`src/pages`）、功能组件（`src/features/{job-editor,runs,plugins}`）、内置注册表/slot（`src/registry`）与外部 iframe/slot 宿主 |
| `tests` | 独立的黑盒、插件、迁移与 Playwright 测试 |
| `docs` | 架构、API 契约、插件规范、作业资源、迁移指南 |

外置插件源码不在本仓库中（例如兄弟目录 `EPScheduler_feishu` 仓库）；运行时安装副本位于 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`），被 `.gitignore` 忽略，不纳入版本控制。

## 测试

```bash
pnpm install
pnpm build                 # 构建工作区包与 apps/web/dist
pnpm typecheck
pnpm test                 # 包测试 + 独立黑盒测试套件
pnpm scan:public          # 发布卫生扫描（可通过环境变量提供可选的私有拒绝词清单）

# 浏览器端到端测试（在 tests/ 下安装自己的测试依赖）
cd tests && npm ci && npm run e2e
```

运行 `pnpm scan:public` 或在公开发布前执行带 `--history` 的扫描时，可以把 `EPS_DENYLIST_FILE`（位于本仓库之外）设为一个私有用语清单，每行一个词。私有迁移演练见 [docs/migration.md](docs/migration.zh-CN.md)，使用外部的私有输入。

## 贡献与安全

开发流程见 [CONTRIBUTING.md](CONTRIBUTING.zh-CN.md)，信任模型与漏洞报告流程见 [SECURITY.md](SECURITY.zh-CN.md)。

## 许可证

[MIT](LICENSE)
