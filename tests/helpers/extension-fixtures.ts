/**
 * 通用插件扩展（插件 v2）夹具：生成带 Web 页面/静态资源/HTTP API/CLI 命令的离线插件 release。
 * 不 import 产品实现；插件入口按契约使用 config.epsPlugin + ctx.extensions。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRelease, type BuiltRelease, type FixturePluginSpec } from './plugin-fixtures.ts'

export interface ExtensionFixtureOptions {
  /** 默认 @fixture/plugin-demo（派生 pluginId=demo） */
  packageName?: string
  version?: string
  displayName?: string
  /** 默认 true；false 时只注册 API/CLI（不注册 Web 页面），用于验证 assets 不可用 */
  withPages?: boolean
  /** 自定义额外 web/ 文件（与默认夹具合并/覆盖） */
  extraWebFiles?: Record<string, string>
  /** 指定 release 目录（省略则临时目录，cleanup 时清理） */
  dir?: string
  release?: string
}

export interface ExtensionFixture {
  release: BuiltRelease
  dir: string
  commit: string
  pluginName: string
  pluginVersion: string
  pluginId: string
  tarballName: string
  tarballPath: string
  sha256: string
  /** 默认夹具暴露的页面/路由/命令名，便于断言 */
  pages: string[]
  apiRoutes: string[]
  cliCommands: string[]
  cleanup: () => void
}

/** 按契约从包名派生 pluginId（最后一段去 eps-plugin-/plugin- 前缀，非字母数字→-，小写）。 */
export function pluginIdFromName(name: string): string {
  const last = name.split('/').pop() ?? name
  const stripped = last.replace(/^(?:eps-plugin-|plugin-)/, '')
  return stripped.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plugin'
}

export const EXTENSION_DEFAULT_PAGES: [string, string, string, string][] = [
  ['home', '演示页', '演示扩展', 'index.html'],
  ['second', '第二页', '第二页标题', 'sub/page.html'],
]

export const EXTENSION_DEFAULT_CLI = ['echo', 'fail', 'err', 'noop']

export function defaultExtensionWebFiles(): Record<string, string> {
  return {
    'web/index.html':
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Demo Extension</title>' +
      '<link rel="stylesheet" href="/api/ext/assets/demo/style.css"></head><body>' +
      '<main id="demo-root"><h1>演示扩展页面</h1><p data-testid="demo-marker">demo-extension-home-marker</p></main>' +
      '<script src="/api/ext/assets/demo/app.js"></script></body></html>\n',
    'web/sub/page.html':
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Second Page</title></head><body>' +
      '<p data-testid="demo-second-marker">demo-extension-second-marker</p></body></html>\n',
    'web/app.js': "window.__demoExtension = 'demo-extension-js-marker'\n",
    'web/style.css': '/* demo-extension-css-marker */\nbody { font-family: sans-serif; }\n',
    'web/data.json': '{"fixture":"demo-json-marker"}\n',
    'web/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>\n',
    'web/note.txt': 'demo-txt-marker\n',
    'web/unsupported.bin': 'demo-binary-marker\n',
  }
}

function buildEntrySource(pluginName: string, withPages: boolean): string {
  const lines: string[] = [
    `const PLUGIN_NAME = ${JSON.stringify(pluginName)}`,
    'export default {',
    '  name: PLUGIN_NAME,',
    "  inject: ['extensions'],",
    '  apply(ctx, config) {',
    "    const owner = config && config.epsPlugin",
    "    if (!owner) throw new Error('epsPlugin config is required')",
    '    const ex = ctx.extensions',
  ]
  if (withPages) {
    for (const [id, label, title, entry] of EXTENSION_DEFAULT_PAGES) {
      lines.push(
        `    ctx.effect(() => ex.registerWebPage(owner, { id: ${JSON.stringify(id)}, label: ${JSON.stringify(label)}, title: ${JSON.stringify(title)}, entry: ${JSON.stringify(entry)} }))`,
      )
    }
  }
  lines.push(
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/ping', capability: 'read', handler: (c) => ({ plugin: 'demo', user: c.user.username, role: c.user.role, query: c.query, csrf: typeof c.csrfToken }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/me', capability: 'read', handler: (c) => ({ id: c.user.id, username: c.user.username, role: c.user.role }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/items/:id', capability: 'read', handler: (c) => ({ params: c.params, query: c.query, user: c.user.username }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/admin', capability: 'admin', handler: (c) => ({ admin: true, user: c.user.username }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'POST', path: '/run', capability: 'run', handler: (c) => ({ ran: true, body: c.body, user: c.user.username, csrf: typeof c.csrfToken }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'POST', path: '/echo', capability: 'edit', handler: (c) => ({ echo: c.body, user: c.user.username, csrf: typeof c.csrfToken }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'PATCH', path: '/items/:id', capability: 'edit', handler: (c) => ex.reply(200, { updated: c.params.id, body: c.body }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'DELETE', path: '/items/:id', capability: 'edit', handler: (c) => ex.reply(204) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/reply', capability: 'read', handler: () => ex.reply(202, { accepted: true }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/reply-no-body', capability: 'read', handler: () => ex.reply(204) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/error', capability: 'read', handler: () => ex.error(418, 'demo_error', 'Demo error', { x: 1 }) }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/error-no-details', capability: 'read', handler: () => ex.error(409, 'demo_conflict', 'Conflict') }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/throw', capability: 'read', handler: () => { throw new Error('boom secret stack token') } }))",
    "    ctx.effect(() => ex.registerApiRoute(owner, { method: 'GET', path: '/undefined', capability: 'read', handler: () => undefined }))",
    "    ctx.effect(() => ex.registerCliCommand(owner, { name: 'echo', summary: 'Echo arguments back', usage: 'eps ext demo echo <text...>', handler: (c) => ({ plugin: 'demo', command: 'echo', args: c.args, user: c.user.username, csrf: typeof c.csrfToken }) }))",
    "    ctx.effect(() => ex.registerCliCommand(owner, { name: 'fail', handler: () => { throw new Error('cli boom secret') } }))",
    "    ctx.effect(() => ex.registerCliCommand(owner, { name: 'err', summary: 'Return an extension error', handler: (c) => ex.error(422, 'demo_cli_error', 'Bad CLI args', { args: c.args }) }))",
    "    ctx.effect(() => ex.registerCliCommand(owner, { name: 'noop', handler: () => ex.reply(204) }))",
    '  },',
    '}',
    '',
  )
  return lines.join('\n')
}

export function buildExtensionFixture(options: ExtensionFixtureOptions = {}): ExtensionFixture {
  const packageName = options.packageName ?? '@fixture/plugin-demo'
  const version = options.version ?? '1.0.0'
  const displayName = options.displayName ?? 'Demo Extension Fixture'
  const withPages = options.withPages !== false
  const pluginId = pluginIdFromName(packageName)
  const ownedDir = options.dir === undefined
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'eps-ext-fixture-'))
  const webFiles = { ...defaultExtensionWebFiles(), ...(options.extraWebFiles ?? {}) }
  const spec: FixturePluginSpec = {
    name: packageName,
    version,
    displayName,
    description: 'Generic plugin extension fixture with web pages, API routes and CLI commands',
    permissions: [],
    nodes: [],
    entrySource: buildEntrySource(packageName, withPages),
    extraFiles: webFiles,
  }
  const release = buildRelease([spec], { dir, release: options.release ?? `fixture.ext.${version}` })
  const built = release.plugins[0]!
  return {
    release,
    dir,
    commit: release.index.commit,
    pluginName: packageName,
    pluginVersion: version,
    pluginId,
    tarballName: built.tarball,
    tarballPath: built.tarballPath,
    sha256: built.sha256,
    pages: withPages ? EXTENSION_DEFAULT_PAGES.map(([id]) => id) : [],
    apiRoutes: ['GET /ping', 'GET /me', 'GET /items/:id', 'GET /admin', 'POST /run', 'POST /echo', 'PATCH /items/:id', 'DELETE /items/:id'],
    cliCommands: EXTENSION_DEFAULT_CLI,
    cleanup: () => {
      if (ownedDir) rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 通过真实 API 安装 fixture release（resolve-bundle → install-bundle expected commit/sha256）。 */
export async function installExtensionFixture(
  admin: {
    post: (path: string, body?: unknown, options?: any) => Promise<{ status: number; body: any; text: string }>
  },
  fixture: { dir: string; pluginName: string },
): Promise<{ status: number; body: any; text: string }> {
  const resolved = await admin.post('/api/plugins/resolve-bundle', { path: fixture.dir })
  if (resolved.status !== 200) throw new Error(`resolve-bundle 失败：HTTP ${resolved.status} ${JSON.stringify(resolved.body)}`)
  const candidate = resolved.body.plugins.find((p: any) => p.name === fixture.pluginName)
  if (!candidate) throw new Error(`resolve-bundle 未返回 ${fixture.pluginName}`)
  return admin.post('/api/plugins/install-bundle', {
    path: fixture.dir,
    package: fixture.pluginName,
    confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
  })
}

export type { FixturePluginSpec }
export { buildRelease }
export { join as joinPath }
