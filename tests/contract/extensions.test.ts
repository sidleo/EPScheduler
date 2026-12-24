/**
 * 插件 v2 通用扩展运行时黑盒契约（task-56）：
 * - core 账号功能已移除（/api/accounts* 404 not_found；账号 UI/API/provider 不复存在）
 * - 通用 extension fixture 插件：Web 页面/静态资源、HTTP API 路由与能力/CSRF/隔离、CLI 命令、停用/卸载/重启清理
 * - 实测接口契约以 core-dev packages/sdk/src/extensions.ts 为准
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import {
  buildExtensionFixture,
  installExtensionFixture,
  type ExtensionFixture,
} from '../helpers/extension-fixtures.ts'
import { REPO_ROOT, startInstance, type ServerInstance } from '../helpers/harness.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const main = useIsolatedServer()
const admin = () => adminOf(main)

let fixture: ExtensionFixture
let viewer: TestAccount
let operator: TestAccount
let editor: TestAccount

beforeAll(async () => {
  fixture = buildExtensionFixture()
  expect(fixture.pluginId).toBe('demo')
  const installed = await installExtensionFixture(admin(), fixture)
  expect([200, 201], `安装扩展 fixture：${describeResponse(installed)}`).toContain(installed.status)
  expect(installed.body.status).toBe('active')
  viewer = await createAccount(admin(), 'viewer')
  operator = await createAccount(admin(), 'operator')
  editor = await createAccount(admin(), 'editor')
}, 45_000)

afterAll(() => {
  fixture?.cleanup()
})

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

function expectStatusAndType(res: ApiResponse, status: number, mime: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(res.headers.get('content-type'), `${label} content-type`).toBe(mime)
  expect(res.headers.get('x-content-type-options'), `${label} nosniff`).toBe('nosniff')
  const cc = res.headers.get('cache-control') ?? ''
  expect(cc, `${label} cache-control`).toContain('no-cache')
}

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(REPO_ROOT, 'apps/cli/bin/eps.js')
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [bin, ...args],
      { env: { ...process.env, ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (err: any, stdout, stderr) => {
        resolvePromise({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      },
    )
  })
}

describe('扩展运行时 · 无插件实例与 core 账号移除', () => {
  it('无插件：/api/ext/ui 与 /commands 为空；assets/api/cli 不可用；/api/accounts* 全部 404 not_found；账号表/迁移不暴露', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-ext-none-'))
    let inst: ServerInstance | undefined
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      const ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const anon = ac.anonymous()
      const v = await createAccount(ac, 'viewer')

      // 无插件：扩展列表为空（登录可读；匿名 401）
      expectErr(await anon.get('/api/ext/ui'), 401, 'unauthenticated', '匿名 GET /api/ext/ui')
      const ui = await ac.get('/api/ext/ui')
      expect(ui.status, describeResponse(ui)).toBe(200)
      expect(ui.body).toEqual({ items: [] })
      expect((await v.client.get('/api/ext/ui')).status).toBe(200)

      expectErr(await anon.get('/api/ext/commands'), 401, 'unauthenticated', '匿名 GET /api/ext/commands')
      const cmds = await ac.get('/api/ext/commands')
      expect(cmds.status, describeResponse(cmds)).toBe(200)
      expect(cmds.body).toEqual({ items: [] })

      // 未注册插件/资源不可用（先认证 → 匿名 401；登录后 404 not_found）
      expectErr(await anon.get('/api/ext/assets/demo/index.html'), 401, 'unauthenticated', '匿名 GET ext assets')
      expectErr(await ac.get('/api/ext/assets/demo/index.html'), 404, 'not_found', '无插件 ext assets')
      expectErr(await anon.get('/api/ext/api/demo/ping'), 401, 'unauthenticated', '匿名 GET ext api')
      expectErr(await ac.get('/api/ext/api/demo/ping'), 404, 'not_found', '无插件 ext api GET')
      expectErr(await ac.post('/api/ext/api/demo/echo', { a: 1 }), 404, 'not_found', '无插件 ext api POST')
      expectErr(await anon.post('/api/ext/cli/demo/echo', { args: [] }), 401, 'unauthenticated', '匿名 POST ext cli')
      expectErr(await ac.post('/api/ext/cli/demo/echo', { args: [] }), 404, 'not_found', '无插件 ext cli POST')

      // core 账号 API 全移除：GET/POST/PUT/DELETE/providers 都是 404 not_found（不再有 401/405/provider 语义）
      for (const [method, path] of [
        ['GET', '/api/accounts'],
        ['POST', '/api/accounts'],
        ['PUT', '/api/accounts/acct_000000000000000000000000'],
        ['DELETE', '/api/accounts/acct_000000000000000000000000'],
        ['GET', '/api/accounts/providers'],
        ['GET', '/api/accounts?provider=example'],
      ] as const) {
        const res = await ac.request(method, path, { body: method === 'POST' ? { name: 'n', username: 'u', password: 'p' } : undefined })
        expectErr(res, 404, 'not_found', `${method} ${path}（账号 API 已移除）`)
        const anonRes = await anon.request(method, path, { body: method === 'POST' ? { name: 'n', username: 'u', password: 'p' } : undefined })
        expect(anonRes.status, `匿名 ${method} ${path} 也应是 404（路由不存在）`).toBe(404)
      }
      // system 信息/stats 不含 accounts
      const info = await ac.get('/api/system/info')
      expect(info.status, describeResponse(info)).toBe(200)
      expect('accounts' in info.body).toBe(false)
      const stats = await ac.get('/api/system/stats')
      expect(stats.status, describeResponse(stats)).toBe(200)
      expect('accounts' in stats.body).toBe(false)
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 40_000)
})

describe('扩展运行时 · 通用 fixture（Web/API/CLI/停用清理）', () => {
  it('GET /api/ext/ui：页面信息完整/注册顺序/登录可读、匿名 401；停用/卸载立即消失、重新启用/安装恢复', async () => {
    const anon = admin().anonymous()
    expectErr(await anon.get('/api/ext/ui'), 401, 'unauthenticated', '匿名 GET /api/ext/ui')
    for (const c of [admin(), viewer.client, operator.client, editor.client]) {
      const res = await c.get('/api/ext/ui')
      expect(res.status, describeResponse(res)).toBe(200)
      expect(res.body).toEqual({
        items: [
          {
            pluginId: 'demo',
            pluginName: fixture.pluginName,
            pluginVersion: '1.0.0',
            pluginDisplayName: 'Demo Extension Fixture',
            id: 'home',
            label: '演示页',
            title: '演示扩展',
            path: '/ext/demo/home',
            url: '/api/ext/assets/demo/index.html?v=1.0.0',
            roles: [],
          },
          {
            pluginId: 'demo',
            pluginName: fixture.pluginName,
            pluginVersion: '1.0.0',
            pluginDisplayName: 'Demo Extension Fixture',
            id: 'second',
            label: '第二页',
            title: '第二页标题',
            path: '/ext/demo/second',
            url: '/api/ext/assets/demo/sub/page.html?v=1.0.0',
            roles: [],
          },
        ],
      })
    }

    // 停用 → 页面立即消失；重新启用恢复
    const dis = await admin().post('/api/plugins/disable', { name: fixture.pluginName })
    expect(dis.status, describeResponse(dis)).toBe(200)
    expect((await admin().get('/api/ext/ui')).body).toEqual({ items: [] })
    expect((await admin().get('/api/ext/commands')).body).toEqual({ items: [] })
    expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(404)
    expect((await admin().post('/api/ext/api/demo/echo', {})).status).toBe(404)
    const en = await admin().post('/api/plugins/enable', { name: fixture.pluginName })
    expect(en.status, describeResponse(en)).toBe(200)
    expect((await admin().get('/api/ext/ui')).body.items.map((p: any) => p.id)).toEqual(['home', 'second'])
    expect((await admin().get('/api/ext/commands')).body.items.map((c: any) => c.name)).toEqual(['echo', 'fail', 'err', 'noop'])
  }, 40_000)

  it('静态资源：认证/匿名 401、MIME/缓存头/内容、嵌套/JSON/SVG/txt 可取；未知/目录/穿越/反斜杠/NUL/不支持扩展/未知插件均 404 not_found', async () => {
    const anon = admin().anonymous()
    for (const path of [
      '/api/ext/assets/demo/index.html',
      '/api/ext/assets/demo/app.js',
      '/api/ext/assets/demo/style.css',
      '/api/ext/assets/demo/data.json',
      '/api/ext/assets/demo/icon.svg',
      '/api/ext/assets/demo/note.txt',
      '/api/ext/assets/demo/sub/page.html',
      '/api/ext/assets/demo/index.html?v=1.0.0',
    ]) {
      expectErr(await anon.get(path), 401, 'unauthenticated', `匿名 GET ${path}`)
    }

    const html = await admin().get('/api/ext/assets/demo/index.html')
    expectStatusAndType(html, 200, 'text/html; charset=utf-8', 'index.html')
    expect(html.text).toContain('demo-extension-home-marker')
    const html2 = await viewer.client.get('/api/ext/assets/demo/sub/page.html')
    expectStatusAndType(html2, 200, 'text/html; charset=utf-8', 'sub/page.html')
    expect(html2.text).toContain('demo-extension-second-marker')
    const js = await admin().get('/api/ext/assets/demo/app.js')
    expectStatusAndType(js, 200, 'text/javascript; charset=utf-8', 'app.js')
    expect(js.text).toContain('demo-extension-js-marker')
    const css = await admin().get('/api/ext/assets/demo/style.css')
    expectStatusAndType(css, 200, 'text/css; charset=utf-8', 'style.css')
    expect(css.text).toContain('demo-extension-css-marker')
    const json = await admin().get('/api/ext/assets/demo/data.json')
    expectStatusAndType(json, 200, 'application/json; charset=utf-8', 'data.json')
    expect(json.body).toEqual({ fixture: 'demo-json-marker' })
    const svg = await admin().get('/api/ext/assets/demo/icon.svg')
    expectStatusAndType(svg, 200, 'image/svg+xml', 'icon.svg')
    const txt = await admin().get('/api/ext/assets/demo/note.txt')
    expectStatusAndType(txt, 200, 'text/plain; charset=utf-8', 'note.txt')
    expect(txt.text).toContain('demo-txt-marker')
    // Bearer 可读（只要求登录 cap read，无 CSRF）
    const bearer = admin().withBearer()
    expect((await bearer.get('/api/ext/assets/demo/index.html')).status).toBe(200)

    for (const [label, path] of [
      ['未知文件', '/api/ext/assets/demo/missing.html'],
      ['不支持的扩展', '/api/ext/assets/demo/unsupported.bin'],
      ['目录请求（子目录）', '/api/ext/assets/demo/sub/'],
      ['目录请求（web 根）', '/api/ext/assets/demo/'],
      ['未知插件', '/api/ext/assets/nope/index.html'],
      ['穿越 encoded ..', '/api/ext/assets/demo/%2e%2e/%2e%2e/package.json'],
      ['穿越单段 encoded', '/api/ext/assets/demo/%2e%2e%2fpackage.json'],
      ['反斜杠穿越', '/api/ext/assets/demo/..%5cpackage.json'],
      ['反斜杠路径', '/api/ext/assets/demo/sub%5cpage.html'],
      ['NUL 注入', '/api/ext/assets/demo/index.html%00.js'],
    ] as const) {
      const res = await admin().get(path)
      expectErr(res, 404, 'not_found', `${label} ${path}`)
    }
  })

  it('无页面插件：即使有 web/ 文件与 API/CLI，也不提供 assets 且不出现在 /api/ext/ui；禁用/卸载清理', async () => {
    const noPage = buildExtensionFixture({ packageName: '@fixture/plugin-nopage', displayName: 'No Page Fixture', release: 'fixture.ext.nopage.1', withPages: false })
    expect(noPage.pluginId).toBe('nopage')
    try {
      const installed = await installExtensionFixture(admin(), noPage)
      expect([200, 201], `安装无页面插件：${describeResponse(installed)}`).toContain(installed.status)
      expect(installed.body.status).toBe('active')
      // 不新增页面
      const ui = await admin().get('/api/ext/ui')
      expect(ui.body.items.map((p: any) => p.pluginId)).toEqual(['demo', 'demo'])
      // 有页面插件的资源仍可取
      expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(200)
      // 无页面插件即使 web/ 下有文件也不可访问 assets
      for (const path of [
        '/api/ext/assets/nopage/index.html',
        '/api/ext/assets/nopage/app.js',
      ]) {
        expectErr(await admin().get(path), 404, 'not_found', `无页面插件 assets ${path}`)
      }
      // 其 API / CLI 正常注册且可用
      const ping = await admin().get('/api/ext/api/nopage/ping')
      expect(ping.status, describeResponse(ping)).toBe(200)
      expect(ping.body.plugin).toBe('demo')
      expect((await admin().get('/api/ext/commands')).body.items.map((c: any) => `${c.pluginId}:${c.name}`)).toEqual(
        expect.arrayContaining(['nopage:echo', 'nopage:noop', 'demo:echo']),
      )
      const cliRes = await admin().post('/api/ext/cli/nopage/echo', { args: ['np'] })
      expect(cliRes.status, describeResponse(cliRes)).toBe(200)
      expect(cliRes.body.args).toEqual(['np'])

      // 停用后清理；其他插件不受影响
      expect((await admin().post('/api/plugins/disable', { name: noPage.pluginName })).status).toBe(200)
      expect((await admin().get('/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'nopage')).toBe(false)
      expectErr(await admin().get('/api/ext/api/nopage/ping'), 404, 'not_found', '停用后无页面插件 API')
      expect((await admin().get('/api/ext/ui')).body.items.length).toBe(2)
      // 卸载清理
      const rm = await admin().post('/api/plugins/remove', { name: noPage.pluginName })
      expect(rm.status, describeResponse(rm)).toBe(204)
      expect((await admin().get('/api/ext/ui')).body.items.length).toBe(2)
    } finally {
      try {
        await admin().post('/api/plugins/remove', { name: noPage.pluginName })
      } catch {
        /* ignore */
      }
      noPage.cleanup()
    }
  })

  it('API 路由：capability read/run/edit/admin 隔离、匿名 401、403 forbidden；cookie 写 CSRF/401/403、Bearer 免 CSRF；params/query 解码与尾斜杠；未知路由/方法 404', async () => {
    const anon = admin().anonymous()
    expectErr(await anon.get('/api/ext/api/demo/ping'), 401, 'unauthenticated', '匿名 API GET')
    expectErr(await anon.post('/api/ext/api/demo/echo', {}), 401, 'unauthenticated', '匿名 API POST')
    expectErr(await anon.post('/api/ext/api/demo/run', {}), 401, 'unauthenticated', '匿名 API run')

    // read：所有已登录角色可读；query 传入；cookie ctx.csrfToken 为字符串；Bearer 无 csrfToken
    const ping = await admin().get('/api/ext/api/demo/ping?n=1&s=hello')
    expect(ping.status, describeResponse(ping)).toBe(200)
    expect(ping.body).toEqual({ plugin: 'demo', user: 'admin', role: 'admin', query: { n: '1', s: 'hello' }, csrf: 'string' })
    const pingBearer = await admin().withBearer().get('/api/ext/api/demo/ping')
    expect(pingBearer.status, describeResponse(pingBearer)).toBe(200)
    expect(pingBearer.body.csrf).toBe('undefined')
    const vPing = await viewer.client.get('/api/ext/api/demo/ping')
    expect(vPing.status, describeResponse(vPing)).toBe(200)
    expect(vPing.body.user).toBe(viewer.username)
    expect(vPing.body.role).toBe('viewer')

    // 用户上下文来自会话
    const me = await viewer.client.get('/api/ext/api/demo/me')
    expect(me.status, describeResponse(me)).toBe(200)
    expect(me.body).toEqual({ id: viewer.id, username: viewer.username, role: 'viewer' })

    // params URL decode / query 重复键数组 / 尾斜杠忽略
    const item = await admin().get('/api/ext/api/demo/items/a%20b?q=hello&tag=a&tag=b')
    expect(item.status, describeResponse(item)).toBe(200)
    expect(item.body.params).toEqual({ id: 'a b' })
    expect(item.body.query.q).toBe('hello')
    expect(item.body.query.tag).toEqual(['a', 'b'])
    const slash = await admin().get('/api/ext/api/demo/ping/')
    expect(slash.status, `尾斜杠应匹配同路由：${describeResponse(slash)}`).toBe(200)
    expect(slash.body.plugin).toBe('demo')

    // 未知插件/未知路由/方法不匹配 → 404 not_found（认证后）
    expectErr(await admin().get('/api/ext/api/nope/ping'), 404, 'not_found', '未知插件 API')
    expectErr(await admin().get('/api/ext/api/demo/nope'), 404, 'not_found', '未知路由 API')
    expectErr(await admin().put('/api/ext/api/demo/ping', {}), 404, 'not_found', '方法不匹配 API')
    expectErr(await admin().get('/api/ext/api/demo/items'), 404, 'not_found', '缺少 path 段 API')

    // capability=edit：viewer/operator 403 forbidden；editor/admin 可写
    const body = { a: 1, text: 'hi' }
    const viewerWrite = await viewer.client.post('/api/ext/api/demo/echo', body)
    expectErr(viewerWrite, 403, 'forbidden', 'viewer POST edit 路由')
    const operatorWrite = await operator.client.post('/api/ext/api/demo/echo', body)
    expectErr(operatorWrite, 403, 'forbidden', 'operator POST edit 路由')
    const editorWrite = await editor.client.post('/api/ext/api/demo/echo', body)
    expect(editorWrite.status, `editor POST edit 路由：${describeResponse(editorWrite)}`).toBe(200)
    expect(editorWrite.body).toEqual({ echo: body, user: editor.username, csrf: 'string' })

    // cap=run：operator 可执行；viewer 403
    const opRun = await operator.client.post('/api/ext/api/demo/run', { job: 'x' })
    expect(opRun.status, `operator POST run 路由：${describeResponse(opRun)}`).toBe(200)
    expect(opRun.body).toMatchObject({ ran: true, body: { job: 'x' }, user: operator.username })
    const viewerRun = await viewer.client.post('/api/ext/api/demo/run', { job: 'x' })
    expectErr(viewerRun, 403, 'forbidden', 'viewer POST run 路由')

    // cap=admin：admin 200；editor/viewer 403
    const adminRes = await admin().get('/api/ext/api/demo/admin')
    expect(adminRes.status, describeResponse(adminRes)).toBe(200)
    expect(adminRes.body).toEqual({ admin: true, user: 'admin' })
    expectErr(await editor.client.get('/api/ext/api/demo/admin'), 403, 'forbidden', 'editor GET admin 路由')
    expectErr(await viewer.client.get('/api/ext/api/demo/admin'), 403, 'forbidden', 'viewer GET admin 路由')

    // cookie 写请求 CSRF：缺/错 → 403 csrf_failed；正确 → 200；Bearer 免 CSRF
    expectErr(await admin().post('/api/ext/api/demo/echo', body, { csrf: false }), 403, 'csrf_failed', 'API 缺 CSRF')
    expectErr(await admin().post('/api/ext/api/demo/echo', body, { csrf: 'wrong-token' }), 403, 'csrf_failed', 'API 错 CSRF')
    const bearerWrite = await admin().withBearer().post('/api/ext/api/demo/echo', body)
    expect(bearerWrite.status, `Bearer 写免 CSRF：${describeResponse(bearerWrite)}`).toBe(200)
    expect(bearerWrite.body).toEqual({ echo: body, user: 'admin', csrf: 'undefined' })
    // GET 不需要 CSRF（cookie GET 无 csrf 头也能读）
    expect((await admin().get('/api/ext/api/demo/ping', { csrf: false })).status).toBe(200)

    // PATCH/DELETE + params
    const patch = await editor.client.patch('/api/ext/api/demo/items/7', { name: 'n' })
    expect(patch.status, describeResponse(patch)).toBe(200)
    expect(patch.body).toEqual({ updated: '7', body: { name: 'n' } })
    const del = await editor.client.delete('/api/ext/api/demo/items/7')
    expect(del.status, describeResponse(del)).toBe(204)
    expect(del.text).toBe('')
  })

  it('API 返回/错误语义：reply 自定义状态/204、error 精确 code/details、throw → 500 internal_error 不泄露、undefined → 200 空、malformed JSON → 400', async () => {
    const reply = await admin().get('/api/ext/api/demo/reply')
    expect(reply.status, describeResponse(reply)).toBe(202)
    expect(reply.body).toEqual({ accepted: true })
    const noBody = await admin().get('/api/ext/api/demo/reply-no-body')
    expect(noBody.status).toBe(204)
    expect(noBody.text).toBe('')
    const undef = await admin().get('/api/ext/api/demo/undefined')
    expect(undef.status, describeResponse(undef)).toBe(200)
    expect(undef.text).toBe('')

    const err = await admin().get('/api/ext/api/demo/error')
    expect(err.status, describeResponse(err)).toBe(418)
    expect(err.body).toEqual({ error: { code: 'demo_error', message: 'Demo error', details: { x: 1 } } })
    const errNoDetails = await admin().get('/api/ext/api/demo/error-no-details')
    expect(errNoDetails.status, describeResponse(errNoDetails)).toBe(409)
    expect(errNoDetails.body).toEqual({ error: { code: 'demo_conflict', message: 'Conflict', details: null } })

    const thrown = await admin().get('/api/ext/api/demo/throw')
    expectErr(thrown, 500, 'internal_error', 'handler 抛异常')
    expect(thrown.body.error.message).toBe('Internal server error')
    expect(thrown.body.error.details).toBeNull()
    expect(thrown.text).not.toContain('boom secret')
    expect(thrown.text).not.toContain('Error:')
    expect(thrown.text).not.toContain('at ')

    // 非法 JSON → 宿主 400 invalid_request
    const badJson = await admin().request('POST', '/api/ext/api/demo/echo', { rawBody: '{bad json' })
    expectErr(badJson, 400, 'invalid_request', 'API malformed JSON')
  })

  it('GET /api/ext/commands 与 POST /api/ext/cli/:pluginId/:command：清单字段/顺序、args 校验/default、认证/CSRF/capability、错误语义、未知命令 404', async () => {
    const anon = admin().anonymous()
    expectErr(await anon.get('/api/ext/commands'), 401, 'unauthenticated', '匿名 GET commands')
    const cmds = await viewer.client.get('/api/ext/commands')
    expect(cmds.status, describeResponse(cmds)).toBe(200)
    expect(cmds.body).toEqual({
      items: [
        {
          pluginId: 'demo',
          pluginName: fixture.pluginName,
          pluginVersion: '1.0.0',
          pluginDisplayName: 'Demo Extension Fixture',
          name: 'echo',
          summary: 'Echo arguments back',
          usage: 'eps ext demo echo <text...>',
        },
        {
          pluginId: 'demo',
          pluginName: fixture.pluginName,
          pluginVersion: '1.0.0',
          pluginDisplayName: 'Demo Extension Fixture',
          name: 'fail',
          summary: '',
          usage: '',
        },
        {
          pluginId: 'demo',
          pluginName: fixture.pluginName,
          pluginVersion: '1.0.0',
          pluginDisplayName: 'Demo Extension Fixture',
          name: 'err',
          summary: 'Return an extension error',
          usage: '',
        },
        {
          pluginId: 'demo',
          pluginName: fixture.pluginName,
          pluginVersion: '1.0.0',
          pluginDisplayName: 'Demo Extension Fixture',
          name: 'noop',
          summary: '',
          usage: '',
        },
      ],
    })

    expectErr(await anon.post('/api/ext/cli/demo/echo', { args: [] }), 401, 'unauthenticated', '匿名 CLI POST')
    // 默认 read：viewer 可用；args 原样；cookie csrf token 在 ctx
    const cliRes = await viewer.client.post('/api/ext/cli/demo/echo', { args: ['hi', '--flag', 'value'] })
    expect(cliRes.status, `viewer CLI：${describeResponse(cliRes)}`).toBe(200)
    expect(cliRes.body).toEqual({ plugin: 'demo', command: 'echo', args: ['hi', '--flag', 'value'], user: viewer.username, csrf: 'string' })
    // args 缺省 / null → []
    expect((await admin().post('/api/ext/cli/demo/echo', {})).body.args).toEqual([])
    expect((await admin().post('/api/ext/cli/demo/echo', { args: null })).body.args).toEqual([])
    // Bearer 免 CSRF 且无 csrfToken
    const cliBearer = await admin().withBearer().post('/api/ext/cli/demo/echo', { args: ['b'] })
    expect(cliBearer.status, describeResponse(cliBearer)).toBe(200)
    expect(cliBearer.body.csrf).toBe('undefined')
    // cookie 写 CSRF
    expectErr(await admin().post('/api/ext/cli/demo/echo', { args: [] }, { csrf: false }), 403, 'csrf_failed', 'CLI 缺 CSRF')
    expectErr(await admin().post('/api/ext/cli/demo/echo', { args: [] }, { csrf: 'bad' }), 403, 'csrf_failed', 'CLI 错 CSRF')
    // args 非字符串数组 / body 非对象 / 非法 JSON → 400 invalid_request
    for (const [label, body] of [
      ['args 字符串', { args: 'hi' }],
      ['args 数字元素', { args: [1] }],
      ['args 对象', { args: [{ a: 1 }] }],
      ['body 数组', []],
    ] as const) {
      expectErr(await admin().post('/api/ext/cli/demo/echo', body), 400, 'invalid_request', `CLI ${label}`)
    }
    expectErr(
      await admin().request('POST', '/api/ext/cli/demo/echo', { rawBody: '{bad json' }),
      400,
      'invalid_request',
      'CLI malformed JSON',
    )

    // 未知 plugin/命令 → 404 not_found
    expectErr(await admin().post('/api/ext/cli/nope/echo', { args: [] }), 404, 'not_found', 'CLI 未知插件')
    expectErr(await admin().post('/api/ext/cli/demo/nope', { args: [] }), 404, 'not_found', 'CLI 未知命令')
    // reply 204 / error / throw / undefined 语义与 API 一致
    const noop = await admin().post('/api/ext/cli/demo/noop', {})
    expect(noop.status, describeResponse(noop)).toBe(204)
    expect(noop.text).toBe('')
    const err = await admin().post('/api/ext/cli/demo/err', { args: ['x'] })
    expect(err.status, describeResponse(err)).toBe(422)
    expect(err.body).toEqual({ error: { code: 'demo_cli_error', message: 'Bad CLI args', details: { args: ['x'] } } })
    const fail = await admin().post('/api/ext/cli/demo/fail', {})
    expectErr(fail, 500, 'internal_error', 'CLI handler 抛异常')
    expect(fail.body.error.message).toBe('Internal server error')
    expect(fail.text).not.toContain('cli boom secret')
  })

  it('停用/卸载立即清理扩展：页面、assets、API、CLI 命令全部失效；重新启用/重装恢复', async () => {
    const dis = await admin().post('/api/plugins/disable', { name: fixture.pluginName })
    expect(dis.status, describeResponse(dis)).toBe(200)
    expect((await admin().get('/api/ext/ui')).body).toEqual({ items: [] })
    expect((await admin().get('/api/ext/commands')).body).toEqual({ items: [] })
    expectErr(await admin().get('/api/ext/assets/demo/index.html'), 404, 'not_found', '停用后 assets')
    expectErr(await admin().get('/api/ext/api/demo/ping'), 404, 'not_found', '停用后 API GET')
    expectErr(await admin().post('/api/ext/api/demo/echo', {}), 404, 'not_found', '停用后 API POST')
    expectErr(await admin().post('/api/ext/cli/demo/echo', { args: [] }), 404, 'not_found', '停用后 CLI POST')
    expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(404)

    const en = await admin().post('/api/plugins/enable', { name: fixture.pluginName })
    expect(en.status, describeResponse(en)).toBe(200)
    expect((await admin().get('/api/ext/ui')).body.items.length).toBe(2)
    expect((await admin().get('/api/ext/commands')).body.items.length).toBe(4)
    expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(200)
    expect((await admin().get('/api/ext/api/demo/ping')).status).toBe(200)

    // 停用并卸载 → 清理；重新安装恢复
    expect((await admin().post('/api/plugins/disable', { name: fixture.pluginName })).status).toBe(200)
    const rm = await admin().post('/api/plugins/remove', { name: fixture.pluginName })
    expect(rm.status, describeResponse(rm)).toBe(204)
    expect((await admin().get('/api/ext/ui')).body).toEqual({ items: [] })
    expect((await admin().get('/api/ext/commands')).body).toEqual({ items: [] })
    expectErr(await admin().get('/api/ext/assets/demo/index.html'), 404, 'not_found', '卸载后 assets')
    expectErr(await admin().get('/api/ext/api/demo/ping'), 404, 'not_found', '卸载后 API')
    expectErr(await admin().post('/api/ext/cli/demo/echo', { args: [] }), 404, 'not_found', '卸载后 CLI')

    const reinstall = await installExtensionFixture(admin(), fixture)
    expect([200, 201], `重装 fixture：${describeResponse(reinstall)}`).toContain(reinstall.status)
    expect(reinstall.body.status).toBe('active')
    expect((await admin().get('/api/ext/ui')).body.items.length).toBe(2)
    expect((await admin().get('/api/ext/commands')).body.items.length).toBe(4)
    expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(200)
    expect((await admin().get('/api/ext/api/demo/ping')).status).toBe(200)
    expect((await admin().post('/api/ext/cli/demo/echo', { args: ['back'] })).body.args).toEqual(['back'])
  })

  it('插件 id 冲突：异包名派生同一 pluginId（demo）激活被拒 plugin.extension_id_conflict，不影响已激活插件/列表', async () => {
    const conflict = buildExtensionFixture({
      packageName: '@other/plugin-demo',
      displayName: 'Conflict Demo Fixture',
      release: 'fixture.ext.conflict.1',
    })
    expect(conflict.pluginId).toBe('demo')
    try {
      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: conflict.dir })
      expect(resolved.status, describeResponse(resolved)).toBe(200)
      const cand = resolved.body.plugins.find((p: any) => p.name === conflict.pluginName)
      expect(cand).toBeTruthy()
      const install = await admin().post('/api/plugins/install-bundle', {
        path: conflict.dir,
        package: conflict.pluginName,
        confirm: true,
        expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
      })
      // 激活失败时宿主拒绝安装（409/422 或激活失败状态）；不能被激活或抢占 demo 的页面
      expect(install.status, `冲突 id 安装不应成功：${describeResponse(install)}`).not.toBe(201)
      const ui = await admin().get('/api/ext/ui')
      expect(ui.body.items).toHaveLength(2)
      expect(ui.body.items.every((p: any) => p.pluginName === fixture.pluginName)).toBe(true)
      expect((await admin().get('/api/ext/assets/demo/index.html')).status).toBe(200)
      // 冲突插件不得留下可见命令/API
      expect((await admin().get('/api/ext/commands')).body.items.every((c: any) => c.pluginId === 'demo' && c.pluginName === fixture.pluginName)).toBe(true)
      const plugins = await admin().get('/api/plugins')
      const conflictEntry = plugins.body.items.find((p: any) => p.name === conflict.pluginName)
      if (conflictEntry) expect(conflictEntry.status, '冲突插件不得处于 active').not.toBe('active')
    } finally {
      try {
        await admin().post('/api/plugins/disable', { name: conflict.pluginName })
      } catch {
        /* ignore */
      }
      try {
        await admin().post('/api/plugins/remove', { name: conflict.pluginName })
      } catch {
        /* ignore */
      }
      conflict.cleanup()
    }
  })

  it('真实 CLI 可执行文件：eps ext list / eps ext demo echo 参数透传 / 未知命令 exit 1 与错误输出', async () => {
    const tokenRes = await admin().loginAdmin('bearer')
    const token = tokenRes.accessToken
    const env = { EPS_SERVER: main.baseUrl, EPS_TOKEN: token, EPS_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'eps-cli-ext-')) }
    try {
      const list = await cli(['ext', 'list'], env)
      expect(list.code, `eps ext list stderr: ${list.stderr}`).toBe(0)
      const parsed = JSON.parse(list.stdout)
      expect(parsed.items.map((c: any) => `${c.pluginId}:${c.name}`)).toEqual(['demo:echo', 'demo:fail', 'demo:err', 'demo:noop'])
      expect(parsed.items[0]).toMatchObject({
        pluginId: 'demo',
        pluginName: fixture.pluginName,
        pluginDisplayName: 'Demo Extension Fixture',
        pluginVersion: '1.0.0',
        name: 'echo',
        summary: 'Echo arguments back',
        usage: 'eps ext demo echo <text...>',
      })

      const echo = await cli(['ext', 'demo', 'echo', 'hello', 'world', '--flag', 'value'], env)
      expect(echo.code, `eps ext demo echo stderr: ${echo.stderr}`).toBe(0)
      expect(JSON.parse(echo.stdout)).toEqual({
        plugin: 'demo',
        command: 'echo',
        args: ['hello', 'world', '--flag', 'value'],
        user: 'admin',
        csrf: 'undefined',
      })
      // `--` 保护后面的 --json 等原样传为 args
      const dashed = await cli(['ext', 'demo', 'echo', '--', '--json', 'tail'], env)
      expect(dashed.code, dashed.stderr).toBe(0)
      expect(JSON.parse(dashed.stdout).args).toEqual(['--json', 'tail'])
      // 未知命令 exit 1 / stderr error envelope
      const missing = await cli(['ext', 'demo', 'nope'], env)
      expect(missing.code).toBe(1)
      expect(missing.stdout).toBe('')
      expect(missing.stderr).toContain('[not_found]')
      // handler error → exit 1 保留错误码/消息
      const bad = await cli(['ext', 'demo', 'err', 'x'], env)
      expect(bad.code).toBe(1)
      expect(bad.stderr).toContain('[demo_cli_error]')
      expect(bad.stderr).toContain('Bad CLI args')
    } finally {
      rmSync(env.EPS_CONFIG_DIR, { recursive: true, force: true })
    }
  }, 60_000)
})
