import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Settings-Pass-2026!'
const PLUGIN = '@set/plugin-settings'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

const SETTINGS_ENTRY = `
export default {
  name: 'settings-demo',
  inject: ['extensions'],
  apply(ctx, config) {
    const owner = config.epsPlugin
    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'prefs', label: '偏好设置页', title: '偏好标题', entry: 'prefs.html' }))
    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'other', label: '其他页', entry: 'other.html' }))
    ctx.effect(() => ctx.extensions.registerSettings(owner, { id: 'general-settings', title: '通用设置', description: '通用设置说明', order: 20, pageId: 'prefs' }))
    ctx.effect(() => ctx.extensions.registerSettings(owner, { id: 'more-settings', title: '更多设置', order: 10, pageId: 'prefs' }))
  },
}
`

interface Creds {
  token: string
}

async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return { token: ((await res.json()) as { accessToken: string }).accessToken }
}

async function api(baseUrl: string, token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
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

describe('plugin settings contributions and /api/ext/settings', () => {
  const dataDir = tempDir('eps-settings-api-')
  let server: RunningServer
  let admin: Creds
  let viewer: Creds
  let editor: Creds
  let operator: Creds

  beforeAll(async () => {
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    admin = await login(server.url)
    for (const [username, role] of [
      ['set-viewer', 'viewer'],
      ['set-editor', 'editor'],
      ['set-operator', 'operator'],
    ] as const) {
      const created = await api(server.url, admin.token, 'POST', '/api/users', { username, displayName: username, password: 'Role-Pass-2026!', role })
      expect(created.status).toBe(201)
    }
    viewer = await login(server.url, 'set-viewer', 'Role-Pass-2026!')
    editor = await login(server.url, 'set-editor', 'Role-Pass-2026!')
    operator = await login(server.url, 'set-operator', 'Role-Pass-2026!')
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  const installSettingsPlugin = async (): Promise<void> => {
    const release = buildRelease(
      [
        {
          name: PLUGIN,
          version: '1.0.0',
          displayName: 'Settings Demo',
          nodes: [],
          entrySource: SETTINGS_ENTRY,
          extraFiles: {
            'web/prefs.html': '<html><body>prefs</body></html>',
            'web/other.html': '<html><body>other</body></html>',
          },
        },
      ],
      { release: 'settings.1' },
    )
    const resolved = await api(server.url, admin.token, 'POST', '/api/plugins/resolve-bundle', { path: release.dir })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    const candidate = resolved.body.plugins[0]
    const installed = await api(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: release.dir,
      package: PLUGIN,
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: candidate.sha256 },
    })
    expect(installed.status, JSON.stringify(installed.body)).toBe(200)
  }

  const listSettings = async (token: Creds | null): Promise<{ status: number; body: any }> => api(server.url, token?.token ?? null, 'GET', '/api/ext/settings')

  it('lists settings sections from active plugins with exact fields, URLs and ordering for every authenticated role; /api/ext/ui stays unchanged', async () => {
    expect((await listSettings(null)).status).toBe(401)
    await installSettingsPlugin()
    // Settings are not pages: /api/ext/ui pages remain unchanged.
    const plugins = await api(server.url, admin.token, 'GET', '/api/plugins')
    expect(plugins.body.items.find((p: any) => p.name === PLUGIN)).toMatchObject({ enabled: true, status: 'active' })
    const ui = await api(server.url, viewer.token, 'GET', '/api/ext/ui')
    expect(ui.status).toBe(200)
    expect(ui.body.items.map((p: any) => `${p.pluginId}:${p.id}`).sort()).toEqual(['settings:other', 'settings:prefs'])

    for (const creds of [admin, viewer, editor, operator]) {
      const res = await listSettings(creds)
      expect(res.status).toBe(200)
      expect(res.body.items.map((s: any) => s.id)).toEqual(['more-settings', 'general-settings'])
      expect(res.body.items[0]).toEqual({
        pluginId: 'settings',
        pluginName: PLUGIN,
        pluginVersion: '1.0.0',
        pluginDisplayName: 'Settings Demo',
        id: 'more-settings',
        title: '更多设置',
        description: '',
        order: 10,
        pageId: 'prefs',
        url: '/api/ext/assets/settings/prefs.html?v=1.0.0',
        path: '/ext/settings/prefs',
        label: '偏好设置页',
      })
      expect(res.body.items[1]).toEqual({
        pluginId: 'settings',
        pluginName: PLUGIN,
        pluginVersion: '1.0.0',
        pluginDisplayName: 'Settings Demo',
        id: 'general-settings',
        title: '通用设置',
        description: '通用设置说明',
        order: 20,
        pageId: 'prefs',
        url: '/api/ext/assets/settings/prefs.html?v=1.0.0',
        path: '/ext/settings/prefs',
        label: '偏好设置页',
      })
      for (const item of res.body.items) {
        expect(Object.keys(item).sort()).toEqual([
          'description',
          'id',
          'label',
          'order',
          'pageId',
          'path',
          'pluginDisplayName',
          'pluginId',
          'pluginName',
          'pluginVersion',
          'title',
          'url',
        ])
      }
    }
  })

  it('hides settings when the referenced page component or plugin is disabled, restores on enable, and clears on uninstall', async () => {
    // Referenced page web component disabled → both sections reference prefs → hidden; enabling restores.
    expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/disable', { name: PLUGIN, component: 'web:prefs' })).status).toBe(200)
    expect((await listSettings(viewer)).body.items).toEqual([])
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.id === 'prefs')).toBe(false)
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/ui')).body.items.some((p: any) => p.id === 'other')).toBe(true)
    expect((await api(server.url, admin.token, 'POST', '/api/plugins/components/enable', { name: PLUGIN, component: 'web:prefs' })).status).toBe(200)
    expect((await listSettings(viewer)).body.items).toHaveLength(2)

    // Parent plugin disabled → settings hidden + ui hidden; re-enable re-registers → both restored.
    expect((await api(server.url, admin.token, 'POST', '/api/plugins/disable', { name: PLUGIN })).status).toBe(200)
    expect((await listSettings(admin)).body.items).toEqual([])
    expect((await api(server.url, admin.token, 'POST', '/api/plugins/enable', { name: PLUGIN })).status).toBe(200)
    expect((await listSettings(admin)).body.items.map((s: any) => s.id)).toEqual(['more-settings', 'general-settings'])
    expect((await listSettings(admin)).body.items[0].url).toContain('?v=1.0.0')

    // Uninstall clears settings and pages.
    expect((await api(server.url, admin.token, 'POST', '/api/plugins/remove', { name: PLUGIN })).status).toBe(204)
    expect((await listSettings(admin)).body.items).toEqual([])
    expect((await api(server.url, viewer.token, 'GET', '/api/ext/ui')).body.items).toEqual([])
  })

  it('validates contributions, supports late page registration, disposers/clearOwner, explicit page.component gating and order sorting', async () => {
    const ext = server.ctx.extensions as any
    const dirA = tempDir('eps-settings-a-')
    const dirB = tempDir('eps-settings-b-')
    for (const [dir, name, display] of [
      [dirA, '@sort/plugin-a', 'Zeta'],
      [dirB, '@sort/plugin-b', 'Alpha'],
    ] as const) {
      mkdirSync(join(dir, 'web'), { recursive: true })
      writeFileSync(join(dir, 'web', 'a.html'), '<html>a</html>')
      writeFileSync(join(dir, 'web', 'b.html'), '<html>b</html>')
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, epscheduler: { displayName: display } }))
    }
    const ownerA = { name: '@sort/plugin-a', version: '1.0.0', id: 'sort-a', dir: dirA, dataDir }
    const ownerB = { name: '@sort/plugin-b', version: '1.0.0', id: 'sort-b', dir: dirB, dataDir }
    try {
      // Unknown/incomplete owner rejected with extension validation style.
      let unknownOwner: any
      try {
        ext.registerSettings({ name: '@sort/incomplete', version: '1.0.0', id: 'x' }, { id: 's', title: 'T', pageId: 'p' })
      } catch (err) {
        unknownOwner = err
      }
      expect(unknownOwner.code).toBe('plugin.extension_invalid')
      expect(unknownOwner.status).toBe(422)

      // Validation errors for id/title/description/order/pageId.
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [{ id: 'Bad Id', title: 'T', pageId: 'p' }, /Settings id/],
        [{ id: 'ok', title: '   ', pageId: 'p' }, /Settings title/],
        [{ id: 'ok', title: 'T', description: 5, pageId: 'p' }, /Settings description/],
        [{ id: 'ok', title: 'T', order: Number.NaN, pageId: 'p' }, /Settings order/],
        [{ id: 'ok', title: 'T', order: '10', pageId: 'p' }, /Settings order/],
        [{ id: 'ok', title: 'T', order: Number.POSITIVE_INFINITY, pageId: 'p' }, /Settings order/],
        [{ id: 'ok', title: 'T', pageId: 'Bad Page' }, /Settings pageId/],
        [null, /Settings contribution must be an object/],
      ]
      for (const [contribution, pattern] of cases) {
        let err: any
        try {
          ext.registerSettings(ownerA, contribution as any)
        } catch (e) {
          err = e
        }
        expect(err, JSON.stringify(contribution)).toBeTruthy()
        expect(err.status).toBe(422)
        expect(err.code).toBe('plugin.extension_invalid')
        expect(String(err.message)).toMatch(pattern)
      }

      // Registration does not require the page to exist; the section appears once the page is registered later.
      const disposeLate = ext.registerSettings(ownerA, { id: 'late-settings', title: ' Late Settings ', description: ' Desc ', order: 50, pageId: 'late' })
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a' && s.id === 'late-settings')).toBe(false)
      // Duplicate settings id within the same owner → conflict (409), even before the page exists.
      let duplicate: any
      try {
        ext.registerSettings(ownerA, { id: 'late-settings', title: 'Duplicate', pageId: 'late' })
      } catch (err) {
        duplicate = err
      }
      expect(duplicate.status).toBe(409)
      expect(duplicate.code).toBe('plugin.extension_conflict')
      expect(String(duplicate.message)).toContain('Settings id "late-settings" is already registered')

      const disposePage = ext.registerWebPage(ownerA, { id: 'late', label: 'Late Page', title: 'Late Title', entry: 'a.html' })
      let listed = ext.listSettings()
      expect(listed).toContainEqual({
        pluginId: 'sort-a',
        pluginName: '@sort/plugin-a',
        pluginVersion: '1.0.0',
        pluginDisplayName: 'Zeta',
        id: 'late-settings',
        title: 'Late Settings',
        description: 'Desc',
        order: 50,
        pageId: 'late',
        url: '/api/ext/assets/sort-a/a.html?v=1.0.0',
        path: '/ext/sort-a/late',
        label: 'Late Page',
      })
      // Same page may back multiple sections; ordering is order asc then pluginDisplayName/pluginName/id.
      const disposeOther = ext.registerSettings(ownerA, { id: 'other-settings', title: 'Other Settings', order: 50, pageId: 'late' })
      const disposePageB = ext.registerWebPage(ownerB, { id: 'bp', label: 'B Page', entry: 'b.html' })
      const disposeSettingsB = ext.registerSettings(ownerB, { id: 'b-settings', title: 'B Settings', order: 50, pageId: 'bp' })
      listed = ext.listSettings()
      const fifty = listed.filter((s: any) => s.order === 50).map((s: any) => `${s.pluginId}:${s.id}`)
      expect(fifty).toEqual(['sort-b:b-settings', 'sort-a:late-settings', 'sort-a:other-settings'])
      expect(listed.filter((s: any) => s.id === 'late-settings' && s.pluginId === 'sort-a')).toHaveLength(1)
      expect(listed.filter((s: any) => s.pageId === 'late').map((s: any) => s.id)).toEqual(['late-settings', 'other-settings'])

      // Disposer is idempotent and removes only its own section; page disposer hides referencing sections until re-registered.
      disposeLate()
      disposeLate()
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a' && s.id === 'late-settings')).toBe(false)
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a' && s.id === 'other-settings')).toBe(true)
      disposePage()
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a')).toBe(false)
      const disposePageAgain = ext.registerWebPage(ownerA, { id: 'late', label: 'Late Page 2', entry: 'a.html' })
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a' && s.id === 'other-settings' && s.label === 'Late Page 2')).toBe(true)

      // Explicit page.component controls gating (not the default web:<pageId>).
      const disposeSpecialPage = ext.registerWebPage(ownerB, { id: 'special', label: 'Special Page', entry: 'b.html', component: 'web:custom' })
      const disposeSpecialSettings = ext.registerSettings(ownerB, { id: 'custom-settings', title: 'Custom Settings', order: 60, pageId: 'special' })
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-b' && s.id === 'custom-settings')).toBe(true)
      ext.setDisabledComponents(ownerB.name, ['web:custom'])
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-b' && s.id === 'custom-settings')).toBe(false)
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-b' && s.id === 'b-settings')).toBe(true)
      ext.setDisabledComponents(ownerB.name, [])
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-b' && s.id === 'custom-settings')).toBe(true)

      // Owner mismatch rejected (existing owner claimed with a different id).
      let mismatch: any
      try {
        ext.registerSettings({ ...ownerA, id: 'other-id' }, { id: 'm', title: 'M', pageId: 'late' })
      } catch (err) {
        mismatch = err
      }
      expect(mismatch.status).toBe(422)
      expect(mismatch.code).toBe('plugin.extension_invalid')

      // clearOwner removes all settings and pages for that owner only.
      ext.clearOwner(ownerA.name)
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-a')).toBe(false)
      expect(ext.listSettings().some((s: any) => s.pluginId === 'sort-b' && s.id === 'b-settings')).toBe(true)
      disposeOther()
      disposePageAgain()
      disposePageB()
      disposeSettingsB()
      disposeSpecialPage()
      disposeSpecialSettings()
    } finally {
      ext.clearOwner(ownerA.name)
      ext.clearOwner(ownerB.name)
    }
  })
})
