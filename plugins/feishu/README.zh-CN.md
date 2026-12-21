# @epscheduler/plugin-feishu

[English](README.md) | 简体中文

EPScheduler 的通用飞书节点插件。注入 `nodes` 服务，在 `apply(ctx)` 中通过 `ctx.effect(() => ctx.nodes.register(definition))` 注册 3 个节点；卸载插件 fiber 时全部注销。使用 TypeScript 面向 Node.js 24 编写，直接使用内置 `fetch` 调用飞书开放平台接口，零运行时依赖，不依赖任何第三方飞书 SDK、Python 运行时或外部 checkout。

- 包名：`@epscheduler/plugin-feishu`，版本 `1.0.3`，许可证 MIT
- 清单：`engines.epscheduler: ">=1.0.0 <2"`、`epscheduler.apiVersion: 1`、`permissions: ["network","host-environment"]`（仅安装披露标签，不是沙箱）
- 静态节点目录（与运行时注册完全一致）：

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `feishu.message` | 发送飞书消息 | true | `message_id`, `msg_type`, `chat_id` |
| `feishu.sheets` | 飞书电子表格 | true | 按 `op` 不同（见下文） |
| `feishu.bitable_read` | 读取飞书多维表格 | false | `[output_key]`, `record_count`, `[output_key]_count`, `rows_affected` |

每个节点定义都带 `plugin: { name: "@epscheduler/plugin-feishu", version: "1.0.3" }`；每个 `configSchema` 顶层均为 `type: "object"` 且 `additionalProperties: false`。节点配置中不含 `lark_app` 或任何凭据字段。

## 安装、构建与测试

```bash
pnpm --filter @epscheduler/plugin-feishu typecheck
pnpm --filter @epscheduler/plugin-feishu test
pnpm --filter @epscheduler/plugin-feishu build

# 打包离线 bundle（发布目录：eps-plugins.json + tarball）
node packages/plugin-kit/dist/cli.js pack --repo plugins/feishu --out /tmp/eps-feishu-release --release 1.0.3 --clean
node packages/plugin-kit/dist/cli.js index /tmp/eps-feishu-release
```

打包命令需要先构建 `packages/plugin-kit`（`pnpm --filter @epscheduler/plugin-kit build`）。生成的 `/tmp/eps-feishu-release/` 目录包含 `eps-plugins.json` 与 `epscheduler-plugin-feishu-1.0.3.tgz`，可通过离线 bundle 流程安装。

## 环境变量

凭据在执行时从服务器进程环境变量读取，绝不写入作业/节点配置、日志或输出：

| 变量 | 必填 | 说明 |
|---|---|---|
| `EPS_FEISHU_APP_ID` | 是 | 飞书自建应用 App ID |
| `EPS_FEISHU_APP_SECRET` | 是 | 飞书自建应用 App Secret |
| `EPS_FEISHU_BASE_URL` | 否 | 开放平台基地址，默认 `https://open.feishu.cn` |

- 缺少 `EPS_FEISHU_APP_ID` 或 `EPS_FEISHU_APP_SECRET` 时执行会报清晰的「缺少飞书应用凭据」错误。
- `tenant_access_token` 通过 `POST /open-apis/auth/v3/tenant_access_token/internal` 获取，进程内按应用缓存（`baseUrl` + App ID + secret 哈希）；有效期提前 60 秒刷新，最小 1 秒。导出 `clearTokenCache()` 供测试使用。
- 所有 HTTP 请求使用内置 `fetch`，30 秒超时，支持 `ctx.signal` 取消，非 2xx 响应与响应 `code != 0` 都会报错。错误信息包含 API 名、HTTP 状态（如适用）、`code`、`msg` 与 `log_id`，不包含 app secret 或 access token。
- 不需要 `general` 或其他插件。

## 节点

### feishu.message（发送飞书消息）

向指定飞书群聊（按 `chat_id`）发送文本消息或交互卡片。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `chat_id` | string（必填） | — | 群聊 `chat_id`（`oc_...`） |
| `msg_type` | `text` / `interactive` | `text` | 消息类型 |
| `text` | string | `""` | `text` 消息的文本内容，不能为空白 |
| `card` | 对象 / JSON 字符串 | — | `interactive` 消息的交互卡片，不能为空；字符串必须可解析为 JSON 对象 |
| `test_mode` | `skip` / `send` | `skip` | 测试通道行为 |

- 输出：`{ message_id, msg_type, chat_id }`；`message_id` 来自 `data.message_id`。
- 请求：`POST /open-apis/im/v1/messages?receive_id_type=chat_id`，body 为 `{ receive_id, msg_type, content }`；`content` 为 JSON 字符串（文本为 `{"text":"..."}`，交互卡片为卡片 JSON 字符串）。
- 模板配置：`chat_id`、`text`、`card` 字符串可以包含 `${...}` 占位符。校验阶段，`card` 字符串只要包含 `${` 就跳过 JSON 解析校验；运行器插值后，执行时仍要求卡片为非空对象（或可解析为 JSON 对象的字符串），字面非法 JSON 仍会被拒绝。
- 测试通道：`test_mode=skip`（默认）不发起任何网络请求也不读取凭据，返回预览 `{ skipped: true, msg_type, content }`；`test_mode=send` 在测试通道真实发送并返回真实输出（`ok: false` 判节点失败）。
- 错误：凭据缺失、网络错误、超时、取消、非 2xx 响应与 `code != 0` 都会使节点失败。仅支持按群聊发送。

### feishu.sheets（飞书电子表格）

读写飞书电子表格。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `spreadsheet_token` | string（必填） | — | 电子表格 token |
| `sheet_name` | string | `""` | 工作表标题；除 `metainfo` 外必填 |
| `op` | `read` / `replace` / `clear` / `metainfo` | `read` | 操作 |
| `start_row` | number ≥ 1 | `1` | 自动范围的起始行 |
| `last_col` | string | `""` | 自动范围的最后一列字母（`A`、`F`、`AA`...） |
| `end_row` | number ≥ 0 | `0` | 自动范围的结束行；0 表示自动 |
| `range` | string | `""` | 显式 A1 范围（如 `A1:F10`，可带 `Sheet!` 前缀），优先级高于自动范围字段 |
| `values` | 数组或 JSON 字符串 | `[]` | `replace` 的数据：二维数组、对象数组配合 `columns`，或它们的 JSON 字符串 |
| `columns` | string[] | `[]` | 对象数组 `values` 的列顺序 |
| `skip_if_same` | boolean | `true` | `replace`：先比较旧区域，相同则跳过写入 |
| `sync_filter_range` | boolean | `false` | `replace`：写入成功后保留规则并把工作表筛选范围更新到本次写入的结束行列 |
| `min_rows` | number ≥ 0 | `0` | `replace`：数据行数下限（0 表示不限制） |
| `max_rows` | number ≥ 0 | `0` | `replace`：数据行数上限（0 表示不限制）；`min_rows` 不得大于 `max_rows` |

输出按 `op` 不同：

| op | outputs |
|---|---|
| `read` | `rows`, `rowcount`, `sheet_id` |
| `replace` | `changed`, `rows_written`, `rowcount`, `range`, `sheet_id` |
| `clear` | `cleared_range`, `sheet_id` |
| `metainfo` | `sheets`, `sheet_id`, `row_count`, `column_count` |

- **metainfo**：调用 `GET /open-apis/sheets/v2/spreadsheets/{spreadsheet_token}/metainfo`，将每张工作表归一化为 `{ sheet_id, title, row_count, column_count }`（由接口 `sheetId`/`title`/`rowCount`/`columnCount` 映射）。指定 `sheet_name` 时返回该表的 `sheet_id`/`row_count`/`column_count`（找不到则报错）；不指定时按旧行为取第一个工作表（无工作表时 `sheet_id=""`、行列数为 0）。
- **read**：先通过 metainfo 解析工作表，再调用表格 AI 网关 `POST /open-apis/sheet_ai/v2/spreadsheets/{spreadsheet_token}/tools/invoke_read`，body 为 `{ tool_name: "get_cell_ranges", input: JSON.stringify({ excel_id, sheet_name, ranges: [range], cell_limit: 1000000000, max_chars: 50000000 }) }`。解析 `data.output` JSON 的 `ranges[0].cells`，布尔值转 `"1"`/`"0"`、null/undefined 转 `""`（对象单元格 `{ value }` 会解包，空对象转 `""`），去除尾部全空行后返回 `{ rows, rowcount, sheet_id }`。未显式指定 `range` 时自动范围为 `A{start_row}:{last_col}{end_row}`（`end_row=0` 用工作表 `row_count`，`last_col=""` 用工作表 `column_count`）。
- **replace**：通过 `tools/invoke_write` 的 `set_cell_range` 写入，input 为 `{ excel_id, sheet_name, range, cells }`，每个单元格为 `{"value": "字符串"}`、空单元格为 `{}`（不传原始二维数组，也不传 null）。`values` 处理：二维数组按行使用；对象数组必须配合 `columns`（按列顺序取值）；一维原始值数组作为单行；JSON 字符串先解析。所有单元格转字符串：null/undefined → `""`、字符串原样、布尔 → `"true"`/`"false"`、数字 → 字符串、对象/数组 → JSON 字符串；短行按最宽行补 `""`。`min_rows`/`max_rows` 大于 0 时违反会使节点失败。写入区域从 `range` 起点开始（数据必须能放进该范围）或从 `A{start_row}` 开始；使用 `last_col` 时按该列宽补空串。`skip_if_same`（默认开启）先读取旧区域并按字符串比较（忽略尾部空行）：相同则不写入，输出 `{ changed: false, rows_written: 0, rowcount, range, sheet_id }`。使用 `last_col` 时，无论 `end_row` 都按工作表 `row_count` 扫描旧区；如果新数据行下方还有非空旧行，会先用 `clear_cell_range`（`{ clear_type: "contents", excel_id, sheet_name, range }`）清除多余旧行再写入。写入成功返回 `{ changed: true, rows_written: rowcount, rowcount, range, sheet_id }`。`sync_filter_range=true` 时通过 `get_filter_objects` 读取现有筛选（input `{ excel_id, sheet_id }`；`data.output` JSON 形如 `{ sheets: [{ sheet_id, filters: [{ filter_id, details: { rules } }] }] }`，同时兼容其他筛选形状），按 `filter_id == sheet_id` 选取，再用 `manage_filter_object` 更新，input 为 `{ operation: "update", excel_id, sheet_id, filter_id, properties: { range, rules } }`（`rules` 原样保留；若原筛选带范围，则保留其起点并把终点更新到本次写入结束单元格）；工作表没有筛选时跳过更新。
- **clear**：显式 `range` 优先；否则必须提供 `last_col`，范围为 `A{start_row}:{last_col}{end_row}`（`end_row=0` 用工作表 `row_count`）。调用 `clear_cell_range`，input 为 `{ clear_type: "contents", excel_id, sheet_name, range }`，返回 `{ cleared_range, sheet_id }`。
- **测试通道**：`read` 与 `metainfo` 真实执行只读请求（需要凭据）并返回真实输出。`replace` 与 `clear` 只在本地生成预览：不发起网络请求、不读取凭据、不写入。输出包含 `skipped: true`、内层 `preview`（replace 为计划写入的行与范围；clear 为范围设置）以及旧字段（`replace`: `changed=false, rows_written=0, rowcount, range, sheet_id=""`；`clear`: `cleared_range, sheet_id=""`）。`clear` 预览中 `end_row=0` 的自动范围结束于 `start_row`；真实运行时使用工作表 `row_count`。
- **校验**：非 metainfo 操作必须提供 `sheet_name`；`min_rows` 不得大于 `max_rows`；`last_col` 必须是列字母；`range` 必须是合法 A1 范围；`values` 必须是数组或字符串；`columns` 必须是字符串数组。
- **限制**：仅按 `sheet_name` 定位工作表；每次读写为单个连续矩形区域；不处理合并单元格、公式计算与样式。

### feishu.bitable_read（读取飞书多维表格）

按条件分页读取飞书多维表格记录。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `app_token` | string（必填） | — | 多维表格 `app_token`（`bascn...`） |
| `table_id` | string（必填） | — | 数据表 `table_id`（`tbl...`） |
| `field_names` | string[] | `[]` | 只读取这些字段；为空表示全部字段 |
| `filter_formula` | string | `""` | 飞书筛选公式（如 `CurrentValue.[状态]="启用"`）；为空不传筛选 |
| `max_records` | 整数 1–100000 | `5000` | 最多读取的记录数 |
| `output_key` | string | `records` | 记录数组的输出键名 |

- 输出：`{ [output_key]: records, record_count, [output_key]_count, rows_affected }`；`record_count`、`<output_key>_count`、`rows_affected` 都等于读取到的记录数。记录元素为 `{ record_id, fields }`，`fields` 为飞书返回的原始字段对象；v1 没有 `output_ref`，直接返回最多 `max_records` 条记录。
- 请求：`POST /open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/search`；query 包含 `page_size = min(500, max_records - alreadyRead)`，后续页带 `page_token`；body 在非空时包含 `field_names` 与 `filter: { conjunction: "and", conditions: [{ formula }] }`。
- 分页：读取 `data.items`、`data.has_more`、`data.page_token`，循环直到达到 `max_records` 或无下一页（`has_more=false`、无 token 或 token 重复）。
- 测试通道：纯读取节点（`sideEffects: false`），测试通道与真实通道都正常执行读取（需要凭据并访问网络），返回相同输出。
- **限制**：仅支持读取（不支持写入/更新）；筛选只支持单个 `filter_formula`；附件/公式字段值按原样返回。

## 限制

- 需要 Node.js 24+（内置 `fetch`）；无运行时 npm 依赖。
- 仅实现上文列出的飞书 API；其他飞书资源（文档、日历、审批等）不在 v1 范围内。
- 飞书 access token 仅缓存在进程内存中；多实例部署时每个进程各自获取 token。
