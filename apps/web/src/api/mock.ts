/**
 * 本地演示数据服务（仅当 VITE_USE_MOCK=true 时由 main.tsx 动态加载）。
 * 以 fetch 拦截器实现与 docs/api-contract.md 同形的 HTTP 语义，用于视觉/交互审查与离线演示；
 * 真实构建不包含本模块，真实联调始终直连后端 /api。
 */
import type {
  AlertAck,
  AlertEntry,
  AlertsResponse,
  AuditItem,
  Backfill,
  BackfillItem,
  BackfillRequest,
  BackfillStatus,
  EdgeSpec,
  HookSpec,
  Issue,
  JobAssignableUser,
  JobAuthorization,
  JobDetail,
  JobDraft,
  JobRevision,
  JobSummary,
  NodeRun,
  NodeSpec,
  NodeStatus,
  NodeTypeInfo,
  PluginCandidate,
  PluginComponentInfo,
  PluginInfo,
  PluginRelease,
  PluginSettingsInfo,
  Role,
  RunDetail,
  RerunOf,
  RuntimeEnvironments,
  RunMode,
  RunStatus,
  RunSummary,
  ScheduleSpec,
  SystemStats,
  TriggerType,
  JobResourceMigrateRequest,
  UiExtensionPage,
  UiExtensionSlot,
  User,
} from './types'
import { emitMockEvent } from './events'
import { deriveBuiltinPluginId } from '../utils/builtinPlugins'
import { invalidatePluginCatalogCache } from '../utils/pluginCatalog'
import { invalidatePluginSettingsCache } from '../utils/pluginSettings'
import { cloneJson, getRequiredFields, getSchemaProperties, schemaFieldLabel } from '../utils/schema'
import { countIssueLevels, topologicalOrder } from '../utils/graph'
import { isRunStatus, isTriggerType } from '../utils/format'
import {
  MockCodeAssetError,
  mockReadCodeAsset,
  mockSaveCodeAsset,
  type MockCodeAssetStore,
  mockListCodeAssets,
  mockDeleteCodeAsset,
} from './mockCodeAssets'
import {
  jobResourceBundleEntries,
  mockDeleteJobResource,
  mockListJobResources,
  mockMigrateJobResources,
  mockReadJobResource,
  mockSaveJobResource,
  validateJobResourceBundleEntries,
} from './mockJobResources'
import { jobResourceLogicalPath } from '../utils/jobResources'
import { nodeScopePlacementLabel, nodeScopes, nodeSupportsScope } from '../utils/nodeScopes'
import { extensionRolesAllowed, invalidateUiExtensionPagesCache } from '../utils/extensionPages'
import { invalidateUiExtensionSlotsCache, sortUiExtensionSlots } from '../utils/extensionSlots'
import { BACKFILL_MAX_DATES, BACKFILL_MAX_SLOTS, buildBackfillRunParams, isValidBackfillDate, isValidBackfillSlot, todayInTimezone } from '../utils/batchRuns'
import {
  BUILTIN_VARIABLE_NAMES,
  isJobVariableType,
  isValueOfVariableType,
  isValidVariableKey,
  maskSecretParams,
  normalizeJobVariableDefs,
  secretRefFormatError,
  secretRefVariableEntries,
} from '../utils/jobVariables'

const API_PREFIX = '/api'
const MOCK_PASSWORD = 'eps-demo-2026'
const HOST_VERSION = '1.0.0'
const STORAGE_KEY = 'eps_mock_session_v1'
const TICK_MS = 900

const clone = <T,>(value: T): T => cloneJson(value)

/* ------------------------------- HTTP 工具 ------------------------------- */

class MockHttpError extends Error {
  status: number
  code: string
  details: unknown
  constructor(status: number, code: string, message: string, details: unknown = null) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

function jsonResponse(status: number, body: unknown): Response {
  if (status === 204) return new Response(null, { status: 204 })
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function errorResponse(status: number, code: string, message: string, details: unknown = null): Response {
  return jsonResponse(status, { error: { code, message, details } })
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null
  if (headers instanceof Headers) return headers.get(name)
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase())
    return found ? found[1] : null
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return String(v)
  }
  return null
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms))

/* ------------------------------- 节点目录种子 ------------------------------- */

type Schema = Record<string, unknown>
const text = (title: string, extra: Schema = {}): Schema => ({ type: 'string', title, ...extra })
const integer = (title: string, extra: Schema = {}): Schema => ({ type: 'integer', title, ...extra })
const bool = (title: string, extra: Schema = {}): Schema => ({ type: 'boolean', title, ...extra })
const objectSchema = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
})

const ADMIN_PLUGIN = '@epscheduler/plugin-admin'
const ALERTS_PLUGIN = '@epscheduler/plugin-alerts'
const NOTIFY_PLUGIN = '@acme/eps-plugin-notify'
const METRICS_PLUGIN = '@acme/eps-plugin-metrics'
const EXPORT_PLUGIN = '@acme/eps-plugin-export'
const WAREHOUSE_PLUGIN = '@acme/eps-plugin-warehouse'
const QUALITY_PLUGIN = '@acme/eps-plugin-quality'
const GENERAL_PLUGIN = '@epscheduler/plugin-general'
const GENERAL_VERSION = '1.2.2'

const SHA_COMMIT_NOTIFY = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const SHA_COMMIT_METRICS = 'b2c3d4e5f60718293a4b5c6d7e8f9012345678901'
const SHA_COMMIT_EXPORT = 'c3d4e5f60718293a4b5c6d7e8f90123456789012'
const SHA_COMMIT_WAREHOUSE = 'd4e5f60718293a4b5c6d7e8f9012345678901234'
const SHA_TARBALL_NOTIFY = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0'
const SHA_TARBALL_METRICS = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809'
const SHA_TARBALL_EXPORT = '2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a'
const SHA_TARBALL_WAREHOUSE = '3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b'
const SHA_TARBALL_QUALITY = '4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c'
const SHA_TARBALL_METRICS_V13 = '5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'

type MockNodeTypeSeed = Omit<NodeTypeInfo, 'scopes' | 'runInTestMode'> &
  Partial<Pick<NodeTypeInfo, 'scopes' | 'runInTestMode'>>

/** 演示节点默认声明流程与钩子均可、测试通道按副作用走预览；新增节点只需写差异。 */
function mockNodeType(seed: MockNodeTypeSeed): NodeTypeInfo {
  return {
    ...seed,
    scopes: seed.scopes ?? ['flow', 'hook'],
    runInTestMode: seed.runInTestMode ?? false,
  }
}

function buildNodeTypes(): NodeTypeInfo[] {
  const nodes: MockNodeTypeSeed[] = [
    {
      code: 'general.noop',
      category: '通用',
      displayName: '空操作',
      description: '等待指定秒数并把 output 原样输出；message 写入日志。常用于调试、占位或连接上下游',
      version: GENERAL_VERSION,
      configSchema: objectSchema({
        message: text('消息', { description: '写入节点运行日志的消息', default: '' }),
        sleep_seconds: {
          type: 'number',
          minimum: 0,
          title: '休眠秒数',
          description: '等待时长（秒），可被停止/超时信号取消；默认 0',
          'x-help': '等待秒数；运行被停止时会提前结束。',
          default: 0,
        },
        output: {
          title: '输出',
          description: '原样作为节点输出。为 JSON 对象时其字段就是输出字段（outputs 动态取字段名）；其他类型包装为 { value: output }。省略时输出 { value: message 或 null }',
          'x-help': '输出内容：对象会展开为多个字段，其他值放在 value 中。',
        },
      }),
      outputs: ['value'],
      docs: `## 空操作（general.noop）

兼容旧版配置字段：\`message\`、\`sleep_seconds\`、\`output\`（均可选）。

- 先把 \`message\` 写入日志（非空时），再可取消地等待 \`sleep_seconds\` 秒（默认 0）。
- \`output\` 为 JSON 对象时，节点输出就是该对象，输出字段随配置动态变化；其他类型输出 \`{ value: output }\`（省略时 \`value\` 为 \`message\`，空消息为 \`null\`）。
- 纯计算节点（\`sideEffects: false\`）：测试通道与真实通道都正常执行并返回真实结果。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.condition',
      category: '通用',
      displayName: '条件判断',
      description: '按变量路径取值并匹配规则，输出分支名供下游边条件路由；兼容 key/rules 与 selector/branches 两种旧配置形状',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '条件判断配置',
        description: '支持两种形状：{ key, rules, default_branch? } 或 { selector, compare?, value?, branches?, defaultBranch?, defaultOutput? }',
        properties: {
          key: {
            type: 'string',
            minLength: 1,
            title: '取值路径（key/rules 形状）',
            description: '在运行时变量 scope 上按点路径取值（如 params.env、A._result.status、data.items.0.id，支持数组下标）',
            'x-help': '从哪里取值（点路径），如 data.status 或 params.env。',
          },
          rules: {
            type: 'array',
            title: '规则列表（key/rules 形状）',
            description: '按顺序匹配，命中第一条即输出其 branch；op 默认 eq',
            'x-help': '规则数组，如 [{"op":"eq","value":"prod","branch":"prod"}]；按序命中首个。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                op: {
                  type: 'string',
                  title: '比较运算',
                  description: 'eq（默认，宽松等值）、ne、in（value 为数组）、contains、gt/gte/lt/lte（按数值）、regex（search）、truthy、falsy',
                  'x-help': '比较方式，默认 eq；可选 ne、in、contains、regex 等。',
                  default: 'eq',
                },
                value: {
                  title: '比较值',
                  description: '与 key 取到的值比较的右操作数',
                  'x-help': '比较目标值；op=in 用数组，regex 用正则字符串。',
                },
                branch: {
                  type: ['string', 'null'],
                  title: '分支名',
                  description: '命中后输出到 _branch，可为字符串、空串或 null',
                  'x-help': '命中后输出到 _branch 的分支名，如 "yes"。',
                },
              },
              required: ['branch'],
            },
          },
          default_branch: {
            type: ['string', 'null'],
            title: '默认分支（key/rules 形状）',
            description: '所有规则都未命中时输出的 _branch；为空时输出 null',
            'x-help': '可选：所有规则都未命中时输出的分支名，留空则输出 null。',
          },
          selector: {
            type: 'string',
            title: '取值路径（selector/branches 形状）',
            description: '在运行时变量 scope 上按点路径取值，如 params.send_card；每条分支可用自己的 selector 覆盖',
            'x-help': '从哪里取值（点路径），如 data.status 或 params.send_card。',
          },
          compare: {
            type: 'string',
            title: '比较运算（selector/branches 形状）',
            description: 'eq（默认）、ne、in、contains、gt/gte/lt/lte、regex、truthy、falsy 及 == != > >= < <= 别名',
            'x-help': '比较方式：eq 等于、ne 不等于、contains 包含、regex 正则。',
            default: 'eq',
          },
          value: {
            title: '比较值（selector/branches 形状）',
            description: '顶层比较右操作数；分支可用自己的 value 覆盖',
            'x-help': '与取值比较的目标值；如 op=in 时填数组。',
          },
          branches: {
            type: 'array',
            title: '分支规则（selector/branches 形状）',
            description: '按顺序求值，命中第一条匹配的规则；输出顶层 branch 为其 name',
            'x-help': '分支数组，如 [{"name":"ok","value":"成功"}]；按序命中首个。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: {
                  type: ['string', 'null'],
                  title: '分支名',
                  description: '命中后输出到顶层 branch（及 _branch 别名）',
                  'x-help': '命中后输出的分支名，如 "ok"。',
                },
                branch: {
                  type: ['string', 'null'],
                  title: '分支名别名',
                  description: 'name 的兼容别名',
                  'x-help': 'name 的兼容别名，建议优先填写 name。',
                },
                selector: {
                  type: 'string',
                  title: '取值路径',
                  description: '覆盖顶层 selector',
                  'x-help': '可选：覆盖顶层取值路径，如 A.status。',
                },
                compare: {
                  type: 'string',
                  title: '比较运算',
                  description: '覆盖顶层 compare',
                  'x-help': '可选：覆盖顶层比较方式，如 eq。',
                },
                value: { title: '比较值', description: '覆盖顶层 value', 'x-help': '可选：覆盖顶层比较值。' },
                output: {
                  title: '分支输出',
                  description: '命中后作为节点输出（对象字段会展开到顶层，并放入 data/value）',
                  'x-help': '命中后作为节点输出，如 {"result":"ok"}；字段会展开。',
                },
              },
            },
          },
          defaultBranch: {
            type: ['string', 'null'],
            title: '默认分支（selector/branches 形状）',
            description: '全部未命中时的顶层 branch；为空则 null',
            'x-help': '可选：全部分支未命中时输出的分支名，留空则输出 null。',
          },
          defaultOutput: {
            title: '默认输出（selector/branches 形状）',
            description: '全部未命中时作为节点输出（对象字段会展开到顶层，并放入 data/value）',
            'x-help': '可选：全部未命中时使用的输出，如 {"status":"fallback"}。',
          },
        },
      },
      outputs: ['_branch', '_value'],
      docs: `## 条件判断（general.condition）

同时兼容两种旧配置形状（不能混用）：

### 形状一：key / rules（旧 \`_branch\`/\`_value\` 语义）
- \`key\`（必填）是在运行时变量 scope 上按点路径取值（支持数组下标），如 \`params.env\`、\`A._result.status\`、\`A.data.items.0.id\`。
- \`rules\`（必填）每项 \`{ op?, value?, branch }\`，按顺序匹配命中第一条。\`op\` 默认 \`eq\`，支持 eq/ne、in、contains、gt/gte/lt/lte、regex、truthy、falsy。
- 输出 \`_branch\`（命中规则的 branch；未命中为 \`default_branch\`）与 \`_value\`（key 在 scope 中取到的实际值）。

### 形状二：selector / branches
- \`selector\` 是变量路径；\`compare\` 默认 \`eq\`；\`value\` 为顶层比较值；\`branches\` 每项 \`{ name?, branch?, selector?, compare?, value?, output? }\`（未写的字段回退到顶层）。
- 按顺序匹配，命中第一条：顶层 \`branch\` 与 \`_branch\` 为分支名；\`output\` 为对象时其字段展开到输出顶层，同时 \`data\`/\`value\` 等于 \`output\`。
- 全部未命中：\`branch\`/\`_branch\` 为 \`defaultBranch\`（为空则 null）；\`defaultOutput\` 按同样规则展开为输出、\`data\`/\`value\`。

边条件可直接写分支名，运行器读取源节点输出顶层的 \`branch\`（否则 \`_branch\`）做严格相等匹配。纯计算节点（\`sideEffects: false\`）：测试通道正常执行并返回真实结果。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.glue',
      category: '通用',
      displayName: '字段映射',
      description: '字段映射节点：对上游与参数构成的扁平 scope 做重命名、提取、类型转换、模板与字段白名单过滤（不是多分支 join；表格行变换用 general.rows_transform）',
      version: GENERAL_VERSION,
      configSchema: objectSchema({
        rename: {
          type: 'object',
          additionalProperties: { type: 'string' },
          title: '重命名',
          description: '{ 新键: 旧键 }：从当前输出（初始为原 scope）取旧键的值写入新键（新键覆盖同名项）',
          'x-help': '字段改名（JSON），如 {"new_name":"old_name"}。',
        },
        extract: {
          type: 'object',
          additionalProperties: { type: 'string' },
          title: '提取',
          description: '{ 输出键: 点路径 }：从变量 scope 按点路径取值（支持数组下标）；若原 scope 已存在同名键，则保留 scope 的值',
          'x-help': '从上游取出指定字段输出，如 data.rows（点路径）。',
        },
        template: {
          type: 'object',
          title: '模板',
          description: '{ 输出键: 模板字符串 }：用运行时变量 scope 渲染 \${...} 模板后写入输出键（非字符串值原样写入）',
          'x-help': '用 \${data.name} 这类模板拼出输出字段的值。',
        },
        cast: {
          type: 'object',
          additionalProperties: { type: 'string' },
          title: '类型转换',
          description: '{ 输出键: int|float|str|bool|json }：对当前输出（或 scope）中该键的值做转换，转换失败会抛错',
          'x-help': '字段类型转换：可选 int、float、str、bool、json。',
        },
        keep_only: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          title: '字段白名单',
          description: '只保留这些输出键（按白名单顺序），最后应用',
          'x-help': '可选：只保留这些字段并按顺序输出，如 ["env","count"]。',
        },
      }),
      outputs: ['value'],
      docs: `## 字段映射（general.glue）

兼容旧版配置字段：\`rename\`、\`extract\`、\`template\`、\`cast\`、\`keep_only\`（均可选）。输入是运行时扁平 scope（包含 params、上游节点命名空间与内置变量）。

1. 以原 scope 的浅拷贝作为输出。
2. \`rename: { 新键: 旧键 }\`：取当前输出（或 scope）中旧键的值写入新键，原键仍保留（可用 \`keep_only\` 过滤）。
3. \`extract: { 输出键: 点路径 }\`：按点路径取值（\`params.x\`、\`A._result.rows\`、\`A.data.items.0.name\`）；路径不存在时输出 null。
4. \`cast: { 输出键: 类型 }\`：支持 \`int\`、\`float\`、\`str\`、\`bool\`、\`json\`；转换失败抛错。
5. \`template: { 输出键: 模板 }\`：渲染模板；非字符串值原样写入。
6. \`keep_only: [键...]\`：最后按白名单过滤输出。

节点输出就是整理后的对象本身（不包一层 data/value）；未配置任何变换时原样返回 scope。纯计算节点（\`sideEffects: false\`）：测试通道正常执行并返回真实结果。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.http_request',
      category: '通用',
      displayName: 'HTTP 请求',
      description: '发送 HTTP/HTTPS 请求并输出 status、body、json、url、elapsed_ms 与 trace id；测试通道默认只预览，可按 test_method 用 GET/HEAD 真探测',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: 'HTTP 请求配置',
        required: ['method', 'url'],
        properties: {
          method: {
            type: 'string',
            minLength: 1,
            title: '请求方法',
            description: 'HTTP 方法：GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS',
            'x-help': 'HTTP 方法：GET 读取、POST 提交；按接口文档选择。',
          },
          url: {
            type: 'string',
            minLength: 1,
            title: '请求 URL',
            description: 'http/https 地址；可写 \${params.name} 等模板，由运行器先插值',
            'x-help': '完整地址（如 https://api.example.com/orders）；可用 \${params.x} 变量。',
            placeholder: 'https://api.example.com/orders',
          },
          headers: {
            type: 'object',
            title: '请求头',
            description: '键值对；Authorization、Cookie、Token、API Key 等敏感头在日志与预览中打码为 ***',
            'x-help': '请求头（键值对），如 X-Client: eps；敏感值会打码。',
          },
          auth: {
            type: 'object',
            additionalProperties: false,
            title: '认证凭据',
            description: '从服务端密钥存储（ctx.secrets / EPS_SECRET_<NAME> 环境变量）引用凭据，不要把 token 写进 headers。type=bearer 需 secret；basic 需 username_secret/password_secret；header 需 secret（header_name 默认 X-API-Key）；query 需 secret（query_name 默认 api_key）；prefix 可选。密钥值不会出现在日志、预览与 output.url；跨源重定向会剥离认证头与敏感查询参数',
            'x-help': '认证引用：bearer/basic/header/query；密钥名由服务端 secrets 解析，不写明文。',
            properties: {
              type: { type: 'string', enum: ['bearer', 'basic', 'header', 'query'], title: '认证类型', description: 'bearer=Authorization: Bearer；basic=用户名/密码 Base64；header=自定义请求头；query=查询参数' },
              secret: { type: 'string', title: '密钥名', description: '秘密名称（ctx.secrets 解析；如 secret://token 或名字），供 bearer/header/query 使用' },
              username_secret: { type: 'string', title: '用户名密钥名', description: 'basic 认证的用户名密钥名' },
              password_secret: { type: 'string', title: '密码密钥名', description: 'basic 认证的密码密钥名' },
              header_name: { type: 'string', title: '认证请求头名', description: 'header 类型写入的请求头名，默认 X-API-Key' },
              query_name: { type: 'string', title: '认证查询参数名', description: 'query 类型写入的参数名，默认 api_key' },
              prefix: { type: 'string', title: '值前缀', description: 'header/query/bearer 的值前缀；bearer 默认 "Bearer "（含空格），其余默认空字符串' },
            },
          },
          query: {
            type: 'object',
            title: '查询参数',
            description: '追加到 URL 的键值对；数组展开为重复参数，对象序列化为 JSON 字符串',
            'x-help': '查询参数（键值对），会自动拼到 URL 后面。',
          },
          body: {
            title: '请求体',
            description: '字符串或 raw_body=true 时按原文发送；否则对象按 JSON 序列化并自动补 content-type: application/json',
            'x-help': '请求体：对象按 JSON 发送，字符串按原文发送。',
          },
          raw_body: {
            title: '原始请求体',
            description: '为 true 时 body 按原文发送；或直接填字符串作为原始请求体（此时即使同时提供 body 也以 raw_body 为准）',
            'x-help': '开启后按原文发送请求体；仅在需要非 JSON 原文时使用。',
          },
          timeout_seconds: {
            type: 'number',
            minimum: 0,
            title: '超时秒数',
            description: '节点级请求超时，默认 30；0 表示不额外计时，仅受运行器节点超时与取消信号约束',
            'x-help': '超时秒数（默认 30）；0 表示不限时，仅受作业超时约束。',
            default: 30,
          },
          max_response_bytes: {
            type: 'integer',
            minimum: 1,
            maximum: 500000000,
            title: '最大响应字节数',
            description: '响应体读取字节上限（默认 10,000,000，即 10MB，最大 500,000,000）；流式累计超限会中止读取并抛错，错误信息只包含上限与实际字节数，不包含 URL 或密钥',
            'x-help': '响应体上限，默认 10MB；超限中止并报错。',
            default: 10000000,
          },
          expect_status: {
            title: '期望状态码',
            description: '整数、整数数组，或范围字符串（如 "200"、[200,201]、"200-299"、"2xx"）。未配置时不拒绝非 2xx，照常返回由下游判断；配置后不匹配会抛错',
            'x-help': '可选：期望状态码，如 200 或 "200-299"；留空时非 2xx 不报错。',
          },
          parse_json: {
            type: 'boolean',
            title: '解析响应 JSON',
            description: '默认 true：尝试 JSON.parse 响应体写入 json；解析失败保持 body 文本且 json 为 null',
            'x-help': '默认开启；响应体是 JSON 时解析到 json，失败则为 null。',
            default: true,
          },
          test_method: {
            type: 'string',
            title: '测试通道方法',
            description: '默认 SKIP（测试通道只预览不发请求）；GET 或 HEAD 时测试通道会真实探测该地址；其他值校验报错',
            'x-help': '试运行时默认只预览；可选 GET/HEAD 真实探测。',
            default: 'SKIP',
          },
        },
      },
      outputs: ['status', 'body', 'json', 'url', 'elapsed_ms', 'request_id', 'log_id'],
      docs: `## HTTP 请求（general.http_request）

兼容旧版配置字段：\`method\`、\`url\`（必填）、\`headers\`、\`query\`、\`body\`、\`raw_body\`、\`timeout_seconds\`、\`max_response_bytes\`、\`expect_status\`、\`parse_json\`、\`test_method\`。

- \`auth\`：从 \`ctx.secrets\` 引用凭据：\`type=bearer\` 需 \`secret\`；\`basic\` 需 \`username_secret\`/\`password_secret\`；\`header\` 需 \`secret\`（\`header_name\` 默认 \`X-API-Key\`）；\`query\` 需 \`secret\`（\`query_name\` 默认 \`api_key\`）。不要把 token 明文写进 \`headers\`；密钥值不会出现在日志、预览与 \`output.url\`；跨源重定向会剥离认证头与敏感查询参数。
- 输出总是包含：\`status\`、\`body\`、\`json\`、\`url\`、\`elapsed_ms\`、\`request_id\`、\`log_id\`。
- \`timeout_seconds\` 默认 30；\`max_response_bytes\` 默认 10,000,000（10MB），可设 1–500,000,000，超限中止读取并报错；\`expect_status\` 未配置时不拒绝非 2xx，配置后不匹配抛错。
- 副作用节点（\`sideEffects: true\`）。测试通道：\`test_method\` 默认 \`SKIP\` 只返回预览；\`GET\`/\`HEAD\` 时真实探测。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.code',
      category: '通用',
      displayName: '代码',
      description: '按所选语言运行当前执行用户个人资源目录中的模块入口函数（ctx.userAssets 优先，缺失不回退全局）：Python（fn(params)）、JavaScript（Node.js ESM）、TypeScript（Node.js 类型转换，需 Node.js >= 24）；输出函数返回值（None/undefined 为 {}，非对象包装为 {_result}），测试通道按 test_mode 预览/检查/执行',
      version: GENERAL_VERSION,
      configSchema: objectSchema(
        {
          language: {
            type: 'string',
            enum: ['python', 'javascript', 'typescript'],
            default: 'python',
            title: '语言',
            'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
            description: '按所选语言运行：python（Python 模块/脚本）、javascript（Node.js ESM）、typescript（Node.js 类型转换运行，需 Node.js >= 24）',
            'x-help': '按脚本/模块扩展名选择语言；TypeScript 需 Node.js 24+，默认 Python。',
          },
          runtime: {
            type: 'string',
            title: '运行环境',
            default: '',
            'x-widget': 'runtime-environment',
            description: '留空使用该语言的默认运行环境；可选择管理员配置的运行环境（如 Python 虚拟环境或指定 Node.js）',
            'x-help': '留空使用默认环境；也可选管理员配置的环境。',
          },
          module_path: text('模块路径', {
            minLength: 1,
            description: '执行用户个人资源目录内的模块逻辑相对路径，如 jobs/etl.py（Web 在文件管理器上传/选择文件并隐藏该字段；API/CLI 仍填逻辑相对路径）；扩展名必须与 language 匹配：Python .py；JavaScript .js/.mjs/.cjs；TypeScript .ts/.mts/.cts。禁止绝对路径、.. 与反斜杠',
            placeholder: 'jobs/etl.py',
            'x-help': '个人资源目录内的模块路径，如 jobs/etl.py；Web 可直接上传或选择文件。',
          }),
          entry: text('入口函数', {
            minLength: 1,
            description: '模块内的入口名（支持点号属性路径，如 main、Task.run、default）。Python 入口签名为 fn(params)，兼容零参与 **params；JavaScript/TypeScript 入口为导出函数，接收 params，返回 Promise 会自动 await',
            default: 'main',
            placeholder: 'main',
            'x-help': '入口函数名，如 main 或 Task.run；需在代码中定义。',
          }),
          params: { type: 'object', title: '函数参数', description: '传给入口函数的参数对象；运行器先对整份配置做 \${...} 插值（整串引用保持类型），最后与 scope 合并并覆盖同名键', 'x-help': '传给入口函数的参数（键值对）；与上游同名时以这里为准。' },
          output_keys: {
            type: 'array',
            title: '产出声明',
            items: { type: 'string', minLength: 1 },
            description: '仅用于校验期的产出键声明（不裁剪实际返回输出）；用于补充 rows_affected/_result 之外的字段',
            'x-help': '可选：声明额外输出字段用于校验，如 ["rows"]；不裁剪实际返回。',
          },
          pass_context: {
            type: 'boolean',
            title: '合并上下文',
            default: true,
            description: '默认 true：把扁平 scope（params、上游命名空间、内置变量）合并进函数 params；false：只传 params 配置（仍注入 _eps）',
            'x-help': '默认开启：把参数和上游数据一起传给入口函数。',
          },
          timeout_seconds: { type: 'number', minimum: 0, title: '超时秒数', default: 0, description: '0 或不填表示不额外计时（仅受运行器节点超时/取消信号约束）；大于 0 时超时抛错', 'x-help': '超时秒数；0 表示不限时（沿用作业超时）。' },
          test_mode: {
            type: 'string',
            enum: ['execute', 'check', 'skip'],
            default: 'skip',
            title: '测试通道模式',
            description: 'skip（默认，只返回预览不执行）、execute（测试通道执行入口函数）、check（只导入模块并确认入口为可调用函数，不调用入口；模块顶层代码会被执行，不是纯语法检查）',
            'x-help': '测试通道：skip 只预览（默认）/ execute 执行入口 / check 检查入口。',
          },
        },
        ['module_path', 'entry'],
      ),
      outputs: ['rows_affected', '_result'],
      docs: `# 代码

按所选语言（Python、JavaScript 或 TypeScript）运行个人资源目录中的代码文件，适合编写可复用的数据处理逻辑。

## 语言与运行环境

- **语言**：可选 Python、JavaScript 或 TypeScript，默认 Python。请按代码文件的实际语言选择。
- **运行环境**：每种语言可以使用默认环境，也可以选择管理员另外配置的运行时（例如另一个版本的 Node.js）；切换语言后会重置为默认环境，请重新选择。
- **TypeScript**：由 Node 24 直接转换并执行，支持类型注解、\`interface\`、\`type\`、\`enum\`；不支持 tsconfig 的路径别名（path alias，例如 \`@/xxx\`）与 JSX/TSX，请使用相对导入。
- **JavaScript**：由 Node.js 直接运行；Python 由 Python 解释器加载模块并调用入口函数。

## 使用方式

- 填写代码文件在个人资源目录内的相对路径，以及要调用的入口函数或导出函数名（Python 示例：\`main\`；JavaScript/TypeScript 可导出默认函数或名为 \`run\` 的函数）。
- 入口函数接收一个参数对象；默认会把上游数据合并进来，同名时以「函数参数」为准。
- 返回值会作为节点输出：Python 返回字典时原样输出；JavaScript/TypeScript 返回对象时作为输出；返回其他值时放在 \`_result\` 中。
- 代码文件可在控制台的文件管理中上传、选择与在线编辑。

## 试运行与超时

- 试运行默认只返回预览（skip）；可以在「测试通道模式」里选择执行入口函数或只检查入口；正式运行不受这个选项影响。
- 超时或手动停止时会终止运行代码的进程。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.script',
      category: '通用',
      displayName: '脚本',
      description: '按所选语言运行当前执行用户个人资源目录中的脚本（ctx.userAssets 优先，缺失不回退全局）：Python（.py，由 Python 解释器执行）、JavaScript（.js/.mjs/.cjs，由 Node.js 执行）、TypeScript（.ts/.mts/.cts，由 Node.js 类型转换运行，需 Node.js >= 24），输出 returncode/stdout/stderr/json；测试通道按 test_mode 做语法检查（默认）、跳过或执行',
      version: GENERAL_VERSION,
      configSchema: objectSchema(
        {
          language: {
            type: 'string',
            enum: ['python', 'javascript', 'typescript'],
            default: 'python',
            title: '语言',
            'x-enum-labels': { python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' },
            description: '按所选语言运行：python（Python 模块/脚本）、javascript（Node.js ESM）、typescript（Node.js 类型转换运行，需 Node.js >= 24）',
            'x-help': '按脚本/模块扩展名选择语言；TypeScript 需 Node.js 24+，默认 Python。',
          },
          runtime: {
            type: 'string',
            title: '运行环境',
            default: '',
            'x-widget': 'runtime-environment',
            description: '留空使用该语言的默认运行环境；可选择管理员配置的运行环境（如 Python 虚拟环境或指定 Node.js）',
            'x-help': '留空使用默认环境；也可选管理员配置的环境。',
          },
          path: text('脚本路径', {
            minLength: 1,
            description: '执行用户个人资源目录内的脚本逻辑相对路径，如 scripts/job.py（Web 在文件管理器上传/选择文件并隐藏该字段；API/CLI 仍填逻辑相对路径）；扩展名必须与 language 匹配：Python .py；JavaScript .js/.mjs/.cjs；TypeScript .ts/.mts/.cts。禁止绝对路径、.. 与反斜杠',
            placeholder: 'scripts/job.py',
            'x-help': '个人资源目录内的脚本路径，如 scripts/job.py；Web 可直接上传或选择文件。',
          }),
          args: {
            type: 'array',
            title: '脚本参数',
            description: '传给脚本的命令行参数，默认 []',
            'x-help': '传给脚本的命令行参数（每项一个），如 --date \${bizDate}。',
            items: { type: 'string' },
          },
          pass_params_env: {
            type: 'boolean',
            title: '注入参数环境变量',
            default: false,
            description: '默认 false：不注入业务参数（仍注入 EPS_JOB_CODE、EPS_RUN_SEQ、EPS_NODE_KEY、EPS_CHANNEL）；显式开启 true 时按 params_env_keys 白名单注入 EPS_PARAM_<大写>，列表为空时保留旧行为注入全部合法键',
            'x-help': '默认关闭；开启后按 params_env_keys 白名单注入参数环境变量。',
          },
          params_env_keys: {
            type: 'array',
            items: { type: 'string' },
            default: [],
            title: '注入的参数键',
            description: 'pass_params_env=true 时只注入这些参数/上游键（大小写敏感匹配原名）；键必须是合法环境变量标识符（字母或下划线开头，仅字母数字下划线）；列表为空时注入全部合法键（兼容旧行为，建议显式列出）',
            'x-help': '只注入这些键到 EPS_PARAM_*；留空则注入全部合法键。',
          },
          timeout_seconds: { type: 'number', minimum: 0, title: '超时秒数', default: 0, description: '大于 0 时作为节点级超时并抛错；0 或不填表示只受运行器节点超时/取消信号约束', 'x-help': '超时秒数；0 表示不限时（沿用作业超时）。' },
          parse_stdout_json: {
            type: 'boolean',
            title: '解析 stdout JSON',
            default: false,
            description: '默认 false；开启后把 stdout 最后一行解析为 JSON 对象才放入 json，否则 json 为 null',
            'x-help': '开启后把 stdout 最后一行解析为 JSON，供下游使用。',
          },
          test_mode: {
            type: 'string',
            enum: ['syntax_check', 'skip', 'run'],
            default: 'syntax_check',
            title: '测试通道模式',
            description: 'syntax_check（默认，只做所选语言的语法检查，不执行脚本）、skip（跳过并返回预览）、run（测试通道真实运行脚本；returncode 非 0 时返回 ok:false）',
            'x-help': '试运行默认只做语法检查；run 会真实执行，skip 只预览。',
          },
        },
        ['path'],
      ),
      outputs: ['returncode', 'stdout', 'stderr', 'json'],
      docs: `# 脚本

按所选语言（Python、JavaScript 或 TypeScript）用对应解释器运行个人资源目录中的脚本文件，适合执行现成的脚本，并读取它的退出码与输出。

## 语言与运行环境

- **语言**：可选 Python、JavaScript 或 TypeScript，默认 Python。
- **运行环境**：可以为这个节点单独选择运行环境（例如另一个版本的 Node.js），留空使用该语言的默认环境；切换语言后会重置为默认环境，请重新选择。
- **TypeScript**：由 Node 24 直接转换并执行，支持类型注解、\`interface\`、\`type\`、\`enum\`；不支持 tsconfig 的路径别名（path alias，例如 \`@/xxx\`）与 JSX/TSX，请使用相对导入。
- **JavaScript** 由 Node.js 直接运行；**Python** 由 Python 解释器运行。

## 使用方式

- 把脚本放在个人资源目录中，填写相对路径，例如 \`scripts/example/run.py\`、\`scripts/example/run.js\` 或 \`scripts/example/run.ts\`。
- 可以按顺序传入命令行参数；开启「注入参数环境变量」后按白名单把参数写成环境变量（\`EPS_PARAM_<参数名大写>\`）供脚本读取。
- 输出包括退出码、标准输出与错误输出。开启「把最后一行输出解析为 JSON」后，还会把标准输出最后一行解析出的 JSON 对象放在「json」中。

## 试运行与正式运行

- 试运行默认只检查脚本语法，不执行脚本；也可以选择只返回预览，或真正执行脚本。正式运行会真正执行脚本，退出码非 0 时节点失败。
- 超时或手动停止时会终止运行脚本的进程。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.command',
      category: '通用',
      displayName: '命令',
      description: '通过子进程运行命令（数组 argv 或 shlex 拆分的字符串，也可经 shell 执行），输出 returncode/stdout/stderr/success/elapsed_ms；非零退出码不抛错',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '命令节点配置',
        required: ['command'],
        properties: {
          command: {
            anyOf: [
              { type: 'string', minLength: 1 },
              { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
            ],
            title: '命令',
            description: '字符串或字符串数组。shell=false（默认）时：数组即 argv，字符串按 shlex 规则拆分。shell=true 时字符串整条交给平台 shell；数组会被安全转义后拼接',
            'x-help': '要执行的命令，如 echo hello；多个参数可逐项填写。',
          },
          shell: {
            type: 'boolean',
            title: '使用 shell',
            default: false,
            description: '默认 false（直接 spawn，不经过 shell）；true 时通过平台 shell 执行',
            'x-help': '默认关闭直接执行；开启后经系统 shell 运行，可用管道等语法。',
          },
          allow_shell_injection: {
            type: 'boolean',
            title: '允许 shell 元字符',
            default: false,
            description: '默认 false：shell=true 且 command 为字符串时，包含 ; & | ` $ ( ) { } < > 换行等危险字符会报错；设为 true 放行',
            'x-help': '默认关闭并拦截危险元字符；仅可信命令需要 shell 语法时开启。',
          },
          cwd: {
            type: 'string',
            title: '工作目录',
            description: '为空使用默认工作目录；填写时必须是资产根目录（EPS_ASSETS_DIR）内的相对路径，或位于资产根内的绝对路径',
            'x-help': '命令工作目录：相对代码资源目录，如 scripts；留空为根目录。',
          },
          env: {
            type: 'object',
            title: '环境变量',
            description: '字符串键值对；另注入 EPS_JOB_CODE、EPS_RUN_SEQ、EPS_NODE_KEY、EPS_CHANNEL',
            'x-help': '附加环境变量（键值对）；值可用 \${params.x} 这类变量。',
          },
          timeout_seconds: {
            type: 'number',
            minimum: 0,
            title: '超时秒数',
            default: 600,
            description: '默认 600；0 表示不额外计时（仅受运行器节点超时/取消信号约束）；超时抛错并终止进程树',
            'x-help': '超时秒数（默认 600）；0 表示不限时。',
          },
          parse_stdout_json: {
            type: 'boolean',
            title: '解析 stdout JSON',
            default: false,
            description: '默认 false；开启后取 stdout 最后一行解析为 JSON 对象写入 json（解析失败为 null），并在 outputs 中声明 json',
            'x-help': '开启后把 stdout 最后一行解析为 JSON，供下游使用。',
          },
          test_mode: {
            type: 'string',
            enum: ['skip', 'run'],
            default: 'skip',
            title: '测试通道模式',
            description: 'skip（默认，只返回预览不执行）或 run（测试通道真实执行；success=false 时返回 ok:false 判节点失败）',
            'x-help': 'skip 默认只预览不执行；run 会在试运行时真实执行命令。',
          },
        },
      },
      outputs: ['returncode', 'stdout', 'stderr', 'success', 'elapsed_ms'],
      docs: `# 命令

通过子进程运行命令，用于文件整理、归档等运维动作。

- 正式运行会真正执行命令并修改系统状态。
- 测试通道默认只预览结果，不执行命令；可在「测试通道模式」选择 run 真实执行。
- 提示：命令中包含 \`exit 1\` 时，本演示环境会模拟执行失败，便于验证失败与重试流程。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.file_list',
      category: '通用',
      displayName: '列出文件',
      description: '列出当前用户个人资源目录下的文件与子目录，输出 files 与 count；只读，不读取文件内容',
      version: GENERAL_VERSION,
      configSchema: objectSchema({
        dir: { type: 'string', default: '', title: '目录', description: '个人资源目录下的相对子目录；空字符串表示根目录', 'x-help': '个人资源目录内的相对子目录，留空表示根目录。' },
        recursive: { type: 'boolean', default: false, title: '递归', description: '是否递归列出子目录', 'x-help': '开启后递归列出所有子目录。' },
        max_entries: { type: 'integer', minimum: 1, maximum: 10000, default: 1000, title: '最多条目数', description: '最多返回的条目数（1–10000，默认 1000）', 'x-help': '最多返回的条目数，默认 1000。' },
      }),
      outputs: ['files', 'count'],
      docs: `## 列出文件（general.file_list）

- 路径限定在当前执行用户的个人资源目录内；不跟随符号链接。
- 输出 \`{ files: [{ path, name, type: "file" | "dir", size, mtime }], count }\`，按路径排序；目录的 \`size\` 为 0。
- \`dir\` 默认空字符串表示根目录；\`recursive\` 默认 false；\`max_entries\` 默认 1000，超过后截断并记录日志。
- 纯读取节点（\`sideEffects: false\`）：测试通道同样执行读取。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.file_read',
      category: '通用',
      displayName: '读取文件',
      description: '读取当前用户个人资源目录中的文本/JSON/CSV/JSONL 文件，输出 content/json/rows 等；只读，不执行文件内容',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '读取文件配置',
        required: ['path'],
        properties: {
          path: { type: 'string', minLength: 1, title: '文件路径', description: '个人资源目录下的相对文件路径（禁止绝对路径、..、反斜杠）', 'x-help': '个人资源目录下的相对路径，如 reports/data.json。', placeholder: 'reports/data.json' },
          format: { type: 'string', enum: ['text', 'json', 'csv', 'jsonl'], default: 'text', title: '格式', description: 'text 返回 content（严格 UTF-8，拒绝 NUL 与无效字节）；json 返回解析后的 json；csv 返回 rows/columns/rowcount（拒绝未引号字段引号）；jsonl 每行一个对象返回 rows/rowcount', 'x-help': 'text / json / csv / jsonl；csv/jsonl 输出标准 rows。' },
          csv_delimiter: { type: 'string', default: ',', title: 'CSV 分隔符', description: 'format=csv 时的单字符分隔符，默认逗号', 'x-help': 'CSV 分隔符；默认逗号。' },
          max_bytes: { type: 'integer', minimum: 1, maximum: 50000000, default: 5000000, title: '最大字节数', description: '读取文件大小上限（字节，默认 5,000,000，最大 50,000,000）', 'x-help': '读取大小上限，默认 5MB，最大 50MB。' },
        },
      },
      outputs: ['content', 'size', 'path'],
      docs: `## 读取文件（general.file_read）

- 路径限定在当前执行用户的个人资源目录内；读取前校验真实路径仍在根目录内，不跟随指向目录外的符号链接。
- \`format=text\`：输出 \`{ content, size, path }\`；\`json\`：输出 \`{ json, size, path }\`；\`csv\`：首行为表头，输出 \`{ rows: 对象数组, columns, rowcount, size, path }\`；\`jsonl\`：每个非空行一个 JSON 对象，输出 \`{ rows, rowcount, size, path }\`。
- \`max_bytes\` 默认 5,000,000，超出前拒绝读取；\`csv_delimiter\` 必须是单个字符。
- 纯读取节点（\`sideEffects: false\`）：测试通道同样执行读取。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.file_write',
      category: '通用',
      displayName: '写入文件',
      description: '把文本/JSON/CSV/JSONL 写入当前用户个人资源目录中的文件，支持覆盖、追加与原子替换；默认不覆盖限制可配',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '写入文件配置',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', minLength: 1, title: '文件路径', description: '个人资源目录下的相对文件路径（禁止绝对路径、..、反斜杠）', 'x-help': '个人资源目录下的相对路径，如 reports/out.json。', placeholder: 'reports/out.json' },
          content: { type: ['string', 'object', 'array'], format: 'textarea', title: '写入内容', description: 'text 需字符串；json 可为对象/数组/JSON 字符串；csv 为对象数组（或二维数组 + columns）；jsonl 为对象数组', 'x-help': '写入内容；json/csv/jsonl 接收对象或数组（可用 \${...} 模板）。' },
          format: { type: 'string', enum: ['text', 'json', 'csv', 'jsonl'], default: 'text', title: '格式', description: 'text 原样写入；json 美化 JSON；csv 按表头写对象数组，或二维数组配合 columns；jsonl 每行一个对象', 'x-help': 'text / json / csv / jsonl；默认 text。' },
          columns: { type: 'array', items: { type: 'string' }, default: [], title: 'CSV 列顺序', description: 'format=csv 时的列顺序；为空时按对象键首次出现顺序', 'x-help': 'CSV 列顺序；留空按对象键顺序。' },
          csv_delimiter: { type: 'string', default: ',', title: 'CSV 分隔符', description: 'format=csv 时的单字符分隔符，默认逗号', 'x-help': 'CSV 分隔符；默认逗号。' },
          append: { type: 'boolean', default: false, title: '追加写入', description: 'true 追加到文件末尾（json 格式不支持追加）；false 覆盖写', 'x-help': 'true 追加到末尾，false 覆盖；JSON 不支持追加。' },
          overwrite: { type: 'boolean', default: true, title: '允许覆盖', description: 'append=false 且 overwrite=false 时，目标文件已存在会报错', 'x-help': '覆盖写时是否允许覆盖已存在文件；默认允许。' },
        },
      },
      outputs: ['path', 'bytes_written', 'format', 'appended'],
      docs: `## 写入文件（general.file_write）

- 路径限定在当前执行用户的个人资源目录内；父目录不存在时逐级创建，创建前拒绝任何符号链接父目录/文件父路径；不允许覆盖符号链接/目录。
- \`format=text\`：\`content\` 需为字符串；\`json\`：对象/数组/JSON 字符串美化写入；\`csv\`：\`content\` 为对象数组（或二维数组 + \`columns\`）；\`jsonl\`：\`content\` 为对象数组。
- \`append=true\` 追加写入：\`format=json\` 不允许追加；CSV 追加不重复写表头并校验已有表头；JSONL 追加会校验已有内容并在缺少换行时补齐。
- 覆盖写采用同目录临时文件 + rename 原子替换；输出 \`{ path, bytes_written, format, appended }\`。
- \`sideEffects=true\`：测试通道只校验配置、格式、列与内容并返回预览，不读取/写入文件。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.rows_transform',
      category: '通用',
      displayName: '表格行变换',
      description: '对对象数组 rows 做过滤、选列、重命名、类型转换、排序、去重与截断，输出标准 { rows, columns, rowcount }；纯计算节点',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '行变换配置',
        required: ['rows'],
        properties: {
          rows: { type: ['string', 'array'], format: 'textarea', items: { type: 'object' }, title: '输入行数组', description: '上游对象数组模板（例如 \${query.data.rows}）或合法 JSON 数组；每行必须是对象', 'x-help': '上游 rows 模板，如 \${query.data.rows}；解析后须为对象数组。', placeholder: '\${query.data.rows}' },
          select: { type: 'array', items: { type: 'string' }, default: [], title: '选择/排序列', description: '只保留并按此顺序输出这些列（作用于原始列名，先于 rename）；为空保留全部列', 'x-help': '只保留这些列并按此顺序；留空保留全部。' },
          rename: { type: 'object', additionalProperties: { type: 'string' }, default: {}, title: '列重命名', description: '{ 旧列名: 新列名 }；重命名后列冲突会报错', 'x-help': '{ "旧列": "新列" } 映射；重命名后不能重名。' },
          cast: { type: 'object', additionalProperties: { type: 'string', enum: ['string', 'number', 'boolean', 'date'] }, default: {}, title: '类型转换', description: '{ 列名: string|number|boolean|date }；null 保持 null；date 输出毫秒时间戳，支持 YYYY-MM-DD、YYYY-MM-DD HH:mm[:ss[.SSS]] 以及带 Z/±HH:mm 偏移的 ISO 时间，无时区输入按 timezone 解析；数字时间戳 ≥1e12 按毫秒、1e6–1e12 按秒（1970–9999 年），其他或非法日期直接报错', 'x-help': 'date 输出毫秒时间戳；支持带毫秒、Z/偏移与配置时区。' },
          filter: { type: 'array', items: { type: 'object' }, default: [], title: '行过滤条件', description: '按 AND 组合的条件数组：[{ column, op, value? }]；op 支持 eq/ne/gt/gte/lt/lte/contains/not_empty/in；缺列、未知 op 或 in 的 value 非数组会报错', 'x-help': 'AND 条件：[{column,op,value}]；op 如 eq/ne/gt/contains/in。' },
          sort: { type: 'array', items: { type: 'object' }, default: [], title: '排序', description: '排序数组：[{ column, desc? }]；支持多列，稳定排序，空值排最后', 'x-help': '[{column, desc}] 多列稳定排序；空值最后。' },
          dedupe_by: { type: 'array', items: { type: 'string' }, default: [], title: '去重键', description: '按这些列的值去重，保留首次出现的行；为空不去重', 'x-help': '按这些列去重，保留首次出现；留空不去重。' },
          limit: { type: 'integer', minimum: 0, title: '最多保留行数', description: '变换完成后截断到前 N 行（0 表示空结果）；省略不限制', 'x-help': '最终最多保留多少行；省略不限制。' },
          timezone: { type: 'string', default: 'Asia/Shanghai', title: '日期转换时区', description: 'cast 为 date 时把无时区日期字符串按此 IANA 时区解释；默认 Asia/Shanghai', 'x-help': 'date 转换的 IANA 时区，默认 Asia/Shanghai。' },
          preview_limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, title: '测试预览行数', description: '测试通道返回前 N 行预览（默认 20）；纯计算节点不截断真实测试输出', 'x-help': '测试通道预览提示使用，最多 200；默认 20。' },
        },
      },
      outputs: ['rows', 'columns', 'rowcount'],
      docs: `## 表格行变换（general.rows_transform）

输入 \`rows\`（对象数组），输出标准 \`{ rows: 对象数组, columns: 列名数组, rowcount: 行数 }\`；处理顺序固定：\`filter\` → \`select\` → \`rename\` → \`cast\` → \`sort\` → \`dedupe_by\` → \`limit\`。

- \`filter\`：AND 条件 \`{ column, op, value? }\`，op 支持 \`eq/ne/gt/gte/lt/lte/contains/not_empty/in\`；\`in\` 的 value 必须是数组。
- \`select\`：按原始列名保留并排序；\`rename\`：\`{ 旧列: 新列 }\`；\`cast\`：\`string|number|boolean|date\`，date 转毫秒时间戳并按 \`timezone\` 解释无时区输入。
- \`sort\`：多列稳定排序、空值排最后；\`dedupe_by\` 保留首次出现；\`limit\` 为 0 返回空结果。
- 缺失/非法列、类型转换失败会抛错并指出列或行号，不静默跳过。
- 纯计算节点（\`sideEffects: false\`）：测试通道执行真实变换并返回完整结果。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.job_call',
      category: '通用',
      displayName: '调用作业',
      description: '同步调用另一个作业（子流程/子作业），传 params 并等待完成后返回其节点输出；支持循环调用与嵌套深度保护；测试通道默认只预览',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '调用作业配置',
        required: ['job_code'],
        properties: {
          job_code: { type: 'string', minLength: 1, title: '目标作业', description: '被调用作业的 code；正式运行调用其最新已发布修订，测试通道（test_mode=run）调用其当前草稿的测试运行', 'x-help': '要调用的作业 code；正式运行使用其最新已发布修订。', placeholder: 'common_report' },
          params: { type: 'object', default: {}, title: '传给子作业的参数', description: '对象；会与子作业 defaultParams 合并后传给子作业，最终结果通过 outputs 返回', 'x-help': '传给子作业的参数对象；可用 \${...} 模板。' },
          timeout_seconds: { type: 'number', minimum: 0, maximum: 7200, default: 300, title: '等待超时（秒）', description: '等待子作业完成的最长秒数（默认 300，0 表示使用默认 300）；超时会停止子作业并报错', 'x-help': '等待子作业完成的最长秒数，默认 300；超时会停止子作业。' },
          test_mode: { type: 'string', enum: ['skip', 'run'], default: 'skip', title: '测试通道行为', description: 'skip（默认）测试通道只预览不调用；run 测试通道以测试模式调用子作业（不会触发正式运行）', 'x-help': '测试通道：skip 只预览；run 用测试模式真实调用子作业。' },
        },
      },
      outputs: ['job_code', 'run_seq', 'status', 'outputs'],
      docs: `## 调用作业（general.job_call）

同步调用另一个作业，传 \`params\` 并等待完成。正式运行调用子作业的最新已发布修订；测试通道 \`test_mode=run\` 时以测试模式调用子作业当前草稿，\`test_mode=skip\`（默认）只预览。

- 输出 \`{ job_code, run_seq, status: "success", outputs }\`；\`outputs\` 是子作业各节点输出按 \`nodeKey\` 的映射。
- \`params\` 与子作业 defaultParams 合并；\`timeout_seconds\` 默认 300，超时会停止子作业并抛错；父节点取消会取消子作业。
- 运行时阻止循环调用与超过 8 层的嵌套；子作业失败/取消会抛错并带出子作业编号与错误。
- \`sideEffects=true\`：测试通道默认只预览；需试跑子流程时设置 \`test_mode=run\`。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.foreach',
      category: '通用',
      displayName: '遍历调用作业',
      description: '按 items 数组逐项同步调用同一个作业，把当前项与下标注入 params 并收集每项结果；顺序执行，失败即停止；测试通道默认只预览',
      version: GENERAL_VERSION,
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '遍历调用作业配置',
        required: ['items', 'job_code'],
        properties: {
          items: { type: ['string', 'array'], format: 'textarea', title: '遍历数组', description: '数组模板（如 \${query.data.rows}）或 JSON 数组；每一行/每个元素调用一次子作业', 'x-help': '要遍历的数组模板，如 \${query.data.rows}；每项调用一次子作业。', placeholder: '\${query.data.rows}' },
          job_code: { type: 'string', minLength: 1, title: '子作业 code', description: '每一项调用该作业；正式运行使用最新已发布修订，测试通道 test_mode=run 使用草稿测试运行', 'x-help': '每一项调用的作业 code；正式运行用最新已发布修订。', placeholder: 'process_one_item' },
          params: { type: 'object', default: {}, title: '公共参数', description: '每项都会合并公共参数，再注入当前项（item_param）和下标（index_param）', 'x-help': '每项共用的参数对象；可用模板。' },
          item_param: { type: 'string', default: 'item', title: '当前项参数名', description: '当前元素写入子作业 params 的键名，默认 item', 'x-help': '当前元素存放在子作业 params 的键名，默认 item。' },
          index_param: { type: 'string', default: 'index', title: '下标参数名', description: '当前元素下标（从 0 开始）写入子作业 params 的键名，默认 index', 'x-help': '当前下标存放在子作业 params 的键名，默认 index。' },
          max_items: { type: 'integer', minimum: 1, maximum: 1000, default: 100, title: '最多遍历项数', description: 'items 数量超过此值时拒绝执行（1–1000，默认 100）', 'x-help': '最多允许遍历多少项，默认 100；超过直接报错。' },
          timeout_seconds: { type: 'number', minimum: 0, maximum: 7200, default: 300, title: '每项等待超时（秒）', description: '每个子作业的等待超时（默认 300；0 使用默认 300）；超时停止当前子作业并报错', 'x-help': '每个子作业的等待超时秒数，默认 300。' },
          test_mode: { type: 'string', enum: ['skip', 'run'], default: 'skip', title: '测试通道行为', description: 'skip（默认）只预览不调用；run 以测试模式依次真实调用每个子作业', 'x-help': '测试通道：skip 只预览；run 依次用测试模式调用子作业。' },
        },
      },
      outputs: ['job_code', 'count', 'results'],
      docs: `## 遍历调用作业（general.foreach）

按 \`items\` 数组逐项同步调用子作业；每项把公共 \`params\`、当前元素（键为 \`item_param\`，默认 \`item\`）和下标（键为 \`index_param\`，默认 \`index\`，从 0 开始）合并为该子作业参数。

- 输出 \`{ job_code, count, results: [{ index, job_code, run_seq, status: "success", outputs }] }\`。
- 顺序执行，任一项失败/取消/超时即停止并抛出带 index 的错误；运行时阻止循环调用与超过 8 层嵌套。
- \`items\` 支持数组模板或 JSON 数组；数量超过 \`max_items\`（默认 100，最大 1000）时在调用第一个子作业前报错。
- \`sideEffects=true\`：测试通道默认 \`test_mode=skip\` 只校验数组/数量并返回前 20 项预览；\`test_mode=run\` 时以测试模式逐项真实调用。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: GENERAL_PLUGIN, version: GENERAL_VERSION },
    },
    {
      code: 'general.wait_external',
      category: '通用',
      displayName: '等待外部回调',
      description: '暂停流程等待外部系统回调；超时后节点失败，运行被停止时立即取消。',
      version: '1.0.0',
      configSchema: objectSchema(
        {
          token: text('回调标识', { description: '外部系统回调时携带的标识，需要全局唯一。', placeholder: 'order-sync-001', 'x-help': '全局唯一；外部回调时带回' }),
          timeoutSeconds: integer('等待超时（秒）', { default: 3600, minimum: 1, maximum: 86400 }),
        },
        ['token'],
      ),
      outputs: ['payload'],
      docs: `# 等待外部回调

节点进入等待状态后不会占用执行线程，适合等待外部批处理完成。

- 收到回调后输出回调负载；
- 超过 \`timeoutSeconds\` 未收到回调则节点失败；
- 运行被停止时节点立即取消。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: null,
    },
    {
      code: 'alerts.notify',
      category: '告警',
      displayName: '告警',
      description: '按固定平台文案向飞书群聊、飞书个人或 Webhook 发送多通道运行告警；支持流程节点与 Hook，测试运行也会真实发送',
      version: '1.0.0',
      configSchema: {
        type: 'object',
        additionalProperties: false,
        title: '告警配置',
        required: ['channels'],
        properties: {
          channels: {
            type: 'array',
            minItems: 1,
            maxItems: 20,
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
      outputs: ['ok', 'sent', 'failed', 'results'],
      docs: `# 告警

按平台固定文案向一个或多个渠道发送运行告警。可用于流程节点和作业级 Hook。

- \`channels\`（必填）：1–20 个渠道对象，每项 \`{ type, target }\`；消息文案由平台固定生成，不提供正文、卡片、模板或密钥配置。
- 渠道类型：\`feishu_group\`（群 chat_id）、\`feishu_user\`（邮箱或 open_id）、\`webhook\`（http/https 地址）。
- 有副作用，但测试运行也会真实发送告警（固定文案标记「测试运行」）；启用前请确认测试渠道不会打扰无关人员。
- 输出 \`{ ok, sent, failed, results }\`。`,
      sideEffects: true,
      scopes: ['flow', 'hook'],
      runInTestMode: true,
      available: true,
      error: null,
      plugin: { name: ALERTS_PLUGIN, version: '1.0.0' },
    },
    {
      code: 'general.webhook_notify',
      category: '通知',
      displayName: 'Webhook 通知',
      description: '向外部 Webhook 地址推送作业运行通知；正式运行会真正发送。',
      version: '1.2.0',
      configSchema: objectSchema(
        {
          endpoint: text('通知地址', { description: '接收通知的 HTTPS 地址。', placeholder: 'https://hooks.example.com/notify', 'x-help': '正式运行会真正发出通知' }),
          template: text('消息模板', {
            format: 'textarea',
            default: '作业 {{job.name}} 运行 {{run.status}}',
            description: '支持 {{job.name}}、{{run.status}} 等占位符。',
          }),
          levels: {
            type: 'array',
            title: '通知级别',
            description: '选择需要发送通知的运行结果级别。',
            items: { type: 'string', enum: ['success', 'failed', 'interrupted'] },
            default: ['failed'],
          },
        },
        ['endpoint'],
      ),
      outputs: ['delivered', 'statusCode'],
      docs: `# Webhook 通知

把运行结果推送到外部 Webhook。

## 测试模式

测试模式下不发送真实请求，仅返回 \`delivered: true\` 的预览结果。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: NOTIFY_PLUGIN, version: '1.2.0' },
    },
    {
      code: 'notify.email',
      category: '通知',
      displayName: '邮件通知',
      description: '通过已配置的 SMTP 服务发送邮件通知。',
      version: '1.2.0',
      configSchema: objectSchema(
        {
          recipients: {
            type: 'array',
            title: '收件人',
            description: '收件人邮箱地址列表。',
            'x-help': '正式运行会真正发送邮件',
            items: { type: 'string' },
          },
          subject: text('邮件主题', { default: '作业运行通知' }),
          body: text('邮件正文', { format: 'textarea', description: '支持 Markdown 文本。' }),
        },
        ['recipients', 'subject'],
      ),
      outputs: ['sent', 'messageId'],
      docs: `# 邮件通知

通过平台保存的邮箱发信配置发送邮件，界面不会向你索取邮箱密码。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: NOTIFY_PLUGIN, version: '1.2.0' },
    },
    {
      code: 'acme.metrics.aggregate',
      category: '数据',
      displayName: '指标聚合',
      description: '按维度与时间粒度聚合指标数据集，输出聚合行与行数。',
      version: '1.2.0',
      configSchema: objectSchema(
        {
          source: text('数据来源', { enum: ['orders', 'payments', 'inventory'], default: 'orders' }),
          granularity: text('聚合粒度', { enum: ['hour', 'day', 'week'], default: 'day' }),
          dimensions: {
            type: 'array',
            title: '分组维度',
            description: '可添加多个分组字段，例如 region、channel。',
            items: { type: 'string' },
          },
          filters: { type: 'object', title: '过滤条件', description: 'JSON 对象，例如 {"status": "paid"}。' },
          includeEmpty: bool('保留空分组', { default: false }),
          limit: integer('最大返回行数', { default: 1000, minimum: 1, maximum: 100000 }),
        },
        ['source'],
      ),
      outputs: ['rows', 'rowCount'],
      docs: `# 指标聚合

按 \`dimensions\` 与 \`granularity\` 对指定数据来源做聚合。

## 示例

\`\`\`json
{
  "source": "orders",
  "granularity": "day",
  "dimensions": ["region", "channel"],
  "filters": { "status": "paid" },
  "limit": 1000
}
\`\`\``,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: METRICS_PLUGIN, version: '1.2.0' },
    },
    {
      code: 'acme.metrics.compare',
      category: '数据',
      displayName: '同环比计算',
      description: '对聚合结果计算同比或环比，输出当前值、对比值与比值。',
      version: '1.2.0',
      configSchema: objectSchema(
        {
          metric: text('指标编码', { default: 'gmv', placeholder: 'gmv' }),
          period: text('对比周期', { enum: ['day', 'week', 'month'], default: 'day' }),
        },
        ['metric'],
      ),
      outputs: ['current', 'previous', 'ratio'],
      docs: `# 同环比计算

基于上游聚合结果的 \`rows\` 计算对比周期数据；上游为空时输出 \`ratio: null\`。`,
      sideEffects: false,
      available: true,
      error: null,
      plugin: { name: METRICS_PLUGIN, version: '1.2.0' },
    },
    {
      code: 'acme.export.excel',
      category: '数据',
      displayName: '导出 Excel',
      description: '把上游数据导出为 Excel 文件；正式运行会真正写入导出目录。',
      version: '1.0.0',
      configSchema: objectSchema(
        {
          filename: text('文件名', { default: 'report.xlsx', placeholder: 'report.xlsx', 'x-help': '正式运行会写入导出文件' }),
          sheetName: text('工作表名称', { default: '数据' }),
          columns: {
            type: 'array',
            title: '导出列',
            description: '要导出的列定义，可增删多项。',
            items: objectSchema(
              {
                field: text('字段'),
                header: text('列标题'),
              },
              ['field', 'header'],
            ),
          },
          overwrite: bool('覆盖同名文件', { default: false }),
        },
        ['filename'],
      ),
      outputs: ['filePath', 'rowCount'],
      docs: `# 导出 Excel

把上游的 \`rows\` 写为 \`.xlsx\` 文件并保存到系统导出目录。试运行只返回预览路径，不写入文件。`,
      sideEffects: true,
      available: true,
      error: null,
      plugin: { name: EXPORT_PLUGIN, version: '1.0.0' },
    },
    {
      code: 'acme.warehouse.lookup',
      category: '数据',
      displayName: '仓库查询',
      description: '按查询键读取仓储记录（所属插件当前处于异常状态）。',
      version: '0.9.0',
      configSchema: objectSchema({ query: text('查询键', { placeholder: 'SKU-0001' }) }, ['query']),
      outputs: ['record'],
      docs: `# 仓库查询

该节点由插件 \`${WAREHOUSE_PLUGIN}\` 提供。插件启用失败时该节点不可用，请到插件管理切换版本或联系插件提供方。`,
      sideEffects: false,
      available: false,
      error: `提供这个节点的插件 ${WAREHOUSE_PLUGIN} 启用失败：加载时缺少必要组件（./connector.js）。可到插件管理中切换版本或联系插件提供方。`,
      plugin: { name: WAREHOUSE_PLUGIN, version: '0.9.0' },
    },
  ]
  return nodes.map(mockNodeType)
}

/* ------------------------------- 状态与种子 ------------------------------- */

interface MockSession {
  username: string
  csrfToken: string
}

interface MockJobRecord {
  code: string
  enabled: boolean
  /** 负责人用户名；空字符串表示未指定（仅管理员可操作）。 */
  owner: string
  authorizations: Array<{ username: string; grantedBy: string | null; createdAt: string }>
  draft: JobDraft
  revisions: JobRevision[]
  updatedAt: string
  createdAt: string
  webhookConfigured: boolean
  lastSeq: number
  nextRevId: number
}

interface SimNode {
  remaining: number
  total: number
  forceSuccess: boolean
}

interface MockRunRecord {
  jobCode: string
  runSeq: number
  revisionNo: number | null
  mode: RunMode
  triggerType: TriggerType
  status: RunStatus
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  error: string | null
  parentJobCode: string | null
  parentRunSeq: number | null
  parentNodeKey: string | null
  resourcesDigest: string
  resourcesFrom: 'draft' | 'revision' | 'none'
  params: Record<string, unknown>
  nodes: NodeRun[]
  order: string[]
  sim: Record<string, SimNode>
  def: JobDraft | null
  rerunOf?: RerunOf | null
}

interface MockBackfillRecord {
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
  /** 内部模拟进度：已处理（已启动）的 pending 项数量 */
  processedCount: number
}

const MOCK_RUNTIME_ENVIRONMENTS: RuntimeEnvironments = {
  python: [
    { label: '默认 Python', value: '', command: 'python3', isDefault: true },
    { label: 'Python 3.12（示例）', value: '/usr/bin/python3.12', command: '/usr/bin/python3.12', isDefault: false },
  ],
  node: [
    { label: '默认 Node.js', value: '', command: 'node', isDefault: true },
    { label: 'Node.js 24（示例）', value: '/usr/local/bin/node', command: '/usr/local/bin/node', isDefault: false },
  ],
}

type MockUser = User & { password: string; numericId: number }

interface MockState {
  installed: boolean
  session: MockSession | null
  users: MockUser[]
  jobs: MockJobRecord[]
  runs: MockRunRecord[]
  plugins: PluginInfo[]
  nodeTypes: NodeTypeInfo[]
  audits: AuditItem[]
  nextAuditId: number
  nextRevisionId: number
  resolverCommit: string
  uploads: Record<string, { resolved: ResolvedMock; filename: string; size: number; createdAt: number }>
  /** 在线编辑的代码/脚本文件（演示模式仅保存在内存中；按 mock 用户名隔离，每个用户独立一份 store） */
  codeAssetsByUser: Record<string, MockCodeAssetStore>
  /** 作业级资源（job://...；按 job code 隔离；演示模式仅内存） */
  jobResourcesByJob: Record<string, MockCodeAssetStore>
  /** 插件贡献的 Web 页面（GET /api/ext/ui；演示模式默认空，测试辅助可设置） */
  extensionPages: UiExtensionPage[]
  /** 插件贡献的 slot（GET /api/ext/slots；演示模式默认空，测试辅助可设置） */
  extensionSlots: UiExtensionSlot[]
  /** 插件贡献的设置分区（GET /api/ext/settings；演示模式默认空，测试辅助可设置） */
  extensionSettings: PluginSettingsInfo[]
  /** 演示用：模拟设置分区列表接口失败（测试错误态/重试） */
  extensionSettingsFail: boolean
  backfills: MockBackfillRecord[]
  nextBackfillId: number
  alertsAvailable: boolean
  alertsActive: AlertEntry[]
  alertsHistory: AlertEntry[]
  alertsAcked: Record<string, AlertAck>
  alertsLastTickAt: string | null
  alertsStale: boolean
  alertsSource: string
  /** 演示模式的 Agent 访问令牌（仅内存；令牌值以创建时返回为唯一展示机会） */
  aiTokens: Array<{ id: number; username: string; name: string; token: string; createdAt: string }>
  nextAiTokenId: number
}

const iso = (ms: number): string => new Date(ms).toISOString()

/** 当前 mock 用户的个人代码文件 store（每个 username 独立，互不可见/互不影响）。 */
function ownCodeAssetStore(state: MockState, username: string): MockCodeAssetStore {
  const key = username || 'anonymous'
  if (!state.codeAssetsByUser[key]) state.codeAssetsByUser[key] = {}
  return state.codeAssetsByUser[key]
}

function ownJobResourceStore(state: MockState, jobCode: string): MockCodeAssetStore {
  if (!state.jobResourcesByJob[jobCode]) state.jobResourcesByJob[jobCode] = {}
  return state.jobResourcesByJob[jobCode]
}
const minutesAgo = (n: number): string => iso(Date.now() - n * 60_000)
const hoursAgo = (n: number): string => iso(Date.now() - n * 3_600_000)
const daysAgo = (n: number): string => iso(Date.now() - n * 86_400_000)

function baseSchedule(kind: ScheduleSpec['kind'] = 'manual'): ScheduleSpec {
  switch (kind) {
    case 'manual':
      return { kind: 'manual', timezone: 'Asia/Shanghai' }
    case 'cron':
      return { kind: 'cron', cron: '0 2 * * *', timezone: 'Asia/Shanghai', misfireGraceSeconds: 600, coalesce: true }
    case 'interval':
      return { kind: 'interval', intervalSeconds: 300, timezone: 'Asia/Shanghai', misfireGraceSeconds: 60, coalesce: true }
    case 'date':
      return { kind: 'date', runDate: '2027-01-01', timezone: 'Asia/Shanghai' }
  }
}

function baseDraft(partial: Partial<JobDraft> & { name: string }): JobDraft {
  const schedules =
    partial.schedules && partial.schedules.length > 0
      ? partial.schedules
      : [partial.schedule ?? baseSchedule('manual')]
  return {
    name: partial.name,
    description: partial.description ?? '',
    group: partial.group ?? '',
    tags: partial.tags ?? [],
    schedule: schedules[0]!,
    schedules,
    concurrency: partial.concurrency ?? { policy: 'allow', queueLimit: 1, maxParallelNodes: 4 },
    defaultParams: partial.defaultParams ?? {},
    variableDefs: normalizeJobVariableDefs(partial.variableDefs),
    retryNum: partial.retryNum ?? 0,
    nodeTimeoutSeconds: partial.nodeTimeoutSeconds ?? 300,
    runTimeoutSeconds: partial.runTimeoutSeconds ?? 3600,
    graph: partial.graph ?? { nodes: [], edges: [], hooks: [] },
  }
}

interface NodeSeed {
  key: string
  type: string
  title: string
  x: number
  y: number
  config: Record<string, unknown>
  extra?: Partial<NodeSpec>
}

function ns(seed: NodeSeed): NodeSpec {
  return {
    nodeKey: seed.key,
    typeCode: seed.type,
    title: seed.title,
    config: seed.config,
    pos: { x: seed.x, y: seed.y },
    ...seed.extra,
  }
}

function es(from: string, to: string, condition?: string): EdgeSpec {
  return { fromNodeKey: from, toNodeKey: to, condition: condition ?? null }
}

function grid(key: string, type: string, title: string, config: Record<string, unknown>, index: number, extra?: Partial<NodeSpec>): NodeSpec {
  return ns({ key, type, title, x: 48 + (index % 3) * 268, y: 40 + Math.floor(index / 3) * 142, config, extra })
}

function createSeedJobs(state: MockState): void {
  const now = Date.now()
  const mk = (
    code: string,
    enabled: boolean,
    draft: JobDraft,
    opts: { revCount?: number; dirtyAfter?: (d: JobDraft) => void; webhook?: boolean; createdAt?: string; updatedAt?: string } = {},
  ): MockJobRecord => {
    const revCount = opts.revCount ?? 0
    const record: MockJobRecord = {
      code,
      enabled,
      owner: 'admin',
      authorizations: [],
      draft: clone(draft),
      revisions: [],
      updatedAt: opts.updatedAt ?? hoursAgo(3),
      createdAt: opts.createdAt ?? daysAgo(12),
      webhookConfigured: opts.webhook ?? false,
      lastSeq: 0,
      nextRevId: state.nextRevisionId,
    }
    for (let i = 1; i <= revCount; i += 1) {
      const definition = clone(draft)
      const rev: JobRevision = {
        id: record.nextRevId,
        jobCode: code,
        revNo: i,
        message: i === revCount ? '发布当前草稿' : `迭代修订 r${i}`,
        definition,
        hostVersion: HOST_VERSION,
        resourcesDigest: '',
        pluginPins: computePluginPins(state, definition),
        createdAt: iso(now - (revCount - i + 1) * 86_400_000),
        createdBy: 'admin',
      }
      record.nextRevId += 1
      record.revisions.push(rev)
    }
    state.nextRevisionId = record.nextRevId
    if (revCount > 0 && opts.dirtyAfter) opts.dirtyAfter(record.draft)
    state.jobs.push(record)
    return record
  }

  /* 1. 每日核心指标汇总（10 节点压力图，已发布 r3 但草稿有修改） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'fetch_orders', type: 'general.http_request', title: '拉取订单数据', x: 12, y: 8, config: { url: 'https://api.example.com/orders', method: 'GET', headers: {}, body: '', timeoutSeconds: 60, followRedirects: true, retryOnError: true } }),
      ns({ key: 'fetch_payments', type: 'general.http_request', title: '拉取支付数据', x: 12, y: 112, config: { url: 'https://api.example.com/payments', method: 'GET', headers: {}, body: '', timeoutSeconds: 60, followRedirects: true, retryOnError: false } }),
      ns({ key: 'fetch_inventory', type: 'general.http_request', title: '拉取库存快照', x: 12, y: 216, config: { url: 'https://api.example.com/inventory', method: 'GET', headers: {}, body: '', timeoutSeconds: 90, followRedirects: true, retryOnError: false } }),
      ns({ key: 'aggregate_metrics', type: 'acme.metrics.aggregate', title: '汇总核心指标', x: 232, y: 112, config: { source: 'orders', granularity: 'day', dimensions: ['region', 'channel'], filters: { status: 'paid' }, includeEmpty: false, limit: 1000 } }),
      ns({ key: 'compare_metrics', type: 'acme.metrics.compare', title: '计算同环比', x: 452, y: 8, config: { metric: 'gmv', period: 'day' } }),
      ns({ key: 'validate_metrics', type: 'general.condition', title: '校验指标结果', x: 452, y: 216, config: { expression: 'data.rowCount > 0', description: '结果为空时不继续导出' } }),
      ns({ key: 'export_report', type: 'acme.export.excel', title: '导出指标明细', x: 672, y: 112, config: { filename: 'metrics-daily.xlsx', sheetName: '指标明细', columns: [{ field: 'metric', header: '指标' }, { field: 'value', header: '数值' }], overwrite: true } }),
      ns({ key: 'notify_success', type: 'general.webhook_notify', title: '发送完成通知', x: 892, y: 8, config: { endpoint: 'https://hooks.example.com/notify', template: '作业 {{job.name}} 已完成，共 {{run.rowCount}} 行', levels: ['failed'] } }),
      ns({ key: 'archive_files', type: 'general.command', title: '归档导出文件', x: 892, y: 112, config: { command: 'echo archive', cwd: '', timeoutSeconds: 60, env: {} } }),
      ns({ key: 'metrics_noop', type: 'general.noop', title: '流程结束', x: 892, y: 216, config: { message: '每日指标汇总流程结束' } }),
    ]
    const edges: EdgeSpec[] = [
      es('fetch_orders', 'aggregate_metrics'),
      es('fetch_payments', 'aggregate_metrics'),
      es('fetch_inventory', 'aggregate_metrics'),
      es('aggregate_metrics', 'compare_metrics'),
      es('aggregate_metrics', 'validate_metrics'),
      es('compare_metrics', 'export_report'),
      es('validate_metrics', 'export_report'),
      es('export_report', 'notify_success'),
      es('export_report', 'archive_files'),
      es('export_report', 'metrics_noop'),
    ]
    const draft = baseDraft({
      name: '每日核心指标汇总与异常记录明细归档（含多来源校验）',
      description: '每日汇总订单、支付与库存数据，计算同环比并导出明细，完成后通知并归档。',
      group: '数据加工',
      tags: ['每日', '核心指标'],
      schedule: baseSchedule('cron'),
      defaultParams: { bizDate: '{{ ds }}', region: '全部' },
      retryNum: 1,
      graph: { nodes, edges, hooks: [] },
    })
    mk('daily-metrics', true, draft, {
      revCount: 3,
      webhook: true,
      updatedAt: minutesAgo(42),
      dirtyAfter: (d) => {
        d.retryNum = 2
        d.description = `${d.description}（草稿已调整重试次数，待发布）`
      },
    })
  }

  /* 2. 报表生成与投递（最近一次运行失败） */
  {
    const nodes: NodeSpec[] = [
      grid('load_data', 'general.noop', '准备数据', { message: '加载报表数据' }, 0, { pos: { x: 40, y: 84 } }),
      grid('build_report', 'acme.metrics.aggregate', '生成报表数据', { source: 'payments', granularity: 'day', dimensions: ['channel'], filters: {}, includeEmpty: false, limit: 500 }, 0, { pos: { x: 320, y: 84 } }),
      grid('export_excel', 'acme.export.excel', '导出 Excel', { filename: 'report-daily.xlsx', sheetName: '日报', columns: [{ field: 'channel', header: '渠道' }, { field: 'amount', header: '金额' }], overwrite: true }, 0, { pos: { x: 600, y: 84 } }),
      grid('notify_email', 'notify.email', '邮件送达', { recipients: ['ops@example.com'], subject: '日报已生成', body: '日报已生成，请查收附件。' }, 0, { pos: { x: 880, y: 84 } }),
    ]
    const draft = baseDraft({
      name: '报表生成与投递',
      description: '生成日报并导出 Excel，随后通过邮件发送给值班人员。',
      group: '报表生成',
      tags: ['每日', '报表'],
      schedule: { kind: 'cron', cron: '30 7 * * 1-5', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: true },
      retryNum: 1,
      graph: { nodes, edges: [es('load_data', 'build_report'), es('build_report', 'export_excel'), es('export_excel', 'notify_email')], hooks: [] },
    })
    mk('report-delivery', true, draft, { revCount: 5, updatedAt: hoursAgo(2) })
  }

  /* 3. 接口健康巡检 */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'ping_gateway', type: 'general.http_request', title: '探测网关健康接口', x: 40, y: 84, config: { url: 'https://status.example.com/health', method: 'GET', headers: {}, body: '', timeoutSeconds: 15, followRedirects: true, retryOnError: true } }),
      ns({ key: 'check_result', type: 'general.condition', title: '判断状态码', x: 320, y: 84, config: { expression: 'data.status == 200', description: '状态码为 200 时视为健康' } }),
      ns({ key: 'alert_on_failure', type: 'general.webhook_notify', title: '异常时告警', x: 600, y: 84, config: { endpoint: 'https://hooks.example.com/alert', template: '健康巡检异常：{{run.status}}', levels: ['failed', 'interrupted'] } }),
    ]
    const draft = baseDraft({
      name: '接口健康巡检',
      description: '每 5 分钟探测网关健康状态，异常时发送告警。',
      group: '巡检',
      tags: ['巡检'],
      schedule: { kind: 'interval', intervalSeconds: 300, timezone: 'Asia/Shanghai', misfireGraceSeconds: 60, coalesce: true },
      retryNum: 0,
      graph: { nodes, edges: [es('ping_gateway', 'check_result'), es('check_result', 'alert_on_failure')], hooks: [] },
    })
    mk('api-health-check', true, draft, { revCount: 2, updatedAt: minutesAgo(8) })
  }

  /* 4. 实时任务巡检（长时等待，用于运行中状态） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'prepare_watch', type: 'general.noop', title: '准备巡检任务', x: 40, y: 84, config: { message: '准备巡检' } }),
      ns({ key: 'wait_callback', type: 'general.wait_external', title: '等待外部系统回调', x: 320, y: 84, config: { token: 'live-watch-001', timeoutSeconds: 3600 } }),
      ns({ key: 'finish_watch', type: 'general.noop', title: '汇总巡检结果', x: 600, y: 84, config: { message: '巡检结束' } }),
    ]
    const draft = baseDraft({
      name: '实时任务巡检',
      description: '等待外部系统回传巡检结果，回调到达后汇总并结束。',
      group: '巡检',
      tags: ['巡检', '长时运行'],
      schedule: { kind: 'interval', intervalSeconds: 600, timezone: 'Asia/Shanghai', misfireGraceSeconds: 120, coalesce: true },
      graph: { nodes, edges: [es('prepare_watch', 'wait_callback'), es('wait_callback', 'finish_watch')], hooks: [] },
    })
    mk('live-watch', true, draft, { revCount: 1, updatedAt: minutesAgo(25) })
  }

  /* 5. 历史日志清理（未发布） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'scan_logs', type: 'general.noop', title: '扫描过期日志', x: 40, y: 84, config: { message: '扫描 30 天前的日志' } }),
      ns({ key: 'clean_logs', type: 'general.command', title: '清理日志文件', x: 320, y: 84, config: { command: 'echo clean-logs', cwd: '', timeoutSeconds: 120, env: {} } }),
    ]
    const draft = baseDraft({
      name: '历史日志清理',
      description: '每周清理过期的执行日志与临时文件（尚未发布）。',
      group: '清理',
      tags: ['清理'],
      schedule: { kind: 'cron', cron: '0 3 * * 0', timezone: 'Asia/Shanghai', misfireGraceSeconds: 300, coalesce: false },
      graph: { nodes, edges: [es('scan_logs', 'clean_logs')], hooks: [] },
    })
    mk('log-cleanup', false, draft, { revCount: 0, updatedAt: daysAgo(3) })
  }

  /* 6. 文件归档（最近一次运行被取消） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'collect_files', type: 'general.noop', title: '收集待归档文件', x: 40, y: 84, config: { message: '收集文件' } }),
      ns({ key: 'archive_files_step', type: 'general.command', title: '打包归档', x: 320, y: 84, config: { command: 'echo archive-files', cwd: '', timeoutSeconds: 180, env: {} } }),
    ]
    const draft = baseDraft({
      name: '文件归档',
      description: '在指定日期把导出文件打包归档到冷存储目录。',
      group: '清理',
      tags: ['归档'],
      schedule: baseSchedule('date'),
      graph: { nodes, edges: [es('collect_files', 'archive_files_step')], hooks: [] },
    })
    mk('file-archive', true, draft, { revCount: 1, updatedAt: daysAgo(1) })
  }

  /* 7. 多来源数据对账（最近一次运行失败） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'fetch_source_a', type: 'general.http_request', title: '拉取来源 A', x: 40, y: 30, config: { url: 'https://api.example.com/source-a', method: 'GET', headers: {}, body: '', timeoutSeconds: 45, followRedirects: true, retryOnError: false } }),
      ns({ key: 'fetch_source_b', type: 'general.http_request', title: '拉取来源 B', x: 40, y: 172, config: { url: 'https://api.example.com/source-b', method: 'GET', headers: {}, body: '', timeoutSeconds: 45, followRedirects: true, retryOnError: false } }),
      ns({ key: 'merge_sources', type: 'general.noop', title: '合并两侧数据', x: 330, y: 100, config: { message: '合并数据' } }),
      ns({ key: 'validate_merge', type: 'general.condition', title: '校验对账结果', x: 610, y: 100, config: { expression: 'data.diffCount == 0', description: '差异数为 0 时继续' } }),
      ns({ key: 'compare_metrics_step', type: 'acme.metrics.compare', title: '对比差异指标', x: 890, y: 100, config: { metric: 'amount', period: 'day' } }),
      ns({ key: 'reconcile_report', type: 'acme.export.excel', title: '输出对账报告', x: 1170, y: 100, config: { filename: 'reconcile.xlsx', sheetName: '对账', columns: [{ field: 'key', header: '主键' }, { field: 'diff', header: '差异' }], overwrite: true } }),
    ]
    const draft = baseDraft({
      name: '多来源数据对账',
      description: '每日拉取两个来源的数据进行对账，出现差异时输出对账报告。',
      group: '数据加工',
      tags: ['每日', '对账'],
      schedule: baseSchedule('cron'),
      retryNum: 1,
      graph: { nodes, edges: [es('fetch_source_a', 'merge_sources'), es('fetch_source_b', 'merge_sources'), es('merge_sources', 'validate_merge'), es('validate_merge', 'compare_metrics_step'), es('compare_metrics_step', 'reconcile_report')], hooks: [] },
    })
    mk('data-reconcile', true, draft, { revCount: 2, updatedAt: hoursAgo(5) })
  }

  /* 8. 外部触发同步（Webhook；最近一次运行被中断） */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'prepare_sync', type: 'general.noop', title: '校验请求参数', x: 40, y: 84, config: { message: '校验参数' } }),
      ns({ key: 'sync_remote', type: 'general.http_request', title: '推送同步请求', x: 320, y: 84, config: { url: 'https://api.example.com/sync', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"source":"partner"}', timeoutSeconds: 60, followRedirects: true, retryOnError: false } }),
      ns({ key: 'finish_sync', type: 'general.noop', title: '记录同步结果', x: 600, y: 84, config: { message: '同步结束' } }),
    ]
    const draft = baseDraft({
      name: '外部触发同步',
      description: '由合作方从外部系统触发，把请求参数同步到下游接口。',
      group: '数据同步',
      tags: ['外部触发'],
      schedule: baseSchedule('manual'),
      defaultParams: { source: 'partner', batchSize: 100 },
      graph: { nodes, edges: [es('prepare_sync', 'sync_remote'), es('sync_remote', 'finish_sync')], hooks: [] },
    })
    mk('webhook-sync', true, draft, { revCount: 2, webhook: true, updatedAt: hoursAgo(7) })
  }

  /* 9. 新建草稿示例（空画布、未发布） */
  {
    const draft = baseDraft({
      name: '新建草稿示例（未发布）',
      description: '用于演示空画布与校验问题列表。',
      group: '示例',
      tags: [],
      schedule: baseSchedule('manual'),
      graph: { nodes: [], edges: [], hooks: [] },
    })
    mk('draft-example', false, draft, { revCount: 0, updatedAt: hoursAgo(1) })
  }

  /* 10. 每周指标汇总 */
  {
    const nodes: NodeSpec[] = [
      ns({ key: 'collect_weekly', type: 'general.noop', title: '准备周度数据', x: 40, y: 84, config: { message: '准备周度数据' } }),
      ns({ key: 'rollup_weekly', type: 'acme.metrics.aggregate', title: '周度指标汇总', x: 320, y: 84, config: { source: 'payments', granularity: 'week', dimensions: ['region'], filters: {}, includeEmpty: false, limit: 200 } }),
      ns({ key: 'export_weekly', type: 'acme.export.excel', title: '导出周报', x: 600, y: 84, config: { filename: 'weekly-rollup.xlsx', sheetName: '周报', columns: [{ field: 'region', header: '区域' }, { field: 'gmv', header: '成交额' }], overwrite: false } }),
    ]
    const draft = baseDraft({
      name: '每周指标汇总',
      description: '每周一汇总上周各区域指标并导出周报。',
      group: '数据加工',
      tags: ['每周'],
      schedule: { kind: 'cron', cron: '0 6 * * 1', timezone: 'Asia/Shanghai', misfireGraceSeconds: 600, coalesce: true },
      graph: { nodes, edges: [es('collect_weekly', 'rollup_weekly'), es('rollup_weekly', 'export_weekly')], hooks: [] },
    })
    mk('weekly-rollup', false, draft, { revCount: 4, updatedAt: daysAgo(2) })
  }
}

function computePluginPins(state: MockState, def: JobDraft): Record<string, { version: string; sha256?: string }> {
  const pins: Record<string, { version: string; sha256?: string }> = {}
  const codes = new Set<string>()
  for (const n of def.graph.nodes) codes.add(n.typeCode)
  for (const h of def.graph.hooks) codes.add(h.typeCode)
  for (const code of codes) {
    const nt = state.nodeTypes.find((n) => n.code === code)
    if (!nt?.plugin) continue
    const plugin = state.plugins.find((p) => p.name === nt.plugin?.name)
    if (!plugin) continue
    const pin: { version: string; sha256?: string } = { version: plugin.version }
    if (plugin.source?.sha256) pin.sha256 = plugin.source.sha256
    pins[plugin.name] = pin
  }
  return pins
}

/** admin 内置插件是否启用（停用后 /api/users* 与 /api/system/audits 不可用，其它内核路由保持可用）。 */
function isAdminPluginEnabled(state: MockState): boolean {
  const admin = state.plugins.find((plugin) => plugin.name === ADMIN_PLUGIN)
  return !admin || (admin.enabled && admin.status === 'active')
}

/**
 * 内置插件写操作规则（与真实 API 对齐）：
 * - canDisable:true 的内置插件允许 enable/disable；canDisable:false 的内置插件 enable/disable 仍只读；
 * - 所有内置插件（含 admin）rollback/remove 一律 409 plugin.builtin_readonly。
 */
function assertMockPluginWritable(plugin: PluginInfo, action: 'enable' | 'disable' | 'rollback' | 'remove'): void {
  if (!plugin.builtin) return
  if ((action === 'enable' || action === 'disable') && plugin.canDisable) return
  throw new MockHttpError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载')
}

/** 依赖校验（与 core 对齐）：启用缺依赖 → plugin.dependency_unavailable；停用被活跃插件依赖 → plugin.required_by。 */
function missingDependencies(state: MockState, plugin: PluginInfo): string[] {
  return (plugin.requires ?? []).filter(
    (id) =>
      !state.plugins.some(
        (other) => other !== plugin && other.enabled && other.status === 'active' && deriveBuiltinPluginId(other.name) === id,
      ),
  )
}

function activeDependents(state: MockState, plugin: PluginInfo): string[] {
  const id = deriveBuiltinPluginId(plugin.name)
  return state.plugins
    .filter(
      (other) =>
        other !== plugin &&
        other.enabled &&
        other.status === 'active' &&
        (other.requires ?? []).includes(id),
    )
    .map((other) => other.name)
}

/** 当前 active 插件中是否存在 enabled 的目标组件（供组件/插件级 enable 依赖校验）。 */
function activeComponentEnabled(state: MockState, componentId: string): boolean {
  return state.plugins.some(
    (p) =>
      p.enabled &&
      p.status === 'active' &&
      (p.components ?? []).some((c) => c.id === componentId && c.enabled),
  )
}

/** 启停组件/插件时的组件依赖视角：enabled 组件 requires 包含了目标组件 id 的活跃插件组件清单。 */
function componentDependentsOf(
  state: MockState,
  targetPluginName: string,
  targetComponentIds: readonly string[],
  includeSamePlugin = false,
): Array<{ plugin: string; component: string }> {
  const out: Array<{ plugin: string; component: string }> = []
  for (const p of state.plugins) {
    if (!p.enabled || p.status !== 'active') continue
    if (!includeSamePlugin && p.name === targetPluginName) continue
    for (const c of p.components ?? []) {
      if (!c.enabled) continue
      // 排除目标组件自身（同插件组件依赖它则仍计入）
      if (p.name === targetPluginName && targetComponentIds.includes(c.id)) continue
      if ((c.requires ?? []).some((req) => targetComponentIds.includes(req))) {
        out.push({ plugin: p.name, component: c.id })
      }
    }
  }
  return out.sort((a, b) =>
    a.plugin === b.plugin ? (a.component < b.component ? -1 : a.component > b.component ? 1 : 0) : a.plugin < b.plugin ? -1 : 1,
  )
}

/** 启用插件前检查其 enabled 组件的 requires：同插件组件按本地 enabled，其它插件需 active 且组件 enabled。 */
function componentRequirementMissing(state: MockState, plugin: PluginInfo, c: PluginComponentInfo): string[] {
  const missing: string[] = []
  for (const req of c.requires ?? []) {
    const own = (plugin.components ?? []).find((x) => x.id === req)
    const available = own ? own.enabled : activeComponentEnabled(state, req)
    if (!available && !missing.includes(req)) missing.push(req)
  }
  return missing.sort()
}

function missingComponentRequirementsForPlugin(state: MockState, plugin: PluginInfo): Array<{
  component: string
  requires: string[]
  missing: string[]
}> {
  const out: Array<{ component: string; requires: string[]; missing: string[] }> = []
  for (const c of plugin.components ?? []) {
    if (!c.enabled) continue
    const missing = componentRequirementMissing(state, plugin, c)
    if (missing.length > 0) out.push({ component: c.id, requires: [...(c.requires ?? [])].sort(), missing })
  }
  return out
}

/** 节点组件占用（mock 简化）：引用的已发布修订（jobs 摘要）与 pending/running 运行（runs 摘要）。 */
function nodeComponentInUse(state: MockState, code: string): { jobs: string[]; runs: string[] } {
  const uses = (def: JobDraft | null | undefined): boolean => {
    if (!def) return false
    const entries = [...(def.graph?.nodes ?? []), ...((def.graph?.hooks ?? []) as Array<{ typeCode?: string }>)]
    return entries.some((entry) => entry.typeCode === code)
  }
  const jobs: string[] = []
  for (const job of state.jobs) {
    if (job.revisions.some((rev) => uses(rev.definition)) && !jobs.includes(job.code)) jobs.push(job.code)
  }
  const runs: string[] = []
  for (const run of state.runs) {
    if ((run.status === 'pending' || run.status === 'running') && uses(run.def)) runs.push(`${run.jobCode}/${run.runSeq}`)
  }
  jobs.sort()
  runs.sort()
  return { jobs, runs }
}

function assertMockPluginToggleAllowed(state: MockState, plugin: PluginInfo, enabled: boolean): void {
  const label = plugin.displayName || plugin.name
  if (enabled) {
    // 插件级依赖（requires 目标插件 active）+ 组件级依赖（该插件 enabled 组件的 requires 目标组件可用）
    const pluginMissing = missingDependencies(state, plugin)
    const componentMissing = missingComponentRequirementsForPlugin(state, plugin)
    const componentMissingIds = [...new Set(componentMissing.flatMap((item) => item.missing))].sort()
    const missing = [...pluginMissing, ...componentMissingIds.filter((id) => !pluginMissing.includes(id))]
    if (missing.length > 0) {
      const details: Record<string, unknown> = {
        name: plugin.name,
        requires: plugin.requires ?? [],
        missing,
      }
      if (componentMissing.length > 0) details.componentMissing = componentMissing
      throw new MockHttpError(409, 'plugin.dependency_unavailable', `插件「${label}」缺少依赖：${missing.join('、')}`, details)
    }
    const id = deriveBuiltinPluginId(plugin.name)
    const holder = state.plugins.find(
      (other) =>
        other !== plugin &&
        other.enabled &&
        other.status === 'active' &&
        deriveBuiltinPluginId(other.name) === id,
    )
    if (holder) {
      throw new MockHttpError(409, 'plugin.extension_id_conflict', `插件标识「${id}」已被 ${holder.name} 占用`, {
        id,
        name: plugin.name,
      })
    }
  } else {
    // 插件级依赖 + 组件级依赖（其它 active 插件的 enabled 组件 requires 目标插件的任一组件）
    const pluginDependents = activeDependents(state, plugin)
    const targetComponentIds = (plugin.components ?? []).map((c) => c.id)
    const componentDependents = componentDependentsOf(state, plugin.name, targetComponentIds)
    // 与 core 对齐：dependents 仅插件级依赖方；componentDependents 单独列出组件级依赖方（按 plugin→component 排序）
    const dependents = [...pluginDependents]
    if (dependents.length > 0 || componentDependents.length > 0) {
      const details: Record<string, unknown> = {
        name: plugin.name,
        id: deriveBuiltinPluginId(plugin.name),
        dependents,
        componentDependents,
      }
      const parts: string[] = []
      if (pluginDependents.length > 0) parts.push(`插件：${pluginDependents.join('、')}`)
      if (componentDependents.length > 0) {
        parts.push(`组件：${componentDependents.map((d) => `${d.plugin} 的 ${d.component}`).join('、')}`)
      }
      throw new MockHttpError(409, 'plugin.required_by', `插件「${label}」仍被以下插件/组件依赖（${parts.join('；')}）`, details)
    }
  }
}

/** 组件级启停（mock 与 core 对齐）：未知插件/组件 404、父插件停用 409 plugin.disabled、canDisable:false 409 component_readonly。 */
function mockSetPluginComponentEnabled(state: MockState, name: string, componentId: string, enabled: boolean): PluginInfo {
  // 校验顺序与 core 对齐：参数非法 400 → 插件不存在 404 → 父插件停用 409 plugin.disabled（先于组件查找）
  // → 组件不存在 404 plugin.component_not_found → disable 只读组件 409 plugin.component_readonly；enable 只读组件幂等成功。
  if (typeof name !== 'string' || name.trim() === '') {
    throw new MockHttpError(400, 'invalid_request', 'name must be a non-empty string')
  }
  if (typeof componentId !== 'string' || componentId.trim() === '') {
    throw new MockHttpError(400, 'invalid_request', 'component must be a non-empty string')
  }
  const plugin = state.plugins.find((item) => item.name === name)
  if (!plugin) {
    throw new MockHttpError(404, 'not_found', `Plugin "${name}" is not installed`, { reason: 'plugin_not_found', name })
  }
  if (!plugin.enabled || plugin.status !== 'active') {
    throw new MockHttpError(409, 'plugin.disabled', `Plugin "${name}" is disabled`, { name })
  }
  const component = (plugin.components ?? []).find((item) => item.id === componentId)
  if (!component) {
    throw new MockHttpError(404, 'plugin.component_not_found', `Plugin "${name}" has no component "${componentId}"`, {
      name,
      component: componentId,
    })
  }
  if (component.canDisable === false) {
    if (!enabled) {
      throw new MockHttpError(409, 'plugin.component_readonly', `Component "${componentId}" of plugin "${name}" cannot be disabled`, {
        name,
        component: componentId,
      })
    }
    // 启用只读组件幂等成功（始终 enabled，不写状态）
    component.enabled = true
    return plugin
  }
  if (!enabled) {
    // 禁用前：被其它 active 插件的 enabled 组件依赖 → plugin.component_required_by（不级联）
    const dependents = componentDependentsOf(state, plugin.name, [component.id], true)
    if (dependents.length > 0) {
      throw new MockHttpError(409, 'plugin.component_required_by', `Component "${componentId}" of plugin "${name}" is required by enabled components`, {
        name,
        component: componentId,
        dependents,
      })
    }
    // 节点组件：被已发布修订（jobs）或 pending/running 运行（runs）引用 → plugin.component_in_use（mock 简化实现）
    if (component.type === 'node') {
      const code = componentId.startsWith('node:') ? componentId.slice(5) : componentId
      const inUse = nodeComponentInUse(state, code)
      if (inUse.jobs.length > 0 || inUse.runs.length > 0) {
        throw new MockHttpError(409, 'plugin.component_in_use', `Component "${componentId}" of plugin "${name}" is in use`, {
          name,
          component: componentId,
          code,
          jobs: inUse.jobs,
          runs: inUse.runs,
        })
      }
    }
    component.enabled = false
    return plugin
  }
  // 启用前：所有 requires 目标组件必须存在且 enabled（同插件按本地组件；其它插件需 active 且组件 enabled）
  const missing = componentRequirementMissing(state, plugin, component)
  if (missing.length > 0) {
    throw new MockHttpError(409, 'plugin.component_dependency_unavailable', `Component "${componentId}" of plugin "${name}" has unavailable dependencies`, {
      name,
      component: componentId,
      missing,
    })
  }
  component.enabled = true
  return plugin
}

function clonePlugin(plugin: PluginInfo): PluginInfo {
  return {
    ...plugin,
    installedVersions: [...plugin.installedVersions],
    permissions: [...plugin.permissions],
    requires: [...(plugin.requires ?? [])],
    nodes: plugin.nodes.map((node) => ({ ...node })),
    components: (plugin.components ?? []).map((component) => ({ ...component, requires: [...(component.requires ?? [])] })),
  }
}

function seedPluginsAndNodes(state: MockState): void {
  const builtinDefs: Array<{
    name: string
    displayName: string
    description: string
    canDisable: boolean
    requires: string[]
    version?: string
    permissions?: string[]
    nodes?: { code: string; displayName: string }[]
  }> = [
    {
      name: GENERAL_PLUGIN,
      displayName: '通用节点',
      description:
        '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点',
      version: GENERAL_VERSION,
      canDisable: false,
      requires: [],
      permissions: ['subprocess', 'network'],
      nodes: [
        { code: 'general.noop', displayName: '空操作' },
        { code: 'general.condition', displayName: '条件判断' },
        { code: 'general.glue', displayName: '字段映射' },
        { code: 'general.http_request', displayName: 'HTTP 请求' },
        { code: 'general.code', displayName: '代码' },
        { code: 'general.script', displayName: '脚本' },
        { code: 'general.command', displayName: '命令' },
        { code: 'general.file_list', displayName: '列出文件' },
        { code: 'general.file_read', displayName: '读取文件' },
        { code: 'general.file_write', displayName: '写入文件' },
        { code: 'general.rows_transform', displayName: '表格行变换' },
        { code: 'general.job_call', displayName: '调用作业' },
        { code: 'general.foreach', displayName: '遍历调用作业' },
      ],
    },
    {
      name: '@epscheduler/plugin-nodes',
      displayName: '节点注册表',
      description: '管理节点类型注册与可用性目录',
      canDisable: false,
      requires: [],
    },
    {
      name: '@epscheduler/plugin-assets',
      displayName: '代码资源',
      description: '代码资源存储与编辑器中的读取/写入',
      canDisable: true,
      requires: [],
    },
    {
      name: '@epscheduler/plugin-jobs',
      displayName: '作业管理',
      description: '作业管理、在线编辑、发布回滚、导入导出与 Webhook 触发',
      canDisable: true,
      requires: ['nodes', 'assets'],
    },
    {
      name: '@epscheduler/plugin-runs',
      displayName: '运行与历史',
      description: '运行触发、历史查询、停止重试与节点日志',
      canDisable: true,
      requires: ['nodes', 'assets', 'jobs'],
    },
    {
      name: '@epscheduler/plugin-backfill',
      displayName: '批量运行',
      description: '按日期与时段批量创建历史运行（补数中心）',
      canDisable: true,
      requires: ['jobs', 'runs'],
    },
    {
      name: '@epscheduler/plugin-alerts',
      displayName: '告警中心',
      description: '多渠道告警节点、告警源聚合、确认与数据新鲜度',
      canDisable: true,
      requires: [],
      nodes: [{ code: 'alerts.notify', displayName: '告警' }],
    },
    {
      name: '@epscheduler/plugin-scheduler',
      displayName: '调度器',
      description: '定时调度与错过触发回收',
      canDisable: true,
      requires: ['jobs', 'runs'],
    },
    {
      name: '@epscheduler/plugin-catalog',
      displayName: '节点目录',
      description: '节点类型目录与运行时环境目录',
      canDisable: true,
      requires: ['nodes'],
    },
    {
      name: '@epscheduler/plugin-plugins',
      displayName: '插件管理',
      description: '内置插件目录与插件管理控制面（管理 API 常驻内核）',
      canDisable: false,
      requires: [],
    },
    {
      name: '@epscheduler/plugin-settings',
      displayName: '设置',
      description: '设置页壳（系统管理与插件设置分区）',
      canDisable: false,
      requires: [],
    },
    {
      name: ADMIN_PLUGIN,
      displayName: '系统管理',
      description: '用户管理与审计查询',
      canDisable: true,
      requires: [],
    },
  ]
  const componentsByShortId: Record<string, PluginComponentInfo[]> = {
    general: [
      { id: 'node:general.code', type: 'node', label: '代码', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.command', type: 'node', label: '命令', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.condition', type: 'node', label: '条件判断', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.file_list', type: 'node', label: '列出文件', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.file_read', type: 'node', label: '读取文件', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.file_write', type: 'node', label: '写入文件', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.foreach', type: 'node', label: '遍历调用作业', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.glue', type: 'node', label: '字段映射', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.http_request', type: 'node', label: 'HTTP 请求', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.job_call', type: 'node', label: '调用作业', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.noop', type: 'node', label: '空操作', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.rows_transform', type: 'node', label: '表格行变换', enabled: true, canDisable: true, requires: [] },
      { id: 'node:general.script', type: 'node', label: '脚本', enabled: true, canDisable: true, requires: [] },
    ],
    nodes: [],
    assets: [
      { id: 'web:files', type: 'web', label: '文件管理', enabled: true, canDisable: true, requires: ['api:assets'] },
      { id: 'api:assets', type: 'api', label: 'API assets', enabled: true, canDisable: true, requires: [] },
    ],
    jobs: [
      { id: 'web:job-editor', type: 'web', label: '在线编辑器', enabled: true, canDisable: true, requires: ['api:assets', 'api:catalog', 'api:jobs'] },
      { id: 'web:jobs', type: 'web', label: '作业列表', enabled: true, canDisable: true, requires: ['api:jobs'] },
      { id: 'api:jobs', type: 'api', label: 'API jobs', enabled: true, canDisable: true, requires: [] },
      { id: 'api:transfer', type: 'api', label: 'API transfer', enabled: true, canDisable: true, requires: [] },
      { id: 'api:webhooks', type: 'api', label: 'API webhooks', enabled: true, canDisable: true, requires: [] },
    ],
    runs: [
      { id: 'web:run-detail', type: 'web', label: '运行详情', enabled: true, canDisable: true, requires: ['api:runs'] },
      { id: 'web:runs', type: 'web', label: '运行历史', enabled: true, canDisable: true, requires: ['api:runs'] },
      { id: 'api:runs', type: 'api', label: 'API runs', enabled: true, canDisable: true, requires: [] },
    ],
    backfill: [
      { id: 'web:batch-runs', type: 'web', label: '批量运行', enabled: true, canDisable: true, requires: ['api:backfill'] },
      { id: 'api:backfill', type: 'api', label: 'API backfill', enabled: true, canDisable: true, requires: [] },
    ],
    alerts: [
      { id: 'node:alerts.notify', type: 'node', label: '告警', enabled: true, canDisable: true, requires: ['api:alerts'] },
      { id: 'web:alerts', type: 'web', label: '告警中心', enabled: true, canDisable: true, requires: ['api:alerts'] },
      { id: 'api:alerts', type: 'api', label: 'API alerts', enabled: true, canDisable: true, requires: [] },
    ],
    scheduler: [],
    catalog: [
      { id: 'web:catalog', type: 'web', label: '节点目录', enabled: true, canDisable: true, requires: ['api:catalog'] },
      { id: 'api:catalog', type: 'api', label: 'API catalog', enabled: true, canDisable: true, requires: [] },
    ],
    plugins: [{ id: 'web:plugins', type: 'web', label: '插件管理', enabled: true, canDisable: false, requires: [] }],
    settings: [{ id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] }],
    admin: [
      { id: 'api:audits', type: 'api', label: 'API audits', enabled: true, canDisable: true, requires: [] },
      { id: 'api:users', type: 'api', label: 'API users', enabled: true, canDisable: true, requires: [] },
    ],
  }
  state.plugins = [
    ...builtinDefs.map((meta) => {
      const version = meta.version ?? '1.0.0'
      return {
      name: meta.name,
      version,
      activeVersion: version,
      installedVersions: [version],
      enabled: true,
      status: 'active' as const,
      error: null,
      builtin: true,
      canDisable: meta.canDisable,
      displayName: meta.displayName,
      description: meta.description,
      source: null,
      permissions: meta.permissions ?? [],
      nodes: meta.nodes ?? [],
      requires: meta.requires,
      components: (componentsByShortId[deriveBuiltinPluginId(meta.name)] ?? []).map((component) => ({ ...component, requires: [...component.requires] })),
      installedAt: daysAgo(20),
      }
    }),
    {
      name: NOTIFY_PLUGIN,
      builtin: false,
      canDisable: true,
      requires: [],
      components: [{ id: 'node:general.webhook_notify', type: 'node', label: 'Webhook 通知', enabled: true, canDisable: true, requires: [] }, { id: 'node:notify.email', type: 'node', label: '邮件通知', enabled: true, canDisable: true, requires: [] }],
      version: '1.2.0',
      activeVersion: '1.2.0',
      installedVersions: ['1.1.0', '1.2.0'],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '通知节点包',
      description: '提供 Webhook 通知与邮件通知节点。',
      source: { url: 'https://github.com/acme/eps-plugin-notify', ref: 'v1.2.0', commit: SHA_COMMIT_NOTIFY, sha256: SHA_TARBALL_NOTIFY },
      permissions: ['network', 'secrets:smtp'],
      nodes: [
        { code: 'general.webhook_notify', displayName: 'Webhook 通知' },
        { code: 'notify.email', displayName: '邮件通知' },
      ],
      installedAt: daysAgo(9),
    },
    {
      name: METRICS_PLUGIN,
      builtin: false,
      canDisable: true,
      requires: [],
      components: [{ id: 'node:acme.metrics.aggregate', type: 'node', label: '指标聚合', enabled: true, canDisable: true, requires: [] }, { id: 'node:acme.metrics.compare', type: 'node', label: '同环比计算', enabled: true, canDisable: true, requires: [] }],
      version: '1.2.0',
      activeVersion: '1.2.0',
      installedVersions: ['1.2.0'],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '指标计算节点包',
      description: '提供指标聚合与同环比计算节点。',
      source: { url: 'https://github.com/acme/eps-plugin-metrics', ref: 'v1.2.0', commit: SHA_COMMIT_METRICS, sha256: SHA_TARBALL_METRICS },
      permissions: ['network', 'secrets:metrics'],
      nodes: [
        { code: 'acme.metrics.aggregate', displayName: '指标聚合' },
        { code: 'acme.metrics.compare', displayName: '同环比计算' },
      ],
      installedAt: daysAgo(15),
    },
    {
      name: EXPORT_PLUGIN,
      builtin: false,
      canDisable: true,
      requires: [],
      components: [{ id: 'node:acme.export.excel', type: 'node', label: '导出 Excel', enabled: true, canDisable: true, requires: [] }],
      version: '1.0.0',
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '报表导出节点包',
      description: '提供 Excel 导出节点。',
      source: { url: 'https://github.com/acme/eps-plugin-export', ref: 'v1.0.0', commit: SHA_COMMIT_EXPORT, sha256: SHA_TARBALL_EXPORT },
      permissions: ['filesystem:write'],
      nodes: [{ code: 'acme.export.excel', displayName: '导出 Excel' }],
      installedAt: daysAgo(11),
    },
    {
      name: WAREHOUSE_PLUGIN,
      builtin: false,
      canDisable: true,
      requires: [],
      components: [{ id: 'node:acme.warehouse.lookup', type: 'node', label: '仓库查询', enabled: true, canDisable: true, requires: [] }],
      version: '0.9.0',
      activeVersion: null,
      installedVersions: ['0.8.0', '0.9.0'],
      enabled: false,
      status: 'failed',
      error: '插件加载时缺少必要组件（./connector.js），暂时无法使用。可切换到 0.8.0 或联系插件提供方。',
      displayName: '仓储查询节点包',
      description: '提供仓储记录查询节点（当前版本无法启用）。',
      source: { url: 'https://github.com/acme/eps-plugin-warehouse', ref: 'v0.9.0', commit: SHA_COMMIT_WAREHOUSE, sha256: SHA_TARBALL_WAREHOUSE },
      permissions: ['network', 'secrets:warehouse'],
      nodes: [{ code: 'acme.warehouse.lookup', displayName: '仓库查询' }],
      installedAt: daysAgo(2),
    },
  ]
  state.nodeTypes = buildNodeTypes()
}

function seedRuns(state: MockState): void {
  const now = Date.now()

  const addRun = (
    jobCode: string,
    seq: number,
    data: {
      revNo: number | null
      mode: RunMode
      triggerType: TriggerType
      status: RunStatus
      createdAt: string
      startedAt: string | null
      finishedAt: string | null
      durationMs: number | null
      error: string | null
      parentJobCode?: string | null
      parentRunSeq?: number | null
      parentNodeKey?: string | null
      params?: Record<string, unknown>
      nodeStates: Array<{ key: string; status: NodeStatus; startedAt?: string | null; finishedAt?: string | null; durationMs?: number | null; error?: string | null; logs?: string[]; attempts?: number; output?: unknown }>
    },
  ): MockRunRecord => {
    const job = state.jobs.find((j) => j.code === jobCode)
    if (!job) throw new Error(`seed run: job ${jobCode} not found`)
    const def = clone(job.draft)
    const specMap = new Map(def.graph.nodes.map((n) => [n.nodeKey, n]))
    const nodes: NodeRun[] = data.nodeStates.map((nsItem) => {
      const spec = specMap.get(nsItem.key)
      const type = spec ? state.nodeTypes.find((t) => t.code === spec.typeCode) : undefined
      return {
        nodeKey: nsItem.key,
        typeCode: spec?.typeCode ?? 'general.noop',
        title: spec?.title ?? type?.displayName ?? nsItem.key,
        status: nsItem.status,
        attempts: nsItem.attempts ?? (nsItem.status === 'pending' || nsItem.status === 'skipped' ? 0 : 1),
        startedAt: nsItem.startedAt ?? (nsItem.status === 'pending' || nsItem.status === 'skipped' ? null : data.startedAt),
        finishedAt: nsItem.finishedAt ?? (['success', 'failed', 'cancelled', 'skipped'].includes(nsItem.status) ? data.finishedAt : null),
        durationMs: nsItem.durationMs ?? (['success', 'failed'].includes(nsItem.status) ? Math.round((data.durationMs ?? 0) / Math.max(1, data.nodeStates.length)) : null),
        output: nsItem.output ?? (nsItem.status === 'success' ? { ok: true, simulated: true, nodeKey: nsItem.key } : null),
        error: nsItem.error ?? null,
        logs: nsItem.logs ?? (nsItem.status === 'pending' ? [] : [`[系统] 节点状态：${nsItem.status}`]),
        reused: false,
        reusedFromRunSeq: null,
      }
    })
    const rec: MockRunRecord = {
      jobCode,
      runSeq: seq,
      revisionNo: data.revNo,
      mode: data.mode,
      triggerType: data.triggerType,
      status: data.status,
      createdAt: data.createdAt,
      startedAt: data.startedAt,
      finishedAt: data.finishedAt,
      durationMs: data.durationMs,
      error: data.error,
      parentJobCode: data.parentJobCode ?? null,
      parentRunSeq: data.parentRunSeq ?? null,
      parentNodeKey: data.parentNodeKey ?? null,
      resourcesDigest: '',
      resourcesFrom: data.mode === 'test' ? 'draft' : 'revision',
      params: data.params ?? clone(job.draft.defaultParams),
      nodes,
      order: nodes.map((n) => n.nodeKey),
      sim: {},
      def,
    }
    state.runs.push(rec)
    job.lastSeq = Math.max(job.lastSeq, seq)
    return rec
  }

  const allDone = (defKeys: string[], failed?: string[], skipped?: string[], running?: string[]): Array<{ key: string; status: NodeStatus }> =>
    defKeys.map((key) => {
      if (failed?.includes(key)) return { key, status: 'failed' as NodeStatus }
      if (skipped?.includes(key)) return { key, status: 'skipped' as NodeStatus }
      if (running?.includes(key)) return { key, status: 'running' as NodeStatus }
      return { key, status: 'success' as NodeStatus }
    })

  // daily-metrics #1 / #2 成功
  addRun('daily-metrics', 1, {
    revNo: 2, mode: 'real', triggerType: 'cron', status: 'success', createdAt: daysAgo(1), startedAt: daysAgo(1), finishedAt: iso(now - 86_400_000 + 126_000), durationMs: 126_000, error: null,
    nodeStates: allDone(['fetch_orders', 'fetch_payments', 'fetch_inventory', 'aggregate_metrics', 'compare_metrics', 'validate_metrics', 'export_report', 'notify_success', 'archive_files', 'metrics_noop']),
  })
  addRun('daily-metrics', 2, {
    revNo: 3, mode: 'real', triggerType: 'cron', status: 'success', createdAt: hoursAgo(10), startedAt: hoursAgo(10), finishedAt: iso(now - 10 * 3_600_000 + 128_400), durationMs: 128_400, error: null,
    nodeStates: allDone(['fetch_orders', 'fetch_payments', 'fetch_inventory', 'aggregate_metrics', 'compare_metrics', 'validate_metrics', 'export_report', 'notify_success', 'archive_files', 'metrics_noop']),
  })

  // report-delivery #1 #2 成功，#3 失败
  for (let i = 1; i <= 2; i += 1) {
    addRun('report-delivery', i, {
      revNo: 4 + i - 1, mode: 'real', triggerType: 'cron', status: 'success', createdAt: daysAgo(3 - i), startedAt: daysAgo(3 - i), finishedAt: iso(now - (3 - i) * 86_400_000 + 52_000), durationMs: 52_000, error: null,
      nodeStates: allDone(['load_data', 'build_report', 'export_excel', 'notify_email']),
    })
  }
  addRun('report-delivery', 3, {
    revNo: 5, mode: 'real', triggerType: 'cron', status: 'failed', createdAt: hoursAgo(3), startedAt: hoursAgo(3), finishedAt: iso(now - 3 * 3_600_000 + 31_500), durationMs: 31_500,
    error: '节点「导出 Excel」执行失败：目标目录不可写：/exports/reports（示例错误）',
    nodeStates: [
      { key: 'load_data', status: 'success', logs: ['[07:30:00] 开始执行节点「准备数据」', '[07:30:01] 数据准备完成'] },
      { key: 'build_report', status: 'success', logs: ['[07:30:02] 开始执行节点「生成报表数据」', '[07:30:11] 生成 1,248 行报表数据'] },
      { key: 'export_excel', status: 'failed', error: '目标目录不可写：/exports/reports（示例错误）', logs: ['[07:30:12] 开始执行节点「导出 Excel」', '[07:30:12] 目标文件：/exports/reports/report-daily.xlsx', '[07:30:15] ERROR 写入失败：目标目录不可写（示例错误）', '[07:30:15] 重试 1/1', '[07:30:31] ERROR 写入失败：目标目录不可写（示例错误）', '[07:30:31] 节点执行失败'], attempts: 2, durationMs: 19_000 },
      { key: 'notify_email', status: 'skipped', logs: [] },
    ],
  })

  // api-health-check #1-#3 成功
  for (let i = 1; i <= 3; i += 1) {
    const t = now - (4 - i) * 30 * 60_000
    addRun('api-health-check', i, {
      revNo: 2, mode: 'real', triggerType: 'cron', status: 'success', createdAt: iso(t), startedAt: iso(t), finishedAt: iso(t + 4_200), durationMs: 4_200, error: null,
      nodeStates: allDone(['ping_gateway', 'check_result', 'alert_on_failure']),
    })
  }

  // live-watch #1 运行中（长时等待节点）
  {
    const rec = addRun('live-watch', 1, {
      revNo: 1, mode: 'real', triggerType: 'cron', status: 'running', createdAt: minutesAgo(6), startedAt: minutesAgo(6), finishedAt: null, durationMs: null, error: null,
      nodeStates: [
        { key: 'prepare_watch', status: 'success', startedAt: minutesAgo(6), finishedAt: minutesAgo(6), durationMs: 1_100, logs: ['[系统] 开始执行节点「准备巡检任务」', '[系统] 准备巡检完成'] },
        { key: 'wait_callback', status: 'running', startedAt: minutesAgo(6), finishedAt: null, durationMs: null, attempts: 1, logs: ['[系统] 开始等待外部回调', '[系统] 回调标识 live-watch-001，超时 3600 秒', '[系统] 仍在等待外部回调…'] },
        { key: 'finish_watch', status: 'pending', logs: [] },
      ],
    })
    rec.sim['wait_callback'] = { remaining: 7200, total: 7200, forceSuccess: false }
  }

  // file-archive #1 已取消
  addRun('file-archive', 1, {
    revNo: 1, mode: 'real', triggerType: 'cron', status: 'cancelled', createdAt: daysAgo(1), startedAt: daysAgo(1), finishedAt: iso(now - 86_400_000 + 9_300), durationMs: 9_300, error: null,
    nodeStates: [
      { key: 'collect_files', status: 'success', logs: ['[系统] 收集 28 个待归档文件'] },
      { key: 'archive_files_step', status: 'cancelled', logs: ['[系统] 开始执行节点「打包归档」', '[系统] 收到停止请求，节点已取消'] },
    ],
  })

  // data-reconcile #1 失败
  addRun('data-reconcile', 1, {
    revNo: 2, mode: 'real', triggerType: 'cron', status: 'failed', createdAt: hoursAgo(6), startedAt: hoursAgo(6), finishedAt: iso(now - 6 * 3_600_000 + 46_800), durationMs: 46_800,
    error: '节点「拉取来源 B」执行失败：请求超时（示例错误）',
    nodeStates: [
      { key: 'fetch_source_a', status: 'success', logs: ['[04:00:00] 开始执行节点「拉取来源 A」', '[04:00:08] 获取 12,430 条记录'] },
      { key: 'fetch_source_b', status: 'failed', error: '请求超时（示例错误）', attempts: 2, durationMs: 30_000, logs: ['[04:00:01] 开始执行节点「拉取来源 B」', '[04:00:15] WARN 请求超时，准备重试（1/1）', '[04:00:31] ERROR 请求超时（示例错误）', '[04:00:31] 节点执行失败'] },
      { key: 'merge_sources', status: 'skipped', logs: [] },
      { key: 'validate_merge', status: 'skipped', logs: [] },
      { key: 'compare_metrics_step', status: 'skipped', logs: [] },
      { key: 'reconcile_report', status: 'skipped', logs: [] },
    ],
  })

  // webhook-sync #1 已中断
  addRun('webhook-sync', 1, {
    revNo: 2, mode: 'real', triggerType: 'webhook', status: 'interrupted', createdAt: hoursAgo(8), startedAt: hoursAgo(8), finishedAt: iso(now - 8 * 3_600_000 + 5_400), durationMs: 5_400,
    error: '系统重启：运行被中断', params: { source: 'partner-a', batchSize: 50 },
    nodeStates: [
      { key: 'prepare_sync', status: 'success', logs: ['[系统] 请求参数检查通过（source=partner-a, batchSize=50）'] },
      { key: 'sync_remote', status: 'cancelled', logs: ['[系统] 开始推送同步请求', '[系统] 系统重启，节点执行被中断'] },
      { key: 'finish_sync', status: 'pending', logs: [] },
    ],
  })

  // weekly-rollup #1 成功
  addRun('weekly-rollup', 1, {
    revNo: 4, mode: 'real', triggerType: 'cron', status: 'success', createdAt: daysAgo(2), startedAt: daysAgo(2), finishedAt: iso(now - 2 * 86_400_000 + 64_000), durationMs: 64_000, error: null,
    nodeStates: [
      { key: 'collect_weekly', status: 'success' },
      { key: 'rollup_weekly', status: 'success' },
      {
        key: 'export_weekly',
        status: 'success',
        output: {
          ok: true,
          path: '/exports/weekly-rollup.xlsx',
          artifacts: [
            {
              name: '周报文件',
              url: 'https://example.com/exports/weekly-rollup.xlsx',
              kind: 'excel',
              description: '示例导出产物（显式 output.artifacts 声明）',
              rerun: { nodeKey: 'export_weekly', params: { flag: true } },
            },
          ],
        },
      },
    ],
  })

  // 子作业运行示例：api-health-check #4 由 daily-metrics #2 的 aggregate_metrics 节点同步调用
  {
    const childAt = now - 10 * 3_600_000 + 45_000
    addRun('api-health-check', 4, {
      revNo: 2, mode: 'real', triggerType: 'cron', status: 'success',
      createdAt: iso(childAt), startedAt: iso(childAt), finishedAt: iso(childAt + 4_200), durationMs: 4_200, error: null,
      parentJobCode: 'daily-metrics', parentRunSeq: 2, parentNodeKey: 'aggregate_metrics',
      nodeStates: allDone(['ping_gateway', 'check_result', 'alert_on_failure']),
    })
  }
}

function seedAlerts(state: MockState): void {
  state.alertsAvailable = true
  state.alertsAcked = {}
  state.alertsLastTickAt = minutesAgo(1)
  state.alertsStale = false
  state.alertsSource = 'watchdogFile'
  state.alertsActive = [
    {
      key: 'missed-daily-metrics-1016',
      kind: 'missed_schedule',
      job: 'daily-metrics',
      slot: '10:16',
      issue: '计划时间已过，但没有找到对应的成功运行',
      firstAt: minutesAgo(35),
      lastAt: minutesAgo(3),
      runSeq: null,
    },
    {
      key: 'failed-report-delivery-3',
      kind: 'run_failed',
      job: 'report-delivery',
      slot: '07:30',
      issue: '运行失败：目标目录不可写（示例错误）',
      firstAt: hoursAgo(3),
      lastAt: hoursAgo(3),
      runSeq: 3,
    },
  ]
  state.alertsHistory = [
    {
      key: 'resolved-api-health-check-1400',
      kind: 'missed_schedule',
      job: 'api-health-check',
      slot: '14:00',
      issue: '已补跑成功',
      firstAt: daysAgo(1),
      lastAt: daysAgo(1),
      runSeq: null,
      resolvedAt: hoursAgo(20),
      resolution: 'backfill_completed',
    },
    {
      key: 'resolved-webhook-sync-1',
      kind: 'run_interrupted',
      job: 'webhook-sync',
      slot: '02:00',
      issue: '系统重启导致运行中断',
      firstAt: hoursAgo(8),
      lastAt: hoursAgo(8),
      runSeq: 1,
      resolvedAt: hoursAgo(7),
      resolution: 'manual_rerun',
    },
  ]
}

function createSeedAudits(state: MockState): void {
  const actions: Array<[string, string, string, string]> = [
    ['auth.login.success', '用户 admin', '登录成功', 'admin'],
    ['job.publish', '作业 daily-metrics', '发布第 3 版', 'admin'],
    ['run.start', '作业 report-delivery', '按计划自动运行 #3', 'system'],
    ['job.update', '作业 daily-metrics', '保存草稿（重试次数 1 → 2）', 'admin'],
    ['plugin.resolve', '仓库 acme/eps-plugin-quality', '查找可用插件成功', 'admin'],
    ['job.publish', '作业 report-delivery', '发布第 5 版', 'admin'],
    ['user.create', '用户 operator', '创建操作员账号', 'admin'],
    ['run.stop', '运行 file-archive #1', '停止运行', 'operator'],
    ['plugin.rollback', '插件 @acme/eps-plugin-warehouse', '切换到 0.8.0 失败：启动时缺少必要组件', 'admin'],
    ['run.retry', '运行 data-reconcile #1', '重试失败节点', 'operator'],
    ['job.enable', '作业 weekly-rollup', '停用定时调度', 'admin'],
    ['auth.login.failure', '用户名 unknown', '登录失败：凭据错误', 'unknown'],
    ['user.update', '用户 editor', '角色调整为编辑者', 'admin'],
    ['plugin.install', '插件 @acme/eps-plugin-notify', '安装 1.2.0 成功', 'admin'],
    ['webhook.trigger', '作业 webhook-sync', '外部触发运行 #1', 'webhook'],
    ['job.validate', '作业 log-cleanup', '检查未通过：还没有节点', 'admin'],
    ['job.create', '作业 draft-example', '创建作业草稿', 'admin'],
    ['job.rollback', '作业 weekly-rollup', '恢复第 3 版到草稿', 'admin'],
    ['plugin.enable', '插件 @acme/eps-plugin-export', '启用插件', 'admin'],
    ['run.start', '作业 api-health-check', '按计划自动运行 #3', 'system'],
    ['user.delete', '用户 temp-user', '删除临时账号', 'admin'],
    ['auth.logout', '用户 editor', '退出登录', 'editor'],
  ]
  const now = Date.now()
  state.audits = actions.map(([action, target, summary, actor], idx) => ({
    id: idx + 1,
    at: iso(now - (actions.length - idx) * 17 * 60_000 - 25_000),
    actor,
    action,
    target,
    details: { summary, requestId: `mock-${String(1000 + idx)}` },
    ip: '127.0.0.1',
  }))
  state.nextAuditId = actions.length + 1
}

function buildInitialState(): MockState {
  const state: MockState = {
    installed: false,
    session: null,
    users: [
      { id: 'u_admin', numericId: 1, username: 'admin', displayName: '系统管理员', role: 'admin', active: true, password: MOCK_PASSWORD },
      { id: 'u_editor', numericId: 2, username: 'editor', displayName: '流程编辑者', role: 'editor', active: true, password: MOCK_PASSWORD },
      { id: 'u_operator', numericId: 3, username: 'operator', displayName: '值班操作员', role: 'operator', active: true, password: MOCK_PASSWORD },
      { id: 'u_viewer', numericId: 4, username: 'viewer', displayName: '只读查看者', role: 'viewer', active: true, password: MOCK_PASSWORD },
    ],
    jobs: [],
    runs: [],
    plugins: [],
    nodeTypes: [],
    audits: [],
    nextAuditId: 1,
    nextRevisionId: 1,
    resolverCommit: 'e5f60718293a4b5c6d7e8f901234567890123456',
    uploads: {},
    codeAssetsByUser: {},
    jobResourcesByJob: {},
    extensionPages: [],
    extensionSlots: [],
    extensionSettings: [],
    extensionSettingsFail: false,
    backfills: [],
    nextBackfillId: 1,
    alertsAvailable: true,
    alertsActive: [],
    alertsHistory: [],
    alertsAcked: {},
    alertsLastTickAt: null,
    alertsStale: false,
    alertsSource: 'watchdogFile',
    aiTokens: [],
    nextAiTokenId: 1,
  }
  seedPluginsAndNodes(state)
  createSeedJobs(state)
  seedRuns(state)
  seedAlerts(state)
  createSeedAudits(state)
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as MockSession
      const user = state.users.find((u) => u.username === saved.username)
      if (user && user.active && typeof saved.csrfToken === 'string') state.session = { username: saved.username, csrfToken: saved.csrfToken }
    }
  } catch {
    /* 忽略本地存储异常 */
  }
  return state
}

/* ------------------------------- 状态辅助 ------------------------------- */

function currentUser(state: MockState): (User & { password: string }) | null {
  if (!state.session) return null
  const user = state.users.find((u) => u.username === state.session?.username)
  if (!user || !user.active) return null
  return user
}

function publicUser(user: User): User {
  return { id: user.id, username: user.username, displayName: user.displayName, role: user.role, active: user.active }
}

function mockUserNumericId(state: MockState, username: string): number | null {
  const user = state.users.find((u) => u.username === username)
  return user ? user.numericId : null
}

/** A mock job is visible to non-admins only when it has a valid owner account and the caller owns or is granted it. */
function mockJobVisible(state: MockState, user: User, job: MockJobRecord): boolean {
  if (user.role === 'admin') return true
  if (job.owner === '' || !state.users.some((u) => u.username === job.owner)) return false
  if (job.owner === user.username) return true
  return job.authorizations.some(
    (entry) => entry.username === user.username && state.users.some((u) => u.username === entry.username),
  )
}

function visibleMockJobs(state: MockState, user: User): MockJobRecord[] {
  return state.jobs.filter((job) => mockJobVisible(state, user, job))
}

function findVisibleJob(state: MockState, user: User, code: string): MockJobRecord {
  const job = findJob(state, code)
  if (!mockJobVisible(state, user, job)) throw new MockHttpError(404, 'not_found', `作业 ${code} 不存在`)
  return job
}

function visibleMockJobCodes(state: MockState, user: User): Set<string> {
  return new Set(visibleMockJobs(state, user).map((job) => job.code))
}

function mockAuthorization(
  state: MockState,
  entry: { username: string; grantedBy: string | null; createdAt: string },
): JobAuthorization | null {
  const user = state.users.find((u) => u.username === entry.username)
  const userId = mockUserNumericId(state, entry.username)
  if (!user || userId === null) return null
  return {
    userId,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    active: user.active,
    grantedBy: entry.grantedBy,
    createdAt: entry.createdAt,
  }
}

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, editor: 2, admin: 3 }

function addAudit(state: MockState, actor: string, action: string, target: string, details: unknown = null): void {
  state.audits.push({
    id: state.nextAuditId,
    at: iso(Date.now()),
    actor,
    action,
    target,
    details,
    ip: '127.0.0.1',
  })
  state.nextAuditId += 1
  if (state.audits.length > 500) state.audits.splice(0, state.audits.length - 500)
}

function saveSession(state: MockState): void {
  try {
    if (state.session) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.session))
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* 忽略本地存储异常 */
  }
}

function computeNextRunAt(schedule: ScheduleSpec): string | null {
  const now = Date.now()
  switch (schedule.kind) {
    case 'manual':
      return null
    case 'interval':
      return iso(now + Math.max(1, schedule.intervalSeconds) * 1000)
    case 'date': {
      if (!schedule.runDate) return null
      const t = new Date(`${schedule.runDate}T09:00:00+08:00`).valueOf()
      return Number.isNaN(t) ? null : iso(t)
    }
    case 'cron': {
      const parts = schedule.cron.trim().split(/\s+/)
      const minute = Number(parts[0])
      const hour = Number(parts[1])
      if (!Number.isInteger(minute) || !Number.isInteger(hour) || minute < 0 || minute > 59 || hour < 0 || hour > 23) {
        return iso(now + 3_600_000)
      }
      // 按 Asia/Shanghai 计算下一次触发时刻（演示用近似）
      const shifted = new Date(now + 8 * 3_600_000)
      const base = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), hour, minute, 0)
      let candidate = base - 8 * 3_600_000
      if (candidate <= now) candidate += 86_400_000
      return iso(candidate)
    }
    default:
      return null
  }
}

function computeNextRunAtForSchedules(schedules: ScheduleSpec[]): string | null {
  let best: number | null = null
  for (const schedule of schedules) {
    const next = computeNextRunAt(schedule)
    if (!next) continue
    const ms = Date.parse(next)
    if (Number.isFinite(ms) && (best === null || ms < best)) best = ms
  }
  return best === null ? null : iso(best)
}

function jobTimezone(draft: JobDraft): string {
  const tz = draft.schedules?.[0]?.timezone ?? draft.schedule?.timezone
  return typeof tz === 'string' && tz.trim() ? tz : 'Asia/Shanghai'
}

function latestRevision(job: MockJobRecord): JobRevision | null {
  if (job.revisions.length === 0) return null
  return job.revisions[job.revisions.length - 1]
}

function isDirty(job: MockJobRecord): boolean {
  const rev = latestRevision(job)
  if (!rev) return true
  return JSON.stringify(job.draft) !== JSON.stringify(rev.definition)
}

function runDuration(rec: MockRunRecord): number | null {
  if (rec.durationMs !== null) return rec.durationMs
  if (rec.startedAt && rec.finishedAt) return Math.max(0, new Date(rec.finishedAt).valueOf() - new Date(rec.startedAt).valueOf())
  if (rec.startedAt && (rec.status === 'running' || rec.status === 'pending')) return Math.max(0, Date.now() - new Date(rec.startedAt).valueOf())
  return null
}

function runSummary(rec: MockRunRecord): RunSummary {
  return {
    jobCode: rec.jobCode,
    runSeq: rec.runSeq,
    revisionNo: rec.revisionNo,
    mode: rec.mode,
    triggerType: rec.triggerType,
    status: rec.status,
    createdAt: rec.createdAt,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
    durationMs: runDuration(rec),
    error: rec.error,
    parentJobCode: rec.parentJobCode,
    parentRunSeq: rec.parentRunSeq,
    parentNodeKey: rec.parentNodeKey,
    resourcesDigest: rec.resourcesDigest,
    resourcesFrom: rec.resourcesFrom,
  }
}

interface MockRunFilter {
  jobCode?: string
  parentJobCode?: string
  parentRunSeq?: number
  rootOnly?: boolean
  status?: RunStatus
  triggerType?: TriggerType
}

/** 与后端 GET /api/runs 过滤语义一致：parent 两参数必须成对且不能与 rootOnly 同用。 */
function filterMockRuns(state: MockState, filter: MockRunFilter): MockRunRecord[] {
  const hasParentJob = filter.parentJobCode !== undefined
  const hasParentSeq = filter.parentRunSeq !== undefined
  if (hasParentJob !== hasParentSeq) {
    throw new MockHttpError(400, 'invalid_request', 'parentJobCode and parentRunSeq must be provided together')
  }
  if (filter.rootOnly === true && hasParentJob) {
    throw new MockHttpError(400, 'invalid_request', 'rootOnly cannot be combined with parentJobCode/parentRunSeq')
  }
  let list = [...state.runs]
  if (filter.jobCode) list = list.filter((r) => r.jobCode === filter.jobCode)
  if (hasParentJob) {
    list = list.filter((r) => r.parentJobCode === filter.parentJobCode && r.parentRunSeq === filter.parentRunSeq)
  }
  if (filter.rootOnly === true) list = list.filter((r) => r.parentJobCode === null)
  if (filter.status) list = list.filter((r) => r.status === filter.status)
  if (filter.triggerType) list = list.filter((r) => r.triggerType === filter.triggerType)
  list.sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : b.runSeq - a.runSeq))
  return list
}

function runDetail(rec: MockRunRecord): RunDetail {
  const summary = runSummary(rec)
  return {
    ...summary,
    params: maskSecretParams(clone(rec.params), rec.def?.variableDefs),
    rerunOf: rec.rerunOf ? clone(rec.rerunOf) : null,
    nodes: rec.nodes.map((n) => ({
      ...n,
      reused: n.reused === true,
      reusedFromRunSeq:
        n.reused === true && typeof n.reusedFromRunSeq === 'number' ? n.reusedFromRunSeq : null,
      durationMs:
        n.durationMs ??
        (n.startedAt && (n.status === 'running' || n.status === 'pending')
          ? Math.max(0, Date.now() - new Date(n.startedAt).valueOf())
          : null),
      logs: [...n.logs],
    })),
  }
}

function jobSummary(state: MockState, job: MockJobRecord): JobSummary {
  const rev = latestRevision(job)
  const runs = state.runs.filter((r) => r.jobCode === job.code)
  const last = runs.length > 0 ? runs.reduce((a, b) => (b.runSeq > a.runSeq ? b : a)) : null
  const schedules = clone(job.draft.schedules ?? [job.draft.schedule])
  return {
    code: job.code,
    name: job.draft.name,
    description: job.draft.description,
    group: job.draft.group,
    tags: [...job.draft.tags],
    owner: state.users.some((u) => u.username === job.owner) ? job.owner : '',
    ownerUserId: mockUserNumericId(state, job.owner),
    enabled: job.enabled,
    schedule: schedules[0]!,
    schedules,
    revisionNo: rev?.revNo ?? null,
    revisionDirty: isDirty(job),
    nextRunAt: job.enabled ? computeNextRunAtForSchedules(schedules) : null,
    lastRun: last
      ? {
          runSeq: last.runSeq,
          status: last.status,
          startedAt: last.startedAt,
          finishedAt: last.finishedAt,
          durationMs: runDuration(last),
        }
      : null,
    updatedAt: job.updatedAt,
  }
}

function jobDetail(state: MockState, job: MockJobRecord): JobDetail {
  const rev = latestRevision(job)
  return {
    ...jobSummary(state, job),
    draft: clone(job.draft),
    webhookConfigured: job.webhookConfigured,
    revision: rev ? clone(rev) : null,
    authorizations: job.authorizations
      .map((entry) => mockAuthorization(state, entry))
      .filter((entry): entry is JobAuthorization => entry !== null),
  }
}

function findJob(state: MockState, code: string): MockJobRecord {
  const job = state.jobs.find((j) => j.code === code)
  if (!job) throw new MockHttpError(404, 'not_found', `作业 ${code} 不存在`)
  return job
}

function findRun(state: MockState, jobCode: string, runSeq: number): MockRunRecord {
  const rec = state.runs.find((r) => r.jobCode === jobCode && r.runSeq === runSeq)
  if (!rec) throw new MockHttpError(404, 'not_found', `运行记录 #${runSeq} 不存在`)
  return rec
}

/* ------------------------------- 作业校验 ------------------------------- */

function validateDraftVariables(draft: JobDraft): Issue[] {
  const issues: Issue[] = []
  const rawDefs = draft.variableDefs
  if (rawDefs !== undefined && !Array.isArray(rawDefs)) {
    issues.push({
      level: 'error',
      code: 'invalid_variable_defs',
      message: 'variableDefs must be an array',
      field: 'variableDefs',
      scope: 'graph',
    })
    return issues
  }
  const defs = Array.isArray(rawDefs) ? rawDefs : []
  const defaults =
    draft.defaultParams && typeof draft.defaultParams === 'object' && !Array.isArray(draft.defaultParams)
      ? (draft.defaultParams as Record<string, unknown>)
      : {}
  const nodeKeys = new Set((draft.graph?.nodes ?? []).map((node) => node.nodeKey))
  const reserved = new Set<string>([...BUILTIN_VARIABLE_NAMES, 'params', 'run', '_eps'])
  const seen = new Set<string>()
  defs.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push({
        level: 'error',
        code: 'invalid_variable_def',
        message: `variableDefs[${index}] must be an object`,
        field: `variableDefs[${index}]`,
        scope: 'graph',
      })
      return
    }
    const def = raw as unknown as Record<string, unknown>
    const key = def.key
    let validKey = false
    if (typeof key !== 'string' || !isValidVariableKey(key)) {
      issues.push({
        level: 'error',
        code: 'invalid_variable_key',
        message: `变量名「${String(key ?? '')}」格式无效：需以字母或下划线开头，仅包含字母、数字、下划线`,
        field: `variableDefs[${index}].key`,
        scope: 'graph',
      })
    } else {
      validKey = true
      if (seen.has(key)) {
        issues.push({
          level: 'error',
          code: 'duplicate_variable_key',
          message: `变量名「${key}」重复`,
          field: `variableDefs[${index}].key`,
          scope: 'graph',
        })
      }
      seen.add(key)
      if (reserved.has(key) || nodeKeys.has(key)) {
        issues.push({
          level: 'error',
          code: 'reserved_variable_key',
          message: `变量名「${key}」与内置变量、保留名或节点键冲突`,
          field: `variableDefs[${index}].key`,
          scope: 'graph',
        })
      }
    }
    const type = def.type
    const validType = isJobVariableType(type)
    if (!validType) {
      issues.push({
        level: 'error',
        code: 'invalid_variable_type',
        message: `变量「${String(key ?? '')}」的类型无效：仅支持 string/number/boolean/json`,
        field: `variableDefs[${index}].type`,
        scope: 'graph',
      })
    }
    if (def.required !== undefined && typeof def.required !== 'boolean') {
      issues.push({
        level: 'error',
        code: 'invalid_variable_required',
        message: `变量「${String(key ?? '')}」的 required 必须是布尔值`,
        field: `variableDefs[${index}].required`,
        scope: 'graph',
      })
    }
    if (def.secret !== undefined && typeof def.secret !== 'boolean') {
      issues.push({
        level: 'error',
        code: 'invalid_variable_secret',
        message: `变量「${String(key ?? '')}」的 secret 必须是布尔值`,
        field: `variableDefs[${index}].secret`,
        scope: 'graph',
      })
    }
    if (def.description !== undefined && typeof def.description !== 'string') {
      issues.push({
        level: 'error',
        code: 'invalid_variable_description',
        message: `变量「${String(key ?? '')}」的 description 必须是字符串`,
        field: `variableDefs[${index}].description`,
        scope: 'graph',
      })
    }
    const secretRefRaw = def.secretRef
    if (secretRefRaw === undefined) {
      if (def.secret === true) {
        issues.push({
          level: 'error',
          code: 'missing_variable_secret_ref',
          message: `敏感变量「${String(key ?? '')}」必须填写密钥引用（secretRef）`,
          field: `variableDefs[${index}].secretRef`,
          scope: 'graph',
        })
      }
    } else {
      if (typeof secretRefRaw !== 'string' || secretRefRaw === '' || secretRefFormatError(secretRefRaw) !== null) {
        issues.push({
          level: 'error',
          code: 'invalid_variable_secret_ref',
          message: `变量「${String(key ?? '')}」的 secretRef 必须是非空、无空白/控制字符的字符串`,
          field: `variableDefs[${index}].secretRef`,
          scope: 'graph',
        })
      } else if (validType && type !== 'string') {
        issues.push({
          level: 'error',
          code: 'invalid_variable_secret_ref',
          message: `变量「${String(key ?? '')}」的密钥引用仅支持 string 类型`,
          field: `variableDefs[${index}].secretRef`,
          scope: 'graph',
        })
      }
      if (
        typeof secretRefRaw === 'string' &&
        secretRefRaw !== '' &&
        validKey &&
        validType &&
        typeof key === 'string' &&
        Object.prototype.hasOwnProperty.call(defaults, key)
      ) {
        issues.push({
          level: 'error',
          code: 'secret_variable_default_not_allowed',
          message: `密钥引用变量「${key}」不能设置默认值`,
          field: `defaultParams.${key}`,
          scope: 'graph',
        })
      }
    }
    if (
      secretRefRaw === undefined &&
      validKey &&
      validType &&
      typeof key === 'string' &&
      Object.prototype.hasOwnProperty.call(defaults, key)
    ) {
      if (!isValueOfVariableType(type, defaults[key])) {
        issues.push({
          level: 'error',
          code: 'invalid_variable_default',
          message: `变量「${key}」的默认值与类型 ${type} 不匹配`,
          field: `defaultParams.${key}`,
          scope: 'graph',
        })
      }
    }
  })
  return issues
}

interface RuntimeVariableIssue {
  key: string
  reason: 'missing' | 'invalid_type' | 'override_not_allowed' | 'secret_unavailable'
}

function mockSecretRefUnavailable(ref: string): boolean {
  const name = ref.startsWith('secret://') ? ref.slice('secret://'.length) : ref.startsWith('secret:') ? ref.slice('secret:'.length) : ref
  // mock 约定：以 missing / unconfigured 开头的密钥引用模拟服务端未配置（用于测试 422 secret_unavailable）
  return /^(missing|unconfigured)/i.test(name)
}

function validateRuntimeVariables(definition: JobDraft, params: Record<string, unknown>): RuntimeVariableIssue[] {
  const issues: RuntimeVariableIssue[] = []
  const defs = Array.isArray(definition.variableDefs) ? definition.variableDefs : []
  for (const raw of defs) {
    if (!raw || typeof raw !== 'object') continue
    const def = raw as unknown as Record<string, unknown>
    const key = def.key
    if (typeof key !== 'string' || key === '') continue
    // 密钥引用变量由服务端密钥注入，不作为普通 params 校验
    if (typeof def.secretRef === 'string' && def.secretRef !== '') continue
    const value = Object.prototype.hasOwnProperty.call(params, key) ? params[key] : undefined
    if (value === undefined) {
      if (def.required === true) issues.push({ key, reason: 'missing' })
      continue
    }
    if (isJobVariableType(def.type) && !isValueOfVariableType(def.type, value)) {
      issues.push({ key, reason: 'invalid_type' })
    }
  }
  return issues
}

/** 校验 secretRef 变量：用户显式传入同名 key → override_not_allowed；引用不可用 → secret_unavailable。 */
function validateRuntimeSecretRefs(
  definition: JobDraft,
  userParams: Record<string, unknown> | null | undefined,
  checkAvailability = true,
): RuntimeVariableIssue[] {
  const issues: RuntimeVariableIssue[] = []
  const defaults =
    definition.defaultParams && typeof definition.defaultParams === 'object' && !Array.isArray(definition.defaultParams)
      ? definition.defaultParams
      : {}
  for (const { key, secretRef } of secretRefVariableEntries(definition.variableDefs)) {
    if (
      (userParams && Object.prototype.hasOwnProperty.call(userParams, key)) ||
      Object.prototype.hasOwnProperty.call(defaults, key)
    ) {
      issues.push({ key, reason: 'override_not_allowed' })
      continue
    }
    if (checkAvailability && mockSecretRefUnavailable(secretRef)) {
      issues.push({ key, reason: 'secret_unavailable' })
    }
  }
  return issues
}

/** 把 secretRef 变量以引用标记写入 run.params（模拟后端 params_json 仅存 secret://<ref>）；响应时由 masking 变成 ***。 */
function injectMockSecretRefParams(definition: JobDraft, params: Record<string, unknown>): void {
  for (const { key, secretRef } of secretRefVariableEntries(definition.variableDefs)) {
    params[key] =
      secretRef.startsWith('secret://') || secretRef.startsWith('secret:')
        ? secretRef
        : `secret://${secretRef}`
  }
}

function assertMockRuntimeVariables(
  definition: JobDraft,
  mergedParams: Record<string, unknown>,
  userParams: Record<string, unknown> | null | undefined,
): void {
  const issues = [
    ...validateRuntimeSecretRefs(definition, userParams),
    ...validateRuntimeVariables(definition, mergedParams),
  ]
  if (issues.length > 0) {
    throw new MockHttpError(
      422,
      'variable_validation_failed',
      `Variable validation failed: ${issues.map((issue) => `${issue.key} (${issue.reason})`).join(', ')}`,
      { variables: issues },
    )
  }
  injectMockSecretRefParams(definition, mergedParams)
}

function validateDraft(state: MockState, draft: JobDraft): Issue[] {
  const issues: Issue[] = []
  if (!draft.name || !draft.name.trim()) {
    issues.push({ level: 'error', code: 'name_required', message: '作业名称不能为空', field: 'name' })
  }
  const nodes = Array.isArray(draft.graph?.nodes) ? draft.graph.nodes : []
  const edges = Array.isArray(draft.graph?.edges) ? draft.graph.edges : []
  const hooks = Array.isArray(draft.graph?.hooks) ? draft.graph.hooks : []
  if (nodes.length === 0) {
    issues.push({ level: 'error', code: 'graph_empty', message: '画布至少需要一个节点', scope: 'graph' })
  }
  const seenKeys = new Set<string>()
  const keyPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/
  for (const node of nodes) {
    const key = node.nodeKey
    if (!key || !keyPattern.test(key)) {
      issues.push({ level: 'error', code: 'node_key_invalid', message: `节点键「${key || '空'}」格式无效：需以字母或下划线开头，仅包含字母、数字、下划线和连字符`, nodeKey: key, field: 'nodeKey', scope: 'node' })
    }
    if (seenKeys.has(key)) {
      issues.push({ level: 'error', code: 'node_key_duplicate', message: `节点键「${key}」重复`, nodeKey: key, field: 'nodeKey', scope: 'node' })
    }
    seenKeys.add(key)
    const type = state.nodeTypes.find((t) => t.code === node.typeCode)
    if (!type) {
      issues.push({ level: 'error', code: 'node_type_unknown', message: `节点类型「${node.typeCode}」不存在或未注册`, nodeKey: key, field: 'typeCode', scope: 'node' })
      continue
    }
    if (!type.available) {
      issues.push({ level: 'error', code: 'node_type_unavailable', message: `节点类型「${type.displayName}」当前不可用：${type.error ?? '插件不可用'}`, nodeKey: key, field: 'typeCode', scope: 'node' })
    }
    if (!nodeSupportsScope(type, 'flow')) {
      issues.push({
        level: 'error',
        code: 'node_scope_invalid',
        message: `节点类型「${type.displayName}」不能放在流程中（允许的位置：${nodeScopePlacementLabel(nodeScopes(type))}）`,
        nodeKey: key,
        field: 'typeCode',
        scope: 'node',
      })
      continue
    }
    const config = node.config && typeof node.config === 'object' ? node.config : {}
    const required = getRequiredFields(type.configSchema)
    for (const [propKey, prop] of getSchemaProperties(type.configSchema)) {
      const value = (config as Record<string, unknown>)[propKey]
      const label = schemaFieldLabel(propKey, prop)
      if (required.includes(propKey)) {
        const empty =
          value === undefined ||
          value === null ||
          (typeof value === 'string' && value.trim() === '') ||
          (Array.isArray(value) && value.length === 0)
        if (empty) {
          issues.push({ level: 'error', code: 'node_config_required', message: `缺少必填配置项「${label}」`, nodeKey: key, field: `config.${propKey}`, scope: 'node' })
          continue
        }
      }
      if (Array.isArray(prop.enum) && value !== undefined && value !== null && value !== '' && !prop.enum.includes(value)) {
        issues.push({ level: 'error', code: 'node_config_enum', message: `配置项「${label}」的值不在允许范围内`, nodeKey: key, field: `config.${propKey}`, scope: 'node' })
      }
    }
    if (typeof node.timeoutOverride === 'number' && node.timeoutOverride <= 0) {
      issues.push({ level: 'error', code: 'node_timeout_invalid', message: '节点超时覆盖必须大于 0 秒', nodeKey: key, field: 'timeoutOverride', scope: 'node' })
    }
    if (typeof node.retryOverride === 'number' && node.retryOverride < 0) {
      issues.push({ level: 'error', code: 'node_retry_invalid', message: '节点重试覆盖不能小于 0', nodeKey: key, field: 'retryOverride', scope: 'node' })
    }
  }
  const keySet = new Set(nodes.map((n) => n.nodeKey))
  const edgeSeen = new Set<string>()
  edges.forEach((edge, index) => {
    if (!keySet.has(edge.fromNodeKey) || !keySet.has(edge.toNodeKey)) {
      issues.push({ level: 'error', code: 'edge_node_missing', message: `连线 ${edge.fromNodeKey} → ${edge.toNodeKey} 引用了不存在的节点`, field: `graph.edges[${index}]`, scope: 'edge' })
    }
    if (edge.fromNodeKey === edge.toNodeKey) {
      issues.push({ level: 'error', code: 'edge_self_loop', message: '不允许节点连接到自身', nodeKey: edge.fromNodeKey, field: `graph.edges[${index}]`, scope: 'edge' })
    }
    const id = `${edge.fromNodeKey}→${edge.toNodeKey}`
    if (edgeSeen.has(id)) {
      issues.push({ level: 'error', code: 'edge_duplicate', message: `连线 ${id} 重复`, field: `graph.edges[${index}]`, scope: 'edge' })
    }
    edgeSeen.add(id)
  })
  // 环路检测（Kahn 剩余节点）
  if (nodes.length > 0 && edges.length > 0) {
    const order = topologicalOrder(nodes, edges)
    const indegree = new Map<string, number>()
    for (const k of keySet) indegree.set(k, 0)
    for (const e of edges) {
      if (keySet.has(e.toNodeKey)) indegree.set(e.toNodeKey, (indegree.get(e.toNodeKey) ?? 0) + 1)
    }
    const processed = new Set<string>()
    const queue = [...keySet].filter((k) => (indegree.get(k) ?? 0) === 0)
    while (queue.length > 0) {
      const cur = queue.shift() as string
      processed.add(cur)
      for (const e of edges) {
        if (e.fromNodeKey !== cur || !keySet.has(e.toNodeKey)) continue
        const deg = (indegree.get(e.toNodeKey) ?? 0) - 1
        indegree.set(e.toNodeKey, deg)
        if (deg === 0) queue.push(e.toNodeKey)
      }
    }
    if (processed.size < keySet.size && order.length === keySet.size) {
      const cycleKeys = [...keySet].filter((k) => !processed.has(k))
      issues.push({ level: 'error', code: 'graph_cycle', message: `图中存在环路，涉及节点：${cycleKeys.join('、')}`, scope: 'graph' })
    }
  }
  // 调度
  const schedules =
    Array.isArray(draft.schedules) && draft.schedules.length > 0
      ? draft.schedules
      : draft.schedule
        ? [draft.schedule]
        : []
  if (schedules.length === 0) {
    issues.push({ level: 'error', code: 'schedule_missing', message: '缺少调度配置', field: 'schedule', scope: 'schedule' })
  } else {
    const multi = schedules.length > 1
    const timezone = schedules[0]?.timezone ?? ''
    schedules.forEach((schedule, index) => {
      const prefix = multi ? `schedules[${index}].` : 'schedule.'
      if (multi && schedule.kind === 'manual') {
        issues.push({
          level: 'error',
          code: 'schedule_manual_combined',
          message: '手动运行不能与其他排期组合',
          field: `schedules[${index}].kind`,
          scope: 'schedule',
        })
      }
      if (multi && schedule.timezone !== timezone) {
        issues.push({
          level: 'error',
          code: 'schedule_timezone_mismatch',
          message: '多组排期必须使用同一时区',
          field: `schedules[${index}].timezone`,
          scope: 'schedule',
        })
      }
      if (!schedule.timezone || !schedule.timezone.trim()) {
        issues.push({ level: 'error', code: 'schedule_timezone_required', message: '时区不能为空，例如 Asia/Shanghai', field: `${prefix}timezone`, scope: 'schedule' })
      }
      if (schedule.kind === 'cron') {
        const parts = (schedule.cron ?? '').trim().split(/\s+/).filter(Boolean)
        if (parts.length !== 5) {
          issues.push({ level: 'error', code: 'schedule_cron_invalid', message: '定时规则需要 5 段（分 时 日 月 周），例如 0 8 * * *', field: `${prefix}cron`, scope: 'schedule' })
        }
        if (typeof schedule.misfireGraceSeconds !== 'number' || schedule.misfireGraceSeconds < 0) {
          issues.push({ level: 'error', code: 'schedule_misfire_invalid', message: '错过触发宽限秒数不能小于 0', field: `${prefix}misfireGraceSeconds`, scope: 'schedule' })
        }
      }
      if (schedule.kind === 'interval') {
        if (typeof schedule.intervalSeconds !== 'number' || schedule.intervalSeconds <= 0) {
          issues.push({ level: 'error', code: 'schedule_interval_invalid', message: '间隔秒数必须大于 0', field: `${prefix}intervalSeconds`, scope: 'schedule' })
        }
      }
      if (schedule.kind === 'date' && (!schedule.runDate || !/^\d{4}-\d{2}-\d{2}$/.test(schedule.runDate))) {
        issues.push({ level: 'error', code: 'schedule_date_invalid', message: '请选择有效的运行日期（YYYY-MM-DD）', field: `${prefix}runDate`, scope: 'schedule' })
      }
    })
  }
  // 并发与超时
  const conc = draft.concurrency
  if (conc) {
    if (conc.policy === 'queue' && (typeof conc.queueLimit !== 'number' || conc.queueLimit < 1)) {
      issues.push({ level: 'error', code: 'concurrency_queue_invalid', message: '排队策略下队列上限必须大于等于 1', field: 'concurrency.queueLimit' })
    }
    if (typeof conc.maxParallelNodes !== 'number' || conc.maxParallelNodes < 1) {
      issues.push({ level: 'error', code: 'concurrency_parallel_invalid', message: '最大并行节点数必须大于等于 1', field: 'concurrency.maxParallelNodes' })
    }
  }
  if (typeof draft.retryNum !== 'number' || draft.retryNum < 0) {
    issues.push({ level: 'error', code: 'retry_num_invalid', message: '重试次数不能小于 0', field: 'retryNum' })
  }
  if (typeof draft.nodeTimeoutSeconds !== 'number' || draft.nodeTimeoutSeconds <= 0) {
    issues.push({ level: 'error', code: 'node_timeout_required', message: '节点默认超时时间必须大于 0 秒', field: 'nodeTimeoutSeconds' })
  }
  if (typeof draft.runTimeoutSeconds !== 'number' || draft.runTimeoutSeconds <= 0) {
    issues.push({ level: 'error', code: 'run_timeout_required', message: '运行超时时间必须大于 0 秒', field: 'runTimeoutSeconds' })
  }
  // 钩子
  for (const hook of hooks as HookSpec[]) {
    const type = state.nodeTypes.find((t) => t.code === hook.typeCode)
    if (!type) {
      issues.push({ level: 'error', code: 'hook_type_unknown', message: `完成后动作的类型「${hook.typeCode}」不存在`, field: 'graph.hooks', scope: 'hook' })
    } else if (!nodeSupportsScope(type, 'hook')) {
      issues.push({
        level: 'error',
        code: 'hook_scope_invalid',
        message: `完成后动作的类型「${type.displayName}」不能用于钩子（允许的位置：${nodeScopePlacementLabel(nodeScopes(type))}）`,
        field: 'graph.hooks',
        scope: 'hook',
      })
    }
  }
  issues.push(...validateDraftVariables(draft))
  // 警告
  if (draft.name && draft.name.trim() && nodes.length > 1 && edges.length === 0) {
    issues.push({ level: 'warning', code: 'graph_no_edges', message: '画布中有多个节点但没有任何连线，所有节点将并行执行', scope: 'graph' })
  }
  if (typeof draft.retryNum === 'number' && draft.retryNum === 0) {
    issues.push({ level: 'warning', code: 'retry_num_zero', message: '未设置重试次数，节点失败后不会自动重试', field: 'retryNum' })
  }
  return issues
}

function ensureValidDraft(body: Partial<JobDraft>): JobDraft {
  const schedules =
    Array.isArray(body.schedules) && body.schedules.length > 0
      ? clone(body.schedules)
      : [body.schedule ? clone(body.schedule) : baseSchedule('manual')]
  return baseDraft({
    name: typeof body.name === 'string' ? body.name : '',
    description: typeof body.description === 'string' ? body.description : '',
    group: typeof body.group === 'string' ? body.group : '',
    tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
    schedule: schedules[0]!,
    schedules,
    concurrency: body.concurrency ?? { policy: 'allow', queueLimit: 1, maxParallelNodes: 4 },
    defaultParams:
      body.defaultParams && typeof body.defaultParams === 'object' && !Array.isArray(body.defaultParams)
        ? body.defaultParams
        : {},
    variableDefs: normalizeJobVariableDefs(body.variableDefs),
    retryNum: typeof body.retryNum === 'number' ? body.retryNum : 0,
    nodeTimeoutSeconds: typeof body.nodeTimeoutSeconds === 'number' ? body.nodeTimeoutSeconds : 300,
    runTimeoutSeconds: typeof body.runTimeoutSeconds === 'number' ? body.runTimeoutSeconds : 3600,
    graph: {
      nodes: Array.isArray(body.graph?.nodes) ? clone(body.graph.nodes) : [],
      edges: Array.isArray(body.graph?.edges) ? clone(body.graph.edges) : [],
      hooks: Array.isArray(body.graph?.hooks) ? clone(body.graph.hooks) : [],
    },
  })
}

/* ------------------------------- 运行模拟 ------------------------------- */

function logLine(now: number, text: string): string {
  const d = new Date(now)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `[${hh}:${mm}:${ss}] ${text}`
}

function emitLog(rec: MockRunRecord, nodeKey: string, line: string): void {
  emitMockEvent('log', { jobCode: rec.jobCode, runSeq: rec.runSeq, nodeKey, line })
}

function emitNodeUpdated(rec: MockRunRecord, node: NodeRun): void {
  emitMockEvent('node.updated', { ...clone(node), jobCode: rec.jobCode, runSeq: rec.runSeq })
}

function emitRunUpdated(rec: MockRunRecord): void {
  emitMockEvent('run.updated', runDetail(rec))
}

function pushNodeLog(rec: MockRunRecord, node: NodeRun, line: string): void {
  node.logs.push(line)
  if (node.logs.length > 500) node.logs.splice(0, node.logs.length - 500)
  emitLog(rec, node.nodeKey, line)
}

function specFor(rec: MockRunRecord, nodeKey: string): NodeSpec | undefined {
  return rec.def?.graph.nodes.find((n) => n.nodeKey === nodeKey)
}

function simulateOutput(rec: MockRunRecord, node: NodeRun, spec: NodeSpec | undefined): unknown {
  const type = stateRef.nodeTypes.find((t) => t.code === node.typeCode)
  const base = { nodeKey: node.nodeKey, typeCode: node.typeCode, simulated: true }
  if (rec.mode === 'test' && type?.sideEffects && type.runInTestMode !== true) {
    return { ...base, preview: true, dryRun: true, sideEffectSkipped: true, note: '试运行：已跳过对外部的影响，仅返回预览' }
  }
  switch (node.typeCode) {
    case 'general.noop':
      return { ...base, ok: true, message: spec?.config?.message ?? '空操作' }
    case 'general.http_request':
      return { ...base, status: 200, body: { items: 3, ok: true }, headers: { 'content-type': 'application/json' } }
    case 'general.condition':
      return { ...base, result: true, branch: true }
    case 'acme.metrics.aggregate':
      return { ...base, rowCount: 3, rows: [{ region: '示例区域', value: 1280 }, { region: '示例区域 B', value: 940 }] }
    case 'acme.metrics.compare':
      return { ...base, current: 1280, previous: 1180, ratio: 1.0847 }
    case 'acme.export.excel':
      return { ...base, filePath: `/exports/${String(spec?.config?.filename ?? 'report.xlsx')}`, rowCount: 3 }
    case 'notify.email':
      return { ...base, sent: true, messageId: 'mock-message-0001' }
    case 'general.webhook_notify':
      return { ...base, delivered: true, statusCode: 200 }
    case 'alerts.notify':
      return { ...base, ok: true, sent: Array.isArray(spec?.config?.channels) ? spec.config.channels.length : 0, failed: 0, results: [] }
    case 'general.command':
      return { ...base, exitCode: 0, stdout: 'ok', stderr: '' }
    case 'general.code':
      return { ...base, ok: true, _result: { rows: 3 }, rows_affected: 3 }
    case 'general.script':
      return { ...base, returncode: 0, stdout: 'ok\n', stderr: '', json: null }
    case 'general.wait_external':
      return { ...base, payload: { callback: true } }
    default:
      return { ...base, ok: true }
  }
}

function startNode(rec: MockRunRecord, node: NodeRun, now: number, forceSuccess: boolean): void {
  node.status = 'running'
  node.startedAt = iso(now)
  node.finishedAt = null
  node.durationMs = null
  node.attempts += 1
  node.error = null
  const spec = specFor(rec, node.nodeKey)
  let ticks = 3
  if (node.typeCode === 'general.wait_external') ticks = 40
  if (spec?.config && typeof spec.config.seconds === 'number') ticks = Math.min(10, Math.max(2, Math.round(spec.config.seconds / 2)))
  if (rec.sim[node.nodeKey]) ticks = rec.sim[node.nodeKey].total
  rec.sim[node.nodeKey] = { remaining: ticks, total: ticks, forceSuccess }
  pushNodeLog(rec, node, logLine(now, `开始执行节点「${node.title}」（${node.typeCode}）`))
  pushNodeLog(rec, node, logLine(now, `运行参数：${JSON.stringify(rec.params)}`))
  if (rec.mode === 'test') {
    pushNodeLog(
      rec,
      node,
      logLine(
        now,
        rec.def?.graph.nodes.find((n) => n.nodeKey === node.nodeKey)?.typeCode === 'alerts.notify'
          ? '当前为试运行：告警节点仍会真实发送（固定文案标记「测试运行」）'
          : '当前为试运行：会产生外部影响的节点只返回预览，不会真正执行',
      ),
    )
  }
  emitNodeUpdated(rec, node)
}

function finishNode(rec: MockRunRecord, node: NodeRun, now: number, forceSuccess: boolean): void {
  const spec = specFor(rec, node.nodeKey)
  const type = stateRef.nodeTypes.find((t) => t.code === node.typeCode)
  const commandText = String(spec?.config?.command ?? '')
  const shouldFail = !forceSuccess && node.typeCode === 'general.command' && commandText.includes('exit 1')
  node.finishedAt = iso(now)
  node.durationMs = node.startedAt ? Math.max(0, now - new Date(node.startedAt).valueOf()) : 0
  if (shouldFail) {
    node.status = 'failed'
    node.error = '命令执行失败：退出码 1（示例错误）'
    node.output = { nodeKey: node.nodeKey, exitCode: 1, stderr: 'simulated failure' }
    pushNodeLog(rec, node, logLine(now, 'ERROR 命令执行失败：退出码 1（示例错误）'))
    pushNodeLog(rec, node, logLine(now, '节点执行失败'))
  } else {
    node.status = 'success'
    node.error = null
    node.output = simulateOutput(rec, node, spec)
    const note = rec.mode === 'test' && type?.sideEffects ? '（试运行：已跳过对外部的影响）' : ''
    pushNodeLog(rec, node, logLine(now, `节点执行完成${note}，耗时 ${node.durationMs}ms`))
  }
  emitNodeUpdated(rec, node)
}

function advanceRun(rec: MockRunRecord, now: number): boolean {
  let changed = false
  if (rec.status === 'pending') {
    rec.status = 'running'
    rec.startedAt = rec.startedAt ?? iso(now)
    changed = true
  }
  if (rec.status !== 'running') return changed
  const running = rec.nodes.find((n) => n.status === 'running')
  if (running) {
    const sim = rec.sim[running.nodeKey]
    if (sim) {
      sim.remaining -= 1
      if (sim.remaining <= 0) {
        finishNode(rec, running, now, sim.forceSuccess)
        changed = true
      }
    } else {
      finishNode(rec, running, now, true)
      changed = true
    }
  }
  if (!rec.nodes.some((n) => n.status === 'running')) {
    const nextKey = rec.order.find((key) => {
      const node = rec.nodes.find((n) => n.nodeKey === key)
      return node && node.status === 'pending'
    })
    if (nextKey) {
      const next = rec.nodes.find((n) => n.nodeKey === nextKey)
      if (next) {
        startNode(rec, next, now, rec.sim[nextKey]?.forceSuccess ?? false)
        changed = true
      }
    } else if (!rec.nodes.some((n) => n.status === 'pending')) {
      const failed = rec.nodes.find((n) => n.status === 'failed')
      rec.status = failed ? 'failed' : 'success'
      rec.finishedAt = iso(now)
      rec.durationMs = rec.startedAt ? Math.max(0, now - new Date(rec.startedAt).valueOf()) : 0
      rec.error = failed ? `节点「${failed.title}」执行失败：${failed.error ?? '未知错误'}` : null
      changed = true
    }
  }
  return changed
}

function advanceAllRuns(state: MockState): void {
  const now = Date.now()
  for (const rec of state.runs) {
    if (rec.status !== 'pending' && rec.status !== 'running') continue
    const changed = advanceRun(rec, now)
    if (changed) emitRunUpdated(rec)
  }
}

function createRunRecord(
  state: MockState,
  job: MockJobRecord,
  mode: RunMode,
  triggerType: TriggerType,
  params: Record<string, unknown>,
  opts: { definition: JobDraft; revisionNo: number | null; nodesSubset?: NodeSpec[]; forceSuccess?: boolean },
): MockRunRecord {
  const seq = job.lastSeq + 1
  job.lastSeq = seq
  const def = clone(opts.definition)
  const specs = opts.nodesSubset ?? def.graph.nodes
  const order = topologicalOrder(def.graph.nodes, def.graph.edges).filter((key) => specs.some((s) => s.nodeKey === key))
  const orderedSpecs = [...specs].sort((a, b) => order.indexOf(a.nodeKey) - order.indexOf(b.nodeKey))
  const nodes: NodeRun[] = orderedSpecs.map((spec) => {
    const type = state.nodeTypes.find((t) => t.code === spec.typeCode)
    return {
      nodeKey: spec.nodeKey,
      typeCode: spec.typeCode,
      title: spec.title || type?.displayName || spec.typeCode,
      status: 'pending',
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      output: null,
      error: null,
      logs: [],
      reused: false,
      reusedFromRunSeq: null,
    }
  })
  const rec: MockRunRecord = {
    jobCode: job.code,
    runSeq: seq,
    revisionNo: opts.revisionNo,
    mode,
    triggerType,
    status: 'pending',
    createdAt: iso(Date.now()),
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    error: null,
    parentJobCode: null,
    parentRunSeq: null,
    parentNodeKey: null,
    resourcesDigest: '',
    resourcesFrom: mode === 'test' ? 'draft' : 'revision',
    params: clone(params),
    nodes,
    order: orderedSpecs.map((s) => s.nodeKey),
    sim: {},
    def,
    rerunOf: null,
  }
  if (opts.nodesSubset) {
    for (const spec of specs) rec.sim[spec.nodeKey] = { remaining: 3, total: 3, forceSuccess: true }
  }
  if (opts.forceSuccess) {
    for (const spec of specs) rec.sim[spec.nodeKey] = { remaining: 3, total: 3, forceSuccess: true }
  }
  state.runs.push(rec)
  return rec
}

/* --------------------------- 重跑 / 批量运行 / 告警模拟 --------------------------- */

function rerunMockRun(
  state: MockState,
  jobCode: string,
  runSeq: number,
  input: Record<string, unknown>,
  actor: string,
): MockRunRecord {
  const rec = findRun(state, jobCode, runSeq)
  const rawNodeKey = input.nodeKey
  if (typeof rawNodeKey !== 'string' || rawNodeKey.trim() === '') {
    throw new MockHttpError(400, 'invalid_request', 'nodeKey 必须是非空字符串')
  }
  const nodeKey = rawNodeKey.trim()
  const scopeRaw = input.scope
  const scope = scopeRaw === undefined || scopeRaw === null || scopeRaw === '' ? 'downstream' : scopeRaw
  if (scope !== 'node' && scope !== 'downstream') {
    throw new MockHttpError(400, 'invalid_request', "scope 只支持 'node' 或 'downstream'")
  }
  const rawParams = input.params
  if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== 'object' || Array.isArray(rawParams))) {
    throw new MockHttpError(400, 'invalid_request', 'params 必须是对象')
  }
  const paramsOverride = rawParams ? { ...(rawParams as Record<string, unknown>) } : undefined
  if (rec.status === 'pending' || rec.status === 'running') {
    throw new MockHttpError(409, 'conflict', '运行尚未结束，暂时不能重跑')
  }
  if (!rec.nodes.some((n) => n.nodeKey === nodeKey)) {
    throw new MockHttpError(404, 'node_not_found', `节点 ${nodeKey} 不存在于本次运行`)
  }
  const job = findJob(state, jobCode)
  let definition: JobDraft
  let revisionNo: number | null
  if (rec.mode === 'test') {
    definition = job.draft
    revisionNo = null
  } else {
    const rev = latestRevision(job)
    if (!rev) throw new MockHttpError(409, 'revision_missing', '还没有发布过，暂时不能重跑正式运行')
    if (isDirty(job)) throw new MockHttpError(409, 'revision_dirty', '当前有修改还没发布，重跑正式运行前请先发布。')
    definition = rev.definition
    revisionNo = rev.revNo
  }
  if (!definition.graph.nodes.some((n) => n.nodeKey === nodeKey)) {
    throw new MockHttpError(404, 'node_not_found', `节点 ${nodeKey} 不在当前作业定义中`)
  }

  // 目标节点：scope=node 仅自身；scope=downstream 目标 + 全部后代。
  const target = new Set<string>([nodeKey])
  if (scope === 'downstream') {
    const queue = [nodeKey]
    while (queue.length > 0) {
      const current = queue.shift()!
      for (const edge of definition.graph.edges) {
        if (edge.fromNodeKey === current && !target.has(edge.toNodeKey)) {
          target.add(edge.toNodeKey)
          queue.push(edge.toNodeKey)
        }
      }
    }
  }
  // 原 definition 与当前 definition 不一致时不复用（全部节点重新执行）。
  const canReuse = rec.def !== null && JSON.stringify(rec.def) === JSON.stringify(definition)
  const params = {
    ...clone(definition.defaultParams ?? {}),
    ...rec.params,
    ...(paramsOverride ?? {}),
  }
  assertMockRuntimeVariables(definition, params, paramsOverride ?? {})
  const newRec = createRunRecord(state, job, rec.mode, 'rerun', params, { definition, revisionNo })
  newRec.rerunOf = { jobCode: rec.jobCode, runSeq: rec.runSeq, nodeKey, scope }
  if (canReuse) {
    for (const node of newRec.nodes) {
      if (target.has(node.nodeKey)) continue
      const old = rec.nodes.find((item) => item.nodeKey === node.nodeKey)
      if (!old) continue
      node.status = old.status
      node.attempts = old.attempts
      node.startedAt = old.startedAt
      node.finishedAt = old.finishedAt
      node.durationMs = old.durationMs
      node.output = clone(old.output)
      node.error = old.error
      node.logs = [`[系统] 复用运行 #${rec.runSeq} 的节点结果`, ...old.logs]
      node.reused = true
      node.reusedFromRunSeq = rec.runSeq
    }
  }
  advanceRun(newRec, Date.now())
  emitRunUpdated(newRec)
  addAudit(state, actor, 'run.rerun', `${jobCode}/${newRec.runSeq}`, {
    jobCode,
    fromRunSeq: runSeq,
    nodeKey,
    scope,
    mode: rec.mode,
    runSeq: newRec.runSeq,
    paramsOverride: paramsOverride ? Object.keys(paramsOverride) : [],
  })
  return newRec
}

function compactDateValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed.replace(/-/g, '')
    if (/^\d{8}$/.test(trimmed)) return trimmed
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 19000101 && value <= 99991231) {
    return String(value)
  }
  return null
}

function compactSlotValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
      const [hour, minute] = trimmed.split(':')
      const parsed = Number(hour)
      if (parsed >= 0 && parsed <= 23 && Number(minute) >= 0 && Number(minute) <= 59) {
        return `${String(parsed).padStart(2, '0')}${minute}`
      }
    }
    if (/^\d{3,4}$/.test(trimmed)) {
      const digits = trimmed.padStart(4, '0')
      const hour = Number(digits.slice(0, 2))
      const minute = Number(digits.slice(2))
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return digits
    }
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2359) {
    const raw = String(value).padStart(4, '0')
    const hour = Number(raw.slice(0, 2))
    const minute = Number(raw.slice(2))
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) return raw
  }
  return null
}

function zonedDateSlot(isoString: string, timezone: string | null | undefined): { date: string; time: string } | null {
  const tz = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'Asia/Shanghai'
  const date = new Date(isoString)
  if (Number.isNaN(date.valueOf())) return null
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date)
    const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? ''
    const y = get('year')
    const mo = get('month')
    const d = get('day')
    const h = get('hour')
    const mi = get('minute')
    if (!y || !mo || !d || !h || !mi) return null
    return { date: `${y}-${mo}-${d}`, time: `${h}:${mi}` }
  } catch {
    return null
  }
}

function findExistingBackfillRun(
  state: MockState,
  job: MockJobRecord,
  date: string,
  slot: string,
): MockRunRecord | null {
  const targetDate = date.replace(/-/g, '')
  const targetSlot = slot.replace(':', '')
  let best: MockRunRecord | null = null
  for (const run of state.runs) {
    if (run.jobCode !== job.code) continue
    if (
      run.mode !== 'real' ||
      run.status !== 'success' ||
      (run.triggerType !== 'cron' && run.triggerType !== 'backfill')
    ) {
      continue
    }
    const rawBatch = run.params?.batch
    const batch =
      rawBatch && typeof rawBatch === 'object' && !Array.isArray(rawBatch)
        ? (rawBatch as Record<string, unknown>)
        : null
    const nd = compactDateValue(batch?.dateCompact)
    const ns = compactSlotValue(batch?.slotCompact)
    if (nd !== null && ns !== null) {
      if (nd === targetDate && ns === targetSlot && (!best || run.runSeq > best.runSeq)) best = run
      continue
    }
    const zoned = zonedDateSlot(run.createdAt, jobTimezone(job.draft))
    if (zoned && zoned.date === date && zoned.time === slot && (!best || run.runSeq > best.runSeq)) best = run
  }
  return best
}

function parseBackfillRequest(input: Record<string, unknown>): {
  dates: string[]
  slots: string[]
  params: Record<string, unknown>
  skipExisting: boolean
} {
  const datesRaw = input.dates
  if (!Array.isArray(datesRaw) || datesRaw.length < 1 || datesRaw.length > BACKFILL_MAX_DATES) {
    throw new MockHttpError(400, 'invalid_request', 'dates 必须是 1–31 个日期的数组')
  }
  if (datesRaw.some((item) => typeof item !== 'string')) {
    throw new MockHttpError(400, 'invalid_request', 'dates 的每一项必须是 YYYY-MM-DD 字符串')
  }
  const slotsRaw = input.slots
  if (!Array.isArray(slotsRaw) || slotsRaw.length < 1 || slotsRaw.length > BACKFILL_MAX_SLOTS) {
    throw new MockHttpError(400, 'invalid_request', 'slots 必须是 1–12 个档位的数组')
  }
  if (slotsRaw.some((item) => typeof item !== 'string')) {
    throw new MockHttpError(400, 'invalid_request', 'slots 的每一项必须是 HH:MM 字符串')
  }
  const paramsRaw = input.params
  if (paramsRaw !== undefined && paramsRaw !== null && (typeof paramsRaw !== 'object' || Array.isArray(paramsRaw))) {
    throw new MockHttpError(400, 'invalid_request', 'params 必须是对象')
  }
  if (input.skipExisting !== undefined && typeof input.skipExisting !== 'boolean') {
    throw new MockHttpError(400, 'invalid_request', 'skipExisting 必须是布尔值')
  }
  return {
    dates: [...(datesRaw as string[])],
    slots: [...(slotsRaw as string[])],
    params: paramsRaw ? { ...(paramsRaw as Record<string, unknown>) } : {},
    skipExisting: input.skipExisting !== false,
  }
}

function buildBackfillPlanItems(
  state: MockState,
  job: MockJobRecord,
  req: { dates: string[]; slots: string[]; skipExisting: boolean },
  now: Date = new Date(),
): BackfillItem[] {
  const today = todayInTimezone(jobTimezone(job.draft), now)
  const items: BackfillItem[] = []
  for (const date of req.dates) {
    for (const slot of req.slots) {
      if (!isValidBackfillDate(date)) {
        items.push({ date, slot, status: 'invalid', reason: 'invalid_date' })
        continue
      }
      if (date > today) {
        items.push({ date, slot, status: 'invalid', reason: 'future_date' })
        continue
      }
      if (!isValidBackfillSlot(slot)) {
        items.push({ date, slot, status: 'invalid', reason: 'invalid_slot' })
        continue
      }
      if (req.skipExisting) {
        const existing = findExistingBackfillRun(state, job, date, slot)
        if (existing) {
          items.push({ date, slot, status: 'skipped', existingRunSeq: existing.runSeq })
          continue
        }
      }
      items.push({ date, slot, status: 'pending' })
    }
  }
  return items
}

function createMockBackfill(
  state: MockState,
  jobCode: string,
  input: Record<string, unknown>,
  actor: string,
): MockBackfillRecord {
  const job = findJob(state, jobCode)
  const req = parseBackfillRequest(input)
  const items = buildBackfillPlanItems(state, job, req)
  const nowIso = iso(Date.now())
  const id = `bf-${state.nextBackfillId}`
  state.nextBackfillId += 1
  const hasPending = items.some((item) => item.status === 'pending')
  const rec: MockBackfillRecord = {
    id,
    jobCode,
    status: hasPending ? 'running' : 'completed',
    actor,
    dates: req.dates,
    slots: req.slots,
    params: req.params,
    skipExisting: req.skipExisting,
    items,
    createdAt: nowIso,
    startedAt: hasPending ? nowIso : nowIso,
    finishedAt: hasPending ? null : nowIso,
    processedCount: 0,
  }
  state.backfills.push(rec)
  if (state.backfills.length > 50) {
    state.backfills.sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : 0))
    state.backfills.length = 50
  }
  addAudit(state, actor, 'backfill.start', id, {
    jobCode,
    backfillId: id,
    dates: req.dates,
    slots: req.slots,
    skipExisting: req.skipExisting,
    paramsKeys: Object.keys(req.params),
    total: items.length,
    pending: items.filter((item) => item.status === 'pending').length,
  })
  return rec
}

function runMockBackfillItem(state: MockState, rec: MockBackfillRecord, item: BackfillItem): void {
  const job = findJob(state, rec.jobCode)
  const rev = latestRevision(job)
  const definition = rev?.definition ?? job.draft
  const revisionNo = rev?.revNo ?? null
  const params = { ...clone(job.draft.defaultParams), ...buildBackfillRunParams(rec.params, item.date, item.slot) }
  const startedAt = iso(Date.now())
  try {
    assertMockRuntimeVariables(definition, params, rec.params)
  } catch (err) {
    item.status = 'failed'
    item.startedAt = startedAt
    item.finishedAt = iso(Date.now())
    item.error = err instanceof Error ? err.message : '运行参数校验失败'
    return
  }
  item.status = 'running'
  item.startedAt = startedAt
  const newRec = createRunRecord(state, job, 'real', 'backfill', params, {
    definition,
    revisionNo,
    forceSuccess: true,
  })
  for (let i = 0; i < 1000 && (newRec.status === 'pending' || newRec.status === 'running'); i += 1) {
    advanceRun(newRec, Date.now())
  }
  emitRunUpdated(newRec)
  item.runSeq = newRec.runSeq
  item.finishedAt = newRec.finishedAt ?? iso(Date.now())
  if (newRec.status === 'success') {
    item.status = 'success'
  } else {
    item.status = 'failed'
    item.error = newRec.error ?? '运行失败'
  }
}

function advanceMockBackfill(state: MockState, rec: MockBackfillRecord): void {
  if (rec.status !== 'running') return
  const startMs = rec.startedAt ? Date.parse(rec.startedAt) : Date.now()
  const pendingTotal = rec.items.filter((item) => item.status === 'pending' || item.status === 'running').length
  const elapsed = Math.max(0, Date.now() - startMs)
  const targetCount = Math.min(pendingTotal, Math.floor(elapsed / 1000))
  while (rec.processedCount < targetCount) {
    const next = rec.items.find((item) => item.status === 'pending')
    if (!next) break
    rec.processedCount += 1
    runMockBackfillItem(state, rec, next)
  }
  if (rec.status === 'running' && !rec.items.some((item) => item.status === 'pending' || item.status === 'running')) {
    rec.status = rec.items.some((item) => item.status === 'failed') ? 'failed' : 'completed'
    rec.finishedAt = iso(Date.now())
  }
}

function findMockBackfill(state: MockState, id: string): MockBackfillRecord {
  const rec = state.backfills.find((item) => item.id === id)
  if (!rec) throw new MockHttpError(404, 'backfill_not_found', `批量运行记录 ${id} 不存在`)
  return rec
}

function backfillView(rec: MockBackfillRecord): Backfill {
  const job = stateRef.jobs.find((item) => item.code === rec.jobCode)
  return {
    id: rec.id,
    jobCode: rec.jobCode,
    status: rec.status,
    actor: rec.actor,
    dates: [...rec.dates],
    slots: [...rec.slots],
    params: maskSecretParams(clone(rec.params), job?.draft.variableDefs),
    skipExisting: rec.skipExisting,
    items: rec.items.map((item) => ({ ...item })),
    createdAt: rec.createdAt,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
  }
}

function cancelMockBackfill(state: MockState, id: string, actor: string): MockBackfillRecord {
  const rec = findMockBackfill(state, id)
  if (rec.status !== 'running') return rec
  const now = Date.now()
  rec.status = 'cancelled'
  for (const item of rec.items) {
    if (item.status === 'pending' || item.status === 'running') {
      item.status = 'cancelled'
      item.finishedAt = iso(now)
    }
  }
  rec.finishedAt = iso(now)
  addAudit(state, actor, 'backfill.cancel', id, { jobCode: rec.jobCode, backfillId: id, status: rec.status })
  return rec
}

function alertsView(state: MockState): AlertsResponse {
  const source = state.alertsSource || 'watchdogFile'
  const label = source === 'watchdogFile' ? 'Watchdog 状态文件' : source
  if (!state.alertsAvailable) {
    return {
      available: false,
      active: [],
      history: [],
      acked: {},
      lastTickAt: null,
      stale: false,
      source,
      sources: [{ id: source, label, available: false, lastTickAt: null, stale: false }],
    }
  }
  const lastTickAt = state.alertsLastTickAt ?? state.alertsActive.reduce<string | null>((latest, alert) => {
    const candidate = alert.lastAt ?? alert.firstAt ?? null
    if (!candidate) return latest
    return !latest || candidate > latest ? candidate : latest
  }, null)
  const stale = state.alertsStale === true
  return {
    available: true,
    active: clone(state.alertsActive),
    history: clone(state.alertsHistory),
    acked: clone(state.alertsAcked),
    lastTickAt,
    stale,
    source,
    sources: [{ id: source, label, available: true, lastTickAt, stale }],
  }
}

function ackMockAlert(
  state: MockState,
  rawKey: string,
  actor: string,
): { key: string; ack: AlertAck } {
  const key = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (key === '' || key.length > 200) {
    throw new MockHttpError(400, 'invalid_request', '告警 key 不能为空且长度不能超过 200')
  }
  const ack: AlertAck = { by: actor, at: iso(Date.now()) }
  state.alertsAcked[key] = ack
  addAudit(state, actor, 'alert.ack', key, { key, by: actor, at: ack.at })
  return { key, ack: { ...ack } }
}

/* ------------------------------- 插件模拟 ------------------------------- */

interface ResolvedMock {
  normalizedUrl: string
  ref: string
  release: PluginRelease
  candidates: PluginCandidate[]
}

function buildMockCandidates(incompatible: boolean): PluginCandidate[] {
  return [
    {
      name: METRICS_PLUGIN,
      version: '1.3.0',
      displayName: '指标计算节点包',
      description: '提供指标聚合与同环比计算节点（新增周粒度对比）。',
      engines: { epscheduler: incompatible ? '>=2.0.0 <3' : '>=1.0.0 <2' },
      apiVersion: incompatible ? 2 : 1,
      permissions: ['network', 'secrets:metrics'],
      nodes: [
        { code: 'acme.metrics.aggregate', displayName: '指标聚合' },
        { code: 'acme.metrics.compare', displayName: '同环比计算' },
      ],
      tarball: 'acme-eps-plugin-metrics-1.3.0.tgz',
      sha256: SHA_TARBALL_METRICS_V13,
    },
    {
      name: QUALITY_PLUGIN,
      version: '1.0.0',
      displayName: '数据质量校验节点包',
      description: '提供空值率与唯一性校验节点，安装后即在节点目录中可用。',
      engines: { epscheduler: '>=1.0.0 <2' },
      apiVersion: 1,
      permissions: ['network'],
      nodes: [{ code: 'acme.quality.check', displayName: '数据质量校验' }],
      tarball: 'acme-eps-plugin-quality-1.0.0.tgz',
      sha256: SHA_TARBALL_QUALITY,
    },
    {
      name: EXPORT_PLUGIN,
      version: '1.0.0',
      displayName: '报表导出节点包',
      description: '提供 Excel 导出节点（重新安装会刷新来源记录）。',
      engines: { epscheduler: '>=1.0.0 <2' },
      apiVersion: 1,
      permissions: ['filesystem:write'],
      nodes: [{ code: 'acme.export.excel', displayName: '导出 Excel' }],
      tarball: 'acme-eps-plugin-export-1.0.0.tgz',
      sha256: SHA_TARBALL_EXPORT,
    },
  ]
}

function resolveMock(state: MockState, urlInput: string, refInput?: string): ResolvedMock {
  const url = (urlInput ?? '').trim().replace(/\.git$/, '').replace(/\/+$/, '')
  const lower = url.toLowerCase()
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(url)) {
    throw new MockHttpError(400, 'plugin.unsupported_url', '仅支持 https://github.com/owner/repo 形式的 GitHub 仓库地址')
  }
  const repo = url.split('/').slice(-1)[0].toLowerCase()
  const ref = (refInput ?? '').trim()
  const refLower = ref.toLowerCase()
  if (lower.includes('private')) {
    throw new MockHttpError(403, 'plugin.private_repository', `这个仓库是私有的，当前系统没有读取它的权限`)
  }
  if (repo.includes('unreachable') || lower.includes('unreachable')) {
    throw new MockHttpError(502, 'plugin.unreachable', `暂时无法访问仓库 ${url}：连接超时`)
  }
  if (repo.includes('no-release') || refLower.includes('no-release')) {
    throw new MockHttpError(404, 'plugin.no_release', `仓库 ${url} 还没有发布可安装的插件`)
  }
  if (repo.includes('invalid-index') || refLower.includes('invalid-index')) {
    throw new MockHttpError(422, 'plugin.invalid_index', '插件清单无法识别：缺少必要内容')
  }
  const incompatible = refLower.includes('incompat') || refLower.includes('v2')
  const tag = ref || 'v2026.12.0'
  const release: PluginRelease = { tag, commit: state.resolverCommit, url: `${url}/releases/tag/${tag}` }
  const candidates = buildMockCandidates(incompatible)
  return { normalizedUrl: url, ref, release, candidates }
}

function qualityNodeType(pluginVersion: string): NodeTypeInfo {
  return mockNodeType({
    code: 'acme.quality.check',
    category: '数据',
    displayName: '数据质量校验',
    description: '按规则校验数据集的空值率与唯一性，可选择校验失败时中断后续流程。',
    version: pluginVersion,
    configSchema: objectSchema(
      {
        dataset: text('数据集', { enum: ['orders', 'payments', 'inventory'], default: 'orders' }),
        rules: {
          type: 'array',
          title: '校验规则',
          description: '可添加多条规则，例如 not_null:order_id。',
          items: { type: 'string' },
        },
        threshold: { type: 'number', title: '允许空值率阈值', default: 0.01, minimum: 0, maximum: 1, description: '0 到 1 之间的小数。' },
        failOnError: bool('校验失败时中断', { default: true }),
      },
      ['dataset'],
    ),
    outputs: ['passed', 'violations'],
    docs: `# 数据质量校验

对上游数据集执行空值率、唯一性等校验。

\`\`\`json
{ "dataset": "orders", "rules": ["not_null:order_id"], "threshold": 0.01 }
\`\`\``,
    sideEffects: false,
    available: true,
    error: null,
    plugin: { name: QUALITY_PLUGIN, version: pluginVersion },
  })
}

/* ------------------------------- 请求处理 ------------------------------- */

let stateRef: MockState = buildInitialState()

function requireUser(state: MockState): User & { password: string } {
  const user = currentUser(state)
  if (!user) throw new MockHttpError(401, 'unauthenticated', '登录状态已失效，请重新登录')
  return user
}

function requireRole(state: MockState, min: Role): User & { password: string } {
  const user = requireUser(state)
  if (ROLE_RANK[user.role] < ROLE_RANK[min]) {
    throw new MockHttpError(403, 'forbidden', '当前角色无权执行此操作')
  }
  return user
}

function pageOf<T>(items: T[], url: URL): { items: T[]; total: number; page: number; size: number } {
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1)
  const sizeRaw = Number(url.searchParams.get('size') ?? '20') || 20
  const size = Math.min(200, Math.max(1, sizeRaw))
  const start = (page - 1) * size
  return { items: items.slice(start, start + size), total: items.length, page, size }
}

function performMockInstall(
  state: MockState,
  user: User & { password: string },
  resolved: ResolvedMock,
  pkg: string,
  expected: { commit?: string; sha256?: string } | undefined,
  opts: { activationFail?: boolean } = {},
): PluginInfo {
  if (!expected || !expected.commit || !expected.sha256) {
    throw new MockHttpError(400, 'invalid_request', '安装请求缺少必要的校验信息')
  }
  if (expected.commit !== resolved.release.commit) {
    throw new MockHttpError(409, 'plugin.release_mismatch', '确认后安装内容发生了变化，请返回上一步重新读取后再确认')
  }
  const candidate = resolved.candidates.find((c) => c.name === pkg)
  if (!candidate) throw new MockHttpError(404, 'plugin.invalid_package', `安装包中不存在插件 ${pkg}`)
  if (expected.sha256 !== candidate.sha256) {
    throw new MockHttpError(422, 'plugin.digest_mismatch', '插件文件校验值与确认时不一致，安装已取消')
  }
  const lowerSource = `${resolved.normalizedUrl} ${resolved.ref}`.toLowerCase()
  if (lowerSource.includes('invalid-package')) {
    throw new MockHttpError(422, 'plugin.invalid_package', '插件文件无法使用：内容不完整')
  }
  const compatOk = candidate.apiVersion === 1 && candidate.engines.epscheduler === '>=1.0.0 <2'
  if (!compatOk) {
    throw new MockHttpError(422, 'plugin.incompatible', `这个插件与当前平台不兼容：当前平台 ${HOST_VERSION}，插件要求 ${candidate.engines.epscheduler}，接口版本 ${candidate.apiVersion}`)
  }
  if (opts.activationFail) {
    throw new MockHttpError(422, 'plugin.activation_failed', '插件启用失败：加载时出错（演示错误）')
  }
  const existing = state.plugins.find((p) => p.name === candidate.name)
  const installedVersions = existing
    ? [...new Set([...existing.installedVersions, candidate.version])]
    : [candidate.version]
  const info: PluginInfo = {
    name: candidate.name,
    builtin: false,
    canDisable: true,
    requires: [],
    version: candidate.version,
    activeVersion: candidate.version,
    installedVersions,
    enabled: true,
    status: 'active',
    error: null,
    displayName: candidate.displayName,
    description: candidate.description,
    source: {
      url: resolved.normalizedUrl,
      ref: resolved.ref || resolved.release.tag,
      commit: resolved.release.commit,
      sha256: candidate.sha256,
    },
    permissions: [...candidate.permissions],
    nodes: candidate.nodes.map((n) => ({ ...n })),
    components: candidate.nodes.map((n) => ({ id: `node:${n.code}`, type: 'node' as const, label: n.displayName, enabled: true, canDisable: true, requires: [] })),
    installedAt: existing?.installedAt ?? iso(Date.now()),
  }
  if (existing) {
    Object.assign(existing, info)
  } else {
    state.plugins.push(info)
  }
  if (candidate.name === QUALITY_PLUGIN) {
    const exists = state.nodeTypes.find((n) => n.code === 'acme.quality.check')
    if (!exists) state.nodeTypes.push(qualityNodeType(candidate.version))
    else {
      exists.version = candidate.version
      exists.available = true
      exists.error = null
      exists.plugin = { name: QUALITY_PLUGIN, version: candidate.version }
    }
  }
  if (candidate.name === METRICS_PLUGIN) {
    for (const nt of state.nodeTypes) {
      if (nt.plugin?.name === METRICS_PLUGIN) {
        nt.version = candidate.version
        nt.plugin = { name: METRICS_PLUGIN, version: candidate.version }
      }
    }
  }
  addAudit(state, user.username, 'plugin.install', `插件 ${candidate.name}`, { summary: `安装 ${candidate.version}` })
  emitMockEvent('plugin.updated', info)
  return info
}

async function handleRequest(state: MockState, request: Request): Promise<Response> {
  const url = new URL(request.url, window.location.origin)
  const method = (request.method || 'GET').toUpperCase()
  const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
  const isResolveUpload =
    segments[0] === 'api' && segments[1] === 'plugins' && segments[2] === 'resolve-upload' && method === 'POST'
  let uploadBytes: ArrayBuffer | null = null
  let rawBody: unknown = {}
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    if (isResolveUpload) {
      uploadBytes = await request.arrayBuffer().catch(() => new ArrayBuffer(0))
    } else {
      rawBody = await request
        .clone()
        .text()
        .then((text) => (text ? JSON.parse(text) : {}))
        .catch(() => ({}))
    }
  }
  const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>

  // 事件流不走 HTTP 拦截（mock 模式由内存事件总线驱动）
  if (url.pathname === '/api/events') {
    return errorResponse(501, 'not_supported', '演示模式通过内存事件总线推送事件')
  }

  // 登录与健康检查公开
  if (segments[0] === 'api' && segments[1] === 'auth' && segments[2] === 'login' && method === 'POST') {
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const user = state.users.find((u) => u.username === username)
    if (!user || user.password !== password || !user.active) {
      addAudit(state, username || 'unknown', 'auth.login.failure', `用户名 ${username || 'unknown'}`, { summary: '登录失败：凭据错误' })
      throw new MockHttpError(401, 'unauthenticated', '用户名或密码错误')
    }
    const csrfToken = `mock-csrf-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    state.session = { username: user.username, csrfToken }
    saveSession(state)
    addAudit(state, user.username, 'auth.login.success', `用户 ${user.username}`, { summary: '登录成功' })
    return jsonResponse(200, {
      user: publicUser(user),
      csrfToken,
      accessToken: `mock-bearer-${Math.random().toString(36).slice(2)}`,
    })
  }
  if (url.pathname === '/api/health' && method === 'GET') {
    return jsonResponse(200, { status: 'ok', version: HOST_VERSION, uptimeSeconds: 18_360 })
  }

  // admin 内置插件停用后：/api/users* 与 /api/system/audits 视为不存在（先于认证，保持与真实 API 一致）
  if (
    !isAdminPluginEnabled(state) &&
    (segments[1] === 'users' || (segments[1] === 'system' && segments[2] === 'audits'))
  ) {
    throw new MockHttpError(404, 'not_found', '接口不存在')
  }

  const user = requireUser(state)
  const isWrite = method !== 'GET' && method !== 'HEAD'
  if (isWrite) {
    const csrf = headerValue(request.headers, 'x-csrf-token')
    if (!state.session || csrf !== state.session.csrfToken) {
      throw new MockHttpError(403, 'csrf_failed', 'CSRF 校验失败，请刷新页面后重试')
    }
  }

  // auth
  if (segments[1] === 'auth' && segments[2] === 'me' && method === 'GET') {
    return jsonResponse(200, { user: publicUser(user), csrfToken: state.session?.csrfToken ?? '' })
  }
  if (segments[1] === 'auth' && segments[2] === 'logout' && method === 'POST') {
    addAudit(state, user.username, 'auth.logout', `用户 ${user.username}`, { summary: '退出登录' })
    state.session = null
    saveSession(state)
    return jsonResponse(204, null)
  }
  if (segments[1] === 'auth' && segments[2] === 'change-password' && method === 'POST') {
    const currentPassword = body.currentPassword
    const newPassword = body.newPassword
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      throw new MockHttpError(400, 'invalid_request', 'currentPassword and newPassword are required')
    }
    if (user.password !== currentPassword) {
      throw new MockHttpError(400, 'invalid_current_password', 'Current password is incorrect')
    }
    if (newPassword.length < 6) {
      throw new MockHttpError(400, 'invalid_request', '密码长度至少 6 位')
    }
    user.password = newPassword
    addAudit(state, user.username, 'auth.password.change', `用户 ${user.username}`, { summary: '修改登录密码' })
    return jsonResponse(200, { ok: true })
  }

  // Agent 访问令牌（GET 列表 / POST 创建 / DELETE 撤销；只操作当前用户自己的令牌）
  if (segments[1] === 'auth' && segments[2] === 'ai-tokens' && segments.length === 3 && method === 'GET') {
    const items = state.aiTokens
      .filter((token) => token.username === user.username)
      .map(({ id, name, createdAt }) => ({ id, name, createdAt }))
    return jsonResponse(200, { items })
  }
  if (segments[1] === 'auth' && segments[2] === 'ai-tokens' && segments.length === 3 && method === 'POST') {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (name === '' || name.length > 100) {
      throw new MockHttpError(400, 'invalid_request', 'name must be 1-100 characters')
    }
    const id = state.nextAiTokenId++
    const createdAt = new Date().toISOString()
    const token = `eps_ai_mock_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    state.aiTokens.push({ id, username: user.username, name, token, createdAt })
    addAudit(state, user.username, 'auth.ai_token.create', String(id), { summary: `创建 Agent 访问令牌「${name}」` })
    return jsonResponse(201, { id, name, createdAt, token })
  }
  if (segments[1] === 'auth' && segments[2] === 'ai-tokens' && segments.length === 4 && method === 'DELETE') {
    const id = Number(segments[3])
    const index = state.aiTokens.findIndex((token) => token.id === id && token.username === user.username)
    if (!Number.isInteger(id) || index < 0) {
      throw new MockHttpError(404, 'not_found', 'agent access token not found')
    }
    state.aiTokens.splice(index, 1)
    addAudit(state, user.username, 'auth.ai_token.revoke', String(id), { summary: '撤销 Agent 访问令牌' })
    return jsonResponse(204, null)
  }

  // 运行环境列表（按语言分组：Python / Node.js）
  if (segments[1] === 'runtime-environments' && segments.length === 2 && method === 'GET') {
    return jsonResponse(200, MOCK_RUNTIME_ENVIRONMENTS)
  }

  // 插件贡献的 Web 页面（GET /api/ext/ui 与同形别名 /api/ext/pages）：按当前用户角色过滤；演示模式默认空
  if (
    segments[1] === 'ext' &&
    (segments[2] === 'ui' || segments[2] === 'pages') &&
    segments.length === 3 &&
    method === 'GET'
  ) {
    const pages = state.extensionPages
      .filter((page) => extensionRolesAllowed(page.roles ?? [], user.role))
      .map((page) => ({ ...page, roles: page.roles ? [...page.roles] : [] }))
    return jsonResponse(200, { items: pages })
  }
  // 插件贡献的 slot（GET /api/ext/slots）：按当前用户角色 + 引用页面 roles/存在性过滤
  if (segments[1] === 'ext' && segments[2] === 'slots' && segments.length === 3 && method === 'GET') {
    const items = sortUiExtensionSlots(
      state.extensionSlots.filter((slot) => {
        if (!extensionRolesAllowed(slot.roles ?? [], user.role)) return false
        if (!slot.pageId) return true
        const page = state.extensionPages.find(
          (item) => item.pluginId === slot.pluginId && item.id === slot.pageId,
        )
        return Boolean(page && extensionRolesAllowed(page.roles ?? [], user.role))
      }),
    ).map((slot) => ({ ...slot, roles: [...slot.roles] }))
    return jsonResponse(200, { items })
  }
  // 插件贡献的设置分区（GET /api/ext/settings）：演示模式默认空；测试辅助可注入条目/模拟失败
  if (segments[1] === 'ext' && segments[2] === 'settings' && segments.length === 3 && method === 'GET') {
    if (state.extensionSettingsFail) {
      throw new MockHttpError(500, 'internal_error', '插件设置加载失败（mock）')
    }
    return jsonResponse(200, { items: state.extensionSettings.map((item) => ({ ...item })) })
  }

  // 迁移导入 bundle（mock 仅支持结构化 definition/resources，用于导出→导入往返单测；默认 YAML 流保持原样）
  if (segments[1] === 'transfer' && segments[2] === 'import' && (segments[3] === 'preview' || segments[3] === 'apply') && segments.length === 4 && method === 'POST') {
    // 与真实后端一致：transfer import preview 与 apply 都需要 edit 角色
    requireRole(state, 'editor')
    const bundle = (body.resources && typeof body.resources === 'object' && !Array.isArray(body.resources) ? body.resources : body) as Record<string, unknown>
    const rawResources = Array.isArray(bundle.resources) ? bundle.resources : Array.isArray(body.resources) ? body.resources : undefined
    const definition = bundle.definition && typeof bundle.definition === 'object' ? (bundle.definition as JobDraft) : undefined
    if (!definition && !rawResources) {
      throw new MockHttpError(400, 'invalid_request', 'mock 导入仅支持携带 definition/resources 的 job bundle')
    }
    const checked = await validateJobResourceBundleEntries(rawResources)
    const issues = [...checked.issues]
    const serialized = JSON.stringify(definition ?? {})
    const refs = [...new Set([...serialized.matchAll(/"job:\/\/([^"]+)"/g)].map((m) => jobResourceLogicalPath(m[1])))]
    for (const ref of refs) {
      if (!checked.entries.some((entry) => entry.path === ref)) {
        issues.push({ path: ref, code: 'job_resource_missing', message: `缺少作业资源 ${ref}` })
      }
    }
    if (segments[3] === 'preview') {
      return jsonResponse(200, { ok: issues.length === 0, issues, ...(definition ? { definition } : {}), resources: checked.entries })
    }
    if (issues.length > 0) throw new MockHttpError(422, 'validation_failed', '导入预览未通过', { issues })
    if (!definition) throw new MockHttpError(400, 'invalid_request', '导入 apply 需要 definition')
    const bundleCode = typeof body.code === 'string' ? body.code.trim() : typeof bundle.code === 'string' ? bundle.code.trim() : ''
    const code = bundleCode || `imported-${Date.now()}`
    if (state.jobs.some((item) => item.code === code)) throw new MockHttpError(409, 'conflict', `作业编码 ${code} 已存在，bundle 导入不会覆盖已有作业`)
    const now = iso(Date.now())
    const record: MockJobRecord = {
      code, enabled: false, owner: user.username, authorizations: [], draft: ensureValidDraft(definition), revisions: [], updatedAt: now, createdAt: now,
      webhookConfigured: false, lastSeq: 0, nextRevId: state.nextRevisionId,
    }
    const resStore: MockCodeAssetStore = {}
    for (const entry of checked.entries) {
      resStore[entry.path] = { content: entry.content, sha256: entry.sha256, bytes: entry.bytes, updatedAt: Date.now() }
    }
    state.jobs.push(record)
    state.jobResourcesByJob[code] = resStore
    addAudit(state, user.username, 'job.import', `作业 ${code}`, { summary: `导入作业 bundle（${checked.entries.length} 个资源）` })
    return jsonResponse(201, jobDetail(state, record))
  }

  // 代码/脚本文件（个人文件区；按当前登录用户隔离，所有已认证角色可管理自己的文件）
  if (segments[1] === 'assets' && segments[2] === 'code' && segments[3] === 'files' && segments.length === 4 && method === 'GET') {
    const store = ownCodeAssetStore(state, user.username)
    return jsonResponse(200, { items: mockListCodeAssets(store) })
  }
  if (segments[1] === 'assets' && segments[2] === 'code' && segments.length === 3) {
    const store = ownCodeAssetStore(state, user.username)
    try {
      if (method === 'GET') {
        if (!url.searchParams.has('path')) {
          throw new MockHttpError(400, 'invalid_request', '读取请求需要提供 path 参数')
        }
        const path = url.searchParams.get('path') ?? ''
        return jsonResponse(200, await mockReadCodeAsset(store, path))
      }
      if (method === 'PUT') {
        // 与真实 API 对齐：path / content / expectedSha256 三个键都必须显式提供（新文件的 expectedSha256 为 null）
        if (!['path', 'content', 'expectedSha256'].every((key) => Object.prototype.hasOwnProperty.call(body, key))) {
          throw new MockHttpError(400, 'invalid_request', '保存请求必须包含 path、content 与 expectedSha256')
        }
        return jsonResponse(200, await mockSaveCodeAsset(store, body.path, body.content, body.expectedSha256))
      }
      if (method === 'DELETE') {
        if (!url.searchParams.has('path')) {
          throw new MockHttpError(400, 'invalid_request', '删除请求需要提供 path 参数')
        }
        await mockDeleteCodeAsset(store, url.searchParams.get('path') ?? '')
        // 与真实 API 对齐：DELETE 成功 204 无响应体
        return new Response(null, { status: 204 })
      }
      throw new MockHttpError(405, 'method_not_allowed', '不支持的请求方法')
    } catch (err) {
      if (err instanceof MockCodeAssetError) {
        throw new MockHttpError(err.status, err.code, err.message)
      }
      throw err
    }
  }

  // 节点目录
  if (segments[1] === 'nodetypes') {
    if (segments.length === 2 && method === 'GET') {
      return jsonResponse(200, { items: state.nodeTypes })
    }
    if (segments.length === 3 && method === 'GET') {
      const found = state.nodeTypes.find((n) => n.code === segments[2])
      if (!found) throw new MockHttpError(404, 'not_found', `节点类型 ${segments[2]} 不存在`)
      return jsonResponse(200, found)
    }
  }

  // 作业
  if (segments[1] === 'jobs') {
    if (segments.length === 2 && method === 'GET') {
      const search = (url.searchParams.get('search') ?? '').trim().toLowerCase()
      const group = (url.searchParams.get('group') ?? '').trim()
      const enabledParam = url.searchParams.get('enabled')
      let list = visibleMockJobs(state, user).map((j) => jobSummary(state, j))
      if (search) {
        list = list.filter(
          (j) =>
            j.name.toLowerCase().includes(search) ||
            j.code.toLowerCase().includes(search) ||
            j.description.toLowerCase().includes(search) ||
            j.owner.toLowerCase().includes(search) ||
            j.tags.some((t) => t.toLowerCase().includes(search)),
        )
      }
      if (group) list = list.filter((j) => j.group === group)
      if (enabledParam === 'true') list = list.filter((j) => j.enabled)
      if (enabledParam === 'false') list = list.filter((j) => !j.enabled)
      list = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return jsonResponse(200, pageOf(list, url))
    }
    if (segments.length === 2 && method === 'POST') {
      requireRole(state, 'editor')
      const code = String(body.code ?? '').trim()
      const name = String(body.name ?? '').trim()
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(code)) {
        throw new MockHttpError(400, 'invalid_request', '作业编码需为 2–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头')
      }
      if (!name) throw new MockHttpError(400, 'invalid_request', '作业名称不能为空')
      if (state.jobs.some((j) => j.code === code)) {
        throw new MockHttpError(409, 'conflict', `作业编码 ${code} 已存在`)
      }
      const draft = baseDraft({
        name,
        description: String(body.description ?? ''),
        group: String(body.group ?? ''),
      })
      const record: MockJobRecord = {
        code,
        enabled: false,
        owner: user.username,
        authorizations: [],
        draft,
        revisions: [],
        updatedAt: iso(Date.now()),
        createdAt: iso(Date.now()),
        webhookConfigured: false,
        lastSeq: 0,
        nextRevId: state.nextRevisionId,
      }
      state.jobs.push(record)
      addAudit(state, user.username, 'job.create', `作业 ${code}`, { summary: `创建作业草稿「${name}」` })
      return jsonResponse(200, jobDetail(state, record))
    }
    if (segments.length === 3 && segments[2] === 'assignable-users' && method === 'GET') {
      const items: JobAssignableUser[] = state.users
        .filter((u) => u.active)
        .map((u) => ({
          id: mockUserNumericId(state, u.username)!,
          username: u.username,
          displayName: u.displayName,
          role: u.role,
        }))
      return jsonResponse(200, { items })
    }
    const code = segments[2]
    const job = findVisibleJob(state, user, code)
    if (segments[3] === 'access' && segments.length === 4 && method === 'PUT') {
      if (user.role !== 'admin' && job.owner !== user.username) {
        throw new MockHttpError(403, 'forbidden', '只有负责人或管理员可以管理访问权限')
      }
      const hasOwner = Object.prototype.hasOwnProperty.call(body, 'ownerUserId')
      const hasAuths = Object.prototype.hasOwnProperty.call(body, 'authorizedUserIds')
      if (!hasOwner && !hasAuths) throw new MockHttpError(400, 'invalid_request', 'ownerUserId or authorizedUserIds is required')
      let nextOwner = job.owner
      if (hasOwner) {
        const numeric = Number(body.ownerUserId)
        if (!Number.isInteger(numeric) || numeric < 1) throw new MockHttpError(400, 'invalid_request', 'ownerUserId 必须为正整数')
        const target = state.users.find((u) => u.numericId === numeric)
        if (!target) throw new MockHttpError(400, 'invalid_request', `用户 ${String(body.ownerUserId)} 不存在`)
        nextOwner = target.username
      }
      let nextAuths = job.authorizations
      if (hasAuths) {
        if (!Array.isArray(body.authorizedUserIds)) {
          throw new MockHttpError(400, 'invalid_request', 'authorizedUserIds must be an array')
        }
        const seen = new Set<string>()
        const next: Array<{ username: string; grantedBy: string | null; createdAt: string }> = []
        const now = iso(Date.now())
        for (const raw of body.authorizedUserIds) {
          if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
            throw new MockHttpError(400, 'invalid_request', 'authorizedUserIds 只能包含正整数')
          }
          const target = state.users.find((u) => u.numericId === raw)
          if (!target) throw new MockHttpError(400, 'invalid_request', `用户 ${String(raw)} 不存在`)
          if (target.username === nextOwner || seen.has(target.username)) continue
          seen.add(target.username)
          const existing = job.authorizations.find((entry) => entry.username === target.username)
          next.push(existing ?? { username: target.username, grantedBy: user.username, createdAt: now })
        }
        nextAuths = next
      }
      if (hasOwner) nextAuths = nextAuths.filter((entry) => entry.username !== nextOwner)
      if (nextOwner === '' && nextAuths.length > 0) {
        throw new MockHttpError(400, 'invalid_request', 'Assign a job owner before authorizing users')
      }
      job.owner = nextOwner
      job.authorizations = nextAuths
      job.updatedAt = iso(Date.now())
      return jsonResponse(200, jobDetail(state, job))
    }
    // 作业级资源（job://）：草稿作用域；与个人 code assets 分开存储；返回/错误兼容
    if (segments[3] === 'resources' && segments[4] === 'files' && segments.length === 5 && method === 'GET') {
      return jsonResponse(200, await mockListJobResources(ownJobResourceStore(state, code)))
    }
    if (segments[3] === 'resources' && segments.length === 4) {
      const store = ownJobResourceStore(state, code)
      try {
        if (method === 'GET') {
          if (!url.searchParams.has('path')) throw new MockHttpError(400, 'invalid_request', '读取请求需要提供 path 参数')
          return jsonResponse(200, await mockReadJobResource(store, url.searchParams.get('path') ?? ''))
        }
        if (method === 'PUT') {
          requireRole(state, 'editor')
          if (!['path', 'content', 'expectedSha256'].every((key) => Object.prototype.hasOwnProperty.call(body, key))) {
            throw new MockHttpError(400, 'invalid_request', '保存请求必须包含 path、content 与 expectedSha256')
          }
          const saved = await mockSaveJobResource(store, body.path, body.content, body.expectedSha256)
          addAudit(state, user.username, saved.created ? 'job.resource.create' : 'job.resource.update', `作业 ${code}`, { summary: `保存作业资源 ${saved.path}` })
          return jsonResponse(200, saved)
        }
        if (method === 'DELETE') {
          requireRole(state, 'editor')
          if (!url.searchParams.has('path')) throw new MockHttpError(400, 'invalid_request', '删除请求需要提供 path 参数')
          const deleted = await mockDeleteJobResource(store, url.searchParams.get('path') ?? '')
          addAudit(state, user.username, 'job.resource.delete', `作业 ${code}`, { summary: `删除作业资源 ${deleted.path}` })
          return new Response(null, { status: 204 })
        }
        throw new MockHttpError(405, 'method_not_allowed', '不支持的请求方法')
      } catch (err) {
        if (err instanceof MockCodeAssetError) throw new MockHttpError(err.status, err.code, err.message)
        throw err
      }
    }
    if (segments[3] === 'resources' && segments[4] === 'migrate' && segments.length === 5 && method === 'POST') {
      requireRole(state, 'editor')
      try {
        const result = await mockMigrateJobResources(
          ownJobResourceStore(state, code),
          ownCodeAssetStore(state, user.username),
          job.draft,
          { items: Array.isArray(body.items) ? (body.items as JobResourceMigrateRequest['items']) : [], rewriteConfig: body.rewriteConfig === true, dryRun: body.dryRun === true },
        )
        if (body.dryRun !== true && result.items.some((item) => item.ok)) {
          if (body.rewriteConfig === true) {
            job.draft = result.draft
            job.updatedAt = iso(Date.now())
          }
          addAudit(state, user.username, 'job.resource.migrate', `作业 ${code}`, { summary: '迁入个人共享文件到作业资源' })
        }
        const { draft: _draft, ...response } = result
        return jsonResponse(200, response)
      } catch (err) {
        if (err instanceof MockCodeAssetError) throw new MockHttpError(err.status, err.code, err.message)
        throw err
      }
    }
    if (segments[3] === 'backfill' && segments[4] === 'plan' && segments.length === 5 && method === 'POST') {
      requireRole(state, 'operator')
      const req = parseBackfillRequest(body)
      return jsonResponse(200, { items: buildBackfillPlanItems(state, job, req) })
    }
    if (segments[3] === 'backfill' && segments.length === 4 && method === 'POST') {
      requireRole(state, 'operator')
      const rec = createMockBackfill(state, code, body, user.username)
      advanceMockBackfill(state, rec)
      return jsonResponse(201, backfillView(rec))
    }
    if (segments.length === 3 && method === 'GET') {
      return jsonResponse(200, jobDetail(state, job))
    }
    if (segments.length === 3 && method === 'PUT') {
      requireRole(state, 'editor')
      job.draft = ensureValidDraft(body as Partial<JobDraft>)
      job.updatedAt = iso(Date.now())
      addAudit(state, user.username, 'job.update', `作业 ${code}`, { summary: '保存作业草稿' })
      return jsonResponse(200, jobDetail(state, job))
    }
    if (segments.length === 3 && method === 'DELETE') {
      requireRole(state, 'editor')
      if (job.enabled) throw new MockHttpError(409, 'conflict', '启用中的作业需先停用后才能删除')
      state.jobs = state.jobs.filter((j) => j.code !== code)
      addAudit(state, user.username, 'job.delete', `作业 ${code}`, { summary: '删除作业' })
      return jsonResponse(204, null)
    }
    if (segments[3] === 'validate' && segments.length === 4 && method === 'POST') {
      requireRole(state, 'editor')
      const draft = Object.keys(body).length > 0 ? ensureValidDraft(body as Partial<JobDraft>) : job.draft
      const issues = validateDraft(state, draft)
      addAudit(state, user.username, 'job.validate', `作业 ${code}`, { summary: `检查：${countIssueLevels(issues).errors} 个问题` })
      return jsonResponse(200, { ok: issues.every((i) => i.level !== 'error'), issues })
    }
    if (segments[3] === 'publish' && segments.length === 4 && method === 'POST') {
      requireRole(state, 'editor')
      const issues = validateDraft(state, job.draft)
      const errors = issues.filter((i) => i.level === 'error')
      if (errors.length > 0) {
        throw new MockHttpError(422, 'validation_failed', `检查未通过（还有 ${errors.length} 个问题），暂时不能发布`, { issues })
      }
      const latest = latestRevision(job)
      const revNo = (latest?.revNo ?? 0) + 1
      const rev: JobRevision = {
        id: job.nextRevId,
        jobCode: code,
        revNo,
        message: String(body.message ?? '').trim() || `发布第 ${revNo} 版`,
        definition: clone(job.draft),
        hostVersion: HOST_VERSION,
        resourcesDigest: '',
        pluginPins: computePluginPins(state, job.draft),
        createdAt: iso(Date.now()),
        createdBy: user.username,
      }
      job.nextRevId += 1
      state.nextRevisionId = Math.max(state.nextRevisionId, job.nextRevId)
      job.revisions.push(rev)
      job.updatedAt = iso(Date.now())
      addAudit(state, user.username, 'job.publish', `作业 ${code}`, { summary: `发布第 ${revNo} 版` })
      return jsonResponse(200, rev)
    }
    if (segments[3] === 'revisions' && segments.length === 4 && method === 'GET') {
      return jsonResponse(200, { items: [...job.revisions].sort((a, b) => b.revNo - a.revNo) })
    }
    if (segments[3] === 'rollback' && segments.length === 4 && method === 'POST') {
      requireRole(state, 'editor')
      const revNo = Number(body.revNo)
      const target = job.revisions.find((r) => r.revNo === revNo)
      if (!target) throw new MockHttpError(404, 'not_found', `没有找到第 ${String(body.revNo)} 版`)
      job.draft = clone(target.definition)
      job.updatedAt = iso(Date.now())
      addAudit(state, user.username, 'job.rollback', `作业 ${code}`, { summary: `恢复第 ${revNo} 版到草稿` })
      return jsonResponse(200, jobDetail(state, job))
    }
    if ((segments[3] === 'enable' || segments[3] === 'disable') && segments.length === 4 && method === 'POST') {
      requireRole(state, 'editor')
      const enable = segments[3] === 'enable'
      job.enabled = enable
      job.updatedAt = iso(Date.now())
      addAudit(state, user.username, enable ? 'job.enable' : 'job.disable', `作业 ${code}`, { summary: enable ? '启用定时调度' : '停用定时调度' })
      return jsonResponse(200, jobDetail(state, job))
    }
    if (segments[3] === 'webhook-token' && segments.length === 4 && method === 'GET') {
      requireRole(state, 'operator')
      return jsonResponse(200, { configured: job.webhookConfigured })
    }
    if (segments[3] === 'webhook-token' && segments[4] === 'rotate' && method === 'POST') {
      requireRole(state, 'editor')
      const token = `eps_wh_${Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`
      job.webhookConfigured = true
      job.updatedAt = iso(Date.now())
      addAudit(state, user.username, 'job.webhook_rotate', `作业 ${code}`, { summary: '重新生成外部触发密钥' })
      return jsonResponse(200, { webhookToken: token })
    }
    if (segments[3] === 'export' && segments.length === 4 && method === 'GET') {
      requireRole(state, 'operator')
      if (url.searchParams.get('include') === 'resources') {
        const store = ownJobResourceStore(state, code)
        const resources = jobResourceBundleEntries(store)
        return jsonResponse(200, { format: 'eps-job-bundle', version: 1, definition: clone(job.draft), resources })
      }
      const yaml = [
        'format: epscheduler/v1',
        `code: ${code}`,
        `name: ${JSON.stringify(job.draft.name)}`,
        `group: ${JSON.stringify(job.draft.group)}`,
        `schedule: ${JSON.stringify(job.draft.schedule)}`,
        `schedules: ${JSON.stringify(job.draft.schedules ?? [job.draft.schedule])}`,
        'graph:',
        ...job.draft.graph.nodes.map((n) => `  - nodeKey: ${n.nodeKey}\n    typeCode: ${n.typeCode}`),
      ].join('\n')
      return jsonResponse(200, { format: 'yaml', yaml, definition: clone(job.draft) })
    }
    if (segments[3] === 'runs' && segments.length === 4 && method === 'POST') {
      requireRole(state, 'operator')
      const mode = body.mode === 'real' ? 'real' : 'test'
      const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {}
      let definition: JobDraft
      let revisionNo: number | null
      let triggerType: TriggerType
      if (mode === 'test') {
        definition = job.draft
        revisionNo = null
        triggerType = 'manual_test'
      } else {
        const rev = latestRevision(job)
        if (!rev) throw new MockHttpError(409, 'revision_missing', '还没有发布过，暂时不能正式运行。请先在编辑器中发布。')
        if (isDirty(job)) throw new MockHttpError(409, 'revision_dirty', '当前有修改还没发布。请先保存并发布，再开始正式运行。')
        for (const [pluginName, pin] of Object.entries(rev.pluginPins)) {
          const plugin = state.plugins.find((p) => p.name === pluginName)
          if (!plugin || !plugin.enabled || plugin.activeVersion !== pin.version) {
            throw new MockHttpError(409, 'plugin_version_mismatch', `第 ${rev.revNo} 版使用的插件 ${pluginName}@${pin.version} 与当前版本不一致，请重新发布作业或切换到原来的插件版本。`)
          }
        }
        definition = rev.definition
        revisionNo = rev.revNo
        triggerType = 'manual_real'
      }
      const mergedParams = {
        ...clone(
          definition.defaultParams && typeof definition.defaultParams === 'object' && !Array.isArray(definition.defaultParams)
            ? definition.defaultParams
            : {},
        ),
        ...params,
      }
      assertMockRuntimeVariables(definition, mergedParams, params)
      const rec = createRunRecord(state, job, mode, triggerType, mergedParams, { definition, revisionNo })
      advanceRun(rec, Date.now())
      emitRunUpdated(rec)
      addAudit(state, user.username, 'run.start', `作业 ${code}`, { summary: `${mode === 'test' ? '测试' : '真实'}运行 #${rec.runSeq}` })
      return jsonResponse(201, runDetail(rec))
    }
  }

  // 运行
  if (segments[1] === 'runs') {
    if (segments.length === 2 && method === 'GET') {
      const jobCode = (url.searchParams.get('jobCode') ?? '').trim()
      const parentJobRaw = url.searchParams.get('parentJobCode')
      const parentSeqRaw = url.searchParams.get('parentRunSeq')
      if ((parentJobRaw === null) !== (parentSeqRaw === null)) {
        throw new MockHttpError(400, 'invalid_request', 'parentJobCode and parentRunSeq must be provided together')
      }
      let parentJobCode: string | undefined
      let parentRunSeq: number | undefined
      if (parentJobRaw !== null && parentSeqRaw !== null) {
        if (parentJobRaw.trim() === '') {
          throw new MockHttpError(400, 'invalid_request', 'parentJobCode must be a non-empty string')
        }
        if (!/^[1-9]\d*$/.test(parentSeqRaw.trim())) {
          throw new MockHttpError(400, 'invalid_request', 'parentRunSeq must be a positive integer')
        }
        parentJobCode = parentJobRaw
        parentRunSeq = Number(parentSeqRaw)
      }
      const rootRaw = url.searchParams.get('rootOnly')
      let rootOnly: boolean | undefined
      if (rootRaw !== null && rootRaw !== '') {
        if (rootRaw === '1' || rootRaw === 'true') rootOnly = true
        else if (rootRaw === '0' || rootRaw === 'false') rootOnly = false
        else throw new MockHttpError(400, 'invalid_request', 'rootOnly must be true or false')
      }
      if (rootOnly === true && parentJobCode !== undefined) {
        throw new MockHttpError(400, 'invalid_request', 'rootOnly cannot be combined with parentJobCode/parentRunSeq')
      }
      const readSingleQuery = (names: readonly string[], label: string): { value: string | null; present: boolean } => {
        let chosen: { value: string | null; present: boolean } = { value: null, present: false }
        for (const name of names) {
          const all = url.searchParams.getAll(name)
          if (all.length === 0) continue
          if (all.length > 1) {
            throw new MockHttpError(400, 'invalid_request', `${label} only accepts a single value`)
          }
          const raw = all[0] ?? ''
          if (!chosen.present && raw !== '') chosen = { value: raw, present: true }
        }
        return chosen
      }
      const statusRaw = readSingleQuery(['status'], 'status')
      let status: RunStatus | undefined
      if (statusRaw.present) {
        if (!isRunStatus(statusRaw.value)) {
          throw new MockHttpError(
            400,
            'invalid_request',
            `status must be one of: pending, running, success, failed, cancelled, interrupted`,
          )
        }
        status = statusRaw.value
      }
      const triggerRaw = readSingleQuery(['triggerType', 'trigger_type'], 'triggerType')
      let triggerType: TriggerType | undefined
      if (triggerRaw.present) {
        if (!isTriggerType(triggerRaw.value)) {
          throw new MockHttpError(
            400,
            'invalid_request',
            `triggerType must be one of: manual_test, manual_real, cron, webhook, retry, rerun, backfill, plugin`,
          )
        }
        triggerType = triggerRaw.value
      }
      let list = filterMockRuns(state, {
        jobCode: jobCode || undefined,
        parentJobCode,
        parentRunSeq,
        rootOnly,
        status,
        triggerType,
      })
      if (user.role !== 'admin') {
        const visibleCodes = visibleMockJobCodes(state, user)
        list = list.filter((rec) => visibleCodes.has(rec.jobCode))
      }
      const paged = pageOf(list, url)
      return jsonResponse(200, { ...paged, items: paged.items.map(runSummary) })
    }
    const jobCode = segments[2]
    const runSeq = Number(segments[3])
    if (!mockJobVisible(state, user, findJob(state, jobCode))) {
      throw new MockHttpError(404, 'not_found', '运行记录不存在')
    }
    const rec = findRun(state, jobCode, runSeq)
    if (segments.length === 4 && method === 'GET') {
      return jsonResponse(200, runDetail(rec))
    }
    if (segments[4] === 'stop' && method === 'POST') {
      requireRole(state, 'operator')
      if (rec.status !== 'pending' && rec.status !== 'running') {
        throw new MockHttpError(409, 'conflict', '运行已结束，无法停止')
      }
      const now = Date.now()
      for (const node of rec.nodes) {
        if (node.status === 'running') {
          node.status = 'cancelled'
          node.finishedAt = iso(now)
          node.durationMs = node.startedAt ? Math.max(0, now - new Date(node.startedAt).valueOf()) : 0
          pushNodeLog(rec, node, logLine(now, '收到停止请求，节点已取消'))
          emitNodeUpdated(rec, node)
        } else if (node.status === 'pending') {
          node.status = 'skipped'
          emitNodeUpdated(rec, node)
        }
      }
      rec.status = 'cancelled'
      rec.finishedAt = iso(now)
      rec.durationMs = rec.startedAt ? Math.max(0, now - new Date(rec.startedAt).valueOf()) : null
      rec.error = null
      addAudit(state, user.username, 'run.stop', `运行 ${jobCode} #${runSeq}`, { summary: '停止运行' })
      emitRunUpdated(rec)
      return jsonResponse(200, runDetail(rec))
    }
    if (segments[4] === 'retry-failed' && method === 'POST') {
      requireRole(state, 'operator')
      const failed = rec.nodes.filter((n) => n.status === 'failed')
      if (failed.length === 0) throw new MockHttpError(409, 'conflict', '本次运行没有失败节点，无需重试')
      const job = findJob(state, jobCode)
      let definition: JobDraft
      let revisionNo: number | null
      if (rec.mode === 'test') {
        definition = job.draft
        revisionNo = null
      } else {
        const rev = latestRevision(job)
        if (!rev) throw new MockHttpError(409, 'revision_missing', '还没有发布过，暂时不能重试正式运行')
        if (isDirty(job)) throw new MockHttpError(409, 'revision_dirty', '当前有修改还没发布，重试正式运行前请先发布。')
        definition = rev.definition
        revisionNo = rev.revNo
      }
      const subset: NodeSpec[] = []
      for (const fn of failed) {
        const spec = definition.graph.nodes.find((n) => n.nodeKey === fn.nodeKey)
        if (!spec) throw new MockHttpError(409, 'conflict', `失败节点「${fn.nodeKey}」在当前草稿中不存在，无法重试`)
        subset.push({ ...spec })
      }
      const retryParams = clone(rec.params)
      assertMockRuntimeVariables(definition, retryParams, {})
      const newRec = createRunRecord(state, job, rec.mode, 'retry', retryParams, {
        definition,
        revisionNo,
        nodesSubset: subset,
        forceSuccess: true,
      })
      advanceRun(newRec, Date.now())
      emitRunUpdated(newRec)
      addAudit(state, user.username, 'run.retry', `运行 ${jobCode} #${runSeq}`, { summary: `重试失败节点，新建运行 #${newRec.runSeq}` })
      return jsonResponse(201, runDetail(newRec))
    }
    if (segments[4] === 'rerun' && segments.length === 5 && method === 'POST') {
      requireRole(state, 'operator')
      const newRec = rerunMockRun(state, jobCode, runSeq, body, user.username)
      return jsonResponse(201, runDetail(newRec))
    }
    if (segments[4] === 'nodes' && segments[5] && segments[6] === 'log' && method === 'GET') {
      const nodeKey = segments[5]
      const node = rec.nodes.find((n) => n.nodeKey === nodeKey)
      if (!node) throw new MockHttpError(404, 'not_found', `节点 ${nodeKey} 不存在于本次运行`)
      return jsonResponse(200, { text: node.logs.join('\n') })
    }
  }

  // 批量运行
  if (segments[1] === 'backfills') {
    if (segments.length === 2 && method === 'GET') {
      for (const rec of state.backfills) advanceMockBackfill(state, rec)
      const visibleCodes = user.role === 'admin' ? undefined : visibleMockJobCodes(state, user)
      const list = [...state.backfills]
        .filter((rec) => !visibleCodes || visibleCodes.has(rec.jobCode))
        .sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : b.id.localeCompare(a.id)))
        .slice(0, 50)
        .map(backfillView)
      return jsonResponse(200, { items: list })
    }
    if (segments.length === 3 && method === 'GET') {
      const rec = findMockBackfill(state, segments[2])
      if (user.role !== 'admin' && !mockJobVisible(state, user, findJob(state, rec.jobCode))) {
        throw new MockHttpError(404, 'backfill_not_found', `批量运行记录 ${rec.id} 不存在`)
      }
      advanceMockBackfill(state, rec)
      return jsonResponse(200, backfillView(rec))
    }
    if (segments[3] === 'cancel' && segments.length === 4 && method === 'POST') {
      const rec = findMockBackfill(state, segments[2])
      if (user.role !== 'admin' && !mockJobVisible(state, user, findJob(state, rec.jobCode))) {
        throw new MockHttpError(404, 'backfill_not_found', `批量运行记录 ${rec.id} 不存在`)
      }
      requireRole(state, 'operator')
      advanceMockBackfill(state, rec)
      cancelMockBackfill(state, segments[2], user.username)
      return jsonResponse(200, backfillView(rec))
    }
  }

  // 告警中心
  if (segments[1] === 'alerts') {
    if (segments.length === 2 && method === 'GET') {
      const view = alertsView(state)
      if (user.role === 'admin') return jsonResponse(200, view)
      const visible = (entry: AlertEntry): boolean => {
        const job = state.jobs.find((item) => item.code === entry.job)
        return job ? mockJobVisible(state, user, job) : false
      }
      const active = view.active.filter(visible)
      const history = view.history.filter(visible)
      const keys = new Set([...active, ...history].map((entry) => entry.key))
      const acked = Object.fromEntries(Object.entries(view.acked).filter(([key]) => keys.has(key)))
      return jsonResponse(200, { ...view, active, history, acked })
    }
    if (segments.length === 4 && segments[3] === 'ack' && method === 'POST') {
      requireRole(state, 'operator')
      if (user.role !== 'admin') {
        const view = alertsView(state)
        const entry = [...view.active, ...view.history].find((item) => item.key === segments[2])
        const job = entry ? state.jobs.find((item) => item.code === entry.job) : undefined
        if (!entry || !job || !mockJobVisible(state, user, job)) {
          throw new MockHttpError(404, 'alert_not_found', '告警不存在')
        }
      }
      return jsonResponse(200, ackMockAlert(state, segments[2], user.username))
    }
  }

  // 插件（全部管理员）
  if (segments[1] === 'plugins') {
    // 与 core 对齐：GET /api/plugins 为 read（任何已登录角色可读，匿名已由 requireUser 401 拦截）；
    // 其余插件写操作/解析仍仅 admin。
    if (segments.length === 2 && method === 'GET') {
      return jsonResponse(200, { items: state.plugins })
    }
    requireRole(state, 'admin')
    if (
      segments[2] === 'components' &&
      (segments[3] === 'enable' || segments[3] === 'disable') &&
      segments.length === 4 &&
      method === 'POST'
    ) {
      const name = String(body.name ?? '')
      const componentId = String(body.component ?? '')
      const enable = segments[3] === 'enable'
      const plugin = mockSetPluginComponentEnabled(state, name, componentId, enable)
      addAudit(state, user.username, `plugin.component.${segments[3]}`, plugin.name, { component: componentId })
      emitMockEvent('plugin.updated', clone(plugin))
      return jsonResponse(200, clonePlugin(plugin))
    }
    if (segments[2] === 'resolve' && method === 'POST') {
      const resolved = resolveMock(state, String(body.url ?? ''), body.ref ? String(body.ref) : undefined)
      addAudit(state, user.username, 'plugin.resolve', `仓库 ${resolved.normalizedUrl}`, { summary: `解析发布 ${resolved.release.tag}` })
      return jsonResponse(200, { release: resolved.release, plugins: resolved.candidates })
    }
    if (segments[2] === 'install' && method === 'POST') {
      const url = String(body.url ?? '')
      const ref = body.ref ? String(body.ref) : undefined
      const pkg = String(body.package ?? '')
      if (body.confirm !== true) throw new MockHttpError(400, 'invalid_request', '安装请求必须显式携带确认标记')
      const expected = body.expected as { commit?: string; sha256?: string } | undefined
      const resolved = resolveMock(state, url, ref)
      const refLower = (ref ?? '').toLowerCase()
      const activationFail =
        refLower.includes('activate-fail') || resolved.normalizedUrl.includes('activate-fail')
      const info = performMockInstall(state, user, resolved, pkg, expected, { activationFail })
      return jsonResponse(200, info)
    }
    if (segments[2] === 'resolve-upload' && method === 'POST') {
      const filename = (url.searchParams.get('filename') ?? '').trim()
      const lower = filename.toLowerCase()
      if (!lower.endsWith('.zip') && !lower.endsWith('.tgz') && !lower.endsWith('.tar.gz')) {
        throw new MockHttpError(415, 'plugin.unsupported_archive', '本地安装包只支持 .zip、.tgz 或 .tar.gz 格式')
      }
      const size = uploadBytes ? uploadBytes.byteLength : 0
      if (size > 64 * 1024 * 1024) {
        throw new MockHttpError(413, 'plugin.upload_too_large', '安装包不能超过 64 MB')
      }
      if (size <= 0) throw new MockHttpError(400, 'invalid_request', '安装包是空文件，请确认文件完整')
      const incompatible = lower.includes('incompat') || lower.includes('v2')
      const candidates = buildMockCandidates(incompatible)
      const release: PluginRelease = { tag: '2026.12.0', commit: state.resolverCommit, url: `upload:${filename}` }
      const resolved: ResolvedMock = {
        normalizedUrl: `本地安装包 ${filename}`,
        ref: filename,
        release,
        candidates,
      }
      const uploadId = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
      state.uploads[uploadId] = { resolved, filename, size, createdAt: Date.now() }
      addAudit(state, user.username, 'plugin.resolve-upload', `本地安装包 ${filename}`, { summary: '读取本地安装包成功' })
      return jsonResponse(200, { uploadId, release, plugins: candidates })
    }
    if (segments[2] === 'install-upload' && method === 'POST') {
      const uploadId = String(body.uploadId ?? '')
      const pkg = String(body.package ?? '')
      if (body.confirm !== true) throw new MockHttpError(400, 'invalid_request', '安装请求必须显式携带确认标记')
      const expected = body.expected as { commit?: string; sha256?: string } | undefined
      const staged = state.uploads[uploadId]
      if (!staged || Date.now() - staged.createdAt > 3_600_000) {
        throw new MockHttpError(404, 'plugin.upload_expired', '安装包已过期或不存在，请重新选择本地安装包并读取')
      }
      const info = performMockInstall(state, user, staged.resolved, pkg, expected, {
        activationFail: /activate-fail/i.test(staged.filename),
      })
      delete state.uploads[uploadId]
      return jsonResponse(200, info)
    }
    if (segments[2] === 'enable' && method === 'POST') {
      const name = String(body.name ?? '')
      const plugin = state.plugins.find((p) => p.name === name)
      if (!plugin) throw new MockHttpError(404, 'not_found', `插件 ${name} 未安装`)
      assertMockPluginWritable(plugin, 'enable')
      assertMockPluginToggleAllowed(state, plugin, true)
      if (plugin.status === 'failed') {
        if (plugin.name === WAREHOUSE_PLUGIN && plugin.version === '0.8.0') {
          plugin.enabled = true
          plugin.status = 'active'
          plugin.error = null
          plugin.activeVersion = '0.8.0'
        } else {
          throw new MockHttpError(422, 'plugin.activation_failed', plugin.error ?? '插件启用失败')
        }
      } else {
        plugin.enabled = true
        plugin.status = 'active'
        plugin.error = null
        plugin.activeVersion = plugin.activeVersion ?? plugin.version
      }
      if (plugin.name === WAREHOUSE_PLUGIN) {
        const nt = state.nodeTypes.find((n) => n.code === 'acme.warehouse.lookup')
        if (nt) {
          nt.available = true
          nt.error = null
          nt.version = plugin.activeVersion ?? plugin.version
          nt.plugin = { name: WAREHOUSE_PLUGIN, version: plugin.activeVersion ?? plugin.version }
        }
      }
      addAudit(state, user.username, 'plugin.enable', `插件 ${name}`, { summary: '启用插件' })
      emitMockEvent('plugin.updated', clone(plugin))
      return jsonResponse(200, plugin)
    }
    if (segments[2] === 'disable' && method === 'POST') {
      const name = String(body.name ?? '')
      const plugin = state.plugins.find((p) => p.name === name)
      if (!plugin) throw new MockHttpError(404, 'not_found', `插件 ${name} 未安装`)
      assertMockPluginWritable(plugin, 'disable')
      assertMockPluginToggleAllowed(state, plugin, false)
      const codes = new Set(plugin.nodes.map((n) => n.code))
      const busy = state.runs.some(
        (r) => (r.status === 'running' || r.status === 'pending') && r.nodes.some((n) => (n.status === 'running' || n.status === 'pending') && codes.has(n.typeCode)),
      )
      if (busy) throw new MockHttpError(409, 'plugin.active_runs', '仍有运行中或排队中的任务使用该插件，暂时不能停用')
      plugin.enabled = false
      plugin.status = 'disabled'
      plugin.error = null
      addAudit(state, user.username, 'plugin.disable', `插件 ${name}`, { summary: '停用插件' })
      emitMockEvent('plugin.updated', clone(plugin))
      return jsonResponse(200, plugin)
    }
    if (segments[2] === 'rollback' && method === 'POST') {
      const name = String(body.name ?? '')
      const version = String(body.version ?? '')
      const plugin = state.plugins.find((p) => p.name === name)
      if (!plugin) throw new MockHttpError(404, 'not_found', `插件 ${name} 未安装`)
      assertMockPluginWritable(plugin, 'rollback')
      if (!plugin.installedVersions.includes(version)) {
        throw new MockHttpError(400, 'invalid_request', `版本 ${version} 没有安装，不能切换`)
      }
      if (plugin.name === WAREHOUSE_PLUGIN && version === '0.9.0') {
        throw new MockHttpError(422, 'plugin.activation_failed', '切换版本失败：0.9.0 启动时缺少必要组件（./connector.js），已保持当前版本')
      }
      const codes = new Set(plugin.nodes.map((n) => n.code))
      const busy = state.runs.some(
        (r) => (r.status === 'running' || r.status === 'pending') && r.nodes.some((n) => (n.status === 'running' || n.status === 'pending') && codes.has(n.typeCode)),
      )
      if (busy) throw new MockHttpError(409, 'plugin.active_runs', '仍有运行中或排队中的任务使用该插件，暂时不能切换版本')
      plugin.version = version
      plugin.activeVersion = version
      plugin.enabled = true
      plugin.status = 'active'
      plugin.error = null
      if (plugin.name === WAREHOUSE_PLUGIN) {
        const nt = state.nodeTypes.find((n) => n.code === 'acme.warehouse.lookup')
        if (nt) {
          nt.available = true
          nt.error = null
          nt.version = version
          nt.plugin = { name: WAREHOUSE_PLUGIN, version }
        }
      }
      addAudit(state, user.username, 'plugin.rollback', `插件 ${name}`, { summary: `切换到版本 ${version}` })
      emitMockEvent('plugin.updated', clone(plugin))
      return jsonResponse(200, plugin)
    }
    if (segments[2] === 'remove' && method === 'POST') {
      const name = String(body.name ?? '')
      const plugin = state.plugins.find((p) => p.name === name)
      if (!plugin) throw new MockHttpError(404, 'not_found', `插件 ${name} 未安装`)
      assertMockPluginWritable(plugin, 'remove')
      const referenced = state.jobs.some((j) => latestRevision(j)?.pluginPins && Object.prototype.hasOwnProperty.call(latestRevision(j)?.pluginPins, name))
      if (referenced) {
        throw new MockHttpError(409, 'plugin.referenced_by_revision', '还有已发布的作业在使用这个插件，请先重新发布或停用相关作业后再卸载')
      }
      const codes = new Set(plugin.nodes.map((n) => n.code))
      const busy = state.runs.some(
        (r) => (r.status === 'running' || r.status === 'pending') && r.nodes.some((n) => (n.status === 'running' || n.status === 'pending') && codes.has(n.typeCode)),
      )
      if (busy) throw new MockHttpError(409, 'plugin.active_runs', '仍有运行中或排队中的任务使用该插件，暂时不能移除')
      state.plugins = state.plugins.filter((p) => p.name !== name)
      state.nodeTypes = state.nodeTypes.filter((nt) => nt.plugin?.name !== name)
      addAudit(state, user.username, 'plugin.remove', `插件 ${name}`, { summary: '移除插件' })
      return jsonResponse(204, null)
    }
  }

  // 系统与用户
  if (segments[1] === 'system') {
    if (segments[2] === 'info' && method === 'GET') {
      requireUser(state)
      return jsonResponse(200, {
        version: HOST_VERSION,
        node: 'v24.24.0',
        cordis: '4.0.0-rc.16',
        uptimeSeconds: 18_360,
        plugins: state.plugins.filter((p) => p.status === 'active').length,
        nodes: state.nodeTypes.filter((n) => n.available).length,
      })
    }
    if (segments[2] === 'stats' && method === 'GET') {
      requireUser(state)
      const visibleJobs = visibleMockJobs(state, user)
      const visibleCodes = new Set(visibleJobs.map((job) => job.code))
      const stats: SystemStats = {
        jobs: visibleJobs.length,
        enabledJobs: visibleJobs.filter((j) => j.enabled).length,
        runs: user.role === 'admin' ? state.runs.length : state.runs.filter((run) => visibleCodes.has(run.jobCode)).length,
        plugins: state.plugins.filter((p) => !p.builtin).length,
      }
      if (user.role === 'admin') stats.users = state.users.length
      return jsonResponse(200, stats)
    }
    if (segments[2] === 'audits' && method === 'GET') {
      requireRole(state, 'admin')
      return jsonResponse(200, pageOf([...state.audits].reverse(), url))
    }
  }
  if (segments[1] === 'users') {
    requireRole(state, 'admin')
    if (segments.length === 2 && method === 'GET') {
      return jsonResponse(200, { items: state.users.map(publicUser) })
    }
    if (segments.length === 2 && method === 'POST') {
      const username = String(body.username ?? '').trim()
      const displayName = String(body.displayName ?? '').trim()
      const password = String(body.password ?? '')
      const role = String(body.role ?? '') as Role
      if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) throw new MockHttpError(400, 'invalid_request', '用户名需为 2–32 位字母、数字、点、下划线或连字符')
      if (!displayName) throw new MockHttpError(400, 'invalid_request', '显示名不能为空')
      if (password.length < 6) throw new MockHttpError(400, 'invalid_request', '密码长度至少 6 位')
      if (!['admin', 'editor', 'operator', 'viewer'].includes(role)) throw new MockHttpError(400, 'invalid_request', '角色无效')
      if (state.users.some((u) => u.username === username)) throw new MockHttpError(409, 'conflict', `用户名 ${username} 已存在`)
      const numericId = state.users.reduce((max, item) => Math.max(max, item.numericId), 0) + 1
      const newUser: MockUser = { id: `u_${Date.now().toString(36)}`, numericId, username, displayName, role, active: true, password }
      state.users.push(newUser)
      addAudit(state, user.username, 'user.create', `用户 ${username}`, { summary: `创建${role}账号` })
      return jsonResponse(200, publicUser(newUser))
    }
    if (segments.length === 3 && method === 'PATCH') {
      const id = segments[2]
      const target = state.users.find((u) => u.id === id)
      if (!target) throw new MockHttpError(404, 'not_found', '用户不存在')
      const activeAdmins = state.users.filter((u) => u.role === 'admin' && u.active)
      if (body.active === false && target.id === user.id) {
        throw new MockHttpError(409, 'conflict', '不能停用当前登录用户')
      }
      const nextRole = body.role !== undefined ? (String(body.role) as Role) : target.role
      if (!['admin', 'editor', 'operator', 'viewer'].includes(nextRole)) throw new MockHttpError(400, 'invalid_request', '角色无效')
      const nextActive = body.active !== undefined ? Boolean(body.active) : target.active
      if (target.role === 'admin' && target.active && (nextRole !== 'admin' || !nextActive) && activeAdmins.length <= 1) {
        throw new MockHttpError(409, 'conflict', '不能停用或降级最后一个活动管理员')
      }
      if (body.displayName !== undefined) {
        const dn = String(body.displayName).trim()
        if (!dn) throw new MockHttpError(400, 'invalid_request', '显示名不能为空')
        target.displayName = dn
      }
      target.role = nextRole
      target.active = nextActive
      if (body.password !== undefined) {
        const pwd = String(body.password)
        if (pwd.length < 6) throw new MockHttpError(400, 'invalid_request', '密码长度至少 6 位')
        target.password = pwd
      }
      if (!target.active && state.session?.username === target.username) state.session = null
      addAudit(state, user.username, 'user.update', `用户 ${target.username}`, { summary: '更新用户信息' })
      return jsonResponse(200, publicUser(target))
    }
    if (segments.length === 3 && method === 'DELETE') {
      const id = segments[2]
      const target = state.users.find((u) => u.id === id)
      if (!target) throw new MockHttpError(404, 'not_found', '用户不存在')
      if (target.id === user.id) throw new MockHttpError(409, 'conflict', '不能删除当前登录用户')
      const activeAdmins = state.users.filter((u) => u.role === 'admin' && u.active)
      if (target.role === 'admin' && target.active && activeAdmins.length <= 1) {
        throw new MockHttpError(409, 'conflict', '不能删除最后一个活动管理员')
      }
      state.users = state.users.filter((u) => u.id !== id)
      for (const item of state.jobs) {
        if (item.owner === target.username) item.owner = ''
        item.authorizations = item.authorizations.filter((entry) => entry.username !== target.username)
      }
      addAudit(state, user.username, 'user.delete', `用户 ${target.username}`, { summary: '删除用户' })
      return jsonResponse(204, null)
    }
  }

  throw new MockHttpError(404, 'not_found', `接口不存在：${method} ${url.pathname}`)
}

/* ------------------------------- 安装拦截器 ------------------------------- */

/** 仅供单元测试：读取作业详情（含归一化后的 variableDefs）。 */
export function getMockJobDetailForTesting(jobCode: string): JobDetail {
  return jobDetail(stateRef, findJob(stateRef, jobCode))
}

/** 仅供单元测试：保存草稿（等价 PUT /api/jobs/:code，仅更新草稿不改修订）。 */
export function updateMockJobDraftForTesting(jobCode: string, patch: Partial<JobDraft>): JobDetail {
  const job = findJob(stateRef, jobCode)
  job.draft = ensureValidDraft({ ...job.draft, ...patch })
  job.updatedAt = iso(Date.now())
  return jobDetail(stateRef, job)
}

/** 仅供单元测试：校验草稿（等价 POST /api/jobs/:code/validate，返回 issues）。 */
export function validateMockJobForTesting(jobCode: string, patch: Partial<JobDraft> = {}): Issue[] {
  const job = findJob(stateRef, jobCode)
  const draft = ensureValidDraft({ ...job.draft, ...patch })
  return validateDraft(stateRef, draft)
}

/** 仅供单元测试：启动运行（等价 POST /api/jobs/:code/runs，含 defaultParams 合并与变量运行时校验）。 */
export function startMockRunForTesting(
  jobCode: string,
  input: { mode?: RunMode; params?: Record<string, unknown> } = {},
): RunDetail {
  const job = findJob(stateRef, jobCode)
  const mode: RunMode = input.mode === 'real' ? 'real' : 'test'
  const params =
    input.params && typeof input.params === 'object' && !Array.isArray(input.params)
      ? input.params
      : {}
  let definition = job.draft
  let revisionNo: number | null = null
  let triggerType: TriggerType = 'manual_test'
  if (mode === 'real') {
    const rev = latestRevision(job)
    if (!rev) throw new MockHttpError(409, 'revision_missing', '还没有发布过，暂时不能正式运行。请先在编辑器中发布。')
    definition = rev.definition
    revisionNo = rev.revNo
    triggerType = 'manual_real'
  }
  const mergedParams = {
    ...clone(
      definition.defaultParams && typeof definition.defaultParams === 'object' && !Array.isArray(definition.defaultParams)
        ? definition.defaultParams
        : {},
    ),
    ...params,
  }
  assertMockRuntimeVariables(definition, mergedParams, params)
  const rec = createRunRecord(stateRef, job, mode, triggerType, mergedParams, { definition, revisionNo })
  advanceRun(rec, Date.now())
  return runDetail(rec)
}

/** 仅供单元测试/审查读取当前演示插件列表（内置 + 外部，深拷贝）；mock 模块不进入生产构建。 */
export function getMockPluginsForTesting(): PluginInfo[] {
  return stateRef.plugins.map((plugin) => ({
    ...plugin,
    installedVersions: [...plugin.installedVersions],
    permissions: [...plugin.permissions],
    requires: [...(plugin.requires ?? [])],
    nodes: plugin.nodes.map((node) => ({ ...node })),
    components: (plugin.components ?? []).map((component) => ({ ...component, requires: [...(component.requires ?? [])] })),
    source: plugin.source ? { ...plugin.source } : null,
  }))
}

/** 仅供单元测试：与 mock 路由相同的内置插件写操作规则。 */
export function assertMockPluginWritableForTesting(
  plugin: PluginInfo,
  action: 'enable' | 'disable' | 'rollback' | 'remove' = 'disable',
): void {
  assertMockPluginWritable(plugin, action)
}

/** 仅供单元测试：在 mock 中启用/停用内置插件（规则与路由一致；返回更新后的插件信息副本）。 */
export function setMockBuiltinPluginEnabledForTesting(name: string, enabled: boolean): PluginInfo {
  const plugin = stateRef.plugins.find((item) => item.name === name)
  if (!plugin) throw new MockHttpError(404, 'not_found', `插件 ${name} 未安装`)
  assertMockPluginWritable(plugin, enabled ? 'enable' : 'disable')
  assertMockPluginToggleAllowed(stateRef, plugin, enabled)
  plugin.enabled = enabled
  plugin.status = enabled ? 'active' : 'disabled'
  plugin.error = null
  return clonePlugin(plugin)
}

/** 仅供单元测试：在 mock 中启用/停用某个插件组件（规则与 API 一致；返回更新后的 PluginInfo 副本）。 */
export function setMockPluginComponentEnabledForTesting(name: string, componentId: string, enabled: boolean): PluginInfo {
  return clonePlugin(mockSetPluginComponentEnabled(stateRef, name, componentId, enabled))
}

/** 仅供单元测试/视觉预览：清空 mock 第三方插件（验证「暂无第三方插件」空态；整页刷新恢复默认）。 */
export function clearMockThirdPartyPluginsForTesting(): void {
  stateRef.plugins = stateRef.plugins.filter((plugin) => plugin.builtin)
  invalidatePluginCatalogCache()
}

/** 仅供单元测试/审查读取当前演示节点目录；mock 模块不进入生产构建。 */
export function getMockNodeCatalogForTesting(): Array<{
  code: string
  displayName: string
  configSchema: Record<string, unknown>
  docs: string
  scopes: NodeTypeInfo['scopes']
  runInTestMode: boolean
  available: boolean
}> {
  return stateRef.nodeTypes.map((node) => ({
    code: node.code,
    displayName: node.displayName,
    configSchema: node.configSchema,
    docs: node.docs,
    scopes: [...node.scopes],
    runInTestMode: node.runInTestMode,
    available: node.available,
  }))
}

/** 仅供单元测试：临时覆盖演示节点的可用位置，返回覆盖前的值供调用方恢复。 */
export function setMockNodeScopesForTesting(
  code: string,
  scopes: NodeTypeInfo['scopes'],
): NodeTypeInfo['scopes'] {
  const node = stateRef.nodeTypes.find((item) => item.code === code)
  if (!node) throw new Error(`缺少演示节点 ${code}`)
  const previous = [...node.scopes]
  node.scopes = [...scopes]
  return previous
}

/** 仅供单元测试：与 GET /api/runs 同语义读取 mock 运行列表（默认按创建时间倒序）。 */
export function getMockRunsForTesting(query: MockRunFilter = {}): RunSummary[] {
  return filterMockRuns(stateRef, query).map(runSummary)
}

/** 仅供单元测试：读取 mock 运行详情（含 parentJobCode/parentRunSeq/parentNodeKey）。 */
export function getMockRunDetailForTesting(jobCode: string, runSeq: number): RunDetail | null {
  const rec = stateRef.runs.find((r) => r.jobCode === jobCode && r.runSeq === runSeq)
  return rec ? runDetail(rec) : null
}

/** 仅供单元测试：按契约触发 mock 的重跑（等价 POST /api/runs/:jobCode/:runSeq/rerun）。 */
export function rerunMockRunForTesting(
  jobCode: string,
  runSeq: number,
  body: { nodeKey: string; scope?: 'node' | 'downstream'; params?: Record<string, unknown> },
  actor = 'admin',
): RunDetail {
  return runDetail(rerunMockRun(stateRef, jobCode, runSeq, body as Record<string, unknown>, actor))
}

/** 仅供单元测试：生成批量运行计划（等价 POST /api/jobs/:code/backfill/plan）。 */
export function planMockBackfillForTesting(
  jobCode: string,
  body: BackfillRequest,
): BackfillItem[] {
  const job = findJob(stateRef, jobCode)
  const req = parseBackfillRequest(body as unknown as Record<string, unknown>)
  return buildBackfillPlanItems(stateRef, job, req)
}

/** 仅供单元测试：启动批量运行（等价 POST /api/jobs/:code/backfill）。 */
export function startMockBackfillForTesting(
  jobCode: string,
  body: BackfillRequest,
  actor = 'admin',
): Backfill {
  const rec = createMockBackfill(stateRef, jobCode, body as unknown as Record<string, unknown>, actor)
  advanceMockBackfill(stateRef, rec)
  return backfillView(rec)
}

/** 仅供单元测试：读取批量运行记录（等价 GET /api/backfills/:id，随当前时间推进 mock 进度）。 */
export function getMockBackfillForTesting(id: string): Backfill {
  const rec = findMockBackfill(stateRef, id)
  advanceMockBackfill(stateRef, rec)
  return backfillView(rec)
}

/** 仅供单元测试：列出最近批量运行记录（等价 GET /api/backfills）。 */
export function listMockBackfillsForTesting(): Backfill[] {
  for (const rec of stateRef.backfills) advanceMockBackfill(stateRef, rec)
  return [...stateRef.backfills]
    .sort((a, b) => (a.createdAt > b.createdAt ? -1 : a.createdAt < b.createdAt ? 1 : b.id.localeCompare(a.id)))
    .slice(0, 50)
    .map(backfillView)
}

/** 仅供单元测试：取消批量运行（等价 POST /api/backfills/:id/cancel）。 */
export function cancelMockBackfillForTesting(id: string, actor = 'admin'): Backfill {
  const rec = cancelMockBackfill(stateRef, id, actor)
  return backfillView(rec)
}

/** 仅供单元测试：读取 mock 告警视图（等价 GET /api/alerts）。 */
export function getMockAlertsForTesting(): AlertsResponse {
  return alertsView(stateRef)
}

/** 仅供单元测试：确认 mock 告警（等价 POST /api/alerts/:key/ack）。 */
export function ackMockAlertForTesting(key: string, actor = 'admin'): { key: string; ack: AlertAck } {
  return ackMockAlert(stateRef, key, actor)
}

/** 仅供测试/演示：设置 mock 告警数据新鲜度（stale/lastTickAt），用于验证过期提示。 */
export function setMockAlertsStaleForTesting(stale: boolean, lastTickAt?: string | null): void {
  stateRef.alertsStale = stale === true
  if (lastTickAt !== undefined) stateRef.alertsLastTickAt = lastTickAt
}

/** 仅供单元测试：切换 mock 告警可用状态（用于演示 available=false 空态）。 */
export function setMockAlertsAvailableForTesting(available: boolean): void {
  stateRef.alertsAvailable = available
}

/** 仅供单元测试/审查读取当前演示插件页面列表。 */
export function getMockExtensionPagesForTesting(): UiExtensionPage[] {
  return stateRef.extensionPages.map((page) => ({ ...page }))
}

/** 测试辅助（mock 专用）：设置插件贡献的 Web 页面并通知 UI 重新拉取（无需刷新页面）。 */
export function setMockExtensionPagesForTesting(pages: UiExtensionPage[]): void {
  stateRef.extensionPages = pages.map((page) => ({ ...page }))
  invalidateUiExtensionPagesCache()
}

export function resetMockExtensionPagesForTesting(): void {
  setMockExtensionPagesForTesting([])
}

/** 仅供单元测试/审查读取当前演示扩展 slot 列表。 */
export function getMockExtensionSlotsForTesting(): UiExtensionSlot[] {
  return stateRef.extensionSlots.map((slot) => ({ ...slot, roles: [...slot.roles] }))
}

/** 测试辅助（mock 专用）：设置插件贡献的 slot 并通知 UI 重新拉取。 */
export function setMockExtensionSlotsForTesting(slots: UiExtensionSlot[]): void {
  stateRef.extensionSlots = sortUiExtensionSlots(
    slots.map((slot) => ({ ...slot, roles: slot.roles ? [...slot.roles] : [] })),
  )
  invalidateUiExtensionSlotsCache()
}

export function resetMockExtensionSlotsForTesting(): void {
  setMockExtensionSlotsForTesting([])
}

/** 仅测试/演示：设置插件贡献的设置分区（供 Settings 页 iframe/分区渲染验证）。 */
export function setMockExtensionSettingsForTesting(items: PluginSettingsInfo[]): void {
  stateRef.extensionSettings = items.map((item) => ({ ...item }))
  invalidatePluginSettingsCache()
}

export function resetMockExtensionSettingsForTesting(): void {
  stateRef.extensionSettings = []
  stateRef.extensionSettingsFail = false
  invalidatePluginSettingsCache()
}

/** 仅测试/演示：模拟 GET /api/ext/settings 失败（验证设置页错误态与重试）。 */
export function setMockExtensionSettingsFailForTesting(fail: boolean): void {
  stateRef.extensionSettingsFail = fail
  invalidatePluginSettingsCache()
}

export function installMock(): void {
  if (stateRef.installed) return
  stateRef.installed = true
  const originalFetch = window.fetch.bind(window)

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    let pathname = rawUrl
    try {
      pathname = new URL(rawUrl, window.location.origin).pathname
    } catch {
      /* 保持原始值 */
    }
    if (!pathname.startsWith(API_PREFIX + '/') && pathname !== API_PREFIX) {
      return originalFetch(input, init)
    }
    await delay(90)
    const request = new Request(rawUrl, init)
    try {
      return await handleRequest(stateRef, request)
    } catch (err) {
      if (err instanceof MockHttpError) {
        return errorResponse(err.status, err.code, err.message, err.details)
      }
      // 避免把未预期异常细节直接暴露给界面
      return errorResponse(500, 'internal_error', err instanceof Error ? err.message : '演示服务内部错误')
    }
  }

  // 测试辅助（仅 mock 模式暴露到 window，供 Playwright/视觉复验设置插件页面）：
  //   window.__epsMock.setExtensionPages([...]) / clearExtensionPages() / resetExtensionPages()
  ;(window as unknown as { __epsMock?: Record<string, unknown> }).__epsMock = {
    setExtensionPages: (pages: UiExtensionPage[]) => setMockExtensionPagesForTesting(pages),
    clearExtensionPages: () => setMockExtensionPagesForTesting([]),
    resetExtensionPages: () => resetMockExtensionPagesForTesting(),
    setExtensionSlots: (slots: UiExtensionSlot[]) => setMockExtensionSlotsForTesting(slots),
    clearExtensionSlots: () => setMockExtensionSlotsForTesting([]),
    resetExtensionSlots: () => resetMockExtensionSlotsForTesting(),
    clearThirdPartyPlugins: () => clearMockThirdPartyPluginsForTesting(),
    setExtensionSettings: (items: PluginSettingsInfo[]) => setMockExtensionSettingsForTesting(items),
    setExtensionSettingsFail: (fail: boolean) => setMockExtensionSettingsFailForTesting(fail),
    setAlertsAvailable: (available: boolean) => setMockAlertsAvailableForTesting(available),
    setAlertsStale: (stale: boolean, lastTickAt?: string | null) => setMockAlertsStaleForTesting(stale, lastTickAt),
  }

  window.setInterval(() => {
    advanceAllRuns(stateRef)
  }, TICK_MS)
}
