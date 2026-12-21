/**
 * 组件级开关契约（task-71 / task-73）：
 * - PluginInfo.components: {id,type:'node'|'web'|'api'|'cli',label,enabled,canDisable}[]，17 字段；
 *   排序 node→web→api→cli、组内 id 升序；9 内置精确清单；外部 fixture 推断 web/api/cli + 可选 node
 * - POST /api/plugins/components/enable|disable：admin cap、CSRF/Bearer、错误码（404 component_not_found / 409 component_readonly / 409 plugin.disabled / 400 invalid_request / 404 插件不存在）、审计
 * - 门控：API 分组 404/恢复；node 组件禁用后 /api/nodetypes 不返回、validate node_type_unknown；web 扩展页 /api/ext/ui 隐藏、cli /api/ext/commands 隐藏 + CLI POST 404、api ext 路由 404
 * - migration v3 plugin_component_state 持久化、重启恢复、父插件停用保留状态、canDisable:false 忽略、旧库 v3 'account providers' 行兼容保留旧表
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { buildExtensionFixture, installExtensionFixture, type ExtensionFixture } from '../helpers/extension-fixtures.ts'
import {
  BUILTIN_COMPONENTS,
  BUILTIN_SPECS,
  PLUGIN_INFO_KEYS,
} from '../helpers/builtin-plugins.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { startInstance, type ServerInstance } from '../helpers/harness.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const GENERAL = '@epscheduler/plugin-general'
const ASSETS = '@epscheduler/plugin-assets'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const CATALOG = '@epscheduler/plugin-catalog'
const PLUGINS = '@epscheduler/plugin-plugins'
const ADMIN = '@epscheduler/plugin-admin'

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

async function setComponent(client: ApiClient, name: string, component: string, enabled: boolean, opts: any = {}): Promise<ApiResponse> {
  return client.post(`/api/plugins/components/${enabled ? 'enable' : 'disable'}`, { name, component }, opts)
}

async function pluginEntry(client: ApiClient, name: string): Promise<any> {
  const res = await client.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((p: any) => p.name === name)
}

async function componentEntry(client: ApiClient, name: string, component: string): Promise<any> {
  const entry = await pluginEntry(client, name)
  return entry.components.find((c: any) => c.id === component)
}

async function allAudits(client: ApiClient = admin()): Promise<any[]> {
  const res = await client.get('/api/system/audits?page=1&size=100')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items
}

const FIXTURE_COMPONENTS = [
  { id: 'web:home', type: 'web', label: '演示页', enabled: true, canDisable: true },
  { id: 'web:second', type: 'web', label: '第二页', enabled: true, canDisable: true },
  ...['admin', 'echo', 'error', 'error-no-details', 'items', 'me', 'ping', 'reply', 'reply-no-body', 'run', 'throw', 'undefined'].map((g) => ({
    id: `api:${g}`, type: 'api', label: `API ${g}`, enabled: true, canDisable: true,
  })),
  { id: 'cli:echo', type: 'cli', label: 'Echo arguments back', enabled: true, canDisable: true },
  { id: 'cli:err', type: 'cli', label: 'Return an extension error', enabled: true, canDisable: true },
  { id: 'cli:fail', type: 'cli', label: 'CLI fail', enabled: true, canDisable: true },
  { id: 'cli:noop', type: 'cli', label: 'CLI noop', enabled: true, canDisable: true },
].map((c) => ({ ...c, requires: [] as string[] }))

let fixture: ExtensionFixture | undefined

describe('组件级开关：目录/API/权限/审计/门控/持久化 v3', () => {
  it('components 清单/字段/排序：9 内置精确组件（17 字段）；官方只读组件 web:plugins canDisable:false；GET plugins 四角色可见', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const operator = await createAccount(admin(), 'operator')
    const editor = await createAccount(admin(), 'editor')
    for (const [label, client] of [['admin', admin()], ['viewer', viewer.client], ['operator', operator.client], ['editor', editor.client]] as const) {
      const res = await client.get('/api/plugins')
      expect(res.status, `${label} GET plugins：${describeResponse(res)}`).toBe(200)
      for (const spec of BUILTIN_SPECS) {
        const entry = res.body.items.find((p: any) => p.name === spec.name)
        expect(entry, `${label} 应看到 ${spec.name}`).toBeTruthy()
        expect(Object.keys(entry).sort(), `${spec.name} 17 字段含 components`).toEqual(PLUGIN_INFO_KEYS)
        expect(Array.isArray(entry.components), `${spec.name}.components 数组`).toBe(true)
        expect(entry.components, `${spec.name} components 精确清单/排序/标签`).toEqual(BUILTIN_COMPONENTS[spec.name])
        for (const c of entry.components) {
          expect(Object.keys(c).sort(), 'component 字段集').toEqual(['canDisable', 'enabled', 'id', 'label', 'requires', 'type'])
          expect(['node', 'web', 'api', 'cli']).toContain(c.type)
          expect(typeof c.canDisable).toBe('boolean')
          expect(typeof c.enabled).toBe('boolean')
          expect(typeof c.label).toBe('string')
          expect(c.label.length).toBeGreaterThan(0)
        }
        // 类型顺序 node→web→api→cli，组内 id 升序
        const typeOrder = ['node', 'web', 'api', 'cli']
        const sorted = [...entry.components].sort((a: any, b: any) => {
          const t = typeOrder.indexOf(a.type) - typeOrder.indexOf(b.type)
          return t !== 0 ? t : a.id.localeCompare(b.id)
        })
        expect(entry.components.map((c: any) => c.id), `${spec.name} components 排序`).toEqual(sorted.map((c: any) => c.id))
        // 默认全部启用；除 web:plugins 外 canDisable:true
        expect(entry.components.every((c: any) => c.enabled === true)).toBe(true)
        for (const c of entry.components) {
          expect(c.canDisable, `${spec.name} ${c.id} canDisable`).toBe(c.id === 'web:plugins' ? false : true)
        }
      }
    }
  })

  it('组件开关 API：admin-only/CSRF/Bearer；400/404/409 错误码与 details；只读组件/父插件停用拒绝；成功审计 plugin.component.enable|disable（target/details/ip，无失败审计）', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const operator = await createAccount(admin(), 'operator')
    const editor = await createAccount(admin(), 'editor')
    const anon = admin().anonymous()
    let disabled = false
    try {
      // 权限：匿名 401；viewer/operator/editor 403 forbidden
      expectErr(await anon.post('/api/plugins/components/disable', { name: ADMIN, component: 'api:audits' }), 401, 'unauthenticated', '匿名组件 disable')
      for (const [role, account] of [['viewer', viewer], ['operator', operator], ['editor', editor]] as const) {
        expectErr(await account.client.post('/api/plugins/components/disable', { name: ADMIN, component: 'api:audits' }), 403, 'forbidden', `${role} 组件 disable`)
        expectErr(await account.client.post('/api/plugins/components/enable', { name: ADMIN, component: 'api:audits' }), 403, 'forbidden', `${role} 组件 enable`)
      }
      // CSRF：cookie 写缺/错 CSRF 403；Bearer 免
      expectErr(await setComponent(admin(), ADMIN, 'api:audits', false, { csrf: false }), 403, 'csrf_failed', '组件 disable 缺 CSRF')
      expectErr(await setComponent(admin(), ADMIN, 'api:audits', false, { csrf: 'bad' }), 403, 'csrf_failed', '组件 disable 错 CSRF')
      expect((await componentEntry(admin(), ADMIN, 'api:audits')).enabled).toBe(true)

      // 400 invalid_request：非对象/缺字段/空串/非字符串/非法 JSON
      for (const [label, body, opts] of [
        ['空对象', {}, {}],
        ['缺 component', { name: ADMIN }, {}],
        ['缺 name', { component: 'api:audits' }, {}],
        ['component 空串', { name: ADMIN, component: '' }, {}],
        ['name 空串', { name: '', component: 'api:audits' }, {}],
        ['component 非字符串', { name: ADMIN, component: 123 }, {}],
        ['name 非字符串', { name: 123, component: 'api:audits' }, {}],
        ['数组 body', [], {}],
        ['非法 JSON', undefined, { rawBody: '{bad json' }],
      ] as [string, any, any][]) {
        const res = body === undefined
          ? await admin().request('POST', '/api/plugins/components/disable', opts)
          : await admin().post('/api/plugins/components/disable', body)
        expectErr(res, 400, 'invalid_request', `组件 API ${label}`)
      }
      expectErr(await anon.post('/api/plugins/components/disable', undefined), 401, 'unauthenticated', '匿名空 body 仍 401')

      // 插件不存在 → 404 not_found details {reason:'plugin_not_found',name}
      const notInstalled = await setComponent(admin(), '@fixture/no-such-plugin', 'api:x', false)
      expectErr(notInstalled, 404, 'not_found', '插件不存在组件 disable')
      expect(notInstalled.body.error.details).toMatchObject({ reason: 'plugin_not_found', name: '@fixture/no-such-plugin' })

      // 组件不存在 → 404 plugin.component_not_found details {name,component}
      const noComp = await setComponent(admin(), JOBS, 'api:nope', false)
      expectErr(noComp, 404, 'plugin.component_not_found', '未知组件')
      expect(noComp.body.error.details).toEqual({ name: JOBS, component: 'api:nope' })

      // canDisable:false（web:plugins）禁用 → 409 plugin.component_readonly；启用幂等 200 且不写状态
      const roDisable = await setComponent(admin(), PLUGINS, 'web:plugins', false)
      expectErr(roDisable, 409, 'plugin.component_readonly', '禁用只读组件 web:plugins')
      expect(roDisable.body.error.details).toEqual({ name: PLUGINS, component: 'web:plugins' })
      const roEnable = await setComponent(admin(), PLUGINS, 'web:plugins', true)
      expect(roEnable.status, `启用只读组件幂等：${describeResponse(roEnable)}`).toBe(200)
      expect((await componentEntry(admin(), PLUGINS, 'web:plugins')).enabled).toBe(true)

      // 成功禁用 api:audits（先停依赖它的 web:system，再停 api:audits；cookie + CSRF）→ 返回 PluginInfo（17 字段），仅该组件 enabled:false；audits 路由 404；其他 routes 正常
      const disSys = await setComponent(admin(), ADMIN, 'web:system', false)
      expect(disSys.status, `禁用 web:system：${describeResponse(disSys)}`).toBe(200)
      const dis = await setComponent(admin(), ADMIN, 'api:audits', false)
      expect(dis.status, `禁用 api:audits：${describeResponse(dis)}`).toBe(200)
      expect(Object.keys(dis.body).sort()).toEqual(PLUGIN_INFO_KEYS)
      expect(dis.body.components.find((c: any) => c.id === 'api:audits').enabled).toBe(false)
      expect(dis.body.components.find((c: any) => c.id === 'api:users').enabled).toBe(true)
      expect(dis.body.components.find((c: any) => c.id === 'web:system').enabled).toBe(false)
      expect((await pluginEntry(admin(), ADMIN)).components.find((c: any) => c.id === 'api:audits').enabled).toBe(false)
      expectErr(await admin().get('/api/system/audits'), 404, 'not_found', 'api:audits 停用后 audits 404')
      expect((await admin().get('/api/users')).status, 'api:users 仍可用').toBe(200)

      // 失败操作不审计；成功禁用/启用各写审计（target/details/ip）
      const en = await setComponent(admin(), ADMIN, 'api:audits', true)
      expect(en.status, `启用 api:audits：${describeResponse(en)}`).toBe(200)
      expect(en.body.components.find((c: any) => c.id === 'api:audits').enabled).toBe(true)
      const enSys = await setComponent(admin(), ADMIN, 'web:system', true)
      expect(enSys.status, `启用 web:system：${describeResponse(enSys)}`).toBe(200)
      expect((await admin().get('/api/system/audits')).status).toBe(200)
      const audits = await allAudits()
      for (const action of ['plugin.component.disable', 'plugin.component.enable']) {
        const row = audits.find((a: any) => a.action === action && a.target === ADMIN && a.details?.component === 'api:audits')
        expect(row, `应有 ${action} 审计（details.component=api:audits）`).toBeTruthy()
        expect(row.actor).toBe('admin')
        expect(row.details).toMatchObject({ component: 'api:audits' })
        expect(typeof row.ip === 'string' && row.ip.length > 0).toBe(true)
      }
      // 失败的只读禁用/未知组件不产生对应审计
      expect(audits.some((a: any) => a.action === 'plugin.component.disable' && a.target === PLUGINS)).toBe(false)
      expect(audits.some((a: any) => a.action === 'plugin.component.disable' && a.target === JOBS)).toBe(false)

      // Bearer 免 CSRF
      const bearerDis = await setComponent(admin().withBearer(), JOBS, 'api:transfer', false)
      expect(bearerDis.status, `Bearer 禁用 api:transfer：${describeResponse(bearerDis)}`).toBe(200)
      expect(bearerDis.body.components.find((c: any) => c.id === 'api:transfer').enabled).toBe(false)
      expect((await setComponent(admin().withBearer(), JOBS, 'api:transfer', true)).status).toBe(200)

      // 父插件停用 → 组件 API 409 plugin.disabled（先于组件查找）；启用父插件恢复
      expect((await admin().post('/api/plugins/disable', { name: ADMIN })).status).toBe(200)
      disabled = true
      const disParent = await setComponent(admin(), ADMIN, 'api:users', false)
      expectErr(disParent, 409, 'plugin.disabled', '父插件停用时组件开关')
      expect(disParent.body.error.details).toEqual({ name: ADMIN })
      const disParentUnknown = await setComponent(admin(), ADMIN, 'api:nope', false)
      expectErr(disParentUnknown, 409, 'plugin.disabled', '父插件停用时未知组件也先报 plugin.disabled')
      expect((await setComponent(admin(), ADMIN, 'api:users', true)).status).toBe(409)
      expect((await admin().post('/api/plugins/enable', { name: ADMIN })).status).toBe(200)
      disabled = false
      expect((await admin().get('/api/users')).status).toBe(200)
    } finally {
      if (disabled) {
        try {
          await admin().post('/api/plugins/enable', { name: ADMIN })
        } catch {
          /* ignore */
        }
      }
      for (const [name, component] of [[ADMIN, 'api:audits'], [ADMIN, 'web:system'], [JOBS, 'api:transfer']] as const) {
        try {
          await setComponent(admin(), name, component, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('API 路由组件门控：assets/jobs(api:jobs/api:transfer/api:webhooks)/runs/catalog/admin(api:users/api:audits) 停用即 404、互不影响、启用恢复；内核路由稳定', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const created = await admin().post('/api/jobs', { code: uniqueCode('ct-api'), name: 'components api fixture' })
    expect(created.status, describeResponse(created)).toBe(201)
    const jobCode = created.body.code
    // 发布一个 noop 作业供 runs/webhook 使用
    const draft = makeDraft({
      graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', title: 'noop', config: { message: 'x' } }], edges: [], hooks: [] },
    })
    expect((await admin().put(`/api/jobs/${jobCode}`, draft)).status).toBe(200)
    expect((await admin().post(`/api/jobs/${jobCode}/publish`, { message: 'fixture' })).status).toBe(200)
    const rotate = await admin().post(`/api/jobs/${jobCode}/webhook-token/rotate`, {})
    expect(rotate.status, describeResponse(rotate)).toBe(200)
    const webhookToken = rotate.body.webhookToken

    const disabled: [string, string][] = []
    const disable = async (name: string, component: string) => {
      const res = await setComponent(admin(), name, component, false)
      expect(res.status, `禁用 ${name} ${component}：${describeResponse(res)}`).toBe(200)
      disabled.push([name, component])
    }
    const enable = async (name: string, component: string) => {
      const res = await setComponent(admin(), name, component, true)
      expect(res.status, `启用 ${name} ${component}：${describeResponse(res)}`).toBe(200)
      const idx = disabled.findIndex(([n, c]) => n === name && c === component)
      if (idx >= 0) disabled.splice(idx, 1)
    }
    try {
      // api:jobs 仅 /api/jobs*：transfer/webhooks/runs/catalog 仍正常（需先停依赖它的 web:jobs 与 web:job-editor）
      await disable(JOBS, 'web:jobs')
      await disable(JOBS, 'web:job-editor')
      await disable(JOBS, 'api:jobs')
      for (const [method, path, body] of [
        ['GET', '/api/jobs', undefined],
        ['POST', '/api/jobs', { code: uniqueCode('n'), name: 'nope' }],
        ['GET', `/api/jobs/${jobCode}`, undefined],
        ['POST', `/api/jobs/${jobCode}/validate`, draft],
        ['GET', `/api/jobs/${jobCode}/revisions`, undefined],
        ['GET', `/api/jobs/${jobCode}/webhook-token`, undefined],
      ] as const) {
        expectErr(await admin().request(method as any, path, { body }), 404, 'not_found', `api:jobs 停用后 ${method} ${path}`)
      }
      expectErr(await viewer.client.get('/api/jobs'), 404, 'not_found', 'api:jobs 停用后 viewer GET jobs')
      // transfer 仍启用（无效 body 返回非 404 校验错误）
      const transferActive = await admin().post('/api/transfer/import/preview', {})
      expect(transferActive.status, `transfer 仍启用：${describeResponse(transferActive)}`).not.toBe(404)
      // webhooks 仍启用（有效 token 仍可触发）
      expect((await admin().post(`/webhook/${webhookToken}`, { a: 1 })).status, 'webhooks 仍启用').toBe(201)
      // runs/catalog/admin 仍启用
      expect((await admin().get('/api/runs')).status).toBe(200)
      expect((await admin().get('/api/nodetypes')).status).toBe(200)
      expect((await admin().get('/api/users')).status).toBe(200)
      // 恢复 jobs api:jobs → web:jobs（web:job-editor 暂保持停用，后续 assets/catalog 需先停它）
      await enable(JOBS, 'api:jobs')
      await enable(JOBS, 'web:jobs')
      expect((await viewer.client.get('/api/jobs')).status).toBe(200)

      // api:transfer 独立
      await disable(JOBS, 'api:transfer')
      expectErr(await admin().post('/api/transfer/import/preview', {}), 404, 'not_found', 'api:transfer 停用后 preview')
      expectErr(await admin().post('/api/transfer/import/apply', { definition: {} }), 404, 'not_found', 'api:transfer 停用后 apply')
      expect((await admin().get('/api/jobs')).status).toBe(200)
      expect((await admin().get('/api/runs')).status).toBe(200)
      await enable(JOBS, 'api:transfer')
      expect((await admin().post('/api/transfer/import/preview', {})).status).not.toBe(404)

      // api:webhooks 仅三路径；jobs API 仍正常
      await disable(JOBS, 'api:webhooks')
      for (const path of [`/webhook/${webhookToken}`, `/api/webhooks/${webhookToken}`, `/api/hooks/${webhookToken}`]) {
        expectErr(await admin().post(path, {}), 404, 'not_found', `api:webhooks 停用后 POST ${path}`)
      }
      expect((await admin().get('/api/jobs')).status).toBe(200)
      await enable(JOBS, 'api:webhooks')
      expect((await admin().post(`/webhook/${webhookToken}`, { ok: 1 })).status).toBe(201)

      // api:runs：/api/runs* 与 POST /api/jobs/:code/runs；jobs 仍正常（先停 web:runs/web:run-detail）
      await disable(RUNS, 'web:runs')
      await disable(RUNS, 'web:run-detail')
      await disable(RUNS, 'api:runs')
      expectErr(await admin().get('/api/runs'), 404, 'not_found', 'api:runs 停用后 GET runs')
      expectErr(await admin().post(`/api/jobs/${jobCode}/runs`, { mode: 'test', params: {} }), 404, 'not_found', 'api:runs 停用后 POST job runs')
      expect((await admin().get(`/api/jobs/${jobCode}`)).status).toBe(200)
      await enable(RUNS, 'api:runs')
      await enable(RUNS, 'web:runs')
      await enable(RUNS, 'web:run-detail')
      expect((await admin().get('/api/runs')).status).toBe(200)
      const testRun = await admin().post(`/api/jobs/${jobCode}/runs`, { mode: 'test', params: {} })
      expect(testRun.status, `api:runs 恢复后 POST job runs：${describeResponse(testRun)}`).toBe(201)

      // api:assets（task-104：先停依赖它的 web:files；web:job-editor 已停用）
      await disable(ASSETS, 'web:files')
      await disable(ASSETS, 'api:assets')
      expectErr(await admin().get('/api/assets/code'), 404, 'not_found', 'api:assets 停用后 GET assets/code')
      expectErr(await admin().put('/api/assets/code', { path: 'jobs/x.py', content: 'x', expectedSha256: null }), 404, 'not_found', 'api:assets 停用后 PUT assets/code')
      expect((await admin().get('/api/jobs')).status).toBe(200)
      await enable(ASSETS, 'api:assets')
      await enable(ASSETS, 'web:files')
      expect((await admin().get('/api/assets/code')).status).not.toBe(404)

      // api:catalog（先停 web:catalog；web:job-editor 仍停用）
      await disable(CATALOG, 'web:catalog')
      await disable(CATALOG, 'api:catalog')
      expectErr(await admin().get('/api/nodetypes'), 404, 'not_found', 'api:catalog 停用后 nodetypes')
      expectErr(await admin().get('/api/nodetypes/general.noop'), 404, 'not_found', 'api:catalog 停用后 nodetypes/:code')
      expectErr(await admin().get('/api/runtime-environments'), 404, 'not_found', 'api:catalog 停用后 runtime-environments')
      expect((await admin().get('/api/jobs')).status).toBe(200)
      await enable(CATALOG, 'api:catalog')
      await enable(CATALOG, 'web:catalog')
      await enable(JOBS, 'web:job-editor')
      expect((await admin().get('/api/nodetypes')).status).toBe(200)

      // admin api:users / api:audits 独立（先停 web:system）
      await disable(ADMIN, 'web:system')
      await disable(ADMIN, 'api:users')
      for (const [method, path, body] of [
        ['GET', '/api/users', undefined],
        ['POST', '/api/users', { username: uniqueCode('n'), displayName: 'x', password: 'Pass-123456!', role: 'viewer' }],
        ['PATCH', '/api/users/1', { displayName: 'x' }],
        ['DELETE', '/api/users/99999', undefined],
      ] as const) {
        expectErr(await admin().request(method as any, path, { body }), 404, 'not_found', `api:users 停用后 ${method} ${path}`)
      }
      expect((await admin().get('/api/system/audits')).status).toBe(200)
      await enable(ADMIN, 'api:users')
      expect((await admin().get('/api/users')).status).toBe(200)
      await disable(ADMIN, 'api:audits')
      expectErr(await admin().get('/api/system/audits'), 404, 'not_found', 'api:audits 停用后 audits')
      expect((await admin().get('/api/users')).status).toBe(200)
      await enable(ADMIN, 'api:audits')
      await enable(ADMIN, 'web:system')
      expect((await admin().get('/api/system/audits')).status).toBe(200)

      // 内核壳始终可用（components 停用期间亦同）
      expect((await admin().anonymous().get('/api/health')).status).toBe(200)
      expect((await admin().get('/api/auth/me')).status).toBe(200)
      expect((await admin().get('/api/plugins')).status).toBe(200)
      expect((await admin().get('/api/ext/ui')).status).toBe(200)
      expect((await admin().get('/api/system/info')).status).toBe(200)
      expect((await admin().get('/api/system/stats')).status).toBe(200)
    } finally {
      // 恢复顺序：先 API 组件，再 CLI/web/node（依赖目标先恢复）
      const priority = (component: string): number => (component.startsWith('api:') ? 0 : component.startsWith('cli:') ? 1 : 2)
      for (const [name, component] of [...disabled].sort((a, b) => priority(a[1]) - priority(b[1]))) {
        try {
          await setComponent(admin(), name, component, true)
        } catch {
          /* ignore */
        }
      }
    }
  }, 70_000)

  it('node 组件 + 外部 fixture 组件（web/api/cli）门控：general node:noop 停用后 nodetypes 隐藏/校验 node_type_unknown；扩展页面/ui、commands、ext api 独立隐藏与恢复；组件元数据推断完整', async () => {
    // 先安装通用扩展 fixture（web home/second、API 路由组、CLI 4 命令）
    fixture = buildExtensionFixture()
    const installed = await installExtensionFixture(admin(), fixture)
    expect([200, 201], `安装 extension fixture：${describeResponse(installed)}`).toContain(installed.status)
    const externalEntry = await pluginEntry(admin(), fixture.pluginName)
    expect(Object.keys(externalEntry).sort()).toEqual(PLUGIN_INFO_KEYS)
    expect(externalEntry.components, '外部 fixture components 推断/排序/标签').toEqual(FIXTURE_COMPONENTS)
    expect(externalEntry).toMatchObject({ builtin: false, canDisable: true, requires: [] })

    let toggled: [string, string][] = []
    const toggle = async (name: string, component: string, enabled: boolean) => {
      const res = await setComponent(admin(), name, component, enabled)
      expect(res.status, `${enabled ? '启用' : '禁用'} ${name} ${component}：${describeResponse(res)}`).toBe(200)
      if (!enabled) toggled.push([name, component])
      else toggled = toggled.filter(([n, c]) => !(n === name && c === component))
    }
    try {
      // node 组件 general.condition（未被本文件已发布修订引用，避免 general.noop 被前序用例的 published 修订占用保护）：
      // 禁用 → /api/nodetypes 不返回、/api/nodetypes/:code 404、validate node_type_unknown
      const draftJob = uniqueCode('ct-node')
      const create = await admin().post('/api/jobs', { code: draftJob, name: 'node component fixture' })
      expect(create.status).toBe(201)
      const nodeDraft = makeDraft({
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.condition', title: 'cond', config: { key: 'x', rules: [] } }], edges: [], hooks: [] },
      })
      expect((await admin().put(`/api/jobs/${draftJob}`, nodeDraft)).status).toBe(200)
      const validateBefore = await admin().post(`/api/jobs/${draftJob}/validate`, nodeDraft)
      expect(validateBefore.status, describeResponse(validateBefore)).toBe(200)
      expect(validateBefore.body.ok).toBe(true)
      const disNode = await setComponent(admin(), GENERAL, 'node:general.condition', false)
      expect(disNode.status, describeResponse(disNode)).toBe(200)
      expect(disNode.body.components.find((c: any) => c.id === 'node:general.condition').enabled).toBe(false)
      const nt = await admin().get('/api/nodetypes')
      expect(nt.status, describeResponse(nt)).toBe(200)
      expect(nt.body.items.some((i: any) => i.code === 'general.condition'), 'nodetypes 不返回禁用节点').toBe(false)
      expect(nt.body.items.some((i: any) => i.code === 'general.code'), '其他节点仍返回').toBe(true)
      expect((await admin().get('/api/nodetypes/general.condition')).status, '禁用节点详情 404').toBe(404)
      expect((await admin().get('/api/nodetypes/general.code')).status).toBe(200)
      const validateAfter = await admin().post(`/api/jobs/${draftJob}/validate`, nodeDraft)
      expect(validateAfter.status, describeResponse(validateAfter)).toBe(200)
      expect(validateAfter.body.ok).toBe(false)
      expect(validateAfter.body.issues.some((i: any) => i.level === 'error' && i.code === 'node_type_unknown'), `禁用节点 validate 应 node_type_unknown：${validateAfter.text}`).toBe(true)
      // 父插件仍 active，其他组件正常
      expect((await pluginEntry(admin(), GENERAL)).status).toBe('active')
      expect((await admin().get('/api/nodetypes/general.script')).status).toBe(200)
      await toggle(GENERAL, 'node:general.condition', true)
      expect((await admin().get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.condition')).toBe(true)
      expect((await admin().post(`/api/jobs/${draftJob}/validate`, nodeDraft)).body.ok).toBe(true)

      // 扩展页面 web:home 禁用 → /api/ext/ui 隐藏 home 保留 second；恢复
      await toggle(fixture.pluginName, 'web:home', false)
      const ui1 = await admin().get('/api/ext/ui')
      expect(ui1.status, describeResponse(ui1)).toBe(200)
      expect(ui1.body.items.map((p: any) => `${p.pluginId}:${p.id}`)).toEqual(['demo:second'])
      expect((await admin().get('/api/ext/api/demo/ping')).status, 'api 组件仍工作').toBe(200)
      await toggle(fixture.pluginName, 'web:second', false)
      expect((await admin().get('/api/ext/ui')).body.items).toEqual([])
      expect((await admin().get('/api/ext/api/demo/ping')).status).toBe(200)
      await toggle(fixture.pluginName, 'web:home', true)
      expect((await admin().get('/api/ext/ui')).body.items.map((p: any) => p.id)).toEqual(['home'])
      await toggle(fixture.pluginName, 'web:second', true)
      expect((await admin().get('/api/ext/ui')).body.items.map((p: any) => p.id).sort()).toEqual(['home', 'second'])

      // 扩展 CLI 命令 cli:echo 禁用 → /commands 隐藏、POST 404；noop 仍可用
      await toggle(fixture.pluginName, 'cli:echo', false)
      const cmds = await admin().get('/api/ext/commands')
      expect(cmds.status, describeResponse(cmds)).toBe(200)
      const names = cmds.body.items.filter((c: any) => c.pluginId === 'demo').map((c: any) => c.name).sort()
      expect(names).toEqual(['err', 'fail', 'noop'])
      expectErr(await admin().post('/api/ext/cli/demo/echo', { args: ['x'] }), 404, 'not_found', 'cli:echo 禁用后 CLI POST echo')
      expect((await admin().post('/api/ext/cli/demo/noop', {})).status, '其他 CLI 命令仍可用').toBe(204)
      await toggle(fixture.pluginName, 'cli:echo', true)
      expect((await admin().get('/api/ext/commands')).body.items.filter((c: any) => c.pluginId === 'demo').map((c: any) => c.name).sort()).toEqual(['echo', 'err', 'fail', 'noop'])
      expect((await admin().post('/api/ext/cli/demo/echo', { args: ['x'] })).status).toBe(200)

      // 扩展 API 组 api:ping 禁用 → /api/ext/api/demo/ping 404，/me 仍 200；恢复
      await toggle(fixture.pluginName, 'api:ping', false)
      expectErr(await admin().get('/api/ext/api/demo/ping'), 404, 'not_found', 'api:ping 禁用后 ext ping')
      expect((await admin().get('/api/ext/api/demo/me')).status, '其他 API 组仍可用').toBe(200)
      await toggle(fixture.pluginName, 'api:ping', true)
      expect((await admin().get('/api/ext/api/demo/ping')).status).toBe(200)
    } finally {
      for (const [name, component] of toggled) {
        try {
          await setComponent(admin(), name, component, true)
        } catch {
          /* ignore */
        }
      }
      if (fixture) {
        try {
          await admin().post('/api/plugins/disable', { name: fixture.pluginName })
        } catch {
          /* ignore */
        }
        try {
          await admin().post('/api/plugins/remove', { name: fixture.pluginName })
        } catch {
          /* ignore */
        }
        fixture.cleanup()
        fixture = undefined
      }
    }
  }, 70_000)

  it('持久化 + migration v3 + 父插件停用保留状态 + 只读组件忽略 + 旧库 v3 account providers 行兼容（node:sqlite 校验）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-component-v3-'))
    let inst: ServerInstance | undefined
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      // 按依赖顺序禁用组件：web:job-editor→web:jobs→api:jobs、node:general.noop、web:system→api:audits；web:plugins 只读拒绝
      for (const [name, component] of [
        [JOBS, 'web:job-editor'],
        [JOBS, 'web:jobs'],
        [JOBS, 'api:jobs'],
        [GENERAL, 'node:general.noop'],
        [ADMIN, 'web:system'],
        [ADMIN, 'api:audits'],
      ] as const) {
        const res = await setComponent(ac, name, component, false)
        expect(res.status, `禁用 ${name} ${component}：${describeResponse(res)}`).toBe(200)
      }
      expectErr(await setComponent(ac, PLUGINS, 'web:plugins', false), 409, 'plugin.component_readonly', 'web:plugins 只读')
      // 立即门控
      expect((await ac.get('/api/jobs')).status).toBe(404)
      expect((await ac.get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.noop')).toBe(false)
      expect((await ac.get('/api/system/audits')).status).toBe(404)
      expect((await ac.get('/api/users')).status).toBe(200)
      expect((await ac.get('/api/jobs')).status).toBe(404)

      // 父插件停用：admin 停用（不改变组件状态，组件 API 409 plugin.disabled）→ 再启用组件状态保留
      expect((await ac.post('/api/plugins/disable', { name: ADMIN })).status).toBe(200)
      const adminDisabledEntry = await pluginEntry(ac, ADMIN)
      expect(adminDisabledEntry).toMatchObject({ enabled: false, status: 'disabled' })
      expect(adminDisabledEntry.components.find((c: any) => c.id === 'web:system').enabled).toBe(false)
      expect(adminDisabledEntry.components.find((c: any) => c.id === 'api:audits').enabled).toBe(false)
      expectErr(await setComponent(ac, ADMIN, 'web:system', true), 409, 'plugin.disabled', 'admin 停用时组件 API')
      expect((await ac.post('/api/plugins/enable', { name: ADMIN })).status).toBe(200)
      const adminReenabled = await pluginEntry(ac, ADMIN)
      expect(adminReenabled.components.find((c: any) => c.id === 'web:system').enabled, '父插件启用后 web:system 仍禁用').toBe(false)
      expect(adminReenabled.components.find((c: any) => c.id === 'api:audits').enabled).toBe(false)
      expect((await ac.get('/api/system/audits')).status).toBe(404)
      // 启用 admin 只读回 api:audits 后恢复 audits
      expect((await setComponent(ac, ADMIN, 'api:audits', true)).status).toBe(200)
      expect((await ac.get('/api/system/audits')).status).toBe(200)

      // jobs 父插件停用链（scheduler→runs→jobs），保留 api:jobs/web:jobs 组件 disabled 状态；重启前验证
      for (const name of [SCHEDULER, RUNS, JOBS]) {
        expect((await ac.post('/api/plugins/disable', { name })).status, `停用 ${name}`).toBe(200)
      }
      expectErr(await setComponent(ac, JOBS, 'api:jobs', true), 409, 'plugin.disabled', 'jobs 停用时组件 API')
      const jobsDisabledEntry = await pluginEntry(ac, JOBS)
      expect(jobsDisabledEntry).toMatchObject({ enabled: false, status: 'disabled' })
      expect(jobsDisabledEntry.components.find((c: any) => c.id === 'api:jobs').enabled).toBe(false)
      expect(jobsDisabledEntry.components.find((c: any) => c.id === 'web:job-editor').enabled).toBe(false)
      expect(jobsDisabledEntry.components.find((c: any) => c.id === 'web:jobs').enabled).toBe(false)

      await inst.stop()
      inst = undefined
      // DB 检查 v3 migration/state 表/无内置 plugin rows/web:plugins 无状态行
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const migrations = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as any[]
          expect(migrations.map((m: any) => Number(m.version))).toEqual([1, 2, 3])
          expect(String(migrations[2].name)).toBe('plugin component state')
          const cols = (db.prepare("PRAGMA table_info('plugin_component_state')").all() as any[]).map((c: any) => String(c.name))
          expect(cols.sort()).toEqual(['component_id', 'enabled', 'plugin_name', 'updated_at'])
          const rows = db.prepare('SELECT plugin_name, component_id, enabled FROM plugin_component_state').all() as any[]
          const state = new Map(rows.map((r: any) => [`${r.plugin_name}|${r.component_id}`, Number(r.enabled)]))
          for (const [name, component] of [[JOBS, 'web:job-editor'], [JOBS, 'web:jobs'], [JOBS, 'api:jobs'], [GENERAL, 'node:general.noop'], [ADMIN, 'web:system']] as const) {
            expect(state.get(`${name}|${component}`), `${name}|${component}=0`).toBe(0)
          }
          expect(state.has(`${PLUGINS}|web:plugins`), '只读组件不得写状态行').toBe(false)
          expect(state.get(`${ADMIN}|api:audits`), '重新启用 api:audits 后无禁用行或=1').not.toBe(0)
          const pluginNames = (db.prepare('SELECT name FROM plugins').all() as any[]).map((r: any) => String(r.name))
          expect(pluginNames.filter((n) => n.startsWith('@epscheduler/'))).toEqual([])
          const versions = (db.prepare('SELECT name FROM plugin_versions').all() as any[]).map((r: any) => String(r.name))
          expect(versions.filter((n) => n.startsWith('@epscheduler/'))).toEqual([])
        } finally {
          db.close()
        }
      }

      // 重启：组件状态/父插件状态恢复
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const items = (await ac.get('/api/plugins')).body.items
      const jobsAfterRestart = items.find((p: any) => p.name === JOBS)
      expect(jobsAfterRestart).toMatchObject({ enabled: false, status: 'disabled' })
      // 父插件停用且重启：静态 web 组件仍列且保留禁用态；API 组件由 host route 推断，需同进程激活/启用父插件后才重新出现
      expect(jobsAfterRestart.components.find((c: any) => c.id === 'web:jobs').enabled).toBe(false)
      expect(jobsAfterRestart.components.find((c: any) => c.id === 'web:job-editor').enabled).toBe(false)
      expect(jobsAfterRestart.components.find((c: any) => c.id === 'api:jobs'), '重启后 disabled 外部/内置 API 组件元数据不缓存').toBeUndefined()
      expect(items.find((p: any) => p.name === ADMIN)).toMatchObject({ enabled: true, status: 'active' })
      expect(items.find((p: any) => p.name === ADMIN).components.find((c: any) => c.id === 'web:system').enabled).toBe(false)
      expect(items.find((p: any) => p.name === GENERAL).components.find((c: any) => c.id === 'node:general.noop').enabled).toBe(false)
      expect(items.find((p: any) => p.name === PLUGINS).components.find((c: any) => c.id === 'web:plugins').enabled).toBe(true)
      expect((await ac.get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.noop'), '重启后 node 禁用仍生效').toBe(false)
      expect((await ac.get('/api/jobs')).status).toBe(404)
      // 重启后启用 jobs（requires nodes+assets，均 active）：组件 API 元数据随激活恢复且保留禁用状态
      expect((await ac.post('/api/plugins/enable', { name: JOBS })).status, 'assets/nodes active 可直接启用 jobs').toBe(200)
      const jobsActive = await pluginEntry(ac, JOBS)
      expect(jobsActive.components.find((c: any) => c.id === 'api:jobs').enabled, '重新激活后 api:jobs 持久化 disabled 状态恢复').toBe(false)
      expect(jobsActive.components.find((c: any) => c.id === 'web:jobs').enabled).toBe(false)
      expect(jobsActive.components.find((c: any) => c.id === 'web:job-editor').enabled).toBe(false)
      expect((await ac.get('/api/jobs')).status, 'jobs 父插件启用后 api:jobs 组件仍禁用').toBe(404)
      expect((await setComponent(ac, JOBS, 'api:jobs', true)).status, '重新启用 api:jobs').toBe(200)
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await ac.post('/api/plugins/enable', { name: RUNS })).status).toBe(200)
      expect((await ac.post('/api/plugins/enable', { name: SCHEDULER })).status).toBe(200)
      expect((await setComponent(ac, GENERAL, 'node:general.noop', true)).status).toBe(200)
      expect((await ac.get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.noop')).toBe(true)
      await inst.stop()
      inst = undefined

      // 模拟旧库 v3 'account providers' 行 + 旧表：重启迁移应 relabel/重建 plugin_component_state，保留旧表/数据
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          db.exec('DROP TABLE plugin_component_state')
          db.exec("UPDATE schema_migrations SET name = 'account providers' WHERE version = 3")
          db.exec('CREATE TABLE account_providers (id TEXT PRIMARY KEY, title TEXT)')
          db.exec("INSERT INTO account_providers (id, title) VALUES ('legacy-provider', 'Legacy provider')")
        } finally {
          db.close()
        }
      }
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const migrations = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as any[]
          expect(migrations.map((m: any) => Number(m.version))).toEqual([1, 2, 3])
          expect(String(migrations[2].name)).toBe('plugin component state')
          const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as any[]).map((r: any) => String(r.name))
          expect(tables).toContain('plugin_component_state')
          expect(tables).toContain('account_providers')
          const legacy = db.prepare('SELECT id, title FROM account_providers').all() as any[]
          expect(legacy.map((r: any) => ({ id: String(r.id), title: String(r.title) }))).toEqual([{ id: 'legacy-provider', title: 'Legacy provider' }])
        } finally {
          db.close()
        }
      }
      // 旧库无组件状态 → 默认全部启用；数据/路由正常
      const entriesAfter = (await ac.get('/api/plugins')).body.items
      for (const entry of entriesAfter.filter((p: any) => p.builtin)) {
        expect(entry.components.every((c: any) => c.enabled === true), `${entry.name} 默认组件启用`).toBe(true)
      }
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await ac.get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.noop')).toBe(true)
      expect((await ac.get('/api/users')).status).toBe(200)
      expect((await ac.get('/api/system/audits')).status).toBe(200)
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 70_000)
})
