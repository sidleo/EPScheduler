# 安全策略

[English](SECURITY.md) | 简体中文

## 信任模型

EPScheduler 插件在服务端进程内、以服务端账号的权限执行。安装插件等同于在宿主机上运行该仓库的代码。插件清单中列出的权限会展示给操作者以支持知情同意；它们**不会**由沙箱强制执行。

只从你信任的仓库安装插件。如需更强的隔离，请在专用操作系统账号或容器中运行 EPScheduler，并限制其文件系统、网络与凭据访问。

作业代码、脚本与命令在有界的子进程中运行。这保护了调度器事件循环并支持取消，但它不是针对不可信插件的沙箱。

通过宿主 SPI 注册的扩展 provider 同样以服务端账号的完全权限在宿主进程中运行、受完全信任：`SecretProvider` 在 `ctx.secrets` 中运行，可提供密钥值；`TriggerProvider` 在 `ctx.triggers` 中运行，可通过 `ctx.runner.startRun({triggerType: "plugin", ...})` 启动运行；`AlertProvider` 在 `ctx.alerts` 中运行，可提供并确认告警源。注册任何 provider 都等同于在宿主中运行受信任代码；对 provider 失败的容忍只是可靠性处理，不是沙箱。只应注册来自受信任插件的 provider。

节点的 `output` 与错误消息对授权用户可见且不会自动脱敏；日志会擦除解析后的 `secretRef` 字符串，运行参数/审计按 API 契约的说明掩码，但不得把凭据写入输出或错误。artifact 只来自节点输出中显式的 `output.artifacts` 数组；宿主原样存储、不校验 URL、不存文件，Web 控制台只渲染显式的 `http:`/`https:` URL。数据目录下没有 core artifact 存储。

Agent 访问令牌与登录会话同属凭据：服务端只在 `ai_tokens` 表中保存其 SHA-256 哈希（随所属用户删除而删除），明文仅由创建响应返回一次。令牌通过 `Authorization: Bearer` 以创建者身份认证，沿用其角色与作业可见性，无固定有效期；创建者可在顶栏用户头像旁的「Agent 接入」、Web 用户菜单或 `/api/auth/ai-tokens` 查看元数据并撤销。修改密码与退出登录不会自动撤销令牌；停用用户会吊销其全部 Agent 访问令牌。

Agent 访问令牌不能列出、创建或撤销 Agent 访问令牌；令牌管理要求登录会话，因此泄露的令牌无法再创建在撤销后仍然有效的新令牌。

公开的 Agent Skill 下载（`GET /api/agent/skill/manifest`、`GET /api/agent/skill/download`）只包含当前版本的 Skill 说明、API 参考与 CLI 包，不含凭据、用户数据或已安装插件清单。内置 CLI 把每个命名实例的服务地址与 Agent 令牌保存在 `~/.eps/config.json`（权限 0600；可用 `EPS_CONFIG_DIR` 改目录）。优先使用 `--token-stdin` 而不是 `--token`，不要把令牌写入 Skill 文件、作业配置、日志或仓库。弹窗提供的一次性接入提示词包含令牌，只应发给目标 Agent，不要长期保存或复用；每个实例的地址与令牌保持一一对应。

## 插件扩展

插件服务端代码在宿主进程内运行，安装后即受信任。外置插件源码不在本仓库中，而在独立仓库/目录（例如兄弟目录 `EPScheduler_feishu` 仓库）中维护；外置插件的运行时安装副本位于 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`，被 `.gitignore` 忽略，不入 Git）。所有已安装插件包都应按受信任的宿主代码对待。插件还可以贡献同源 Web 页面、slot、服务端 API 路由（`/api/ext/api/<pluginId>/*`）、CLI 命令（`/api/ext/cli/...`）以及由自身 Web 页面承载的设置分区。宿主认证每个请求、按路由声明的 capability 校验，并对 Cookie 认证的写请求要求 CSRF 头；Bearer 认证的写请求免 CSRF。插件 API 路由与 CLI 命令以插件的全部权限在宿主进程内执行。

服务端还提供十二个内置插件：general、nodes、assets、jobs、runs、backfill、alerts、scheduler、catalog、plugins、settings 与 admin。general 节点包由服务端直接加载；其余带组件的内置插件由插件管理器在进程内加载，plugins 与 settings 为 metadata-only 项（编译后的设置页归 settings 所有）。只有内置插件可以注册 `/api/*`（以及公共 `/webhook/*`）下的完整宿主路由；宿主按路由声明的 capability 与 CSRF 规则校验，显式声明为公开的 webhook 路由跳过认证。只读内置插件（general、nodes、plugins、settings）不可停用；可停用内置插件（assets、jobs、runs、backfill、alerts、scheduler、catalog、admin）可以启停，选择持久化在 `builtin_plugin_state`（migration v2）。停用会移除其宿主路由及其拥有的编译控制台页面，而内核与其他插件保持运行。`requires` 声明的依赖会阻止停用仍被依赖的插件（409 `plugin.required_by`）以及在缺少活动依赖时启用（409 `plugin.dependency_unavailable`），不会级联停用。

停用的内置插件释放其派生插件 id，使不同包名但相同派生 id 的外部插件可以替换它，接管扩展路由（`/api/ext/api/<id>/*`）、iframe 页面（`/ext/<id>/*`）与 CLI 命令。替换插件不会恢复内置宿主路由或编译控制台页面，并以与任何已安装插件相同的完全信任运行；活动外部替换插件存在时启用内置插件返回 409 `plugin.extension_id_conflict`，同名包仍被保留。请审慎评估替换，并只安装受信任的插件。

组件级启停是独立的、仅 admin 可用且带审计的可用性门控（`POST /api/plugins/components/enable|disable`），状态持久化在 `plugin_component_state`（migration v3；旧库中 v3 名称为 "account providers" 的行幂等改标签，旧表保留）。它不是沙箱：插件代码保持加载，其他组件继续运行。停用被活动插件启用组件依赖的组件会被 409 `plugin.component_required_by` 阻止；停用被任何已发布修订（全部历史，含已停用作业）或 `pending`/`running` 运行引用的 `node:*` 组件会被 409 `plugin.component_in_use` 阻止，且不终止运行；启用缺少依赖组件的组件会被 409 `plugin.component_dependency_unavailable` 阻止。插件级启停也会校验组件依赖（`plugin.required_by` 带 `componentDependents`；`plugin.dependency_unavailable` 带 `componentMissing` 并回滚失败启用）。`canDisable: false` 的组件（例如 `web:plugins`）保持启用。停用组件会立即使其路由、页面、CLI 命令与节点类型不可用，而父插件仍保持 active。migration v4 新增作业资源、migration v5 新增作业负责人与授权；组件门控本身仍使用 v3。依赖校验也会在 `install`、`install-bundle` 与 `install-upload` 的激活阶段、`rollback` 以及启动（`init`）执行：安装失败回滚为非活动 failed 记录（不暴露扩展页面/节点），回滚失败恢复上一活动版本（否则置为 failed），启动时缺少依赖的外部插件置为 failed/disabled，缺少依赖的内置组件在 `plugin_component_state` 中持久化为 disabled；owner 活跃时推断组件缓存以新集合（包括空集合）覆盖，升级/回滚不会残留被宣称为可用的旧组件。

插件 Web 页面从活动插件的 `web/` 目录提供，位于 `/api/ext/assets/<pluginId>/*`，并在 iframe 中渲染，沙箱属性包含 `allow-scripts allow-same-origin`（以及表单、弹窗与下载许可），不发送 referrer。它们以同源方式运行在已登录用户的会话中，可以用该用户的权限调用 `/api/ext/api/<pluginId>/*`。因此它们与插件服务端代码受到同等信任，并没有与宿主来源或用户会话隔离；只应安装受信任的插件。资源仅限活动插件的 `web/` 目录与 MIME 白名单，并执行严格路径检查，拒绝路径穿越与符号链接。

插件设置分区在设置页 iframe 中嵌入被引用的插件 Web 页面，遵循相同的沙箱与信任规则（插件代码与页面 UI 与插件服务端代码同等受信任）。宿主只列出分区并嵌入页面，UI 与持久化仍由插件负责。`GET /api/ext/settings` 对每个已认证角色可读（匿名 401），仅对活动插件中由已启用 Web 页面组件承载的分区暴露元数据；停用插件或该组件会立即隐藏分区。设置页（`/settings`）属于始终启用、不可停用的内置 `settings` 插件（`web:settings`），对所有已认证角色可用且独立于 `admin`；停用 `admin` 只移除其 `/api/users*` 与 `/api/system/audits` API，设置页保持可用。admin 看到内置系统分区与插件设置分区，非 admin 只看到插件设置分区且不发起管理 API 调用。从主导航隐藏被设置分区引用的外部插件页面只是界面便利，不是访问控制边界：对应插件活动期间，直接访问 `/ext/<pluginId>/<pageId>` 与 iframe 页面仍可达；设置请求失败或设置页不可用时导航 fail-open。此整合不新增数据库、密钥或账号迁移。

插件 slot 通过 `ctx.extensions.registerSlot` 贡献，并由 `GET /api/ext/slots` 仅针对活动 owner 列出。带 `pageId` 的 slot 由被引用的插件 Web 页面在同源沙箱 iframe 中渲染，遵循与其他插件页面相同的信任规则；没有页面的 slot 不会挂载。页面与 slot 的 `roles` 白名单是严格的：空数组允许所有已认证角色，非空数组排除其他所有人，admin 不豁免。slot 在 owner 停用、移除或清理，被引用页面注销，或其 disposer 运行时消失；页面/组件/角色门控会将其从列表与挂载中隐藏。

个人代码资产提供按用户的 API/运行时作用域，不是针对受信任插件或服务端代码的沙箱：拥有服务器文件系统权限的插件仍可读取服务进程可读的任何内容。资产根目录在 `users/<userId>/` 下维护个人目录；逻辑路径（`jobs/...`、`scripts/...`、`files/...`）绝不暴露此前缀。所有代码资产端点（`GET`/`PUT`/`DELETE /api/assets/code`、`GET /api/assets/code/files`）都要求已认证会话并具备 `read` 权限，且只操作调用者自己的作用域：任何角色都可管理自己的文件，匿名 401，Cookie PUT/DELETE 需要 CSRF，跨用户访问只在调用者作用域内解析并返回 404/无数据或冲突，不泄漏也不修改其他用户的文件（管理员也一样，无管理员绕过）。所有路由受 `api:assets` 门控（停用或 assets 插件停用时 404），没有独立上传端点：Web 上传复用 PUT，执行路径/扩展名/UTF-8/无 NUL/512 KiB 校验，使用个人目标（节点面板为 `jobs/`/`scripts/`，文件管理为 `files/`），同名覆盖确认发送现有 SHA-256，服务端保留乐观冲突保护。`GET /api/assets/code/files` 只返回元数据（`path`、`bytes`、`modifiedAt`；绝不返回 content 或 SHA-256），只列出调用者自己的文件，跳过符号链接/非普通/不安全/不可读条目，限制 `maxFiles=2000`/`maxDepth=12`。成功 PUT 审计 `asset.write`；成功 DELETE（204）审计 `asset.delete`（target 为逻辑路径、details `{path}`）；失败不审计，内容绝不进入审计记录或日志。现有审计脱敏规则与作业编辑 RBAC 保持不变。文件管理页（`/files`，`web:files` 组件 requires `api:assets`，所有已认证角色）有两个作用域：**作业资源**（作业级资源，接受任意安全 UTF-8 文本文件；写操作需要 `edit`、会审计，并对无 edit 权限的角色隐藏，服务端仍拒绝未授权写入）与**我的共享**（个人文件；任何角色都可上传/固定路径编辑/删除自己的文件，删除提示使用该文件的作业下次运行可能失败而历史运行不受影响）。作业资源写入遵循作业 `edit` 能力及下文作业资源规则，而非个人所有权。作业编辑器中的只读角色只看到当前文件且无操作；文件管理权限不授予作业编辑权限。停用 `web:files`、`api:assets` 或 assets 插件会隐藏 `nav-files`，相关 API 返回 404。

作业负责人与访问控制（migration v5）新增真实账号负责人（`jobs.owner_user_id`）与显式
`job_authorizations` 记录。v5 的 `ALTER TABLE jobs ADD COLUMN owner_user_id` 与一次性旧负责人
回填在同一事务中执行。对非管理员，作业列表及所有作业相关读取面——修订、作业资源与归档、运行/日志/事件、
批量运行、告警以及 `/api/system/stats` 中的作业/运行计数——只包含存在有效负责人账号且调用者负责或被授权的
作业；不可见作业在直接访问时返回 404。可见性要求存在有效负责人账号：无负责人（旧负责人文本未匹配到用户名，
或负责人账号已被删除）的作业仅管理员可见/可操作，其他用户的授权行保留但在无负责人期间不生效，重新指定
有效负责人后恢复生效。管理员仍可能出现在授权名单中，但不影响其实际权限。可见性不授予能力：编辑与作业变更
仍需 `edit`，手动运行/停止/重试/重跑/补数仍需 `run`；授权不提升角色。只有当前负责人或管理员可以通过
`PUT /api/jobs/:code/access` 修改负责人或授权名单（负责人即使角色不含编辑/运行能力也可管理访问权限；
管理员不受作业检查限制）。作业访问管理与其他作业写操作在每作业 FIFO 锁内复核可见性/负责人，因此并发转让
或授权撤销之后排队的请求会被拒绝；访问权限变更不重算排期。删除用户会在删除用户的同一事务中清空其拥有作业
的 `owner_user_id` 并删除其本人的授权记录（其他用户的授权保留，无负责人期间不生效）。调度器、webhook 与
钩子触发不检查作业 ACL，因此负责人停用或删除后自动运行照常执行。非管理员确认告警要求该 key 存在于当前
可见的 active/history feed 中；隐藏 key 与未知 key 均返回 404 `alert_not_found`（管理员的未知 key 保持
既有行为）。`/api/events` 的每条事件都会重新认证会话并重新读取当前角色，因此停用、删除、会话失效或降权
会立即作用于已建立的事件流；不可见作业的事件会被丢弃。归档清单保存负责人/授权名单，恢复时为仍存在的账号
保留。只有真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退按旧自由文本负责人匹配；
现代归档的 `owner_user_id` 为 null 或账号已删除时恢复为无负责人，恢复的授权在无负责人期间不生效。与个人
资产作用域类似，这是 API/运行时访问控制，不是针对受信任插件或服务端代码的沙箱。

作业资源（`job://`、`EPS_JOB_RESOURCES_DIR`，默认 `<dataDir>/job-resources`）是受信任数据而非沙箱。作业资源路由要求已认证会话及作业 `read`/`edit` 能力（admin 绕过负责人/授权检查，但仍使用作业作用域路由）；GET 使用 `read`，资源变更、复制、迁移与归档恢复使用 `edit`；export 保持 `run`，import 使用 `edit`。路径须为安全相对 POSIX 路径（禁止绝对路径/盘符/`..`/反斜杠/控制字符/不安全 Windows 名称；最多 12 段、240 字符）；拒绝符号链接穿越与文件/目录冲突；内容为严格 UTF-8 文本且无 NUL，单文件 512 KiB、每作业 2,000 文件、总计 32 MiB。草稿编辑、发布、回滚、删除、复制、迁移与导入由每作业异步互斥锁串行化；publish 在锁内重读草稿并原子写入修订/资源行，删除失败快照/暂存。已发布快照对节点只读：`general.file_write` 以 `job_resource_read_only` 拒绝 `job://`，正式运行遇到已引用快照缺失/损坏返回 409 `job_resource_missing`，绝不回退草稿或个人文件。删除在移除 DB 行前归档草稿/修订资源（失败回滚）；恢复的作业停用、没有 webhook token，并拒绝已有 code。审计动作（`job.resource.create/update/delete/migrate`、`job.copy`、`job.resource.archive/restore`，以及 publish/rollback 摘要）含路径、哈希与数量，绝不含内容。不要把密钥存进作业资源；`EPS_JOB_RESOURCES_DIR` 必须与 `EPS_DATA_DIR` 一起备份（它被 `.gitignore` 忽略）。

执行身份使用可选 `NodeExecutionContext.userAssets`：测试运行与重试使用发起用户，正式运行与重试（手动、调度器、webhook、retry-failed）使用最新已发布修订的发布者（`created_by`），与触发者无关；钩子使用同一身份。`general.code` 与 `general.script` 的个人路径通过 `ctx.userAssets ?? ctx.assets` 解析，提供 `userAssets` 但文件缺失或作用域不可用时绝不回退到共享/旧根目录；`job://` 引用使用运行的只读 `jobAssets` 解析器（测试草稿、正式修订快照），缺失作业上下文返回 `job_asset_unavailable`。已删除或无效的发布者/身份会得到不可用作用域：resolve/read/write/delete 抛出 403 `asset_owner_unavailable`，列表为空，执行安全失败。测试运行看不到其他用户的文件。其他节点（例如使用相对 `cwd` 的 `general.command`）与旧版 `ctx.assets` 使用者继续使用共享旧基础根目录；仅 code/script 个人资产与代码资产 API 被隔离。

旧资源迁移在启动时、管理员种子创建之后执行一次，使用文件系统标记 `.legacy-assets-migrated-v1`（这一旧文件复制步骤本身不新增数据库迁移；migration v4 用于作业资源，migration v5 用于作业负责人与授权）。它把基础根目录下所有普通安全的旧文件（排除顶层 `users/`、标记文件、残留 `.eps-asset-write-*.tmp`、符号链接、非普通、不安全或不可读条目）保留相对路径复制（绝不移动或覆盖）到现有用户的个人根——当前角色为 `admin` 或 `editor` 的用户，以及 `job_revisions.created_by` 中出现的现有用户。已存在文件跳过；即使部分失败仍写入标记，后续启动不会重复复制或复活已删除副本。旧文件保留在磁盘上，但个人 API 绝不从基础根目录提供；启动时记录汇总日志。

内置控制台页面（jobs（含 job-editor）、runs、backfill、alerts、catalog、assets/files、plugins 与 settings）编译在 Web 应用中，属于受信任的宿主代码；admin 没有编译页面或 `web:system` 组件，仅暴露 `/api/users*` 与 `/api/system/audits`。`GET /api/plugins` 对每个已认证角色可读，返回包含 `source`、`error`、权限、`requires`、节点信息与 `components`（id、label、`requires` 与状态）的插件元数据：不要把密钥或敏感配置写入插件元数据、组件/设置 label、Schema `x-help` 提示或错误文本，并且只在受控部署中安装受信任的插件。Schema 的 `description` 是技术 API 文档，Web 表单不渲染它。

实现账号或凭据功能的插件自行负责其存储、加密密钥、备份及任何环境配置；核心不存储账号，当前迁移（v1–v5）不创建账号表。

## 凭据

- 切勿提交 `.env`、token、密码、私钥、服务账号文件或真实客户数据。
- GitHub 安装凭据从 `EPS_GITHUB_TOKEN` 或 git credential helper 读取，绝不存储在作业定义、插件记录或审计日志中。
- 凭据通过引用传递给节点。审计记录会对名称表明是密钥的键进行脱敏。
- 密钥引用按顺序从内存覆盖（`ctx.secrets.set`）、按注册顺序的已注册 `SecretProvider`、再是 `EPS_SECRET_*` 环境变量解析；抛错的 provider 被跳过，后续 provider/环境变量仍可解析。`SecretProvider` 是受信任的宿主进程代码。解析后的值绝不持久化；读取面与日志按文档掩码，而节点 `output` 与错误消息不会自动脱敏。

## 发布检查

公开发布前：

- 运行完整测试套件与独立测试套件；
- 扫描工作树与完整 git 历史，排查凭据与私有业务数据；
- 用干净的 clone 验证发布产物；
- 审查对插件安装器、认证、CSRF、文件解压、子进程处理、provider SPI 与扩展 slot/角色门控的改动。

## 报告漏洞

请通过仓库上 GitHub 的私有漏洞报告（private vulnerability reporting）私下向维护者报告漏洞，而不是提交公开 issue。报告请包含受影响的版本、复现步骤与影响。不要包含有效的凭据或生产数据；任何已泄露的密钥请立即轮换。
