# EPScheduler 插件规范（v1）

[English](plugin-spec.md) | 简体中文

> 状态：对 1.0.0 正式版本具有规范性。参考实现与测试工具位于 `packages/plugin-tooling`。

## 1. 术语与信任边界

- **仓库（Repository）** — 分发一个或多个插件包的 GitHub 仓库。
- **插件包（Plugin package）** — 唯一的可安装单元。一个包暴露一个 Cordis 插件入口点；它可以注册多个工作流节点类型和服务。
- **发布索引（Release index）** — `eps-plugins.json`，作为 GitHub Release 资产发布，列出该次发布中的每个插件包及其 tarball 与 SHA-256。
- **宿主（Host）** — 正在运行的 EPScheduler 服务器。
- **内置插件（Built-in plugin）** — 由服务端组合根在内存中注册的插件，不是已安装的包。内置组件由插件管理器加载，可以贡献完整宿主路由；内置插件不写入 `plugins`/`plugin_versions`（可停用内置插件的启停状态保存在 `builtin_plugin_state`）。

**安装插件即授予该插件服务器账号的完全信任。** 插件代码在服务器进程中运行，可以读取环境变量和文件系统，也可以注入上下文中暴露的任意 Cordis 服务。Cordis fiber 只提供生命周期隔离，不是沙箱。`permissions` 数组是安装时展示的自由文本披露，不会被强制执行。v1 没有受限的服务允许列表。通过扩展运行时提供的插件 Web 页面是同源的，并以当前登录用户的会话运行，因此与插件服务端代码处于同一信任级别。

v1 的真实性锚点是 GitHub 账号、HTTPS 传输以及操作者的确认。SHA-256 把 tarball 绑定到索引；但若索引和 tarball 由被攻陷的仓库一起分发，两者都可能被替换。发布签名与来源证明不属于 v1；操作者必须把仓库当作受信任的代码。

## 2. 仓库形态

一个仓库 SHOULD（应当）包含一个插件包。当多个包属于同一家族、共享认证、运行时依赖与发布节奏时，一个仓库 MAY（可以）包含多个包。不相关的插件 MUST NOT（不得）打包进同一个包。

同一个发布索引中的包名 MUST 唯一。安装始终按精确包名选择一个包；安装一个仓库 MUST NOT 隐式安装它包含的所有包。

推荐的单包布局：

```text
package.json
src/index.ts
dist/index.js
tests/
README.md
LICENSE
web/                 # 可选的扩展 Web 界面静态页面
```

对于多包仓库，每个包有自己的 `package.json`；一次发布产出一个 `eps-plugins.json`，并为每个包产出一个 tarball。

本仓库只包含 EPScheduler 自身源码与 `plugins/*` 下的内置插件包：
`plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`。
`plugins/general` 是默认加载的内置通用节点包，而
`plugins/{nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`
是私有 workspace 包（`@epscheduler/plugin-<name>`），导出供服务端组合根使用的内存内置
插件实现。`plugins/` 根下只有这些内置插件包，没有 `plugins/builtin/` 或
`plugins/external/` 子层。外置插件不在本仓库：其源码在独立仓库/目录（例如兄弟目录 `EPScheduler_feishu` 仓库）中维护，运行时安装副本位于
`<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`，被 `.gitignore` 忽略）。包名保持
`@epscheduler/plugin-*`。内置实现包不是可安装插件包，没有发布索引/tarball，也不能替代
外部插件 bundle；内置插件清单在 `apps/server/src/builtin-manifest.ts` 中定义 11 个条目；
`general` 在启动时动态加载并追加为第 12 个内置插件；`plugins` 与 `settings` 为无独立包
目录的 metadata-only 项。`@epscheduler/core` 只保留基础服务实现与 `feature-shared`；admin
与 scheduler 插件代码位于 `plugins/admin` 与 `plugins/scheduler`。`packages/` 只剩
`core`、`sdk` 与 `plugin-tooling`：`@epscheduler/plugin-tooling` 是插件编写/CLI 工具包
（原 `plugin-kit`；`eps-plugin-check` 与 `eps-plugin-pack` 命令名不变），外部插件仓库应
依赖 `@epscheduler/plugin-tooling`。其 `discoverPluginPackages` 扫描根 package 与
`plugins/*`，并保留旧 `packages/*` 扫描兼容。本仓库的 pnpm workspace 插件 glob 为
`plugins/*`。

## 3. 包清单（manifest）

插件包是标准的 npm 风格 ESM 包：

```json
{
  "name": "@acme/eps-plugin-warehouse",
  "version": "1.2.0",
  "type": "module",
  "exports": { ".": "./dist/index.js" },
  "engines": { "epscheduler": ">=1.0.0 <2" },
  "epscheduler": {
    "apiVersion": 1,
    "displayName": "Warehouse nodes",
    "description": "Lookup nodes for Acme Warehouse",
    "permissions": ["subprocess", "network", "secrets:warehouse"],
    "nodes": [
      { "code": "acme.warehouse.lookup", "displayName": "Warehouse lookup" }
    ]
  }
}
```

`package.json` 是包标识、版本、引擎、API 版本、权限与静态节点目录的权威来源。

- `name` 与 `version` 必填，并遵循 npm 包名与 semver 规则。允许带作用域的名称。
- `engines.epscheduler` 必填，且必须覆盖宿主版本。宿主在解析、安装和激活时都会强制校验它。
- `epscheduler.apiVersion` 必填，且必须等于宿主支持的契约版本（v1 支持 `1`）。
- `epscheduler.permissions` 是仅用于展示的自由文本披露标签列表。
- `epscheduler.nodes` 是用于安装前检查的静态目录。只通过扩展运行时贡献 Web 页面、slots、API 路由、CLI 命令或设置分区的插件可以省略它或设为空数组。存在时，激活时注册的每个节点 MUST 出现在其中，目录中声明的每个节点也必须被注册。重复的 code 无效。
- `epscheduler.requires` 是可选的插件 id（派生 id）依赖数组，通过 `PluginInfo.requires` 暴露（默认 `[]`）。

一个包的发布索引条目 MUST 与这些 manifest 字段完全一致。索引、tarball 内 manifest 与运行时注册之间的任何不一致，在安装或激活时都是硬失败。

## 4. 运行时契约

包的默认导出是一个 Cordis 插件（带 `apply(ctx)` 的对象或一个函数）。它可以声明 `inject` 以等待宿主服务。已安装插件接收宿主的 Cordis 上下文；宿主等待其 fiber 变为活跃状态，并设有超时。

插件 MUST：

- 在 `apply(ctx)` 或 `ctx.effect(...)` 中注册所有内容，以便卸载时移除节点类型和监听器；
- 使用宿主提供的 `ctx` 服务，而不是导入宿主内部模块；
- 保持 `execute` 异步，并与传入的 `AbortSignal` 协作；
- 保持 tarball 自包含：第三方运行时依赖打进 ESM 产物；
- 避免安装期生命周期脚本 — 安装器永远不会执行它们；
- 通过从 `execute` 抛出异常来使一次尝试失败；重试由运行器处理。

插件 MUST NOT 在运行时导入或打包 `cordis`、`@deepseek-ai/cordis` 或其他宿主运行时模块。来自 `@epscheduler/sdk` 的仅类型导入（或仅类型的 Cordis 导入）在构建时被擦除，是允许的。打包产生的第二份 Cordis 副本会创建第二个实例，会被包检查拒绝。需要安装期构建的原生 addon 在 v1 中不支持。

插件包中禁止 `package.json` 里的 `preinstall`、`install`、`postinstall`、`prepare`、`prepack` 以及发布钩子等脚本。构建流水线可以在发布前运行自己的脚本，但发布 tarball 必须已经包含构建产物。

激活受宿主超时约束。缺少被注入的服务会让 fiber 停留在 pending；超时后该插件被标记为 failed，而宿主继续运行。插件代码仍然可能阻塞进程；只应安装受信任的代码。

插件代码可用的根提供服务（已安装插件受信任，可注入任何暴露的 Cordis 服务）：

- `ctx.secrets`（`SecretsService extends SecretReader`）：`get`/`has`/`require` 解析规范化名称（`secret://name`、`secret:name`、裸 `name`）。解析优先级为内存覆盖（`set`）> 按注册顺序的 `SecretProvider` > `EPS_SECRET_<NORMALIZED_NAME>` 环境变量；provider 返回 `string | undefined`，抛错的 provider 被跳过，不阻塞后续 provider/环境。`registerProvider({id, label?, get})` 返回幂等 disposer；非法定义返回 400 `invalid_request`，重复 id 返回 409 `secret_provider_conflict`；`listProviders()` 按注册顺序返回 `{id, label?}`。`set`/`delete` 管理临时的内存覆盖。节点与钩子只收到冻结的只读 `SecretReader` 门面（`get`/`has`/`require`），没有变更或 provider 注册方法。值绝不持久化、记录日志或审计。
- `ctx.triggers`（`TriggersService`）：通过 `registerProvider({id, label?, description?, start?, stop?})` 注册运行生产者；`id` 为非空且不含控制字符的字符串，可选字符串会去除首尾空白；非法定义返回 400 `invalid_request`；重复 id 返回 409 `trigger_provider_conflict`。`list()` 按注册顺序返回 `{id, label?, description?}`；disposer 幂等并停止该 provider。根 triggers 服务在挂载时启动；服务已启动时注册的 provider 立即启动；关闭时按注册逆序停止活动 provider，并容忍/记录单个失败。provider 通过 `ctx.runner.startRun` 并传入 `triggerType: "plugin"` 启动运行（runner 接受 `plugin` 作为 `RunTriggerType`；没有 HTTP trigger-provider 端点）。`triggerType: "plugin"` 是 `GET /api/runs` 的合法过滤值。

### 扩展运行时

`apply(ctx, config)` 接收 `config.epsPlugin = {name, version, id, dir, dataDir, builtin?}`：
`name` 与 `version` 是包标识，`id` 由包名派生（取最后一段，去掉开头的
`eps-plugin-` 或 `plugin-`，非字母数字字符转为 `-` 并转小写；
`@acme/eps-plugin-warehouse` → `warehouse`），`dir` 是已安装的包目录，`dataDir`
是宿主数据目录；内置插件的 `builtin` 为 true。提供运行时扩展的插件注入
`extensions`（`ctx.extensions`，SDK `PluginExtensionsService`），并以
`config.epsPlugin` 作为 owner：

- `registerWebPage(owner, {id, label, title?, entry, component?, componentRequires?, roles?})` 注册显示在控制台导航中的
  页面。`id` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，在插件内唯一；`entry` 是包内
  `web/` 目录下的相对路径，且文件必须已存在。`title` 默认取 `label`；可选
  `component` 字符串覆盖默认组件 id `web:<pageId>`。`roles` 为可选 `Role[]` 白名单
  （`admin|editor|operator|viewer`）：省略/空数组允许所有已认证角色；非空为严格白名单
  （admin 不豁免）；非法/非数组以 422 `plugin.extension_invalid` 失败；重复角色去重并保留
  顺序。`GET /api/ext/ui` 与 `GET /api/ext/pages` 返回规范化后的 `roles` 数组（全角色页面
  为 `[]`），并在服务端按调用者角色过滤页面。Web 控制台对无权限角色隐藏导航、直达
  `/ext/<pluginId>/<pageId>` 时显示无权限视图且不渲染 iframe、从落地页兜底中排除，并在
  角色/插件变化后重新评估。
- `registerApiRoute(owner, {method?, path, capability?, component?, componentRequires?, handler})` 在
  `/api/ext/api/<pluginId>` 下注册 HTTP 处理函数。`method` 默认为 `GET`，可选
  `GET`、`POST`、`PUT`、`PATCH`、`DELETE`；`path` 以 `/` 开头，支持 `:param` 段，
  与插件 id 之后的部分匹配。`capability` 默认为 `read`，可选 `read`、`run`、
  `edit`、`admin`。处理函数接收 `{params, query, body, user, csrfToken?}`；
  `csrfToken` 只在 Cookie 认证请求中存在。它可以返回普通值（200 JSON）、
  `ctx.extensions.reply(status, body?)` 以选择其他状态码（`204` 或省略 body 时
  不发送 body），或 `ctx.extensions.error(status, code, message, details?)` 返回
  `{error: {code, message, details}}` 错误信封。抛出异常会变为 500
  `internal_error`，不泄露异常消息。
- `registerCliCommand(owner, {name, summary?, usage?, component?, componentRequires?, handler})` 注册 CLI 命令。
  `name` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，在插件内唯一。处理函数接收
  `{args, user, csrfToken?}`，返回值规则与 API 处理函数相同。
- `registerHostRoute(owner, {method?, url, capability?, component?, componentRequires?, handler})` 在原始
  `/api/...` 路径下注册完整宿主路由（仅限内置插件）。`url` 必须是 `/api/` 下的
  绝对路径（公共 webhook 路由另允许 `/webhook/`），支持 `:param` 段，拒绝通配符、
  `?`、`#`、反斜杠、空白以及空/`.`/`..` 段。`method` 默认为 `GET`；`capability`
  默认为 `read`，可选 `public`、`read`、`run`、`edit`、`admin`（`public` 关闭认证）。
  处理函数接收 `{req, reply, user, csrfToken, ip, params, query, body, audit}`；
  公共路由的 `user` 与 `csrfToken` 为 null，`audit(actor, action, target, details?, ip?)`
  使用宿主脱敏逻辑记录审计。响应遵循上面的普通值/`reply`/`error` 规则。外部插件调用
  `registerHostRoute` 返回 422 `plugin.extension_invalid`。宿主路由仅在所属内置插件
  启用期间存在，停用即移除。
- `registerSettings(owner, {id, title, description?, order?, pageId})` 注册由插件自身
  Web 页面承载的设置分区。`id` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，在插件内唯一（重复 id
  返回 409 `plugin.extension_conflict`）；`title` 必填，去除首尾空白后非空；`description`
  为可选字符串（去除首尾空白，默认 `""`）；`order` 为可选有限数字（默认 100）；`pageId`
  匹配同一 id 规则，并指向同一 owner 注册的 Web 页面。非法值或 owner 不匹配返回 422
  `plugin.extension_invalid`。注册返回幂等 disposer；`clearOwner`、插件停用/移除或激活
  失败会移除该 owner 的设置分区。页面引用在列表查询时解析（不是注册时）：页面可稍后注册，
  页面不存在时该分区不列出，被引用页面的 Web 组件（`web:<pageId>` 或显式 `component`）必须
  启用——停用会隐藏分区，启用后恢复。仅列出活动插件的分区。设置不是组件，不出现在
  `PluginInfo.components` 中。`GET /api/ext/settings`（已认证 `read`；四种角色均 200，
  匿名 401）返回 `{items: PluginSettingsInfo[]}`，按 `order` 升序、`pluginDisplayName`、
  `pluginName`、`id` 排序；每项 12 个字段：`pluginId`、`pluginName`、`pluginVersion`、
  `pluginDisplayName`、`id`、`title`、`description`、`order`、`pageId`、`url`、`path` 与
  `label`（后三者取自被引用页面）。设置 UI 与数据持久化由插件负责；宿主只列出分区并在
  iframe 中嵌入页面 URL，遵循与插件 Web 页面相同的沙箱/信任规则。

- `registerSlot(owner, {id, slot, title?, pageId?, roles?, description?})` 注册插件 slot 贡献。
  `id` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，在插件内唯一；`slot` 为
  `run.detail.actions`、`run.artifact.renderer` 或 `job.settings.sections` 之一；可选
  `title`/`description` 为字符串（去除首尾空白，默认 `""`）；可选 `pageId` 必须引用同一
  owner 已注册的 Web 页面；可选 `roles` 与页面相同的严格 `Role[]` 白名单（空数组=所有已
  认证角色，非法/非数组 → 422 `plugin.extension_invalid`）。未知 slot kind、非法 pageId 或
  未知页面、非法 id/roles、缺失/非法 owner 返回 422 `plugin.extension_invalid`；同一 owner
  内重复 id 返回 409 `plugin.extension_conflict`。注册返回幂等 disposer；清理/停用/卸载
  owner 会移除其 slot，注销被引用页面会移除依赖它的 slot，停用被引用页面的组件或角色不匹配
  时该 slot 不再出现在列表中。

贡献项按组件归组：扩展 Web 页面默认使用 `web:<pageId>`，CLI 命令默认使用
`cli:<name>`，API/宿主路由默认使用去掉可选 `/api/` 前缀后的第一段路径
`api:<first segment>`（例如 `/api/jobs` → `api:jobs`、`/webhook/:token` →
`api:webhook`）；显式 `component` 字符串可将相关贡献归到同一组（内置 jobs 将三个
公开 webhook 路径归为 `api:webhooks`）。组件通过 `PluginInfo.components` 暴露，可按组件
启停。每个贡献还可设置 `componentRequires?: string[]`（非空组件 id 数组，去重升序）；
非法值在注册时返回 422 `plugin.extension_invalid`。依赖合并声明值与默认规则：同插件存在
`api:<suffix>` 时 `web:<suffix>` 依赖它；`node:*` 依赖同插件的全部 `api:*` 组件；API 与
CLI 组件默认无依赖。`PluginInfo.components[].requires` 为排序后的依赖组件 id 列表。停用
`web` 组件会将其页面从 `GET /api/ext/ui` 过滤；停用 `cli` 组件会将其命令从
`GET /api/ext/commands` 过滤并使 `POST /api/ext/cli/...` 返回 404 `not_found`；停用
`api` 组件会使匹配的 `/api/ext/api/<pluginId>/*` 路由与宿主路由返回 404 `not_found`。
节点定义成为 `node:<code>` 组件，停用后在节点目录中隐藏并在校验中报告未知节点。

组件启停按 API 顺序做安全校验：停用被活动插件启用组件依赖的组件返回 409
`plugin.component_required_by`，details 为 `{name, component, dependents}`（包含同插件
依赖方、排除目标自身、排序、不级联）；停用被任何已发布修订（全部 `job_revisions`，含已
停用作业与历史）或 `pending`/`running` 运行引用的 `node:*` 组件返回 409
`plugin.component_in_use`，details 为 `{name, component, code, jobs, runs}`，不终止运行。
启用时 requires 目标不存在、被停用或父插件非 active 返回 409
`plugin.component_dependency_unavailable`，details 为 `{name, component, missing}`。插件级
启停同样考虑组件依赖（`plugin.required_by` 带 `componentDependents`；
`plugin.dependency_unavailable` 带 `componentMissing` 并回滚失败启用）。完整错误顺序与
details 见 [api-contract.md](api-contract.zh-CN.md#插件组件)。

每个注册函数都返回幂等的 disposer。注册项位于内存并归属于 owner；宿主在激活
前认领运行时 id，在插件停用、移除或激活失败时清除该 owner 的全部注册项
（`clearOwner`），并把已被其他活动插件或内置插件占用的 id 以
`plugin.extension_id_conflict` 拒绝。无效的 owner 或贡献返回 422
`plugin.extension_invalid`；同一插件内重复的页面 id、CLI 命令名或扩展 API 路由
方法+路径形状，以及内置插件间重复的宿主路由方法+路径形状，返回 409
`plugin.extension_conflict`（参数名不影响路由冲突判定）。安装或启用时，宿主可能把
激活失败报告为 422 `plugin.activation_failed`，并把原因写入消息。插件自行保存其
数据；扩展注册表不持久化。

Web 页面由包的 `web/` 目录提供，位于 `/api/ext/assets/<pluginId>/*`，并通过
`GET /api/ext/ui` 列出。控制台为每个页面添加导航入口，并以 iframe 加载 `url`，
沙箱属性为
`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`，
不发送 referrer。宿主绝不在控制台文档本身中执行插件 JavaScript。由于页面是
同源的并以当前登录用户的会话运行，它们可以在该用户的 capability 与 CSRF
规则下调用 `/api/ext/api/<pluginId>/*`；请把每个已安装插件的 UI 当作与它服务端
代码相同的受信任代码。插件自有页面在 iframe 中渲染，不继承控制台样式表；
插件作者须自带独立资源，并遵循暖纸视觉语言（配色、药丸按钮、卡片圆角、橙色焦点环、
语义徽标、字型与弹窗规范见 `apps/web/DESIGN.zh-CN.md` §2.9「插件自有 Web 页面」），
同时保留页面的 testid、API 路由、文案与键盘交互。这是所有新增或改版 Web 页面（含后续
插件自有页面）必须遵守的视觉基线，插件作者不得另起一套视觉主题。只有在插件处于活动状态且至少注册了一个页面时才提供
资源；宿主只提供 MIME 白名单内的类型（`html`、`js`、`css`、`json`、`svg`、
`png`、`jpg`、`jpeg`、`ico`、`woff2`、`txt`），响应带
`Cache-Control: no-cache`，拒绝路径穿越与符号链接，其余情况返回 404
`not_found`。插件管理页本身仅管理员可访问（其他角色看到无权限视图）；
`GET /api/plugins` 仍对所有已认证角色可读。控制台中的十二个内置插件全部以扁平列表放在单一可折叠的「内置插件」分组中，
每次页面加载默认收起；其他插件直接渲染为扁平、始终可见的列表（无单独标题或分组），没有
时显示轻量提示「还没有安装其他插件」。概览文案为「共 N 个插件（内置 M 个）」（有失败时
追加「，有插件暂不可用」）。设置页（`/settings`；旧 `/system` 重定向至此并保留查询串/
hash）由始终启用的 `@epscheduler/plugin-settings`（`web:settings`，不可停用）拥有，对所有
已登录角色可用，独立于 admin 插件；停用 admin 只移除 `/api/users*` 与
`/api/system/audits`。admin 看到内置系统分区与插件设置分区，非 admin 只看到插件设置分区，
默认选中第一个插件分区，`?tab=info|users|audit`（或未知/隐藏 tab）回退到第一个插件分区；
没有插件分区时显示 `settings-empty` 状态（「暂无可配置的设置」/「目前没有可配置的插件设置。」）
且不发起任何管理 API 调用。被活动设置分区引用（`pluginId` 与 `pageId` 同时匹配）的外部
插件页面，仅在设置页可用且设置列表成功加载时隐藏于主导航；设置加载失败或设置页不可用时
外部导航 fail-open。直接访问 `/ext/<pluginId>/<pageId>` 与 iframe 页面仍可用，未被引用的外部页面仍在
导航中；插件操作或用户切换后刷新设置与扩展页面缓存。插件提供的账号设置通过
「设置 → 账号设置」进入；不新增主导航账号入口，也不新增数据库、密钥或账号迁移。完整 HTTP 规则见
[api-contract.md](api-contract.zh-CN.md#插件扩展)。

### 扩展 slot 与角色

`GET /api/ext/slots`（已认证 `read`；匿名 401；四种角色 200；无查询参数）返回
`{items: PluginSlotInfo[]}`。每项字段为 `{pluginId, pluginName, pluginVersion,
pluginDisplayName, id, slot, title, description, pageId, pagePath, roles}`：`slot` 为三种
kind 之一，`pageId` 未声明时为 `null`，`pagePath` 为 `/ext/<pluginId>/<pageId>` 或 `null`，
`roles` 为规范化白名单数组（`[]`=所有已认证角色）。仅列出活动 owner 的 slot；带 `pageId`
的 slot 在引用页面缺失、页面组件（`web:<pageId>` 或显式 `component`）停用、或页面 `roles`
不允许当前角色时省略；slot 自身非空 `roles` 也必须包含当前角色。admin 没有角色豁免。排序为
slot 顺序 `run.detail.actions` → `run.artifact.renderer` → `job.settings.sections`，再按
`pluginDisplayName`、`pluginName` 与 `id`（字符串比较）。

**iframe 协议。** 外部 slot 以同源 iframe 承载（sandbox `allow-scripts allow-same-origin
allow-forms allow-popups allow-downloads`，`referrerPolicy="no-referrer"`）。frame URL 为
`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`；没有 `pageId`/`pagePath` 的
slot 不挂载。iframe 加载完成后，宿主以其为 target origin `window.location.origin` 发送
`{type: "eps:slot:context", slot, pluginId, jobCode, runSeq, context?}`。iframe 可回发
`{type: "eps:slot:action", slot?, pluginId?, pageId?, action, payload}`；可选
`slot`/`pluginId`/`pageId` 若存在必须与当前 slot 匹配（slot 有页面时校验 page）。支持的
action：

- `rerun-node` —— payload `{nodeKey: string（非空）, params?: object}`；
- `open-url` —— payload `{url: string}`，仅允许绝对 `http:`/`https:` URL；
- `navigate` —— payload `{path: string}`，仅允许安全站内路径（单个 `/` 开头、非 `//`、无
  反斜杠或控制字符、最长 2000 字符）。

宿主仅接受 `event.origin === window.location.origin` 且 `event.source` 为当前 iframe
`contentWindow` 的 slot 消息；未知 action、slot/plugin/page 不匹配、非法 payload 与格式错误
的消息均忽略。内置 React 贡献（`artifact-card` 用于 `run.artifact.renderer`、
`node-rerun-actions` 用于 `run.detail.actions`）共享同一 slot kind 语义并直接渲染。Web
控制台当前在运行详情页挂载 `run.detail.actions` 与 `run.artifact.renderer` 的内置/外部
slot；`job.settings.sections` 已定义、校验、角色门控并由 `GET /api/ext/slots` 列出（协议
也已定义），但宿主尚无挂载点。

### 内置插件

服务端组合根通过 `ctx.plugins.registerBuiltin(input)` 在内存中注册插件。`input` 为
`{name, version, displayName, description, permissions, nodes, canDisable?, component?, config?, order?, requires?, components?}`：

- `canDisable`（默认 `false`）决定是否允许通过插件 API 执行 `enable`/`disable`。
  `canDisable: false` 的内置插件对 `enable`、`disable`、`rollback` 与 `remove` 返回 409
  `plugin.builtin_readonly`；`canDisable: true` 时只允许 `enable`/`disable`，`rollback` 与
  `remove` 仍返回 409 `plugin.builtin_readonly`。`canDisable: true` 内置插件的启停状态
  持久化到 `builtin_plugin_state`（migration v2）；内置插件仍不写入
  `plugins`/`plugin_versions`，无记录表示启用，`canDisable: false` 的内置插件忽略已存状态，
  重启后恢复用户选择。
- `requires` 是可选的插件 id（派生 id）数组，列出启用前必须处于活动状态的依赖。缺少活动
  依赖时启用返回 409 `plugin.dependency_unavailable`，details 为
  `{name, requires, missing}`；仍被活动插件依赖时停用返回 409 `plugin.required_by`，
  details 为 `{name, id, dependents}`，绝不级联。外部包可在 manifest
  `epscheduler.requires` 声明相同 id；活动的外部依赖方也会阻止停用内置目标插件。插件级
  启停同样遵守组件依赖：停用时其它活动插件的启用组件依赖其组件会在 `plugin.required_by`
  中返回 `componentDependents: [{plugin, component}]`；启用时激活后校验启用组件的
  requires，失败返回带 `componentMissing` 的 `plugin.dependency_unavailable` 并回滚。
- `component` 是可选的 Cordis 插件（函数或 `{apply}` 对象），由插件管理器加载。`config`
  是可选的配置对象，应用组件时与 `{epsPlugin: runtimeInfo}` 合并；内置插件的运行时信息
  带有 `builtin: true`、派生出的 id，并以宿主数据目录作为 `dir`/`dataDir`。在
  `init()` 与 `enable()` 时组件在子 fiber 中应用；`disable()` 时释放 fiber，并清除其全部
  注册项（Web 页面、slots、扩展路由、CLI 命令、宿主路由、设置分区与 id 认领）。没有 `component` 的内置
  插件仅提供元数据（宿主已自行加载组件）。
- `order` 是有限数值，用于在 `GET /api/plugins` 中排序内置插件（数值小者在前，默认
  1000，相同时按注册顺序）。内置插件排在已安装外部插件之前，外部插件按包名排序。
- `PluginInfo` 共 17 个字段；Web 列表中的插件分组是固定界面呈现（单一内置组与扁平的第三方
  列表），不是插件元数据。
- `components` 是可选的静态组件声明数组
  `{id, type, label, canDisable?, requires?}`（例如编译进控制台的 Web 页面）。最终
  `PluginInfo.components` 合并这些声明、节点目录产生的 `node:<code>` 条目与推断的扩展
  组件，按 `node` → `web` → `api` → `cli` 再按 id 升序排序；每个组件包含排序后的
  `requires` 列表。

内置条目以 `PluginInfo` 返回，包含 `builtin: true`、`source: null`、
`activeVersion: version`、`installedVersions: [version]`、当前 `enabled`/`status`
（默认启用/active）以及声明的 `canDisable` 与 `requires`。它们不写入 `plugins` 或
`plugin_versions`；仅可停用内置插件的启停状态存入 `builtin_plugin_state`。注册无效定义返回 400
`invalid_request`，`details.issues` 列出问题；重复注册同名内置插件返回 409
`plugin.builtin_conflict`；注册与已安装插件同名的内置插件返回 409
`plugin.builtin_name_reserved`；派生出的插件 id 已被另一个内置插件或活动插件占用返回
409 `plugin.extension_id_conflict`。安装与内置插件同包名的外部包返回 409
`plugin.builtin_name_reserved`。

组件级状态独立于插件级状态：`canDisable: true` 的组件把启停状态持久化到
`plugin_component_state`（migration v3：`plugin_name`、`component_id`、`enabled`、
`updated_at`，主键 `(plugin_name, component_id)`；无记录表示启用），而
`canDisable: false` 的组件保持启用并忽略已存状态。父插件停用保留组件记录，重新启用或
重启后重新应用已保存状态；切换组件绝不卸载父插件（`syncRuntimeComponents` 将停用 id 推入
扩展注册表与节点注册表）。v3 迁移是幂等的，旧数据库中 v3 名称为 "account providers" 的
行会在原地改标签，旧表保持原样；migration v4 新增作业资源、migration v5 新增作业负责人与授权，组件门控本身仍使用 v3。推断的扩展组件在插件活跃时
（外部 fiber 或内置 fiber）以实时注册刷新，新集合（包括空集合）会覆盖缓存，因此升级/回滚
后已移除/改名的组件不会留下幽灵缓存；非活跃 owner 保留最近观测缓存，使停用父插件的组件
列表与持久化状态仍可见。

requires 合并声明值与默认推断：同插件存在 `api:<suffix>` 时 `web:<suffix>` 依赖它；
`node:*` 依赖同插件的全部 `api:*` 组件；API/CLI 默认 `[]`。内置依赖矩阵：assets
`web:files` → `['api:assets']`；jobs `web:jobs` → `['api:jobs']`、`web:job-editor` → `['api:assets', 'api:catalog', 'api:jobs']`、
API 组 `[]`；runs `web:runs` 与 `web:run-detail` → `['api:runs']`、`api:runs` `[]`；
backfill `web:batch-runs` → `['api:backfill']`、`api:backfill` `[]`，插件 `requires: ['jobs', 'runs']`；
alerts `web:alerts` → `['api:alerts']`、`api:alerts` `[]`；catalog `web:catalog` →
`['api:catalog']`、`api:catalog` `[]`；admin 无 `web:system`，仅 `api:audits`/`api:users` `[]`；
assets `api:assets` `[]`；backfill、alerts、settings 插件独立；plugins `web:plugins` `[]`；
settings `web:settings`（`canDisable: false`）`[]`；general 的 13 个 `node:*` `[]`；
nodes 与 scheduler 无组件。默认静态 Web 组件为 assets `web:files`（「文件管理」）、
jobs `web:jobs`（「作业列表」）与 `web:job-editor`（「在线编辑器」）、runs `web:runs`
（「运行历史」）与 `web:run-detail`（「运行详情」）、backfill `web:batch-runs`
（「批量运行」）、alerts `web:alerts`（「告警中心」）、catalog `web:catalog`（「节点目录」）、
plugins `web:plugins`（「插件管理」，`canDisable: false`）与 settings `web:settings`
（「设置」，`canDisable: false`）；内置 API 组件为 assets `api:assets`、jobs
`api:jobs`/`api:transfer`/`api:webhooks`、runs `api:runs`、backfill `api:backfill`、
alerts `api:alerts`、catalog `api:catalog`、admin `api:users`/`api:audits`。组件启停受依赖与占用校验保护（`plugin.component_required_by`、
`plugin.component_dependency_unavailable`、`plugin.component_in_use`），插件级启停也会考虑
组件依赖；完整 API、错误顺序与门控规则见
[api-contract.md](api-contract.zh-CN.md#插件组件)。

停用的内置插件释放其派生插件 id。不同包名但派生 id 相同的外部包（例如 `@acme/plugin-jobs`
→ `jobs`）此时只能在扩展面上接替它；列表同时显示停用的内置插件与活动的外部插件，且该状态跨
重启保持。替换插件只接管该 id 的扩展贡献：它的 `/api/ext/api/<id>/*` 路由、
`/ext/<id>/*` 页面与 `eps ext` CLI 命令；它绝不能接管内置宿主路由或编译进控制台的页面——
“可停用/扩展面可替换”不等于内置插件整体可替换。
内置插件启用时安装同 id 外部包返回 409 `plugin.extension_id_conflict`，安装失败记录
（`status: "failed"`、`enabled: false`，可移除）保留以便稍后重试；活动外部插件占用同一
id 时启用内置插件同样返回 409 `plugin.extension_id_conflict`，details 为
`{name, id, owner}`。

默认内置插件：

- `@epscheduler/plugin-general`（id `general`，显示名「通用节点」，版本 `1.2.2`，order 0，
  `canDisable: false`）：提供 13 个 `general.*` 节点的元数据与 `subprocess`、`network`
  权限。服务端组合根自行加载其组件并注册内置元数据。
- `@epscheduler/plugin-nodes`（id `nodes`，显示名「节点注册表」，order 10，
  `canDisable: false`，`requires: []`）：组件为 `nodesPlugin`，提供节点注册表服务
  （`ctx.nodes`）。
- `@epscheduler/plugin-assets`（id `assets`，显示名「代码资源」，order 20，
  `canDisable: true`，`requires: []`）：组件为 `assetsFeaturePlugin`，配置 `dir: assetsDir`；
  提供 `ctx.assets`（旧版共享作用域）与按用户的 `/api/assets/code`（`GET`/`PUT`/`DELETE`）
  和 `/api/assets/code/files`（`GET`）路由，并声明 `web:files`（文件管理，requires
  `api:assets`）。
- `@epscheduler/plugin-jobs`（id `jobs`，显示名「作业管理」，order 30，
  `canDisable: true`，`requires: ['nodes', 'assets']`）：组件为 `jobsFeaturePlugin`，配置
  `{hostVersion, defaultTimezone}`；提供 `ctx.graph`、`ctx.jobs` 与 `ctx.jobResources`，并注册
  作业、修订、校验、发布、回滚、作业资源、复制、归档、导出/transfer 导入与公开 webhook
  路由（静态归档路由先于 `/api/jobs/:code`）。
- `@epscheduler/plugin-runs`（id `runs`，显示名「运行与历史」，order 40，
  `canDisable: true`，`requires: ['nodes', 'assets', 'jobs']`）：组件为
  `runsFeaturePlugin`，配置 `{hostVersion}`；提供 `ctx.runner`，并注册
  `POST /api/jobs/:code/runs` 与 `/api/runs*`；`web:runs`/`web:run-detail` requires
  `api:runs`。`ctx.secrets`/`ctx.process` 由组合根引导，不归 runs 所有。
- `@epscheduler/plugin-backfill`（id `backfill`，显示名「批量运行」，order 45，
  `canDisable: true`，`requires: ['jobs', 'runs']`）：组件为 `backfillFeaturePlugin`；
  提供 `ctx.backfill`，注册 `/api/jobs/:code/backfill*` 与 `/api/backfills*`；组件
  `web:batch-runs`（requires `api:backfill`）与 `api:backfill`。
  记录/明细持久化到 SQLite 表 `backfill_records`/`backfill_items`（幂等建表，backfill 本身
  不新增 migration 版本；migration v4 新增作业资源、migration v5 新增作业负责人与授权后 `schema_migrations` 包含
  `[1, 2, 3, 4, 5]`），启动时把遗留 `running` 批次
  恢复为 `failed`（`pending` 项为 `cancelled`），列表窗口外仍可回查旧记录，终态审计写
  `backfill.finish` 及 `backfill.complete`/`backfill.failed`/`backfill.cancel`。
- `@epscheduler/plugin-alerts`（id `alerts`，显示名「告警中心」，order 47，
  `canDisable: true`，`requires: []`）：组件为 `alertsFeaturePlugin`（config `dataDir`）；
  提供 `ctx.alerts`（provider 注册表、聚合读取/新鲜度、确认路由；默认 `watchdogFile`
  provider）、`/api/alerts*` 与内置 `alerts.notify` 告警节点（多渠道告警发送，固定平台
  文案，`scopes: ["flow","hook"]`、`runInTestMode: true`）；组件 `node:alerts.notify`
  （requires `api:alerts`）、`web:alerts` 与 `api:alerts`。
- `@epscheduler/plugin-scheduler`（id `scheduler`，显示名「调度器」，order 50，
  `canDisable: true`，`requires: ['jobs', 'runs']`）：组件为 `schedulerPlugin`，配置
  `{tickMs, disabled}`；提供调度能力，启用时自启动 ticker、禁用再启用后自动恢复、dispose
  时停止；没有 HTTP 路由。v1 不提供自定义 `ScheduleProvider` SPI：调度固定为内置的 `manual`、`cron`、`interval`、`date` kind；新增 kind 需要修改内置 scheduler 与 schema。
- `@epscheduler/plugin-catalog`（id `catalog`，显示名「节点目录」，order 60，
  `canDisable: true`，`requires: ['nodes']`）：组件为 `catalogFeaturePlugin`；注册
  `/api/nodetypes*` 与 `/api/runtime-environments`。
- `@epscheduler/plugin-plugins`（id `plugins`，显示名「插件管理」，order 70，
  `canDisable: false`，`requires: []`）：仅元数据的控制面条目；插件管理 API 留在内核。
- `@epscheduler/plugin-settings`（id `settings`，显示名「设置」，order 75，
  `canDisable: false`，`requires: []`）：metadata-only 设置壳，提供 `web:settings`
  （不可停用），独立于 admin。
- `@epscheduler/plugin-admin`（id `admin`，显示名「系统管理」，版本 `1.0.0`，order 80，
  `canDisable: true`，`requires: []`）：组件为 `adminPlugin`，只注册用户与审计宿主路由
  （`/api/users*`、`/api/system/audits`；组件 `api:users`/`api:audits`，无 `web:system`）。
  停用只移除这些 API，设置页保持可用。

`GET /api/plugins` 要求 `read`（所有已认证用户可读；匿名请求返回 401）；其余插件管理
端点要求 `admin`。响应包含每个插件的 `source` 与 `error`，因此插件元数据与错误文本
不得包含密钥。编译进控制台的 Web 页面与 CLI 命令模块独立于扩展注册：`apps/web` 提供
jobs（含作业编辑器）、runs、backfill、alerts、catalog、assets/files、plugins 与 settings 页面；admin 没有编译页面或 `web:system` 组件。`apps/cli` 提供 `jobs`（job）、`runs`（run）、
`catalog`（nodetypes）与 `plugins`（plugin 命令组）模块。服务端通过 `registerWebPage`、`registerSlot`、`registerApiRoute`、
`registerCliCommand`、`registerHostRoute` 与 `registerSettings` 的贡献遵循上述扩展运行时规则。
编译进 CLI 的模块元数据英文显示名为 `Jobs`、`Runs`、`Catalog` 与 `Plugins`。Web 与 CLI 布局见
[architecture.md](architecture.zh-CN.md#web-与-cli-承载壳)，HTTP 结构见
[api-contract.md](api-contract.zh-CN.md#插件)。

### 作业级资源

作业在个人共享资产之外还提供按不可变作业 code 定位的作业级资源树。宿主资源服务（核心
`eps-job-resources`，由内置 jobs 接线）保存草稿元数据与不可变修订快照；插件代码只通过注入的
解析器读取。契约如下：

- 配置值用 `job://<relative-path>` 引用作业资源（例如 `job://jobs/etl.py`、
  `job://scripts/task.py`、`job://files/config.json`）；无前缀路径仍是经
  `userAssets ?? assets` 解析的个人共享资源。`job://` 仅在作业上下文中合法（草稿校验、发布、
  hooks 与作业节点）；缺失/外部作业上下文返回 `job_asset_unavailable`。
- `NodeExecutionContext` 与 hook 上下文暴露可选的 `jobAssets?: JobAssetsService`：
  `{ jobCode, root, readOnly: true, resolve(relativePath): string }`。`resolve()` 校验安全的
  相对路径，拒绝符号链接逃逸与缺失文件并抛出 `JobAssetError` 错误码（`invalid_asset_path`、
  `job_asset_not_found`）。SDK 导出 `JobAssetsService`、`JobAssetError`、`isJobAssetRef`、
  `parseJobAssetRef` 与 `assertSafeJobAssetPath`。
- 内置 `general.code`（`module_path`）、`general.script`（`path`）、`general.file_list`
  （`dir`）与 `general.file_read`（`path`）接受 `job://`。`general.file_write` 以
  `job_resource_read_only` 拒绝 `job://`（校验 issue 与运行期错误）；运行请求返回 422
  `validation_failed` 并带该 issue。`general.command` 的相对 `cwd` 继续使用共享
  `ctx.assets`。不消费 `jobAssets` 的节点保持旧行为。
- 测试运行/测试重试注入草稿解析器（`resourcesFrom: "draft"`）；正式运行、调度器/webhook、
  重试、重跑与补数注入最新已发布修订快照（`resourcesFrom: "revision"`；没有资源且没有
  `job://` 引用的旧修订为 `"none"`）。快照缺失/损坏以 `job_resource_missing` 失败，绝不回退
  到草稿/个人文件。Hooks 使用同一运行解析器；子作业解析自己的作业作用域，绝不继承父解析器。
- 资源限制为 2,000 文件、512 KiB/文件、32 MiB/作业、12 段路径与 240 字符，内容为严格
  UTF-8 文本且无 NUL，拒绝符号链接穿越与不安全 Windows 名称。`resourcesDigest` 对按路径排序的
  `<path>\0<sha256>\n` 行计算 SHA-256，并参与重跑节点复用。资源变更操作、草稿保存、发布、
  回滚、删除、复制、迁移与导入由每作业异步 FIFO 互斥锁串行化；已发布快照只读。
- 宿主 API/生命周期（资源 CRUD、migrate、copy、export/import bundle、删除归档/恢复、
  publish/rollback）属于 jobs 宿主路由；完整契约、权限、错误码与审计见
  [job-resources.zh-CN.md](job-resources.zh-CN.md) 与
  [api-contract.zh-CN.md](api-contract.zh-CN.md#作业级资源)。插件不得写入 `job://` 路径或绕过
  只读解析器。

## 5. 节点定义

插件注入 `nodes`，并通过 `ctx.nodes.register(definition)` 注册节点类型。注册返回一个 disposer；`ctx.effect` 是首选形式。节点定义包含：

- 标识：`code`、`category`、`displayName`、`description`，可选的 `version` 与可选的 `docs` Markdown；
- `configSchema`：节点配置的 JSON Schema draft-07 子集（不支持远程 `$ref`，不支持自定义代码关键字）；
- `outputs` 或 `outputsFromConfig(config)`：产出的键，后者存在时优先；
- `sideEffects`：真实运行是否改变外部状态；
- `scopes`：可选的 `("flow" | "hook")[]`，省略时默认两者均可，以兼容既有插件。流程节点需要 `"flow"`、钩子需要 `"hook"`；校验与 Runner 都会拒绝不允许的位置；
- `runInTestMode`：为 `true` 时，测试运行真实执行 `execute`（而不是 dry-run/跳过），也可作为钩子在测试运行中触发；默认 `false`；
- 可选的 `validate(config, ctx)`、`dryRun(config, ctx)`、`execute(input, ctx)`。

`execute` 返回节点的输出对象或值，并接收插值后的配置、统一参数、祖先命名空间、logger、process 与 secrets 服务以及 `AbortSignal`。测试通道在提供了 `dryRun` 时改为运行 `dryRun`：纯节点正常执行并返回真实输出；有副作用的节点返回预览并跳过副作用。`dryRun` 返回 `ok: false` 会使节点失败。跳过副作用的 dry run 仍然必须返回下游纯节点所需的数据。
`runInTestMode: true` 的节点是显式例外：测试运行调用 `execute`。测试运行默认跳过钩子，只有声明该标志的钩子节点才会触发；用户取消与服务关闭永不触发钩子。

每次执行的上下文包含可选 `runInfo`：`{jobCode, jobName, runSeq, mode, triggerType, source}`，其中 `source` 为 `{kind: "node", nodeKey, title, typeCode}` 或 `{kind: "hook", event: "on_success" | "on_failure", title, typeCode}`。钩子上下文还包含 `outcome: {status: "success" | "failed", failedNodes: [{nodeKey, title}]}`。告警节点用它生成固定平台文案；该快照不包含解析后的密钥。

供 Web 控制台使用时，`configSchema` 的属性可以携带不参与校验的界面提示。
`x-hidden: true` 保留旧字段的存储但不渲染；字段值会保留，隐藏字段的服务端
校验错误仍会显示。`x-widget: "remote-select"` 配合 `x-options-url` 渲染通用的
远程下拉框。`x-options-url` 必须是同源相对路径（以 `/` 开头、不以 `//` 开头、
不含反斜杠）；表单项发出携带会话 Cookie 的 `GET`，预期响应
`{items: [{value, label}]}`。`x-empty-text` 覆盖默认空态文案；可选的
`x-empty-link` 与 `x-empty-link-label` 添加同源链接。加载失败时提供重试。当前值
不在远端选项中时，保留为禁用的「选项不可用」条目，绝不静默清空。`description` 是面向
Agent/API/CLI 的详细技术文档，Web 表单与 Tooltip 都不渲染它。可选字符串扩展 `x-help`
是可操作的简洁 Tooltip 指引（格式、示例、默认值或后果），单行且通常不超过 60 字，而不是
一段长说明；在字段 label 旁以信息图标和 hover/键盘聚焦 Tooltip 展示；可选短
`placeholder` 提供就地示例；必填星号、校验错误与 loading 状态仍就地展示。general 的 13 个
节点共提供 99 处 `x-help`（97 个定义处，code/script 共享的 language/runtime 提示各计一次），
同时保留完整 `description` 文本；外部插件若要显示 Web 提示需自行添加 `x-help`。这些提示不改变 JSON
Schema 校验行为。

校验与执行上下文还携带 `userId`：供插件做权限与凭据检查的通用有效身份。
校验与测试运行使用操作者（校验或发布的操作用户、测试发起者、测试重试时的
重试用户）；真实运行使用最新已发布修订的发布者（`created_by`），包括定时与
webhook 触发。对调度器、webhook、未知等非真实用户操作者，`userId` 为
undefined，插件 MUST 将其视为可选。执行上下文还暴露可选 `userAssets`：测试运行与重试使用
发起用户；正式运行与重试（手动、调度器、webhook、retry-failed）使用最新已发布修订的
发布者（`created_by`），与触发者无关；钩子使用同一运行身份。`general.code` 与
`general.script` 通过 `ctx.userAssets ?? ctx.assets` 解析；提供 `userAssets` 但文件缺失或
作用域不可用时 MUST NOT 回退到旧版/共享资产（`job://` 作业资源读取改用运行的 `jobAssets`
解析器，见[作业级资源](#作业级资源)）；作用域不可用（发布者未定义/已删除）会抛出
`asset_owner_unavailable` 并安全失败。只有 code/script 个人资产被隔离；其他节点（例如
`general.command` 的 `cwd`）与旧版 `ctx.assets` 使用者继续使用共享根目录。测试看不到其他
用户的文件。提供账号类功能的插件自行保存并加密数据，并使用 `userId` 执行属主或隔离规则。

节点类型 code 以及现有配置字段的语义属于兼容性表面。重命名节点 code 必须使用新 code；改变现有字段的含义需要插件主版本升级，并附带迁移说明。

内置 `general.code` 与 `general.script` 节点的 Web 属性面板隐藏原始 `module_path` / `path`
输入，改为展示「代码文件 / 脚本文件」区：当前文件名与逻辑路径（或空态），并为可编辑作业的
用户提供上传文件、选择已有文件、在线编辑以及作用域/迁移操作；作业编辑器中的只读角色只看到
当前文件或空态，没有操作按钮。底层配置仍保存 `module_path`（代码）或 `path`（脚本），因此
API、CLI 与 Agent Schema 不变。

节点属性面板的上传、选择已有文件与在线编辑默认使用当前作业作用域，写入
`job://jobs/<basename>`（代码）或 `job://scripts/<basename>`（脚本）；可切换到「我的共享」
使用无前缀个人文件。旧无前缀引用显示兼容徽标与显式迁移（通过
`POST /api/jobs/:code/resources/migrate` 预览/确认改写），绝不自动迁移。作业作用域内接受任意
安全的 UTF-8 文本扩展名（≤512 KiB、无 NUL），编辑目标为固定逻辑 `job://` 路径；个人上传保持
节点语言的扩展名规则。资源编辑器保留 SHA-256 冲突保护与未保存确认；作业资源文案说明草稿/
发布快照语义，个人文件保持实时生效。文件选择弹窗在作业作用域调用
`GET /api/jobs/:code/resources/files`，个人作用域调用 `GET /api/assets/code/files`（`read`
权限，仅自己的文件）。

**文件管理** 页面（`/files`，属于 assets 内置插件，通过 `web:files` 提供且 requires
`api:assets`）有两个根作用域：**作业资源** 列出作业，editor/admin 可浏览每个作业的目录树并
上传/编辑/删除任意安全 UTF-8 文本文件（viewer/operator 可浏览但看不到写操作；服务端仍拒绝
未授权写入）；**我的共享** 保持个人目录树与上传/编辑/删除行为及既有个人限制。个人代码资产
继续按用户隔离（通过可选 `NodeExecutionContext.userAssets` 使用 `users/<userId>/`；前缀路径
绝不出现在配置或 API 响应中），测试运行使用发起人的文件，正式运行/hooks 使用最新修订发布者
的文件。作业资源执行改用运行的草稿/快照 `jobAssets` 解析器（测试草稿、正式最新已发布修订、
旧修订 `none`；快照缺失 → `job_resource_missing`）。发布者已删除/不可用时仍以
`asset_owner_unavailable` 安全失败，绝不回退旧版/共享资产。文件在运行时读取，因此保存的更改
作用于后续运行（包括已发布作业）。旧基础根目录文件在启动时使用 `.legacy-assets-migrated-v1`
一次性复制到符合条件的现有个人根（admin/editor 或修订发布者）；这一旧文件复制步骤本身不新增
数据库迁移（migration v4 是作业资源模式，v5 是作业负责人/授权模式）。存储、端点与限制见
[job-resources.zh-CN.md](job-resources.zh-CN.md) 与
[api-contract.zh-CN.md](api-contract.zh-CN.md#代码资产)。

内置的 `general.code`（模块中的入口函数）与 `general.script`（脚本文件）节点通过 `language` 字段（`python`、`javascript`、`typescript`）和可选的 `runtime` 命令选择运行环境（见 `GET /api/runtime-environments` 与 `EPS_RUNTIME_ENVS`）。language 枚举与 runtime 适配器可扩展；新增语言时必须保持省略 `language` 等价于 `python`，并校验该语言的文件扩展名/配置。其他提供执行节点的插件应遵循相同规则：节点的名称/描述必须清楚说明其支持的运行环境；多语言节点必须暴露显式的语言选择器，而不是默默假定为 Python。

## 6. 发布索引

每个 GitHub Release 是一次发布列车，附带 `eps-plugins.json` 以及它列出的每个 tarball：

```json
{
  "format": 1,
  "release": "2026.12.0",
  "commit": "<full git commit>",
  "plugins": [
    {
      "name": "@acme/eps-plugin-warehouse",
      "version": "1.2.0",
      "displayName": "Warehouse nodes",
      "description": "Lookup nodes for Acme Warehouse",
      "tarball": "acme-eps-plugin-warehouse-1.2.0.tgz",
      "sha256": "<64 lowercase hex characters>",
      "engines": { "epscheduler": ">=1.0.0 <2" },
      "apiVersion": 1,
      "permissions": ["subprocess", "network", "secrets:warehouse"],
      "nodes": [{ "code": "acme.warehouse.lookup", "displayName": "Warehouse lookup" }]
    }
  ]
}
```

- `format` MUST 为 `1`。`commit` MUST 是发布标签对应的完整 commit SHA。`release` 是发布列车版本。
- 同一个索引内的包名 MUST 唯一。`name` 用于选择包。
- tarball 是 npm-pack 风格的归档，顶层目录为 `package/`。它们是确定性的构建产物，且不包含安装脚本。
- `sha256` 是确切 tarball 字节的小写 SHA-256。

发布标签和 commit 是已解析身份的一部分。宿主验证获取到的 release 的 commit 与已确认的 commit 一致，并验证索引中的 commit 与之匹配。校验和防止解析与安装之间的损坏和替换；它们不是签名。

### 本地发布流水线

`scripts/release-plugin.mjs` 是零依赖 Node.js 脚本，可将单个包构建为确定性的离线 bundle，并可通过管理员 API 部署。用 `node` 直接运行（无需安装依赖或先构建 `packages/plugin-tooling`）：

```bash
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo \
  --deploy --server https://eps.example.com --token-file /secure/eps-token --activate
```

- 包目录或脚本自身在 git 中存在已修改、已暂存或未跟踪文件时拒绝发布；`--allow-dirty` 可显式跳过该检查。打包前校验包清单、入口目标、`epscheduler` 元数据、非空节点目录、README 版本号（存在 `README.zh-CN.md` 时一并校验）与 `files` 白名单。
- tarball 具有确定性（`package/` 下路径排序、`mtime=0`、`uid=gid=0`），`eps-plugins.json` 按上文格式生成并使用 `HEAD` 的 git commit。`--check-only` 只做校验并计算相同摘要，不写产物。
- `--deploy` 解析离线 bundle，核对服务端返回的 commit/release/版本/摘要/节点目录，以确认标志及预期 commit 与摘要安装；带 `--activate` 时通过回滚端点切换到目标版本，并从 `GET /api/plugins` 验证 `activeVersion`、`status`、`enabled` 与节点目录。安装后的任一步失败都会尝试恢复上一活动版本（首次安装激活失败则尝试停用）并报告结果；token 文件内容绝不打印。bundle 路径由服务端解析，因此必须对服务进程可读。

## 7. 安装流程

1. 解析规范的 GitHub URL `https://github.com/<owner>/<repo>`，可附带可选的 release 标签/ref。宿主拒绝其他 scheme、主机、端口、userinfo、IP 字面量以及 URL 中的凭据。凭据只来自 `EPS_GITHUB_TOKEN` 或服务器的 git credential helper，绝不会被持久化或记录到日志。重定向绝不携带 token。
2. 获取 release 资产，并校验索引、包名、engines、API 版本与静态目录。返回候选，包含 release 标签、权威 commit 以及每个候选的 tarball 名称与 SHA-256。
3. 操作者明确确认一个包。安装请求携带已确认的 `expected.commit` 与 `expected.sha256`。
4. 重新获取或复用不可变的已解析 release，在激活前验证 commit、索引/包/tarball 摘要以及 manifest 一致性。release 发生变化会以摘要或 release 不匹配失败。
5. 解压到全新的临时目录，然后原子地移动到不可变的版本化目录。拒绝绝对路径、`..`、反斜杠、符号链接、硬链接、设备文件、Windows 保留名称、超过 512 个文件、超过 240 字节的路径、单个文件超过 32 MiB 或未压缩总大小超过 64 MiB。
6. 在带超时的子 Cordis fiber 中激活。验证已注册的节点 code 与静态目录完全一致，且没有任何 code 与其他活跃提供者冲突。激活失败会连同错误一起记录；其他插件与宿主继续运行。
7. 激活后校验包的插件级 `requires` 与启用组件的 `requires`。缺少依赖会停用插件（不残留扩展页面/节点），返回 409 `plugin.dependency_unavailable`（details 为 `{name, requires, missing, componentMissing?}`），并将安装记录保留为 `status: "failed"`、`enabled: false`、`active_version: null`（可移除；`install-bundle` 与 `install-upload` 在激活包时同样适用）。已存在活动版本时不会静默切换，因此新安装的非活动版本在启用或回滚前不做激活与依赖校验。

已安装版本不可变。安装不会静默切换已活跃的版本；操作者需显式启用或回滚。当有活跃或排队中的运行正在使用某插件的节点时，禁用、切换或移除该插件会被拒绝。移除被任何已发布修订引用的包会被拒绝；禁用则被允许，但会明确影响这些作业。

回滚会激活目标版本并校验插件级与启用组件依赖；失败时停用目标、恢复上一活动版本（没有则
置为 failed），返回 409 `plugin.dependency_unavailable`，且不暴露失败目标的路由/页面。
启动时（`init`），持久化的外部插件在激活后接受校验：缺少插件/组件依赖会置为
`enabled: false`、`status: "failed"`、`active_version: null` 并记录错误消息；这些插件会在
其他外部插件加载后分多轮重试，直到某一轮没有任何进展（多级反序依赖链可逐步收敛），最终
仍无法满足依赖的插件保持 failed/disabled；持久化为启用的内置组件若缺少依赖组件，会向
`plugin_component_state`（migration v3）写入 `enabled=0` 自动停用。migration v4 新增作业资源、migration v5 新增作业负责人与授权；组件门控本身仍使用 v3。

## 8. 私有与离线安装

私有仓库使用上文所述的服务器端读取凭据。API 和日志不得回显 token，也不得回显所选包元数据之外的私有仓库内容。

离线包是一个目录（或该目录的确定性 `.tgz`/`.zip`），包含 `eps-plugins.json` 及被引用的 tarball。`eps plugin fetch` 在联网机器上创建它。在目标机器上，`eps plugin install-bundle <path>` 将服务器本地路径发送给仅管理员可用的安装端点，该端点执行与 GitHub 安装相同的索引、commit、摘要、manifest、解压与激活检查。Web 控制台也可以上传本地 `.zip`/`.tgz`/`.tar.gz` 离线包；`POST /api/plugins/resolve-upload` 暂存它，`POST /api/plugins/install-upload` 在操作者确认后安装选中的包。上传归档遵循与插件 tarball 相同的条目数、路径、类型与大小限制（512 个条目 / 240 字节路径 / 单文件 32 MiB / 总计 64 MiB；上传大小上限 64 MiB）。目标机器不需要访问 GitHub 或 token。

## 9. 版本与修订固定（pins）

- 插件包遵循 semver。宿主版本与插件 API 版本分别独立检查。
- 每个作业修订固定其节点和 hook 实际使用的每个提供者：`name -> { version, sha256? }`，外加宿主版本。内置节点包按版本固定；已安装的包还携带 tarball 的 SHA-256。
- 若某修订所固定的提供者版本/哈希未处于活跃状态，该修订的运行会被拒绝并给出阻断性错误。请重新校验并重新发布，或回滚插件。已安装但未使用的插件绝不会阻断运行。
- 安装或启用某个包时，若它注册的节点 code 已被另一个活跃插件拥有，则该操作失败且不干扰现有提供者。
