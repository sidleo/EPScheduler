/**
 * 节点类型目录与系统信息黑盒契约（docs/api-contract.md「Node catalog」「System and users」）。
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const GENERAL_CODES = [
  'general.noop',
  'general.condition',
  'general.glue',
  'general.http_request',
  'general.code',
  'general.script',
  'general.command',
  'general.file_list',
  'general.file_read',
  'general.file_write',
  'general.rows_transform',
  'general.job_call',
  'general.foreach',
]

/** 13 个通用节点的展示名（通用 code/script 节点按内建语言选择执行，展示名保持「代码」「脚本」）。 */
const GENERAL_DISPLAY_NAMES: Record<string, string> = {
  'general.noop': '空操作',
  'general.condition': '条件判断',
  'general.glue': '字段映射',
  'general.http_request': 'HTTP 请求',
  'general.code': '代码',
  'general.script': '脚本',
  'general.command': '命令',
  'general.file_list': '列出文件',
  'general.file_read': '读取文件',
  'general.file_write': '写入文件',
  'general.rows_transform': '表格行变换',
  'general.job_call': '调用作业',
  'general.foreach': '遍历调用作业',
}

const LANGUAGES = ['python', 'javascript', 'typescript']

function checkNodeTypeInfo(item: any, label: string) {
  for (const key of [
    'code', 'category', 'displayName', 'description', 'version', 'configSchema',
    'outputs', 'docs', 'sideEffects', 'scopes', 'runInTestMode', 'available', 'error', 'plugin',
  ]) {
    expect(key in item, `${label} 缺字段 ${key}：${JSON.stringify(item)}`).toBe(true)
  }
  expect(typeof item.code).toBe('string')
  expect(typeof item.category).toBe('string')
  expect(typeof item.displayName).toBe('string')
  expect(typeof item.description).toBe('string')
  expect(typeof item.version).toBe('string')
  expect(item.configSchema === null || typeof item.configSchema === 'object').toBe(true)
  expect(Array.isArray(item.outputs)).toBe(true)
  expect(item.outputs.every((o: unknown) => typeof o === 'string')).toBe(true)
  expect(typeof item.docs).toBe('string')
  expect(typeof item.sideEffects).toBe('boolean')
  expect(Array.isArray(item.scopes)).toBe(true)
  expect(item.scopes.length).toBeGreaterThan(0)
  expect(item.scopes.every((s: unknown) => s === 'flow' || s === 'hook')).toBe(true)
  expect(typeof item.runInTestMode).toBe('boolean')
  expect(typeof item.available).toBe('boolean')
  expect(item.error === null || typeof item.error === 'string').toBe(true)
  if (item.plugin !== null) {
    expect(typeof item.plugin.name).toBe('string')
    expect(typeof item.plugin.version).toBe('string')
  }
}

describe('节点类型目录', () => {
  it('GET /api/nodetypes 需要认证；匿名返回 401', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const res = await anon.get('/api/nodetypes')
    expect(res.status, `匿名访问节点目录：${describeResponse(res)}`).toBe(401)
  })

  it('includes the built-in multi-channel alert node with flow/hook scopes and fixed-copy schema', async () => {
    const res = await admin().get('/api/nodetypes')
    expect(res.status, describeResponse(res)).toBe(200)
    const item = res.body.items.find((i: any) => i.code === 'alerts.notify')
    expect(item, '内置告警节点 alerts.notify 应出现在节点目录').toBeTruthy()
    checkNodeTypeInfo(item, 'alerts.notify')
    expect(item).toMatchObject({
      displayName: '告警',
      sideEffects: true,
      scopes: ['flow', 'hook'],
      runInTestMode: true,
      available: true,
      error: null,
      plugin: { name: '@epscheduler/plugin-alerts', version: '1.0.0' },
    })
    const channels = item.configSchema.properties?.channels
    expect(channels?.type).toBe('array')
    expect(channels?.minItems).toBe(1)
    const props = channels?.items?.properties ?? {}
    expect(props.type?.enum).toEqual(['feishu_group', 'feishu_user', 'webhook'])
    expect(props.target?.type).toBe('string')
    expect(channels?.items?.required).toEqual(expect.arrayContaining(['type', 'target']))
    // Fixed-copy node: no message body/card/template knobs exposed.
    for (const forbidden of ['text', 'message', 'body', 'card', 'template']) {
      expect(props[forbidden], `告警节点不应暴露 ${forbidden} 配置`).toBeUndefined()
      expect(item.configSchema.properties?.[forbidden], `告警节点不应暴露 ${forbidden} 配置`).toBeUndefined()
    }
  })

  it('GET /api/nodetypes 列出通用节点包全部 13 个节点，NodeTypeInfo 字段齐全且可用', async () => {
    const res = await admin().get('/api/nodetypes')
    expect(res.status, describeResponse(res)).toBe(200)
    expect(Array.isArray(res.body.items)).toBe(true)
    const byCode = new Map<string, any>(res.body.items.map((i: any) => [i.code, i]))
    // 目录中 general.* 节点恰好是这 13 个；Python 专属重命名的旧实验 code 不应存在
    const generalCodes = res.body.items
      .map((i: any) => i.code)
      .filter((c: string) => c.startsWith('general.'))
      .sort()
    expect(generalCodes, `general.* 节点集合应为 13 个：${generalCodes.join(', ')}`).toEqual([...GENERAL_CODES].sort())
    for (const removed of ['general.python_code', 'general.python_script']) {
      expect(byCode.has(removed), `不应存在 ${removed}（语言选择内建在 general.code/general.script）`).toBe(false)
    }
    for (const code of GENERAL_CODES) {
      const item = byCode.get(code)
      expect(item, `缺少通用节点 ${code}；实际：${[...byCode.keys()].join(', ')}`).toBeTruthy()
      checkNodeTypeInfo(item, code)
      expect(item.available, `${code} 应可用：${JSON.stringify(item)}`).toBe(true)
      expect(item.error, `${code}.error 应为 null：${JSON.stringify(item)}`).toBeNull()
      expect(item.displayName, `${code}.displayName 应为「${GENERAL_DISPLAY_NAMES[code]}」`).toBe(GENERAL_DISPLAY_NAMES[code])
      expect(item.scopes).toEqual(['flow', 'hook'])
      expect(item.runInTestMode).toBe(false)
    }
    // 「代码」「脚本」两节点的 configSchema 暴露 language 枚举（默认 python）与可选 runtime（运行环境）
    for (const code of ['general.code', 'general.script']) {
      const props = byCode.get(code).configSchema?.properties ?? {}
      const language = props.language
      expect(language, `${code}.configSchema.properties 应包含 language：${JSON.stringify(Object.keys(props))}`).toBeTruthy()
      expect(language.enum, `${code}.language 枚举`).toEqual(expect.arrayContaining(LANGUAGES))
      expect(language.enum.length, `${code}.language 枚举应恰为 3 种语言`).toBe(LANGUAGES.length)
      expect(language.default, `${code}.language 默认应为 python`).toBe('python')
      const runtime = props.runtime
      expect(runtime, `${code}.configSchema.properties 应包含 runtime：${JSON.stringify(Object.keys(props))}`).toBeTruthy()
      // runtime 可选（无 required 限制）且可描述运行环境/解释器路径
      const required: string[] = byCode.get(code).configSchema?.required ?? []
      expect(required, `${code} 不应把 runtime 设为必填`).not.toContain('runtime')
      expect(required, `${code} 不应把 language 设为必填`).not.toContain('language')
    }
    // sideEffects 标记：纯节点 false；副作用节点 true
    for (const pure of ['general.noop', 'general.condition', 'general.glue', 'general.file_list', 'general.file_read', 'general.rows_transform']) {
      expect(byCode.get(pure).sideEffects, `${pure}.sideEffects 应为 false`).toBe(false)
    }
    for (const side of ['general.http_request', 'general.code', 'general.script', 'general.command', 'general.file_write', 'general.job_call', 'general.foreach']) {
      expect(byCode.get(side).sideEffects, `${side}.sideEffects 应为 true`).toBe(true)
    }
    // noop 的 configSchema 是 JSON Schema 对象
    const noop = byCode.get('general.noop')
    expect(typeof noop.configSchema).toBe('object')
    expect(noop.configSchema).not.toBeNull()
    expect(typeof noop.docs).toBe('string')
    expect(noop.docs.length).toBeGreaterThan(0)
  })

  it('GET /api/nodetypes/:code 返回单个节点；不存在返回 404 统一错误体', async () => {
    const res = await admin().get('/api/nodetypes/general.noop')
    expect(res.status, describeResponse(res)).toBe(200)
    expect(res.body.code).toBe('general.noop')
    checkNodeTypeInfo(res.body, 'general.noop')
    expect(res.body.available).toBe(true)

    const pyCode = await admin().get('/api/nodetypes/general.code')
    expect(pyCode.status, describeResponse(pyCode)).toBe(200)
    expect(pyCode.body.displayName).toBe('代码')
    checkNodeTypeInfo(pyCode.body, 'general.code')
    const pyScript = await admin().get('/api/nodetypes/general.script')
    expect(pyScript.status, describeResponse(pyScript)).toBe(200)
    expect(pyScript.body.displayName).toBe('脚本')
    checkNodeTypeInfo(pyScript.body, 'general.script')

    // 语言参数在节点内选择：不存在 Python 专属重命名 code
    for (const removed of ['general.python_code', 'general.python_script']) {
      const removedRes = await admin().get(`/api/nodetypes/${removed}`)
      expect(removedRes.status, `${removed} 应 404：${describeResponse(removedRes)}`).toBe(404)
      expect(errorShapeOk(removedRes.body), `404 错误体：${removedRes.text}`).toBe(true)
    }

    const missing = await admin().get('/api/nodetypes/general.no-such-node')
    expect(missing.status, describeResponse(missing)).toBe(404)
    expect(errorShapeOk(missing.body), `404 错误体：${missing.text}`).toBe(true)
  })
})

describe('系统信息与统计', () => {
  it('GET /api/system/info 需要认证，返回 version/node/cordis/uptimeSeconds/plugins/nodes', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    expect((await anon.get('/api/system/info')).status).toBe(401)
    const health = await anon.get('/api/health')

    const res = await admin().get('/api/system/info')
    expect(res.status, describeResponse(res)).toBe(200)
    for (const key of ['version', 'node', 'cordis', 'uptimeSeconds', 'plugins', 'nodes']) {
      expect(key in res.body, `system/info 缺字段 ${key}：${res.text}`).toBe(true)
    }
    expect(res.body.version).toBe(health.body.version)
    expect(typeof res.body.node).toBe('string')
    expect(res.body.node.length).toBeGreaterThan(0)
    expect(typeof res.body.cordis).toBe('string')
    expect(res.body.cordis.length).toBeGreaterThan(0)
    expect(typeof res.body.uptimeSeconds).toBe('number')
    expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(0)
    expect(typeof res.body.plugins).toBe('number')
    expect(typeof res.body.nodes).toBe('number')
    expect(res.body.nodes).toBeGreaterThanOrEqual(GENERAL_CODES.length)
  })

  it('GET /api/system/stats 返回作业/运行/启用作业/插件计数', async () => {
    const code = uniqueCode('stats')
    await createPublishedJob(admin(), code, singleNoopDraft())
    const en = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(en.status, describeResponse(en)).toBe(200)
    const run = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test' })
    expect(run.status, describeResponse(run)).toBe(201)

    const res = await admin().get('/api/system/stats')
    expect(res.status, describeResponse(res)).toBe(200)
    const body = res.body
    expect(body !== null && typeof body === 'object').toBe(true)
    for (const key of ['jobs', 'enabledJobs', 'runs', 'plugins']) {
      expect(typeof body[key], `stats.${key} 应为数值：${res.text}`).toBe('number')
    }
    expect(body.jobs).toBeGreaterThanOrEqual(1)
    expect(body.enabledJobs).toBeGreaterThanOrEqual(1)
    expect(body.runs).toBeGreaterThanOrEqual(1)
    expect(body.plugins).toBeGreaterThanOrEqual(0)
  })
})
