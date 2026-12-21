/**
 * task-79/82 独立黑盒契约：插件设置贡献（registerSettings / GET /api/ext/settings）与 PluginInfo 字段回归。
 * - task-85 已移除 PluginInfo.group（17 外层字段，无 group）；设置贡献/API 保持不变；
 * - GET /api/ext/settings：匿名 401、登录角色 200；仅 active 插件、同 owner 页面解析、页面后注册自动可见、同页多 section 均列出、
 *   页面 web 组件（web:<pageId> 或显式 page.component）禁用隐藏/恢复；排序 order asc → pluginDisplayName → pluginName → id；
 *   精确 12 字段（description 默认 ''、order 默认 100、url/path/label 取页面）；settings 不进入 components；
 * - registerSettings 校验（422 plugin.extension_invalid）/重复 id（409 plugin.extension_conflict）/disposer 幂等/插件停用启用恢复；
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { BUILTIN_SPECS, PLUGIN_INFO_KEYS } from '../helpers/builtin-plugins.ts'
import { buildExtensionFixture, installExtensionFixture } from '../helpers/extension-fixtures.ts'
import { buildRelease, type BuiltRelease } from '../helpers/plugin-fixtures.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const SETTINGS_KEYS = [
  'description', 'id', 'order', 'pageId', 'path', 'pluginDisplayName', 'pluginId', 'pluginName', 'pluginVersion', 'title', 'url', 'label',
].sort()
const SETTINGS_PLUGIN = '@fixture/plugin-settings'
const PAGE_HTML = {
  'web/index.html': '<html><body>settings-home</body></html>',
  'web/explicit.html': '<html><body>settings-explicit</body></html>',
  'web/late.html': '<html><body>settings-late</body></html>',
}

const SETTINGS_ENTRY = `
const PLUGIN_NAME = ${JSON.stringify(SETTINGS_PLUGIN)}
export default {
  name: PLUGIN_NAME,
  inject: ['extensions'],
  apply(ctx, config) {
    const ex = ctx.extensions
    const owner = config && config.epsPlugin
    if (!owner) throw new Error('epsPlugin config is required')
    const captured = []
    const attempt = (name, fn) => {
      try { fn(); captured.push({ name, ok: true }) }
      catch (e) { captured.push({ name, ok: false, code: e && e.code ? e.code : null, message: e && e.message ? e.message : String(e) }) }
    }
    ctx.effect(() => ex.registerWebPage(owner, { id: 'home', label: '账号主页面', title: '主页面标题', entry: 'index.html' }))
    ctx.effect(() => ex.registerWebPage(owner, { id: 'explicit', label: '显式组件页', title: '显式标题', entry: 'explicit.html', component: 'api:settings' }))
    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/settings/probe', capability: 'read', handler: () => ({ captured }) }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'main', title: ' 主设置 ', description: ' 主设置描述 ', order: 20, pageId: 'home' }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'alias', title: '同页别名', order: 20, pageId: 'home' }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'first', title: '最先设置', order: -5, pageId: 'home' }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'default-order', title: '默认排序', pageId: 'home' }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'late', title: '后置页面设置', order: 10, pageId: 'late' }))
    ctx.effect(() => ex.registerSettings(owner, { id: 'explicit', title: '显式组件设置', order: 15, pageId: 'explicit' }))
    let disposeTemp = ex.registerSettings(owner, { id: 'temp', title: '临时设置', order: 30, pageId: 'home' })
    let lateDisposer = null
    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/settings/add-late', capability: 'read', handler: () => {
      if (!lateDisposer) lateDisposer = ex.registerWebPage(owner, { id: 'late', label: '后置页面', title: '后置页标题', entry: 'late.html' })
      return { ok: true }
    } }))
    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/settings/dispose-temp', capability: 'read', handler: () => {
      disposeTemp(); disposeTemp = () => {}; return { ok: true }
    } }))
    attempt('bad-id', () => ex.registerSettings(owner, { id: 'Bad Id', title: 'x', pageId: 'home' }))
    attempt('bad-title', () => ex.registerSettings(owner, { id: 'empty-title', title: '   ', pageId: 'home' }))
    attempt('bad-desc', () => ex.registerSettings(owner, { id: 'bad-desc', title: 'x', description: 5, pageId: 'home' }))
    attempt('bad-order-string', () => ex.registerSettings(owner, { id: 'bad-order', title: 'x', order: 'fast', pageId: 'home' }))
    attempt('bad-order-nan', () => ex.registerSettings(owner, { id: 'bad-order-nan', title: 'x', order: NaN, pageId: 'home' }))
    attempt('bad-order-inf', () => ex.registerSettings(owner, { id: 'bad-order-inf', title: 'x', order: Infinity, pageId: 'home' }))
    attempt('bad-page', () => ex.registerSettings(owner, { id: 'bad-page', title: 'x', pageId: 'Bad Page' }))
    attempt('duplicate', () => ex.registerSettings(owner, { id: 'main', title: '重复', pageId: 'home' }))
    attempt('bad-owner-mismatch', () => ex.registerSettings({ ...owner, version: '9.9.9' }, { id: 'x', title: 'x', pageId: 'home' }))
    attempt('bad-owner-missing', () => ex.registerSettings(undefined, { id: 'x', title: 'x', pageId: 'home' }))
  },
}
`

function buildSettingsRelease(): BuiltRelease {
  return buildRelease([
    {
      name: SETTINGS_PLUGIN,
      version: '1.0.0',
      displayName: '设置夹具插件',
      description: 'settings contribution fixture',
      nodes: [],
      entrySource: SETTINGS_ENTRY,
      extraFiles: PAGE_HTML,
    },
  ], { release: 'fixture.settings.1' })
}

async function installRelease(client: ApiClient, release: BuiltRelease, pkg: string) {
  const resolved = await client.post('/api/plugins/resolve-bundle', { path: release.dir })
  expect(resolved.status, `resolve：${describeResponse(resolved)}`).toBe(200)
  const cand = resolved.body.plugins.find((p: any) => p.name === pkg)
  expect(cand).toBeTruthy()
  return client.post('/api/plugins/install-bundle', {
    path: release.dir, package: pkg, confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
  })
}

async function settings(client: ApiClient): Promise<any[]> {
  const res = await client.get('/api/ext/settings')
  expect(res.status, `GET settings：${describeResponse(res)}`).toBe(200)
  expect(Object.keys(res.body)).toEqual(['items'])
  return res.body.items
}

function expectSettingKeys(item: any): void {
  expect(Object.keys(item).sort(), 'settings 项 12 键').toEqual(SETTINGS_KEYS)
  expect(typeof item.pluginId).toBe('string')
  expect(typeof item.pluginName).toBe('string')
  expect(typeof item.pluginVersion).toBe('string')
  expect(typeof item.pluginDisplayName).toBe('string')
  expect(typeof item.id).toBe('string')
  expect(typeof item.title).toBe('string')
  expect(typeof item.description).toBe('string')
  expect(typeof item.order).toBe('number')
  expect(typeof item.pageId).toBe('string')
  expect(typeof item.url).toBe('string')
  expect(typeof item.path).toBe('string')
  expect(typeof item.label).toBe('string')
}

describe('PluginInfo 字段（无 group）与插件设置贡献（/api/ext/settings）', () => {
  it('PluginInfo 字段回归：group 已移除（17 键、无 group 键）；9 内置与外部通用 fixture 均 17 键；匿名 401/viewer 200', async () => {
    const res = await admin().get('/api/plugins')
    expect(res.status, describeResponse(res)).toBe(200)
    const items = res.body.items
    expect(items.slice(0, 9).map((p: any) => p.name)).toEqual(BUILTIN_SPECS.map((s) => s.name))
    expect(PLUGIN_INFO_KEYS).toHaveLength(17)
    expect(PLUGIN_INFO_KEYS).not.toContain('group')
    for (const spec of BUILTIN_SPECS) {
      const entry = items.find((p: any) => p.name === spec.name)
      expect(entry, `${spec.name} 存在`).toBeTruthy()
      expect(Object.keys(entry).sort(), `${spec.name} 17 键且无 group`).toEqual(PLUGIN_INFO_KEYS)
      expect('group' in entry, `${spec.name} 不应有 group 字段`).toBe(false)
    }
    // 匿名 401；viewer 200 且字段无 group
    expect((await admin().anonymous().get('/api/plugins')).status).toBe(401)
    const viewer = await createAccount(admin(), 'viewer')
    const viewerRes = await viewer.client.get('/api/plugins')
    expect(viewerRes.status).toBe(200)
    const viewerJobs = viewerRes.body.items.find((p: any) => p.name === '@epscheduler/plugin-jobs')
    expect(viewerJobs.builtin).toBe(true)
    expect('group' in viewerJobs).toBe(false)
    // 外部通用 fixture 同样 17 键、无 group
    const fixture = buildExtensionFixture({ release: 'fixture.settings.group.1' })
    try {
      const installed = await installExtensionFixture(admin(), fixture)
      expect([200, 201], describeResponse(installed)).toContain(installed.status)
      const entries = (await admin().get('/api/plugins')).body.items
      const ext = entries.find((p: any) => p.name === fixture.pluginName)
      expect(Object.keys(ext).sort()).toEqual(PLUGIN_INFO_KEYS)
      expect('group' in ext, '外部插件也不应有 group 字段').toBe(false)
      expect(ext.builtin).toBe(false)
    } finally {
      await admin().post('/api/plugins/disable', { name: fixture.pluginName })
      await admin().post('/api/plugins/remove', { name: fixture.pluginName })
      fixture.cleanup()
    }
  })

  it('GET /api/ext/settings 黑盒：匿名 401、四角色 200/初始空；安装自定义设置插件（12 键/排序/trim/默认 order100/description 默认空/同页多 section/url/path/label 取页面）；页面后注册自动可见；校验/重复/owner 错误；disposer 幂等；页面组件 web:home 与显式 api:settings 门控；插件停用/启用/卸载', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const operator = await createAccount(admin(), 'operator')
    const editor = await createAccount(admin(), 'editor')
    // 初始空 & 鉴权
    expect((await admin().anonymous().get('/api/ext/settings')).status).toBe(401)
    for (const [role, client] of [['admin', admin()], ['viewer', viewer.client], ['operator', operator.client], ['editor', editor.client]] as const) {
      const res = await client.get('/api/ext/settings')
      expect(res.status, `${role} GET settings：${describeResponse(res)}`).toBe(200)
      expect(res.body, `${role} 初始空 items`).toEqual({ items: [] })
    }

    const release = buildSettingsRelease()
    let installed = false
    try {
      const install = await installRelease(admin(), release, SETTINGS_PLUGIN)
      expect([200, 201], describeResponse(install)).toContain(install.status)
      installed = true
      const entry = (await admin().get('/api/plugins')).body.items.find((p: any) => p.name === SETTINGS_PLUGIN)
      expect(Object.keys(entry).sort()).toEqual(PLUGIN_INFO_KEYS)
      expect(entry).toMatchObject({ builtin: false, enabled: true, status: 'active' })
      expect('group' in entry).toBe(false)
      // settings 不新增组件 type/不进入 components（仅 web:home + api:settings）
      expect(entry.components.map((c: any) => c.id).sort()).toEqual(['api:settings', 'web:home'])
      expect(entry.components.some((c: any) => c.type === 'settings')).toBe(false)

      // 四角色 200 且内容一致；预先验证排序/字段
      for (const [role, client] of [['viewer', viewer.client], ['operator', operator.client], ['editor', editor.client]] as const) {
        const items = await settings(client)
        expect(items.length, `${role} 可见 ${items.length} 个 settings`).toBe(6)
      }
      let items = await settings(admin())
      expect(items.map((i: any) => i.id)).toEqual(['first', 'explicit', 'alias', 'main', 'temp', 'default-order'])
      for (const item of items) expectSettingKeys(item)
      expect(items[0], 'first 字段完整').toEqual({
        pluginId: 'settings',
        pluginName: SETTINGS_PLUGIN,
        pluginVersion: '1.0.0',
        pluginDisplayName: '设置夹具插件',
        id: 'first',
        title: '最先设置',
        description: '',
        order: -5,
        pageId: 'home',
        url: '/api/ext/assets/settings/index.html?v=1.0.0',
        path: '/ext/settings/home',
        label: '账号主页面',
      })
      const alias = items.find((i: any) => i.id === 'alias')
      const main = items.find((i: any) => i.id === 'main')
      const temp = items.find((i: any) => i.id === 'temp')
      const defaultOrder = items.find((i: any) => i.id === 'default-order')
      const explicitItem = items.find((i: any) => i.id === 'explicit')
      // trim title/description + description 缺省 '' + order 缺省 100
      expect(main).toMatchObject({ title: '主设置', description: '主设置描述', order: 20, pageId: 'home', url: '/api/ext/assets/settings/index.html?v=1.0.0', path: '/ext/settings/home', label: '账号主页面' })
      expect(alias).toMatchObject({ title: '同页别名', description: '', order: 20, pageId: 'home' })
      expect(temp).toMatchObject({ order: 30, description: '' })
      expect(defaultOrder).toMatchObject({ order: 100, description: '' })
      expect(alias.url, '同页多 section 均列出且 url/path/label 相同').toBe(main.url)
      expect(alias.path).toBe(main.path)
      expect(alias.label).toBe(main.label)
      expect(explicitItem).toMatchObject({ order: 15, pageId: 'explicit', url: '/api/ext/assets/settings/explicit.html?v=1.0.0', path: '/ext/settings/explicit', label: '显式组件页', title: '显式组件设置' })
      expect(items.some((i: any) => i.id === 'late'), '页面未注册时 late section 不返回').toBe(false)
      // /api/ext/ui 保持原字段且仍列 home/explicit 页面
      const ui = (await admin().get('/api/ext/ui')).body
      expect(ui.items.map((p: any) => p.id).sort()).toEqual(['explicit', 'home'])
      expect(ui.items.find((p: any) => p.id === 'home')).toMatchObject({ url: '/api/ext/assets/settings/index.html?v=1.0.0', path: '/ext/settings/home', label: '账号主页面' })

      // 校验/重复/owner 错误（插件内部尝试通过 probe route 暴露）
      const probe = await admin().get('/api/ext/api/settings/settings/probe')
      expect(probe.status, `probe：${describeResponse(probe)}`).toBe(200)
      const captured = probe.body.captured as any[]
      const byName = Object.fromEntries(captured.map((c) => [c.name, c]))
      for (const name of ['bad-id', 'bad-title', 'bad-desc', 'bad-order-string', 'bad-order-nan', 'bad-order-inf', 'bad-page', 'bad-owner-mismatch', 'bad-owner-missing']) {
        expect(byName[name], `${name} captured`).toBeTruthy()
        expect(byName[name].ok, `${name} 应注册失败`).toBe(false)
        expect(byName[name].code, `${name} 错误码`).toBe('plugin.extension_invalid')
      }
      expect(byName['bad-id'].message).toContain('Settings id must match')
      expect(byName['bad-title'].message).toBe('Settings title must be a non-empty string')
      expect(byName['bad-desc'].message).toBe('Settings description must be a string when provided')
      expect(byName['bad-order-string'].message).toBe('Settings order must be a finite number when provided')
      expect(byName['bad-order-nan'].message).toBe('Settings order must be a finite number when provided')
      expect(byName['bad-order-inf'].message).toBe('Settings order must be a finite number when provided')
      expect(byName['bad-page'].message).toContain('Settings pageId must match')
      expect(byName['bad-owner-mismatch'].message).toContain('does not match the active owner')
      expect(byName['bad-owner-missing'].message).toContain('Plugin runtime info is required')
      expect(byName['duplicate']).toMatchObject({ ok: false, code: 'plugin.extension_conflict', message: `Settings id "main" is already registered by plugin "${SETTINGS_PLUGIN}"` })
      // 失败/重复未污染列表
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'explicit', 'alias', 'main', 'temp', 'default-order'])

      // 页面后注册：加入 late 页面后 section 自动可见（order 10 → first 后、explicit 前）
      const addLate = await admin().get('/api/ext/api/settings/settings/add-late')
      expect(addLate.status, `add-late：${describeResponse(addLate)}`).toBe(200)
      items = await settings(admin())
      expect(items.map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'temp', 'default-order'])
      expect(items.find((i: any) => i.id === 'late')).toMatchObject({
        title: '后置页面设置', order: 10, pageId: 'late',
        url: '/api/ext/assets/settings/late.html?v=1.0.0', path: '/ext/settings/late', label: '后置页面',
      })

      // disposer 幂等：temp 消失一次后重复调用无副作用，其余保留
      expect((await admin().get('/api/ext/api/settings/settings/dispose-temp')).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'default-order'])
      expect((await admin().get('/api/ext/api/settings/settings/dispose-temp')).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'default-order'])

      // web:home 组件禁用 → 引用 home 的 sections 隐藏（first/alias/main/default-order），late/explicit 仍在；恢复
      const disHome = await admin().post('/api/plugins/components/disable', { name: SETTINGS_PLUGIN, component: 'web:home' })
      expect(disHome.status, `禁用 web:home：${describeResponse(disHome)}`).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['late', 'explicit'])
      expect((await admin().get('/api/ext/ui')).body.items.map((p: any) => p.id).sort()).toEqual(['explicit', 'late'])
      expect((await admin().post('/api/plugins/components/enable', { name: SETTINGS_PLUGIN, component: 'web:home' })).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'default-order'])

      // 显式 page.component=api:settings 禁用 → explicit section 隐藏、home/late 仍在；probe 路由随组件 404；恢复
      const disExplicit = await admin().post('/api/plugins/components/disable', { name: SETTINGS_PLUGIN, component: 'api:settings' })
      expect(disExplicit.status, `禁用 api:settings：${describeResponse(disExplicit)}`).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'alias', 'main', 'default-order'])
      expect((await admin().get('/api/ext/ui')).body.items.map((p: any) => p.id).sort()).toEqual(['home', 'late'])
      expect((await admin().get('/api/ext/api/settings/settings/probe')).status).toBe(404)
      expect((await admin().post('/api/plugins/components/enable', { name: SETTINGS_PLUGIN, component: 'api:settings' })).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'default-order'])
      expect((await admin().get('/api/ext/api/settings/settings/probe')).status).toBe(200)

      // 插件停用 → 全部 settings/页面隐藏；启用恢复（重新 apply 后 temp 重新出现；late 页面需重新注册）
      expect((await admin().post('/api/plugins/disable', { name: SETTINGS_PLUGIN })).status).toBe(200)
      expect(await settings(admin())).toEqual([])
      expect((await admin().get('/api/ext/ui')).body.items).toEqual([])
      expect((await admin().post('/api/plugins/enable', { name: SETTINGS_PLUGIN })).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id), '重新启用恢复基础 sections（temp 重新注册、late 页面未重注册）').toEqual(['first', 'explicit', 'alias', 'main', 'temp', 'default-order'])
      expect((await admin().get('/api/ext/api/settings/settings/add-late')).status).toBe(200)
      expect((await settings(admin())).map((i: any) => i.id)).toEqual(['first', 'late', 'explicit', 'alias', 'main', 'temp', 'default-order'])

      // 卸载清理 → settings 空
      expect((await admin().post('/api/plugins/disable', { name: SETTINGS_PLUGIN })).status).toBe(200)
      expect((await admin().post('/api/plugins/remove', { name: SETTINGS_PLUGIN })).status).toBe(204)
      installed = false
      expect(await settings(admin())).toEqual([])
      expect((await admin().get('/api/ext/ui')).body.items).toEqual([])
    } finally {
      if (installed) {
        try { await admin().post('/api/plugins/disable', { name: SETTINGS_PLUGIN }) } catch { /* ignore */ }
        try { await admin().post('/api/plugins/remove', { name: SETTINGS_PLUGIN }) } catch { /* ignore */ }
      }
      rmSync(release.dir, { recursive: true, force: true })
    }
  }, 60_000)
})
