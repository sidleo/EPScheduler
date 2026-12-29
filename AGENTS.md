# 项目协作规范

## 适用范围

适用于整个仓库：pnpm workspace（`packages/*`、`apps/*`、`plugins/*`、
`examples/*`）以及独立的 `tests/` 包。环境搭建与架构先读 `README.md`。
改动公共接口前先读 `docs/architecture.md`、`docs/api-contract.md`、
`docs/plugin-spec.md` 与 `SECURITY.md`；涉及旧版兼容时读
`docs/migration.md`。

## 架构原则：一切皆插件（强制）

业务能力必须作为插件交付；目录、依赖和命名边界是硬约束，不能以「历史遗留」「先放 core 方便」为理由绕过。

- **仓库只含自身源码与内置插件**：当前仓库只包含 EPScheduler 自身源码与 `plugins/<name>` 下的内置插件包（包名 `@epscheduler/plugin-<name>`；共 10 个：general、nodes、assets、jobs、runs、backfill、alerts、scheduler、catalog、admin；`plugins`/`settings` metadata-only 项仅在 server manifest 声明）。`plugins/` 根下只有这些内置插件包，没有 `builtin`/`external` 子层。外置插件不在本仓库：源码在独立仓库/目录（例如兄弟目录 `../EPScheduler_feishu` 仓库）中维护，运行时安装副本在 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`；`data/` 已被 `.gitignore` 忽略，不进 Git）。禁止重新引入 `plugins/builtin`、`plugins/external`，或把外置插件源码、安装副本放入受版本控制目录。
- **`packages/` 只放内核、公共库和工具**：仅 `core`、`sdk`、`plugin-tooling`。禁止在 `packages/` 新增 `plugin-*` 包或业务功能模块；禁止向 `core` 重新加入 `feature-*.ts`、`builtin-features.ts` 之类的内置业务实现。
- **core 只留最小内核与无法插件化的基础服务**：新增业务路由、页面、调度、告警、密钥/触发 provider 或其他业务能力，一律放进对应插件包。插件包负责暴露/接线服务；新增实现前先证明它属于内核，并在架构文档写明边界。
- **宿主壳不承载业务插件**：`apps/server` 只做组合根与装配；`apps/web` 只做控制台壳、宿主页面和扩展宿主，内置插件页面由对应 `plugins/*` 拥有，外部插件页面走 `registerWebPage`/iframe；`apps/cli/src/commands/` 只放 CLI 命令组，不称为插件包，服务端插件命令通过扩展运行时提供。
- **统一的插件契约**：内置与外置只按加载/发行方式区分，两者使用同一插件契约与清单，不制造第二套契约。`plugins`、`settings` 这类 metadata-only 内置项只在 server manifest 声明，不伪造空包。
- **兼容层不等于新代码命名**：对外 API、旧 URL、既有包名和 testid 可保留兼容别名，但必须限制在明确标出的兼容层；新代码禁止沿用已淘汰的内部名字（`packages/plugin-*`、`packages/plugin-kit`、`plugins/builtin`、`plugins/external`、`apps/cli/src/plugins`、`pages/{editor,runs,plugins}`、`src/plugins`、`BackfillPage`、`SystemPage`、`web:system`）。
- **提交前自检**：新能力归哪个插件？有没有误改 `packages/` 或往 core 加业务？manifest、组件、slot、测试与双语文档是否同步？发现旧原则残留时先纠正结构，不要只改文档。

## 改动归属

- `packages/sdk`：共享公共类型与契约，包括节点上下文（`NodeExecutionContext`，含
  `userAssets`）、扩展运行时（Web/API/CLI/设置贡献 `registerSettings`）与插件元数据；
  公共契约变化时同步更新这里。
- `packages/core`：基础服务实现（存储、认证、图、执行器、资产、批量运行、告警、密钥与触发器运行时、插件与扩展运行时、API 内核）以及个人资源实现：`Assets`（按用户作用域 `assets/users/<userId>/`）、
  代码资产 API、legacy 资源迁移与 runner 执行身份。`apps/server` 是组合根；`apps/cli`
  是面向 agent 的 HTTP CLI（英文帮助、确定性 JSON、错误含状态/错误码/下一步提示）。admin 与
  scheduler 插件实现位于 `plugins/admin`、`plugins/scheduler`。
- `packages/plugin-tooling`（`@epscheduler/plugin-tooling`）：插件清单/索引校验、安全打包与解压、作者测试辅助工具（helper
  当前不注入 `userAssets`/`userId`，见其 README）。
- `plugins/general`：仓库内通用节点插件，13 个节点含 `general.code` / `general.script`
  （`language` 支持 `python` / `javascript` / `typescript`，带 `runtime`）；代码/脚本
  通过 `(ctx.userAssets ?? ctx.assets).resolve(...)` 解析个人文件，提供 `userAssets`
  时缺失或不可用不得回退旧全局目录。外置飞书插件源码位于独立仓库（例如兄弟目录 `../EPScheduler_feishu`），不在本仓库。
- `apps/web`：React 控制台。内置页面编译进 Web；外部插件的 Web 页面由插件提供静态资源，
  通过 `/ext/<pluginId>/<pageId>` 的 iframe 嵌入（设置页复用同一页面），因此浏览器确实会
  在 iframe 内加载插件提供的 JS。节点表单由 API 返回的 JSON Schema 驱动：`description`
  是给 agent/API/CLI 的技术文档，Web 不渲染；`x-help` 才是 Web 字段 Tooltip；界面与文案
  遵循 `apps/web/DESIGN.md`。内置页面包含作业/编辑器、运行、节点目录、文件管理
  (`/files`)、插件（仅 admin）、设置（所有已登录角色；系统设置分区仅 admin）。插件页为
  单一可折叠「内置插件」组（默认收起，扁平展示全部内置）加直接平铺的第三方插件。
- `examples/`：中性的插件模板。`tests/`：独立黑盒测试，保持不 import 产品内部实现，
  细则见 `tests/README.md`。

不要提交凭据、个人路径、客户/业务数据、组织专用节点名、生成产物、本地
数据目录、`.env` 文件或报告。示例与夹具使用中性占位符。

## 依赖与安全

- 使用 Node.js 24+ 与 pnpm 11.21，并同步维护 `pnpm-lock.yaml`。上游
  `cordis` 精确锁定为 `4.0.0-rc.16`，改锁版前检查所有包。
- 插件以预构建 tarball 分发，按清单、commit 与校验和验证。不要给插件包
  增加安装期 lifecycle scripts。清单/index 的 `nodes` 合法即可，允许省略或空数组。
- 插件以服务进程权限运行；清单中的 `permissions` 只是披露，不是沙箱。
  不要削弱路径、归档、校验和、兼容性或本地上传校验。
- 个人代码/脚本资源按用户隔离：代码资产 API（`GET/PUT/DELETE /api/assets/code`、
  `GET /api/assets/code/files`）能力为 `read`，任意已登录用户只能读写自己的
  `users/<userId>/`；匿名 401，Cookie 非 GET 需 CSRF，跨用户访问 404 且不泄漏内容，
  管理员也不能跨用户访问；成功 DELETE 记录 `asset.delete` 审计，失败不审计。不要把
  个人作用域改回共享根目录，也不要引入 `users/<id>` 前缀到节点配置/响应。
- 作业按负责人/授权隔离（migration v5）：作业归属真实用户账号（`jobs.owner_user_id`）并可有
  `job_authorizations` 显式授权名单；`JobDraft` 不再包含负责人字段。非管理员只能查看/操作存在有效
  负责人账号且调用者是其负责人或被授权人的作业（及其修订、资源、运行、日志、批量运行、告警、事件、
  统计与归档），不可见作业对直接访问返回 404、对列表/事件流/统计过滤；无负责人（负责人被删或存量
  未匹配）的作业仅管理员可见/可操作，其他用户的授权行保留但无负责人期间不生效，重新指定负责人后
  恢复生效；管理员对无负责人作业单独提交非空授权名单返回 400 `invalid_request`。编辑（`edit`）与
  运行（`run`）在可见性之外仍要求全局角色能力，授权不提升角色；只有负责人或管理员可通过
  `PUT /api/jobs/:code/access` 修改负责人/授权名单（该路由用 `read` 能力，处理器与每作业锁内均复核
  负责人/可见性；负责人即使角色不能编辑/运行也可管理访问权限，转让/撤权后排队请求会被拒绝，访问
  变更不重算排期），管理员始终例外且可出现在授权名单中（无需显式授权）。作业访问管理与草稿、发布、
  回滚、删除、资源写入等写操作在每作业 FIFO 锁内复核可见性/负责人。调度器、webhook 与 hooks 等
  自动触发不检查负责人，停用/删除负责人不影响自动运行。创建、复制、导入的新作业归操作者所有；存量
  作业按旧自由文本 `draft_json.owner` 与用户名精确匹配回填一次（migration v5 的 `ALTER TABLE` 与
  回填在同一事务）；删除用户清理其负责人身份与授权并在同一事务完成。归档清单保存负责人/授权并在
  恢复时保留（现代归档的 `owner_user_id` 为 null 或账号已删除时保持无负责人，授权行恢复但无负责人
  期间不生效）；仅真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退用旧
  `draft_json.owner` 匹配用户名。告警 ack 对非管理员只允许当前 active/history 中可见的告警，隐藏与
  未知 key 统一 404 `alert_not_found`（管理员未知 key 保持旧行为）；`/api/events` 每条事件重新认证
  并读取最新角色，降权/停用/删除/会话失效立即生效。不要削弱上述可见性过滤、权限校验或自动触发语义；
  契约见 `docs/api-contract.md`（Job access control）与双语文档。
- 执行身份：测试运行/重试使用发起用户；正式运行/重试（手动、调度器、webhook、
  retry-failed）及 hooks 使用最新已发布修订的发布者（`created_by`）；`userAssets` 由
  runner 注入，不可用时安全失败，不能回退 legacy 根。`general.command` 等仍使用共享
  `ctx.assets`；个人隔离是 API/运行时作用域，不是对受信任插件代码的沙箱。
- 作业级资源（migration v4）：根目录 `EPS_JOB_RESOURCES_DIR`（默认 `<dataDir>/job-resources`，
  `data/` 已忽略，需与 `EPS_DATA_DIR` 一起备份/部署）。`job://<relative-path>` 仅用于作业上下文；
  测试运行/测试重试读取草稿（`resourcesFrom: "draft"`），正式/调度器/webhook/重试/重跑/补数读取
  最新已发布修订快照（`"revision"`；无资源且无 `job://` 的旧修订为 `"none"`），重试/重跑沿用
  “最新已发布修订”规则。快照缺失/损坏返回 409 `job_resource_missing`，绝不回退草稿或回退到
  个人文件；已发布快照只读，`general.file_write` 对 `job://` 返回 `job_resource_read_only`；
  无前缀路径仍是个人 `userAssets ?? assets`，`general.command` 的相对 `cwd` 仍用共享
  `ctx.assets`。资源写入/删除、草稿保存、迁移、发布、回滚、删除、复制与导入由每作业异步 FIFO
  互斥锁串行化；`publish` 校验后重读草稿。资源仅接受严格 UTF-8 无 NUL 文本，限制 2,000 文件、
  512 KiB/文件、32 MiB/作业、12 段路径、240 字符，拒绝符号链接穿越；`resourcesDigest` 参与
  重跑复用。删除先归档（失败回滚），归档恢复固定停用且不恢复 webhook token；copy 不复制修订/
  历史/token；默认 YAML 导出/导入不变，`?include=resources` 的 `eps-job-bundle` 才携带资源；
  个人→作业 migrate 只复制不改写个人源文件。不要削弱这些语义；契约见 `docs/job-resources.md`
  与 `docs/job-resources.zh-CN.md`，UI 以 `apps/web/DESIGN.md` 为准，改动需同步测试与双语文档。
- Legacy 资源迁移在启动时一次性复制（不移动/不覆盖），标记
  `<EPS_ASSETS_DIR>/.legacy-assets-migrated-v1` 存在即跳过；不要删除标记或绕过迁移
  规则来重放/复活已删文件，变更前需备份 assets。这一 legacy 复制步骤本身不新增数据库 migration；
  当前 schema 已到 v5（作业资源 + 作业负责人与授权）。
- 扩展设置贡献走 `ctx.extensions.registerSettings(owner,{id,title,description?,order?,pageId})`
  与 `GET /api/ext/settings`（`read`）；设置页由始终启用的 `@epscheduler/plugin-settings`
  （`web:settings`）提供，对所有已登录角色可用且独立于 admin；非 admin 只展示插件设置且不请求管理 API；被活动 settings 分区引用的外部页面从主导航
  隐藏，设置不可用/加载失败时 fail-open，直达路由保留。文件管理页由 assets 插件
  `web:files` 组件（requires `api:assets`）提供。
- 调度器 Cron 使用 `croner`：接受 5 段标准或可选 6 段含秒，拒绝 7 段/越界/畸形；
  时区错误为 `invalid_timezone`。启用作业前校验草稿 schedule，非法 cron 返回 422
  `validation_failed` 且不改变状态。
- 用户密码策略：只要求长度至少 6 个字符的字符串，不限制字符组成或最大长度、不裁剪；
  创建/重置密码在 core、Web 表单提示与 mock 中保持一致，不要额外增加强度规则。
  已登录用户可在右上角用户菜单「修改密码」自助改密（`POST /api/auth/change-password`，
  校验原密码；当前会话保留，该用户其他会话失效；成功审计 `auth.password.change`）。
- 遵循 `SECURITY.md`。不要把密钥放进源码、夹具、节点输出、日志、导出的
  YAML 或文档。

## 开发与验证

除特别说明外都在仓库根目录执行：

- `pnpm install --frozen-lockfile`：按锁文件安装依赖。
- `pnpm build`：构建 workspace 各包。
- `pnpm typecheck`：先构建，再类型检查全部包。
- `pnpm test`：先构建，再运行根 Vitest（覆盖 `packages`、`apps`、
  `plugins`、`tests` 的 `*.test.ts`，不含 Playwright）。Web 包单测可用
  `pnpm --filter @epscheduler/web test`。
- 浏览器 E2E：`cd tests && npm ci && npm run e2e`（等价于
  `node tests/e2e/run-e2e.mjs`，会构建 Web 并在隔离临时数据/端口启动服务）。先构建，
  且不要在清空 `apps/web/dist` 的构建进行时并发运行 E2E；dist 已是最新时可用
  `EPS_E2E_SKIP_BUILD=1`。公开仓库的 E2E 只使用通用 fixture，不包含私有插件名称、
  专用断言或私有 bundle 环境变量；私有插件的测试与集成脚本放在对应私有仓库。可选环境
  变量与计数见 `tests/README.md`。
- 公开前运行 `pnpm scan:public` 与
  `node scripts/scan-public.mjs --history`。私有词表用仓库外的
  `EPS_DENYLIST_FILE` 或 `EPS_DENYLIST` 提供，不要提交到仓库。文档改动另需检查双语
  结构、标题层级、围栏、表格行数、本地链接/锚点及 `git diff --check`。
- 行为改动在所属模块的 `tests/` 补单测/集成测试，跨模块契约与 E2E 放在独立
  `tests/` 包。插件改动还要跑 `packages/plugin-tooling` 的检查；见
  `docs/plugin-spec.md` 与 `examples/`。代码/脚本或资源 API 改动需覆盖个人隔离、
  跨用户拒绝、运行时身份（测试=发起人/正式=发布者）与 legacy 迁移行为。
- 新增或修改功能时，同步检查 Agent Skill（`skills/epscheduler/SKILL.md`、
  `skills/epscheduler/references/api.md`）与内置 CLI（`apps/cli`）是否需要更新：
  涉及新接口、命令参数、工作流、权限/可见性或 Web 操作路径时，同步更新并在
  `pnpm build`（或 `pnpm build:skill`）后验证重新生成的 Agent Skill 归档；
  Skill/CLI 版本随服务端版本发布。

## 风格

TypeScript 开启 strict，使用 ESM（`NodeNext`）。遵循周边风格：两空格缩进、
单引号、TS/TSX 语句不加分号。仓库没有配置 linter 或 formatter；保持 diff
聚焦。界面改动同时遵守 `apps/web/DESIGN.md` 及无障碍规则：当前视觉基调为暖纸编辑风
（暖纸 `#FCFAF8` 画布、白色 24px 圆角卡片、暖色细线 `#F0EBE5`、墨黑药丸主操作、
橙色 `#FB8147` 仅作焦点/点缀、语义浅底深字、系统 PingFang SC/Geist Mono 回退栈），
组件样式只引用 `tokens.css` 变量，不引入外部字体/图片，不改既有 testid 与业务逻辑。
后续所有 Web 页面（内置路由与插件自有 iframe 页面）都必须遵守该设计基线：新页面复用现有
tokens 与组件规则，不得另起第二套主题；改版旧页面时同步迁移到该基线；插件自有页面自带
独立样式资源并保持同一视觉语言。公开文档、代码注释与交付物中不写外部参考设计的名称或品牌。
文案分受众：
Web 面向人类（简洁中文、统一术语：图中节点称「节点」不称「步骤」，作业历史称
「修订」而非版本，插件仍称版本；必要细节进 Tooltip，错误说明原因与下一步），
CLI 面向 agent（简短英文祈使句，写清参数/默认/env/约束，结果确定性输出，错误保留
状态/错误码与可执行提示）；字段 `description` 与 `x-help` 分工不可混用。

## 文档

- 以 `docs/` 与各 README 为事实来源；需要上下文时链接过去，不要复制长段。作业级资源契约见
  `docs/job-resources.md` / `docs/job-resources.zh-CN.md`。
- 仓库内纳入版本管理的每个 Markdown 文档都要有英文基础文件与同名
  `<name>.zh-CN.md` 简体中文版本，并保持同步；两版 H1 下都有语言切换
  行。中文版链接到对应的 `.zh-CN.md` 文档。命令、API、示例或链接变化时
  同步修改两版；`AGENTS.md` 是面向协作 agent 的规则，仅中文。
- 本文件纳入版本管理，只写通用协作规则；机器/本地环境相关的地址、路径、
  令牌位置等写入 `AGENTS.local.md`（由 `.gitignore` 的 `*.local.md` 忽略），
  不得写进受版本控制的文件。
- 公共 API、插件契约、界面文案或迁移行为变化时，在同一次改动中更新对应
  文档与测试。根 `pnpm test` 与独立测试的计数会随提交变化，若文档记录了计数，
  改动测试后需同步核对；`tests/README.md` 维护独立套件/E2E 的文件索引、环境变量与
  计数，`apps/web/DESIGN.md` 维护 Web 单测/E2E 基线。

## 提交与 PR

较大改动先开 issue；每个 PR 只处理一件事，补充或更新测试并列出执行过的
命令；可见界面变化建议附前后截图。仓库没有强制提交信息格式或 PR
模板，标题应清楚说明改动目的。
