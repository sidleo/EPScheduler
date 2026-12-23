import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, isPlainObject } from './util.js'

function requireSubjobs(ctx: any) {
  if (!ctx?.subjobs || typeof ctx.subjobs.call !== 'function') throw new Error('当前运行时未提供子作业能力（subjobs）；请升级并重建 EPScheduler 服务端')
  return ctx.subjobs
}

function parseParams(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) throw new Error('params 必须是对象')
  return { ...raw }
}

export interface JobCallOutput {
  job_code: string
  run_seq: number
  status: string
  outputs: Record<string, unknown>
}

/** Map the core SDK's camelCase SubjobCallResult to this node's documented snake_case output contract. */
function toJobCallOutput(result: any): JobCallOutput {
  if (!isPlainObject(result)) throw new Error('子作业调用返回了无效结果')
  const jobCode = typeof result.jobCode === 'string' ? result.jobCode : typeof result.job_code === 'string' ? result.job_code : ''
  const runSeq = typeof result.runSeq === 'number' ? result.runSeq : typeof result.run_seq === 'number' ? result.run_seq : 0
  const status = typeof result.status === 'string' ? result.status : 'success'
  const outputs = isPlainObject(result.outputs) ? result.outputs : {}
  return { job_code: jobCode, run_seq: runSeq, status, outputs }
}

export const jobCallNode: NodeDefinition<any, any> = {
  code: 'general.job_call', category: CATEGORY, displayName: '调用作业', description: '同步调用另一个作业（子流程/子作业），传 params 并等待完成后返回其节点输出；支持循环调用与嵌套深度保护；测试通道默认只预览',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: true,
  outputs: ['job_code', 'run_seq', 'status', 'outputs'],
  configSchema: {
    type: 'object', additionalProperties: false, title: '调用作业配置', required: ['job_code'],
    properties: {
      job_code: { type: 'string', minLength: 1, title: '目标作业', description: '被调用作业的 code；正式运行调用其最新已发布修订，测试通道（test_mode=run）调用其当前草稿的测试运行', 'x-help': '要调用的作业 code；正式运行使用其最新已发布修订。', placeholder: 'common_report' },
      params: { type: 'object', default: {}, title: '传给子作业的参数', description: '对象；会与子作业 defaultParams 合并后传给子作业，最终结果通过 outputs 返回', 'x-help': '传给子作业的参数对象；可用 ${...} 模板。' },
      timeout_seconds: { type: 'number', minimum: 0, maximum: 7200, default: 300, title: '等待超时（秒）', description: '等待子作业完成的最长秒数（默认 300，0 表示使用默认 300）；超时会停止子作业并报错', 'x-help': '等待子作业完成的最长秒数，默认 300；超时会停止子作业。' },
      test_mode: { type: 'string', enum: ['skip', 'run'], default: 'skip', title: '测试通道行为', description: 'skip（默认）测试通道只预览不调用；run 测试通道以测试模式调用子作业（不会触发正式运行）', 'x-help': '测试通道：skip 只预览；run 用测试模式真实调用子作业。' },
    },
  },
  docs: ['## 调用作业（general.job_call）', '', '同步调用另一个作业，传 `params` 并等待完成。正式运行调用子作业的最新已发布修订（要求草稿已发布且与修订一致）；测试通道 `test_mode=run` 时以测试模式调用子作业当前草稿，`test_mode=skip`（默认）只预览。', '', '- 输出 `{ job_code, run_seq, status: "success", outputs }`；`outputs` 是子作业各节点输出按 `nodeKey` 的映射，下游可用 `${节点key.data.outputs.子节点key.字段}` 引用（或先经 `general.glue` 提取）。', '- `params` 与子作业 defaultParams 合并（运行参数覆盖默认值）；`timeout_seconds` 默认 300，超时会停止子作业并抛错；父节点取消会取消子作业。', '- 运行时阻止循环调用（A→B→A 报 `subjob_cycle`）与超过 8 层的嵌套（`subjob_depth_exceeded`）；子作业失败/取消会抛错并带出子作业编号与错误。', '- `sideEffects=true`：测试通道默认只预览；需试跑子流程时设置 `test_mode=run`。', '- 依赖核心 Runner 提供的 `subjobs` 能力；旧服务端未提供时节点会报清晰错误。'].join('\n'),
  validate(config: any) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-job-call-config', message, nodeKey: 'general.job_call', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    if (typeof config.job_code !== 'string' || config.job_code.trim() === '') push('job_code 必须是非空字符串', 'job_code')
    if (config.params !== undefined && !isPlainObject(config.params)) push('params 必须是对象', 'params')
    if (config.timeout_seconds !== undefined && (typeof config.timeout_seconds !== 'number' || !Number.isFinite(config.timeout_seconds) || config.timeout_seconds < 0 || config.timeout_seconds > 7200)) push('timeout_seconds 必须是 0–7200 的数字', 'timeout_seconds')
    if (config.test_mode !== undefined && !['skip', 'run'].includes(config.test_mode)) push('test_mode 只支持 skip 或 run', 'test_mode')
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const jobCode = String(config.job_code ?? '').trim()
    if (jobCode === '') return { ok: false, message: 'job_code 不能为空' }
    if (config.test_mode !== 'run') {
      const preview = { dryRun: true, skipped: true, job_code: jobCode, params: parseParams(config.params) }
      return { ok: true, preview, output: preview, logs: [`[dryRun] 测试通道跳过调用子作业 ${jobCode}（test_mode=skip）`] }
    }
    try {
      const result = await requireSubjobs(ctx).call({ jobCode, params: parseParams(config.params), timeoutSeconds: config.timeout_seconds })
      const output = toJobCallOutput(result)
      return { ok: true, output, preview: output, logs: [`[dryRun] 测试模式调用子作业 ${jobCode}：runSeq=${output.run_seq}`] }
    } catch (error) { return { ok: false, message: errorMessage(error) } }
  },
  async execute(input, ctx) {
    const config = input.config ?? {}
    const jobCode = String(config.job_code ?? '').trim()
    if (jobCode === '') throw new Error('general.job_call 需要非空的 job_code')
    const params = parseParams(config.params)
    const result = await requireSubjobs(ctx).call({ jobCode, params, timeoutSeconds: config.timeout_seconds })
    const output = toJobCallOutput(result)
    ctx.logger.info(`调用子作业 ${jobCode} 成功：runSeq=${output.run_seq}，输出 ${Object.keys(output.outputs).length} 个节点`)
    return output
  },
}

function parseItems(raw: unknown): unknown[] {
  let value = raw
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') throw new Error('items 不能为空；请用模板引用上游数组，例如 ${query.data.rows}')
    try { value = JSON.parse(text) } catch { throw new Error('items 需要是数组：请用模板引用上游数组（如 ${query.data.rows}）或传入 JSON 数组') }
  }
  if (!Array.isArray(value)) throw new Error('items 必须是数组，例如 ${query.data.rows}')
  return value
}

export const foreachNode: NodeDefinition<any, any> = {
  code: 'general.foreach', category: CATEGORY, displayName: '遍历调用作业', description: '按 items 数组逐项同步调用同一个作业，把当前项与下标注入 params 并收集每项结果；顺序执行，失败即停止；测试通道默认只预览',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: true,
  outputs: ['job_code', 'count', 'results'],
  configSchema: {
    type: 'object', additionalProperties: false, title: '遍历调用作业配置', required: ['items', 'job_code'],
    properties: {
      items: { type: ['string', 'array'], format: 'textarea', title: '遍历数组', description: '数组模板（如 ${query.data.rows}）或 JSON 数组；每一行/每个元素调用一次子作业', 'x-help': '要遍历的数组模板，如 ${query.data.rows}；每项调用一次子作业。', placeholder: '${query.data.rows}' },
      job_code: { type: 'string', minLength: 1, title: '子作业 code', description: '每一项调用该作业；正式运行使用最新已发布修订，测试通道 test_mode=run 使用草稿测试运行', 'x-help': '每一项调用的作业 code；正式运行用最新已发布修订。', placeholder: 'process_one_item' },
      params: { type: 'object', default: {}, title: '公共参数', description: '每项都会合并公共参数，再注入当前项（item_param）和下标（index_param）', 'x-help': '每项共用的参数对象；可用模板。' },
      item_param: { type: 'string', default: 'item', title: '当前项参数名', description: '当前元素写入子作业 params 的键名，默认 item', 'x-help': '当前元素存放在子作业 params 的键名，默认 item。' },
      index_param: { type: 'string', default: 'index', title: '下标参数名', description: '当前元素下标（从 0 开始）写入子作业 params 的键名，默认 index', 'x-help': '当前下标存放在子作业 params 的键名，默认 index。' },
      max_items: { type: 'integer', minimum: 1, maximum: 1000, default: 100, title: '最多遍历项数', description: 'items 数量超过此值时拒绝执行（1–1000，默认 100）', 'x-help': '最多允许遍历多少项，默认 100；超过直接报错。' },
      timeout_seconds: { type: 'number', minimum: 0, maximum: 7200, default: 300, title: '每项等待超时（秒）', description: '每个子作业的等待超时（默认 300；0 使用默认 300）；超时停止当前子作业并报错', 'x-help': '每个子作业的等待超时秒数，默认 300。' },
      test_mode: { type: 'string', enum: ['skip', 'run'], default: 'skip', title: '测试通道行为', description: 'skip（默认）只预览不调用；run 以测试模式依次真实调用每个子作业', 'x-help': '测试通道：skip 只预览；run 依次用测试模式调用子作业。' },
    },
  },
  docs: ['## 遍历调用作业（general.foreach）', '', '按 `items` 数组逐项同步调用子作业；每项把公共 `params`、当前元素（键为 `item_param`，默认 `item`）和下标（键为 `index_param`，默认 `index`，从 0 开始）合并为该子作业参数。', '', '- 输出 `{ job_code, count, results: [{ index, job_code, run_seq, status: "success", outputs }] }`；`outputs` 为子作业按节点 key 的输出映射。', '- 顺序执行，任一项失败/取消/超时即停止并抛出带 index 的错误；runtime 阻止循环调用与超过 8 层嵌套。', '- `items` 支持数组模板或 JSON 数组；数量超过 `max_items`（默认 100，最大 1000）时在调用第一个子作业前报错。', '- `sideEffects=true`：测试通道默认 `test_mode=skip` 只校验数组/数量并返回前 20 项预览，不调用子作业；`test_mode=run` 时以测试模式逐项真实调用。', '- 正式运行调用每个子作业的最新已发布修订（要求已发布且修订不脏）；依赖核心 Runner 的 `subjobs` 能力。'].join('\n'),
  validate(config: any) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-foreach-config', message, nodeKey: 'general.foreach', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    const items = config.items
    if (typeof items === 'string') { if (items.trim() === '') push('items 不能为空', 'items') }
    else if (!Array.isArray(items)) push('items 必须是数组或数组模板字符串', 'items')
    if (typeof config.job_code !== 'string' || config.job_code.trim() === '') push('job_code 必须是非空字符串', 'job_code')
    if (config.params !== undefined && !isPlainObject(config.params)) push('params 必须是对象', 'params')
    const itemParam = config.item_param ?? 'item'
    const indexParam = config.index_param ?? 'index'
    if (typeof itemParam !== 'string' || itemParam.trim() === '') push('item_param 必须是非空字符串', 'item_param')
    if (typeof indexParam !== 'string' || indexParam.trim() === '') push('index_param 必须是非空字符串', 'index_param')
    if (itemParam === indexParam) push('item_param 与 index_param 不能相同', 'index_param')
    if (config.max_items !== undefined && (!Number.isInteger(config.max_items) || config.max_items < 1 || config.max_items > 1000)) push('max_items 必须是 1–1000 的整数', 'max_items')
    if (config.timeout_seconds !== undefined && (typeof config.timeout_seconds !== 'number' || !Number.isFinite(config.timeout_seconds) || config.timeout_seconds < 0 || config.timeout_seconds > 7200)) push('timeout_seconds 必须是 0–7200 的数字', 'timeout_seconds')
    if (config.test_mode !== undefined && !['skip', 'run'].includes(config.test_mode)) push('test_mode 只支持 skip 或 run', 'test_mode')
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    let items: unknown[]
    try {
      items = parseItems(config.items)
      const maxItems = typeof config.max_items === 'number' ? config.max_items : 100
      if (items.length > maxItems) throw new Error(`items 数量 ${items.length} 超过 max_items ${maxItems}，已拒绝调用子作业`)
      if (config.test_mode !== 'run') {
        const preview = { dryRun: true, skipped: true, job_code: String(config.job_code ?? '').trim(), count: items.length, sample: items.slice(0, 20) }
        return { ok: true, preview, output: preview, logs: [`[dryRun] 测试通道跳过遍历调用；共 ${items.length} 项，未调用子作业`] }
      }
    } catch (error) { return { ok: false, message: errorMessage(error) } }
    try {
      const result = await runForeach(items, config, ctx)
      return { ok: true, output: result, preview: result, logs: [`[dryRun] 测试模式逐项调用子作业 ${config.job_code}：${items.length} 项全部成功`] }
    } catch (error) { return { ok: false, message: errorMessage(error) } }
  },
  async execute(input, ctx) {
    const config = input.config ?? {}
    const items = parseItems(config.items)
    const maxItems = typeof config.max_items === 'number' ? config.max_items : 100
    if (items.length > maxItems) throw new Error(`items 数量 ${items.length} 超过 max_items ${maxItems}，已拒绝调用子作业`)
    return await runForeach(items, config, ctx)
  },
}

async function runForeach(items: unknown[], config: any, ctx: any) {
  const subjobs = requireSubjobs(ctx)
  const jobCode = String(config.job_code ?? '').trim()
  if (jobCode === '') throw new Error('general.foreach 需要非空的 job_code')
  const baseParams = parseParams(config.params)
  const itemParam = typeof config.item_param === 'string' && config.item_param !== '' ? config.item_param : 'item'
  const indexParam = typeof config.index_param === 'string' && config.index_param !== '' ? config.index_param : 'index'
  if (itemParam === indexParam) throw new Error('item_param 与 index_param 不能相同')
  const results: Array<Record<string, unknown>> = []
  for (let index = 0; index < items.length; index += 1) {
    try {
      const result = await subjobs.call({ jobCode, params: { ...baseParams, [itemParam]: items[index], [indexParam]: index }, timeoutSeconds: config.timeout_seconds })
      const output = toJobCallOutput(result)
      results.push({ index, job_code: output.job_code, run_seq: output.run_seq, status: output.status, outputs: output.outputs })
    } catch (error) {
      throw new Error(`遍历第 ${index} 项调用子作业 ${jobCode} 失败: ${errorMessage(error)}`)
    }
  }
  ctx.logger.info(`遍历调用子作业 ${jobCode} 完成：${results.length} 项`)
  return { job_code: jobCode, count: results.length, results }
}
