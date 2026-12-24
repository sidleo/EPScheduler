import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Extensions-Pass-2026!'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

interface Creds {
  token: string
  csrf: string
  cookie: string
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; csrfToken: string }
  const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
  const cookie = (setCookies ?? []).map((c) => c.split(';')[0]).join('; ')
  return { token: body.accessToken, csrf: body.csrfToken, cookie }
}

async function api(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed: any = undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed, headers: res.headers }
}

async function rawApi(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed: any = undefined
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed }
}

const DEMO_ENTRY = `
export default {
  name: 'ext-demo',
  inject: ['db', 'extensions'],
  apply(ctx, config) {
    const owner = config && config.epsPlugin
    if (!owner || owner.id !== 'demo' || owner.name !== '@ext/plugin-demo' || !owner.dir || !owner.dataDir) {
      throw new Error('missing or invalid config.epsPlugin')
    }
    if (!ctx.extensions || !ctx.db) throw new Error('missing extensions/db service')
    const ext = ctx.extensions
    ctx.effect(() => ext.registerWebPage(owner, { id: 'home', label: '演示页', title: '演示页面', entry: 'index.html' }))
    ctx.effect(() => ext.registerWebPage(owner, { id: 'sub_page', label: 'Sub Page', entry: 'sub/page.html' }))
    ctx.effect(() => ext.registerApiRoute(owner, { path: '/echo/:id', handler: (req) => ({ params: req.params, query: req.query, user: req.user.username, hasCsrf: typeof req.csrfToken === 'string', ownerId: owner.id }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'POST', path: '/echo', capability: 'edit', handler: (req) => ({ body: req.body, method: 'POST' }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/whoami', handler: (req) => ({ user: req.user, csrf: req.csrfToken ?? null }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/custom-reply', handler: () => ext.reply(201, { created: true }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/no-content', handler: () => ext.reply(204) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/custom-error', handler: () => ext.error(418, 'teapot', 'I am a teapot', { reason: 'test' }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/boom', handler: () => { throw new Error('secret stack detail') } }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/admin-only', capability: 'admin', handler: () => ({ ok: true }) }))
    ctx.effect(() => ext.registerApiRoute(owner, { method: 'GET', path: '/db', handler: () => ({ rows: ctx.db.all('SELECT 1 AS one') }) }))
    ctx.effect(() => ext.registerCliCommand(owner, { name: 'hello', summary: 'Say hello', usage: 'hello [name]', handler: (c) => ({ args: c.args, user: c.user.username, csrf: typeof c.csrfToken === 'string' }) }))
    ctx.effect(() => ext.registerCliCommand(owner, { name: 'fail', handler: () => ext.error(400, 'bad_args', 'bad args', { x: 1 }) }))
    ctx.effect(() => ext.registerCliCommand(owner, { name: 'boom', handler: () => { throw new Error('boom detail') } }))
  },
}
`

const NOPAGE_ENTRY = `
export default {
  name: 'ext-nopage',
  inject: ['extensions'],
  apply(ctx, config) {
    const owner = config.epsPlugin
    ctx.effect(() => ctx.extensions.registerApiRoute(owner, { path: '/ping', handler: () => ({ pong: true }) }))
    ctx.effect(() => ctx.extensions.registerCliCommand(owner, { name: 'ping', handler: () => ({ ping: 'pong' }) }))
  },
}
`

describe('plugin v2 extension runtime (/api/ext/*)', () => {
  const dataDir = tempDir('eps-ext-data-')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds
  let demoDir = ''
  const DEMO = '@ext/plugin-demo'

  beforeAll(async () => {
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      loadGeneral: false,
      onLog: () => undefined,
    })
    admin = await login(server.url, 'admin', ADMIN_PASS)
    for (const [username, role] of [
      ['ext-editor', 'editor'],
      ['ext-viewer', 'viewer'],
    ] as const) {
      const created = await api(server.url, admin.token, 'POST', '/api/users', {
        username,
        displayName: username,
        password: 'Role-Pass-2026!',
        role,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
    }
    editor = await login(server.url, 'ext-editor', 'Role-Pass-2026!')
    viewer = await login(server.url, 'ext-viewer', 'Role-Pass-2026!')

    const release = buildRelease(
      [
        {
          name: DEMO,
          version: '1.0.0',
          displayName: 'Ext Demo',
          description: 'fixture extension plugin',
          nodes: [],
          entrySource: DEMO_ENTRY,
          extraFiles: {
            'web/index.html': '<!doctype html><html><body>hello-home</body></html>',
            'web/sub/page.html': '<html><body>sub-page</body></html>',
            'web/app.js': 'console.log("ext-js")',
            'web/style.css': 'body{color:red}',
            'web/data.json': '{"ok":true}',
            'web/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
            'web/plain.txt': 'plain text',
            'web/pic.png': 'not-a-real-png-but-mime-by-extension',
            'web/photo.jpg': 'jpg-bytes',
            'web/favicon.ico': 'ico',
            'web/font.woff2': 'woff2',
            'web/bad.exe': 'binary',
          },
        },
        {
          name: '@ext/plugin-nopage',
          version: '1.0.0',
          displayName: 'No Page Plugin',
          nodes: [],
          entrySource: NOPAGE_ENTRY,
          extraFiles: { 'web/secret.txt': 'should not be served without pages' },
        },
      ],
      { release: 'ext.1' },
    )
    const resolved = await api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: release.dir,
      package: DEMO,
      confirm: true,
      expected: { commit: release.index.commit, sha256: release.plugins[0]!.sha256 },
    })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.status).toBe('active')
    demoDir = server.ctx.db.get<{ dir: string }>('SELECT dir FROM plugin_versions WHERE name = ? AND version = ?', [DEMO, '1.0.0'])!.dir

    const installNoPage = await api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: release.dir,
      package: '@ext/plugin-nopage',
      confirm: true,
      expected: { commit: release.index.commit, sha256: release.plugins[1]!.sha256 },
    })
    expect(installNoPage.status, JSON.stringify(installNoPage.body)).toBe(200)
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('lists registered web pages for every logged-in role (read) and requires authentication', async () => {
    const res = await api(server.url, viewer.token, 'GET', '/api/ext/ui')
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([
      {
        pluginId: 'demo',
        pluginName: DEMO,
        pluginVersion: '1.0.0',
        pluginDisplayName: 'Ext Demo',
        id: 'home',
        label: '演示页',
        title: '演示页面',
        path: '/ext/demo/home',
        url: '/api/ext/assets/demo/index.html?v=1.0.0',
        roles: [],
      },
      {
        pluginId: 'demo',
        pluginName: DEMO,
        pluginVersion: '1.0.0',
        pluginDisplayName: 'Ext Demo',
        id: 'sub_page',
        label: 'Sub Page',
        title: 'Sub Page',
        path: '/ext/demo/sub_page',
        url: '/api/ext/assets/demo/sub/page.html?v=1.0.0',
        roles: [],
      },
    ])
    // Plugin without registered pages contributes no UI entry.
    expect(res.body.items.some((p: any) => p.pluginId === 'nopage')).toBe(false)
    // Defensive copies: mutating a response does not affect later reads.
    res.body.items[0].label = 'mutated'
    expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items[0].label).toBe('演示页')
    expect((await fetch(`${server.url}/api/ext/ui`)).status).toBe(401)
  })

  it('serves plugin web/ assets safely with MIME types and no-cache, rejecting traversal/symlinks/unsupported files', async () => {
    const expectations: Array<[string, string, string]> = [
      ['index.html?v=1.0.0', 'text/html; charset=utf-8', 'hello-home'],
      ['app.js', 'text/javascript; charset=utf-8', 'ext-js'],
      ['style.css', 'text/css; charset=utf-8', 'color:red'],
      ['data.json', 'application/json; charset=utf-8', 'ok'],
      ['icon.svg', 'image/svg+xml', '<svg'],
      ['plain.txt', 'text/plain; charset=utf-8', 'plain text'],
      ['pic.png', 'image/png', 'not-a-real-png'],
      ['photo.jpg', 'image/jpeg', 'jpg-bytes'],
      ['favicon.ico', 'image/x-icon', 'ico'],
      ['font.woff2', 'font/woff2', 'woff2'],
    ]
    for (const [path, mime, bodyPart] of expectations) {
      const res = await fetch(`${server.url}/api/ext/assets/demo/${path}`, { headers: { authorization: `Bearer ${viewer.token}` } })
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type')).toBe(mime)
      expect(res.headers.get('cache-control')).toBe('no-cache')
      expect(await res.text()).toContain(bodyPart)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    }
    // Anonymous asset access is rejected; unknown plugin/file/dir/unsupported extension are 404 not_found.
    expect((await fetch(`${server.url}/api/ext/assets/demo/index.html`)).status).toBe(401)
    for (const badPath of ['/api/ext/assets/unknown/index.html', '/api/ext/assets/demo/missing.html', '/api/ext/assets/demo/sub', '/api/ext/assets/demo/sub/', '/api/ext/assets/demo/bad.exe', '/api/ext/assets/nopage/secret.txt']) {
      const res = await api(server.url, admin.token, 'GET', badPath)
      expect(res.status, badPath).toBe(404)
      expect(res.body.error.code).toBe('not_found')
    }
    for (const traversal of [
      '/api/ext/assets/demo/%2e%2e/package.json',
      '/api/ext/assets/demo/..%2fpackage.json',
      '/api/ext/assets/demo/%2e%2e%2fpackage.json',
      '/api/ext/assets/demo/sub/%2e%2e/%2e%2e/package.json',
      '/api/ext/assets/demo/app%5cjs',
      '/api/ext/assets/demo/%252e%252e/package.json',
    ]) {
      const res = await api(server.url, admin.token, 'GET', traversal)
      expect([404], traversal).toContain(res.status)
      expect(res.body.error.code).toBe('not_found')
    }
    // Symlink escape inside web/ is rejected even though the path exists.
    const outside = tempDir('eps-ext-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET OUTSIDE')
    symlinkSync(join(outside, 'secret.txt'), join(demoDir, 'web', 'link.txt'))
    symlinkSync(outside, join(demoDir, 'web', 'linkdir'))
    for (const p of ['/api/ext/assets/demo/link.txt', '/api/ext/assets/demo/linkdir/secret.txt']) {
      const res = await api(server.url, admin.token, 'GET', p)
      expect(res.status, p).toBe(404)
      expect(res.body.error.code).toBe('not_found')
      expect(JSON.stringify(res.body)).not.toContain('TOP SECRET')
    }
  })

  it('routes plugin API requests with auth, capability, CSRF, params/query/body and custom reply/error semantics', async () => {
    const echo = await api(server.url, viewer.token, 'GET', '/api/ext/api/demo/echo/abc%20d?x=1&y=two')
    expect(echo.status, JSON.stringify(echo.body)).toBe(200)
    expect(echo.body).toEqual({
      params: { id: 'abc d' },
      query: { x: '1', y: 'two' },
      user: 'ext-viewer',
      hasCsrf: false,
      ownerId: 'demo',
    })

    // Cookie-auth GET passes csrfToken to the handler; Bearer requests do not.
    const cookieWhoami = await rawApi(server.url, 'GET', '/api/ext/api/demo/whoami', { cookie: viewer.cookie })
    expect(cookieWhoami.status).toBe(200)
    expect(typeof cookieWhoami.body.csrf).toBe('string')
    expect(cookieWhoami.body.csrf.length).toBeGreaterThan(0)
    const bearerWhoami = await api(server.url, viewer.token, 'GET', '/api/ext/api/demo/whoami')
    expect(bearerWhoami.body.csrf).toBeNull()

    // POST route with capability edit: editor Bearer succeeds; viewer forbidden; cookie requires CSRF.
    const editorPost = await api(server.url, editor.token, 'POST', '/api/ext/api/demo/echo', { hello: 'world' })
    expect(editorPost.status).toBe(200)
    expect(editorPost.body).toEqual({ body: { hello: 'world' }, method: 'POST' })
    const viewerPost = await api(server.url, viewer.token, 'POST', '/api/ext/api/demo/echo', { hello: 'world' })
    expect(viewerPost.status).toBe(403)
    expect(viewerPost.body.error.code).toBe('forbidden')
    const noCsrf = await rawApi(server.url, 'POST', '/api/ext/api/demo/echo', { cookie: editor.cookie }, { hello: 'world' })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const wrongCsrf = await rawApi(server.url, 'POST', '/api/ext/api/demo/echo', { cookie: editor.cookie, 'x-csrf-token': 'wrong' }, { hello: 'world' })
    expect(wrongCsrf.status).toBe(403)
    expect(wrongCsrf.body.error.code).toBe('csrf_failed')
    const okCookie = await rawApi(server.url, 'POST', '/api/ext/api/demo/echo', { cookie: editor.cookie, 'x-csrf-token': editor.csrf }, { hello: 'cookie' })
    expect(okCookie.status).toBe(200)
    expect(okCookie.body.body).toEqual({ hello: 'cookie' })

    // Capability admin on a GET route: only admin passes.
    expect((await api(server.url, admin.token, 'GET', '/api/ext/api/demo/admin-only')).status).toBe(200)
    for (const creds of [editor, viewer]) {
      const res = await api(server.url, creds.token, 'GET', '/api/ext/api/demo/admin-only')
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('forbidden')
    }

    // Custom reply/error, no-content, handler throw, db access, and unknown route/plugin/method errors.
    const created = await api(server.url, admin.token, 'GET', '/api/ext/api/demo/custom-reply')
    expect(created.status).toBe(201)
    expect(created.body).toEqual({ created: true })
    const noContent = await api(server.url, admin.token, 'GET', '/api/ext/api/demo/no-content')
    expect(noContent.status).toBe(204)
    expect(noContent.body).toBeUndefined()
    const customError = await api(server.url, admin.token, 'GET', '/api/ext/api/demo/custom-error')
    expect(customError.status).toBe(418)
    expect(customError.body).toEqual({ error: { code: 'teapot', message: 'I am a teapot', details: { reason: 'test' } } })
    const boom = await api(server.url, admin.token, 'GET', '/api/ext/api/demo/boom')
    expect(boom.status).toBe(500)
    expect(boom.body).toEqual({ error: { code: 'internal_error', message: 'Internal server error', details: null } })
    expect(JSON.stringify(boom.body)).not.toContain('secret stack detail')
    const dbRoute = await api(server.url, admin.token, 'GET', '/api/ext/api/demo/db')
    expect(dbRoute.status).toBe(200)
    expect(dbRoute.body).toEqual({ rows: [{ one: 1 }] })

    for (const [path, method] of [
      ['/api/ext/api/demo/nope', 'GET'],
      ['/api/ext/api/missing/echo/1', 'GET'],
      ['/api/ext/api/demo/echo', 'DELETE'],
      ['/api/ext/api/demo/echo/1/extra', 'GET'],
    ] as const) {
      const res = await api(server.url, admin.token, method, path)
      expect(res.status, `${method} ${path}`).toBe(404)
      expect(res.body.error.code).toBe('not_found')
    }
    // Anonymous API access is 401; plugin without web pages still serves its API route.
    expect((await fetch(`${server.url}/api/ext/api/demo/echo/1`)).status).toBe(401)
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/api/nopage/ping')).body).toEqual({ pong: true })
  })

  it('lists and invokes plugin CLI commands with args validation, CSRF, custom reply/error and 404s', async () => {
    const list = await api(server.url, viewer.token, 'GET', '/api/ext/commands')
    expect(list.status).toBe(200)
    expect(list.body.items).toEqual([
      { pluginId: 'demo', pluginName: DEMO, pluginVersion: '1.0.0', pluginDisplayName: 'Ext Demo', name: 'hello', summary: 'Say hello', usage: 'hello [name]' },
      { pluginId: 'demo', pluginName: DEMO, pluginVersion: '1.0.0', pluginDisplayName: 'Ext Demo', name: 'fail', summary: '', usage: '' },
      { pluginId: 'demo', pluginName: DEMO, pluginVersion: '1.0.0', pluginDisplayName: 'Ext Demo', name: 'boom', summary: '', usage: '' },
      { pluginId: 'nopage', pluginName: '@ext/plugin-nopage', pluginVersion: '1.0.0', pluginDisplayName: 'No Page Plugin', name: 'ping', summary: '', usage: '' },
    ])
    expect((await fetch(`${server.url}/api/ext/commands`)).status).toBe(401)

    const hello = await api(server.url, viewer.token, 'POST', '/api/ext/cli/demo/hello', { args: ['a', 'b'] })
    expect(hello.status).toBe(200)
    expect(hello.body).toEqual({ args: ['a', 'b'], user: 'ext-viewer', csrf: false })
    const noArgs = await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/hello')
    expect(noArgs.status).toBe(200)
    expect(noArgs.body).toEqual({ args: [], user: 'admin', csrf: false })
    const emptyArgs = await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/hello', { args: [] })
    expect(emptyArgs.status).toBe(200)
    expect(emptyArgs.body.args).toEqual([])

    for (const badBody of [{ args: [1, 2] }, { args: 'x' }, ['a'], 'text']) {
      const res = await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/hello', badBody)
      expect(res.status, JSON.stringify(badBody)).toBe(400)
      expect(res.body.error.code).toBe('invalid_request')
    }

    const fail = await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/fail', { args: [] })
    expect(fail.status).toBe(400)
    expect(fail.body).toEqual({ error: { code: 'bad_args', message: 'bad args', details: { x: 1 } } })
    const boom = await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/boom', {})
    expect(boom.status).toBe(500)
    expect(boom.body).toEqual({ error: { code: 'internal_error', message: 'Internal server error', details: null } })
    expect(JSON.stringify(boom.body)).not.toContain('boom detail')

    for (const path of ['/api/ext/cli/missing/hello', '/api/ext/cli/demo/nope', '/api/ext/cli/nopage/nope']) {
      const res = await api(server.url, admin.token, 'POST', path, {})
      expect(res.status, path).toBe(404)
      expect(res.body.error.code).toBe('not_found')
    }
    expect((await fetch(`${server.url}/api/ext/cli/demo/hello`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)

    // Cookie CLI writes require CSRF; correct token passes csrfToken to the handler.
    const noCsrf = await rawApi(server.url, 'POST', '/api/ext/cli/demo/hello', { cookie: viewer.cookie }, { args: ['x'] })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const okCookie = await rawApi(server.url, 'POST', '/api/ext/cli/demo/hello', { cookie: viewer.cookie, 'x-csrf-token': viewer.csrf }, { args: ['x'] })
    expect(okCookie.status).toBe(200)
    expect(okCookie.body).toEqual({ args: ['x'], user: 'ext-viewer', csrf: true })
  })

  it('removes extensions immediately on disable and restores them on enable', async () => {
    const off = await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: DEMO })
    expect(off.status).toBe(200)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items.filter((p: any) => p.pluginId === 'demo')).toEqual([])
    expect((await api(server.url, admin.token, 'GET', '/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'demo')).toBe(false)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/api/demo/echo/1')).status).toBe(404)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/assets/demo/index.html')).status).toBe(404)
    expect((await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/hello', { args: [] })).status).toBe(404)
    // The no-page plugin is unaffected.
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/api/nopage/ping')).status).toBe(200)

    const on = await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: DEMO })
    expect(on.status).toBe(200)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items).toHaveLength(2)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/api/demo/echo/1')).status).toBe(200)
    expect((await api(server.url, admin.token, 'GET', '/api/ext/assets/demo/index.html')).status).toBe(200)
    expect((await api(server.url, admin.token, 'POST', '/api/ext/cli/demo/hello', {})).status).toBe(200)
  })

  it('rejects activation when the derived plugin id conflicts with an active plugin or the built-in general plugin', async () => {
    const conflictRelease = buildRelease(
      [{ name: '@other/eps-plugin-demo', version: '1.0.0', nodes: [], entrySource: "export default { name: 'dup', apply() {} }\n" }],
      { release: 'conflict.1' },
    )
    const resolved = await api(server.url, admin.token, 'POST', '/api/plugins/resolve-bundle', { path: conflictRelease.dir })
    expect(resolved.status).toBe(200)
    const install = await api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: conflictRelease.dir,
      package: '@other/eps-plugin-demo',
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: resolved.body.plugins[0].sha256 },
    })
    expect(install.status, JSON.stringify(install.body)).toBe(409)
    expect(install.body.error.code).toBe('plugin.extension_id_conflict')
    expect(install.body.error.message).toMatch(/Plugin id "demo" is already in use/)
    // The original demo plugin is still active; the conflicting one is not.
    const plugins = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(plugins.body.items.find((p: any) => p.name === DEMO)).toMatchObject({ status: 'active', enabled: true })
    expect(plugins.body.items.find((p: any) => p.name === '@other/eps-plugin-demo')).toMatchObject({ status: 'failed', enabled: false, activeVersion: null })
    expect((await api(server.url, admin.token, 'GET', '/api/ext/ui')).body.items).toHaveLength(2)
  })

  it('validates owners/contributions directly and enforces unique ids, duplicate registrations, disposers and clearOwner', async () => {
    const ext = server.ctx.extensions
    const dir = tempDir('eps-ext-unit-')
    mkdirSync(join(dir, 'web'), { recursive: true })
    writeFileSync(join(dir, 'web', 'index.html'), '<html>unit</html>')
    const owner = { name: '@unit/plugin-one', version: '1.0.0', id: 'unit-one', dir, dataDir }
    const otherSameId = { name: '@unit/plugin-other', version: '1.0.0', id: 'unit-one', dir, dataDir }
    expect(() => ext.registerWebPage({ ...owner, id: 'Bad Id' }, { id: 'p', label: 'P', entry: 'index.html' })).toThrow()
    expect(() => ext.registerCliCommand({ ...owner, id: 'Bad Id' }, { name: 'ok', handler: () => null })).toThrow()
    expect(() => ext.registerWebPage(owner, { id: 'Bad Id', label: 'P', entry: 'index.html' })).toThrow(/Page id/)
    expect(() => ext.registerWebPage(owner, { id: 'ok', label: ' ', entry: 'index.html' })).toThrow(/label/)
    expect(() => ext.registerWebPage(owner, { id: 'ok', label: 'OK', entry: '../escape.html' })).toThrow()
    expect(() => ext.registerWebPage(owner, { id: 'ok', label: 'OK', entry: '/abs.html' })).toThrow()
    expect(() => ext.registerWebPage(owner, { id: 'ok', label: 'OK', entry: 'missing.html' })).toThrow()
    expect(() => ext.registerApiRoute(owner, { path: 'no-slash', handler: () => null })).toThrow()
    expect(() => ext.registerApiRoute(owner, { path: '/x/*', handler: () => null })).toThrow()
    expect(() => ext.registerApiRoute(owner, { method: 'HEAD' as any, path: '/x', handler: () => null })).toThrow()
    expect(() => ext.registerApiRoute(owner, { path: '/x', capability: 'public' as any, handler: () => null })).toThrow()
    expect(() => ext.registerCliCommand(owner, { name: 'Bad Name', handler: () => null })).toThrow()

    const disposePage = ext.registerWebPage(owner, { id: 'unit_page', label: 'Unit', entry: 'index.html' })
    expect(() => ext.registerWebPage(owner, { id: 'unit_page', label: 'Again', entry: 'index.html' })).toThrow(/already registered/)
    const disposeRoute = ext.registerApiRoute(owner, { method: 'POST', path: '/items/:itemId', handler: () => ({ ok: true }) })
    expect(() => ext.registerApiRoute(owner, { method: 'POST', path: '/items/:other', handler: () => null })).toThrow(/already registered/)
    // Cross-plugin same page id/command name is allowed (namespaced by pluginId).
    const disposeOtherPage = ext.registerWebPage({ ...otherSameId, id: 'unit-two' }, { id: 'unit_page', label: 'Other', entry: 'index.html' })
    const disposeCmd = ext.registerCliCommand(owner, { name: 'unit_cmd', summary: 's', usage: 'u', handler: () => ({ ok: 1 }) })
    expect(() => ext.registerCliCommand(owner, { name: 'unit_cmd', handler: () => null })).toThrow(/already registered/)
    const disposeOtherCmd = ext.registerCliCommand({ ...otherSameId, id: 'unit-two' }, { name: 'unit_cmd', handler: () => ({ ok: 2 }) })
    expect(ext.listWebPages().filter((p) => p.id === 'unit_page').length).toBe(2)
    expect(ext.listCliCommands().filter((c) => c.name === 'unit_cmd').map((c) => c.pluginId).sort()).toEqual(['unit-one', 'unit-two'])
    const match = ext.matchApiRoute('unit-one', 'POST', '/items/abc')
    expect(match?.params).toEqual({ itemId: 'abc' })

    // Plugin id conflict when claiming another active owner with the same id.
    let conflict: any
    try {
      ext.registerWebPage({ ...otherSameId, name: '@unit/plugin-third' }, { id: 'x', label: 'X', entry: 'index.html' })
    } catch (err) {
      conflict = err
    }
    expect(conflict.status).toBe(409)
    expect(conflict.code).toBe('plugin.extension_id_conflict')

    // Reply/error helpers validate and are host-recognisable.
    expect(ext.reply(201, { a: 1 })).toMatchObject({ __epsPluginResponse: true, kind: 'reply', status: 201, body: { a: 1 } })
    expect(ext.error(409, 'my_code', 'my message', { d: 1 })).toMatchObject({ __epsPluginResponse: true, kind: 'error', status: 409, code: 'my_code', message: 'my message', details: { d: 1 } })
    expect(() => ext.reply(42)).toThrow()
    expect(() => ext.error(400, '', 'msg')).toThrow()

    // Idempotent disposers remove only their own entries; clearOwner removes everything for that owner.
    disposePage()
    disposePage()
    expect(ext.listWebPages().some((p) => p.pluginId === 'unit-one' && p.id === 'unit_page')).toBe(false)
    expect(ext.listWebPages().some((p) => p.pluginId === 'unit-two' && p.id === 'unit_page')).toBe(true)
    // Old disposer of a re-registered entry must not remove the new one.
    const disposePage2 = ext.registerWebPage(owner, { id: 'unit_page', label: 'Unit 2', entry: 'index.html' })
    disposePage()
    expect(ext.listWebPages().some((p) => p.pluginId === 'unit-one' && p.title === 'Unit 2')).toBe(true)
    disposeRoute()
    expect(ext.matchApiRoute('unit-one', 'POST', '/items/abc')).toBeUndefined()
    disposeCmd()
    disposePage2()
    disposeOtherPage()
    disposeOtherCmd()
    // Clear owner releases its id/commands/pages.
    ext.registerWebPage(owner, { id: 'unit_page', label: 'Unit 3', entry: 'index.html' })
    ext.clearOwner(owner.name)
    expect(ext.listWebPages().some((p) => p.pluginId === 'unit-one')).toBe(false)
    // After clearOwner, the id can be claimed by another owner.
    const disposeReclaimed = ext.registerWebPage({ ...otherSameId, id: 'unit-one', name: '@unit/plugin-new' }, { id: 'unit_page', label: 'New Owner', entry: 'index.html' })
    expect(ext.listWebPages().some((p) => p.pluginId === 'unit-one' && p.pluginDisplayName === '@unit/plugin-new')).toBe(true)
    disposeReclaimed()
  })
})
