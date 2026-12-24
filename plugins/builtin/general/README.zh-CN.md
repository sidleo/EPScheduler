# @epscheduler/plugin-general

[English](README.md) | 简体中文

EPScheduler 通用节点包（Cordis 插件）。注入 `nodes` 服务，在 `apply(ctx)` 中通过 `ctx.effect(() => ctx.nodes.register(definition))` 注册 13 个节点；卸载插件 fiber 时全部注销。不 import `cordis` 运行时，`@epscheduler/sdk` 仅类型引用。

- 包名：`@epscheduler/plugin-general`，版本 `1.2.2`
- 清单：`engines.epscheduler: ">=1.0.0 <2"`、`epscheduler.apiVersion: 1`、`permissions: ["subprocess","network"]`（仅安装披露标签，不是沙箱）
- 静态节点目录（与运行时注册完全一致）：

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `general.noop` | 空操作 | false | 动态（`outputsFromConfig`） |
| `general.condition` | 条件判断 | false | `_branch`, `_value` |
| `general.glue` | 字段映射 | false | 动态（`outputsFromConfig`） |
| `general.http_request` | HTTP 请求 | true | `status`, `body`, `json`, `url`, `elapsed_ms`, `request_id`, `log_id` |
| `general.code` | 代码 | true | `rows_affected`, `_result`（+ `output_keys` 声明） |
| `general.script` | 脚本 | true | `returncode`, `stdout`, `stderr`, `json` |
| `general.command` | 命令 | true | `returncode`, `stdout`, `stderr`, `success`, `elapsed_ms`（`parse_stdout_json` 开启时加 `json`） |
| `general.file_list` | 列出文件 | false | `files`, `count` |
| `general.file_read` | 读取文件 | false | 动态（`content`/`json`/`rows`, `columns`, `rowcount`, `size`, `path`） |
| `general.file_write` | 写入文件 | true | `path`, `bytes_written`, `format`, `appended` |
| `general.rows_transform` | 表格行变换 | false | `rows`, `columns`, `rowcount` |
| `general.job_call` | 调用作业 | true | `job_code`, `run_seq`, `status`, `outputs` |
| `general.foreach` | 遍历调用作业 | true | `job_code`, `count`, `results` |

每个节点定义都带 `plugin: { name: "@epscheduler/plugin-general", version: "1.2.2" }`，供修订的 provider pin 使用；`configSchema` 顶层均为 `type: "object"` 且 `additionalProperties: false`。13 个节点 schema 共提供 99 处运行时 `x-help`（97 个定义处，code/script 共享的 language/runtime 提示在每个字段处各计一次）。

## 语言与运行环境

`general.code`（代码）与 `general.script`（脚本）都支持在节点配置里选择语言与运行环境：

- `language`：`python`（默认）、`javascript`、`typescript`，不可写时按 `python` 兼容旧配置；schema 带 `x-enum-labels`（`{python:'Python',javascript:'JavaScript',typescript:'TypeScript'}`）供 UI 显示。
- `runtime`：字符串，默认空，schema 带 `x-widget: 'runtime-environment'`；留空使用该语言的默认运行环境，可选择管理员配置的运行环境（如 Python 虚拟环境或指定 Node.js）。
  - Python：`config.runtime || EPS_PYTHON || (win32 ? 'python' : 'python3')`
  - JavaScript/TypeScript：`config.runtime || EPS_NODE || process.execPath`
  - 自定义 runtime 必须是**单个可执行文件（命令名或完整路径，不支持附加参数）**（例如 `"python3 -u"` 会被整体当作可执行文件而 spawn ENOENT）；无法启动时会报「运行环境启动失败」。
- 扩展名必须与 `language` 匹配：

| language | code `module_path` / script `path` 允许扩展名 | 执行方式 |
|---|---|---|
| `python` | `.py` | Python 解释器：入口函数 `fn(params)` / `python -u <script> ...args` |
| `javascript` | `.js`、`.mjs`、`.cjs` | Node.js ESM：动态 `import` 模块入口 / `<Node.js> <script> ...args` |
| `typescript` | `.ts`、`.mts`、`.cts` | Node.js >= 24 的 `--experimental-transform-types` 直接运行（支持 enum/namespace 等类型转换）；`.cts` 按 Node 规则是 CommonJS，ESM 语法请用 `.ts`/`.mts` |

限制与约定：

- TypeScript 走 Node.js 24 的类型转换，不支持 `tsconfig` path alias 与 JSX；模块/脚本需为 Node.js 可直接导入运行的 ESM/模块（JS 也需可被 Node.js 导入运行）。`.cts`/`.cjs` 按 Node.js 规则按 CommonJS 处理（写 ESM `export` 会报语法错误），ESM 请使用 `.ts`/`.mts`/`.mjs`/`.js`。
- 未来新增语言时：扩展 `language` 的 enum（及各语言的 `x-enum-labels`）、扩展扩展名表、补充该语言的命令与语法检查分支即可；JavaScript/TypeScript 共用 Node.js runtime。不要把语言专用执行塞进 `general.command`（它保持通用命令执行）。
- 旧 YAML 中 `general.script` 的 `python` 字段已从节点 schema 移除（新配置写旧字段会因 `additionalProperties: false` 校验失败），旧 YAML 的 `python → runtime` 映射由 core 导入层负责。

## 测试通道语义

- 纯计算节点（`noop` / `condition` / `glue` / `rows_transform` / `file_list` / `file_read`）：测试通道正常执行并返回真实结果。
- 副作用节点（`http_request` / `code` / `script` / `command` / `file_write` / `job_call` / `foreach`）：运行器在 `mode === "test"` 时不调用 `execute`，而是调用 `dryRun(config, ctx)`；`dryRun` 返回 `ok: false` 判节点失败。各节点测试通道行为：
  - `general.http_request.test_method` 默认 `SKIP`（只返回预览，不发请求）；`GET`/`HEAD` 时测试通道**真实探测**该地址；其他值校验报错。
  - `general.code.test_mode` 默认 `skip`（只返回预览，不执行用户代码）；显式 `execute` 时测试通道执行所选语言的入口函数；`check` 只导入模块并确认入口为可调用函数，不调用入口（注意 `import` 会执行模块顶层代码，可能产生副作用，**不是纯语法检查**）。
  - `general.script.test_mode` 默认 `syntax_check`（只做所选语言的语法检查，不执行脚本）；`skip` 只返回预览；`run` 测试通道真实运行所选语言的脚本，`returncode != 0` 时 `ok: false`。
  - `general.command.test_mode` 默认 `skip`（只返回预览）；`run` 测试通道真实执行，`success: false` 时 `ok: false`。
  - `general.file_write` 测试通道只校验配置、格式、列、分隔符与内容并返回预览，不读写文件；与正式运行共用 `prepareWrite` 校验路径。
  - `general.job_call.test_mode` 与 `general.foreach.test_mode` 默认 `skip`（只校验并预览，不调用子作业）；`run` 以测试模式调用子作业。

## 节点配置（兼容旧版字段）

所有字段均可写 `${...}` 模板（`selector`/`key` 是变量路径除外），由运行器在调用节点前插值。

### general.noop

字段：`message`（string）、`sleep_seconds`（number ≥ 0，默认 0）、`output`（任意 JSON）。

- 先把 `message` 写入日志（非空时），再可取消地等待 `sleep_seconds` 秒。
- `output` 为 JSON 对象（且非空）时，节点输出就是该对象，输出字段动态取它的键；否则输出 `{ value: output }`（省略时 `value` 为 `message`，空消息为 `null`）。
- 例：`{ "message": "hi", "sleep_seconds": 1, "output": { "a": 1 } }` → 输出 `{ "a": 1 }`；下游引用 `${n.a}` 或 `${n.data.a}`。

### general.condition

同时兼容两种旧配置形状（顶层 `additionalProperties: false`，不能混用）：

**形状一：`key` / `rules` / `default_branch`（输出 `_branch`、`_value`）**

- 字段：`key`（必填，string）、`rules`（必填，数组）、`default_branch`（string | null，可选）。

- `key` 是在运行时变量 scope 上按点路径取值（支持数组下标），如 `params.env`、`run.seq`、`A._result.status`、`A.data.items.0.id`。
- 规则项：`{ op?, value?, branch }`，按顺序匹配，命中第一条即停止。`op` 默认 `eq`：
  - `eq` / `ne`：宽松等值（数字与字符串按 str 比较；对象/数组结构比较）。
  - `in`：`value` 必须是数组；`contains`：字符串包含或数组包含。
  - `gt` / `gte` / `lt` / `lte`：按数值比较，`value` 必须是数字。
  - `regex`：`value` 为合法正则字符串，对 key 值做 search。
  - `truthy` / `falsy`。
- 输出**仅** `_branch` 与 `_value`：`_branch` 为命中规则的 `branch`（可为空串或 null），全部未命中时为 `default_branch`（为空则 null）；`_value` 是 key 在 scope 中取到的实际值（未定义时为 null）。
- 边条件直接写分支名（如 `notify`）时，运行器读取源节点输出的 `_branch` 做严格相等匹配。
- 校验：无规则且无默认分支 → warning；重复 branch、`in` 的 `value` 非数组、大小比较的 `value` 非数字、regex 非法、未知 op → error。

```json
{
  "key": "params.env",
  "rules": [
    { "op": "eq", "value": "prod", "branch": "prod" },
    { "op": "ne", "value": "dev", "branch": "other" }
  ],
  "default_branch": "fallback"
}
```

**形状二：`selector` / `compare` / `value` / `branches` / `defaultBranch` / `defaultOutput`（输出顶层 `branch`）**

- `selector` 是变量路径；`compare` 默认 `eq`；`value` 为顶层比较值。
- `branches` 每项 `{ name?, branch?, selector?, compare?, value?, output? }`（未写的 `selector`/`compare`/`value` 回退到顶层；`branch` 是 `name` 的别名）。
- 按顺序匹配，命中第一条：顶层 `branch` 与 `_branch` 为分支名（如 `skip-notify`）；`output` 为对象时其字段展开到输出顶层，同时 `data`/`value` 等于 `output`（未提供时为 null）。
- 全部未命中：`branch`/`_branch` 为 `defaultBranch`（为空则 null）；`defaultOutput` 按同样规则展开为输出、`data`/`value`。
- 示例：

```json
{
  "selector": "params.notify_mode",
  "compare": "eq",
  "value": "off",
  "branches": [
    { "name": "skip-notify", "selector": "params.notify_mode", "compare": "eq", "value": "off", "output": { "decision": "skip" } }
  ],
  "defaultBranch": "notify",
  "defaultOutput": { "decision": "notify" }
}
```

`outputsFromConfig`：形状一返回 `["_branch","_value"]`，形状二返回 `["branch","_branch","data","value"]`。

### general.glue

字段（均可选）：`rename`、`extract`、`template`、`cast`、`keep_only`。

输入是运行时扁平 scope（`input.variables`：包含 `params` 与上游节点命名空间及内置变量）。处理顺序与语义：

1. 以原 scope 的浅拷贝作为输出。
2. `rename: { 新键: 旧键 }`：取当前输出（或 scope）中旧键的值写入新键（旧键仍保留）。
3. `extract: { 输出键: 点路径 }`：从 scope 按点路径取值（`params.x`、`A._result.rows`、`A.data.items.0.name`）；**原 scope 已存在同名键时保留 scope 的值**；路径不存在时输出 null。
4. `cast: { 输出键: int|float|str|bool|json }`：`int` 截断取整、`float`、`str`、`bool`（"true/1/yes/y/是/on" 为真，"false/0/no/n/否/off/空串" 为假，其他字符串直接报错）、`json`（字符串解析为 JSON）；null/undefined 的 int/float 保持 null，失败抛错。
5. `template: { 输出键: 模板 }`：用 scope 渲染 `${...}` 模板（如 `"${params.env}-${A._result.id}"`），非字符串原样写入。
6. `keep_only: [键...]`：按白名单过滤输出。

节点输出就是整理后的对象本身（不包 `data/value`）；无任何变换时返回合并后的 scope。`outputsFromConfig` 在配置 `keep_only` 时返回白名单键，否则返回显式声明的输出键（运行时还包含原 scope 字段）。

```json
{
  "rename": { "envName": "env" },
  "extract": { "rows": "A._result.rows", "missing": "A.nope" },
  "cast": { "count": "int", "flag": "bool" },
  "template": { "label": "${params.env}-${A._result.id}" },
  "keep_only": ["envName", "rows", "label"]
}
```

### general.http_request

字段：`method`、`url`（必填）、`headers`、`auth`、`query`、`body`、`raw_body`、`timeout_seconds`（默认 30）、`max_response_bytes`（默认 10,000,000，最大 500,000,000）、`expect_status`、`parse_json`（默认 true）、`test_method`（默认 `SKIP`）。

- 输出总是包含：`status`、`body`（响应文本）、`json`（`parse_json` 开启且 JSON.parse 成功时的值，否则 null）、`url`（最终 URL）、`elapsed_ms`、`request_id`、`log_id`（trace id 取不到为空串 `""`；优先取响应头 `x-request-id`/`request-id`、`x-log-id`/`log-id`，其次响应 JSON 的 `request_id`/`requestId`、`log_id`/`logId`）。
- `auth` 从 `ctx.secrets` 引用凭据，不把 token 明文写进 `headers`：`bearer` 需 `secret`（默认前缀 `Bearer `）；`basic` 需 `username_secret` 与 `password_secret`；`header` 需 `secret`（`header_name` 默认 `X-API-Key`）；`query` 需 `secret`（`query_name` 默认 `api_key`）；`prefix` 可选。日志、预览与 `output.url` 会把 query 认证参数、常见敏感 query 参数脱敏为 `***` 并移除 URL userinfo；密钥缺失会明确失败。
- 重定向手动逐跳跟随，最多 10 跳，只允许 http/https。跨源重定向剥离 `Authorization`、`Cookie`、自定义认证头及 token/secret/api_key/password 等敏感请求头与敏感查询参数；301/302/303 按标准把 POST（及非 HEAD 的 303）改为 GET，307/308 保留方法与请求体。
- `body` 为字符串或 `raw_body: true` 时按原文发送；否则对象按 JSON 序列化并自动补 `content-type: application/json`。`raw_body` 为字符串时直接作为原始请求体（即使同时提供 `body` 也以 `raw_body` 为准）。GET/HEAD 携带 body 报错。
- `query` 对象追加到 URL；数组展开为重复参数，对象序列化为 JSON 字符串。
- `timeout_seconds` 默认 30；0 表示不额外计时（只受运行器节点超时/取消信号约束）。超时、取消、网络错误抛错。
- `max_response_bytes` 默认 10,000,000（10MB），可设 1–500,000,000；`Content-Length` 超限或流式读取累计超限会立即中止响应并抛出清晰错误，错误信息不包含 URL、响应内容或密钥。
- `expect_status` 支持整数、整数数组，或字符串（`"404"`、`"200-299"`、`"2xx"`、`"200,404"`）。**未配置时不拒绝非 2xx**，照常返回输出；配置后不匹配抛错。
- 测试通道：`test_method` 默认 `SKIP` 返回预览（不发送请求）；`GET`/`HEAD` 时真实探测（不带 body、不按 `expect_status` 拒绝、返回真实 outputs）；其他值校验报错。预览中的敏感请求头与敏感查询参数显示 `***`，URL userinfo 移除；日志只记录方法/脱敏 URL/状态码/耗时。

在 Web 属性面板中，原始 `module_path` / `path` 输入被隐藏；「代码文件 / 脚本文件」区显示当前文件（或空态），并为编辑者/管理员提供 **上传文件**、**选择已有文件** 与 **在线编辑**，只读角色只看到当前文件/空态且没有操作按钮。上传须匹配节点语言扩展名（Python `.py`；JavaScript `.js`、`.mjs`、`.cjs`；TypeScript `.ts`、`.mts`、`.cts`）、为无 NUL 的有效 UTF-8 文本且不超过 512 KiB，分别保存到登录用户的个人资源目录下 `jobs/<basename>`（代码）或 `scripts/<basename>`（脚本）；同名上传需明确覆盖确认。文件选择使用 `GET /api/assets/code/files`；在线编辑保留 SHA-256 冲突保护。底层节点配置仍保存逻辑 `module_path`/`path`，因此 API 与 CLI Schema 不变，路径始终是逻辑相对路径（不是宿主机绝对路径）。文件为**按用户隔离的个人资源**：`general.code` / `general.script` 在运行期按执行身份通过 `ctx.userAssets ?? ctx.assets` 解析——测试运行与测试重试使用发起者（initiator）的个人资源，真实运行与重试（含定时/webhook 触发）使用已发布修订的发布者（publisher）的个人资源，钩子使用同一运行身份。只要宿主提供 `ctx.userAssets`，就只使用该个人资源服务：个人文件缺失或服务不可用（例如发布者身份已删除，会抛出 `asset_owner_unavailable`）会直接失败，不会回退到旧的共享资产根（仅在宿主未提供 `userAssets` 时使用 `ctx.assets`）。`general.command` 等其他节点的 `cwd` 目前仍沿用旧的 `ctx.assets` 共享根。文件在运行时读取，保存后立即作用于后续运行（包括已发布作业）。代码节点需要入口函数且只运行该函数；脚本节点运行整个文件，没有函数名。

### general.code（代码）

按 `language` 执行当前执行用户个人资源目录中模块的入口函数。字段：`language`（默认 `python`）、`runtime`（默认空）、`module_path`、`entry`（必填）、`params`（object）、`output_keys`（string[]）、`pass_context`（默认 true）、`timeout_seconds`（默认 0）、`test_mode`（默认 `skip`）。

- `module_path`：执行用户个人资源目录内模块的逻辑安全相对路径（如 `jobs/etl.py`），运行期经 `(ctx.userAssets ?? ctx.assets).resolve` 解析（测试运行用发起者的个人资源；真实运行用修订发布者的个人资源；提供 `userAssets` 时以个人资源服务为准——个人文件缺失会直接失败，绝不回退旧的全局资产根）。Web 隐藏该路径字段，通过个人文件管理器/上传/选择维护文件；API/CLI 仍使用逻辑相对路径。扩展名必须与 `language` 匹配（见上表）；`entry`：入口名，支持导出名或点号属性路径（`main`、`Task.run`、`default`）。
- Python 入口：`fn(params)`，同时兼容零参 `fn()` 与 `fn(**params)`；返回 awaitable 自动 await。
- JavaScript/TypeScript 入口：模块（ESM 动态 `import`，file URL）导出的函数；命名空间没有该导出时尝试 `default` 导出对象上的属性；调用 `fn(params)`，返回 Promise 自动 await。模块需可被 Node.js 加载（`.cts`/`.cjs` 为 CommonJS，ESM 导出请用 `.ts`/`.mts`/`.mjs`/`.js`）；TS 通过 Node.js >= 24 的 `--experimental-transform-types` 运行，不支持 tsconfig path alias 与 JSX。
- `pass_context` 默认 true：把扁平变量 scope（params、上游节点命名空间、内置变量）合并进函数 `params`；false 时只传 `config.params`（仍注入 `_eps`）。`config.params` 最后合并并覆盖同名键。始终注入 `params._eps = { job_code, run_seq, node_key, attempt, channel }`（`channel` 为 `test`/`real`）。
- 返回：`None`/`undefined`/`null` → `{}`；对象（Python dict / JS plain object）→ 整份输出；其他值 → `{ "_result": value }`。真实运行额外附带 `duration_ms`。
- JS/TS 输出无法序列化为 JSON（循环引用、BigInt 等）会给出可读错误并令节点失败；模块/入口解析失败、入口非函数、执行异常都会带上语言、入口与 stderr 摘要。
- `output_keys` 只用于校验期的产出声明（`outputsFromConfig` 返回 `rows_affected`、`_result` + 这些键），不裁剪实际返回输出。
- `timeout_seconds > 0` 作为节点级超时并抛错；取消信号终止进程树；非零退出/入口异常抛错（带语言与 stderr 摘要）。
- `test_mode`：`skip`（默认，只返回预览，不执行用户代码）、`execute`（显式开启时测试通道执行入口函数）、`check`（只导入模块并确认入口为可调用函数，不调用）。真实运行不受该字段影响。dryRun 预览包含 `language`、解析后的 `runtime` 命令、`module_path`、`entry` 等。

### general.script（脚本）

按 `language` 运行当前执行用户个人资源目录中的脚本。字段：`language`（默认 `python`）、`runtime`（默认空）、`path`（必填）、`args`（string[]）、`pass_params_env`（默认 false）、`params_env_keys`（string[]）、`timeout_seconds`（默认 0）、`parse_stdout_json`（默认 false）、`test_mode`（默认 `syntax_check`）。旧版 `python` 字段已移除（写旧字段会校验失败；旧 YAML 由 core 导入映射为 `runtime`）。

- `path` 必须是执行用户个人资源目录内脚本的逻辑安全相对路径（如 `scripts/job.py`；禁止绝对路径/`..`/反斜杠），运行期经 `(ctx.userAssets ?? ctx.assets).resolve` 解析（测试运行用发起者的个人资源；真实运行用修订发布者的个人资源；提供 `userAssets` 时以个人资源服务为准——个人文件缺失会直接失败，绝不回退旧的全局资产根）。Web 隐藏该路径字段，通过个人文件管理器/上传/选择维护文件；API/CLI 仍使用逻辑相对路径。扩展名必须与 `language` 匹配（见上表）。
- 实际命令：Python `<python> -u <资产绝对路径> ...args`；JavaScript `<Node.js> <资产绝对路径> ...args`；TypeScript `<Node.js> --experimental-transform-types <资产绝对路径> ...args`（需 Node.js >= 24，支持 enum/namespace 等类型转换；不支持 tsconfig path alias 与 JSX，脚本需为 Node.js 可运行的模块）。通过 `ctx.process.run` 在子进程中运行，不阻塞事件循环；超时/取消终止进程树并抛错。
- `pass_params_env` 默认 false：不注入业务参数环境变量；仍注入 `EPS_JOB_CODE`、`EPS_RUN_SEQ`、`EPS_NODE_KEY`、`EPS_CHANNEL`（`test`/`real`）。显式设为 true 时按 `params_env_keys` 白名单注入（留空为兼容旧行为注入全部合法键，非法标识符与 null/undefined 值静默跳过）：取 `{ ...upstream, ...params }` 中合法键名，写入 `EPS_PARAM_<大写>`（对象 JSON 序列化）；白名单键必须是合法环境变量标识符（字母或下划线开头，仅字母/数字/下划线），声明的键不存在、值为 null/undefined 或大写折叠后重名都会明确报错（非法标识符即使 `pass_params_env=false` 也会在校验与运行时失败）。
- `parse_stdout_json` 默认 false；开启后取 stdout **最后一个非空行**解析，仅当结果为 JSON 对象（Python dict / JS plain object）时写入 `json`，否则 null。
- 输出 `{ returncode, stdout, stderr, json }`。真实运行中脚本非零退出码抛错（带语言与 stderr 摘要）；测试 `run` 时非零退出码返回 `ok: false`。
- 测试通道：`syntax_check` 不执行用户代码——Python 用 `ast.parse`；JavaScript 用 `<runtime> --check <script>`；TypeScript 先用宿主 Node 24 的 `stripTypeScriptTypes(source, { mode: "transform" })` 生成临时 `.mjs`，再 `<runtime> --check <临时文件>`（临时目录用完即清理）。`skip` 只返回预览；`run` 真实运行脚本，`returncode != 0` 时返回 `ok: false`。dryRun 预览包含 `language`、解析后的 `runtime` 命令、`path`、`args`、`test_mode` 等。

### general.command

通用命令执行节点（与语言无关，不解释脚本语言；Python/JavaScript/TypeScript 代码或脚本请使用上方的 `general.code` / `general.script`）。

字段：`command`（必填，string 或 string[]）、`shell`（默认 false）、`allow_shell_injection`（默认 false）、`cwd`、`env`、`timeout_seconds`（默认 600）、`parse_stdout_json`（默认 false）、`test_mode`（默认 `skip`）。

- `shell=false`：数组即 argv；字符串按 shlex 规则拆分（引号、反斜杠转义）。`shell=true`：字符串整条交给平台 shell；数组按平台规则转义后拼接。
- `allow_shell_injection=false` 且 `shell=true` 且 `command` 为字符串时，包含 `;`、`&`、`|`、`$`、反引号、括号、重定向等危险字符会报错；设为 true 放行。
- `cwd` 为空用默认；填写时必须在资产根目录（`EPS_ASSETS_DIR`）内（相对路径禁止 `..`/反斜杠，绝对路径经 realpath 校验不能逃出资产根）。
- `env` 为字符串键值对；自动注入 `EPS_JOB_CODE`、`EPS_RUN_SEQ`、`EPS_NODE_KEY`、`EPS_CHANNEL`。
- 输出 `{ returncode, stdout, stderr, success, elapsed_ms }`；`parse_stdout_json` 开启时取 stdout 最后一个非空行解析为 JSON 对象写入 `json`（失败为 null）并加入产出声明。
- **真实运行非零退出码不抛错**，照常返回 `returncode` 与 `success: false`；仅 spawn 失败、超时、取消抛错（超时默认 600s）。
- 测试通道：`skip` 只返回预览；`run` 真实执行，`success: false` 时返回 `ok: false`。

## 最小 JobDraft 示例

```json
{
  "name": "general nodes smoke",
  "description": "",
  "group": "",
  "tags": [],
  "owner": "admin",
  "schedule": { "kind": "manual", "timezone": "Asia/Shanghai" },
  "concurrency": { "policy": "allow", "queueLimit": 1, "maxParallelNodes": 2 },
  "defaultParams": { "env": "prod" },
  "retryNum": 0,
  "nodeTimeoutSeconds": 60,
  "runTimeoutSeconds": 300,
  "graph": {
    "nodes": [
      { "nodeKey": "start", "typeCode": "general.noop", "config": { "message": "hello", "output": { "a": 1 } } },
      {
        "nodeKey": "route",
        "typeCode": "general.condition",
        "config": {
          "key": "params.env",
          "rules": [{ "op": "eq", "value": "prod", "branch": "prod" }],
          "default_branch": "other"
        }
      },
      {
        "nodeKey": "final",
        "typeCode": "general.glue",
        "config": {
          "extract": { "a": "start.a", "branch": "route._branch" },
          "template": { "label": "${params.env}-${route._branch}" },
          "keep_only": ["a", "branch", "label"]
        }
      }
    ],
    "edges": [
      { "fromNodeKey": "start", "toNodeKey": "route" },
      { "fromNodeKey": "route", "toNodeKey": "final", "condition": "prod" }
    ],
    "hooks": []
  }
}
```

## 构建与测试

```bash
pnpm --filter @epscheduler/plugin-general typecheck
pnpm --filter @epscheduler/plugin-general test
pnpm --filter @epscheduler/plugin-general build
```

测试使用 `@epscheduler/plugin-tooling` 的 `createPluginTestHost` 以及真实 Cordis `Context`（验证 `inject: ['nodes']`、`ctx.effect` 注册与 fiber 卸载注销）；`general.code` / `general.script` 用真实 `ProcessService` 分别调用本机 Python 解释器、Node.js（JS 与 TS `--experimental-transform-types`）执行，覆盖三语言真实运行、语法检查/检查模式、runtime 覆盖、超时、取消与失败路径。

> `general.code` 不静态读取 Python 模块顶层的 `OUTPUTS` 常量（`output_keys` 未提供时输出声明为 `rows_affected`/`_result`）；如旧模块依赖该静态声明，请在 `output_keys` 中显式列出或在迁移时补齐。

## 新增通用节点

文件节点均优先使用 `ctx.userAssets`；个人资源不可用时安全失败，不回退旧的共享资产根。

### general.file_list

列出个人资源目录中的文件与子目录。字段：`dir`（安全相对目录，默认根目录）、`recursive`（默认 false）、`max_entries`（1–10000，默认 1000）。执行前校验路径；不跟随符号链接；结果按路径排序，达到上限截断并写日志。输出 `{ files: [{ path, name, type: "file"|"dir", size, mtime }], count }`。

### general.file_read

用安全相对 `path` 读取个人文件，真实路径越界会拒绝。文本按严格 UTF-8 解码：含 NUL 字节的疑似二进制文件或含无效 UTF-8 字节的文件会带路径明确报错，不会静默替换为乱码。字段：`path`（必填）、`format`（默认 `text`，可选 `json`、`csv`、`jsonl`）、`csv_delimiter`（单字符且不能是引号/换行/NUL）、`max_bytes`（默认 5,000,000，最大 50,000,000）。输出：text `{ content, size, path }`；json `{ json, size, path }`（忽略 UTF-8 BOM）；csv `{ rows, columns, rowcount, size, path }`（首行非空唯一表头；拒绝未引号字段中的引号，保留带引号的单列空值并跳过空行）；jsonl `{ rows, rowcount, size, path }`（每个非空行须为 JSON 对象，错误指出原始物理行号）。

### general.file_write

写 text/json/csv/jsonl 到个人资源目录。字段：`path`、`content`（必填）、`format`（默认 text）、`columns`（唯一 CSV 列顺序）、`csv_delimiter`、`append`（默认 false）、`overwrite`（默认 true）。任何 mkdir 前逐级拒绝符号链接父目录/文件父路径；不允许覆盖符号链接或目录。覆盖写用同目录临时文件 + rename，失败时 unlink 清理临时文件。CSV 追加不重复写表头并校验已有表头一致；JSONL 追加校验已有对象行并在缺少换行时补齐；JSON 不支持追加。输出 `{ path, bytes_written, format, appended }`。

### general.rows_transform

对 `rows: list[dict]`（数组或 JSON 字符串）做变换并输出 `{ rows, columns, rowcount }`；结果为空时仍保留推导出的 `columns`。固定顺序：`filter` → `select` → `rename` → `cast` → `sort` → `dedupe_by` → `limit`。`filter` 支持 `eq/ne/gt/gte/lt/lte/contains/not_empty/in`（`in` 必须为数组）；缺列、未知 op、非法 value 形状在过滤前报错。`cast` 支持 `string|number|boolean|date`；date 支持 `YYYY-MM-DD`、`YYYY-MM-DD HH:mm[:ss[.SSS]]`、`T` 分隔以及 `Z`/`±HH:mm` 偏移（无时区按 `timezone`，默认 `EPS_TIMEZONE` 或 `Asia/Shanghai`），严格校验日历日期与夏令时跳过时间；数字时间戳 `≥1e12` 按毫秒、`1e6–1e12` 按秒（仅 1970–9999 年），否则直接报错。`limit: 0` 返回空结果但保留 `columns`。

### general.job_call 与 general.foreach

`general.job_call` 同步调用子作业：`job_code`、可选 `params`（与子作业默认值合并，运行参数覆盖默认值）、`timeout_seconds`（默认 300；0 使用默认）与 `test_mode`（默认 `skip` / `run`）；输出 `{ job_code, run_seq, status, outputs }`。`general.foreach` 对 `items` 逐项顺序调用 `job_code`，把公共 `params`、当前项（`item_param`，默认 `item`）和下标（`index_param`，默认 `index`，从 0 开始）合并传给子作业；支持 `max_items`（默认 100，最大 1000）、`timeout_seconds` 与 `test_mode`；输出 `{ job_code, count, results: [{ index, job_code, run_seq, status, outputs }] }`。两者依赖运行时 `subjobs` 能力，阻止循环调用（`subjob_cycle`）与超过 8 层嵌套（`subjob_depth_exceeded`），超时/父取消会停止子作业，任一项失败/取消即停止。

## 安全默认值与凭据

- `general.code` 的测试通道默认 `test_mode=skip`（只预览）；需要执行入口请显式设置 `test_mode=execute`，`check` 仅导入检查入口（模块顶层代码仍会执行）。
- `general.script` 的 `pass_params_env` 默认 `false`；显式设为 `true` 时可用 `params_env_keys` 白名单注入 `EPS_PARAM_*`，声明键必须是合法环境变量标识符且值非 null/undefined；声明的键不存在、声明值为 null/undefined 或大小写折叠重名都会报错。
- `general.http_request` 支持 `auth`（`bearer`/`basic`/`header`/`query`），密钥通过 `ctx.secrets` 引用，不写明文 token；query 认证参数、敏感 query 参数与 URL userinfo 在日志/预览/输出 URL 中脱敏，跨源重定向剥离自定义认证头与 `Authorization`/`Cookie` 头。
- `general.glue` 的显示名为「字段映射」，不承担多分支 join；表格行变换请用 `general.rows_transform`。
