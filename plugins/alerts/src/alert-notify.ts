// Keep the Cordis Context augmentation loaded before the SDK module augmentation (TS resolution order).
import type {} from 'cordis'
import type {
  Issue,
  NodeDefinition,
  NodeExecutionContext,
  NodeMode,
  NodeRunInfo,
  NodeRunOutcome,
  NodeRunSource,
} from '@epscheduler/sdk'

export const ALERT_PLUGIN_NAME = '@epscheduler/plugin-alerts'
export const ALERT_PLUGIN_VERSION = '1.0.0'
export const ALERT_NODE_CODE = 'alerts.notify'
export const ALERT_NODE_VERSION = '1.0.0'
export const ALERT_CATEGORY = '告警'
export const ALERT_MAX_CHANNELS = 20
export const ALERT_REQUEST_TIMEOUT_MS = 10_000
export const ALERT_DEFAULT_FEISHU_BASE_URL = 'https://open.feishu.cn'
export const ALERT_EVENT = 'epscheduler.alert'

export type AlertChannelType = 'feishu_group' | 'feishu_user' | 'webhook'

const ALERT_CHANNEL_TYPES: readonly AlertChannelType[] = ['feishu_group', 'feishu_user', 'webhook']
const FEISHU_GROUP_ID = /^oc_[A-Za-z0-9_-]+$/
const FEISHU_OPEN_ID = /^ou_[A-Za-z0-9_-]+$/
const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface AlertChannel {
  type: AlertChannelType
  target: string
}

export interface AlertNotifyConfig {
  channels: AlertChannel[]
}

export interface AlertChannelResult {
  index: number
  type: string
  ok: boolean
  messageId?: string
  status?: number
  error?: string
}

export interface AlertNotifyOutput {
  ok: boolean
  sent: number
  failed: number
  results: AlertChannelResult[]
}

/** Normalized run snapshot used for the fixed alert copy and webhook payload. */
export type AlertRunSnapshot = NodeRunInfo

export interface AlertTextOptions {
  publicWebUrl?: string
}

export interface AlertWebhookPayload {
  schemaVersion: 1
  event: typeof ALERT_EVENT
  text: string
  job: { code: string; name: string }
  run: { seq: number; mode: NodeMode; triggerType: string; url: string | null }
  source: NodeRunSource
  outcome: { status: NodeRunOutcome['status']; failedNodes: NodeRunOutcome['failedNodes'] } | null
}

/** Structural slice of NodeExecutionContext needed by the alert sender (keeps tests lightweight). */
export type AlertRunContext = Pick<
  NodeExecutionContext,
  'jobCode' | 'runSeq' | 'nodeKey' | 'mode' | 'variables' | 'signal' | 'logger'
> & { runInfo?: NodeRunInfo }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validationIssue(code: string, message: string, field: string, nodeKey?: string): Issue {
  return {
    level: 'error',
    code,
    message,
    ...(nodeKey ? { nodeKey } : {}),
    field,
    scope: 'node',
  }
}

/** Validate a Webhook target without ever echoing it in issue messages. */
export function isValidWebhookUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== ''
  } catch {
    return false
  }
}

export function isValidChannelTarget(type: AlertChannelType, target: string): boolean {
  const value = target.trim()
  if (value === '') return false
  if (type === 'feishu_group') return FEISHU_GROUP_ID.test(value)
  if (type === 'feishu_user') return FEISHU_OPEN_ID.test(value) || EMAIL_ADDRESS.test(value)
  return isValidWebhookUrl(value)
}

/**
 * Custom validator for `alerts.notify`: channel array presence and per-type target format.
 * Array length limits (1–20) are enforced by the node config schema.
 */
export function validateAlertNotifyConfig(config: unknown, ctx?: { nodeKey?: string }): Issue[] {
  const issues: Issue[] = []
  const nodeKey = ctx?.nodeKey
  const channels = isRecord(config) ? config.channels : undefined
  if (!Array.isArray(channels) || channels.length === 0) {
    issues.push(validationIssue('alert_channels_required', '至少配置一个告警渠道（channels）', 'config.channels', nodeKey))
    return issues
  }
  channels.forEach((channel, index) => {
    const field = `config.channels[${index}]`
    if (!isRecord(channel)) {
      issues.push(validationIssue('alert_channel_invalid', `渠道[${index}] 必须是对象`, field, nodeKey))
      return
    }
    const type = channel.type
    const typeValid = typeof type === 'string' && (ALERT_CHANNEL_TYPES as readonly string[]).includes(type)
    if (!typeValid) {
      issues.push(
        validationIssue(
          'alert_channel_type_invalid',
          `渠道[${index}] 的 type 必须是 feishu_group、feishu_user 或 webhook`,
          `${field}.type`,
          nodeKey,
        ),
      )
    }
    const rawTarget = channel.target
    if (typeof rawTarget !== 'string' || rawTarget.trim() === '') {
      issues.push(validationIssue('alert_channel_target_required', `渠道[${index}] 的 target 不能为空`, `${field}.target`, nodeKey))
      return
    }
    if (!typeValid) return
    const target = rawTarget.trim()
    if (!isValidChannelTarget(type as AlertChannelType, target)) {
      const message =
        type === 'feishu_group'
          ? `渠道[${index}] 的飞书群聊目标必须是群 chat_id（以 oc_ 开头）`
          : type === 'feishu_user'
            ? `渠道[${index}] 的飞书个人目标必须是邮箱或 open_id（以 ou_ 开头）`
            : `渠道[${index}] 的 Webhook 目标必须是合法的 http(s) 地址`
      issues.push(validationIssue('alert_channel_target_invalid', message, `${field}.target`, nodeKey))
    }
  })
  return issues
}

export function resolveAlertRunSnapshot(ctx: AlertRunContext): AlertRunSnapshot {
  if (ctx.runInfo) {
    const info = ctx.runInfo
    return {
      jobCode: info.jobCode,
      jobName: info.jobName,
      runSeq: info.runSeq,
      mode: info.mode,
      triggerType: info.triggerType,
      source: info.source,
      ...(info.outcome ? { outcome: info.outcome } : {}),
    }
  }
  const variables = isRecord(ctx.variables) ? ctx.variables : {}
  const runVars = isRecord(variables.run) ? variables.run : {}
  const triggerType = typeof runVars.triggerType === 'string' && runVars.triggerType !== '' ? runVars.triggerType : 'unknown'
  return {
    jobCode: ctx.jobCode,
    jobName: ctx.jobCode,
    runSeq: ctx.runSeq,
    mode: ctx.mode,
    triggerType,
    source: { kind: 'node', nodeKey: ctx.nodeKey, title: ctx.nodeKey, typeCode: ALERT_NODE_CODE },
  }
}

export function buildRunDetailUrl(baseUrl: string | undefined, jobCode: string, runSeq: number): string | undefined {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (trimmed === '') return undefined
  return `${trimmed.replace(/\/+$/, '')}/runs/${encodeURIComponent(jobCode)}/${runSeq}`
}

export function formatAlertSource(source: NodeRunSource): string {
  if (source.kind === 'hook') {
    return `来源：作业钩子 ${source.event}（${source.title || source.typeCode}）`
  }
  return `来源：节点 ${source.title || source.nodeKey}（${source.nodeKey}）`
}

/** Fixed platform-generated alert text; no user template/message body is involved. */
export function buildAlertText(snapshot: AlertRunSnapshot, options: AlertTextOptions = {}): string {
  const lines = [
    '【EPScheduler 告警】',
    `作业：${snapshot.jobName}（${snapshot.jobCode}）`,
    `运行：#${snapshot.runSeq}`,
    `模式：${snapshot.mode === 'test' ? '测试运行' : '正式运行'}`,
    formatAlertSource(snapshot.source),
  ]
  if (snapshot.outcome) {
    lines.push(`结果：${snapshot.outcome.status === 'success' ? '成功' : '失败'}`)
    if (snapshot.outcome.failedNodes.length > 0) {
      lines.push(
        `失败节点：${snapshot.outcome.failedNodes
          .map((node) => `${node.title || node.nodeKey}（${node.nodeKey}）`)
          .join('、')}`,
      )
    }
  }
  const url = buildRunDetailUrl(options.publicWebUrl, snapshot.jobCode, snapshot.runSeq)
  if (url) lines.push(`[查看运行详情](${url})`)
  return lines.join('\n')
}

export function buildAlertPayload(snapshot: AlertRunSnapshot, options: AlertTextOptions = {}): AlertWebhookPayload {
  const url = buildRunDetailUrl(options.publicWebUrl, snapshot.jobCode, snapshot.runSeq)
  return {
    schemaVersion: 1,
    event: ALERT_EVENT,
    text: buildAlertText(snapshot, options),
    job: { code: snapshot.jobCode, name: snapshot.jobName },
    run: {
      seq: snapshot.runSeq,
      mode: snapshot.mode,
      triggerType: snapshot.triggerType,
      url: url ?? null,
    },
    source: snapshot.source,
    outcome: snapshot.outcome
      ? {
          status: snapshot.outcome.status,
          failedNodes: snapshot.outcome.failedNodes.map((node) => ({ nodeKey: node.nodeKey, title: node.title })),
        }
      : null,
  }
}

export function normalizeFeishuBaseUrl(value: string | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return (trimmed === '' ? ALERT_DEFAULT_FEISHU_BASE_URL : trimmed).replace(/\/+$/, '')
}

export function receiveIdTypeFor(type: 'feishu_group' | 'feishu_user', target: string): 'chat_id' | 'email' | 'open_id' {
  if (type === 'feishu_group') return 'chat_id'
  return target.trim().startsWith('ou_') ? 'open_id' : 'email'
}

type SendFailure = { ok: false; error: string; status?: number }

function combineSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
}

function networkErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const cause = (error as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return code
  }
  return undefined
}

/** Safe fetch failure description: never includes URLs, request headers or raw error messages. */
function describeFetchError(error: unknown, ctxSignal: AbortSignal, reqSignal: AbortSignal, timeoutMs: number): string {
  if (ctxSignal.aborted) return '运行已取消，未发送'
  const reason = reqSignal.aborted ? (reqSignal.reason as { name?: string } | undefined) : undefined
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
  if (reason?.name === 'TimeoutError' || name === 'TimeoutError') return `请求超时（${timeoutMs / 1000} 秒）`
  if (reqSignal.aborted || name === 'AbortError') return '请求已中止'
  const code = networkErrorCode(error)
  return code ? `网络请求失败（${code}）` : '网络请求失败'
}

async function readJsonRecord(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const data: unknown = await response.json()
    return isRecord(data) ? data : undefined
  } catch {
    return undefined
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    /* body already consumed or unavailable */
  }
}

function sanitizeText(text: string, secrets: string[]): string {
  let safe = text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200)
  for (const secret of secrets) {
    if (secret !== '') safe = safe.split(secret).join('***')
  }
  return safe
}

async function fetchTenantAccessToken(input: {
  baseUrl: string
  appId: string
  appSecret: string
  signal: AbortSignal
  timeoutMs: number
}): Promise<{ ok: true; token: string } | SendFailure> {
  const reqSignal = combineSignal(input.signal, input.timeoutMs)
  let response: Response
  try {
    response = await fetch(`${input.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: input.appId, app_secret: input.appSecret }),
      signal: reqSignal,
    })
  } catch (error) {
    return { ok: false, error: `获取飞书访问令牌失败：${describeFetchError(error, input.signal, reqSignal, input.timeoutMs)}` }
  }
  const data = await readJsonRecord(response)
  const code = typeof data?.code === 'number' ? data.code : undefined
  const token = typeof data?.tenant_access_token === 'string' && data.tenant_access_token !== '' ? data.tenant_access_token : undefined
  if (!response.ok || code !== 0 || !token) {
    const reasons: string[] = []
    if (!response.ok) reasons.push(`HTTP ${response.status}`)
    if (code !== 0) reasons.push(code !== undefined ? `code=${code}` : '响应缺少 code')
    if (!token && response.ok && code === 0) reasons.push('响应缺少 tenant_access_token')
    return {
      ok: false,
      status: response.status,
      error: `获取飞书访问令牌失败（${reasons.join('，')}）`,
    }
  }
  return { ok: true, token }
}

async function sendFeishuMessage(input: {
  baseUrl: string
  token: string
  receiveIdType: 'chat_id' | 'email' | 'open_id'
  target: string
  text: string
  appSecret: string
  signal: AbortSignal
  timeoutMs: number
}): Promise<{ ok: true; messageId?: string; status: number } | SendFailure> {
  const reqSignal = combineSignal(input.signal, input.timeoutMs)
  let response: Response
  try {
    response = await fetch(`${input.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(input.receiveIdType)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        receive_id: input.target,
        msg_type: 'text',
        content: JSON.stringify({ text: input.text }),
      }),
      signal: reqSignal,
    })
  } catch (error) {
    return { ok: false, error: `飞书消息发送失败：${describeFetchError(error, input.signal, reqSignal, input.timeoutMs)}` }
  }
  const data = await readJsonRecord(response)
  const code = typeof data?.code === 'number' ? data.code : undefined
  if (!response.ok || code !== 0) {
    const reasons = [`HTTP ${response.status}`]
    if (code !== undefined) reasons.push(`code=${code}`)
    const detail = typeof data?.msg === 'string' ? sanitizeText(data.msg, [input.token, input.appSecret, input.target]) : ''
    if (detail !== '') reasons.push(detail)
    return { ok: false, status: response.status, error: `飞书消息发送失败（${reasons.join('，')}）` }
  }
  const nested = isRecord(data?.data) ? data.data : undefined
  const messageId = typeof nested?.message_id === 'string' && nested.message_id !== '' ? nested.message_id : undefined
  return { ok: true, status: response.status, ...(messageId ? { messageId } : {}) }
}

async function sendWebhook(
  target: string,
  payload: AlertWebhookPayload,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ ok: true; status: number } | SendFailure> {
  const reqSignal = combineSignal(signal, timeoutMs)
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: reqSignal,
    })
    await discardBody(response)
    if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status }
    return { ok: false, status: response.status, error: `Webhook 返回 HTTP ${response.status}` }
  } catch (error) {
    return { ok: false, error: `Webhook 请求失败：${describeFetchError(error, signal, reqSignal, timeoutMs)}` }
  }
}

export async function executeAlertNotify(
  config: unknown,
  ctx: AlertRunContext,
  env: Record<string, string | undefined> = process.env,
): Promise<AlertNotifyOutput> {
  const rawChannels = isRecord(config) ? config.channels : undefined
  if (!Array.isArray(rawChannels) || rawChannels.length === 0) throw new Error('未配置告警渠道')
  const channels = rawChannels as unknown[]
  const ctxSignal = ctx.signal
  if (ctxSignal.aborted) throw new Error('运行已取消，告警未发送')

  const snapshot = resolveAlertRunSnapshot(ctx)
  const options: AlertTextOptions = { publicWebUrl: env.EPS_PUBLIC_WEB_URL }
  const text = buildAlertText(snapshot, options)
  const payload = buildAlertPayload(snapshot, options)

  const appId = typeof env.EPS_FEISHU_APP_ID === 'string' ? env.EPS_FEISHU_APP_ID.trim() : ''
  const appSecret = typeof env.EPS_FEISHU_APP_SECRET === 'string' ? env.EPS_FEISHU_APP_SECRET.trim() : ''
  const baseUrl = normalizeFeishuBaseUrl(env.EPS_FEISHU_BASE_URL)

  let tokenPromise: Promise<{ ok: true; token: string } | SendFailure> | undefined
  const getToken = (): Promise<{ ok: true; token: string } | SendFailure> => {
    if (!tokenPromise) {
      tokenPromise =
        appId === '' || appSecret === ''
          ? Promise.resolve({ ok: false, error: '未配置飞书应用凭据（EPS_FEISHU_APP_ID / EPS_FEISHU_APP_SECRET）' })
          : fetchTenantAccessToken({
              baseUrl,
              appId,
              appSecret,
              signal: ctxSignal,
              timeoutMs: ALERT_REQUEST_TIMEOUT_MS,
            })
    }
    return tokenPromise
  }

  const fail = (index: number, type: string, error: string): AlertChannelResult => ({ index, type, ok: false, error })

  const tasks = channels.map(async (raw, index): Promise<AlertChannelResult> => {
    if (!isRecord(raw)) return fail(index, 'unknown', '渠道配置无效')
    const rawType = typeof raw.type === 'string' ? raw.type : ''
    if (!(ALERT_CHANNEL_TYPES as readonly string[]).includes(rawType)) return fail(index, rawType || 'unknown', '不支持的渠道类型')
    const type = rawType as AlertChannelType
    const target = typeof raw.target === 'string' ? raw.target.trim() : ''
    if (target === '') return fail(index, type, '渠道目标为空')
    if (!isValidChannelTarget(type, target)) return fail(index, type, '渠道目标格式无效')
    if (ctxSignal.aborted) return fail(index, type, '运行已取消，未发送')
    try {
      if (type === 'webhook') {
        const sent = await sendWebhook(target, payload, ctxSignal, ALERT_REQUEST_TIMEOUT_MS)
        if (sent.ok) return { index, type, ok: true, status: sent.status }
        return { index, type, ok: false, ...(sent.status !== undefined ? { status: sent.status } : {}), error: sent.error }
      }
      const token = await getToken()
      if (!token.ok) {
        return {
          index,
          type,
          ok: false,
          ...(token.status !== undefined ? { status: token.status } : {}),
          error: token.error,
        }
      }
      if (ctxSignal.aborted) return fail(index, type, '运行已取消，未发送')
      const sent = await sendFeishuMessage({
        baseUrl,
        token: token.token,
        receiveIdType: receiveIdTypeFor(type, target),
        target,
        text,
        appSecret,
        signal: ctxSignal,
        timeoutMs: ALERT_REQUEST_TIMEOUT_MS,
      })
      if (sent.ok) {
        return {
          index,
          type,
          ok: true,
          ...(sent.messageId ? { messageId: sent.messageId } : {}),
          status: sent.status,
        }
      }
      return { index, type, ok: false, ...(sent.status !== undefined ? { status: sent.status } : {}), error: sent.error }
    } catch {
      // Never surface unexpected raw errors (they could contain targets or secrets).
      return fail(index, type, '发送失败')
    }
  })

  const results = await Promise.all(tasks)
  const sent = results.filter((result) => result.ok).length
  const failed = results.length - sent

  for (const result of results) {
    if (result.ok) {
      const parts = [
        result.status !== undefined ? `HTTP ${result.status}` : undefined,
        result.messageId ? `messageId=${result.messageId}` : undefined,
      ].filter((part): part is string => part !== undefined)
      ctx.logger.info(`[告警] 渠道[${result.index}]（${result.type}）发送成功${parts.length > 0 ? `（${parts.join('，')}）` : ''}`)
    } else {
      ctx.logger.warn(`[告警] 渠道[${result.index}]（${result.type}）发送失败：${result.error ?? '未知错误'}`)
    }
  }
  const summary = `[告警] 渠道发送完成：共 ${results.length} 个，成功 ${sent}，失败 ${failed}`
  if (failed > 0) ctx.logger.warn(summary)
  else ctx.logger.info(summary)

  if (ctxSignal.aborted) {
    throw new Error(`运行已取消，告警发送中止（成功 ${sent}/${results.length}）`)
  }

  if (sent === 0) {
    const detail = results
      .map((result) => `渠道[${result.index}] ${result.type}：${result.error ?? '未知错误'}`)
      .join('；')
    throw new Error(`告警发送失败：${results.length} 个渠道全部失败（${detail}）`)
  }

  return { ok: failed === 0, sent, failed, results }
}

const docs = [
  '## 告警（alerts.notify）',
  '',
  '按平台固定文案向一个或多个渠道发送运行告警。可用于流程节点和作业级 Hook（`scopes: [\'flow\', \'hook\']`）。节点有副作用，但 `runInTestMode: true`：测试运行也会真实发送告警，文案中的模式为「测试运行」。',
  '',
  '### 配置',
  '',
  '- `channels`（必填）：1–20 个渠道对象，每项 `{ type, target }`；没有消息正文、卡片、模板或密钥配置项。',
  '- `feishu_group`：`target` 为飞书群 `chat_id`（以 `oc_` 开头）；调用飞书 IM 接口时 `receive_id_type=chat_id`。',
  '- `feishu_user`：`target` 为邮箱（`receive_id_type=email`）或 `open_id`（以 `ou_` 开头，`receive_id_type=open_id`）。',
  '- `webhook`：`target` 为 `http://` 或 `https://` 地址；POST JSON，2xx 视为成功。',
  '- 每个渠道的 `type` 与 `target` 必填；目标为空或不符合上述格式时校验报错。Webhook 校验错误不会回显地址本身。',
  '',
  '### 固定文案',
  '',
  '```text',
  '【EPScheduler 告警】',
  '作业：<jobName>（<jobCode>）',
  '运行：#<runSeq>',
  '模式：正式运行 | 测试运行',
  '来源：节点 <title>（<nodeKey>）',
  '来源：作业钩子 <on_success|on_failure>（<title>）',
  '结果：成功 | 失败',
  '失败节点：<title>（<nodeKey>）、…',
  '[查看运行详情](<EPS_PUBLIC_WEB_URL>/runs/<jobCode>/<runSeq>)',
  '```',
  '',
  '- 来源行按实际运行位置二选一：流程节点输出节点标题与 `nodeKey`；Hook 输出事件（`on_success`/`on_failure`）与标题。',
  '- 「结果」与「失败节点」仅在运行器提供 `runInfo.outcome`（Hook 场景）时出现；`failedNodes` 为空时不输出失败节点行。',
  '- 「查看运行详情」使用飞书支持的 Markdown 文本超链接格式 `[查看运行详情](url)`；仅当环境变量 `EPS_PUBLIC_WEB_URL` 非空时输出该行，未设置时整行省略（Webhook 载荷的 `run.url` 为 `null`）。',
  '- 文案完全由平台生成，不包含节点配置、原始错误文本、运行参数、日志或任何密钥/令牌。',
  '- 有 `ctx.runInfo` 时直接使用其中的作业名、编号、运行序号、模式、触发类型、来源与结果；缺失时回退为 `ctx.jobCode`/`ctx.runSeq`/`ctx.mode`/`ctx.nodeKey`（作业名回退为 jobCode，触发类型优先取 `variables.run.triggerType`，否则为 `unknown`，来源为当前节点）。',
  '',
  '### 环境变量与发送通道',
  '',
  '- `EPS_PUBLIC_WEB_URL`：控制台基础地址（末尾 `/` 自动去除）。设置后固定文案追加运行详情链接，Webhook 载荷 `run.url` 为 `<base>/runs/<jobCode>/<runSeq>`。',
  '- `EPS_FEISHU_APP_ID`、`EPS_FEISHU_APP_SECRET`：飞书应用凭据。先 `POST <base>/open-apis/auth/v3/tenant_access_token/internal` 获取 tenant token，再 `POST <base>/open-apis/im/v1/messages?receive_id_type=chat_id|email|open_id`，`msg_type: "text"`，`content` 为 `JSON.stringify({ text })`。缺少任一凭据时所有飞书渠道以明确错误失败，Webhook 渠道照常尝试。',
  '- `EPS_FEISHU_BASE_URL`：可选，飞书开放平台地址，默认 `https://open.feishu.cn`。',
  '- 应用密钥、tenant token、完整 Webhook URL、邮箱/open_id 不会写入日志、输出或错误信息；飞书接口错误信息会脱敏并截断。日志只以从 0 开始的下标和渠道类型标识渠道。',
  '- 每次请求（获取令牌、发消息、Webhook）都有 10 秒超时，并同时监听 `ctx.signal`；运行被取消后不再发起后续发送，已有发送结果会被弃用并抛出取消错误。',
  '',
  '### 固定 Webhook 载荷',
  '',
  '```json',
  '{',
  '  "schemaVersion": 1,',
  '  "event": "epscheduler.alert",',
  '  "text": "固定文案全文",',
  '  "job": { "code": "<jobCode>", "name": "<jobName>" },',
  '  "run": { "seq": 12, "mode": "real", "triggerType": "cron", "url": "https://eps.example.com/runs/<jobCode>/12 或 null" },',
  '  "source": { "kind": "node", "nodeKey": "<nodeKey>", "title": "<title>", "typeCode": "<typeCode>" },',
  '  "outcome": { "status": "failed", "failedNodes": [{ "nodeKey": "<nodeKey>", "title": "<title>" }] }',
  '}',
  '```',
  '',
  '- `source` 与运行器 `NodeRunSource` 一致：流程节点为 `{ kind: \'node\', nodeKey, title, typeCode }`，Hook 为 `{ kind: \'hook\', event: \'on_success\' | \'on_failure\', title, typeCode }`。',
  '- `run.mode` 为 `real` 或 `test`；`run.url` 为字符串或 `null`；流程节点无 `outcome` 时 `outcome` 为 `null`，Hook 时为 `{ status: \'success\' | \'failed\', failedNodes: [{ nodeKey, title }] }`。',
  '- Webhook 仅以 2xx 判定成功；非 2xx 记录 HTTP 状态并视为该渠道失败。请求头为 `content-type: application/json; charset=utf-8`。',
  '',
  '### 输出与失败语义',
  '',
  '- 输出 `{ ok, sent, failed, results }`：`sent`/`failed` 为成功/失败渠道数；`results` 按配置顺序排列，每项 `{ index, type, ok, messageId?, status?, error? }`（`index` 为 `channels` 数组下标，从 0 开始；飞书成功带 `messageId`；HTTP 请求带 `status`）。`ok` 仅在所有渠道都成功时为 `true`。',
  '- 所有选中渠道都会被尝试，单个渠道失败不影响其他渠道；失败逐个写入节点日志。',
  '- 部分失败：只要有至少一个渠道成功就正常返回（`ok: false`，`failed > 0`），不抛错，从而避免运行器重试导致已成功渠道重复发送。',
  '- 全部失败：在所有渠道都尝试完成后抛出聚合错误，错误包含每个渠道的下标、类型和脱敏后的错误原因，不包含 Webhook URL、飞书目标或凭据；此时没有已成功的渠道会在重试中重复发送。',
  '- 测试运行：本节点在测试通道不跳过、不 dry-run，会真实发送告警（固定文案标记「测试运行」）；启用前请确认测试渠道不会打扰无关人员。',
  '- Hook 使用：运行器在运行结束后把最终结果写入 `runInfo.outcome`（状态与失败节点列表），本节点据此生成「结果」与「失败节点」行。',
].join('\n')

export const alertNotifyNode: NodeDefinition<AlertNotifyConfig, AlertNotifyOutput> = {
  code: ALERT_NODE_CODE,
  category: ALERT_CATEGORY,
  displayName: '告警',
  description: '按固定平台文案向飞书群聊、飞书个人或 Webhook 发送多通道运行告警；支持流程节点与 Hook，测试运行也会真实发送',
  version: ALERT_NODE_VERSION,
  plugin: { name: ALERT_PLUGIN_NAME, version: ALERT_PLUGIN_VERSION },
  outputs: ['ok', 'sent', 'failed', 'results'],
  sideEffects: true,
  scopes: ['flow', 'hook'],
  runInTestMode: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '告警配置',
    required: ['channels'],
    properties: {
      channels: {
        type: 'array',
        minItems: 1,
        maxItems: ALERT_MAX_CHANNELS,
        title: '通知渠道',
        description: '1–20 个告警接收渠道；按配置顺序全部尝试。消息文案由平台固定生成，不提供正文、卡片、模板或密钥配置',
        'x-help': '告警发到哪些渠道（1–20 个）；每个渠道填类型和目标，消息内容由平台固定生成。',
        items: {
          type: 'object',
          additionalProperties: false,
          title: '渠道',
          required: ['type', 'target'],
          properties: {
            type: {
              type: 'string',
              enum: ['feishu_group', 'feishu_user', 'webhook'],
              title: '渠道类型',
              description: 'feishu_group=飞书群聊（chat_id）；feishu_user=飞书个人（邮箱或 open_id）；webhook=HTTP(S) 回调',
              'x-help': '选择接收方式：飞书群聊、飞书个人或 Webhook。',
              'x-enum-labels': {
                feishu_group: '飞书群聊',
                feishu_user: '飞书个人',
                webhook: 'Webhook',
              },
            },
            target: {
              type: 'string',
              title: '接收目标',
              description: 'feishu_group：群 chat_id（oc_ 开头）；feishu_user：邮箱或 open_id（ou_ 开头）；webhook：http(s) URL。不要填写密钥或令牌',
              'x-help': '飞书群填群 chat_id（oc_...）；飞书个人填邮箱或 open_id（ou_...）；Webhook 填 http(s) 地址。',
              placeholder: 'oc_... / name@example.com / ou_... / https://example.com/hook',
            },
          },
        },
      },
    },
  },
  docs,
  validate(config, ctx) {
    return validateAlertNotifyConfig(config, ctx)
  },
  async execute(input, ctx) {
    return executeAlertNotify(input.config, ctx)
  },
}
