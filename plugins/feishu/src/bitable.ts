import type { Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { feishuRequest } from './client.js'
import { errorMessage, isPlainObject } from './util.js'

export interface BitableReadConfig {
  app_token: string
  table_id: string
  field_names?: string[]
  filter_formula?: string
  max_records?: number
  output_key?: string
  output_format?: 'records' | 'table'
}

export interface BitableRecord {
  record_id: string
  fields: Record<string, unknown>
}

export type BitableReadOutput = Record<string, unknown>

const PAGE_SIZE_LIMIT = 500
const RESERVED_OUTPUT_KEYS_RECORDS = ['record_count', 'rows_affected']
const RESERVED_OUTPUT_KEYS_TABLE = ['columns', 'rowcount', ...RESERVED_OUTPUT_KEYS_RECORDS]

export function bitableOutputsFromConfig(config: unknown): string[] {
  const format = isPlainObject(config) && config.output_format === 'table' ? 'table' : 'records'
  const raw = isPlainObject(config) && typeof config.output_key === 'string' && config.output_key.trim() !== ''
    ? config.output_key.trim()
    : (format === 'table' ? 'rows' : 'records')
  if (format === 'table') return [...new Set([raw, 'columns', 'rowcount', 'record_count', `${raw}_count`, 'rows_affected'])]
  return [...new Set([raw, 'record_count', `${raw}_count`, 'rows_affected'])]
}

interface BitableRunContext {
  signal: AbortSignal
  logger: { info(message: string): void }
}

export const bitableReadNode: NodeDefinition<BitableReadConfig, BitableReadOutput> = {
  code: 'feishu.bitable_read',
  category: CATEGORY,
  displayName: '读取飞书多维表格',
  description: '按条件分页读取飞书多维表格记录，支持 field_names、filter_formula、max_records 与自定义 output_key；凭据取环境变量 EPS_FEISHU_APP_ID / EPS_FEISHU_APP_SECRET，测试通道正常执行读取',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: bitableOutputsFromConfig,
  sideEffects: false,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '读取飞书多维表格配置',
    required: ['app_token', 'table_id'],
    properties: {
      app_token: {
        type: 'string',
        minLength: 1,
        title: '多维表格 app_token',
        description: '飞书多维表格的 app_token（bascn 开头）',
        'x-help': '多维表格链接中 bascn 开头的段（/base/ 后）。',
        placeholder: 'bascnxxxxxxxx',
      },
      table_id: {
        type: 'string',
        minLength: 1,
        title: '数据表 table_id',
        description: '多维表格内数据表的 table_id（tbl 开头）',
        'x-help': '数据表链接中 tbl 开头的段（table= 后）。',
        placeholder: 'tblxxxxxxxx',
      },
      field_names: {
        type: 'array',
        items: { type: 'string' },
        default: [],
        title: '字段名列表',
        description: '只读取这些字段名；为空数组时读取全部字段',
        'x-help': '只读取这些列名（逗号分隔）；留空读取全部。',
      },
      filter_formula: {
        type: 'string',
        default: '',
        title: '筛选公式',
        description: '飞书多维表格筛选公式（如 CurrentValue.[状态]="启用"）；为空字符串时不传筛选条件',
        'x-help': '筛选条件（飞书公式），如 CurrentValue.[状态]="进行中"；留空不筛选。',
        placeholder: 'CurrentValue.[状态]="进行中"',
      },
      max_records: {
        type: 'integer',
        minimum: 1,
        maximum: 100000,
        default: 5000,
        title: '最大记录数',
        description: '最多读取的记录条数（1–100000，默认 5000）；达到上限后停止分页',
        'x-help': '最多读取记录数，默认 5000，范围 1–100000；达到上限停止分页。',
      },
      output_key: {
        type: 'string',
        minLength: 1,
        default: 'records',
        title: '记录输出键',
        description: '记录数组在输出中的键名（默认 records；output_format=table 时默认 rows）；不能使用保留键 record_count/rows_affected（table 模式还包括 columns/rowcount）',
        'x-help': '记录数组输出键名；不可用 record_count/rows_affected 等保留键。',
      },
      output_format: {
        type: 'string',
        enum: ['records', 'table'],
        default: 'records',
        title: '输出格式',
        description: 'records：保留 {record_id, fields} 包装（默认）；table：输出 rows 为扁平字段对象数组，并输出 columns 列名并集与 rowcount，可直接作为 feishu.bitable_write 的 rows',
        'x-help': 'records=保留记录包装；table=输出 rows/columns 表格式对象数组。',
      },
    },
  },
  docs: [
    '## 读取飞书多维表格（feishu.bitable_read）',
    '',
    '按条件分页读取飞书多维表格记录。使用 Node.js 内置 `fetch` 直接调用飞书开放平台接口，不依赖第三方 SDK。',
    '',
    '### 凭据（环境变量）',
    '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书自建应用凭据，缺任一时调用报清晰错误。',
    '- `EPS_FEISHU_BASE_URL`：可选，默认 `https://open.feishu.cn`。',
    '- `tenant_access_token` 在进程内按应用缓存（有效期提前 60 秒刷新，最小 1 秒）。',
    '',
    '### 配置',
    '- `app_token`、`table_id`（必填）：多维表格 app_token 与数据表 table_id。',
    '- `field_names`（默认 []）：只读取的字段名列表；为空时不传。',
    '- `filter_formula`（默认 ""）：筛选公式；非空时请求体带 `filter: { conjunction: "and", conditions: [{ formula }] }`。',
    '- `max_records`（默认 5000，1–100000）：最多读取的记录数，达到后停止分页。',
    '- `output_key`（默认 `records`；`output_format=table` 时默认 `rows`）：记录数组在输出中的键名；保留键 `record_count`、`rows_affected`（table 模式另含 `columns`、`rowcount`）不可用。',
    '- `output_format`：`records`（默认，保留 `{record_id, fields}` 包装）或 `table`（输出扁平字段对象数组 `rows`、列名并集 `columns` 与 `rowcount`，可直接交给 `feishu.bitable_write` 的 `rows`）。',
    '',
    '### 请求与分页',
    '- `POST /open-apis/bitable/v1/apps/{app_token}/tables/{table_id}/records/search`。',
    '- query：`page_size`（每页最多 500，取 `min(500, max_records - 已读取条数)`）；后续页带 `page_token`。',
    '- body：`{ field_names? , filter?: { conjunction: "and", conditions: [{ formula }] } }`（为空时不传对应字段）。',
    '- 读取响应 `data.items`、`data.has_more`、`data.page_token`，循环直到达到 `max_records` 或无下一页（`has_more=false` / 无 `page_token` / `page_token` 重复）。',
    '',
    '### 输出',
    '- `output_format=records`：`{ [output_key]: records, record_count, [output_key]_count, rows_affected }`；`records` 元素为 `{ record_id, fields }`，`fields` 为飞书返回的字段对象（保持原始结构）。',
    '- `output_format=table`：`{ [output_key]: rows, columns, rowcount, record_count, [output_key]_count, rows_affected }`；`rows` 为扁平 `fields` 对象数组，`columns` 为各记录字段名按首次出现顺序的并集，`rowcount` 为行数。',
    '- `record_count`、`<output_key>_count`、`rows_affected` 都等于读取到的记录数；v1 不提供 `output_ref`，直接返回最多 `max_records` 条记录。',
    '',
    '### 测试通道',
    '- 纯读取节点（`sideEffects: false`）：测试通道与真实通道都正常执行读取（需要凭据并访问网络），返回相同输出。',
    '',
    '### 错误与限制',
    '- 凭据缺失、网络错误、超时、取消、非 2xx 响应或响应 `code != 0` 都会使节点失败；错误信息包含 API 名、code、msg、log_id，不包含 app secret 或 access token。',
    '- 仅支持读取（不支持写入/更新记录）；筛选仅支持单个 `filter_formula`（AND 单条件）；不解析字段值附件或公式。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-bitable-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    if (typeof config.app_token !== 'string' || config.app_token.trim() === '') push('app_token 必须是非空字符串', 'app_token')
    if (typeof config.table_id !== 'string' || config.table_id.trim() === '') push('table_id 必须是非空字符串', 'table_id')
    const maxRecords = config.max_records ?? 5000
    if (typeof maxRecords !== 'number' || !Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000) {
      push('max_records 必须是 1–100000 的整数', 'max_records')
    }
    if (config.output_format !== undefined && config.output_format !== 'records' && config.output_format !== 'table') {
      push('output_format 只支持 records 或 table', 'output_format')
    }
    if (config.output_key !== undefined && (typeof config.output_key !== 'string' || config.output_key.trim() === '')) {
      push('output_key 必须是非空字符串', 'output_key')
    }
    const format = config.output_format === 'table' ? 'table' : 'records'
    const key = typeof config.output_key === 'string' && config.output_key.trim() !== '' ? config.output_key.trim() : (format === 'table' ? 'rows' : 'records')
    if ((format === 'table' ? RESERVED_OUTPUT_KEYS_TABLE : RESERVED_OUTPUT_KEYS_RECORDS).includes(key)) {
      push(`output_key 不能使用保留键: ${key}`, 'output_key')
    }
    if (config.field_names !== undefined && (!Array.isArray(config.field_names) || config.field_names.some((item) => typeof item !== 'string'))) {
      push('field_names 必须是字符串数组', 'field_names')
    }
    if (config.filter_formula !== undefined && typeof config.filter_formula !== 'string') push('filter_formula 必须是字符串', 'filter_formula')
    return issues
  },
  async execute(input, ctx): Promise<BitableReadOutput> {
    const config = input.config ?? ({} as BitableReadConfig)
    const appToken = typeof config.app_token === 'string' ? config.app_token.trim() : ''
    const tableId = typeof config.table_id === 'string' ? config.table_id.trim() : ''
    if (appToken === '') throw new Error('feishu.bitable_read 需要非空的 app_token')
    if (tableId === '') throw new Error('feishu.bitable_read 需要非空的 table_id')
    const maxRecordsRaw = config.max_records ?? 5000
    if (typeof maxRecordsRaw !== 'number' || !Number.isInteger(maxRecordsRaw) || maxRecordsRaw < 1 || maxRecordsRaw > 100000) {
      throw new Error('feishu.bitable_read 的 max_records 必须是 1–100000 的整数')
    }
    const maxRecords = maxRecordsRaw
    const outputFormat = config.output_format === 'table' ? 'table' : 'records'
    const outputKey = typeof config.output_key === 'string' && config.output_key.trim() !== ''
      ? config.output_key.trim()
      : (outputFormat === 'table' ? 'rows' : 'records')
    if ((outputFormat === 'table' ? RESERVED_OUTPUT_KEYS_TABLE : RESERVED_OUTPUT_KEYS_RECORDS).includes(outputKey)) {
      throw new Error(`feishu.bitable_read 的 output_key 不能使用保留键: ${outputKey}`)
    }
    const fieldNames = Array.isArray(config.field_names) ? config.field_names.filter((item): item is string => typeof item === 'string' && item !== '') : []
    const formula = typeof config.filter_formula === 'string' ? config.filter_formula.trim() : ''
    const body: Record<string, unknown> = {}
    if (fieldNames.length > 0) body.field_names = fieldNames
    if (formula !== '') body.filter = { conjunction: 'and', conditions: [{ formula }] }

    const records: BitableRecord[] = []
    let pageToken: string | undefined
    const seenTokens = new Set<string>()
    for (;;) {
      if (records.length >= maxRecords) break
      const pageSize = Math.min(PAGE_SIZE_LIMIT, maxRecords - records.length)
      const query: Record<string, string | number> = { page_size: pageSize }
      if (pageToken !== undefined && pageToken !== '') query.page_token = pageToken
      const response = await feishuRequest<{ data?: { items?: unknown; has_more?: unknown; page_token?: unknown } }>({
        apiName: '读取多维表格',
        method: 'POST',
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/search`,
        query,
        body,
        signal: ctx.signal,
      })
      const data = isPlainObject(response.data) ? response.data : {}
      const items = Array.isArray(data.items) ? data.items : []
      for (const item of items) {
        if (records.length >= maxRecords) break
        if (!isPlainObject(item)) continue
        const recordId = typeof item.record_id === 'string' ? item.record_id : item.record_id === undefined || item.record_id === null ? '' : String(item.record_id)
        const fields = isPlainObject(item.fields) ? item.fields : {}
        records.push({ record_id: recordId, fields })
      }
      const hasMore = data.has_more === true
      const nextToken = typeof data.page_token === 'string' ? data.page_token : ''
      if (!hasMore || nextToken === '' || nextToken === pageToken || seenTokens.has(nextToken)) break
      seenTokens.add(nextToken)
      pageToken = nextToken
    }
    ctx.logger.info(`读取多维表格 ${appToken}/${tableId}，共 ${records.length} 条记录`)
    const output: BitableReadOutput = {}
    if (outputFormat === 'table') {
      const rows = records.map((record) => record.fields)
      const columns: string[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        for (const key of Object.keys(row)) {
          if (!seen.has(key)) {
            seen.add(key)
            columns.push(key)
          }
        }
      }
      output[outputKey] = rows
      output.columns = columns
      output.rowcount = rows.length
    } else {
      output[outputKey] = records
    }
    output.record_count = records.length
    output[`${outputKey}_count`] = records.length
    output.rows_affected = records.length
    return output
  },
}
