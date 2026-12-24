# EPScheduler v1 独立测试（黑盒）

[English](README.md) | 简体中文

本目录是独立测试成员的测试套件：**只通过 HTTP API / CLI / Playwright 验证产品**，不 import `packages/**`、`apps/**`、`plugins/**` 的内部实现，不修改产品源码，不连接生产环境，不写入任何真实外部系统，不访问真实 GitHub / 外部网络。

依据文档：`docs/api-contract.md`、`docs/plugin-spec.md`、`docs/architecture.md`、`docs/migration.md`（以仓库当前版本为准）。

## 目录

| 路径 | 内容 |
|---|---|
| `helpers/` | 隔离实例 harness（`harness.ts`）+ 单文件测试上下文（`suite.ts`）、HTTP 客户端（Cookie/CSRF/Bearer，`client.ts`）、账号/数据夹具（`accounts.ts`、`fixtures.ts`）、cron 时区辅助（`cron-time.ts`）、内置插件期望常量（`builtin-plugins.ts`：17 键 `PluginInfo` 无 `group`、12 个内置规格、`BUILTIN_COMPONENTS` 含 assets `web:files`（requires `api:assets`））、SSE 读取器（`sse.ts`）、本地插件夹具构建器（`plugin-fixtures.ts`）、通用插件扩展 fixture 生成器（`extension-fixtures.ts`）、假 GitHub（`fake-github.ts`）、假飞书开放平台（`fake-feishu.ts`）。E2E helpers（`e2e/helpers.ts`）提供 `expandBuiltinPlugins`/`collapseBuiltinPlugins`、`safeId`、`inputFor`、`apiLogin`、`uiLogin`、`makeDraft`、`waitRunViaApi`、`confirmModal`、`unique`、`readFixtureInfo` |
| `contract/` | 核心黑盒契约：认证/RBAC/CSRF、作业与修订、运行/重试/超时/停止、条件分支与变量、webhook、审计脱敏、调度器与并发、节点目录与系统信息、运行环境目录（`GET /api/runtime-environments`）、通用节点 test/real 通道与 `language`/`runtime` 多语言执行（Python/JavaScript/TypeScript）、在线代码资产读写（`GET/PUT /api/assets/code`）、代码资源文件列表（`GET /api/assets/code/files`）与删除（`DELETE /api/assets/code?path=`）（task-108 个人资源隔离）：个人根 `<EPS_ASSETS_DIR>/users/<userId>/`，所有 code API 能力统一为 `read`——匿名 401，viewer/operator/editor/admin 均可管理自己的文件（同逻辑路径各用户独立内容，跨用户 GET/DELETE 404 `asset_not_found`、不泄漏/不修改，admin 也不能访问他人；cookie 非 GET 需 CSRF/Bearer 免；`users/<other>/...` 只在自根解析）；列表仅自己的 `.py/.js/.mjs/.cjs/.ts/.mts/.cts`（大小写不敏感）、递归 POSIX 相对路径、不跟随/不列出 symlink 文件与目录、忽略非代码/非普通/不安全路径、按 path 码点升序、`{path,bytes,modifiedAt}` 无 content/sha、UTF-8 bytes/ISO、`api:assets` 或 assets 插件停用→404；DELETE 成功 204 空 body + 审计 `asset.delete{path}`（actor 用户名/IP），缺 path 400 `invalid_request`、坏路径/symlink/非普通 400 `invalid_asset_path`、不支持扩展 422 `asset_unsupported_type`、不存在 404 `asset_not_found`，失败不审计；assets 插件组件 `web:files`「文件管理」（requires api:assets）排在 api:assets 前；运行时 `userAssets`（test/retry=发起人，real=最新 revision `created_by` 发布人，node 与 hook 同身份；无真实用户→unavailable 不回退 legacy root）；旧 assets 根启动一次性迁移（marker `.legacy-assets-migrated-v1`，全部常规文件复制到 eligible=admin/editor ∪ `job_revisions.created_by` 用户，已存在不覆盖、跳过 symlink/特殊/不安全、源保留但不被个人 API 服务、删除副本后重启不复活）；无新增 DB migration、**插件 v2 通用扩展运行时**（`GET /api/ext/ui` 页面注册/顺序/停用卸载立即消失；`/api/ext/assets/:pluginId/*` 登录认证/MIME/缓存头/嵌套/目录与穿越/反斜杠/NUL/不支持扩展/无页面插件全 404；`/api/ext/api/:pluginId/*` params/query/能力 read/run/edit/admin、cookie 写 CSRF 与 Bearer 免 CSRF、reply/error/undefined/204/throw 500 脱敏、未知路由/方法 404；`/api/ext/commands` 与 `POST /api/ext/cli/:pluginId/:command` args 校验/默认空数组/CSRF/错误语义/未知命令；插件 id 冲突与停用/卸载/重装清理；真实 CLI `eps ext list`/`eps ext demo echo` 参数透传与错误退出；**core 账号功能已移除**：`/api/accounts*` 全 404 not_found、system info/stats 无 accounts）、内置插件契约（`/api/plugins` GET 登录可读（cap read；匿名 401）、写 admin-only；12 内置 general→nodes→assets→jobs→runs→backfill→alerts→scheduler→catalog→plugins→settings→admin→外部按 name；`PluginInfo` 17 字段含 `requires` 与 `components`（6 键描述 `{id,type,label,enabled,canDisable,requires}` 必填、排序 node→web→api→cli 组内 id 升序；12 内置精确组件清单——assets 插件为 `web:files`「文件管理」+ `api:assets`，`web:files` requires `api:assets`；外部 node 由 manifest、web/api/cli 由扩展注册推断并支持 `component` 显式分组）；`POST /api/plugins/components/enable|disable`（admin cap/CSRF/Bearer，body `{name,component}`→PluginInfo；400 invalid_request、404 插件不存在/`plugin.component_not_found`、409 `plugin.disabled`/`plugin.component_readonly`；审计 `plugin.component.enable|disable`）；门控：API 组件停用对应分组路由 404 `not_found`（assets/jobs api:jobs|transfer|webhooks/runs/catalog/admin api:users|audits）、外部 ext 页面 `/api/ext/ui` 隐藏与 CLI `/api/ext/commands` 隐藏+POST 404、节点组件禁用后 `/api/nodetypes*` 不返回且 validate `node_type_unknown`，恢复即生效；**插件页分组与设置（task-79/85）**：`PluginInfo` 17 键（task-85 已移除 group/BuiltinPluginInput.group；Web 内置插件在单一「内置插件」折叠组内平铺展示，第三方直接扁平平铺）；**设置贡献**：`registerSettings(owner,{id,title,description?,order?,pageId})`（id/pageId slug `^[a-z0-9][a-z0-9_-]{0,31}$`、title trim 非空、description 可选 string trim 缺省 ``、order 有限数字默认 100；非法/owner 422 `plugin.extension_invalid`；同 owner 重复 id 409 `plugin.extension_conflict`；disposer 幂等、clearOwner/停用/卸载清除、启用恢复）；`GET /api/ext/settings`（登录读：匿名 401、四角色 200、GET 无 CSRF）→ `{items:[PluginSettingsInfo]}` 精确 12 键（pluginId/pluginName/pluginVersion/pluginDisplayName/id/title/description/order/pageId/url/path/label；description 始终 string、order number、url 含 `?v=version`/path/label 取所引用页面）；仅 active 插件 + 同 owner 已注册页面 + 页面组件（`web:<pageId>` 或显式 `page.component`）enabled 时列出（页面后注册自动可见、同页多 section 均列出、settings 不进 components、页面组件禁用/插件停用隐藏并恢复）；排序 order asc→pluginDisplayName→pluginName→id；无新 migration；**组件安全（task-75）**：每项组件 6 键 `{id,type,label,enabled,canDisable,requires}`，requires 字符串升序（`web:<suffix>`→同插件 `api:<suffix>` 若存在；`node:*`→同插件全部 `api:*`；内置静态：web:files→[api:assets]、web:jobs→[api:jobs]、web:job-editor→[api:assets,api:catalog,api:jobs]、web:runs/web:run-detail→[api:runs]、web:catalog→[api:catalog]、web:batch-runs→[api:backfill]、web:alerts→[api:alerts]、web:plugins→[]、web:settings→[]；外部 fixture 组件沿用同样的 requires 推导）；组件 disable 被 enabled 组件依赖→409 `plugin.component_required_by` details `{name,component,dependents:[{plugin,component}]}`（含同插件/不级联）；enable 缺 requires→409 `plugin.component_dependency_unavailable` details `{name,component,missing}`；节点组件 disable 被所有 published job_revisions（含 disabled/历史）或 pending/running run 引用→409 `plugin.component_in_use` details `{name,component,code,jobs,runs}`（jobs=job_code 升序、runs=`jobCode/runSeq` 升序）；插件级 disable 被其它 active 插件 enabled 组件依赖→409 `plugin.required_by` details `{name,id,dependents,componentDependents}`（dependents 仅插件级、componentDependents 单独列表，均不级联）；插件级 enable 自身 enabled 组件缺 requires→409 `plugin.dependency_unavailable` details `{name,requires,missing,componentMissing:[{component,requires,missing}]}`（失败回滚 disabled）；错误顺序 400→404 插件→409 disabled→404 组件→(disable) readonly→required_by→in_use / (enable) dependency_unavailable；失败不改状态不审计；**安装/回滚/init 组件依赖校验**：首次安装（componentRequires/manifest requires）缺依赖→409 `plugin.dependency_unavailable` details 含 `componentMissing`，保留 failed/disabled 记录可 remove、无 active/ext 页面；rollback 到缺依赖版本→409 并保持旧 active 版本；零扩展版本升级/rollback 后 `components: []`（无 ghost web:home）且 ext 页面消失、rollback 回来恢复；init 遇到外部 enabled 但依赖的 api:jobs 被旧库停用→重启后外部 failed/enabled false、无 active 假象/无 ext 页面；**Cron（task-85）**：`ScheduleSpec.kind=cron` 标准 5 字段（croner；可选 6 字段含秒接受，7 字段/越界/畸形 `invalid_cron`）；validate 返回 issues；启用 `POST /api/jobs/:code/enable` 校验草稿 schedule，非法 cron → 422 `validation_failed` details.issues 含 `invalid_cron`、state 不变；启用后 `nextRunAt` 按作业时区计算、禁用置 null；**x-help（task-87/95）**：general 13 节点（99 处运行时条目：97 个定义处，code/script 共享的 language/runtime 提示各计一次）/feishu 4 节点（41 条，plugin-feishu 1.2.2）schema 字段含 `x-help`（非空单行精简中文提示 <=60 字，按字段给出格式/示例/默认/后果，含 condition 嵌套字段与 feishu msg_type），完整技术 `description` 保留；Web 节点表单仅以信息图标 Tooltip 展示 x-help（长 description 不内联）；**init 一致性（G-1/G-2）**：外部多级 requires 链在反向插件 rowid 顺序下 init 多轮重试直至全部 active；旧状态内置组件（jobs web:job-editor）依赖的 catalog 插件被禁用时，重启自动禁用该组件并写 state=0，jobs 保持 active、/api/nodetypes 404，启用 catalog 后需显式启用组件；migration v3 `plugin_component_state`（默认启用、持久化、重启恢复、父插件停用保留状态、canDisable:false 组件忽略且不写行、不写 plugins；旧 v3 account providers 行兼容 relabel 并保留旧表）；依赖/启停/同 id 替换/内置只读/同名拒绝保持（见下）、重启恢复 |
| `plugins/` | 插件安装（离线 bundle / 假 GitHub）、摘要/兼容/激活失败、版本与回滚、修订钉住与卸载保护、重启持久化、飞书插件黑盒（`plugin-feishu.test.ts`：**plugin-feishu 1.2.2**，4 节点、41 条 x-help（≤60 字、完整 description 保留），`feishu.message` / `feishu.sheets` / `feishu.bitable_read` / `feishu.bitable_write` 的校验、测试/真实通道、凭据缺失与错误脱敏、电子表格读写/预览/筛选同步、多维表格分页与写入预览；1.2.2 card 模板 validate 回归） |
| `migration/` | 迁移对拍：公开合成旧导出夹具（`legacy-import.test.ts`）、旧 assets 根一次性个人迁移（`user-assets-migration.test.ts`）+ 私有演练（`private-rehearsal.test.ts`，环境变量触发，默认跳过） |
| `tools/` | 发布流水线测试（`release-plugin.test.ts`，11 条）：确定性 tarball/索引构建、元数据/`files` 白名单/symlink 拒绝、README 版本校验、dirty-git 防呆 + `--allow-dirty`、`--check-only`、假服务部署/激活/回滚/恢复与 token 脱敏、非法 CLI 参数 |
| `fixtures/migration/` | **脱敏合成**的旧版 YAML 导出夹具（不含真实业务数据/凭据/真实节点类型） |
| `e2e/` | Playwright 关键路径（登录、作业全流程、运行详情、节点目录、编辑器 language/runtime 配置、代码/脚本节点文件上传/选择已有/在线编辑（隐藏 raw path、覆盖确认、校验错误与只读态、只列自己的文件/管理我的文件入口）、个人文件管理 `/files`（`nav-files`：列表/搜索/加载/错误重试/空态/上传/覆盖确认/固定路径在线编辑/删除确认、viewer/operator 可管理自己文件、跨用户隔离）、**内置页（作业/编辑器/运行历史/节点目录/文件管理/插件管理/设置）、设置页全角色可访问（非 admin 仅插件设置/空态/不请求管理 API）、外部页面被设置引用时隐藏主侧栏入口（首次加载中不渲染避免闪烁；错误/设置不可用 fail-open；直达 /ext 保留）、插件页单一内置折叠组与第三方平铺、Cron 运行安排与客户端校验、节点配置 x-help Tooltip/长描述不内联、组件开关与依赖/占用安全提示、设置页内置分区与插件设置 iframe、插件扩展宿主 iframe 页面/nav-ext-***、插件向导、用户/审计） |
| `playwright.config.ts` | Playwright 配置（webServer 自动起隔离后端并托管 `apps/web/dist`） |
| `package.json` | 仅 E2E 工具依赖（`@playwright/test@1.60.0`、`yaml`），独立于根 pnpm workspace |

测试报告写到 `reports/tests/`（根 `.gitignore` 已忽略 `reports/`）。

## 测试文件索引

最近验证计数：**26 个契约文件 + 6 个插件文件 + 3 个迁移文件 + 1 个工具文件 = 36 个独立测试文件**；**12 个 E2E spec = 36 条用例**（全部公开用例通过、无跳过）。带尾斜杠的独立命令报告 **35 passed / 1 skipped 文件（36）**、**207 passed / 1 skipped 用例（208）**；唯一跳过为未设置 `EPS_MIGRATION_EXPORT_DIR` 时的 `tests/migration/private-rehearsal.test.ts`。根 `vitest run` 总计 **117 passed / 2 skipped 文件（119）**、**929 passed / 2 skipped 用例（931）**——第二个跳过文件是 env-gated 的 `plugins/external/feishu/tests/live.test.ts`（`EPS_FEISHU_LIVE_TEST=1`）。主要包测试包含 `packages/core/tests`（11 文件 / 106 用例）、`apps/server/tests`（23 文件 / 96 用例）、`apps/cli/tests`（4 文件 / 24 用例）、`apps/web/tests` Web 单测（23 文件 / 235 用例；以 `apps/web/DESIGN.md` 为准）、`packages/plugin-tooling/tests`（7 文件 / 76 用例）、`plugins/builtin/general/tests`（7 文件 / 89 用例）、`plugins/builtin/scheduler/tests`（1 文件 / 1 用例）与 `plugins/external/feishu/tests`（7 文件 / 95 通过 + 1 跳过）。

插件按内置/外置分目录放在 `plugins/` 下（`@epscheduler/plugin-*` 包名不变）：内置包为
`plugins/builtin/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`
（`general` 是默认加载的通用节点包；`nodes`、`assets`、`jobs`、`runs`、`backfill`、`alerts`、
`scheduler`、`catalog`、`admin` 是供 `apps/server` 导入的私有 workspace 模块），仓库内的
外置/可安装插件为 `plugins/external/feishu`。`plugins` 与 `settings` 为无独立包目录的
metadata-only 内置项。`@epscheduler/core` 只保留基础服务实现与 `feature-shared`
（admin/scheduler 代码位于 `plugins/builtin/admin`、`plugins/builtin/scheduler`）；`packages/`
只剩 `core`、`sdk` 与 `plugin-tooling`（`@epscheduler/plugin-tooling`，原 `plugin-kit`；CLI
命令名不变）。`pnpm-workspace.yaml` 包含 `plugins/builtin/*` 与 `plugins/external/*`；
plugin-tooling 的发现逻辑仍兼容旧 `packages/*`/`plugins/*` 扫描。`apps/server` 的
`build:deps` 构建 plugin-tooling、builtin general 与九个内置包；部署时按包名把构建后的
`@epscheduler/plugin-*` `dist` 复制到 `node_modules`。这些内置 workspace 包不是可安装
插件 bundle，测试只安装外部 fixture/bundle。长期项覆盖：`packages/core/tests/secrets-triggers.test.ts`（SecretReader 节点/钩子冻结只读门面、SecretProvider 优先级/冲突/disposer、TriggerProvider 生命周期/冲突/disposer、`triggersPlugin`、运行 status/triggerType 过滤与 `plugin` 触发）、`apps/server/tests/long-term.test.ts`（SecretReader/Provider、根 triggers/关闭、`/api/ext/ui`/`pages`/`slots` 角色过滤与元数据、slot 校验/清理、registerSlot owner 生命周期、运行 HTTP 过滤/`plugin` 运行）、`apps/web/tests/polling.test.ts`（告警 15 秒可见性轮询、隐藏暂停/恢复/清理、ack 跳过、最后刷新）与 `apps/web/tests/slots.test.ts`（SDK type-only 契约复用、内置/外部 slot kind、角色、iframe URL/postMessage 协议、mock 辅助与角色）。`tests/contract/extensions.test.ts` 也覆盖扩展页面/slot 角色白名单与 `GET /api/ext/slots`。

**契约（`tests/contract/`，26 个文件）**

- **认证 / 作业 / 运行**：`auth-rbac.test.ts`（health、登录/会话、CSRF、RBAC 矩阵、admin-only 路由、自助改密：原密码校验、保留当前会话/撤销其他会话与审计）、`jobs-lifecycle.test.ts`（作业 CRUD/code 规则、草稿、validate、发布/回滚修订、启停/删除、export/preview/apply 往返）、`runs.test.ts`（test/real 运行、触发类型、重试、超时、停止、retry-failed、节点输出/日志、run 查询）、`conditions-variables.test.ts`（条件边/表达式与变量命名空间）、`webhook.test.ts`（含禁用作业的 webhook 触发、token 轮换、参数）、`events.test.ts`（登录态 SSE 与 run/node/log 事件）、`scheduler.test.ts`（interval/cron 时区调度、启停、并发策略）、`cron-schedule.test.ts`（5 字段 cron + 可选 6 字段秒、`invalid_cron`、enable 非法草稿 422 且状态不变、时区 `nextRunAt`/禁用 null）、`host-version-pin.test.ts`（主版本 hostVersion 不符 409、同主版本允许、test 不受限）、`restart-recovery.test.ts`（SIGKILL/SIGTERM 持久化、运行中中断、调度恢复）、`audit-redaction.test.ts`（admin-only 分页审计、无秘密泄漏）。
- **节点 / 插件 / 设置**：`nodetypes-system.test.ts`（节点目录、认证、系统信息/统计）、`nodes-general.test.ts`（general command/code/script/http_request test/real 通道、Python/JavaScript/TypeScript 运行时与 runtime 命令；admin 个人资产夹具）、`runtime-environments.test.ts`（`GET /api/runtime-environments` 默认项、`EPS_RUNTIME_ENVS` 自定义项/去重/忽略非法项）、`node-xhelp.test.ts`（general 13 节点 / 99 处运行时条目（97 个定义处）：非空单行 x-help ≤60 字、完整 description 保留、关键字段覆盖）、`plugins-builtin.test.ts`（12 内置顺序/元数据/17 键 `PluginInfo` 与精确组件清单含 assets `web:files`→`api:assets`、内置只读写保护）、`component-toggles.test.ts`（组件启停 API/审计/错误码、API 路由分组门控、父插件停用开关、外部 fixture）、`component-safety.test.ts`（requires 矩阵、409 `component_required_by`/`component_dependency_unavailable`、插件级依赖规则、节点占用保护、持久化组件状态）、`component-safety-install.test.ts`（安装/回滚/init 组件依赖校验、零扩展 ghost 清理）、`fine-grained-plugins.test.ts`（12 内置拆分、依赖顺序、路由分组 404/恢复、内核壳、个人资产 read 能力）、`admin-plugin.test.ts`（admin 内置、`/api/users*`、`/api/system/audits`、CSRF/RBAC）、`settings-groups.test.ts`（17 键无 `group`；registerSettings/`GET /api/ext/settings` 12 键形状、校验/冲突/disposer、组件门控、排序）、`extensions.test.ts`（插件 v2 通用运行时：页面/静态/API/CSRF/能力/CLI/停用卸载重启清理；core accounts 已移除）。
- **个人资产 / 运行时身份**：`assets-code.test.ts`（个人 GET/PUT `/api/assets/code`：四角色自有文件、跨用户隔离含 admin 被拒、CSRF/Bearer、路径/symlink/类型/文本/大小限制、审计、admin 触发 real 时 publisher=editor、Python/JavaScript/TypeScript code/script 与同目录 import）、`code-assets-list.test.ts`（个人根列表 `GET /api/assets/code/files`：仅自己支持扩展名、码点排序、UTF-8 bytes/ISO modifiedAt、无 content/sha、非代码/symlink 忽略、更新；DELETE 204 + `asset.delete` 审计及缺 path/坏路径/symlink/扩展名/不存在用例；四角色自有 CRUD、跨用户 404 无泄漏/不改、同路径独立、cookie CSRF/Bearer；`web:files`/`web:job-editor` 依赖与组件/插件 404 恢复）、`assets-runtime-isolation.test.ts`（test/retry=发起人；real=最新 revision 发布人，覆盖 code 与 script；A/B 同逻辑路径；publisher A→B revision 切换；admin/他人触发 real 仍用 publisher；viewer/operator 自有文件但不可建作业）。

**插件（`tests/plugins/`，6 个文件）**：`plugin-install.test.ts`（离线 bundle/多包选择/摘要/confirm/安装失败）、`plugin-lifecycle.test.ts`（启停/卸载、修订钉住、运行中保护）、`plugin-versions.test.ts`（版本切换/回滚/active 版本）、`plugin-restart.test.ts`（重启持久化）、`plugin-github.test.ts`（假 GitHub resolve/install/失败/token 不泄漏）、`plugin-feishu.test.ts`（plugin-feishu 1.2.2：4 节点 / 41 条 x-help ≤60 且 description 保留；对本地假飞书的 message/sheets/bitable_read/bitable_write、空行拒绝、凭据/脱敏）。

**工具（`tests/tools/`，1 个文件）**：`release-plugin.test.ts`（零依赖发布流水线：确定性打包/索引、清单/README/files/symlink 校验、dirty-git 防呆、`--check-only`、假服务部署/激活/回滚/恢复、token 脱敏、CLI 参数校验）。

**迁移（`tests/migration/`，3 个文件）**：`legacy-import.test.ts`（公开合成 YAML 对拍：preview/apply/export/re-import、token 语义、事务/重复/非法用例、legacy `python→runtime` 归一；admin 个人资产夹具）、`user-assets-migration.test.ts`（旧 assets 根启动一次性迁移：eligible admin/editor ∪ `job_revisions.created_by`、不覆盖已有、跳过 symlink/非普通/不安全、非代码也复制、marker `.legacy-assets-migrated-v1` JSON 摘要、删除副本重启不复活、legacy 源不再被个人 API 服务）、`private-rehearsal.test.ts`（私有演练，未设置 `EPS_MIGRATION_EXPORT_DIR` 时跳过）。

**辅助模块**：`tests/helpers/` — `harness.ts`（隔离实例生命周期、入口覆盖、复用 dataDir 重启、日志）、`suite.ts`（单文件隔离实例+admin 客户端）、`client.ts`（Cookie/CSRF/Bearer HTTP 客户端）、`accounts.ts`、`fixtures.ts`（draft/节点夹具）、`builtin-plugins.ts`（17 键 `PluginInfo` 无 `group`、12 个内置规格、`BUILTIN_COMPONENTS` 含 assets `web:files` requires `api:assets`）、`cron-time.ts`、`sse.ts`、`plugin-fixtures.ts`、`extension-fixtures.ts`、`fake-github.ts`、`fake-feishu.ts`；`tests/e2e/helpers.ts` — `expandBuiltinPlugins`/`collapseBuiltinPlugins`、`safeId`、`inputFor`、`apiLogin`、`uiLogin`、`makeDraft`、`waitRunViaApi`、`confirmModal`、`unique`、`readFixtureInfo`。

## 隔离实例约定

所有后端测试通过 `tests/helpers/harness.ts` 以**子进程**启动独立实例，退出即清理：

- 入口：`EPS_SERVER_ENTRY`（可选，相对仓库根）覆盖入口；否则 harness 优先构建产物（`apps/server/dist/index.js`、`apps/server/dist/main.js`），再退回 `node --import tsx apps/server/src/index.ts`（或 `src/main.ts`）源码直跑，无需先构建。
- 环境变量（只传最小集合；**不继承外部 `EPS_*`**，避免误连生产数据/凭据）：
  - `EPS_DATA_DIR`：每次 `mkdtempSync` 新建临时目录（含 SQLite `eps.db`、运行制品、插件版本目录）；重启测试复用同一目录。
  - `EPS_PORT`：自动分配的本机空闲端口；`EPS_HOST=127.0.0.1`。
  - `EPS_ADMIN_USERNAME=admin`、`EPS_ADMIN_PASSWORD=Test-Admin-Pass-2026!`（仅测试实例种子管理员）。
  - `NODE_ENV=test`；调度测试加 `EPS_SCHEDULER_TICK_MS=100`；插件测试注入 `EPS_GITHUB_API_BASE`（本地假 GitHub）与假 `EPS_GITHUB_TOKEN`（仅验证不泄露）；飞书测试注入 `EPS_FEISHU_BASE_URL` / `EPS_FEISHU_APP_ID` / `EPS_FEISHU_APP_SECRET` 指向本地假服务；运行环境测试注入 `EPS_RUNTIME_ENVS`；E2E 自起本地假 GitHub（`EPS_GITHUB_API_BASE`）与生成的夹具 release。
- 就绪判定：轮询 `GET /api/health` 返回 `{status:"ok"}`（上限 30s）；提前退出或超时会打印子进程日志。
- 停止：`SIGTERM` 优雅退出（5s 超时后 `SIGKILL`）；`SIGKILL` 用于崩溃恢复测试。
- 手工等价启动示例：

```bash
TMP_DATA=$(mktemp -d)
EPS_DATA_DIR="$TMP_DATA" EPS_HOST=127.0.0.1 EPS_PORT=19434 \
EPS_ADMIN_USERNAME=admin EPS_ADMIN_PASSWORD='Test-Admin-Pass-2026!' \
node --import tsx apps/server/src/index.ts
# 或构建后：pnpm --filter @epscheduler/server build && node apps/server/dist/index.js
curl -s http://127.0.0.1:19434/api/health
```

## 运行黑盒契约 / 插件 / 迁移 / 工具测试

在仓库根目录执行；根 `vitest.config.ts` 已包含 `tests/**/*.test.ts`：

```bash
# 全部（含各包自身测试）
pnpm test

# 仅独立黑盒契约
pnpm exec vitest run tests/contract
# 仅插件安装/生命周期
pnpm exec vitest run tests/plugins
# 仅公开迁移对拍
pnpm exec vitest run tests/migration
# 仅发布流水线工具测试
pnpm exec vitest run tests/tools
# 单文件
pnpm exec vitest run tests/contract/auth-rbac.test.ts

# 独立套件（仅公开测试；通用 private-rehearsal 默认跳过）
pnpm exec vitest run tests/contract/ tests/plugins/ tests/migration/ tests/tools/ --fileParallelism=false
```

说明：

- 最近验证计数：**35 passed / 1 skipped 文件（36），207 passed / 1 skipped 用例（208）**。只跑 `tests/` 请用带斜杠的路径（`tests/contract/ tests/plugins/ tests/migration/ tests/tools/`）；不带斜杠时 `tests/plugins` 子串还会命中 `apps/web/tests/plugins.test.ts`（27 条 web 单测）。唯一跳过为未设置 `EPS_MIGRATION_EXPORT_DIR` 时的 `tests/migration/private-rehearsal.test.ts`。根 `vitest run` 还包含各包与插件测试，报告 **117 passed / 2 skipped 文件（119）、929 passed / 2 skipped 用例（931）**，其中 `plugins/external/feishu/tests/live.test.ts` 由 `EPS_FEISHU_LIVE_TEST=1` 门控，默认跳过。
- 输出计数包含被跳过的私有迁移演练（未设置环境变量时 `skipped`）以及由环境变量门控的真实飞书测试（未设置 `EPS_FEISHU_LIVE_TEST=1` 时跳过）。
- 测试失败信息会带实际 HTTP 状态/响应体或子进程日志；`waitFor` 超时会打印最后观察值。
- 运行期使用短轮询（80–120ms）与短间隔（1s interval），单个测试通常 < 10s；超时上限 30–90s。
- 依赖 Playwright 的 E2E 不在 `pnpm test` 内（`tests/e2e/*.spec.ts` 不匹配 `*.test.ts`）。

## 运行浏览器 E2E（Playwright）

环境：E2E 使用 `@playwright/test@1.60.0` 与 Chromium；依赖位于 `tests/node_modules`（`tests/package.json`），不改根配置。若缺少对应版本的 Playwright 浏览器缓存，可为该版本安装 Chromium（`pnpm --dir tests exec playwright install chromium`）或用 `PLAYWRIGHT_BROWSERS_PATH` 指向已有缓存；否则无需下载大体积浏览器。

```bash
# 首次：安装 tests 独立依赖（仅 @playwright/test 与 yaml）
npm --prefix tests install --no-audit --no-fund

# 一键运行：先构建 apps/web/dist，再起隔离后端（默认 127.0.0.1:4180）并跑用例
node tests/e2e/run-e2e.mjs
# 公开套件全量（36 tests / 12 specs）→ 36 passed，无跳过
EPS_E2E_SKIP_BUILD=1 node tests/e2e/run-e2e.mjs
# 只跑子集：EPS_E2E_GREP 或透传 Playwright 参数（-g）；自定义端口
EPS_E2E_GREP='登录' EPS_E2E_SKIP_BUILD=1 node tests/e2e/run-e2e.mjs
EPS_E2E_PORT=4392 EPS_E2E_SKIP_BUILD=1 node tests/e2e/run-e2e.mjs -g '作业全流程'
```

- `tests/e2e/run-e2e.mjs` 在未设置 `EPS_E2E_SKIP_BUILD=1` **或** `EPS_WEB_DIST/index.html` 不存在时执行 `pnpm --filter @epscheduler/web build`，随后以 `tests/playwright.config.ts` 运行并透传额外 CLI 参数。`webServer` 执行 `node --import tsx tests/e2e/server-for-e2e.ts`：生成合成插件夹具 release、起本地假 GitHub、起隔离后端并托管同源 SPA。环境变量：`EPS_E2E_PORT`（默认 `4180`，同时改变 Playwright baseURL）、`EPS_E2E_BASE_URL`（可选 baseURL 覆盖）、`EPS_E2E_DATA_DIR`（默认 `<tmpdir>/eps-e2e-data-<port>`）、`EPS_WEB_DIST`（默认 `apps/web/dist`）、`EPS_E2E_ADMIN_USERNAME`/`EPS_E2E_ADMIN_PASSWORD`（默认 `admin`/`Test-Admin-Pass-2026!`）、`EPS_SERVER_ENTRY`（可选服务入口覆盖）、`EPS_SCHEDULER_TICK_MS=200`。并写 `reports/tests/e2e-fixture.json` 供测试读取。
- 结果：`reports/tests/playwright-results.json`、HTML 报告 `reports/tests/playwright-html/`、失败 trace/截图在 `reports/tests/playwright-artifacts/`。
- 前置条件：`apps/server` 可启动且支持 `EPS_WEB_DIST` 托管；`apps/web` 构建通过（或用 `EPS_WEB_DIST` 指向预构建产物并设置 `EPS_E2E_SKIP_BUILD=1`）。缺少 Web 构建时 `server-for-e2e.ts` 以明确错误退出（exit 3）；Web 构建失败时 `run-e2e.mjs` 以构建退出码中止。
- 旧版浏览器缓存路径可用 `PLAYWRIGHT_BROWSERS_PATH` 指向别的缓存目录；不要为了跑测试下载大体积浏览器。

E2E 覆盖（选择器以 `data-testid` 为主，来源 `web-dev` 冻结的 UI 约定；当前共 **36** 条、12 个 spec 文件，公开用例全部通过、无跳过）：

覆盖说明：新增的运行过滤、告警自动刷新、外部 slot/postMessage 与页面 roles 由 Web 单测覆盖，尚未加入浏览器 E2E。

1. `auth.spec.ts`：未登录重定向、错误密码提示、管理员登录/刷新保持会话/退出登录、只读用户无管理入口、从用户菜单修改自己的密码（校验、原密码错误、成功、新密码登录）。
2. `job-lifecycle.spec.ts`：建作业 → 编辑器加节点 → 保存 → 校验 → 发布 → 测试运行 → 启用 → 真实运行 → 运行历史。
3. `runs.spec.ts`：长运行停止（确认弹窗）→ 终态取消（`run-stop` 终态禁用/隐藏）；失败运行重试（`retry-failed` 确认弹窗→新 run）；运行列表到详情。
4. `catalog-plugins-system.spec.ts`：节点目录搜索/详情（含 `general.code`「代码」/`general.script`「脚本」展示名）；编辑器选择 `general.code` 后真实后端 schema 渲染语言/运行环境下拉（Python；切 JavaScript 切 Node）；插件页紧凑列表 + 详情抽屉：general 行只读无启停/切换/卸载按钮、详情 `plugin-builtin-notice-*` 与 13 个 general 节点（glue 展示名「字段映射」）、四写操作 409；admin 行详情仅「停用」→ 停用确认后 `nav-settings` 仍可用（settings 插件不可停用）；直访 `/system` 重定向 `/settings`，admin 停用时内置系统分区消失并显示空态；users/audits 404（含匿名/Bearer admin）、health/info/stats/plugins/ext 正常 → 重新启用恢复分区/API；**细分 12 内置/依赖/分组/兜底**：概览 `共 12 个插件（内置 12 个）`、`plugin-group-builtin` 内单一折叠按钮 `plugin-builtin-toggle`「内置插件」/计数 `12 个`、默认 `aria-expanded=false` 且 `plugin-builtin-content` 不在 DOM、展开后 12 个内置行平铺（无子分组）；无 `plugin-group-third-party`/「第三方插件」分组标题，无第三方时显示轻量 `plugin-third-party-empty`「还没有安装其他插件」「安装后会显示在这里。」；jobs 详情 `plugin-requires-*` 展示「节点注册表」「代码资源」、无 rollback/remove；UI 停 jobs 被依赖 409 → `.ant-message` 显示 `required by active plugins`/「被以下插件依赖」+ runs/scheduler、行仍启用；按 scheduler→backfill→alerts→runs→jobs→assets→catalog→admin 停用后 admin 的 `/`/`/jobs`/`/runs`/`/catalog`/`/jobs/new` 兜底 `/plugins`，`/system` 重定向 `/settings`（空态）；API 分组（jobs/runs/nodetypes/runtime-environments/assets/users/audits/公开 webhook）404 not_found、内核 health/auth/plugins/ext/system info|stats 正常；viewer 兜底 `/settings` 并显示 `settings-empty`，无业务/plugins 导航；缺依赖启用 409 后按 assets→catalog→jobs→runs→backfill→alerts→scheduler→admin 恢复 12 active、页面/API 恢复、viewer `/` 回 `/jobs`；**同 id 外部替换 E2E**：停 scheduler→backfill→runs→jobs 后安装 `@fixture/plugin-jobs` active → 概览 `共 13 个插件（内置 12 个）`、builtin 组 12 行 + `.plugin-third-party-list` 1 行（内置 jobs 停用 + 外部插件 active，无第三方分组标题）、`nav-ext-jobs-home` iframe/API 可用、`/api/jobs` 404、启用内置 jobs 409 `plugin.extension_id_conflict`；停外部后 nav-ext 消失、按序启用内置 jobs/runs/backfill/scheduler 恢复 `nav-jobs`/`jobs-table`/`/api/jobs`、卸载外部后回到 `共 12 个插件（内置 12 个）` + `plugin-third-party-empty` 轻量空态；插件向导（假 GitHub 解析→选单包→安装→行出现/其他包不存在/行无按钮→抽屉内停用→启用→单版本切换版本禁用→卸载勾选确认 204/抽屉关闭/行消失/内置行保留/刷新只有内置行）；系统信息/用户创建/审计表格。
5. `asset-editor.spec.ts`：在线代码编辑（真实隔离后端）4 条——`general.code` 添加节点后 raw `node-config-module_path` 隐藏、`node-asset-section` 显示空态「还没有代码文件」+ 上传/选择已有/在线编辑按钮；点「在线编辑」弹窗标题「在线编辑代码文件」、文件名输入默认显示 `<nodeKey>.py`（文件名语义，保存目标仍是 `jobs/<nodeKey>.py`）→ 输入代码保存 → 弹窗关闭、`node-asset-current-path` 显示完整路径 `jobs/<nodeKey>.py` → 保存草稿/检查通过 → 发布并真实运行验证代码生效 → 重开内容保留 → 修改后 Ctrl+S 保存再次运行读新内容；`general.script` 在 819×614 视口经响应式属性抽屉打开编辑器（raw `node-config-path` 隐藏、空态「还没有脚本文件」），弹窗标题「在线编辑脚本文件」、保存 `scripts/<nodeKey>.py` 并发布真实运行；冲突场景（API 先改动文件 → UI 保存收到 409 → 显示冲突提示且不覆盖服务端内容 → 确认重新读取最新内容）；只读角色（viewer）文件区可见 `node-asset-section` 且显示当前路径 `jobs/viewer_demo.py`，无上传/选择已有/在线编辑按钮、无 raw path 输入、也无管理我的文件入口。（可编辑节点的文件区/picker 显示「仅显示你自己的文件」+「管理我的文件」入口由 `asset-upload.spec.ts` 与 `files-manager.spec.ts` 覆盖。）
6. `extensions.spec.ts`（基于 `extension-fixtures.ts` 通用 fixture）：共享 E2E server 上验证无扩展插件时无 `nav-ext-*`/`nav-accounts`、直访 `/ext/example/accounts` 重定向 `/jobs` 无宿主、旧 `/accounts` 为 NotFound、扩展 API 404；安装通用 fixture 后出现「演示页」「第二页」导航（`nav-ext-demo-home`/`nav-ext-demo-second`），点击进入 `/ext/demo/home` 的 `ext-page-host` + `ext-page-iframe`（title/src/sandbox 正确），iframe 内静态 HTML 渲染 `demo-extension-home-marker`；直访第二页渲染对应标记；插件 API `/api/ext/api/demo/ping` 带登录态可用、静态资源 JS MIME 正确；内置 admin 停用期间该外部 iframe 页面/API/nav 仍可用（重新启用 admin 恢复），停用插件后刷新入口消失、直访重定向、API/assets 404；重新启用入口与 iframe 恢复；停用并卸载后入口/API 清理。
7. `component-toggles.spec.ts`：插件页单一内置折叠组/第三方平铺 + 组件级开关——概览 `共 12 个插件（内置 12 个）`、`plugin-group-builtin` 计数 12 个（单一折叠组展开后 12 行）、无 `plugin-group-third-party`；无第三方时轻量 `plugin-third-party-empty`「还没有安装其他插件」「安装后会显示在这里。」；jobs 详情 `plugin-components` 组件行 `plugin-component-web:job-editor`/`web:jobs`/`api:jobs`/`api:transfer`/`api:webhooks`（label/类型 Tag 页面/接口/id）→ 切换 `plugin-component-toggle-epscheduler-plugin-jobs-web-jobs` 停用：toast「已停用组件「作业列表」」、行/开关更新、`nav-jobs` 即时消失（抽屉保持开），关闭后 `/jobs` 与 `/` 兜底 `/runs`；启用恢复 `nav-jobs`/`jobs-table`；`web:job-editor` 独立：停用后 `nav-jobs` 仍在、`/jobs` 列表正常、`/jobs/new` 兜底 `/jobs`，启用后 `editor-canvas` 恢复；`api:jobs` 被 web:jobs/web:job-editor 依赖：直接停用 409（toast「被以下组件依赖」+「@epscheduler/plugin-jobs 的 web:job-editor/web:jobs」、开关保持启用），先停 web:jobs/web:job-editor 后可停用（`/api/jobs` 404），反序启用 web:job-editor 被 409「缺少依赖组件：api:jobs」拒绝，按 api:jobs→web:job-editor→web:jobs 恢复；`web:system` 已移除：设置页归只读 `web:settings`（settings 插件），停用 admin 只移除其 API，设置页保持可用；`web:plugins` 行标注「不可停用」且开关 disabled、plugins 插件无启停按钮；父插件 catalog 停用后组件开关 disabled + `plugin-components-disabled-hint-*` 提示，重新启用恢复；1024×768/819×614 分组页与组件抽屉无横向溢出；console/pageerror 0；general 插件级只读但 `node:general.command` 组件开关可切（停用后节点目录搜索 `general.command` 无卡片，恢复后出现）；安装外部 fixture 后概览 `共 13 个插件（内置 12 个）`、`.plugin-third-party-list` 1 行/外部详情组件（web:home/second、API、CLI）、停用 `web:home` 后 `nav-ext-demo-home` 消失而 `nav-ext-demo-second` 保留、恢复后回来；卸载 fixture 后恢复 `plugin-third-party-empty` 轻量空态与摘要 `共 12 个插件（内置 12 个）`。
8. `component-safety.spec.ts`：组件启停安全 E2E——jobs 详情组件行 `plugin-component-requires-web:jobs`「依赖：API jobs」/`plugin-component-requires-web:job-editor`「依赖：API assets、API catalog、API jobs」且 `plugin-component-requires-api:jobs` 不渲染；停 api:jobs 被 409 拒绝（toast「被以下组件依赖」+「@epscheduler/plugin-jobs 的 web:job-editor/web:jobs」，开关保持启用）；先停 web:jobs、web:job-editor 后停 api:jobs 成功（`/api/jobs` 404）；反序启用 web:job-editor 被 409「缺少依赖组件：api:jobs」拒绝且开关保持 false；按 api:jobs→web:job-editor→web:jobs 恢复（`/api/jobs` 200）；插件级停 catalog 被 jobs web:job-editor 阻止（toast「被以下组件依赖」+「@epscheduler/plugin-jobs 的 web:job-editor」，抽屉/插件保持已启用）；发布引用 `general.condition` 的作业后，general 详情停用 `node:general.condition` 被 409 拒绝（toast「被作业/运行引用」「节点 general.condition」「作业：<code>」，开关保持启用），未引用的 `node:general.command` 可停用/恢复。
9. `settings-and-groups.spec.ts`：插件页内置分组折叠——单折叠按钮 `plugin-builtin-toggle`（「内置插件」/`12 个`）默认 `aria-expanded=false`、`plugin-builtin-content` 不在 DOM、12 行不可见；无旧子分组 testid（节点与资源/作业与运行/系统管理）与无第三方分组标题/计数/空态；无第三方时轻量 `plugin-third-party-empty`「还没有安装其他插件」「安装后会显示在这里。」；点击展开 12 个内置行平铺、再点击折叠；键盘 Enter 展开/Space 折叠；`expandBuiltinPlugins` 展开 12 行；刷新恢复折叠；安装 fixture 后 `.plugin-third-party-list` 行无需展开即出现（`aria-label="已安装的插件"`）、卸载后回轻量空态；设置页——**所有已登录角色可访问**：admin 看到 `nav-settings`/`/settings` 内置 `system-tab-info`/`system-tab-users`/`system-tab-audit`（role=tab，点击+ArrowDown 切换，用户/审计面板与 `user-create` 保留）及插件分区；viewer 也可见 `nav-settings` 并打开 `/settings`，但仅插件设置——当前无插件设置时显示 `settings-empty`「暂无可配置的设置」「目前没有可配置的插件设置。」、无 `system-tab-*`/`user-create`、`?tab=users|audit` 回退空态、旧 `/system?tab=users` → `/settings?tab=users` 仍空态；viewer 请求跟踪确认不请求 `/api/users`、`/api/system/audits|info|stats`、`/api/health` 等管理 API；停用 admin 插件 → admin 内置系统分区消失、设置页仍可用并显示空态（admin 与 viewer），重新启用 admin 后恢复；819 无横溢、console/pageerror 0。
10. `cron-and-xhelp.spec.ts`：Cron 运行安排——作业设置 `settings-schedule-kind` 选择「Cron 定时」→ `settings-cron` 输入始终可见（默认 `0 8 * * *`）、`settings-cron-preset` 快捷预设（每天 02:00 → `0 2 * * *`）、`settings-cron-preview` 显示接下来 3 次运行、`settings-cron-help` 信息图标键盘聚焦显示 Tooltip（常用 5 段：分 时 日 月 周 + 6 段/时区说明）；非法表达式 `61 * * * *` → `settings-cron-error`（role=alert）可见、预览隐藏、保存/检查被客户端阻止（无 PUT/validate 请求 + `.ant-message` 提示先修正）；合法自定义 `*/15 * * * *` → 错误消失/预览 3 条/保存 PUT 200 并写入草稿、重开编辑器 Cron 选项/表达式/预览保留；节点配置 x-help——`/jobs/new` 添加 general.code 后 `inspector-tab-node`（raw `module_path` 已隐藏，无「模块路径」输入/信息图标、长 description 不内联；`node-asset-section` 可见）的「入口函数」「函数参数」显示信息图标（aria-label「入口函数说明」「函数参数说明」、testid `node-config-entry-help`/`node-config-params-help`），键盘聚焦/悬停显示 `.ant-tooltip` 精简 x-help（「入口函数名，如 main 或 Task.run；需在代码中定义。」「传给入口函数的参数（键值对）；与上游同名时以这里为准。」）；入口函数/函数参数长技术 description 不再内联；`node-open-asset-editor` 保持可见。
11. `asset-upload.spec.ts`：代码/脚本文件上传与选择 4 条——(1) `general.code`：raw path 隐藏/空态；上传 `.js` 到 Python 节点扩展名不匹配、>512KiB、非 UTF-8、含 NUL 均显示 `node-asset-error` 且不发起 PUT；合法 Python 文件上传到 `jobs/<basename>`（PUT body `{path, content, expectedSha256:null}`）、`node-asset-current-path` 回填、成功提示「已上传并选用『<file>』」、文件进入 `GET /api/assets/code/files`；填入口函数 → 保存草稿/检查通过/重开保留；同名上传显示 `code-asset-overwrite-confirm`（标题「覆盖已有文件『<file>』？」+ 覆盖全部内容/其他作业/无法恢复说明），默认焦点 `code-asset-overwrite-cancel`，Esc 取消与点击取消均不改服务端内容/路径且无 PUT；点危险按钮「覆盖文件」`code-asset-overwrite-ok` → PUT 带当前 `expectedSha256`、内容/sha 更新生效；模拟 PUT 404（资源组件停用）→ 人话错误「文件上传功能当前不可用…代码资源组件可能未启用」+ 路径不变；解除后重试同一文件成功并回填新路径。 (2) `general.script`（819×614）：raw path 隐藏/空态「还没有脚本文件」/按钮可见；`.js` 扩展名不匹配无 PUT；合法 Python 上传到 `scripts/<basename>` → 保存草稿 → 检查/发布/真实运行 stdout 输出上传脚本内容。 (3) picker：`node-asset-pick` 打开 `code-asset-picker`，延迟 `/api/assets/code/files` 显示 `code-asset-picker-loading`；列表仅 `.py`（当前 Python）—`.mjs/.js/.ts` 不出现，提示「仅显示你自己的文件 · 仅 .py 文件（当前语言：Python）」；搜索命中一个/无结果 `code-asset-picker-no-results`/清空恢复；选中 `.py` 关闭 picker 并回填 `config.module_path`、保存草稿 API 验证、重开保留；新上传文件无需刷新即可在 picker 看到；列表接口 500 → `code-asset-picker-error`「加载文件列表失败」+ `code-asset-picker-retry`，解除后重试恢复列表；列表空 → `code-asset-picker-empty`「你还没有代码文件」「先上传一个，或到「文件管理」中新建。」。测试 4：隐藏路径校验错误仍可见——缺 `module_path` 的 `general.code` 草稿校验失败后 `node-asset-path-error` 显示路径/module 错误且 raw 输入仍不存在，节点问题区仍可见。
12. `files-manager.spec.ts`：个人文件管理 `/files`（`nav-files`，所有已登录角色；3 条；行带 `files-row-<slug>` 与权威定位属性 `data-path="files/..."`）——(1) admin：标题/说明、运行身份 InfoTip（`files-runtime-help`：测试运行用当前操作人文件；正式/定时/外部触发用作业发布人文件）；延迟加载→列表、500 错误+`files-retry`、空态 `files-empty`、搜索命中/无结果/清空、上传校验（扩展名/超512KiB/非UTF-8/NUL → `files-upload-error` 且无 PUT）、合法上传 `files/<basename>`（行内文件名/路径/语言/大小/时间）、同名覆盖确认（`files-overwrite-confirm` 默认焦点 `files-overwrite-cancel`、Esc/取消不改内容、danger `files-overwrite-ok` PUT 带旧 sha 覆盖生效）、固定路径在线编辑（标题「在线编辑文件」，无 `asset-editor-path`/`asset-editor-load`，`asset-editor-locked-path` 显示文件名+完整路径；未保存关闭确认默认「继续编辑」/danger「放弃修改并关闭」；保存后列表刷新；API 并发改动 → 409 `asset-editor-error` 不覆盖 → 重新读取最新）；819×614 删除确认（`files-delete-confirm` 默认焦点取消/Esc/取消不改/`files-delete-ok` 204 → 行消失/API 404；弹窗 footer 在视口内）。(2) viewer/operator 可管理自己文件：viewer 上传/固定路径编辑/同逻辑路径与 admin 不同内容独立/删除自己的文件/不能新建作业；operator 上传/删除自己的；admin 看不到 viewer/operator 独有文件；NodeAssetSection `node-asset-manage-files` href `/files`，picker 文案「仅显示你自己的文件」「只列出你自己的文件」，只列 admin 自己的逻辑路径（含 `jobs/...`/`files/...`；同名共享路径显示 admin 自己的行；不含 viewer 独有文件），`node-asset-picker-manage-files` 跳转 `/files`。(3) 禁用 `web:files` 组件 → `nav-files` 消失、`/files` 兜底 `/jobs`，恢复；assets 插件按依赖链 scheduler→backfill→runs→jobs→assets 停用 → `nav-files` 消失、`/files` 兜底其他内置页；按 assets→jobs→runs→backfill→scheduler 恢复后导航/页面回来。
- 注意：不要在 E2E 运行时并发执行 `pnpm --filter @epscheduler/web build`（Vite 清空 `apps/web/dist` 的瞬间会让 SPA fallback 短暂返回 404 JSON，导致 `/runs/...`、`/system` 等深链失败）；先构建完成并确认无并发 build 后再跑。

## 插件本地夹具（无外网）

`tests/helpers/plugin-fixtures.ts` 完全独立生成符合 `docs/plugin-spec.md` 的夹具（不依赖 `packages/plugin-tooling`）：

- 临时目录内 `package/package.json` + `package/dist/index.js`（ESM Cordis 插件，`inject:['nodes']`，`ctx.effect(() => ctx.nodes.register(...))`）→ `tar` 打成 npm 风格 `.tgz`（`package/` 顶层）→ 计算 SHA-256 → 写 `eps-plugins.json`。
- 本地安装走 `POST /api/plugins/install-bundle`（`path` 为服务端本地 release 目录或 `.tgz`，`expected` 绑定所选包的索引 commit 与 tarball 摘要 `{commit, sha256}`）；`POST /api/plugins/resolve-bundle`（admin 扩展端点）可先取候选与摘要。
- GitHub 路径测试用 `tests/helpers/fake-github.ts` 起本地假 GitHub API，并通过 `EPS_GITHUB_API_BASE` 注入；覆盖 resolve(latest/tag)、install(expected commit/sha256)、index 非法、index/release commit 不一致、无 release、私有/不存在仓库、不可达、token 不泄露。
- 飞书插件（`tests/plugins/plugin-feishu.test.ts`）用 `tests/helpers/fake-feishu.ts` 本地假飞书开放平台（token、发送消息、表格 metainfo/工具网关、多维表格分页），并通过 `EPS_FEISHU_BASE_URL` 注入；测试先在临时目录用 plugin-tooling CLI 把 `plugins/external/feishu` 打成离线 bundle，再经 `resolve-bundle`/`install-bundle` 安装到隔离实例（不访问真实飞书、不需要真实凭据；缺凭据场景用单独的无 `EPS_FEISHU_*` 实例验证）。覆盖：4 节点清单/schema（不含 `lark_app`）、`feishu.message` 校验与 skip/send/真实发送及错误脱敏、token 进程内缓存、`feishu.sheets` metainfo/read/replace/clear（真实旧网关形状：get_cell_ranges 带 sheet_name/cell_limit/max_chars、set cells `{"value":v}`/`{}`、clear 带 sheet_name、filter `output.sheets[].filters[]` 与 `properties:{range,rules}`、metainfo 归一化与首表默认；值转换、range 优先级、last_col 清理旧行、skip_if_same、min/max、测试通道仅预览）、`feishu.bitable_read` field_names/filter/分页/max_records/output_key/重复 token 终止，以及 `feishu.bitable_write` 的 schema/x-help/空行拒绝/测试通道仅本地预览（不发网络请求）。
- 通用扩展 fixture（`tests/helpers/extension-fixtures.ts`）：基于 `plugin-fixtures.ts` 生成离线插件（`web/` 静态 HTML/JS/CSS/JSON/SVG/txt、`withPages:false` 变体），apply 以 `config.epsPlugin` + `ctx.extensions` 注册 2 个 Web 页面（home/second）、API 路由（`/ping`、`/items/:id`、`/admin`、`/echo`、`/run`、PATCH/DELETE、reply/error/throw 等）与 4 个 CLI 命令（echo/fail/err/noop）；供 `extensions.test.ts`/`extensions.spec.ts` 使用。
插件错误码断言依据 `docs/api-contract.md` 稳定码表：`plugin.unsupported_url`、`plugin.unreachable`、`plugin.private_repository`、`plugin.no_release`、`plugin.invalid_index`、`plugin.digest_mismatch`、`plugin.release_mismatch`、`plugin.incompatible`、`plugin.invalid_package`、`plugin.duplicate_node`、`plugin.activation_failed`、`plugin.active_runs`、`plugin.referenced_by_revision`；运行/修订相关：`revision_missing`、`revision_dirty`、`plugin_version_mismatch`、`plugin_unavailable`；并发冲突：`job_busy`、`queue_full`（core-dev 确认保留）。

## 迁移对拍

- **公开对拍**（默认运行）：`tests/fixtures/migration/*.yaml` 是脱敏合成旧导出夹具（通用节点、中性资源 `account`），覆盖 cron/interval/manual、并发策略、条件边、hooks、默认参数与变量引用、多作业批次、legacy enabled:true。`legacy-script-runtime.yaml` 覆盖旧 `general.script` 配置的 `python` 字段导入归一：`python → runtime`（已有 `runtime` 优先、丢弃 `python`、不写 `language`；nodes 与 hooks 都映射），配一个可用 legacy `python: python3` 的作业验证导入后校验/发布/试运行通过；直接以新草稿提交含 `python` 字段由节点 schema `additionalProperties:false` 拒绝（在 `contract/nodes-general.test.ts` 中验证）。`tests/migration/legacy-import.test.ts` 还验证：preview 映射字段完整、apply 落库与 legacy 一致、保留旧 webhook token（旧 URL 仍触发）、多作业事务导入/重复导入 409 不产生部分写入、v1 export→re-import 往返定义一致（v1 导出不含 token 明文，re-import 生成新 token）、非法导入被拒。
- 节点语言/运行环境（`contract/nodes-general.test.ts`）：`general.code` 与 `general.script` 的 `language` 默认 python（枚举 python/javascript/typescript），`runtime` 可选；扩展名与 language 匹配校验（.py / .js/.mjs/.cjs / .ts/.mts/.cts）；JS/TS 代码节点与脚本节点真实后端可运行（JS ESM `.mjs`；TS 经 Node 24 transform；脚本 test 通道默认 syntax_check 不执行、real 执行并解析 stdout JSON；runtime 显式指定当前 Node 可执行路径成功、无效 runtime 失败）。`contract/runtime-environments.test.ts` 覆盖 `GET /api/runtime-environments`（viewer 可读、匿名 401、默认项 value='' + isDefault、EPS_RUNTIME_ENVS 自定义项/去重/忽略非法项）。
- `tests/migration/user-assets-migration.test.ts`（公开，无需可选 env）：模拟从旧版全局 assets 根升级。先建用户与已发布 revision（含一个发布后被改为 viewer 的前 editor），为 editor 预置一份个人文件，移除首次启动 marker，在旧 base 根放入普通代码/非代码文件与 symlink 文件/目录夹具后重启。断言：全部常规文件一次性复制到 eligible 用户（`role IN ('admin','editor')` ∪ `job_revisions.created_by` 用户名；普通 viewer/operator 不迁），不覆盖已有个人文件，跳过 symlink/特殊/不安全路径，非代码文件也复制到个人根磁盘，code API 列表只含自己的代码文件；marker `.legacy-assets-migrated-v1` 为 JSON 摘要（`users/files/copied/skippedExisting/failed`）；重启后新建用户不再迁移；删除个人副本后带 marker 重启不复活；legacy 源文件仍在磁盘，而个人 API 只服务 `users/<userId>/`。
- **私有演练**（默认 skip，需外部提供私有夹具与私有插件 bundle，真实导出**不得**提交进公开仓库）：

```bash
EPS_MIGRATION_EXPORT_DIR=/path/to/private/exports \
EPS_PRIVATE_PLUGIN_BUNDLE=/path/to/private-plugin-release.tgz \
EPS_PRIVATE_PLUGIN_PACKAGE='@org/private-plugin' \
EPS_PRIVATE_PLUGIN_SHA256=<可选期望 sha256> \
EPS_MIGRATION_EXPECT_COUNT=21 \
pnpm exec vitest run tests/migration/private-rehearsal.test.ts
```

流程：安装私有插件 → 旧导出逐文档 preview(`ok=true`) → apply → 逐作业按 legacy→v1 映射对拍 `JobDetail.draft`（含 legacy enabled 作业导入后保持停用、`nextRunAt=null`、生成 rev1 的语义）→ v1 export 往返 preview 一致；明细写入 `reports/tests/private-migration-rehearsal.json`。不读取旧仓库 `.env`、凭证或生产数据。

## 编写约定

- 只改 `tests/**` 与 gitignored 的 `reports/tests/`；不改产品源码、不 `git add/commit/push`。
- 断言以 `docs/api-contract.md` / `docs/plugin-spec.md` 为准；契约未明确处按 core-dev/lead 冻结的接口约定断言，并在报告注明依据。
- 不为「变绿」放宽断言；实现未完成时测试应明确失败并标注「等待实现」；发现真实缺陷立即记录命令、响应原文、复现步骤、严重级别并通知 lead 与对应开发。
- 不访问真实外网/真实 GitHub；所有 GitHub 场景使用 `EPS_GITHUB_API_BASE` 假服务或离线 bundle。凭据类字面量在测试中运行时拼接，不写死可被扫描识别的 token。
- 每轮报告写到 `reports/tests/<theme>.md`（如 `cron-copy-groups.md`、`hints-settings.md`、`asset-upload.md`、`files-isolation.md`），包含命令、通过/失败/跳过计数、失败原文、复现步骤与 blocking/non-blocking 结论；E2E 运行另追加到 `reports/tests/e2e-log.md`。
