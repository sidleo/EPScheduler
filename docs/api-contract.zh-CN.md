# EPScheduler v1 HTTP 契约

[English](api-contract.md) | 简体中文

本契约由服务端、CLI、Web 控制台与独立测试共同使用。
字段与查询参数使用 camelCase。存储与 API 中的时间为 ISO 8601 UTC 字符串（`Z`）；时区规则仅用于调度。错误格式如下：

```json
{ "error": { "code": "invalid_request", "message": "human readable", "details": null } }
```

HTTP 状态码：400 无效输入，401 未认证，403 禁止/CSRF，404 未找到，409 冲突，413 载荷过大，415 不支持的归档，422 schema 校验失败，429 限流，500 内部错误，502/503/504 上游插件源不可用（服务端未构建 Agent Skill 归档时返回 503 `skill_unavailable`）。

分页列表端点（`GET /api/jobs`、`GET /api/runs`、`GET /api/system/audits`）接受 `page`（默认 1）与 `size`（默认 20，最大 200），并返回 `{items, total, page, size}`；其他列表端点按各自章节说明返回不分页的 `{items}` 结构。

稳定错误码包括 `invalid_request`、`unauthenticated`、`forbidden`、`csrf_failed`、`not_found`、`conflict`、`revision_dirty`、`revision_missing`、`host_version_mismatch`、`plugin_version_mismatch`、`plugin_unavailable`、`plugin.already_installed`、`plugin.unsupported_url`、`plugin.unreachable`、`plugin.private_repository`、`plugin.no_release`、`plugin.invalid_index`、`plugin.digest_mismatch`、`plugin.release_mismatch`、`plugin.incompatible`、`plugin.invalid_package`、`plugin.duplicate_node`、`plugin.activation_failed`、`plugin.active_runs`、`plugin.referenced_by_revision`、`plugin.upload_too_large`、`plugin.unsupported_archive`、`plugin.upload_expired`、`plugin.builtin_readonly`、`plugin.builtin_name_reserved`、`plugin.builtin_conflict`、`plugin.extension_invalid`、`plugin.extension_conflict`、`plugin.extension_id_conflict`、`plugin.dependency_unavailable`、`plugin.required_by`、`plugin.disabled`、`plugin.component_not_found`、`plugin.component_readonly`、`plugin.component_required_by`、`plugin.component_dependency_unavailable`、`plugin.component_in_use`、`skill_unavailable`、`alert_not_found` 与 `internal_error`。代码资产编辑新增 `invalid_asset_path`、`asset_not_found`、`asset_unsupported_type`、`asset_too_large`、`asset_not_text`、`asset_conflict` 与 `asset_owner_unavailable`（个人执行作用域不可用）。

## Agent Skill

- `GET /api/agent/skill/manifest` 无需认证，返回 `{version, filename, bytes, sha256, downloadUrl}`，并带 `cache-control: no-cache`。`version` 为当前运行的服务端版本，`filename` 为 `epscheduler-skill-<version>.zip`，`downloadUrl` 为 `/api/agent/skill/download`，`bytes` 与 `sha256` 描述 ZIP 归档。
- `GET /api/agent/skill/download` 无需认证，以 `application/zip` 返回归档，并带 `content-disposition: attachment; filename="epscheduler-skill-<version>.zip"`、准确的 `content-length` 与 `cache-control: no-cache`。归档包含 `epscheduler/SKILL.md`、`epscheduler/scripts/eps.mjs`（单文件 ESM `eps` CLI）与 `epscheduler/references/api.md`（当前版本的 HTTP 参考）。它不包含凭据、用户数据或已安装插件清单。服务端未构建该归档时，两个接口均返回 503 `skill_unavailable`；显式配置的归档路径缺失、无法读取或版本与服务端不一致时，服务端启动失败，不提供旧归档。
- Skill 版本随服务端版本走。内置 CLI 要求 Node.js 24+，在 `~/.eps/config.json`（权限 0600；可用 `EPS_CONFIG_DIR` 改目录）保存命名实例。`eps instance add <name> --server <url> --token <token>|--token-stdin [--use] [--replace]` 会先用 `GET /api/auth/me` 校验 Agent 令牌再保存；同名实例未传 `--replace` 时拒绝覆盖。`instance list`、`instance use <name>`、`instance remove <name>` 管理实例，命令可用 `--instance <name>` 指定目标。`eps api <METHOD> <PATH> [--body <json>]` 使用所选实例保存的令牌调用任意接口；`eps skill check-update [--all]` 比较内置 CLI 版本与各实例的 manifest（`updateAvailable` 表示服务端 Skill 更新；不可达实例按实例报告 `error`）。`eps login` 可为命名实例保存会话令牌。显式 `--token` 覆盖所选实例令牌；`EPS_SERVER`/`EPS_TOKEN` 是回退设置；显式 `--server` 指向其他 origin 时不会复用所选实例保存的令牌。
- 登录用户在 Web「Agent 接入」弹窗（顶栏用户头像旁图标，用户菜单中也可打开）下载 Skill 并管理 Agent 访问令牌。令牌仍可通过 `/api/auth/ai-tokens` 管理。创建令牌后，弹窗可复制一次性接入提示词，包含 Skill 下载地址、实例地址、建议实例名与令牌。

## 认证与角色

角色：`admin`、`editor`、`operator`、`viewer`。

- `POST /api/auth/login` 请求体 `{username, password}`。设置 HttpOnly 的 `eps_session` cookie（`SameSite=Lax`、`Path=/`、30 天最长有效期，当 `EPS_COOKIE_SECURE=1` 时带 `Secure`）以及可读的 `eps_csrf` cookie。返回 `{user, csrfToken, accessToken}`。`accessToken` 可由 CLI/agent 以 `Authorization: Bearer <token>` 发送。会话 token 是随机的不透明值，以哈希形式存储在 SQLite 中；登出会吊销会话。
- `GET /api/auth/me` 返回 `{user, csrfToken}`。
- `POST /api/auth/logout` 清除会话。
- `POST /api/auth/change-password`（任意活跃会话，仅能修改自己的密码）
  请求体 `{currentPassword, newPassword}` → `{ok:true}`。原密码必须正确
  （否则 400 `invalid_current_password`）；新密码与创建/重置同为至少 6 个字符规则。
  当前会话保持有效，该用户的其他会话全部失效；成功修改审计为 `auth.password.change`。
  Cookie 请求需要 CSRF；Bearer 请求不需要。
- `GET /api/auth/ai-tokens`（仅登录会话，仅本人）→ `{items: [{id, name, createdAt}]}`，按 id 倒序；不返回明文令牌或哈希。
- `POST /api/auth/ai-tokens`（仅登录会话，仅本人）请求体 `{name}`（去除首尾空白后 1–100 字符，否则 400 `invalid_request`）→ 201 `{id, name, createdAt, token}`。`token` 是以 `eps_ai_` 开头的随机不透明值，只在创建响应中返回一次；服务端仅保存其哈希。令牌沿用所属用户的角色与作业可见性，可长期作为 `Authorization: Bearer <token>` 使用，无固定有效期，Bearer 写入不需要 CSRF 头。成功创建审计 `auth.ai_token.create`（target 为令牌 id，details `{name}`，不含令牌）。
- `DELETE /api/auth/ai-tokens/:id`（仅登录会话，仅本人）→ 204；不存在或属于其他用户返回 404 `not_found`。成功撤销立即生效并审计 `auth.ai_token.revoke`（target 为令牌 id）。
- 修改密码与退出登录不会撤销已创建的 Agent 访问令牌；停用用户会吊销其 Agent 访问令牌（重新启用后旧令牌仍失效），删除用户时一并删除。令牌只保存哈希，无法再次查看明文。
- Agent 访问令牌不能列出、创建或撤销 Agent 访问令牌；上述管理接口要求登录会话（Cookie 或登录 accessToken），使用 Agent 访问令牌访问时返回 403 `forbidden`。
- 使用 Cookie 认证的写请求必须提供与 `csrfToken` 相等的 `x-csrf-token`。使用 Bearer 认证的写请求不需要 CSRF 头。CSRF 与 webhook token 的比较均使用常量时间。
- 密码哈希使用内存困难型加盐哈希（`scrypt`）。本地开发种子为 `admin` / `admin123`，除非被 `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD` 覆盖；生产部署必须修改它。重复失败登录会按用户名与来源 IP 在内存中节流。
- 未知用户与错误密码的登录响应完全一致。
- `user` 结构：`{id, username, displayName, role, active}`。

能力矩阵（未列出的操作一律拒绝）：

| 能力 | viewer | operator | editor | admin |
|---|:--:|:--:|:--:|:--:|
| 公开：`/api/health`、`POST /api/auth/login`、`GET /api/agent/skill/manifest`、`GET /api/agent/skill/download` | ✓ | ✓ | ✓ | ✓ |
| `GET /api/auth/me`、`POST /api/auth/logout`、`POST /api/auth/change-password`（任意活跃会话；仅本人密码） | ✓ | ✓ | ✓ | ✓ |
| 管理自己的 Agent 访问令牌（`GET`/`POST /api/auth/ai-tokens`、`DELETE /api/auth/ai-tokens/:id`，仅登录会话、仅本人） | ✓ | ✓ | ✓ | ✓ |
| 读取作业、修订、节点类型、运行、日志、事件、系统信息/统计（非管理员的作业/运行仅限可见作业） | ✓ | ✓ | ✓ | ✓ |
| 读取扩展目录/UI/slots/设置/命令与扩展静态资源（`/api/ext/ui`、`/api/ext/pages`、`/api/ext/slots`、`/api/ext/settings`、`/api/ext/commands`、`/api/ext/assets/*`） | ✓ | ✓ | ✓ | ✓ |
| 创建/读取/更新/删除自己的个人代码资产（`/api/assets/code*`，仅本人作用域） | ✓ | ✓ | ✓ | ✓ |
| 读取可分配账号列表（`GET /api/jobs/assignable-users`） | ✓ | ✓ | ✓ | ✓ |
| 读取可见作业的资源与资源归档（`GET /api/jobs/:code/resources*`、`GET /api/jobs/resource-archives`） | ✓ | ✓ | ✓ | ✓ |
| 创建/更新/删除/迁移可见作业资源、复制可见作业与恢复可见归档（`PUT`/`DELETE /api/jobs/:code/resources*`、`POST /api/jobs/:code/resources/migrate`、`POST /api/jobs/:code/copy`、`POST /api/jobs/resource-archives/:id/restore`） | | | ✓ | ✓ |
| 管理作业负责人/授权（`PUT /api/jobs/:code/access`；仅负责人或管理员） | 仅负责人 | 仅负责人 | 仅负责人 | ✓ |
| 调用扩展 API/CLI 路由（按各自声明的 capability 校验） | ✓ | ✓ | ✓ | ✓ |
| 启动可见作业的 test/real 运行、停止运行、重试失败运行 | | ✓ | ✓ | ✓ |
| 导出可见作业 | | ✓ | ✓ | ✓ |
| 创建/编辑/删除可见作业、校验、发布、回滚草稿、启用/禁用、导入、轮换 webhook token | | | ✓ | ✓ |
| 读取可见作业的 webhook 配置状态 | | ✓ | ✓ | ✓ |
| 读取插件目录：`GET /api/plugins` | ✓ | ✓ | ✓ | ✓ |
| 管理插件：resolve/install/enable/disable/rollback/remove/install bundle | | | | ✓ |
| 列出/创建/更新/删除用户；读取审计日志 | | | | ✓ |

最后一个活跃管理员不能被禁用、删除或降级（包括自我降级），并且用户不能通过 API 删除自己的账号。

### 作业访问控制

每个作业都有真实账号负责人（`jobs.owner_user_id`，创建/复制/导入时为创建人，返回为 `owner`/`ownerUserId`）与可选的显式授权名单（`job_authorizations`，返回为 `JobDetail.authorizations`）。除非调用者是 admin：

- **查看可见性：**只有负责人与被授权人能看到作业及其相关数据——`GET /api/jobs`、作业详情/修订/导出、作业资源与资源归档、运行/日志/事件、批量运行与告警。其他作业会从列表、事件流与统计计数中过滤，直接访问返回 404。可见性要求存在有效负责人账号（`owner_user_id` 指向现有用户）：没有有效负责人的作业（`ownerUserId: null`、`owner: ""`）在管理员指定负责人前仅管理员可见/可操作；其他用户的授权行保留但在无负责人期间不生效，重新指定有效负责人后恢复生效。旧自由文本 `owner` 未匹配到用户名的存量作业迁移为无负责人。
- **实际操作的权限：**可见性通过后，调用者的全局角色能力仍然生效。编辑、发布、删除、资源写入及作业变更需要 `edit`；手动/测试运行、停止/重试/重跑与补数需要 `run`。授权不提升角色：viewer 被授权只能看，operator 被授权只能运行，editor 被授权可编辑与运行。作业访问管理与其余作业写操作在每作业 FIFO 锁内复核可见性/负责人，因此排队中的请求不会越过并发发生的负责人转让或授权撤销。
- **访问权限管理：**只有当前负责人或管理员可以通过 `PUT /api/jobs/:code/access` 转让负责人或替换授权名单；负责人即使角色不允许编辑/运行也可以管理访问权限。对无负责人的作业，管理员若提交非空授权名单必须同时指定负责人，否则返回 400 `invalid_request`。访问权限变更不重算排期。
- **管理员例外：**admin 无需显式授权即可查看、操作与管理所有作业；管理员仍可能出现在授权名单中，但不影响其实际权限。
- **自动运行：**调度器、webhook 与钩子触发不校验负责人/授权；停用或删除负责人不会停止自动触发。

Webhook 路由 `/webhook/:token`、`/api/webhooks/:token` 与 `/api/hooks/:token` 有意设计为免认证：持有高熵 token 本身就是能力。它们不属于会话角色矩阵，仍会以 real 模式运行最新已发布的干净修订。

## 内核与插件 API 归属

内核只提供认证、发布 Agent Skill 归档、管理插件、暴露扩展、报告系统状态和推送事件所需的端点。业务与管理路由都是由内置插件注册的完整宿主路由，仅在其所属内置插件启用期间可用。

| 接口面 | 归属 | 可用性 |
|---|---|---|
| `GET /api/health`、`/api/auth/*` | 内核（`ctx.auth` / `ctx.api`） | 始终可用 |
| `GET /api/agent/skill/manifest`、`GET /api/agent/skill/download` | 内核（`ctx.api`） | 公开；始终可用；随服务端版本发布的 Agent Skill 清单与 ZIP 归档（`application/zip`） |
| `GET /api/plugins` | 内核（`ctx.plugins`） | `read`；匿名 401 |
| `/api/plugins/*` 管理与解析、上传端点 | 内核（`ctx.plugins`） | `admin`；始终可用 |
| `/api/ext/ui`、`/api/ext/pages`、`/api/ext/slots`、`/api/ext/settings`、`/api/ext/commands`、`/api/ext/assets/*`、`/api/ext/api/*`、`/api/ext/cli/*` | 内核（`ctx.extensions`） | 路由始终存在；贡献项随插件生命周期、组件状态与角色白名单生效 |
| `/api/system/info`、`/api/system/stats`、`GET /api/events` | 内核（`ctx.api`） | 始终可用 |
| `/api/assets/code`（`GET`/`PUT`/`DELETE`，`read`）、`/api/assets/code/files`（`GET`，`read`） | 内置 `@epscheduler/plugin-assets`（id `assets`） | 可停用且受 `api:assets` 门控；停用期间对所有调用者 404；每个用户只能访问自己的个人作用域 |
| `/api/jobs*`、`/api/transfer/import/*`、`/webhook/:token`、`/api/webhooks/:token`、`/api/hooks/:token` | 内置 `@epscheduler/plugin-jobs`（id `jobs`，requires `nodes`、`assets`） | 可停用；停用期间 404；`runs` 停用而 `jobs` 启用时公开 webhook 返回 409 `plugin.dependency_unavailable` |
| `/api/jobs/resource-archives*`、`/api/jobs/:code/resources*`、`POST /api/jobs/:code/copy` | 内置 `@epscheduler/plugin-jobs`（`ctx.jobs` / `ctx.jobResources`） | 可停用且受 `api:jobs` 门控；停用期间 404；静态归档路由先于 `/api/jobs/:code` |
| `POST /api/jobs/:code/runs`、`/api/runs*` | 内置 `@epscheduler/plugin-runs`（id `runs`，requires `nodes`、`assets`、`jobs`） | 可停用；停用期间对所有调用者 404 |
| `/api/jobs/:code/backfill*`、`/api/backfills*` | 内置 `@epscheduler/plugin-backfill`（id `backfill`，requires `jobs`、`runs`） | 可停用；停用期间 404；管理器关闭后新建返回 503 `backfill_unavailable` |
| `/api/alerts*` | 内置 `@epscheduler/plugin-alerts`（id `alerts`，requires 无） | 可停用；停用期间对所有调用者 404 |
| 无 HTTP 路由（编译页面 `web:settings`） | 内置 `@epscheduler/plugin-settings`（id `settings`） | 始终启用（`canDisable: false`）；独立于 `admin` |
| `/api/nodetypes*`、`/api/runtime-environments` | 内置 `@epscheduler/plugin-catalog`（id `catalog`，requires `nodes`） | 可停用；停用期间对所有调用者 404 |
| 无 HTTP 路由（仅调度） | 内置 `@epscheduler/plugin-scheduler`（id `scheduler`，requires `jobs`、`runs`） | 可停用 |
| 无 HTTP 路由（控制面元数据） | 内置 `@epscheduler/plugin-plugins`（id `plugins`） | 始终活跃（只读）；插件管理 API 留在内核 |
| `/api/users`、`/api/users/:id`、`/api/system/audits` | 内置 `@epscheduler/plugin-admin`（id `admin`） | `admin`；默认启用；停用期间对所有调用者 404 |
| `/api/ext/api/<pluginId>/*` | 活动插件通过 `ctx.extensions` 注册的路由 | 按声明的路由 capability，插件启用期间可用 |

API 还为通过 `ctx.extensions.registerHostRoute` 注册的内置宿主路由安装
`/api/*` 与 `/webhook/*` 动态兜底分发。具体的内核与扩展路由优先；宿主路由中字面量段优先于
`:param` 段；未匹配的请求返回 404 `not_found`。宿主路由归属于内置插件，在插件停用、移除或
激活失败时立即消失。
停用的内置插件路由对任何调用者（包括未认证请求）返回 404 `not_found`，重新启用后恢复。
公开 webhook 路径属于 jobs 插件；若 `jobs` 启用而 `runs` 停用，这些路径返回 409
`plugin.dependency_unavailable`，其 `details.missing` 为 `["runs"]`。

## 作业与修订

```ts
type ScheduleSpec =
  | { kind: "manual"; timezone: string }
  | { kind: "cron"; cron: string; timezone: string; misfireGraceSeconds: number; coalesce: boolean }
  | { kind: "interval"; intervalSeconds: number; timezone: string; misfireGraceSeconds: number; coalesce: boolean }
  | { kind: "date"; runDate: string; timezone: string }
```

默认时区为 `Asia/Shanghai`；cron/interval 省略时，`misfireGraceSeconds` 默认为 `86340`、`coalesce` 默认为 `true`（旧版安全默认值）。cron/interval 显式提供的 `misfireGraceSeconds` 必须为非负数。调度器始终容忍至少一个轮询 tick，因此 `misfireGraceSeconds: 0` 且 `coalesce: false` 时，到期发生在单个 tick 内仍会触发，而不是被静默跳过；关闭合并（coalesce）时，晚于有效宽限窗口的发生会被跳过。

`cron` 类型使用 croner，支持标准 5 段（分 时 日 月 周）或 croner 可选的 6 段含秒格式
（秒在前）；表达式按作业时区计算。7 段表达式、语法错误以及永远不会触发的表达式都会以
`invalid_cron` issue 拒绝；未知时区产生 `invalid_timezone`。校验端点
（`POST /api/jobs/:code/validate`）、发布与启用都会执行调度校验。启用作业会重新校验当前
草稿的调度，非法时返回 422 `validation_failed`（`details.issues` 含 `invalid_cron`），
不启用作业也不设置 `nextRunAt`。调度器以事务方式认领每个到期的 cron 发生，以
`triggerType: "cron"` 启动真实运行、推进 `nextRunAt`，并防止同一发生的重复触发。

一个作业可在非空的 `schedules` 数组中定义多组排期。`schedule` 是旧的单排期兼容别名：
输入时仅当缺少 `schedules` 才使用；规范化后的草稿与响应始终同时包含两者，且 `schedule`
始终等于 `schedules[0]`。只含 `schedule` 的旧草稿与旧修订会归一化为
`schedules: [schedule]`，因此新增该字段不会让已发布修订变为 dirty。新建作业默认包含一条
`manual` 排期。同一作业的多组排期共用 `defaultParams` 及其他作业级配置，不支持按排期覆盖
参数（规范化会丢弃排期对象中的未知字段）。`manual` 排期不能与其他排期组合
（`manual_schedule_combination`），多组排期必须使用同一时区
（`schedule_timezone_mismatch`）；允许重复的相同排期。`nextRunAt` 是所有排期中最早的下一
次触发时刻。

调度器在内部为每组排期维护下一次触发（`jobs.schedule_states_json`，仅通过调度行为体现）。
当多个排期落在完全相同的时刻时，事务认领会把它们一起推进，并为该时刻只启动一次真实运行
（去重触发）。同一时刻合并的多组排期若补跑配置不同，只要任一到点排期可触发（在宽限窗口
内或 coalesce）就触发一次，全部到点排期都跳过时才跳过。`schedule.fire` 与
`schedule.skipped` 审计的 details 带 `scheduleIndexes`。多组排期校验的 issue `field` 为
`schedules[i].<field>`；单排期作业保留原有字段名（`cron`、`timezone` 等）。

v1 不提供自定义 `ScheduleProvider` SPI：`ScheduleSpec` 固定为上文的四种内置 kind（`manual`、`cron`、`interval`、`date`）；新增 kind 需要修改内置 scheduler 与 schema。

```ts
interface ConcurrencySpec {
  policy: "allow" | "skip" | "queue"
  queueLimit: number
  maxParallelNodes: number
}

interface NodeSpec {
  nodeKey: string
  typeCode: string
  title?: string
  config: Record<string, unknown>
  retryOverride?: number | null
  retryIntervalSeconds?: number | null
  timeoutOverride?: number | null
  /** Generic serialization key(s), e.g. `{ warehouse: "account-a" }`. Keys are plugin-defined; values gate concurrent execution. */
  resource?: Record<string, string>
  pos?: { x: number; y: number }
}

interface EdgeSpec {
  fromNodeKey: string
  toNodeKey: string
  condition?: string | null
}

interface HookSpec {
  event: "on_success" | "on_failure"
  typeCode: string
  config: Record<string, unknown>
  title?: string
}

type JobVariableType = "string" | "number" | "boolean" | "json"

interface JobVariableDef {
  key: string
  type: JobVariableType
  required?: boolean   // 默认 false
  secret?: boolean     // 默认 false
  secretRef?: string   // 服务器密钥名；隐含 secret: true
  description?: string
}

interface JobDraft {
  name: string
  description: string
  group: string
  tags: string[]
  /** 旧的单排期兼容别名；规范化后的草稿中始终等于 `schedules[0]`，输入时若提供了 `schedules` 则忽略它。 */
  schedule: ScheduleSpec
  /** 作业的全部排期（非空）。多组排期共用 `defaultParams`；相同触发时刻只运行一次。 */
  schedules: ScheduleSpec[]
  concurrency: ConcurrencySpec
  defaultParams: Record<string, unknown>
  /** 可选的作业级变量元数据；值仍保存在 defaultParams / 运行参数中。 */
  variableDefs?: JobVariableDef[]
  retryNum: number
  nodeTimeoutSeconds: number
  runTimeoutSeconds: number
  graph: { nodes: NodeSpec[]; edges: EdgeSpec[]; hooks: HookSpec[] }
}

interface JobSummary {
  code: string
  name: string
  description: string
  group: string
  tags: string[]
  /** 负责人账号用户名；无有效负责人时为 ""。 */
  owner: string
  /** 负责人账号 id；未指定时为 null（仅管理员可操作）。 */
  ownerUserId: number | null
  enabled: boolean
  /** 旧的单排期兼容别名；始终等于 `schedules[0]`。 */
  schedule: ScheduleSpec
  /** 作业的全部排期。 */
  schedules: ScheduleSpec[]
  revisionNo: number | null
  revisionDirty: boolean
  nextRunAt: string | null
  lastRun: {
    runSeq: number
    status: RunStatus
    startedAt: string | null
    finishedAt: string | null
    durationMs: number | null
  } | null
  updatedAt: string
}

interface JobDetail extends JobSummary {
  draft: JobDraft
  webhookConfigured: boolean
  revision: JobRevision | null
  authorizations: JobAuthorization[]
}

interface JobAuthorization {
  userId: number
  username: string
  displayName: string
  role: Role
  active: boolean
  grantedBy: string | null
  createdAt: string
}

interface JobAssignableUser {
  id: number
  username: string
  displayName: string
  role: Role
}

interface JobRevision {
  id: number
  jobCode: string
  revNo: number
  message: string
  definition: JobDraft
  hostVersion: string
  /** 发布时作业资源快照的摘要；旧修订为 ""。 */
  resourcesDigest: string
  /** Provider name -> exact version; installed providers also carry the tarball SHA-256. */
  pluginPins: Record<string, { version: string; sha256?: string }>
  createdAt: string
  createdBy: string
}
```

校验问题（Validation issues）：

```ts
interface Issue {
  level: "error" | "warning"
  code: string
  message: string
  nodeKey?: string
  field?: string
  scope?: "graph" | "node" | "edge" | "schedule" | "hook"
}
```

端点：

- `GET /api/jobs?page=1&size=20&search=&group=&enabled=` → `{items: JobSummary[], total, page, size}`。非管理员只返回存在有效负责人且自己负责或被授权的作业（无有效负责人的作业仅管理员可见）；过滤发生在分页之前。
- `GET /api/jobs/assignable-users` → `{items: JobAssignableUser[]}`，返回按 id 排序的活跃账号（静态路由；任意已认证角色可读）。
- `POST /api/jobs` 请求体 `{code, name, description?, group?}` → `JobDetail`。新作业初始为禁用状态，带空图与一条 manual 排期；创建人成为 `owner`/`ownerUserId`。
- `GET /api/jobs/:code` → `JobDetail`（不可见或不存在返回 404）。
- `PUT /api/jobs/:code` 请求体 `JobDraft` → `JobDetail`（仅保存草稿；不可见返回 404；草稿不含 `owner` 字段）。
- `PUT /api/jobs/:code/access` 请求体 `{ownerUserId?: number, authorizedUserIds?: number[]}` → `JobDetail`。仅当前负责人或管理员可调用（路由 capability 为 `read`；被授权但非负责人的调用者返回 403 `forbidden`；不可见作业返回 404）。校验正整数且存在的用户 id，授权名单中会自动忽略/移除负责人，审计 `job.owner.update`（`{code, fromUserId, toUserId}`）与 `job.authorization.update`（`{code, userIds, added, removed}`）。至少提供一个字段；非法字段返回 400 `invalid_request`。处理器在每作业 FIFO 锁内复核可见性/负责人，因此排在并发转让或撤权之后执行的请求会失败（不可见返回 404，非负责人返回 403）；对无负责人的作业提交非空 `authorizedUserIds` 必须同时提供 `ownerUserId`，否则返回 400 `invalid_request`。访问权限变更不重算排期。
- `DELETE /api/jobs/:code` → 204。已启用的作业必须先禁用；还要求没有活动运行；删除 DB 行前先归档作业草稿/修订资源（审计 `job.resource.archive` 与 `job.delete`）。
- `POST /api/jobs/:code/validate` 请求体可选 `JobDraft`；校验传入的草稿或已保存的草稿 → `{ok: boolean, issues: Issue[]}`。
- `POST /api/jobs/:code/publish` 请求体 `{message?: string}` → `JobRevision`。执行校验（包括 `job://` 引用），快照草稿作业资源并计算 `resourcesDigest`，原子创建下一个不可变修订与资源行，固定宿主机版本与图/hooks 实际使用的提供方，并清除 dirty 状态。作业资源缺失/非法返回 422 `job_resource_validation_failed`；发布期间草稿变化返回 409 `job_resource_conflict`。
- `GET /api/jobs/:code/revisions` → `{items: JobRevision[]}`。
- `POST /api/jobs/:code/rollback` 请求体 `{revNo}` → `JobDetail`；把该修订定义及其草稿作业资源树恢复到草稿中（调用方需再发布使其生效）。最新已发布修订与其他快照不变；无资源的旧修订会清空草稿资源。`job.rollback` 审计包含 `resourcesDigest`。
- `POST /api/jobs/:code/enable` / `disable` → `JobDetail`。启用会重新校验当前草稿的调度，非法时返回 422 `validation_failed`（`details.issues` 例如 `invalid_cron`），不启用作业也不设置 `nextRunAt`；通过后仅切换调度开关，不修改修订或草稿。已禁用的作业仍可通过手动或 webhook 运行。
- `POST /api/jobs/:code/webhook-token/rotate` → `{webhookToken}`（editor）；只有此 create/rotate 响应会一次性返回明文 token。`GET /api/jobs/:code/webhook-token` → `{configured: boolean}`。
- `POST /webhook/:token`、`POST /api/webhooks/:token` 以及旧版别名 `POST /api/hooks/:token` 会以最新已发布的干净修订启动一次 real 运行，并把请求 JSON 体作为运行参数。Webhook token 是高熵随机值，以哈希形式存储并使用常量时间比较。它们属于能力型秘密：请勿记录包含它们的 URL。enable/disable 调度开关不会禁用 webhook 或手动运行。
- `GET /api/jobs/:code/export` → 默认仍为 `{format: "yaml", yaml, definition}`。`?include=resources` 返回自包含 bundle `{format: "eps-job-bundle", version: 1, definition, resources: [{path, sha256, bytes, content}]}`，其中 `definition` 不含 `code`；草稿 `job://` 引用缺失/非法返回 409 `job_resource_missing`。export 保持既有 `run` 权限。
- `POST /api/transfer/import/preview` 接受 `{yaml, apply?: boolean}`、`{yaml, resources}`（数组或 bundle）、`{bundle}`，或直接 bundle 对象加可选 `code` 覆盖 → `{ok, issues, definition?}`。对于多作业旧版导出，省略 `definition`，并以 `{code, ok, issues, definition?}[]` 返回 `jobs`；仅当每个作业都有效、所有 `job://` 引用在提供的资源中可解析且预览不修改状态时 `ok` 才为 true。资源校验 issue 使用 `job_resource_missing` / `invalid_asset_path` / 资源错误码。
- `POST /api/transfer/import/apply` 接受相同请求体 → 单作业文档返回 201 `JobDetail`，多作业旧版导出返回 `{jobs: JobDetail[]}`。提供资源时创建草稿资源与摘要匹配的导入修订 1 快照；新作业为停用状态，导入绝不覆盖已有作业（409 `conflict`）。`apply: false` 返回 200 并对旧版客户端等价于 preview。导入的作业归导入人所有，YAML 中的 `owner` 字段被忽略；复制作业归复制人所有，不继承源作业授权。

用于 `revisionDirty` 的草稿比较基于归一化后的定义：缺失的可选字段等于其默认值。新增可选字段不得使已发布修订变为 dirty。

### 作业级资源

作业资源在节点/hook 配置中使用显式 `job://<relative-path>` 引用（例如 `job://jobs/etl.py`、`job://scripts/task.py`、`job://files/config.json`）；无前缀路径仍是个人共享资源。`general.code`、`general.script`、`general.file_list` 与 `general.file_read` 接受 `job://`；`general.file_write` 拒绝它（`job_resource_read_only`）；`general.command` 的相对 `cwd` 继续使用共享 `ctx.assets`。测试运行读取草稿树；正式/调度器/webhook/重试/重跑/补数读取最新已发布修订快照；没有资源且没有 `job://` 引用的旧修订记录 `resourcesFrom: "none"`。正式运行引用的快照缺失/损坏返回 409 `job_resource_missing`，绝不回退草稿。`JobRevision.resourcesDigest`、`RunSummary.resourcesDigest` 与 `RunSummary.resourcesFrom` 暴露来源；重跑复用还要求 `resourcesDigest` 相同。存储、限制、生命周期、Web/CLI 与完整错误语义见 [job-resources.zh-CN.md](job-resources.zh-CN.md)。

所有路由要求已认证会话，Cookie 写请求需 CSRF，并属于内置 `jobs` 插件。静态归档路由（以及 `/api/jobs/assignable-users`）先于 `/api/jobs/:code` 匹配。每个作业相关路由同样应用上文的作业访问规则：不可见或不存在的作业返回 404。资源归档列表只返回调用者可见的已归档作业，恢复需要 `edit` 能力且归档作业对调用者可见。非管理员的归档可见性同样要求有效负责人：现代归档的 job 对象若 `owner_user_id` 为 null 或账号已删除则仅管理员可见；只有真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退按旧 `draft_json.owner` 用户名匹配。归档清单保存负责人与授权名单，恢复时为仍存在的账号保留；现代无负责人归档恢复后保持无负责人（授权行恢复但在无负责人期间不生效）。

| 方法与路径 | 请求 / 响应 |
|---|---|
| `GET /api/jobs/resource-archives`（`read`） | 200 `{items: [{id, jobCode, archivedAt, archivedBy, relativeDir, manifest}]}` |
| `POST /api/jobs/resource-archives/:id/restore`（`edit`） | 200 `{archiveId, jobCode, resourcesDigest, restoredFiles, restoredRevisions, job}`；恢复后的作业停用且无 webhook token；404 `job_resource_archive_not_found`；409 `job_resource_archive_exists` / `job_resource_missing` |
| `GET /api/jobs/:code/resources/files`（`read`） | 200 `{items: [{path, bytes, sha256, modifiedAt}], resourcesDigest}`；按路径排序的扁平递归草稿列表 |
| `GET /api/jobs/:code/resources?path=<path>`（`read`） | 200 `{path, content, sha256, bytes, modifiedAt}`；`path` 必填；404 `job_resource_not_found`、400 `invalid_asset_path`、422 `job_resource_not_text` |
| `PUT /api/jobs/:code/resources`（`edit`） | 请求体 `{path, content, expectedSha256}`（`null` 仅创建；小写 64 位 hex 仅在匹配当前值时更新）；200 `{path, sha256, bytes, created}`；409 `job_resource_conflict`、400 `invalid_asset_path` / `invalid_request`、413 `job_resource_too_large` / `job_resource_quota_exceeded`、422 `job_resource_not_text`；审计 `job.resource.create` / `job.resource.update` |
| `DELETE /api/jobs/:code/resources?path=<path>`（`edit`） | 204；`path` 必填；404 `job_resource_not_found`；审计 `job.resource.delete` |
| `POST /api/jobs/:code/resources/migrate`（`edit`） | 请求体 `{items: [{fromPath, toPath?, expectedSha256?}], rewriteConfig?, dryRun?}`；200 `{dryRun, items: [{fromPath, toPath, action, sha256, bytes}], draft?, resourcesDigest}`；action 为 `create`/`update`/`unchanged`/`would_create`/`would_update`/`unchanged_dry_run`；dryRun 或 `rewriteConfig` 时返回 `draft`；从调用者个人作用域复制且不删除源文件；审计 `job.resource.migrate` |
| `POST /api/jobs/:code/copy`（`edit`） | 请求体 `{code, name?}`；201 `JobDetail`；把草稿定义与草稿资源复制为停用作业，不含修订/历史/webhook token；409 `job_exists`；审计 `job.copy` |
| `GET /api/jobs/:code/export?include=resources`（`run`） | 200 `eps-job-bundle` `{format, version: 1, definition, resources: [{path, sha256, bytes, content}]}`；草稿引用缺失/非法返回 409 `job_resource_missing` |
| `POST /api/transfer/import/preview` / `apply`（`edit`） | 接受 `{yaml}`、`{yaml, resources}`、`{bundle}` 或直接 bundle 加可选 `code`；preview 返回 200，apply 返回 201 `JobDetail`（多作业为 `{jobs}`）；资源创建草稿文件与导入修订 1 快照；作业已存在返回 409 `conflict`；`apply: false` 等同 preview |

资源错误：`invalid_asset_path`（400）、`job_resource_not_found`（404）、`job_resource_conflict`（409）、`job_resource_too_large` 与 `job_resource_quota_exceeded`（413）、`job_resource_not_text`（422）、`job_resource_validation_failed`（422，校验/发布）、`job_resource_missing`（409，正式运行/导出/归档）、`job_asset_not_found`、`job_asset_unavailable`、`job_resource_read_only`（运行期/issue 码）、`job_resource_archive_not_found`（404）、`job_resource_archive_exists`（409）、`job_exists`（409，复制）与 `invalid_request`（400）。审计：`job.resource.create`、`job.resource.update`、`job.resource.delete`、`job.resource.migrate`、`job.copy`、`job.resource.archive`、`job.resource.restore`；均不含文件内容。

### 作业变量

作业变量只声明元数据，普通变量的值仍保存在 `defaultParams` 与运行时 `params` 中。`variableDefs` 是可选字段：旧草稿与旧修订缺少该字段时归一化为 `[]`，保持可比较（不会变为 dirty），无需数据库迁移；YAML 导出/导入会保留 `variableDefs`（缺少该字段的旧 YAML 导入为 `[]`）。普通变量声明可以不设默认值，`defaultParams` 仍是默认值来源。校验规则：

- `key` 必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；重复 key 被拒绝。以下保留名不能声明：内置变量（`date`、`sdate`、`yesterday`、`edate`、`today_dash`、`yyyymm`、`yyyy`、`mm`、`dd`、`now`、`ts`、`job_code`、`run_seq`、`trigger_type`）、命名空间 `params`、`run`、`_eps`，以及图中任意节点键。
- `type` 必须是 `string`、`number`、`boolean` 或 `json`；`required` 与 `secret` 为可选布尔值；`description` 为可选字符串。
- `secretRef` 是可选的服务器密钥名，通过 `ctx.secrets.require(ref)` 解析（会规范化 `secret://`/`secret:`/裸名称；环境变量形式为 `EPS_SECRET_<NORMALIZED_NAME>`）。解析优先级为内存覆盖（`ctx.secrets.set`）> 按注册顺序的 `SecretProvider` > `EPS_SECRET_*` 环境变量；provider 返回 `string | undefined`，抛错的 provider 被跳过并继续尝试后续 provider/环境。节点与钩子只拿到冻结的只读 `SecretReader`（`get`/`has`/`require`）；`set`/`delete`/`registerProvider`/`listProviders` 仅在宿主/插件侧 `ctx.secrets` 上（`SecretProvider` SPI，重复 id 返回 409 `secret_provider_conflict`）。它必须是非空、无空白或控制字符的字符串，隐含 `secret: true`，仅支持 `type: "string"`，且声明 `secret: true` 时必须提供。`secretRef` 变量不得在 `defaultParams` 中有明文条目。
- 普通变量存在 `defaultParams[key]` 时，其值必须严格匹配声明类型：`string` 要求字符串，`number` 要求有限数字，`boolean` 要求布尔值，`json` 接受任意 JSON 值（含 `null`、数组与对象）。不做隐式字符串/数字转换。
- 引用仍使用 `${params.key}` 与 `${key}` 语法（可解析时支持嵌套路径）。已在 `variableDefs` 声明的 key 即使没有 `defaultParams` 条目也算已定义；引用未声明的参数/节点/内置变量仍在校验时报告 `unknown_variable`。

校验在 `POST /api/jobs/:code/validate` 中报告以下 issue 错误码（scope 为 `graph`，`field` 指向出错位置）；发布时失败返回 422 `validation_failed` 与 `details.issues`：

| issue 错误码 | 含义 | `field` |
|---|---|---|
| `invalid_variable_defs` | `variableDefs` 不是数组 | `variableDefs` |
| `invalid_variable_def` | 条目不是对象 | `variableDefs[i]` |
| `invalid_variable_key` | key 不符合允许格式 | `variableDefs[i].key` |
| `duplicate_variable_key` | key 与前面的声明重复 | `variableDefs[i].key` |
| `reserved_variable_key` | 与内置变量、保留命名空间或节点键冲突 | `variableDefs[i].key` |
| `invalid_variable_type` | 不支持的类型 | `variableDefs[i].type` |
| `invalid_variable_required` | `required` 不是布尔值 | `variableDefs[i].required` |
| `invalid_variable_secret` | `secret` 不是布尔值 | `variableDefs[i].secret` |
| `invalid_variable_secret_ref` | `secretRef` 非法，或用于非字符串类型 | `variableDefs[i].secretRef` |
| `missing_variable_secret_ref` | `secret: true` 但未提供 `secretRef` | `variableDefs[i].secretRef` |
| `secret_variable_default_not_allowed` | `secretRef` 变量在 `defaultParams` 中提供了明文默认值 | `defaultParams.<key>` |
| `invalid_variable_description` | `description` 不是字符串 | `variableDefs[i].description` |
| `invalid_variable_default` | 普通默认值与声明类型不匹配 | `defaultParams.<key>` |

运行时通过 `prepareRunParams` 校验：普通变量按 `defaultParams ← 旧运行参数 ← 覆盖参数` 合并（沿用重试/重跑规则）；`secretRef` key 永不接受明文默认值或运行时覆盖，旧运行持久化的标记会被忽略并在每次启动/重试/重跑时通过 `ctx.secrets.require(ref)` 重新解析。启动（手动/cron/webhook/子作业）、重试失败运行与按节点重跑都按有效定义的 `variableDefs` 校验（test 使用已校验的当前草稿，real 使用最新已发布的干净修订）。失败返回 **422 `variable_validation_failed`**，`details: {variables: [{key, reason}]}`，不创建运行或 `run.start`/`run.retry`/`run.rerun` 审计。`reason` 为：`missing`（`required: true` 且缺失/undefined）、`invalid_type`（普通变量值存在但类型不符）、`override_not_allowed`（为 `secretRef` key 提供了明文默认值或运行时覆盖）、`secret_unavailable`（`secretRef` 非法或 `ctx.secrets.require` 失败/未解析为字符串）。额外未声明参数仍允许；没有 `variableDefs` 的旧作业继续使用 `defaultParams`。错误消息列出失败 key 与原因。

密钥处理：`runs.params_json` 对 `secretRef` 变量只保存 `secret://<ref>` 标记，绝不保存解析后的值。执行、钩子、模板与日志擦除在内存中通过 `ctx.secrets` 解析标记；日志与 SSE `log` 行把实际解析的字符串值替换为 `***`（长值优先）。所有读取面把存在值的敏感变量（`secret: true` 或带 `secretRef`）显示为 `'***'`：`RunDetail`/`getRun` params（启动/停止/重试/重跑响应）、`run.updated` SSE params、`GET /api/runs/:jobCode/:runSeq/nodes/:nodeKey/log`、`run.start` 审计 params，以及 `POST /api/jobs/:code/backfill`、`GET /api/backfills`、`GET /api/backfills/:id`、`POST /api/backfills/:id/cancel` 返回的批量运行记录 params。仅有旧 `secret: true` 而缺少 `secretRef` 的草稿/修订在校验中失败，需迁移为 `secretRef`。作业草稿、修订与 YAML 导出只包含变量定义（`secretRef` 名称），不含密钥值；来自密钥存储的 `secretRef` 值绝不写入数据库、审计或作业 YAML。**限制：** 普通非敏感 `defaultParams` 在草稿/修订/YAML 与 `GET /api/jobs` 中仍为明文；节点 `output` 不会自动掩码或脱敏。不要把真实凭据设为明文默认值或写入输出字段。

## 运行

```ts
type RunStatus =
  | "pending" | "running" | "success" | "failed" | "cancelled" | "interrupted"
type NodeStatus =
  | "pending" | "running" | "success" | "failed" | "skipped" | "cancelled"
type RunTriggerType =
  | "manual_test" | "manual_real" | "cron" | "webhook" | "retry" | "rerun" | "backfill" | "plugin"
type RerunScope = "node" | "downstream"
```

作业访问控制同样作用于运行：非管理员只能对可见作业（负责人、被授权人或管理员）启动、查看、停止、重试、重跑或读取日志，并且仍需满足 `run` 角色能力。不可见或不存在的作业在运行路由返回 404；`GET /api/runs` 只列出可见作业的运行。

- `POST /api/jobs/:code/runs` 请求体 `{mode: "test" | "real", params?: object}` → 201 `RunDetail`。运行异步执行；请轮询或订阅 `/api/events`。
- `GET /api/runs?jobCode=&status=&triggerType=&page=&size=` → `{items: RunSummary[], total, page, size}`。由
  `general.job_call`/`general.foreach` 同步调用创建的运行带有 `parentJobCode`、
  `parentRunSeq` 与 `parentNodeKey`；顶层运行与历史运行这三个字段均为 `null`。可选过滤：
  - `status` 按单个状态过滤（`pending`、`running`、`success`、`failed`、`cancelled`、`interrupted`）；`triggerType` 按单个触发值过滤（`manual_test`、`manual_real`、`cron`、`webhook`、`retry`、`rerun`、`backfill`、`plugin`），并接受别名 `trigger_type`。只接受单值：逗号列表、重复查询键、未知值或非字符串返回 400 `invalid_request`（空值忽略）。过滤可与 `jobCode`、`rootOnly` 及父对参数组合，并影响 `items`/`total`。`triggerType: "plugin"` 的运行由已注册的 trigger provider 通过 `ctx.runner.startRun({triggerType: "plugin", ...})` 内部创建（没有 `/api/triggers` HTTP 端点；手动启动端点仍只创建 `manual_test`/`manual_real`）。
  - SDK `ctx.runner.listRuns` 的 `status` 还接受单值或数组（空数组=不按状态过滤）；非法数组/值以 400 `invalid_request` 拒绝。HTTP 列表只接受单值。
  可选树筛选：
  - `parentJobCode` 与 `parentRunSeq` 必须成对提供，只返回该父运行的子运行；同时提供
    `jobCode` 时匹配被列出运行自身的作业 code。
  - `rootOnly=1`（或 `true`）只返回顶层运行（`parentJobCode` 为 `null`），不能与
    `parentJobCode`/`parentRunSeq` 同时使用。
  - 接受 snake_case 别名 `job_code`、`parent_job_code`、`parent_run_seq`、`root_only`；
    `rootOnly` 接受 `1`/`0`/`true`/`false`（空值 `rootOnly=` 视为未提供）。
  - 只提供一个父参数、`parentJobCode` 为空、`parentRunSeq` 非正整数或不是整数、
    `rootOnly` 布尔值非法，或 `rootOnly` 与父参数同时出现，均返回 400 `invalid_request`。
  - 示例：`GET /api/runs?rootOnly=1&page=1&size=20`；
    `GET /api/runs?parentJobCode=daily-metrics&parentRunSeq=42`；
    `GET /api/runs?parent_job_code=daily-metrics&parent_run_seq=42`。
- `GET /api/runs/:jobCode/:runSeq` → `RunDetail`。
- `POST /api/runs/:jobCode/:runSeq/stop` → `RunDetail`。
- `POST /api/runs/:jobCode/:runSeq/retry-failed` → 201 `RunDetail`（新建运行，模式同旧运行，`triggerType: "retry"`，`rerunOf: null`；test 使用当前草稿，real 要求最新已发布修订干净）。只有 `failed`、`cancelled` 或 `interrupted` 的运行可以重试；`pending` 与 `running` 返回 409。重试在复用条件满足时也复用旧运行已终态节点行，并用 `reused`/`reusedFromRunSeq` 标记。
- `POST /api/runs/:jobCode/:runSeq/rerun` 请求体 `{nodeKey, scope?: "node" | "downstream", params?: object}` → 201 `RunDetail`（新建运行，模式同旧运行，`triggerType: "rerun"`，`rerunOf: {jobCode, runSeq, nodeKey, scope}`）。默认 `scope: "downstream"` 重跑目标及其全部传递下游；`scope: "node"` 仅重跑目标节点（下游节点会被复用，并在 Web 中显示陈旧复用提示）。复用旧运行其余已终态节点行（成功的输出，或终态失败/跳过/取消结果原样复制，标记 `reused: true`、`reusedFromRunSeq`）必须同时满足：归一化有效定义与旧运行定义相同、插件 pins 相同、`hostVersion` 相同、`resourcesDigest` 相同。若覆盖参数影响了将被复用节点所引用的顶层参数（保守扫描节点配置模板中的 `${params.x}` / `${x}` / `${params}` 引用），则整图重新执行；未被引用的覆盖参数仍允许复用。整图 fresh 回退时所有节点为 `reused: false`、`reusedFromRunSeq: null`。参数按 `defaultParams ← 旧运行参数 ← 覆盖参数` 合并，`secretRef` 重新解析且不可覆盖。test 重跑校验并执行当前草稿，使用重跑用户身份；real 重跑要求最新已发布修订干净、校验宿主版本与插件钉住，并作为修订发布者身份执行。新节点行 `reused: false`、`reusedFromRunSeq: null`；旧响应的缺失值映射为 false/null。错误：400 `invalid_request`（`nodeKey` 缺失/为空、`scope` 非法、`params` 非对象）；404 `run_not_found`、`job_not_found`、`node_not_found`（details `{jobCode, nodeKey}`）；旧运行仍为 `pending`/`running` 时 409 `conflict`（details `{reason: "run_not_terminal", status}`）；测试草稿非法 422 `validation_failed`；变量失败 422 `variable_validation_failed`（见[作业变量](#作业变量)）；runner 关闭中 503 `runner_shutdown`；real 重跑同启动运行返回 `revision_missing`/`revision_dirty`/`host_version_mismatch`/`plugin_version_mismatch`/`plugin_unavailable`。审计动作 `run.rerun`，target 为 `<jobCode>/<newRunSeq>`，details 为 `{jobCode, fromRunSeq, runSeq, nodeKey, scope, mode, revisionNo, paramsOverride（覆盖参数键列表）}`。`retryFailed` 仍是独立的 `triggerType: "retry"` 路径，`rerunOf` 为 null。
- `GET /api/runs/:jobCode/:runSeq/nodes/:nodeKey/log` → `{text: string}`。

运行规则：

- `mode: "test"` 始终执行当前草稿，不要求已发布修订。其 `revisionNo` 为 `null`；只有声明 `runInTestMode: true` 的钩子节点会在测试运行中执行，并走真实 `execute`（而非 dry-run/跳过），普通节点仍沿用测试通道语义。用户取消或服务关闭会中止钩子且不触发它们。
- `mode: "real"`、cron、webhook 与批量运行项执行最新已发布修订。不存在修订时返回 409 `revision_missing`，当前草稿与修订不一致时返回 409 `revision_dirty`。
- 启动前，修订实际使用的每个提供方（节点与 hooks）都必须匹配其固定的 version/SHA-256。否则启动返回 409 `plugin_version_mismatch` 或 `plugin_unavailable`；已安装但未使用的插件不受影响。
- real 运行还会检查记录的 `hostVersion` 主版本。不同的主版本会以 `host_version_mismatch` 拒绝；minor/patch 差异允许，仅为可追溯性记录。
- 启动、重试与重跑在创建运行前按作业 `variableDefs` 校验合并后的参数（见[作业变量](#作业变量)）；失败返回 422 `variable_validation_failed` 与 `details.variables`。
- 作业资源来源：测试运行与测试重试使用草稿（`resourcesFrom: "draft"`，摘要来自 `job_resources`）；正式运行及其重试/重跑/补数使用最新已发布修订快照（`resourcesFrom: "revision"`；重试/重跑沿用既有“最新已发布修订”规则，而非旧运行修订）；没有资源且没有 `job://` 引用的旧修订使用 `resourcesFrom: "none"` 与摘要 `""`。正式运行引用的快照缺失或损坏返回 409 `job_resource_missing`，绝不回退到草稿或个人文件。
- runner 关闭时（`closed`）新运行返回 503 `runner_shutdown`；活动运行以 shutdown 原因中止。
- 取消对进程内节点代码通过 `AbortSignal` 协作完成，对子进程节点会杀死进程树。启动时遗留为 `running`/`pending` 的运行会变为 `interrupted`。

```ts
interface RunSummary {
  jobCode: string
  runSeq: number
  revisionNo: number | null
  mode: "test" | "real"
  triggerType: RunTriggerType
  status: RunStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  error: string | null
  /** 同步子作业运行所属的父运行；顶层运行与历史运行均为 null。 */
  parentJobCode: string | null
  parentRunSeq: number | null
  parentNodeKey: string | null
  /** 本次运行使用的作业资源树摘要；没有资源时为 ""。 */
  resourcesDigest: string
  /** 运行时资源来源：draft（测试）、revision 快照（正式）或 none。 */
  resourcesFrom: RunResourcesFrom
}

type RunResourcesFrom = "draft" | "revision" | "none"

interface NodeRun {
  nodeKey: string
  typeCode: string
  title: string
  status: NodeStatus
  attempts: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  output: unknown
  error: string | null
  logs: string[]
  /** 本行是否从旧运行复制而非在本次执行。 */
  reused: boolean
  /** 复用行的来源 runSeq；新执行节点与旧响应为 null。 */
  reusedFromRunSeq: number | null
}

interface RerunOf {
  jobCode: string
  runSeq: number
  nodeKey: string
  scope: "node" | "downstream"
}

interface RunDetail extends RunSummary {
  params: Record<string, unknown>
  nodes: NodeRun[]
  /** rerunFromNode 新建运行的来源；其他运行（含 retry）为 null。 */
  rerunOf: RerunOf | null
}

/** 节点 `output.artifacts` 数组的可选条目；节点输出原样存储，宿主不校验 URL、不存文件。 */
interface NodeArtifact {
  name: string
  url: string
  kind?: string
  description?: string
  rerun?: { nodeKey: string; params?: Record<string, unknown> }
}
```

运行输出产物：节点可返回 `output.artifacts: NodeArtifact[]`；宿主原样存储节点输出，不做产物校验或持久化。Web 控制台只读取这个显式数组（`url` 仅接受 http/https、`name` 非空；非法条目丢弃；重复 URL 只保留首个），以新窗口打开链接，并按声明的 `rerun.nodeKey` 与可选 `rerun.params` 提供重跑动作；不猜测 `report_url`、`portal_report_url` 或 `url` 字段，也没有硬编码 `force_resend` 参数。`dataDir` 下没有 core 产物存储。

## 批量运行

批量运行（界面标签「批量运行」；路由仍为 `/api/backfills*`，插件/服务/触发标识仍为 `backfill`）由内置 `@epscheduler/plugin-backfill` 插件管理（`ctx.backfill`；`GET` 使用 `read`，plan/创建/取消使用 `run`）。记录与明细持久化到 SQLite 表 `backfill_records` 与 `backfill_items`（启动时幂等建表；backfill 本身不新增 migration 版本，migration v4 新增作业资源、v5 新增作业负责人与授权后 `schema_migrations` 包含 `[1, 2, 3, 4, 5]`）。`params_json` 只保存 masked 公开参数快照（`secretRef`/敏感值为 `'***'` 或不存，不持久化明文密钥）。DB 在保留策略内保留全部记录（不因 50 条窗口删除），而 `Backfill.list()` / `GET /api/backfills` 仍返回最近 50 条、最新在前，`get(id)` / `GET /api/backfills/:id` 仍可回查更早记录。每次状态变化/终态在事务内 upsert 记录并重建 items；持久化失败只记日志不崩溃。该插件可独立停用（requires `jobs`、`runs`）；停用期间路由 404，管理器关闭后新建批次返回 503 `backfill_unavailable`。

```ts
type BackfillStatus = "running" | "completed" | "failed" | "cancelled"
type BackfillPlanItemStatus = "pending" | "skipped" | "invalid"
type BackfillItemStatus =
  | "pending" | "running" | "success" | "failed"
  | "skipped" | "invalid" | "cancelled"

interface BackfillRequest {
  dates: string[]                  // 1..31 个日期字符串（YYYY-MM-DD）
  slots: string[]                  // 1..12 个档位字符串（HH:MM）
  params?: Record<string, unknown> // 可 JSON 序列化的自定义参数
  skipExisting?: boolean           // 默认 true
}
interface BackfillPlanItem {
  date: string
  slot: string
  status: BackfillPlanItemStatus
  existingRunSeq?: number
  reason?: string
}
interface BackfillPlan { items: BackfillPlanItem[] }

interface BackfillItem {
  date: string
  slot: string
  status: BackfillItemStatus
  existingRunSeq?: number
  reason?: string
  runSeq?: number
  error?: string | null
  startedAt?: string | null
  finishedAt?: string | null
}
interface BackfillRecord {
  id: string
  jobCode: string
  status: BackfillStatus
  actor: string
  dates: string[]
  slots: string[]
  params: Record<string, unknown>
  skipExisting: boolean
  items: BackfillItem[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}
```

- 请求校验针对结构：`dates` 必须是 1–31 个字符串的数组，`slots` 为 1–12 个字符串的数组，`params` 为可 JSON 序列化的普通对象，`skipExisting` 为布尔值（默认 `true`）。不合法返回 400 `invalid_request`；作业不存在返回 404 `job_not_found`。
- 计划按输入顺序展开：`dates` 在外层、`slots` 在内层（日期优先）。非法日历日期、晚于作业时区（草稿 `schedule.timezone`，否则 `UTC`）今天的日期、非法档位会逐项成为 `invalid`，`reason` 分别为 `invalid_date`、`future_date`、`invalid_slot`（日期错误优先）。`skipExisting` 为 true 且已有匹配成功 real 运行时有效项成为 `skipped` 并带 `existingRunSeq`，否则为 `pending`。已有档位只考虑 `mode: "real"`、`status: "success"`、`trigger_type IN ("cron", "backfill")`（取 `runSeq` 最大者）。匹配优先使用注入的 `params.batch.dateCompact` + `params.batch.slotCompact`（合法 `YYYYMMDD` / `HHMM`），否则把运行的 `createdAt` 转换到作业时区。不解析旧顶层 `params.date` / `params.run_hhmm`，忽略 `deploy`、`send_card` 等字段。
- 批量运行路由遵循作业可见性：不可见的作业/记录返回 404，`GET /api/backfills` 只列出调用者可见作业的记录；plan、创建与取消仍需 `run` 能力。
- `POST /api/jobs/:code/backfill/plan` 请求体 `BackfillRequest` → 200 `BackfillPlan`（`{items: BackfillPlanItem[]}`），不创建运行。
- `POST /api/jobs/:code/backfill` 请求体 `BackfillRequest` → 201 `BackfillRecord`，初始 `status: "running"`。`pending` 项在后台串行执行；`skipped` 与 `invalid` 项不运行。每个开始项以 `mode: "real"`、`triggerType: "backfill"` 和调用者为 actor 启动运行。注入参数命名空间为 **`params.batch`**：`{date: "YYYY-MM-DD", dateCompact: "YYYYMMDD", slot: "HH:MM", slotCompact: "HHMM", runTs: "YYYYMMDDHHMM"}`；不再注入旧顶层 `date`、`run_hhmm`、`run_ts`、`run_date`。自定义参数在字符串、数组与对象中递归替换占位符 `{{date}}`、`{{date_compact}}`、`{{slot}}`、`{{slot_compact}}`、`{{run_ts}}`（最多 10 轮）；自定义顶层键覆盖注入顶层键（自定义 `batch` 对象整体替换注入的 `batch` 对象，浅合并）。单项失败不会阻止后续 `pending` 项；`error` 记录运行/启动错误，运行创建后写入 `runSeq`。自定义参数中的敏感变量在运行时以 `override_not_allowed` 拒绝，读取面把敏感值掩码为 `'***'`。
- 记录在无失败项时成为 `completed`，任一项失败（或执行循环失败）为 `failed`，请求取消则为 `cancelled`。`GET /api/backfills` → `{items: BackfillRecord[]}`，最新在前，只返回最近 50 条；`GET /api/backfills/:id` → `BackfillRecord`，可回查任意已持久化记录（含 50 条列表窗口之外的旧记录），不存在返回 404 `backfill_not_found`。
- 重启恢复：构造管理器时先恢复仍为 `status: "running"` 的记录：整批成为 `failed`、`finishedAt = now`；`running` 项变为 `failed`，`pending` 项变为 `cancelled`，均带 `error: "Interrupted by server restart"` 与 `finishedAt = now`；其他 item 状态不变。恢复结果写回 DB（再次重启不会重复恢复），不自动续跑，也不修改 `runs` 表（普通运行由 runner `recoverInterrupted` 处理）。随后加载最近 50 条记录到内存。
- `POST /api/backfills/:id/cancel` → 200 `BackfillRecord`。运行中的记录会请求取消、中止等待循环、通过 runner 停止当前活动运行、把 `pending` 项标为 `cancelled`并等待执行循环结束，返回最终记录；取消已终态记录原样返回（幂等）。不存在返回 404 `backfill_not_found`。插件卸载/服务关闭调用 `dispose`：拒绝新批次（503 `backfill_unavailable`）、中止等待并取消运行循环，不再发起新项；`cancelAll` 只取消当前批次而不关闭管理器。
- 所有返回的批量运行记录都会把 `params` 中存在的敏感变量值掩码为 `'***'`（见[作业变量](#作业变量)）；执行内部使用原始值。
- 审计：`backfill.start` 保持 `{backfillId, jobCode, dates, slots, skipExisting, paramsKeys, itemCount, pendingCount, skippedCount, invalidCount}`。每个终态批次写一次 `backfill.finish`，details 为 `{backfillId, jobCode, status, itemCount, pendingCount, runningCount, successCount, failedCount, cancelledCount, skippedCount, invalidCount}`（重启恢复额外带 `{interrupted: true, reason: "Interrupted by server restart"}` 且 `actor: "system"`）。`completed` 写 `backfill.complete`；`failed`（含恢复）写 `backfill.failed`；两者 details 同 finish，actor 为批次 actor（恢复为 `system`）。显式取消额外写 `backfill.cancel`，actor 为取消操作者，details 含 `{backfillId, jobCode, status, ...counts}`；dispose/cancelAll 的取消由 finish 路径写一次、actor 为批次创建者。因此一次显式取消会产生 `backfill.cancel` + `backfill.finish`；completed/failed 产生 `backfill.finish` + `backfill.complete`/`backfill.failed`。审计事件不含 params 或密钥值。

## 告警

告警由内置 `@epscheduler/plugin-alerts` 插件提供（id `alerts`，requires 无，`canDisable: true`，config `dataDir`）：提供 `ctx.alerts`（`AlertsService`）与 `/api/alerts*` 路由（插件停用期间 404；`GET` 使用 `read`，`POST` 确认使用 `run`）。默认 provider `watchdogFile` 读取外部 watchdog 状态文件；API 绝不写入或修改该状态文件。状态文件解析顺序：非空 `EPS_WATCHDOG_STATE_FILE`，否则 `<dataDir>/../watchdog/state.json`（`dataDir` 为配置的服务数据目录，否则依次回退 `EPS_DATA_DIR` 或 `./data`）。默认确认记录位于同目录 `acks.json`，首次确认时创建。

同一内置插件还注册节点 `alerts.notify`（「告警」，版本 `1.0.0`，`sideEffects: true`，`scopes: ["flow","hook"]`，`runInTestMode: true`）。它是固定文案的多渠道告警节点：唯一配置为 `channels`，包含 1–20 个 `{type: "feishu_group"|"feishu_user"|"webhook", target}`。飞书群填 `chat_id`（`oc_...`），飞书个人填邮箱或 `open_id`（`ou_...`），Webhook 填 http(s) URL；不提供正文、卡片、模板、请求头或密钥字段。目标由每个任务自行填写，没有集中渠道目录。

飞书渠道使用 `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET` 与可选的 `EPS_FEISHU_BASE_URL`；每次执行获取 tenant token，调用 `POST /open-apis/im/v1/messages`，`receive_id_type` 为 `chat_id`、`email` 或 `open_id`，发送固定 `text` 消息。Webhook 渠道接收固定 JSON 载荷（`schemaVersion: 1`、`event: "epscheduler.alert"`、`text`、`job`、`run`、`source`、`outcome`）。完整固定文案与 Webhook 载荷由节点 `docs` 字段说明。设置 `EPS_PUBLIC_WEB_URL` 时，文案包含 `[查看运行详情](<base>/runs/<jobCode>/<runSeq>)`，Webhook 的 `run.url` 为该地址；未设置时省略链接行且 `run.url` 为 null。

所有选中渠道都会被尝试，单个失败不影响其他渠道。节点输出 `{ok, sent, failed, results}`，`results[].index` 从 0 开始。部分失败时正常返回且 `ok: false`；全部失败时抛出聚合错误。节点随 alerts 插件原子注册（提供方钉住 `@epscheduler/plugin-alerts@1.0.0`），使用标准节点/Hook 上下文及下文的 `runInfo`。

服务是 provider 注册表：`ctx.alerts.registerProvider(provider)` 接受 `{id, label?, read(), ack?(key, by)}`，返回幂等 disposer；参数非法返回 400 `invalid_request`，重复 id 返回 409 `alert_provider_conflict`；provider 的 `read` 可为异步。`read({provider?})` 聚合全部已注册 provider（或按 id 查询单个）；`ack(key, by, {provider?})` 把确认路由到匹配 provider（见下）。

```ts
interface AlertEntry {
  key: string
  kind: string
  job: string
  slot: string
  issue: string
  firstAt: string
  lastAt: string
  runSeq: number | null
  resolvedAt?: string
  resolution?: string
  [key: string]: unknown
}
interface AlertAck { by: string; at: string }
interface AlertSourceInfo {
  id: string
  label: string
  available: boolean
  lastTickAt: string | null
  stale: boolean
}
interface AlertFeed {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt?: string | null
  stale?: boolean
}
interface AlertProvider {
  id: string
  label?: string
  read(): AlertFeed | Promise<AlertFeed>
  ack?(key: string, by: string): AlertAck | Promise<AlertAck>
}
interface AlertsResponse {
  available: boolean
  active: AlertEntry[]
  history: AlertEntry[]
  acked: Record<string, AlertAck>
  lastTickAt: string | null
  stale: boolean
  /** 单个 provider id（如 `watchdogFile`）、多个为 `aggregate`、零个为 `none`。 */
  source: string
  sources: AlertSourceInfo[]
}
```

- `GET /api/alerts?provider=<id>` → `AlertsResponse`。非管理员响应只包含 `job` 对其可见的 active/history 条目，`acked` 仅保留这些条目的 key。非管理员确认告警时，只有该 key 存在于其当前可见的 active/history feed 中才允许；隐藏 key 与未知 key 均返回 404 `alert_not_found`（管理员的未知 key 保持既有行为）。不带 `provider` 时并行读取全部已注册 provider；抛出错误/不可用的 provider 贡献 `available: false`，不会导致聚合失败。只要至少一个目标 provider 可用，`available` 为 true；`active`/`history` 按 provider 顺序拼接可用 feed；`acked` 合并可用 feed（重复 key 以后者为准）；`lastTickAt` 取可用 feed 中最新时间戳；任一可用 feed 过期则 `stale` 为 true；`sources` 列出每个目标 provider 的 `{id, label, available, lastTickAt, stale}`；`source` 在单目标时为 provider id，多目标为 `aggregate`，零目标为 `none`。未知 `provider` 返回 404 `alert_provider_not_found`；空 `provider` 查询值视为未提供。
- 默认 `watchdogFile` provider（`label: "Watchdog 状态文件"`）在状态文件缺失、不可读、损坏或非对象时返回 `{available: false, active: [], history: [], acked: {}, lastTickAt: null, stale: false}`。否则 `active` 来自 `state.alerts`（数组原样，对象取值，否则空），`history` 在 `state.history` 为数组时原样，`acked` 来自同目录 `acks.json`（缺失/损坏/非对象 → `{}`）。状态条目（`kind` 与全部额外字段）原样透传；API 不限制 `kind` 取值。`lastTickAt` 依次读取 `lastTickAt`、`last_tick_at`、`lastRunAt`、`last_run_at`、`tickAt`、`tick_at`、`updatedAt`、`updated_at`、`generatedAt` 中首个有效时间戳。新鲜度：显式布尔 `state.stale` 优先；否则有 `lastTickAt` 时超过阈值即 stale；否则由状态文件 mtime 决定 `stale`，此时 `lastTickAt` 仍为 `null`。阈值默认 180 秒，可用插件 `staleAfterSeconds`/`staleAfterMs` 或环境变量 `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS`（按此顺序，仅正有限值）覆盖。
- `POST /api/alerts/:key/ack?provider=<id>` → 200 `{key, ack: {by, at}}`。`key` 必须非空（不能仅空白）且不超过 200 个字符（否则 400 `invalid_request`）；路径中需 URL 编码。指定 `provider` 时选中该 provider（不存在返回 404 `alert_provider_not_found`）；未指定时依次选择：首个 active/history 含该 key 的可用 provider → 首个提供 `ack()` 的 provider → `watchdogFile` → 首个已注册 provider。provider 有 `ack()` 时使用它（结果须为 `{by, at}`；失败转 500 `alert_ack_failed`，已有 `AppError` 原样抛出）；否则（或默认 watchdog provider 无 `ack`）把 `{by: 当前用户名, at: ISO-8601}` 合并写入默认 `acks.json`（同目录临时文件 + 原子重命名）。写入失败返回 500 `alert_ack_failed` 与通用错误信息（不暴露路径）。审计：动作 `alert.ack`，target 为 `key`，details `{key, by, at}`。

## 节点目录

- `GET /api/nodetypes` → `{items: NodeTypeInfo[]}`
- `GET /api/nodetypes/:code` → `NodeTypeInfo`

```ts
interface NodeTypeInfo {
  code: string
  category: string
  displayName: string
  description: string
  version: string
  configSchema: Record<string, unknown>
  outputs: string[]
  docs: string
  sideEffects: boolean
  scopes: ("flow" | "hook")[]
  runInTestMode: boolean
  available: boolean
  error: string | null
  plugin: { name: string; version: string } | null
}
```

`scopes` 声明节点可用的位置：正常流程节点需要 `"flow"`，钩子需要 `"hook"`。不匹配时校验以 `node_scope_invalid` / `hook_scope_invalid` 拒绝，Runner 执行时也做相同检查。定义省略 `scopes` 时默认两者都允许，以兼容既有插件。
`runInTestMode: true` 表示测试运行会真实执行该节点（含作为钩子）；普通有副作用节点仍使用 dry-run/跳过语义。

节点 `configSchema` 可以携带不参与校验的 Web 表单提示：`x-hidden: true` 保留旧
字段的存储但不渲染（服务端校验错误仍会显示）；`x-widget: "remote-select"` 配合
`x-options-url` 渲染通用下拉框，通过携带 Cookie 的同源 `GET` 加载，响应为
`{items: [{value, label}]}`。`x-empty-text`、`x-empty-link` 与
`x-empty-link-label` 定制空态；当前值不在选项中时保留为禁用选项，绝不静默
清空。`description` 是面向 Agent/API/CLI 的详细技术文档，Web 表单与 Tooltip 都不渲染
它。可选字符串扩展 `x-help` 是简洁的人类提示，在字段 label 旁以信息图标和 hover/focus
Tooltip 展示；必填星号、校验错误与 loading 状态仍就地展示。`x-help` 是可操作的简洁
Tooltip 指引（格式、示例、默认值或后果），单行且通常不超过 60 字，而不是一段长说明。
可选短 `placeholder` 提供就地示例（例如 URL、路径或标识符）。内置 Schema 已使用
`x-help`（general 13 个节点共 99 处 [97 个定义处，code/script 共享的 language/runtime 提示各计一次]）；完整 `description` 保留；外部插件若希望显示 Web 提示需自行添加 `x-help`。这些提示不改变
JSON Schema 校验。节点校验与执行上下文接收 `userId`（校验与测试运行使用操作者，真实
运行使用已发布修订的发布者，非真实用户操作者不存在该值）；执行上下文还接收可选的
`userAssets`（有效个人资产作用域，见[代码资产](#代码资产)）。完整语义见
[plugin-spec.md](plugin-spec.zh-CN.md#5-节点定义)。

## 插件

`GET /api/plugins` 要求 `read`（任意活跃会话可读；匿名请求返回 401）。其余插件管理端点都要求 `admin`。

- `GET /api/plugins` → `{items: PluginInfo[]}`。列表先是按 `order` 升序排列的内存态内置插件（默认 1000；相同 order 按注册顺序），再是按包名排序的已安装外部插件。内置条目具有 `builtin: true`、`source: null`、`activeVersion: version` 与 `installedVersions: [version]`，不写入 `plugins` 表或 `plugin_versions`。内置清单定义 11 个条目，`general` 在启动时动态加载并追加为第 12 个内置插件，因此默认 12 个内置插件依次为 `@epscheduler/plugin-general`（order 0、`canDisable: false`、13 个 `general.*` 节点）、`@epscheduler/plugin-nodes`（order 10、`canDisable: false`）、`@epscheduler/plugin-assets`（order 20、`canDisable: true`）、`@epscheduler/plugin-jobs`（order 30、`canDisable: true`，requires `nodes`、`assets`）、`@epscheduler/plugin-runs`（order 40、`canDisable: true`，requires `nodes`、`assets`、`jobs`）、`@epscheduler/plugin-backfill`（order 45、`canDisable: true`，requires `jobs`、`runs`，组件 `web:batch-runs`+`api:backfill`）、`@epscheduler/plugin-alerts`（order 47、`canDisable: true`，requires `[]`，组件 `node:alerts.notify`+`web:alerts`+`api:alerts`）、`@epscheduler/plugin-scheduler`（order 50、`canDisable: true`，requires `jobs`、`runs`）、`@epscheduler/plugin-catalog`（order 60、`canDisable: true`，requires `nodes`）、`@epscheduler/plugin-plugins`（order 70、`canDisable: false`）、`@epscheduler/plugin-settings`（order 75、`canDisable: false`，metadata-only，组件 `web:settings`）与 `@epscheduler/plugin-admin`（order 80、`canDisable: true`，仅 `api:users`/`api:audits`，无 `web:system`）。每个条目包含 `requires: string[]`（外部插件暴露可选的 manifest `epscheduler.requires`，默认 `[]`）与 `components: PluginComponentInfo[]`（见[插件组件](#插件组件)）；每个条目共 17 个字段。可停用内置插件的启停状态持久化到 `builtin_plugin_state`，重启后恢复。
- `POST /api/plugins/resolve` 请求体 `{url, ref?}` → `PluginResolveResult`：`{release: {tag, commit, url}, plugins: PluginCandidate[]}`。`release.commit` 是作为 `expected.commit` 使用的权威完整 commit。
- `POST /api/plugins/install` 请求体 `{url, ref?, package, confirm: true, expected: {commit, sha256}}` → `PluginInfo`。`expected` 将安装绑定到 resolve 展示的精确发布与 tarball；发布、commit、摘要或清单发生变化都会被拒绝。若安装会激活该包，激活后校验插件级 `requires` 与启用组件的 `requires`；失败会停用并返回 409 `plugin.dependency_unavailable`（见[插件组件](#插件组件)）。`install-bundle` 与 `install-upload` 使用相同的激活路径与校验。
- `POST /api/plugins/resolve-bundle` 请求体 `{path}` → 针对服务端本地离线 bundle 的 `PluginResolveResult`。bundle 索引中的 commit 作为 `release.commit` 上报（`tag` 为其发布序列名）。
- `POST /api/plugins/enable` / `disable` 请求体 `{name}` → `PluginInfo`。对内置插件，
  仅当 `canDisable: true`（assets、jobs、runs、backfill、alerts、scheduler、catalog、admin）时允许启停，状态
  持久化到 `builtin_plugin_state`（migration v2）；停用会释放内置组件并立即移除其宿主路由，
  启用会重新加载。缺少活动 `requires` 时启用返回 409 `plugin.dependency_unavailable`，
  details 为 `{name, requires, missing}`。仍被活动插件依赖时停用返回 409
  `plugin.required_by`，details 为 `{name, id, dependents}`，不会级联；需先停用依赖方
  （例如停用 assets 前按 scheduler → runs → jobs 顺序停用），再反向启用。
  `canDisable: false` 的内置插件对两者返回 409 `plugin.builtin_readonly`。
- `POST /api/plugins/rollback` 请求体 `{name, version}` → `PluginInfo`。激活目标版本后校验插件级与启用组件依赖；失败会停用目标版本，存在上一活动版本时恢复该版本（否则插件保持 failed 状态），并返回 409 `plugin.dependency_unavailable`。
- `POST /api/plugins/remove` 请求体 `{name}` → 204
  （对内置插件执行 `rollback` 或 `remove` 始终返回 409 `plugin.builtin_readonly`，其状态、节点与数据库保持不变。安装或上传与内置插件同名的外部包会返回 409 `plugin.builtin_name_reserved`。）
- `POST /api/plugins/install-bundle` 请求体 `{path, package, confirm: true, expected: {commit, sha256}}` → `PluginInfo`。`path` 是服务端本地离线 bundle 目录或确定性 `.tgz`（或 `.zip`），其中包含 `eps-plugins.json` 及其 tarballs。使用相同的校验、解压与激活路径；仅限 admin/CLI。路径必须为绝对路径，且绝不接受非 admin 请求。`.tgz` bundle 本身也受与插件 tarball 相同的条目数/路径/大小解压上限约束。bundle 校验和仅提供完整性，而不是签名者真实性；操作员可以在安装前离线核验摘要。

### 本地文件上传

Web 控制台可以把本地离线 bundle 发送到服务端，而无需先把它放到服务端目录中：

- `POST /api/plugins/resolve-upload?filename=<name>`（admin）。请求体为原始归档字节，`Content-Type: application/zip`、`application/gzip`、`application/x-gzip` 或 `application/octet-stream`。接受的 bundle 为 `.zip`、`.tgz` 或 `.tar.gz` 归档，`eps-plugins.json` 及其 tarballs 位于归档根目录或唯一顶层目录内。最大上传大小为 64 MiB。响应为 `{uploadId, release, plugins}`：`uploadId` 是不可猜测的 32 位小写十六进制 id，有效期一小时，供 install 调用使用；`release`/`plugins` 的形状与 GitHub resolve 响应相同。对于上传的 bundle，`release.url` 是 `upload:<filename>`（不是远程 URL），并记录为已安装插件的来源。归档条目按与插件 tarball 相同的上限与路径规则校验并解压（不允许绝对路径、`..`、反斜杠、链接、设备文件、重复路径、超限条目或文件）。不支持的归档类型返回 415 `plugin.unsupported_archive`；超过上限的文件返回 413 `plugin.upload_too_large`。
- `POST /api/plugins/install-upload` 请求体 `{uploadId, package, confirm: true, expected: {commit, sha256}}` → `PluginInfo`。服务端解析暂存的 bundle，校验 expected commit/SHA-256，校验包并通过与 GitHub releases 相同的安装路径激活它。未知或过期的 upload id 返回 404 `plugin.upload_expired`。安装成功会删除暂存上传；失败的尝试可以在过期前重试。

本地上传遵循与 GitHub 安装相同的信任模型：操作员在激活任何代码前确认具体的包版本与校验和。上传的归档仅在短暂的暂存窗口内保存在服务端数据目录下，绝不提交，也不会记录到日志。

安装一个已存在于不可变版本存储中的版本会返回 409 `plugin.already_installed`；宿主机绝不会删除或覆盖可能仍处于活动状态的目录。请安装新版本，或先移除已禁用/未被引用的包。

带作用域的包名包含 `/`，因此插件名通过请求体传递或从列表中选择，而不是放在路径段中。

```ts
interface PluginCandidate {
  name: string
  version: string
  displayName: string
  description: string
  engines: { epscheduler: string }
  apiVersion: number
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  tarball: string
  sha256: string
}

interface PluginInfo {
  name: string
  /** Active version when enabled; otherwise the last/selected installed version shown to the operator. */
  version: string
  activeVersion: string | null
  installedVersions: string[]
  enabled: boolean
  status: "active" | "disabled" | "failed"
  error: string | null
  displayName: string
  description: string
  source: { url: string; ref: string; commit: string; sha256: string } | null
  permissions: string[]
  nodes: { code: string; displayName: string }[]
  installedAt: string
  /** True for server-provided plugins registered in memory; false for installed external packages. */
  builtin: boolean
  /** Whether enable/disable operations are allowed. Built-ins set this per plugin (general, nodes, plugins and settings are false; assets, jobs, runs, backfill, alerts, scheduler, catalog and admin are true); rollback/remove are never allowed for built-ins. */
  canDisable: boolean
  /** Plugin ids (derived ids) that must be active for this plugin; built-ins declare this and external plugins expose optional manifest `epscheduler.requires` (default []). */
  requires: string[]
  /** Component-level metadata and state: nodes, Web pages, API groups and CLI commands. */
  components: PluginComponentInfo[]
}
```

`enable` 激活当前 `version` 显示的版本（禁用后为上一个活动版本；若从未激活过则为已安装的最高版本）。`rollback` 精确安装/激活所请求的已安装 `{version}` 并将插件标记为启用。`disable` 保留已安装版本与上一个活动版本供后续 enable 使用。多个已安装版本都可回滚；v1 从不回收被已发布修订引用的版本。插件被引用期间拒绝移除；禁用是受支持的退役方式。

内置插件的 `enable`/`disable` 切换内存状态，并对 `canDisable: true` 的内置插件把选择持久化到
`builtin_plugin_state` 表（migration v2：`name`、`enabled`、`updated_at`；无记录表示启用；
`canDisable: false` 的内置插件忽略已存状态）。内置插件仍不写入 `plugins` 或
`plugin_versions`，重启后恢复启停状态。带组件的内置插件由插件管理器应用，配置为声明的
`config` 与 `{epsPlugin}` 运行时信息（`builtin: true`）合并；其注册项（包括宿主路由）只在
启用期间存在。内置插件不可回滚或移除。

停用的内置插件释放其派生插件 id。不同包名但派生 id 相同的外部包（例如 `@acme/plugin-jobs`
→ `jobs`）此时可以在扩展面上接替它；列表同时显示停用的内置条目与活动的外部插件，且该状态跨
重启保持。替换插件只接管该 id 的扩展贡献：它的 `/api/ext/api/<id>/*` 路由、
`/ext/<id>/*` 页面与 `eps ext` CLI 命令；它绝不能接管内置插件原有的宿主路由（如
`/api/jobs*`、`/api/runs*`）或编译进控制台的页面。“可停用/扩展面可替换”不等于内置插件整体可替换。内置插件启用时安装同 id 外部包返回 409 `plugin.extension_id_conflict`，安装失败记录
保留为 `status: "failed"` 且 `enabled: false`（可移除），停用内置插件后可以重试。活动外部
插件占用同一 id 时启用内置插件同样返回 409 `plugin.extension_id_conflict`，details 为
`{name, id, owner}`。安装与内置插件同包名的外部包（无论内置启用与否）仍返回 409
`plugin.builtin_name_reserved`。

### 插件组件

每个 `PluginInfo` 都暴露 `components: PluginComponentInfo[]`：

```ts
interface PluginComponentInfo {
  id: string
  type: "node" | "web" | "api" | "cli"
  label: string
  enabled: boolean
  canDisable: boolean
  requires: string[]
}
```

组件按类型 `node` → `web` → `api` → `cli` 排序，同类型内按 `id` 升序。`enabled` 默认为
true；`canDisable: false` 的组件只读且始终启用。每个组件固定包含 6 个字段：`id`、`type`、
`label`、`enabled`、`canDisable` 与 `requires`（去重升序的组件 id）；外层 `PluginInfo` 共
17 个字段。组件 id 与依赖由贡献项派生：

- 节点定义 → `node:<code>`，`label` 为节点 `displayName`；
- 扩展 Web 页面（`registerWebPage`）→ `web:<pageId>`，贡献上的显式 `component` 可覆盖；
- 扩展 CLI 命令（`registerCliCommand`）→ `cli:<name>`，或显式 `component`；
- 扩展 API 路由与内置宿主路由 → 去掉可选 `/api/` 前缀后的第一段路径
  `api:<first segment>`（例如 `/api/jobs` → `api:jobs`、`/webhook/:token` →
  `api:webhook`、`/api/hooks/...` → `api:hooks`、`/api/webhooks/...` →
  `api:webhooks`）；显式 `component` 可将相关路由归为一组（内置 jobs 用
  `api:webhooks` 归组三个公开 webhook 路径）；
- 内置插件可通过 `registerBuiltin` 的 `components` 声明额外静态组件（例如编译进控制台的
  Web 页面）；每个声明还可带 `requires?: string[]`。扩展贡献（`registerWebPage`、
  `registerApiRoute`、`registerCliCommand`、`registerHostRoute`）可选传入
  `componentRequires?: string[]`；值必须是非空组件 id 数组（去重并升序），非法值在注册时
  返回 422 `plugin.extension_invalid`。声明的依赖与默认规则合并去重：同插件存在
  `api:<suffix>` 时 `web:<suffix>` 依赖它；`node:*` 依赖同插件的全部 `api:*` 组件；
  `api` 与 `cli` 组件默认无依赖。

默认内置插件暴露的组件：

- general：`node:general.code`、`node:general.command`、`node:general.condition`、
  `node:general.file_list`、`node:general.file_read`、`node:general.file_write`、
  `node:general.foreach`、`node:general.glue`、`node:general.http_request`、
  `node:general.job_call`、`node:general.noop`、`node:general.rows_transform`、
  `node:general.script`；
- nodes 与 scheduler：无组件；
- assets：`web:files`（「文件管理」）requires `['api:assets']`；`api:assets` 的 requires 为 `[]`；
- jobs：`web:jobs`（「作业列表」）requires `['api:jobs']`；`web:job-editor`
  （「在线编辑器」）requires `['api:assets', 'api:catalog', 'api:jobs']`；
  `api:jobs`、`api:transfer`、`api:webhooks` 的 requires 为 `[]`；
- runs：`web:runs`（「运行历史」）与 `web:run-detail`（「运行详情」）requires
  `['api:runs']`；`api:runs` 为 `[]`；
- backfill：`web:batch-runs`（「批量运行」）requires `['api:backfill']`；`api:backfill` 为 `[]`；
- alerts：`node:alerts.notify`（「告警」）与 `web:alerts`（「告警中心」）requires `['api:alerts']`；`api:alerts` 为 `[]`；
- catalog：`web:catalog`（「节点目录」）requires `['api:catalog']`；`api:catalog` 为 `[]`；
- plugins：`web:plugins`（「插件管理」，`canDisable: false`，`requires: []`）；
- settings：`web:settings`（「设置」，`canDisable: false`，`requires: []`）；
- admin：`api:audits`、`api:users`（均为 `[]`）；无 Web 组件（原 `web:system` 已移除，
  设置页归 `@epscheduler/plugin-settings` 所有并独立于 admin）。

外部插件从节点目录与实时扩展注册推断组件；例如页面 `accounts`、API 路由 `/accounts`、
CLI 命令 `accounts` 与节点定义会生成 `web:accounts`、`api:accounts`、`cli:accounts` 与
`node:<code>` 条目；其中 `web:accounts` 与 `node:<code>` 的 requires 为
`['api:accounts']`，`api:accounts` 与 `cli:accounts` 为 `[]`。

- `POST /api/plugins/components/enable` / `disable`（仅 admin；Cookie 认证写请求需要
  `x-csrf-token`，Bearer 写请求免 CSRF）请求体 `{name, component}` → 更新后的
  `PluginInfo`。组件开关不会卸载、停用父插件，也不会级联。
- 错误：请求体不是对象、`name` 或 `component` 缺失/非字符串/为空、非法 JSON → 400
  `invalid_request`；插件不存在 → 404 `not_found`，details 为
  `{reason: "plugin_not_found", name}`；父插件停用或非 active → 409
  `plugin.disabled`，details 为 `{name}`（先于组件查找）；组件不存在 → 404
  `plugin.component_not_found`，details 为 `{name, component}`；停用
  `canDisable: false` 的组件 → 409 `plugin.component_readonly`，details 为
  `{name, component}`（启用只读组件幂等返回 200，不写状态）。
- 停用时的后续校验顺序：只读组件先返回 `plugin.component_readonly`；随后若活动插件
  （包括同插件，排除目标自身）中存在启用组件的 `requires` 包含目标组件，返回 409
  `plugin.component_required_by`，details 为
  `{name, component, dependents: [{plugin, component}]}`（按 plugin → component 排序，
  不级联）；若目标是 `node:*`，且被任一 `job_revisions`（全部修订，包括已停用作业与历史）
  或 `pending`/`running` 运行定义引用，则返回 409 `plugin.component_in_use`，details 为
  `{name, component, code, jobs, runs}`（`jobs` 为排序后的作业 code 列表；`runs` 为
  `jobCode/runSeq` 列表；空列表不阻止）。停用节点组件不会终止运行；启用不做占用检查。
- 启用组件时检查其 `requires` 中每个 id 是否由活动插件的启用组件（或同插件组件）提供；
  任一目标不存在、被停用或其父插件非 active 时返回 409
  `plugin.component_dependency_unavailable`，details 为 `{name, component, missing}`。
- 成功切换记录审计动作 `plugin.component.enable` / `plugin.component.disable`：
  target 为插件名，details 为 `{component}`，并记录 actor 与客户端 IP；失败操作不审计。
- 组件状态持久化到 `plugin_component_state`（migration v3：`plugin_name`、
  `component_id`、`enabled` CHECK 0/1、`updated_at`，主键
  `(plugin_name, component_id)`）。无记录表示启用；只有 `canDisable: true` 的组件写入
  状态；`canDisable: false` 的组件忽略已存状态并保持启用。父插件停用会保留组件记录，
  父插件重新启用或宿主重启后重新应用已保存状态。内置插件仍然不写入
  `plugins`/`plugin_versions`。v3 迁移是幂等的：旧数据库中 v3 名称为 "account providers"
  的行会在原地改标签并升级，旧表保持原样。
- 门控即时生效。停用的 Web 页面组件会从 `GET /api/ext/ui` 过滤（内置控制台页面检查对应的
  `web:<pageId>` 组件；缺少该组件时按可用兼容）。停用的 CLI 命令会从
  `GET /api/ext/commands` 过滤，且 `POST /api/ext/cli/...` 返回 404 `not_found`。停用的
  API 组件使其 `/api/ext/api/<pluginId>/*` 路由与内置宿主路由返回 404 `not_found`。停用
  的节点组件在 `/api/nodetypes` 中隐藏、`/api/nodetypes/:code` 返回 404，图校验在
  validate、publish 与测试运行中报告 `node_type_unknown`。启用组件立即恢复对应接口面。
  组件停用是可用性门控而非沙箱：父插件保持加载。停用节点组件受上述占用检查保护，其他
  组件在停用依赖方后可独立停用。migration v4 新增作业资源表/列，migration v5 新增作业负责人与授权；组件状态本身仍使用 v3。

插件级启停同样遵守组件依赖。停用插件时，若存在活动插件依赖它（`dependents`）或其它活动
插件的启用组件依赖其任一组件（`componentDependents: [{plugin, component}]`），返回 409
`plugin.required_by`，details 为 `{name, id, dependents, componentDependents}`；两个数组
均排序且始终存在（无则为空数组）；插件自身组件依赖自身组件不阻止停用。启用插件先检查
插件级依赖（`{name, requires, missing}`）；激活后校验启用组件的 `requires`，缺失时返回
409 `plugin.dependency_unavailable`，`missing` 为插件级与组件级缺项合并升序，
`componentMissing: [{component, requires, missing}]` 列出组件级缺项；启用失败会回滚
（内置恢复为 disabled；外部回退为非活动 disabled/failed 状态），不留下活动路由。例如先停用
`web:job-editor` 后，可在 catalog 停用时启用 jobs。Web 控制台只从 `missing` 拼接
`缺少依赖：missing`（missing 已包含组件 id），不展开 `componentMissing` 明细；API 仍返回
完整的 `componentMissing` 数组。

依赖校验不限于插件启用或组件开关。`install`、`install-bundle` 与 `install-upload` 在激活
包时都会于激活后校验插件级 `requires` 与启用组件的 `requires`；失败会停用插件并返回 409
`plugin.dependency_unavailable`，details 为 `{name, requires, missing, componentMissing?}`
（组件依赖失败时带 `componentMissing`；`missing` 为插件级与组件级缺项合并升序）。安装记录
保留为 `status: "failed"`、`enabled: false`、`active_version: null`（可移除，不暴露扩展
页面/节点）。若已有活动版本，新安装版本仅以非活动状态存储，不会切换激活，因此启用或回滚
前不做激活与依赖校验。`rollback` 激活目标版本后执行相同校验，失败时恢复上一活动版本
（没有则置为 failed），失败的目标版本不处于 active，也不暴露其路由/页面。启动时（`init`）
按顺序激活并校验持久化的外部插件：缺少插件/组件依赖会置为 `enabled: false`、
`status: "failed"`、`error: ...`、`active_version: null`；这些插件会在其他外部插件加载后
分多轮重试，直到某一轮没有任何进展（多级反序依赖链可逐步收敛），最终仍无法满足依赖的
插件保持 failed/disabled；
活动的内置插件若持久化为启用状态的组件缺少依赖组件，会向 `plugin_component_state`
（migration v3）写入 `enabled=0` 自动停用，避免把不可用组件宣称为 active。推断的扩展组件在
owner 活跃时以实时注册刷新，空集合也会覆盖缓存（升级/回滚移除全部贡献后 `components: []`），
非活跃 owner 保留最近缓存。

### 插件设置

插件可通过 `ctx.extensions.registerSettings(owner, {id, title, description?, order?, pageId})`
贡献由自身 Web 页面承载的设置分区：

- `id` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，在插件内唯一；重复 id 返回 409
  `plugin.extension_conflict`。`title` 必填，去除首尾空白后不能为空；`description` 为可选
  字符串（去除首尾空白，默认 `""`）；`order` 为可选有限数字（默认 100）；`pageId` 匹配同一
  id 规则，并指向同一插件注册的 Web 页面。非法值或 owner 不匹配返回 422
  `plugin.extension_invalid`。
- 注册返回幂等 disposer；`clearOwner`、插件停用/移除或激活失败会移除该 owner 的设置分区。
  页面引用在列表查询时解析，而非注册时：页面可以稍后才注册；页面不存在时该分区不列出；
  被引用页面的 Web 组件（`web:<pageId>` 或其显式 `component`）必须处于启用状态。停用该组件
  会隐藏分区，启用后恢复；仅列出活动插件的分区。设置不是组件，不会出现在
  `PluginInfo.components` 中。
- `GET /api/ext/settings` 要求已认证会话并具备 `read` capability（admin、editor、operator、
  viewer 均返回 200；匿名请求返回 401），响应为 `{items: PluginSettingsInfo[]}`。条目按
  `order` 升序，再按 `pluginDisplayName`、`pluginName` 与 `id`（字符串比较）排序。

```ts
interface PluginSettingsInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  title: string
  description: string
  order: number
  pageId: string
  url: string
  path: string
  label: string
}
```

`url`、`path` 与 `label` 取自被引用页面（`url` 为带版本号的资源 URL，`path` 为 SPA 路径，
`label` 为页面 label）。设置 UI 与数据持久化由插件负责；宿主只列出分区并在 iframe 中嵌入
被引用页面，使用与插件 Web 页面相同的沙箱属性
（`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`，不发送
referrer）。Web 控制台在设置页（`/settings`；旧 `/system` 重定向至此并保留查询串与
hash）展示这些分区。设置页由始终启用的 `@epscheduler/plugin-settings`（`web:settings`，不可停用）
提供，对所有已登录角色可用，独立于 `admin` 插件（设置页本身不是 admin 组件）。停用
`admin` 只会移除 `/api/users*` 与 `/api/system/audits` 路由，设置页保持可用。admin 看到内置
系统分区系统概览（`info`）、用户管理（`users`）、操作记录（`audit`）与插件分区；
非 admin 只看到插件分区，默认选中第一个插件分区，`?tab=info|users|audit`（以及未知或
已隐藏的 tab）回退到第一个插件分区；没有任何插件分区时显示 `settings-empty` 状态
（「暂无可配置的设置」/「目前没有可配置的插件设置。」），且不发起任何管理 API 调用。
页头说明在 admin 下为「管理用户、查看操作记录，并配置插件。」，其他角色为
「管理个人设置与插件提供的设置。」。

被活动设置分区引用（`pluginId` 与 `pageId` 同时匹配）的外部插件 Web 页面，在设置页可用
且设置列表成功加载后隐藏于主侧栏导航。设置请求失败或设置页不可用时，
外部导航 fail-open（入口保持可见）；直接访问 `/ext/<pluginId>/<pageId>` 与 iframe 页面不受
导航可见性影响，未被设置分区引用的外部页面仍显示在导航中。插件生命周期/组件操作与用户
切换后会刷新设置与扩展页面缓存。插件提供的账号设置通过「设置 → 账号设置」进入，而不再
占用主导航入口；此整合不新增数据库、密钥或账号迁移。

插件安装错误可通过 `error.code` 区分（见顶部的稳定错误码列表）：不支持的 URL、仓库不可达/私有、无发布、无效索引、摘要不匹配、发布不匹配、不兼容的 engine/api 版本、无效包、激活失败。

发布索引条目与 tarball 内的包清单必须在 `name`、`version`、`engines.epscheduler`、`apiVersion`、`permissions` 与 `nodes` 上一致。激活会验证实际注册的节点 code 与静态目录相等。若某个节点 code 已被另一个活动提供方拥有，激活会失败且不影响现有提供方。禁用、切换或移除存在使用它的 active/queued 运行的包会返回 409 `plugin.active_runs`；移除被任何已发布修订引用的包会返回 409 `plugin.referenced_by_revision`。

## 事件

`GET /api/events` 推送 `run.updated`、`node.updated`、`log` 与 `plugin.updated`。每条事件都会重新认证会话并读取调用者的最新角色，降权、停用、删除或会话失效会立即作用于已建立的事件流（无效会话断开连接）。非管理员订阅者不会收到 `jobCode` 对其不可见的事件；`plugin.updated` 是全局事件。可见性按事件实时判断，因此授权或负责人变更会立即作用于已建立的事件流。

- `GET /api/events`（已认证）→ `text/event-stream`。
- 命名事件 `run.updated`、`node.updated`、`log`、`plugin.updated`。`data` 为 JSON。`log` 事件为 `{jobCode, runSeq, nodeKey, line}`；其它事件携带更新后的对象。
- 浏览器 `EventSource` 使用同源会话 cookie；CLI/测试客户端可以使用 `Authorization: Bearer`。15 秒一次的心跳注释保持中间层连接打开。事件是尽力而为的实时通知，不支持回放：重连后客户端应重新获取运行（或列表）以恢复错过的状态。SSE 与 HTTP 采用相同的活跃用户检查。
- SSE 端点属于内核，不依赖内置插件启停状态，始终可用；运行、节点与日志事件由 jobs/runs 服务发布。

## 系统与用户

- `GET /api/health`（公开）→ `{status:"ok", version, uptimeSeconds}`。
- `GET /api/system/info` → `{version, node, cordis, uptimeSeconds, plugins, nodes}`，其中 `plugins` 是活动插件数量（包含内置插件；默认 12 个，随内置或外部插件启停变化），`nodes` 是可用已注册节点类型数量，从内置 nodes 节点注册表惰性读取（不可用时为 0）。
- `GET /api/system/stats` → `{jobs, enabledJobs, runs, plugins, users?}`；`plugins` 统计数据库中记录的已安装外部插件数量（不包含内置插件）；`users` 仅对 admin 出现。非管理员的 `jobs`/`enabledJobs`/`runs` 只统计对其可见的作业（管理员为全局计数）。

以下用户与审计端点是由内置 `@epscheduler/plugin-admin` 拥有的宿主路由。它们要求 `admin`，保留原有的 RBAC、CSRF 与审计行为；admin 插件停用期间对任何调用者（包括未认证请求）返回 404 `not_found`，重新启用后恢复。

- `GET /api/system/audits?page=&size=`（admin）→ 分页审计记录：`{id, at, actor, action, target, details, ip}`。`details` 会针对 password、secret、token、cookie、authorization、apiKey、accessToken 与 refreshToken 等键递归脱敏；独立出现的 `eps_ai_` 前缀 Agent 访问令牌同样会被脱敏。必需审计的动作包括登录成功/失败、登出、修改密码、Agent 访问令牌创建/撤销、作业创建/更新/删除、校验/发布/回滚/启用/禁用、运行启动/停止/重试、webhook 触发、用户创建/更新/删除、插件 resolve/install/enable/disable/rollback/remove/install-bundle、组件启停、资产写入/删除以及调度/钩子事件。审计行仅追加。
- `GET /api/users`（admin）→ `{items: User[]}`。
- `POST /api/users`（admin）请求体 `{username, displayName, password, role}` → 201 `User`。
- `PATCH /api/users/:id`（admin）请求体为部分用户/密码字段 → `User`。
- 密码只要求为至少 6 个字符的字符串，不限制字符组成或最大长度，也不做裁剪。
- `DELETE /api/users/:id`（admin）→ 204。

## 插件扩展

已启用的插件可通过宿主 `ctx.extensions` 服务（SDK `PluginExtensionsService`）
提供服务端 API 路由、Web 页面、slot、CLI 命令与设置分区。这些贡献使用 `registerWebPage`、`registerSlot`、`registerApiRoute`、`registerCliCommand`、`registerHostRoute`（仅限内置 owner）与 `registerSettings`。注册表位于内存，归属每个插件的
运行时身份（`config.epsPlugin = {name, version, id, dir, dataDir, builtin?}`；内置插件的
`builtin` 为 true）；注册表容纳 Web 页面、slots、扩展 API 路由、CLI 命令、内置宿主路由与设置
分区。插件被停用、移除或激活失败时，其所有页面、slot、路由、命令与设置分区立即消失，重新激活
后恢复。插件
自行保存所需数据。个人账号不再属于核心功能：`/api/accounts*` 路径没有路由，
返回 404 `not_found`，核心本身不提供账号界面；插件可提供账号页面并将其注册为设置分区
（例如「设置 → 账号设置」）。当前迁移（v1 初始模式、v2 内置插件状态、v3 插件组件状态）
不创建账号表，旧数据库中的 `user_accounts` 与账号提供方表保持原样。提供账号类能力的插件
自行负责其存储、API、页面与加密密钥。把账号配置整合进设置页不新增数据库、密钥或账号迁移。

所有扩展端点都要求已认证会话（至少 `read` 能力）；匿名请求返回 401
`unauthenticated`。插件 API 路由按声明的 capability 校验，所有扩展端点上
使用 Cookie 认证的写请求都需要 `x-csrf-token`；使用 Bearer 认证的写请求免
CSRF。

- `GET /api/ext/ui` 与 `GET /api/ext/pages` → 200 `{items: PluginWebPageInfo[]}`（两者响应一致），按注册顺序返回，并在服务端按当前登录角色过滤。每个页面字段为 `pluginId`、`pluginName`、`pluginVersion`、`pluginDisplayName`、`id`、`label`、`title`（缺省为 `label`）、`roles`（规范化白名单数组；`[]` 表示所有已认证角色）、`path`（`/ext/<pluginId>/<pageId>`）与 `url`（`/api/ext/assets/<pluginId>/<entry>?v=<pluginVersion>`）。这些是通过 `ctx.extensions.registerWebPage` 注册的页面；内置控制台页面由 jobs（含 `job-editor`）、runs、backfill、alerts、catalog、assets/files、plugins 与 settings 编译进 Web，不在此列出；admin 没有编译页面或 `web:system` 组件。`roles` 为可选 `Role[]` 白名单（`admin`、`editor`、`operator`、`viewer`）；省略或空数组表示所有已登录角色，非空为严格白名单（admin 不绕过）；非法/非数组在页面注册时返回 422 `plugin.extension_invalid`；重复角色去重并保留顺序。仅列出活动插件且 `web:<pageId>` 组件启用、且 `roles` 允许当前角色的页面；Web 控制台对无权限角色隐藏导航入口、直达 `/ext/<pluginId>/<pageId>` 显示无权限视图（不渲染 iframe）、从落地页兜底中排除，并在插件生命周期/角色切换后刷新。`GET /api/ext/assets/*` 不是角色门控页面列表；页面仍在宿主角色检查通过后才在已登录 iframe 中加载。
- `GET /api/ext/slots` → 200 `{items: PluginSlotInfo[]}`（已认证 `read`；匿名 401；四种角色 200；无查询参数）。每项字段为 `pluginId`、`pluginName`、`pluginVersion`、`pluginDisplayName`、`id`、`slot`（`run.detail.actions` | `run.artifact.renderer` | `job.settings.sections`）、`title`、`description`、`pageId`（`string | null`）、`pagePath`（`/ext/<pluginId>/<pageId>` 或 `null`）与 `roles`。排序为 slot 顺序（`run.detail.actions` → `run.artifact.renderer` → `job.settings.sections`），再按 `pluginDisplayName`、`pluginName` 与 `id`（字符串比较）。仅列出活动 owner 的 slot；带 `pageId` 的 slot 在引用页面缺失、页面 Web 组件停用或当前角色不被页面 `roles` 允许时省略；slot 自身非空 `roles` 白名单也必须包含当前角色（空数组表示所有已认证角色；admin 不绕过）。非法贡献在注册时返回 422 `plugin.extension_invalid`；同一插件内重复 id 返回 409 `plugin.extension_conflict`。owner 清理/停用/卸载、引用页面注销或 disposer 调用时 slot 被移除。注册字段与 iframe `postMessage` 协议见 [docs/plugin-spec.md](plugin-spec.zh-CN.md#扩展运行时)。
- `GET /api/ext/commands` → 200 `{items: PluginCliCommandInfo[]}`，按注册顺序
  返回，包含 `pluginId`、`pluginName`、`pluginVersion`、`pluginDisplayName`、
  `name`、`summary` 与 `usage`。`cli:<name>` 组件停用的命令会被过滤。
- `GET /api/ext/assets/:pluginId/*` → 返回活动插件 `web/` 目录中的原始文件，
  要求 `read`。只提供扩展名在白名单内的普通文件：`.html`、`.js`、`.css`、
  `.json`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.ico`、`.woff2` 与 `.txt`，使用
  匹配的 `Content-Type` 与 `Cache-Control: no-cache`。路径穿越、反斜杠、NUL、
  符号链接、目录、不支持的扩展名、未知或未激活的插件，以及没有注册 Web
  页面的插件，都返回 404 `not_found`。
- `/api/ext/api/:pluginId/*` 与 `/api/ext/api/:pluginId` 接受 `GET`、`POST`、
  `PUT`、`PATCH` 与 `DELETE`，分派到匹配的插件路由。路由支持 `:param` 段；
  参数值会被 URL 解码，尾斜杠被忽略。认证后，未知插件、未知路径或方法不匹配
  返回 404 `not_found`。处理函数接收 `{params, query, body, user, csrfToken?}`；
  `user` 是已认证调用者，`csrfToken` 只在 Cookie 认证时存在。普通返回值按
  200 JSON 发送（`undefined` 发送空 200）；`reply(status, body?)` 选择其他状态码
  （204 或省略 body 时不发送 body）；`error(status, code, message, details?)`
  返回标准错误信封，`details` 默认为 `null`。抛出异常返回 500
  `internal_error`，不暴露异常消息或堆栈。非法 JSON 请求体返回 400
  `invalid_request`。API 组件停用的路由返回 404 `not_found`。
- `POST /api/ext/cli/:pluginId/:command` 请求体 `{args?: string[]}` → 返回插件 CLI
  处理函数的结果，响应规则与插件 API 路由相同。`args` 默认为 `[]`；请求体不是
  对象或 `args` 含非字符串元素返回 400 `invalid_request`；未知插件或命令返回
  404 `not_found`。该端点要求 `read`，对 Cookie 认证调用强制 CSRF；除非插件
  自行校验，它不授予 `read` 之外的任何能力。

内置插件可以通过
`ctx.extensions.registerHostRoute(owner, {method?, url, capability?, handler})`
注册完整宿主路由。只有内置插件 owner 被接受；外部插件调用返回 422
`plugin.extension_invalid`。`url` 必须是 `/api/` 下的绝对路径（公共 webhook 路由另允许
`/webhook/`），支持 `:param` 段，拒绝 `*`、`?`、`#`、反斜杠、空白以及空/`.`/`..` 段。
`capability` 默认为 `read`，可选 `public`、`read`、`run`、`edit`、`admin`；`public`
跳过认证。处理函数接收 `{req, reply, user, csrfToken, ip, params, query, body, audit}`；
公共路由的 `user` 与 `csrfToken` 为 null，`audit(actor, action, target, details?, ip?)`
使用宿主脱敏逻辑记录审计。普通返回值、`reply()`、`error()` 与抛出异常的处理遵循插件 API
规则。宿主路由之间重复的方法+路径形状（忽略参数名）返回 409 `plugin.extension_conflict`。
宿主路由仅在其内置插件启用期间参与匹配；具体的内核与 `/api/ext/*` 路由优先，未匹配的
`/api/*` 或 `/webhook/*` 路径返回 404 `not_found`。宿主路由还受 API 组件门控：组件停用后
对应路由组返回 404 `not_found`。

CLI 将这些命令暴露为 `eps ext list [--json]` 与
`eps ext <pluginId> <command> [args...]`。`<command>` 之后的参数会原样发送给
插件；外观类似 CLI 选项的值请放在 `--` 之后。`eps ext list` 输出 JSON；命令结果
为对象时以 JSON 格式化输出，为普通字符串时默认原样打印，前置 `--json` 可强制
字符串结果也按 JSON 输出。

```ts
interface PluginWebPageInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  label: string
  title: string
  path: string
  url: string
  roles: Role[]
}

interface PluginCliCommandInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  name: string
  summary: string
  usage: string
}
```

注册错误码：422 `plugin.extension_invalid`（无效的 owner、贡献、id 或路径，或外部插件调用
`registerHostRoute`）、409 `plugin.extension_conflict`（同一插件内重复的页面 id、CLI 命令名或
API 路由方法+路径形状，或内置插件间重复的宿主路由方法+路径形状；参数名不影响路由冲突
判定）以及 409
`plugin.extension_id_conflict`（派生出的插件 id 已被另一个活动插件或内置插件
占用）。插件 id 由包名派生：取最后一段，去掉开头的 `eps-plugin-` 或 `plugin-`，
非字母数字字符转为 `-`，再转小写（`@acme/eps-plugin-warehouse` → `warehouse`）。
安装或启用时，插件管理器把激活失败报告为 422 `plugin.activation_failed`，
并带上原始消息。

限制与安全：

- 插件页面 id 与 CLI 命令名匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`。路由路径为相对
  路径，以 `/` 开头，只允许字面量段与 `:param` 名称（`[A-Za-z0-9_]+`），不允许
  `*`、`?`、`#` 或反斜杠。路由与命令 capability 默认为 `read`，可选 `read`、
  `run`、`edit` 或 `admin`。
- JSON 请求体使用宿主 10 MiB 上限。
- 插件 Web 页面是同源资源，加载在 iframe 中
  （`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`，
  不发送 referrer）。宿主绝不在自己的文档中执行插件 JavaScript，但 iframe 以
  当前登录用户的会话运行，可在宿主的 capability 与 CSRF 校验下调用
  `/api/ext/api/<pluginId>/*`。只应安装受信任的插件；见
  [SECURITY.md](../SECURITY.zh-CN.md)。

## 代码资产

资产根目录（`EPS_ASSETS_DIR`，默认 `<EPS_DATA_DIR>/assets`）包含按用户隔离的个人目录
`users/<userId>/`。代码资产 API 只在当前已认证调用者的个人目录（按需创建）内解析路径，
执行时使用执行用户的个人目录。逻辑路径保持相对路径（`jobs/x.py`、`scripts/y.py`、
`files/z.py`）；`users/<id>/` 前缀仅内部使用，绝不出现在节点配置或 API 响应/路径中。
`general.code`（模块中的入口函数）与 `general.script`（脚本文件）节点接受 `language`
（`python`、`javascript`、`typescript`，默认 `python`）和可选 `runtime`，在个人作用域内
解析 `module_path`/`path`：测试运行/重试使用发起用户；正式运行与重试（手动、调度器、
webhook、retry-failed）使用最新已发布修订的发布者（`created_by`），与触发者无关；钩子使用
同一运行身份。可选 `NodeExecutionContext.userAssets` 选择该作用域；`general.code`/
`general.script` 通过 `ctx.userAssets ?? ctx.assets` 解析，若提供了 `userAssets` 但文件缺失
或作用域不可用，绝不回退到共享/旧资产。若发布者已被删除或没有有效用户身份，作用域不可用：
resolve/read/write/delete 抛出 403 `asset_owner_unavailable`，列表为空，运行安全失败。测试
运行看不到其他用户的文件。其他节点（例如以相对 `cwd` 运行的 `general.command`）以及旧版
`ctx.assets` 使用者仍使用 `EPS_ASSETS_DIR` 下的共享旧根目录，保持不变；个人隔离适用于
code/script 节点与代码资产 API，而不是所有资产消费者。资产服务与 `/api/assets/code` 端点
属于内置 assets 插件；`/api/runtime-environments` 属于 catalog。

启动时在管理员种子创建之后，会把基础根目录下的旧文件一次性复制到符合条件现有用户的个人
根目录：当前角色为 `admin` 或 `editor` 的用户，以及用户名出现在
`job_revisions.created_by` 中的现有用户。复制仅涉及文件系统（无数据库迁移）：基础根目录下
所有普通安全文件都会保留相对路径复制，但排除顶层 `users/`、标记文件
`.legacy-assets-migrated-v1` 与残留的 `.eps-asset-write-*.tmp` 临时文件；符号链接、非普通
文件、不安全/不可读条目跳过；目标已存在的文件绝不覆盖。即使部分复制失败，尝试后仍会写入
标记文件，后续启动不会重复复制或复活已删除的副本。旧文件保留在磁盘上，但个人 API 绝不从
基础根目录提供文件；启动时记录汇总日志。这一旧文件复制步骤本身不新增数据库迁移（migration v4 用于作业资源，migration v5 用于作业负责人与授权）。

### 在线代码编辑

所有已认证角色（`viewer`、`operator`、`editor`、`admin`）都具有 `read` 权限，只能创建/
读取/列出/更新/删除自己的代码资产；匿名请求返回 401。跨用户访问只在调用者自己的作用域内
解析，返回 404/无数据（或冲突），不泄漏也不修改其他用户的文件，管理员也不例外，不存在
管理员绕过。Cookie 认证的 PUT/DELETE 需要 `x-csrf-token`；Bearer 写请求免 CSRF；GET 无需
CSRF。浏览器编辑器使用以下端点（均属于内置 `assets` 插件并受其 `api:assets` 组件门控：
`api:assets` 停用或 `assets` 插件停用时对所有调用者返回 404 `not_found`）：

在 `general.code` 与 `general.script` 的 Web 节点属性面板中，原始 `module_path` / `path` 输入
被隐藏，替换为「代码文件 / 脚本文件」区：展示当前文件名与逻辑路径（或空态），并为可编辑
作业的用户提供 **上传文件**、**选择已有文件**、**在线编辑** 以及指向 `/files` 的
**管理我的文件** 链接；作业编辑器中的只读角色只看到当前文件/空态，不显示操作按钮或原始
路径输入。底层节点配置仍保存 `module_path`（`general.code`）或 `path`（`general.script`），
API、CLI 与 Agent Schema 不变。`general.code` 需要入口函数且只运行该函数；
`general.script` 运行整个文件，没有函数名。

- `GET /api/assets/code?path=<relative-path>` → 200
  `{path, content, sha256, bytes}`，读取调用者个人作用域内的文件。缺少或非字符串 `path`
  query 返回 400 `invalid_request`；文件须为不含 NUL 的 UTF-8 文本、不超过 512 KiB
  （524288 字节），扩展名为 `.py`、`.js`、`.mjs`、`.cjs`、`.ts`、`.mts` 或 `.cts` 之一。
  缺失文件返回 404 `asset_not_found`；不支持的扩展名返回 422 `asset_unsupported_type`；
  二进制或非法 UTF-8 返回 422 `asset_not_text`；超大文件返回 413 `asset_too_large`；
  非法路径或符号链接/非普通目标返回 400 `invalid_asset_path`。
- `GET /api/assets/code/files`（GET 无需 CSRF）→ 200
  `{items: [{path, bytes, modifiedAt}]}`，仅返回调用者自己的个人作用域，四种已认证角色均可
  调用（匿名 401）。递归扫描该个人根目录，只返回受支持的代码扩展名（大小写不敏感：
  `.py`、`.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts`），路径为相对 POSIX 路径，按路径
  Unicode 码点升序；`bytes` 为磁盘大小，`modifiedAt` 为 ISO 时间戳，不返回 `content` 或
  `sha256`。跳过符号链接（文件或目录）、非普通文件、不安全路径与不可读条目；限制为
  `maxFiles = 2000`、`maxDepth = 12` 段路径；个人根目录为空时返回 `{items: []}`。响应
  仍是全部个人文件元数据的扁平递归列表（不含目录条目）；目录分组与目录浏览仅是 Web 页面行为。
- `PUT /api/assets/code`，请求体 `{path, content, expectedSha256}` → 200
  `{path, sha256, bytes, created}`，写入调用者个人作用域。`path`/`content` 缺失或非字符串、
  缺少 `expectedSha256` 或该值非法返回 400 `invalid_request`。`path` 遵循安全逻辑路径规则
  （禁止绝对路径、盘符前缀、`~`、反斜杠、NUL、空/`.`/`..` 段或符号链接穿越；拒绝各段中的
  Windows 保留名与尾随点/空格；路径不超过 240 字符、单段不超过 255 字节）；非法路径或
  符号链接/非普通目标返回 400 `invalid_asset_path`；不支持的扩展名返回 422
  `asset_unsupported_type`。`content` 为 UTF-8 文本（允许为空），不超过 512 KiB 且不含 NUL
  （413 `asset_too_large`、422 `asset_not_text`）。缺失的父目录在不跟随符号链接的前提下创建；
  写入是原子的。`expectedSha256: null` 创建新文件，若已存在则返回 409 `asset_conflict`；
  64 位小写十六进制值只有在与当前文件 SHA-256 一致时才覆盖，文件缺失或哈希不同同样返回 409
  `asset_conflict`。客户端必须先重新读取再覆盖；服务端绝不强制覆盖。
- `DELETE /api/assets/code?path=<relative-path>` → 204，无响应体。删除调用者个人作用域内
  受支持的普通代码资产。缺少或非字符串 `path` query 返回 400 `invalid_request`；非法路径、
  符号链接穿越或非普通目标返回 400 `invalid_asset_path`；不支持的扩展名返回 422
  `asset_unsupported_type`；文件缺失返回 404 `asset_not_found`。跨用户路径只在调用者自己的
  作用域内解析并返回 404（绝不删除其他用户的文件，管理员也不能）。Cookie 认证的 DELETE
  需要 CSRF。

每次成功 PUT 都会记录 `asset.write` 审计事件，包含 `path`、`sha256`、`bytes` 与 `created`；
每次成功 DELETE 都会记录 `asset.delete` 审计事件（target 为逻辑路径，details 为
`{path}`）。失败操作不审计；代码内容绝不进入审计记录或日志。节点执行在运行时读取资产文件，
因此保存修改作用于后续运行（包括已发布版本）；正在执行的运行继续使用已加载内容。

Web 节点属性面板上传本地文件复用现有 `PUT /api/assets/code`（没有独立上传端点），写入
用户自己的个人作用域。浏览器接受与节点语言匹配的 `.py`、`.js`、`.mjs`、`.cjs`、`.ts`、
`.mts` 与 `.cts`（不自动转换语言），要求无 NUL 的有效 UTF-8 文本且不超过 512 KiB，目标路径
为 `general.code` 的 `jobs/<basename>` 或 `general.script` 的 `scripts/<basename>`，
`<basename>` 须满足资产路径规则。若已存在，UI 用 `GET /api/assets/code` 读取现有 SHA-256，
弹出破坏性覆盖确认（说明同用户的其他作业使用该文件也会读到新内容）；默认焦点在取消，
Esc/取消不做任何修改，确认后以 `expectedSha256` 为当前摘要覆盖。成功上传把路径写入节点配置
（`module_path` 或 `path`），仅路径变化时标记草稿为 dirty；失败显示面向用户的原因。选择
已有文件弹窗调用 `GET /api/assets/code/files`，只列出用户自己的文件，支持加载/错误/重试/
空态/搜索并按当前语言过滤兼容扩展名；选中后回填配置路径。节点在线编辑器继续使用
`GET/PUT /api/assets/code` 与 SHA-256 冲突保护：节点模式下弹窗只填写文件名（按 `jobs/` 或
`scripts/` 解析），改名后需重新打开/创建，丢弃未保存修改前确认；保存立即作用于后续运行
（包括已发布作业）。

**文件管理** 页面（`/files`，导航顺序 35，所有已认证角色）属于内置 `assets` 插件，通过
`web:files` 组件提供（该组件 requires `api:assets`，并受 `web:files` 组件门控）；停用 assets
插件、`web:files` 或 `api:assets` 会隐藏 `nav-files`，且 `/files` 按其他内置页规则回退。
页面只列出当前用户自己的文件，并按用户逻辑路径自动推导的目录树浏览（例如 `jobs/a.py`、
`jobs/sub/b.js`、`scripts/c.ts`、`files/x.py`）：根目录只显示顶层目录以及无 `/` 的根级
文件；进入目录后只显示该目录的直接子目录与直接文件，支持最多 12 段路径的嵌套，不递归平铺
深层文件。目录优先于文件；目录按名称升序，文件按文件名升序。目录行显示文件夹图标、名称
按钮、带尾部 `/` 的完整目录路径、类型「文件夹」、递归 `N 个文件` 与子树最近修改时间，
可通过目录名按钮或「进入」动作打开。目录行 testid 为 `files-folder-row-{slug}`（带
`data-dir={dirPath}`）、主按钮 `files-folder-{slug}`（`aria-label="进入目录 <dirPath>"`）
与动作 `files-open-{slug}`，其中 slug 为 `codeAssetSlug(dirPath)`。面包屑
`files-breadcrumb`（aria-label「文件目录」）包含根 `files-breadcrumb-root` 与各级累积路径
`files-breadcrumb-{slug}`，当前段带 `aria-current="page"`，祖先与根可点击返回；非根空目录
下也保持可用。工具栏搜索（占位符「搜索当前目录」）只过滤当前目录的直接子目录（名称/路径
包含查询）与直接文件（文件名/路径包含查询），大小写不敏感；根目录搜索绝不显示深层文件，
切换目录会清空查询，无匹配时显示 `files-no-results` 与「没有找到匹配的文件或目录」。
`files-summary` 显示 `当前目录：X 个文件夹，Y 个文件 · 仅你自己可见`（直接子目录/直接文件
计数）；`files-upload-hint` 显示「上传的文件保存在 files/ 目录。」。加载、错误/重试、根目录
空态（`files-empty`/`files-empty-upload`）与文件行/编辑/删除 testid 及列（文件名/路径、
语言、大小、修改时间、操作）不变；非根空目录显示
`files-dir-empty`/`files-dir-empty-upload`，面包屑仍可见。`viewer` 与 `operator` 在内的所有
角色都可在此管理自己的文件：**上传文件** 接受所有受支持代码扩展名（不按节点语言限制）并
保存到 `files/<basename>`，适用相同的 basename、≤512 KiB、有效 UTF-8/无 NUL 与同名覆盖确认
规则（读取现有 SHA-256；默认取消，Esc/取消不修改）；上传或覆盖确认成功后，无论当前在哪个
目录，都会进入 `files` 目录并清空搜索（上传始终保存到 `files/<basename>`），而上传失败、
覆盖取消、编辑保存与删除保持当前目录。工具栏刷新保持当前目录；整页重载回到根目录（状态为
组件本地状态，不与 URL 同步）。删除目录最后一项后留在该虚拟当前目录并显示
`files-dir-empty`，面包屑仍可返回祖先/根。**在线编辑** 打开固定路径编辑器（完整路径只读，
不能修改文件名/路径，语言按扩展名推断，保留冲突保护与未保存修改确认）；**删除** 必须经过
破坏性确认，提示使用该文件的作业（包括已发布作业）下次运行可能失败而历史运行不受影响，
默认焦点在取消，Esc/取消不产生修改，确认后调用
`DELETE /api/assets/code?path=<relative-path>` 并刷新列表。所有权隔离作用于 API 与运行时；
它不是针对受信任插件/服务端代码的沙箱。`GET /api/assets/code/files` 仍返回全部个人文件
元数据的扁平递归列表；目录分组与目录浏览仅是 Web 页面行为。

### 运行环境

`GET /api/runtime-environments`（任何已认证用户，read 能力）返回代码/脚本节点表单可用的运行环境命令：

```json
{
  "python": [{ "label": "默认 Python（python3）", "value": "", "command": "python3", "isDefault": true }],
  "node": [{ "label": "默认 Node.js（v24.24.0）", "value": "", "command": "/usr/bin/node", "isDefault": true }]
}
```

默认选项的 `value: ""`；节点中 `runtime` 留空即使用服务端默认（Python 使用 `EPS_PYTHON` 或平台 Python 命令；JavaScript/TypeScript 使用 `EPS_NODE` 或 `process.execPath`）。额外选项来自可选环境变量 `EPS_RUNTIME_ENVS`，它是一个把标签映射到命令的 JSON 对象：`{"python": {"生产环境": "/opt/app/venv/bin/python"}, "node": {"Node 20": "/usr/local/bin/node20"}}`。格式错误的 JSON 或无效条目会被忽略。选中的选项会将其命令字符串存入节点的 `runtime` 字段。使用 `general.script` 且带 `python` 配置字段的旧版作业在导入时会映射为 `runtime`，省略 `language` 时默认为 `python`。`runtime` 作为单个可执行文件（名称或路径）启动；不解析额外参数，且该值在 API 层不是白名单。

## 安全说明与 v1 明确边界

- **出站 HTTP 按设计不受限。** `general.http_request` 与插件可以访问回环地址、私网与元数据端点，因为私有集成需要如此。只有受信任的 editor 才能编写此类节点；请在受控网络中运行本服务。v1 不提供 SSRF 允许/拒绝列表。`general.http_request` 支持通过 `ctx.secrets` 解析的 `auth`，并用 `max_response_bytes` 限制响应体（默认 10,000,000 字节，最大 500,000,000）；超限响应会中止读取而不是继续缓冲。插件安装本身仅限于规范的 GitHub HTTPS URL（或 admin 提供的本地 bundle）。
- **秘密引用。** `secret://name`、`secret:name` 与裸 `name` 都解析到同一个逻辑键。解析顺序为内存覆盖（`ctx.secrets.set`）> 按注册顺序的已注册 `SecretProvider` > 环境变量 `EPS_SECRET_<NORMALIZED_NAME>`（大写，连续的非字母数字字符转为 `_`）；抛错的 provider 被跳过，后续 provider/环境变量仍可解析。值绝不会被持久化。节点的 `output` 与错误消息不会自动脱敏；节点日志会擦除解析后的 `secretRef` 字符串，读取面/审计按[作业变量](#作业变量)的说明掩码。不得把输出、日志或错误消息视作秘密存储。
- **插件扩展。** 插件可以通过 `web/` 目录提供同源 Web 页面，以当前登录用户的会话加载在 iframe 中，并可注册扩展 API 路由（`/api/ext/api/<pluginId>/*`）、CLI 命令、设置分区与 slots。内置插件还可以通过 `ctx.extensions.registerHostRoute` 注册完整宿主路由（`/api/*` 与公共 `/webhook/*`）；宿主强制认证、声明的 capability 或 `public` 访问，以及 Cookie 认证写请求的 CSRF 校验，并且只对活动插件提供资源、执行严格的路径与符号链接检查。插件 Web 页面、slots 与编译进控制台的内置页面都与其服务端代码处于同一信任级别；插件设置分区与带页面的 slot 是嵌入同一沙箱 iframe 的插件 Web 页面，遵循相同的信任规则。`GET /api/ext/slots` 列出 slot（匿名 401，所有已认证角色 `read`）；带页面的 slot 在 owner 非活动、引用页面/组件缺失或停用，或页面/槽位 `roles` 白名单排除调用者时隐藏（空数组=所有已认证角色；admin 不绕过）；owner 清理、停用或卸载、引用页面注销或 disposer 运行时会移除 slot。`GET /api/ext/settings` 向每个已认证角色（匿名 401）暴露活动插件中由启用 Web 页面组件承载的设置分区元数据；只应安装受信任的插件。
- **作业资源。** 作业资源路由遵循作业 `read`/`edit` 权限而非个人文件所有权；admin 绕过负责人/授权检查，但作业资源仍只能经由作业路由访问（不能经个人资产 API）。已发布快照读取只读；`general.file_write` 拒绝 `job://`（`job_resource_read_only`），正式运行在引用快照缺失时绝不回退到当前草稿（`job_resource_missing`）。路径穿越、符号链接逃逸、文件/目录冲突、配额（2,000 文件、512 KiB/文件、32 MiB/作业、12 段、240 字符）与不安全文件名均失败关闭；审计记录/日志只含路径、哈希与数量，绝不含内容。归档/恢复后的作业停用且不恢复 webhook token；覆盖已有 code 的恢复被拒绝。
- **插件目录可见性。** `GET /api/plugins` 对每个已认证角色可读，返回内容包含 `source`、`error`、权限、节点元数据以及 `components`（id、label 与状态）。不要把密钥或敏感配置写入插件元数据、组件 label、设置分区 title/description 或错误文本；只在受控部署中安装受信任的插件。
- **插件组件门控。** 组件启停是仅 admin 可用的可用性控制（`POST /api/plugins/components/*`，有审计并持久化到 `plugin_component_state`），不是安全边界：插件代码保持加载，其他组件继续运行。停用节点组件时若被任何已发布修订或 `pending`/`running` 运行引用会被 `plugin.component_in_use` 阻止；停用被依赖的组件或插件会被 `plugin.component_required_by` / `plugin.required_by` 阻止；这些检查只保护引用，不会终止已有运行。
- **Webhooks。** Token 具有至少 256 位熵，以哈希形式存储，在 v1 中既不限流也不幂等；请在前面放置反向代理做限流，不要盲目重放重复触发。429 响应用于被节流的登录尝试以及未来任何 webhook 限流器。旧的导入 token 即使更短也会为切流兼容而保留；preview 会发出 `legacy_webhook_token_weak` 警告，操作员必须在暴露该作业前轮换它们。只有 v1 签发或轮换的 token 才保证 256 位熵。
- **反向代理。** 仅当请求经由受信任的反向代理到达时才设置 `EPS_TRUST_PROXY=1`（或 Fastify 接受的受信任代理 CIDR/列表），以便登录节流与审计记录使用真实的客户端 IP。成功登录会清除该用户与来源 IP 的失败计数桶。
- **作业变量敏感值。** `secretRef` 变量通过 `ctx.secrets`（内存覆盖 > 已注册 `SecretProvider` > `EPS_SECRET_*`）解析真实凭据；`runs.params_json` 只保存 `secret://<ref>` 标记，草稿、修订与 YAML 不含密钥值。明文默认值/覆盖会被拒绝，读取面/日志/`run.start` 审计/批量运行响应把值掩码为 `'***'`；节点 `output` 不会自动脱敏，普通非敏感 `defaultParams` 仍为明文。详见[作业变量](#作业变量)。
- **子进程节点** 以服务账号与服务器环境运行。资产根目录与工作目录检查用于防止配置导致的意外路径逃逸；它们不是操作系统沙箱。

## 旧版兼容性

旧的 FastAPI 响应形状不是 v1 的契约。兼容性被有意限制在迁移作业与保留触发 URL 所需的范围：

| 旧版接口面 | v1 处置方式 |
|---|---|
| 旧版 YAML 导出（`jobs:[{schema_version,job,graph}]`） | 由导入 preview/apply 端点接受；snake_case 映射为 camelCase，节点 code 与 `nodeKey` 名称保持不变 |
| `POST /api/hooks/:token` 与 `POST /webhook/:token` | 保留（相同 token 语义；token 以哈希存储） |
| `POST /api/transfer/import/preview` / `apply` | 保留；`{yaml}` 原样接受，另支持 `{yaml, resources}`、`{bundle}` 或直接 `eps-job-bundle` 对象加可选 `code`；`apply:false` 按 preview 处理 |
| `POST /api/transfer/export`、作业 diff/params/duplicate/lock、代码资产编辑器、WebSocket `/ws/events`、`/api/agent-guide`、`/llms.txt`、`/api/system/settings` | 不属于 v1；请清点所有调用方，并在切流前迁移到 CLI/REST 契约 |
| Cookie/CSRF 头名称、snake_case 字段与 FastAPI 错误形状 | 已变更；客户端必须使用本契约 |

公开仓库不包含迁移范围之外的内容：内部调用方的确切清单、业务作业名、私有代码资产与生产切流证据维护在私有运维仓库中。公开验收基于合成的旧版夹具与通用节点；生产切流需要单独审批。
