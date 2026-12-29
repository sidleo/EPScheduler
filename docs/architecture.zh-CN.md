# EPScheduler v1 架构

[English](architecture.md) | 简体中文

本文档是基于 Cordis 重写的实现基线。

## 运行时

- Node.js 24，TypeScript 严格模式，ESM。
- 上游 `cordis` 精确锁定到 `4.0.0-rc.16`。不要依赖
  `@deepseek-ai/cordis`。
- 每项能力都是一个 Cordis 插件。插件可以通过
  `ctx.provide(name, value)` 提供服务，也可以通过 `inject` 与
  `ctx.<name>` 使用其他服务。每个注册项都必须在其 fiber 卸载时被释放
  （`ctx.effect` 或从 `apply` 返回的 disposer）。
- 只有 `apps/server` 是组装根。核心服务、API 路由、
  内置宿主路由、插件管理与节点包都使用与已安装插件相同的插件契约。
  它加载最小内核插件，并注册内置功能插件。

## 核心服务

内核只保留启动、认证、审计、扩展与管理插件所需的服务。业务服务由内置插件包暴露并接线，基础实现仍在 `@epscheduler/core`（`admin` 与 `scheduler` 整迁到 `plugins/admin` 与 `plugins/scheduler`）。

| 服务 | 归属 | 职责 |
|---|---|---|
| `ctx.db` | 内核 | SQLite 连接、事务辅助与迁移（v1 初始模式、v2 内置插件状态、v3 组件状态、v4 作业资源、v5 作业负责人与授权） |
| `ctx.events` | 内核 | `GET /api/events` 上面向运行、节点、日志与插件更新的服务端事件（SSE）扇出 |
| `ctx.audit` | 内核 | 带密钥脱敏的仅追加审计记录 |
| `ctx.auth` | 内核 | 用户、会话、Agent 访问令牌、口令哈希、RBAC 与 CSRF 校验；`/api/auth/*` |
| `ctx.extensions` | 内核 | 扩展 Web 页面（角色白名单）、slot、设置分区、`/api/ext/api` 路由、CLI 命令与内置宿主路由的内存态注册表，受组件状态、页面组件状态与角色白名单门控 |
| `ctx.plugins` | 内核 | 内置插件注册/组件生命周期、组件级启停状态，以及外部插件包发现、安装、激活、回滚与健康状态 |
| `ctx.api` | 内核 | Fastify HTTP 服务器、内核/扩展路由、动态宿主路由分发、静态 Web 托管与 SPA 回退 |
| `ctx.nodes` | `@epscheduler/plugin-nodes`（内置 nodes） | 节点类型注册表；插件在此注册节点定义；停用的节点组件会被隐藏 |
| `ctx.assets` | `@epscheduler/plugin-assets`（内置 assets） | `EPS_ASSETS_DIR` 下的旧版共享资产作用域，以及用于代码/脚本编辑、文件管理与运行时执行的按用户个人作用域（`users/<userId>/`） |
| `ctx.graph` | `@epscheduler/plugin-jobs`（内置 jobs） | 图归一化、作业变量/引用分析及校验（含 secretRef 规则） |
| `ctx.jobs` | `@epscheduler/plugin-jobs`（内置 jobs） | 作业、草稿、不可变修订、发布与版本钉住 |
| `ctx.jobResources` | `@epscheduler/plugin-jobs`（内置 jobs；核心 `eps-job-resources` 插件） | 作业级资源草稿、不可变修订快照、归档、只读 `JobAssetsService` 解析器与每作业异步互斥锁（见 [job-resources.zh-CN.md](job-resources.zh-CN.md)） |
| `ctx.secrets` | 内核（根引导） | `SecretsService`：内存覆盖（`set`/`delete`）> 按注册顺序的 `SecretProvider` > `EPS_SECRET_*` 环境变量；provider 抛错被跳过，重复 id 返回 409 `secret_provider_conflict`。节点/钩子只收到冻结只读 `SecretReader`（`get`/`has`/`require`）；值永不进入存储、日志或审计 |
| `ctx.triggers` | 内核（根引导） | Trigger provider 注册表（`TriggerProvider` SPI：`registerProvider`/`list`）；挂载时启动，已启动时注册的 provider 立即启动，关闭/disposer 时按注册逆序停止活动 provider 并容忍失败；重复 id 返回 409 `trigger_provider_conflict`；provider 通过 `ctx.runner.startRun` 以 `triggerType: "plugin"` 启动运行 |
| `ctx.process` | 内核（根引导） | 有界子进程执行与进程树终止；由组合根加载，独立于可停用的 runs 插件 |
| `ctx.runner` | `@epscheduler/plugin-runs`（内置 runs） | DAG 执行、重试、按节点/下游重跑（triggerType `rerun`、来源记录、保守旧节点复用）、超时、取消、钩子、资源闸门与优雅关闭（503 `runner_shutdown`） |
| `ctx.backfill` | `@epscheduler/plugin-backfill`（内置 backfill） | 批量运行管理器：计划、串行执行、cancel/cancelAll/dispose、AbortSignal、SQLite 持久化（`backfill_records`/`backfill_items`）、重启恢复与最近 50 条内存视图 |
| `ctx.scheduler` | `@epscheduler/plugin-scheduler`（内置 scheduler） | 持久化的数据库支撑 cron/interval/date 调度；scheduler 插件启用时自启动、禁用再启用后自动恢复 tick、fiber 释放时停止；服务启动 `start()` 幂等 |
| `ctx.alerts` | `@epscheduler/plugin-alerts`（内置 alerts） | provider 注册表、聚合读取/新鲜度（`lastTickAt`/`stale`/`sources`）与确认路由；默认 `watchdogFile` provider；`ctx.alerts.registerProvider()` SPI |

本表中的「归属」表示在运行时暴露或接线该服务的内核或内置插件包，不代表基础实现已移出 `@epscheduler/core`。nodes、assets、graph、jobs、runs、backfill、alerts 的基础实现仍在 `packages/core/src`；`admin` 与 `scheduler` 是整迁例外，位于 `plugins/admin` 与 `plugins/scheduler`。

实现可以把这些服务拆分到多个文件或包中，但上述名称是公共接缝（public seam）。
内核路由为 `GET /api/health`、`GET /api/agent/skill/manifest`、`GET /api/agent/skill/download`、`/api/auth/*`、`/api/plugins*`、`/api/ext/*`、
`/api/system/info`、`/api/system/stats` 与 `/api/events`。其余 API 路由都是由内置插件
注册的宿主路由（`/api/users*` 与 `/api/system/audits` 属于 admin；作业、修订、运行、
节点目录、资产与 webhook 分属 jobs、runs、catalog、assets；`/api/jobs/:code/backfill*` 与
`/api/backfills*` 属于 backfill；`/api/alerts*` 属于 alerts；scheduler 与 settings 无路由，
plugins 仅元数据）。单一内置清单位于 `apps/server/src/builtin-manifest.ts`。当前仓库只包含 EPScheduler 自身源码与
`plugins/*` 下的内置插件包：`plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`。
`plugins/general` 是默认加载的通用节点包（13 个节点），
`plugins/{nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`
是供 `apps/server` 导入的私有内置实现包（`@epscheduler/plugin-*` 包名不变）。
`plugins` 与 `settings` 仍是无独立包目录的 metadata-only 内置项。内置清单定义十一个条目；
`general` 在启动时动态加载并追加为第十二个内置插件，因此共十二个内置插件。`plugins/` 根下
只有这些内置插件包，没有 `plugins/builtin/` 或 `plugins/external/` 子层。外置插件不在本仓库：
其源码在独立仓库/目录（例如兄弟目录 `EPScheduler_feishu` 仓库）中
维护，运行时安装副本位于 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`，被 `.gitignore`
忽略，不入 Git）。`@epscheduler/core` 只保留基础服务实现与 `feature-shared`；
`plugins/admin` 拥有 admin 插件代码，`plugins/scheduler` 拥有 scheduler 插件（含 Scheduler
类）。`pnpm-workspace.yaml` 包含 `plugins/*`。`packages/` 只剩 `core`、`sdk` 与
`plugin-tooling`（`@epscheduler/plugin-tooling`，原 `plugin-kit`；CLI 命令
`eps-plugin-check`/`eps-plugin-pack` 不变，外部插件开发应改用新名称）。
`discoverPluginPackages` 扫描根 package 与 `plugins/*`，同时保留旧 `packages/*` 扫描兼容。
内置实现包不是可安装的插件 bundle，也不允许外部接管内置宿主路由或编译页面。插件管理器把
清单元数据/配置接到各组件。`apps/server` 构建（`build:deps`）会构建 `plugin-tooling`、
`plugins/general` 与九个内置实现包（nodes、assets、jobs、runs、backfill、alerts、scheduler、
catalog、admin）；部署时必须把构建后的 `@epscheduler/plugin-*` 各包 `dist` 按包名复制到
`node_modules`，并与 server/core/sdk 产物一起携带；源码目录在 `plugins/*`（已淘汰的
`packages/plugin-*` 路径不存在）。

### 作业负责人与访问控制

作业归属真实用户账号（`jobs.owner_user_id`），并可在 `job_authorizations`
（`job_code`、`user_id`、`granted_by`、`created_at`）中保存显式授权名单。
`JobSummary` 暴露 `owner`/`ownerUserId`，`JobDetail` 暴露 `authorizations`；
`JobDraft` 不再包含负责人字段。创建、复制与导入把操作者设为负责人；存量作业
按旧自由文本 `draft_json.owner` 与用户名精确匹配回填一次（migration v5 的
`ALTER TABLE` 与一次性回填在同一事务），未匹配的作业保持无负责人（仅管理员可操作），
直到管理员指定。可见性要求存在有效负责人账号：无负责人作业仅管理员可见/可操作，其他
用户的授权行保留但在无负责人期间不生效，重新指定有效负责人后恢复生效。管理员仍可
出现在授权名单中，但不影响其实际权限。

访问控制分层生效：宿主路由保留全局 `read`/`run`/`edit` 能力校验，作业相关处理器
再校验调用者是否为管理员或负责人/被授权人。不可见作业返回 404，并从
`GET /api/jobs`、`/api/runs`、`/api/backfills`、`/api/alerts`、
`/api/jobs/resource-archives`、`/api/events` 以及 `/api/system/stats` 的作业/运行
计数中过滤；运行、批量运行、告警插件路由、内核事件流与统计、资源归档均使用同一
可见性判断；事件流在每条事件上重新认证并读取最新角色。只有负责人或管理员可以通过
`PUT /api/jobs/:code/access` 修改负责人/授权名单；该路由以 `read` 能力注册并由处理器
校验负责人/管理员，因此角色不含编辑/运行能力的负责人仍可管理访问权限，而实际的作业
编辑与运行仍要求对应角色能力。访问权限管理与其他作业写操作在每作业 FIFO 锁内复核
可见性/负责人，因此排队请求不会越过并发发生的负责人转让或授权撤销；访问权限变更
不重算排期。用户停用后负责人/授权记录保留但无法登录；删除用户会在删除用户的同一
事务中清空其拥有作业的 `owner_user_id` 并删除其本人的授权记录，其他用户的授权保留
（无负责人期间不生效）。调度器、webhook 与钩子等自动触发不检查作业 ACL，因此负责人
不可用也不会停止自动运行。归档清单保存负责人与授权名单，恢复时为仍存在的账号重建
这些记录；只有真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退
按旧自由文本负责人匹配，现代归档的 `owner_user_id` 为 null 或账号已删除时恢复为无
负责人，恢复的授权在无负责人期间不生效。

### 作业变量、secretRef 与掩码

`JobDraft.variableDefs?: JobVariableDef[]` 声明作业级变量（`key`、`type`
`string|number|boolean|json`，可选 `required`、`secret`、`description` 与 `secretRef`）；
普通变量的值仍保存在 `defaultParams` 与运行时参数中，声明可不设默认值。`normalizeForComparison`
把缺失的 `variableDefs` 归一化为 `[]`，旧草稿/修订不变 dirty；字段保存在现有草稿/修订
JSON 与 YAML 导出中（无数据库迁移）。`Graph.validate` 校验定义结构、key 格式、重复、
保留名（内置变量、`params`/`run`/`_eps`、节点键）、类型、布尔/字符串元数据、普通默认值
严格类型与 secretRef 规则，报告 `invalid_variable_*`、`duplicate_variable_key`、
`reserved_variable_key`、`missing_variable_secret_ref` 与
`secret_variable_default_not_allowed`；发布时以 422 `validation_failed` 拒绝。已声明 key
即使没有默认值也算已定义，可被 `${params.key}` / `${key}` 引用；未声明引用仍为
`unknown_variable`。

`secretRef` 是真实凭据路径：非空、无空白/控制字符，隐含 `secret: true`，仅支持 `string`
类型，`secret: true` 时必须提供，且禁止在 `defaultParams` 中出现明文值。`prepareRunParams`
（startRun、retryFailed、rerunFromNode 共用）对 secretRef key 的明文默认值/覆盖返回
`override_not_allowed`，忽略旧运行持久化标记，并通过 `ctx.secrets.require(ref)` 解析
实际值（失败为 `secret_unavailable`）。`runs.params_json` 只保存 `secret://<ref>` 标记；
执行、钩子与模板在内存中解析实际字符串。失败返回 422 `variable_validation_failed`，
`details.variables` 为 `[{key, reason: "missing" | "invalid_type" |
"override_not_allowed" | "secret_unavailable"}]`，且在创建运行/审计之前拒绝。

读取面把敏感变量（`secret: true` 或 `secretRef`）的存在值掩码为 `'***'`：
`RunDetail`/`getRun` params、`run.updated` SSE params、节点日志文本（`getNodeLog` 与
log SSE 行擦除解析后的密钥字符串，长值优先）、`run.start` 审计 params，以及 API 返回的
批量运行记录。草稿、修订与 YAML 只包含 `secretRef` 定义，不包含来自密钥存储的值。
限制：普通非敏感 `defaultParams` 在草稿/修订/YAML/`GET /api/jobs` 中仍为明文；节点
`output` 不会自动掩码——不要把真实凭据放入明文默认值或输出。

### 密钥、触发器与扩展 slot

`SecretReader` 只暴露基于规范化名称（`secret://name`、`secret:name`、裸 `name`）的
`get`/`has`/`require`，是节点/钩子执行上下文中注入的唯一门面。宿主/插件侧 `ctx.secrets`
（`SecretsService extends SecretReader`）额外提供 `set`/`delete`、`registerProvider({id,
label?, get})` 与 `listProviders()`。解析顺序为内存覆盖 > 按注册顺序的 provider > 环境变量
`EPS_SECRET_<NORMALIZED_NAME>`；provider 返回字符串即命中，返回 `undefined` 继续，抛错被
容忍/跳过。非法 provider 定义返回 400 `invalid_request`，重复 id 返回 409
`secret_provider_conflict`；disposer 幂等。解析后的值绝不持久化、记录日志或审计，并在读取面
保持掩码。

`ctx.triggers` 是根服务（`triggersPlugin`，不是可停用内置插件）。`TriggerProvider` 为
`{id, label?, description?, start?, stop?}`；非法定义返回 400 `invalid_request`，重复 id
返回 409 `trigger_provider_conflict`。注册返回幂等 disposer（停止并移除 provider）；
`list()` 按注册顺序返回 `{id, label?, description?}`。provider 在服务挂载时启动、服务已
启动时注册立即启动、关闭时按注册逆序停止（失败记录/容忍；应用关闭调用 `triggers.stop()`）。
provider 通过 `ctx.runner.startRun({triggerType: "plugin", ...})` 创建运行；没有 HTTP
trigger-provider 端点。`GET /api/runs?triggerType=plugin` 与
`ctx.runner.listRuns({triggerType: "plugin"})` 均支持。

`ctx.extensions.registerSlot(owner, {id, slot, title?, pageId?, roles?, description?})`
注册三种内存 slot：`run.detail.actions`、`run.artifact.renderer` 与
`job.settings.sections`。`GET /api/ext/slots` 返回按角色门控的 `PluginSlotInfo`（匿名 401，
四种角色 `read`），按 kind 再按 display/plugin/id 排序；owner 非活动、引用页面/组件缺失或
停用、页面或 slot 的角色白名单排除调用者时不返回（admin 不绕过）。`GET /api/ext/ui`（及
等价别名 `GET /api/ext/pages`）同样按角色白名单与已启用页面组件过滤外部页面。非法贡献返回
422 `plugin.extension_invalid`，重复 slot id 返回 409 `plugin.extension_conflict`；slot
随 owner 清理、引用页面注销或 disposer 移除。外部 slot 在同源沙箱 iframe 中渲染，URL 为
`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`；宿主加载后发送
`eps:slot:context`，仅接受同源且来自该 iframe 的 `eps:slot:action`，支持
`rerun-node`、`open-url`（http/https）与 `navigate`（安全站内路径）。Web 宿主在运行详情页
挂载 `run.detail.actions` 与 `run.artifact.renderer`（内置 React 贡献
`node-rerun-actions`/`artifact-card` 共享同一 kind）；`job.settings.sections` 已校验、
列出、角色门控并定义协议，但宿主尚无挂载点。精确协议与校验见
[plugin-spec.md](plugin-spec.zh-CN.md#扩展-slot-与角色)。

## 内置插件

组装根从单一清单 `apps/server/src/builtin-manifest.ts` 通过
`ctx.plugins.registerBuiltin(input)` 在内存中注册 11 个内置插件：`input` 为
`{name, version, displayName, description, permissions, nodes, canDisable?, component?, config?, order?, requires?, components?}`；动态加载的 `general` 节点包追加为第 12 个内置插件。
带 `component` 的内置插件由插件管理器在子 fiber 中应用
（`config` 与 `{epsPlugin}` 运行时信息合并，`builtin: true`）：在 `init()`/`enable()`
时加载，在 `disable()` 或失败时释放，并清除其全部注册项与 id 认领。`order`（默认 1000）
控制列表顺序，相同时按注册顺序。内置插件不写入 `plugins`/`plugin_versions` 表；
`canDisable: true` 内置插件的启停状态保存在 `builtin_plugin_state`（migration v2），
重启后恢复，无记录表示启用，`canDisable: false` 的内置插件忽略已存状态。
`PluginInfo` 共 17 个字段；Web 插件列表的分组是固定界面呈现（单一内置折叠组与扁平的
第三方列表），不是插件元数据。
`canDisable: false` 的内置插件（general、nodes、plugins、settings）对
enable/disable/rollback/remove 返回 409 `plugin.builtin_readonly`；`canDisable: true`
（assets、jobs、runs、backfill、alerts、scheduler、catalog、admin）允许 enable/disable，
但 rollback/remove 仍返回 409 `plugin.builtin_readonly`。设置壳独立于 admin：
`@epscheduler/plugin-settings` 提供 `web:settings`，admin 只保留 `api:users`/`api:audits`。

依赖通过 `requires` 声明派生插件 id。缺少活动依赖时启用返回 409
`plugin.dependency_unavailable`，details 为 `{name, requires, missing}`；仍被活动内置或
外部插件依赖时停用返回 409 `plugin.required_by`，details 为 `{name, id, dependents}`，
绝不级联。例如停用 assets 前需按 scheduler → runs → jobs 的顺序停用依赖方，启用时反向
执行。外部包可在 manifest 声明 `epscheduler.requires`；这些 id 通过 `PluginInfo.requires`
暴露（默认 `[]`），活动的外部依赖方也会阻止停用目标插件。

内置插件可通过 `components: [{id, type, label, canDisable?, requires?}]` 声明静态组件元数据（例如编译
进控制台的 Web 页面）。`PluginInfo.components` 合并这些声明、节点目录产生的
`node:<code>` 条目与推断的扩展贡献，按 `node` → `web` → `api` → `cli` 再按 id 升序排序，
每个组件带有排序后的 `requires` 列表。依赖合并显式声明/扩展 `componentRequires` 与默认
规则：同插件存在 `api:<suffix>` 时 `web:<suffix>` 依赖它，`node:*` 依赖同插件的全部
`api:*` 组件；API/CLI 默认 `[]`。
组件启停状态单独持久化到 `plugin_component_state`（migration v3；无记录表示启用，只有
`canDisable: true` 的组件写状态，`canDisable: false` 的组件保持启用并忽略已存状态）。
父插件停用保留组件记录，重新启用或重启后重新应用已保存状态；切换组件绝不卸载父插件；
推断的扩展组件在 owner 活跃（外部或内置 fiber 已加载）时以实时注册刷新，新集合（包括
空集合）覆盖缓存，升级/回滚不会残留幽灵组件；非活跃 owner 保留最近缓存。migration v4 新增作业资源表/列，migration v5 新增作业负责人与授权表/列；组件门控本身仍使用 v3。
默认静态 Web 组件为 assets `web:files`（「文件管理」）、jobs `web:jobs`/`web:job-editor`、
runs `web:runs`/`web:run-detail`、backfill `web:batch-runs`/`api:backfill`、alerts
`web:alerts`/`api:alerts`、catalog `web:catalog`、plugins `web:plugins`（`canDisable: false`）
与 settings `web:settings`（`canDisable: false`）；API 组件分组为 `api:assets`、`api:jobs`、
`api:transfer`、`api:webhooks`、`api:runs`、`api:backfill`、`api:alerts`、`api:catalog`、
`api:users` 与 `api:audits`。admin 无 `web:system` 组件。内置依赖矩阵：assets `web:files` →
`['api:assets']`；jobs `web:jobs` → `['api:jobs']`、`web:job-editor` → `['api:assets', 'api:catalog', 'api:jobs']`；
runs `web:runs`/`web:run-detail` → `['api:runs']`；backfill `web:batch-runs` →
`['api:backfill']` 且插件 `requires: ['jobs', 'runs']`；alerts `web:alerts` → `['api:alerts']`；
catalog `web:catalog` → `['api:catalog']`；API 组、assets `api:assets`、plugins `web:plugins`、
settings `web:settings` 与 general 的 13 个 `node:*` 均为 `[]`。启停 API 与错误码见
[api-contract.md](api-contract.zh-CN.md#插件组件)。

停用的内置插件释放其派生插件 id，因此不同包名但相同派生 id 的外部包（例如
`@acme/plugin-jobs` → `jobs`）只能在扩展面上接替它。替换插件与停用的内置插件同时出现在
列表中，状态跨重启保持；它接管 `/api/ext/api/<id>/*`、`/ext/<id>/*` 页面与 `eps ext` 命令，
但绝不能接管内置宿主路由（`/api/jobs*`、`/api/runs*` 等）或编译进控制台的页面；
“可停用/扩展面可替换”不等于内置插件整体可替换。内置插件启用时安装同 id 外部包返回 409
`plugin.extension_id_conflict`，并保留可移除的 failed 记录；活动外部插件占用该 id 时
启用内置插件同样返回 409 `plugin.extension_id_conflict`，details 为
`{name, id, owner}`。安装与内置插件同包名的外部包仍返回 409
`plugin.builtin_name_reserved`。

默认内置插件：

- `@epscheduler/plugin-general`（id `general`，显示名「通用节点」，order 0，
  `canDisable: false`）— 13 个 `general.*` 节点的元数据；服务端直接加载其组件并保持活跃。
- `@epscheduler/plugin-nodes`（id `nodes`，显示名「节点注册表」，order 10，
  `canDisable: false`，`requires: []`）— `nodesPlugin` 组件，提供 `ctx.nodes`。
- `@epscheduler/plugin-assets`（id `assets`，显示名「代码资源」，order 20，
  `canDisable: true`，`requires: []`）— `assetsFeaturePlugin` 组件；提供 `ctx.assets`
  与按用户的 `/api/assets/code`（`GET`/`PUT`/`DELETE`）、`/api/assets/code/files`（`GET`）
  路由，并声明 `web:files`（文件管理，requires `api:assets`）。
- `@epscheduler/plugin-jobs`（id `jobs`，显示名「作业管理」，order 30，
  `canDisable: true`，`requires: ['nodes', 'assets']`）— `jobsFeaturePlugin` 组件；
  提供 `ctx.graph`、`ctx.jobs` 与 `ctx.jobResources`，注册作业、修订、作业资源、复制、归档、
  导入导出与公开 webhook 宿主路由（静态归档路由先于 `/api/jobs/:code`）。
- `@epscheduler/plugin-runs`（id `runs`，显示名「运行与历史」，order 40，
  `canDisable: true`，`requires: ['nodes', 'assets', 'jobs']`）— `runsFeaturePlugin`
  组件；提供 `ctx.runner`，注册 `POST /api/jobs/:code/runs` 与 `/api/runs*`，声明
  `web:runs`/`web:run-detail`（requires `api:runs`）。`ctx.secrets`/`ctx.process` 由根
  引导，不归 runs 所有。
- `@epscheduler/plugin-backfill`（id `backfill`，显示名「批量运行」，order 45，
  `canDisable: true`，`requires: ['jobs', 'runs']`）— `backfillFeaturePlugin`；提供
  `ctx.backfill`，注册 `/api/jobs/:code/backfill*`、`/api/backfills*`；组件
  `web:batch-runs`（批量运行，requires `api:backfill`）与 `api:backfill`。
- `@epscheduler/plugin-alerts`（id `alerts`，显示名「告警中心」，order 47，
  `canDisable: true`，`requires: []`）— `alertsFeaturePlugin`（config `dataDir`）；提供
  `ctx.alerts`（provider 注册/聚合/新鲜度/确认）、`/api/alerts*` 与内置 `alerts.notify`
  告警节点（多渠道告警发送，`scopes: ["flow","hook"]`、`runInTestMode: true`）；组件
  `node:alerts.notify`（requires `api:alerts`）、`web:alerts` 与 `api:alerts`。
- `@epscheduler/plugin-scheduler`（id `scheduler`，显示名「调度器」，order 50，
  `canDisable: true`，`requires: ['jobs', 'runs']`）— `schedulerPlugin` 组件；提供
  `ctx.scheduler`，启用期间自启动 ticker（disabled 配置保持空闲）、禁用再启用后自动恢复、
  dispose 时停止，没有 HTTP 路由。
- `@epscheduler/plugin-catalog`（id `catalog`，显示名「节点目录」，order 60，
  `canDisable: true`，`requires: ['nodes']`）— `catalogFeaturePlugin` 组件；注册
  `/api/nodetypes*` 与 `/api/runtime-environments`。
- `@epscheduler/plugin-plugins`（id `plugins`，显示名「插件管理」，order 70，
  `canDisable: false`，`requires: []`）— 仅元数据的控制面条目；插件管理 API 留在内核。
- `@epscheduler/plugin-settings`（id `settings`，显示名「设置」，order 75，
  `canDisable: false`，`requires: []`）— metadata-only 设置壳，提供编译页面
  `web:settings`（不可停用）；设置页独立于 admin。
- `@epscheduler/plugin-admin`（id `admin`，显示名「系统管理」，order 80，
  `canDisable: true`，`requires: []`）— `adminPlugin` 组件，只注册用户与审计宿主路由
  （`/api/users*`、`/api/system/audits`，组件 `api:users`/`api:audits`，无 `web:system`）。
  停用只移除这些 API，设置页保持可用。

`GET /api/plugins` 对所有已认证角色可读（`read`）；其余插件管理端点要求 `admin`。

## 节点插件契约

节点包是 Cordis 插件。它们注入 `nodes` 并调用
`ctx.nodes.register(definition)`。注册是可逆的。`nodes` 注册表由内置 nodes 插件提供。
通用节点包由服务端组装根加载并注册为内置 `general` 插件；已安装的节点包由插件管理器
在子 Cordis fiber 中加载。子 fiber 是生命周期与依赖注入边界，不是进程或安全沙箱。

Web 控制台壳负责登录、布局导航、路由守卫与外部 iframe 宿主。页面组件位于
`apps/web/src/pages`（例如 `BatchRunsPage.tsx`、`SettingsPage.tsx`），可复用的编辑器/
运行/插件组件位于 `apps/web/src/features/{job-editor,runs,plugins}`，内置注册表/slot 位于
`apps/web/src/registry`；内置页面是从 `apps/web/src/registry/builtinRegistry.tsx` 编译进
Web 产物的 React 组件；外部插件页面
只从同源资源加载到 iframe 中（见信任模型）。宿主根据 JSON Schema 渲染节点表单，并
根据节点定义渲染文档。

Schema 的 `description` 是面向 Agent、API 与 CLI 的详细技术文档，Web 表单与 Tooltip 都
不渲染它。可选字符串扩展 `x-help` 提供可操作的简洁 Tooltip 指引（格式、示例、默认值或
后果），单行且通常不超过 60 字，而不是一段长说明；在字段 label 旁以信息图标和
hover/focus Tooltip 展示；可选短 `placeholder` 提供就地示例；必填星号、错误与 loading
状态仍就地展示。general 的 13 个节点共 99 处运行时 `x-help` 字段条目（97 个定义处，code/script 共享的 language/runtime 提示各计一次）。完整 `description` 保留，外部插件若希望显示 Web 提示需自行添加 `x-help`。

## 持久化

SQLite 是作业定义、修订、运行、用户与已安装插件的唯一事实来源。
运行状态与节点日志保存在 SQLite（JSON 负载）中；数据目录下没有 core 产物存储——节点可在
输出中声明显式 `output.artifacts` 外链，宿主原样保存节点输出，Web 仅把它作为 http/https
外链展示。数据库模式由有序 SQL 迁移创建：v1 是初始模式，
v2 创建 `builtin_plugin_state`（`name`、`enabled` CHECK 0/1、`updated_at`），用于保存
可停用内置插件的启停状态；v3 创建 `plugin_component_state`（`plugin_name`、
`component_id`、`enabled` CHECK 0/1、`updated_at`，主键
`(plugin_name, component_id)`），用于保存组件级状态；v4 新增 `job_resources`、
`job_resource_revisions`、`job_resource_archives`、`job_revisions.resources_digest`
与 `runs.resources_digest`/`resources_from`，用于作业级资源；v5 新增
`jobs.owner_user_id` 与 `job_authorizations`（`job_code`、`user_id`、`granted_by`、
`created_at`，作业/用户删除时级联），用于作业负责人与访问授权。迁移是幂等的：旧数据库中 v2
名称若为旧的 "user accounts"、v3 名称若为旧的 "account providers"，都会在原地改标签并
补齐表，旧账号/提供方表保持原样。
运行记录还保存可为空的 `parent_job_code`、`parent_run_seq` 与 `parent_node_key` 列，
用于同步子作业运行。启动时会幂等地为旧数据库补齐缺失列并创建父运行索引；这是原地
模式兼容步骤，`schema_migrations` 包含 `[1, 2, 3, 4, 5]`，历史运行的父字段读回为 `null`。

批量运行记录与明细持久化到 SQLite（`backfill_records` 与 `backfill_items`，启动时幂等建表；
backfill 本身不新增 migration 版本，migration v4 新增作业资源、v5 新增作业负责人与授权后 `schema_migrations` 包含
`[1, 2, 3, 4, 5]`），`params_json` 只保存 masked
公开参数快照。每次状态变化/终态在事务内写入记录并重建 items（持久化失败只记日志，不崩溃）。
DB 保留全部记录；`Backfill.list()`/`GET /api/backfills` 仍返回最近 50 条、最新在前，
`get(id)` 可回查更早的持久化记录。启动时先恢复仍为 `running` 的批次：整批成为 `failed`，
其中 `running` 项变为 `failed`、`pending` 项变为 `cancelled`，均带
`error: "Interrupted by server restart"`/`finishedAt = now`，其他状态不变；恢复结果写回 DB
且不自动续跑，也不修改 `runs` 表；随后加载最近 50 条。终态批次写一次 `backfill.finish`，
并写 `backfill.complete`/`backfill.failed`；显式取消额外写 `backfill.cancel`；审计 details
只含 id/状态/计数，不含 params/密钥。API 路径与标识仍为 `/api/backfills*` 与 `backfill.*`；
`dispose`/`cancelAll` 会中止循环并以 503 `backfill_unavailable` 拒绝新批次。
告警数据位于外部且基于 provider（`ctx.alerts`）：默认 `watchdogFile` provider 读取
watchdog 状态文件（`EPS_WATCHDOG_STATE_FILE`，否则 `<dataDir>/../watchdog/state.json`）及
同目录 `acks.json`，确认记录通过同目录临时文件与原子重命名合并写入；自定义 provider 可
提供自己的 `read`/`ack`。API 绝不修改 watchdog 状态文件，也不新增数据库迁移。作业变量
同样不新增表或迁移：`variableDefs`（含 `secretRef` 名称）保存在现有草稿/修订 JSON 与
YAML 中，旧数据归一化为 `[]`；密钥值从 `ctx.secrets` 解析，`runs.params_json` 只保存
`secret://<ref>` 标记，`secretRef` 值绝不进入草稿、修订、YAML、审计或日志。普通非敏感
`defaultParams` 在这些位置仍为明文。

扩展是作为 `ctx.extensions` 提供的内存态注册表：活动插件以其运行时身份
（`config.epsPlugin`）注册 Web 页面、slots、扩展 API 路由、CLI 命令、设置分区与（内置插件的）
完整宿主路由，宿主跟踪派生出的插件 id 的归属。注册表不持久化；插件停用、移除或激活
失败时，其注册项与 id 认领会被移除。内置条目本身位于内存、永不写入
`plugins`/`plugin_versions`；可停用内置插件的启停状态保存在 `builtin_plugin_state`，
启动时恢复，停用的内置插件释放派生插件 id。插件所需的数据由插件自行保存和加密。账号等
业务功能不再内建在核心中，由插件通过该运行时提供。

设置分区通过
`ctx.extensions.registerSettings(owner, {id, title, description?, order?, pageId})`
注册：id 在插件内唯一，title 去除首尾空白后非空，description 默认 `""`，order
默认 100，`pageId` 引用同一插件注册的 Web 页面。页面引用在列表查询时解析，因此页面可稍后
注册、页面不存在时省略该分区；被引用页面的 Web 组件（`web:<pageId>` 或显式 `component`）
必须启用，且仅列出活动插件的分区。`GET /api/ext/settings` 返回 12 字段的
`PluginSettingsInfo`（含被引用页面的 `url`、`path` 与 `label`），按 `order`、
`pluginDisplayName`、`pluginName`、`id` 排序。设置不是组件，不进入
`PluginInfo.components`；宿主注册表位于内存，随 owner 停用/移除/失败清除。设置 UI、
持久化与数据由插件负责；宿主只列出分区并在 iframe 中嵌入被引用页面。

组件门控由插件管理器应用（`syncRuntimeComponents`）：停用的组件 id 被推入
`ctx.extensions`（过滤扩展页面/CLI 命令，并使扩展 API 与宿主路由返回 404）以及
`ctx.nodes`（从 `listInfo`/`get`/`has` 隐藏停用的节点组件，使校验报告
`node_type_unknown`）。组件启停带安全校验：停用被活动插件启用组件依赖的组件返回
`plugin.component_required_by`；停用被任何已发布 `job_revisions` 行（全部修订，含停用作业
与历史）或 `pending`/`running` 运行引用的 `node:*` 组件返回 `plugin.component_in_use`，
附带排序后的 `jobs`/`runs` 列表且不终止运行；启用时缺少组件依赖返回
`plugin.component_dependency_unavailable`。插件级启停同样考虑组件依赖（`plugin.required_by`
带 `componentDependents`；`plugin.dependency_unavailable` 带 `componentMissing` 且失败时
回滚）。组件停用仍是可用性门控而非沙箱，父插件保持加载。

依赖校验也不限于启用或组件开关：`install`、`install-bundle` 与 `install-upload` 激活
包时（没有现有活动版本可保留时），若插件级或启用组件 `requires` 缺失，会停用插件并返回
409 `plugin.dependency_unavailable`（details 为
`{name, requires, missing, componentMissing?}`），保留可移除的 `status: "failed"`、
`enabled: false`、`active_version: null` 记录且不暴露扩展页面/节点。`rollback` 激活目标
后校验，失败时恢复上一活动版本（否则置为 failed），返回 409
`plugin.dependency_unavailable`。启动时（`init`）持久化的外部插件在激活后校验，缺少依赖
会置为 failed/disabled 且 `active_version: null`；这些插件会在其他外部插件加载后分多轮
重试，直到某一轮没有任何进展（多级反序依赖链可逐步收敛），最终仍无法满足依赖的插件保持
failed/disabled；
持久化为启用的内置组件若缺少依赖组件，会向 `plugin_component_state`（migration v3）写入
`enabled=0` 自动停用。

`job_revisions` 包含不可变的图/定义快照、宿主版本，以及一个 `pluginPins`
映射：提供者名称到精确版本，以及（对外部安装的包）tarball 的 SHA-256。
钉住范围覆盖该修订的节点与钩子实际使用的提供者，包括默认内置节点包。
执行前，运行器只把这些提供者与当前活动版本比较；不一致或缺失提供者是
阻断性错误，而不是静默的行为变化。无关的已安装插件永远不会阻断作业。

运行器还会在修订上记录宿主版本。宿主主版本变化会阻断真实运行，
直到作业被重新校验并重新发布；宿主次版本与补丁版本变化只被记录，允许继续运行。

作业资源位于 `EPS_JOB_RESOURCES_DIR`（默认 `<dataDir>/job-resources`，被 `.gitignore`
忽略）：`jobs/<jobCode>/draft`、`jobs/<jobCode>/revisions/<revNo>` 与
`archive/<jobCode>-<archiveId>`。`job_resources` 与 `job_resource_revisions` 保存元数据/
SHA-256 行，`job_resource_archives` 保存删除 manifest。限制为每作业 2,000 文件、单文件
512 KiB、32 MiB、12 段路径与 240 字符；内容为严格 UTF-8 文本且无 NUL，拒绝符号链接/不安全
路径。每作业 FIFO 异步互斥锁串行化资源编辑、草稿保存、migrate、publish、rollback、remove、
copy 与 import；启动清理残留暂存目录与孤儿草稿作用域。快照摘要使用按路径排序的
`<path>\0<sha256>\n` 行，空资源使用空输入摘要。完整 API 与生命周期见
[job-resources.zh-CN.md](job-resources.zh-CN.md)。

测试运行执行当前草稿，不要求已发布修订；其 `revisionNo` 为 null；测试重试使用草稿并记录
`resourcesFrom: "draft"`。真实、定时与 webhook 运行执行最新已发布修订，并要求草稿不脏；
它们的重试、重跑与补数同样使用最新已发布修订快照（`resourcesFrom: "revision"`），而非旧运行
修订。没有资源且没有 `job://` 引用的旧修订使用 `resourcesFrom: "none"`。引用快照缺失或损坏
返回 409 `job_resource_missing`，绝不回退到草稿。比较存储的修订与草稿时使用归一化后的定义，
因此新增带默认值的可选字段不得把既有修订标记为脏。

按节点重跑（`POST /api/runs/:jobCode/:runSeq/rerun`）在旧运行模式下创建
`triggerType: "rerun"` 的新运行（`RunDetail.rerunOf = {jobCode, runSeq, nodeKey, scope}`）；
`retryFailed` 仍为独立的 `triggerType: "retry"` 路径且 `rerunOf: null`。默认
`scope: "downstream"` 重跑目标及全部传递下游；`scope: "node"` 仅重跑目标并复用下游节点
（Web 显示陈旧复用提示）。其余来自旧运行的已终态节点行只有在归一化有效定义、插件 pins、
`hostVersion` 与 `resourcesDigest` 全部相同时才原样复制（`NodeRun.reused = true`、`reusedFromRunSeq` = 旧
runSeq）；若覆盖参数影响了待复用节点所引用的顶层参数（保守扫描节点配置模板中的
`${params.x}` / `${x}` / `${params}`），整图重新执行；未使用的覆盖参数保留复用。fresh
节点为 `reused: false`、`reusedFromRunSeq: null`。参数合并为 `defaultParams ← 旧运行参数
← 覆盖参数`，`secretRef` 重新解析且不可覆盖。test 重跑使用当前草稿与重跑用户身份；real
重跑要求最新修订干净、校验宿主版本与插件钉住，并以修订发布者身份执行。重跑记录
`run.rerun` 审计，包含 `fromRunSeq`、`nodeKey`、`scope`、`mode`、`revisionNo` 与
`paramsOverride`（覆盖参数键列表）。runner 关闭中会以 503 `runner_shutdown` 拒绝新运行
（含重试/重跑），并以 shutdown 原因中止活动运行。

调度器的 `kind: "cron"` 使用 croner：支持标准 5 段（分 时 日 月 周）与 croner 可选的
6 段含秒格式，按作业时区计算；7 段或非法表达式以 `invalid_cron` 失败。校验、发布与启用
都会执行调度校验；启用会重新校验当前草稿的调度，非法时返回 422 `validation_failed`
（Cron 表达式问题为 `invalid_cron`，未知时区为 `invalid_timezone`），不启用作业也不设置
`nextRunAt`。调度器以事务方式
认领到期的 cron 发生，以 `triggerType: "cron"` 启动真实运行、推进 `nextRunAt`，并防止
同一发生的重复触发。一个作业可在 `schedules` 中声明多组排期（旧的 `schedule` 始终等于
第一组）；多组排期共用 `defaultParams` 与同一时区。调度器在 `jobs.schedule_states_json`
中保存每组排期的下一次触发，以其中最早时刻作为 `nextRunAt`，并把落在完全相同触发时刻的
多组排期合并为一次运行。

v1 不提供自定义 `ScheduleProvider` SPI。`ScheduleSpec` 固定为内置的 `manual`、`cron`、`interval`、`date` 四种 kind；新增 kind 需要修改内置 scheduler 与 schema。

## Web 与 CLI 承载壳

**Web 控制台（`apps/web`）。** 承载壳保留登录、布局/导航、路由守卫、NotFound 与外部 iframe
宿主（`/ext/:pluginId/:pageId`）。业务页面是注册在
`apps/web/src/registry/builtinRegistry.tsx` 中、编译进 Web 产物的 React 页面：

- jobs：`/jobs`（导航，order 10），以及由 `/jobs/new` 与 `/jobs/:code` 共用的作业编辑器
  （不在导航中）；
- runs：`/runs`（导航，order 20）与 `/runs/:jobCode/:runSeq`（不在导航中），属于可停用的
  `runs` 插件（`web:runs`/`web:run-detail`/`api:runs`）；列表提供 **仅顶层运行**
  （`rootOnly`）开关以及状态（`status`）与触发方式（`triggerType`，兼容 `trigger_type`，
  切换时规范化）过滤，并与 URL 查询参数同步（切换过滤重置 `page=1`；自动刷新默认开启）；
  详情页可跳转父运行/所在节点、列出子作业运行、支持按节点/下游重跑并可选覆盖参数、对复用
  节点显示 `复用自 #N`、对 `scope:"node"` 的下游复用给出陈旧提示、展示显式输出产物，并
  挂载外部/内置 `run.detail.actions` 与 `run.artifact.renderer` slot；
- backfill：`/batch-runs`（批量运行，导航 order 22；内部页面 id 仍为 `backfill`，属于可停用的
  `backfill` 插件；组件 `web:batch-runs` requires `api:backfill`；旧 `/backfill` 兼容跳转到
  `/batch-runs`，保留查询参数与 hash）；
- alerts：`/alerts`（告警中心，导航 order 24，属于可停用的 `alerts` 插件；组件 `web:alerts`，
  内部页面 id `alerts`）；页面可见时每 15 秒静默刷新（`ALERTS_POLL_INTERVAL_MS`/
  `startVisibilityPolling`），隐藏时暂停、恢复可见后继续、卸载时清理；确认操作进行中跳过
  自动刷新；保留手动刷新并显示「最后刷新」时间；
- catalog：`/catalog`（导航，order 30）；
- assets：`/files`（导航「文件管理」，order 35，所有已登录角色，属于可停用的 `assets` 内置
  插件；内部页面 id `files`，组件 `web:files` requires `api:assets`）；
- plugins：`/plugins`（导航，order 40，仅 admin，只读内置）；
- settings：`/settings`（导航「设置」，order 50，所有已登录角色，属于不可停用的 `settings`
  插件；内部页面 id `settings`，组件 `web:settings`；独立于 `admin`，admin 现仅暴露
  `api:users`/`api:audits`）。

作业编辑器的作业设置把**作业变量**以行式管理（变量名、类型、默认值或不设默认值、必填、
secretRef、说明），覆盖 `variableDefs` 中声明的变量；没有定义的旧 `defaultParams` 按值
推断类型显示为行，并在未编辑时原样保留。`secretRef` 变量必须填写服务器密钥名、仅支持
string 且不能设默认值；缺少 `secretRef` 的旧 `secret: true` 会在校验中失败。变量选择器
列出全部已声明变量（含无默认值的声明），标注类型/必填/敏感/说明（不预览敏感默认值；
secretRef 变量仅显示引用名）。运行弹窗仍以 JSON 编辑本次运行参数（本次运行参数（高级））；
secretRef 变量由服务端注入、不回显，若输入同名覆盖 key 会被拒绝；旧敏感值仍掩码为 `***`
（未修改的 `***` 提交时省略）。

导航顺序为作业 10、运行历史 20、批量运行 22、告警中心 24、节点目录 30、文件管理 35、
插件 40、设置 50，其后是外部 iframe 页面（1000+）。导航可见性与路由守卫依据 `GET /api/plugins` 中内置插件的 `enabled`/`status`
(对所有已登录角色可读）**以及**对应页面组件 `web:<pageId>` 的 `enabled`（缺少该组件时按
可用兼容），再加上页面角色限制：内置插件或页面组件停用后隐藏其页面，直接访问重定向到
当前角色第一个可用内置导航页；没有可用内置页时选第一个外部 iframe 页；全部没有时渲染
内核空态（`builtin-pages-empty`：「当前没有可用的功能页面，请联系管理员启用或安装插件。」）。
`web:jobs` 与 `web:job-editor` 独立开关，`web:runs`/`web:run-detail`、`web:batch-runs`、
`web:alerts`、`web:catalog`、`web:files` 与 `web:settings` 同理；`web:batch-runs` requires
`api:backfill`（需先启用 `api:backfill`）；`web:alerts` requires `api:alerts`；`web:files`
requires `api:assets`（需先停用 `web:files` 再停用 `api:assets`）；`web:plugins` 与
`web:settings` 只读。停用 `backfill` 或 `alerts` 插件会同时移除其路由与页面。
旧 `/system` 路径重定向到 `/settings`（保留查询串与 hash），因此 `?tab=info|users|audit`
深链继续有效。设置页由始终启用的 `@epscheduler/plugin-settings`（`web:settings`）提供，
对所有已登录角色可用并独立于 `admin`；页头说明在 admin 下为「管理用户、查看操作记录，并
配置插件。」，其他角色为「管理个人设置与插件提供的设置。」。停用 admin 只会移除
`/api/users*` 与 `/api/system/audits`，设置壳保持可用。admin 看到固定顺序
的内置分区系统概览（`info`）、用户管理（`users`）与操作记录（`audit`），以及「插件设置」
组列出的 `GET /api/ext/settings` 插件分区；非 admin 只看到插件分区，默认选中第一个插件
分区，`?tab=info|users|audit` 或任何未知/隐藏 tab 都回退到第一个插件分区，且不发起任何管理
API 调用；没有插件分区时显示 `settings-empty`（「暂无可配置的设置」/「目前没有可配置的
插件设置。」），admin 的兜底 tab 仍为 `info`。插件分区在 `?tab=` 中的 key 为
`plugin:<pluginId>:<id>`，面板展示 title/description、插件显示名、版本与包名，并以与插件
Web 页面相同的沙箱
（`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`，不发送
referrer）在 iframe 中嵌入被引用页面；宿主不在 iframe 之外执行
插件 JS，设置 UI 与持久化由插件负责。插件设置列表加载失败时显示错误与重试（admin 文案
提示内置设置仍可用，非 admin 文案提示稍后重试），admin 内置分区仍可用。分区跟随插件/页面
生命周期：父插件非 active、被引用页面不存在或其 Web 组件被停用时立即隐藏。
被活动设置分区引用（`pluginId` 与 `pageId` 同时匹配）的外部插件页面，仅在设置页可用且
设置列表成功加载时隐藏于主侧栏；首次设置请求进行中外部入口等待结果，设置请求失败或
设置页不可用时外围导航 fail-open（入口保持显示）。直接访问
`/ext/<pluginId>/<pageId>` 与 iframe 页面不受导航隐藏影响，未被引用的外部页面仍在导航中；
插件生命周期/组件操作或用户切换后刷新扩展页面与设置缓存。插件提供的账号设置（如「账号
设置」）通过「设置 → 账号设置」进入，不新增主导航账号入口，也不新增数据库、密钥或账号迁移；
插件页面可用 `/settings?tab=plugin:<pluginId>:<id>` 深链到对应分区（例如 `accounts` 分区）。
角色不满足时由页面自身渲染无权限视图。
`/jobs/new` 是新建草稿模式：从本地空白草稿开始，保存时创建作业、更新作业并跳转到
`/jobs/:code`。外部插件页面（含 `PluginWebPageInfo.roles` 白名单；空数组=所有已认证角色，
非空为严格白名单、admin 不豁免）通过 `GET /api/ext/ui` / `GET /api/ext/pages` 列出，在
服务端按角色过滤并在 iframe 宿主中渲染；Web 壳层还会对无权限角色隐藏导航、直达
`/ext/<pluginId>/<pageId>` 时显示无权限视图且不渲染 iframe、从落地页兜底中排除，并在
角色/插件变化后刷新。不可用或无权限的外部页面走相同兜底，插件、其 web 组件或角色访问权限
变化后其入口立即消失。外部 slot 使用“密钥、触发器与扩展 slot”中的同源 iframe +
`postMessage` 协议；宿主在运行详情页挂载 `run.detail.actions`/`run.artifact.renderer`
（`job.settings.sections` kind 已列出并角色门控，但尚无挂载点）。Web DTO 以 type-only 方式
从 SDK 契约导入（`api/types.ts`，无运行时 SDK 导入）；Vite mock 复用共享纯函数（作业变量、
批量运行、扩展页面/slot 规范化、`isRunStatus`/`isTriggerType` 等），不再重复校验逻辑。

**文件管理**页面（`/files`，导航顺序 35）由 `assets` 内置插件通过组件 `web:files`
（requires `api:assets`）提供，对所有已认证角色可见。它有两个顶层作用域：**作业资源**
（按作业隔离的资源；写操作需要 `edit`，因此 viewer/operator 可浏览作业但看不到上传/编辑/
删除；作业作用域先列出作业，再浏览各作业的目录树，支持任意安全 UTF-8 文本扩展名）与
**我的共享**（个人文件；沿用既有目录树浏览与上传/编辑/删除规则）。个人目录树由逻辑路径
推导（例如 `jobs/a.py`、`jobs/sub/b.js`、`scripts/c.ts`、
`files/x.py`）：根目录只显示顶层目录以及无 `/` 的根级文件；进入目录后只显示该目录的直接
子目录与直接文件，支持最多 12 段路径的嵌套，不递归平铺。目录优先于文件；目录按名称升序，
文件按文件名升序。目录行显示文件夹图标、名称按钮、完整路径、类型「文件夹」、递归
`N 个文件` 与子树最近修改时间，可通过目录名按钮或「进入」动作打开；目录行 testid 为
`files-folder-row-{slug}`（带 `data-dir`）、`files-folder-{slug}` 与 `files-open-{slug}`。
面包屑 `files-breadcrumb` 包含根 `files-breadcrumb-root` 与各级累积路径
`files-breadcrumb-{slug}`，可返回祖先或根。摘要 `files-summary` 为
`当前目录：X 个文件夹，Y 个文件 · 仅你自己可见`；`files-upload-hint` 为
`上传的文件保存在 files/ 目录。`。搜索占位符为「搜索当前目录」，仅过滤当前目录的直接
子目录与直接文件（名称/路径包含查询，大小写不敏感）；切换目录会清空查询，根目录搜索不
命中深层文件，无匹配时显示 `没有找到匹配的文件或目录`。加载、错误/重试、文件行/编辑/删除
testid 与文件行列（文件名/路径、语言、大小、修改时间、操作）不变；根目录空态使用
`files-empty`/`files-empty-upload`，非根空目录使用 `files-dir-empty`/`files-dir-empty-upload`，
面包屑仍可见可用。包括 viewer 与 operator 在内的所有角色都可上传本地文件到
`files/<basename>`（接受所有受支持代码扩展名，basename 规则，≤512 KiB 有效 UTF-8 且无
NUL），同名覆盖使用读取到的现有 SHA-256 做破坏性确认且默认焦点在取消（Esc/取消不改动）；
文件管理权限不授予作业编辑权限。**在线编辑** 打开固定路径编辑器（完整路径只读，不能改
文件名/路径，语言按扩展名推断，保留 SHA-256 冲突保护与未保存确认）；**删除** 需破坏性
确认，提示使用该文件的作业（含已发布作业）下次运行可能失败而历史运行不受影响，默认取消
（Esc/取消不改动），调用 `DELETE /api/assets/code?path=<path>` 后刷新。上传或覆盖确认
成功后自动进入 `files` 目录并从任意当前目录清空搜索（上传始终保存到 `files/<basename>`）；
上传失败、覆盖取消、编辑保存与删除保持当前目录。工具栏刷新保持当前目录，整页重载回到根
目录（目录状态为组件本地状态，不与 URL 同步）；删除目录最后一项后留在该虚拟当前目录并
显示 `files-dir-empty`，面包屑仍可返回祖先/根。`GET /api/assets/code/files` 不变，仍返回
全部个人文件的扁平元数据；目录分组仅是 Web 页面行为。停用 `web:files`、`api:assets` 或
assets 插件会隐藏 `nav-files`，`/files` 按其他内置页规则回退。个人作用域适用于这些文件与
运行时执行，不是针对受信任插件/服务端代码的沙箱。

插件页面（`/plugins`，属于只读的 `plugins` 内置插件，仅 admin）只有一个可折叠的
「内置插件」分组，包含全部十二个内置插件的扁平列表（按包名排序）；该分组每次页面加载默认
收起（展开状态仅本地、不持久化），折叠按钮使用 `aria-expanded`/`aria-controls`。其他
插件在其下方直接渲染为扁平、始终可见的列表（按包名排序），没有单独标题、分组或空区块；
没有时显示轻量提示「还没有安装其他插件」（「安装后会显示在这里。」）。概览文案为
「共 N 个插件（内置 M 个）」，有插件失败时追加「，有插件暂不可用」。详情抽屉展示
`requires` 依赖（只读内置插件也显示）以及 `plugin-components` 组件区：按 `node` → `web`
→ `api` → `cli` 显示 label、类型标签（节点/页面/接口/命令）、id 与 Switch（行 testid
`plugin-component-<componentId>`，开关 testid
`plugin-component-toggle-<safeId(pluginName)>-<safeId(componentId)>`）；切换会调用组件
启停 API、更新 `PluginInfo` 并失效插件目录与扩展页面缓存，使导航即时变化。父插件
停用时开关禁用并提示先启用插件，只读组件显示「不可停用（只读）」，错误展示 message +
details。组件行还显示 `依赖：<labels/ids>`（testid `plugin-component-requires-<componentId>`），
按插件目录解析 label、缺失时回退 id，只读插件也显示。错误提示包含 details：
`plugin.component_required_by`（`被以下组件依赖：<plugin> 的 <component>…`）、
`plugin.component_dependency_unavailable`（`缺少依赖组件：…`）、
`plugin.component_in_use`（`节点 <code> 被作业/运行引用：作业…；运行…`）、插件级
`plugin.required_by`（合并展示 `被以下插件依赖` 与 `被以下组件依赖`）以及
`plugin.dependency_unavailable`（toast 仅追加 `缺少依赖：missing`，missing 已包含组件 id；
API 仍返回 `componentMissing` 明细，Web 不展开）；现有错误文案保持。

Web 界面面向人工操作者：文案使用简洁的简体中文，统一术语为作业/节点/运行/修订/连线/
插件/设置（画布节点始终称「节点」而非「步骤」）；按钮使用动作词；错误说明发生了什么和
下一步；次要细节放在 Tooltip 或高级区域；安全确认说明后果与可恢复性。

Vite 演示 mock（`VITE_USE_MOCK=true`）在 16 个 mock 插件（12 个内置 + 4 个外部）的 `requires`、单一内置组/第三方
扁平列表、组件依赖解析与校验、节点 in_use 保护（简化种子数据）、插件级依赖校验、插件设置
列表、扩展页面/slot 规范化与角色过滤以及运行历史 `status`/`triggerType` 过滤上与 core
对齐（mock 设置分区默认空，测试可注入）；它复用 `utils` 中的共享纯函数（作业变量、批量
运行、扩展页面/slot、格式守卫），而不是重复实现。mock 业务 API 路由保持不门控。

**CLI（`apps/cli`）。** 承载壳保留 `serve`、`login`、`health`、全局 `--server`/`--token`
选项、HTTP/输出辅助、`ext` 宿主（`eps ext list [--json]`、
`eps ext <pluginId> <command> [args...]`）以及内置 CLI 模块注册表。命令模块位于
`apps/cli/src/commands`（例如 `commands/plugins.ts` 与 `registry.ts`）；命令组来自编译进
CLI 的模块：`jobs` 提供 `job`，`runs` 提供 `run`，`catalog` 提供 `nodetypes`，`plugins`
（控制面）提供 `plugin` 命令组；模块元数据英文显示名分别为 `Jobs`、`Runs`、`Catalog` 与
`Plugins`。服务端声明的插件 CLI 命令由外部插件通过
`ctx.extensions.registerCliCommand` 贡献，并通过 `eps ext` 列出与调用；编译进 CLI 的
模块不会出现在 `/api/ext/commands`，也不受服务端组件状态控制。服务端 CLI 命令按其
`cli:<name>` 组件门控（停用时从 `/api/ext/commands` 隐藏，`/api/ext/cli/...` 返回 404）。

CLI 面向 Agent：帮助文案为简洁的英文祈使句，说明类型、默认值、环境变量与约束；结构化
命令结果为确定性 JSON（由 `print` 格式化输出），`eps ext` 默认原样打印字符串结果，除非
传入 `--json`；错误保留 HTTP 状态码、稳定错误码与服务端 message，并尽可能附带可操作提示（401 提示登录命令；网络失败提示检查
`--server`/`EPS_SERVER` 及服务是否运行）。内置模块元数据显示名为英文；命令名、API 端点与
JSON 形状保持不变。

## 代码资产与子进程

资产根目录（`EPS_ASSETS_DIR`，默认 `<dataDir>/assets`）包含按用户隔离的个人根目录
`users/<userId>/`。代码资产 API 与 `general.code`/`general.script` 运行时只使用个人
作用域；逻辑路径保持相对路径（`jobs/x.py`、`scripts/y.py`、`files/z.py`），`users/<id>/`
前缀仅在内部使用，绝不出现在节点配置或 API 响应中。其他节点（例如使用相对 `cwd` 的
`general.command`）以及旧版 `ctx.assets` 使用者仍使用共享旧基础根目录，保持不变；个人
隔离覆盖 code/script 节点与代码资产 API，而不是所有资产消费者。这两个节点声明 `language`
（`python`、`javascript` 或 `typescript`）并接受可选 `runtime`；`general.code` 调用模块
导出/入口函数，`general.script` 运行脚本文件，`general.command` 执行任意命令/可执行文件。
用户资产不是插件，不通过插件管理器安装。

运行时身份按次设置：测试运行与重试使用发起用户；正式运行与重试（手动、调度器、webhook、
retry-failed）使用最新已发布修订的发布者（`created_by`），与触发者无关；钩子使用同一运行
身份。可选 `NodeExecutionContext.userAssets` 选择该作用域；`general.code` 与
`general.script` 通过 `ctx.userAssets ?? ctx.assets` 解析，当提供了 `userAssets` 但文件缺失
或作用域不可用时绝不回退到旧版/共享资产。若发布者已被删除或没有有效用户身份，作用域
不可用：resolve/read/write/delete 抛出 403 `asset_owner_unavailable`，列表为空，运行安全
失败。测试运行看不到其他用户的文件。

作业级资源使用独立根目录/解析器（`job://`、`JobAssetsService`、`EPS_JOB_RESOURCES_DIR`），
不改变个人 `ctx.assets` 的解析；见 [job-resources.zh-CN.md](job-resources.zh-CN.md)。
`general.file_write` 保持仅个人作用域并拒绝 `job://`；`general.command` 继续使用共享
`ctx.assets`。

代码资产端点为 `GET`/`PUT`/`DELETE /api/assets/code` 与 `GET /api/assets/code/files`，均为
`read` 权限：每种已认证角色都只能管理自己的文件；匿名 401，Cookie PUT/DELETE 需要 CSRF，
跨用户访问返回 404/无数据或冲突，不泄漏也不修改他人文件（管理员也一样）。GET/PUT 响应
形状与文件列表 `{items:[{path,bytes,modifiedAt}]}` 不变；校验（路径、受支持扩展名、
UTF-8/无 NUL、512 KiB、原子写入、SHA-256 冲突）不变并作用于调用者个人作用域。列表仍只
返回受支持代码扩展名、递归、按路径码点排序，跳过符号链接/非普通/不安全/不可读条目，
限制 `maxFiles=2000`、`maxDepth=12`，不含 content 或 SHA-256。DELETE 返回 204，仅在成功后
记录 `asset.delete` 审计（target 为逻辑路径、details `{path}`），错误保持一致（缺少/非
字符串 path 400 `invalid_request`；非法路径/符号链接/非普通目标 400 `invalid_asset_path`；
不支持的扩展名 422 `asset_unsupported_type`；文件缺失 404 `asset_not_found`）。`api:assets`
门控所有路由（停用或 assets 插件停用时 404）；没有独立上传端点。成功 PUT 仍审计
`asset.write`；内容绝不进入审计记录或日志。文件在执行时读取，因此保存修改作用于后续运行，
即使修订未变。

旧资源迁移在启动时、管理员种子创建之后执行一次：把基础根目录下所有普通安全的旧文件
（排除顶层 `users/`、标记 `.legacy-assets-migrated-v1`、残留 `.eps-asset-write-*.tmp`
文件、符号链接、非普通、不安全或不可读条目）复制（绝不移动或覆盖）到现有用户的个人根
目录——当前角色为 `admin`/`editor` 的用户，以及用户名出现在 `job_revisions.created_by`
中的现有用户。保留相对路径，已存在的目标文件跳过。即使部分失败，尝试后仍会写入标记，后续
启动不重复复制也不复活已删除的副本；旧文件保留在磁盘上，但个人 API 绝不从基础根目录
提供。启动时记录汇总日志。这使用文件系统标记，不是新的数据库迁移。

在 `general.code` 与 `general.script` 的 Web 属性面板中，原始 `module_path`/`path` 输入
被隐藏；「代码文件 / 脚本文件」区展示当前文件名与逻辑路径（或空态），并为可编辑作业的
用户提供 **上传文件**、**选择已有文件**、**在线编辑** 以及指向 `/files` 的
**管理我的文件** 链接。作业编辑器中的只读角色只看到当前文件/空态，没有操作按钮或原始
路径输入；节点模式在线编辑弹窗只填写文件名（按 `jobs/` 或 `scripts/` 解析），改名后需
重新打开/创建，保留 SHA-256 冲突保护与未保存确认，保存立即作用于后续运行（包括已发布
作业）。节点上传复用现有 PUT 端点，须匹配节点语言扩展名（不自动转换）、为无 NUL 的有效
UTF-8 文本且不超过 512 KiB，目标为个人作用域下的 `jobs/<basename>`（代码）或
`scripts/<basename>`（脚本）；同名覆盖需以现有 SHA-256 进行破坏性确认，仅路径变化才标记
草稿为 dirty。选择已有文件只列出用户自己的文件并按当前语言过滤。在**文件管理**页面
（`/files`，属于 assets 内置插件，通过 `web:files` 提供且 requires `api:assets`），用户按
逻辑路径推导的目录树浏览文件（根目录只显示顶层项，各目录显示直接子目录/文件，最多 12 段
嵌套，目录优先于文件，面包屑导航，搜索仅限当前目录）；所有已认证角色（包括 viewer/operator）
都可上传到 `files/<basename>`（所有受支持代码扩展名、basename、≤512 KiB 有效 UTF-8 无
NUL、覆盖确认默认取消并使用当前 SHA-256），编辑固定路径（完整路径只读、不能修改文件名/
路径、语言按扩展名推断、保留冲突保护与未保存确认），并在破坏性确认后删除（提示使用该文件
的作业含已发布作业下次运行可能失败、历史运行不受影响；取消/Esc 不改动；DELETE 后刷新）。
上传或覆盖确认成功后进入 `files/` 并清空搜索；上传失败、覆盖取消、编辑保存与删除保持当前
目录。工具栏刷新保持当前目录，整页重载回到根目录；删除目录最后一项后留在该虚拟当前目录并
显示 `files-dir-empty`，面包屑仍可用。`/api/assets/code` 与 `/api/assets/code/files`
宿主路由属于内置 assets 插件；`/api/runtime-environments` 属于内置 catalog 插件。按用户
作用域是 API/运行时隔离，不是针对受信任插件/服务端代码的沙箱。

Python 通过配置的 Python 解释器运行（`runtime`，其次
`EPS_PYTHON`，最后平台默认值）。JavaScript 通过 Node 运行；
TypeScript 使用 Node 24 内置的类型转换（`--experimental-transform-types`），
支持类型标注、接口、类型别名与 enum，但不支持
`tsconfig` 路径别名或 JSX。默认 Node 运行时是 `EPS_NODE` 或
运行服务器的 Node 二进制文件。`runtime` 可以指向运维方配置的
解释器/运行时，例如 Python 虚拟环境或特定 Node.js
安装；Web 表单列出
`GET /api/runtime-environments` 暴露的选项。`runtime` 是单个可执行文件名或
路径（不是带参数的 shell 命令）。存储配置中默认运行时选择为空，
这样服务器默认值变化时无需改写作业。

以后新增语言时，扩展语言枚举以及这些内置节点中匹配的
校验/运行时适配器（或作为独立节点/插件提供，自带 schema）。
`general.command` 仍是任意命令的通用兜底入口。

子进程节点运行时带有有界输出捕获、超时与进程树终止。
这是作业代码的可靠性边界，不是针对不受信任插件或恶意代码的沙箱。

## 信任模型

插件以服务器账号的权限在服务器进程内执行。
manifest 的 `permissions` 列表只是安装确认页的披露信息，
不是强制执行。已安装插件可以读取服务器环境
（包括 `EPS_GITHUB_TOKEN`）、SQLite 数据库与文件系统，并且
可以注入 Cordis 上下文上暴露的任意服务。组装根
决定加载哪些插件；它并不比插件代码拥有更高权限。
只有管理员应当安装插件，并且只从受信任的
仓库安装。在专用的操作系统账号
或容器中运行 EPScheduler 才能获得真正的隔离边界。

插件服务端代码与其贡献的 Web 页面受到同等信任。Web 页面从插件的 `web/`
目录以同源方式提供，并在 iframe 中以当前登录用户的会话运行，因此可以用该
用户的权限调用插件 API 路由。宿主对这些路由强制执行认证、capability 检查与
Cookie 认证写请求的 CSRF 校验，并且只从活动插件的 `web/` 目录提供资源，
执行严格的路径与符号链接检查。设置分区在设置页 iframe 中嵌入同一类插件 Web 页面，遵循
相同的沙箱与信任规则；`/api/ext/settings` 向已认证角色暴露分区元数据（title、description、
被引用页面的 url/path/label），且仅列出活动插件中 Web 组件已启用的分区。只应安装受信任的
插件。

外部 slot 按严格的页面/slot 角色白名单列出（admin 不豁免）；带页面的 slot 以该插件的 Web 页面
在同源沙箱 iframe 中渲染，遵循相同信任规则；没有页面的 slot 不挂载。slot 随 owner 移除、引用页面注销或 disposer 运行而清理。

内置插件（general、nodes、assets、jobs、runs、backfill、alerts、scheduler、catalog、plugins、settings、admin）是由
插件管理器或组装根加载的受信任宿主代码；只有内置插件 owner 可以注册完整宿主路由。
只读内置插件（general、nodes、plugins、settings）不能通过 API 停用；可停用内置插件（assets、
jobs、runs、backfill、alerts、scheduler、catalog、admin）可以启停，选择持久化在 `builtin_plugin_state`，
停用期间其宿主路由与编译进控制台的页面消失。停用的内置插件释放其派生插件 id：不同包名
但相同派生 id 的外部插件只能接管扩展面（`/api/ext/api/<id>/*`、iframe 页面与 CLI 命令），
绝不能接管内置宿主路由或编译页面；“可停用/扩展面可替换”不等于内置插件整体可替换。
内置宿主路由与编译页面只会在重新启用内置插件后恢复（需先停用或移除冲突的外部插件）。
组件级启停是仅 admin 可用、带审计的可用性门控（`POST /api/plugins/components/*`），不是
沙箱：插件代码保持加载，其他组件继续运行。停用节点组件时若被任何已发布修订或
`pending`/`running` 运行引用会被 `plugin.component_in_use` 阻止；停用被依赖的组件或插件会
被 `plugin.component_required_by` / `plugin.required_by` 阻止，且不会终止已有运行。
`PluginInfo.components`（含 label、`requires` 与状态）对所有已认证角色
可读；不要在 label 中放置敏感信息。
`GET /api/plugins` 对所有已认证角色可读，并暴露已安装插件的 `source`、`error`、权限、
节点元数据与组件：不要在插件元数据、组件/设置 label 或错误文本中存放密钥或
敏感配置，只在受控部署中安装受信任的插件。

GitHub 凭据来自服务器环境（`EPS_GITHUB_TOKEN`）或
系统 git credential helper。它们永远不被接受写入持久化 URL，
也不会写入日志、审计或数据库。

## 部署假设

第一个版本每个 SQLite 数据库只支持一个服务器进程。它不是
主动/主动（active/active）或分布式调度器。已启用 SQLite WAL 与
busy timeout；调度器以事务方式认领到期工作，因此第二个进程
仍不是受支持的部署方式。

`EPS_JOB_RESOURCES_DIR`（默认 `<dataDir>/job-resources`）必须与 `EPS_DATA_DIR` 一起备份与
部署；它被 `.gitignore` 忽略，绝不放入受版本控制目录。升级时 migration v4（作业资源）与 v5（作业负责人/授权）幂等应用，已有
个人文件不受影响。

部分内部部署主机没有 GitHub 出口。因此
插件安装还支持在联网机器上创建离线包
（`eps plugin fetch`），并在目标机上以相同的摘要、
兼容性与 manifest 校验进行安装。生产环境预期由
反向代理终止 TLS；通过 HTTPS 提供服务时设置 `EPS_COOKIE_SECURE=1`。
默认本地 HTTP 模式用于开发与受信任网络。
