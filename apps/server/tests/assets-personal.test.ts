import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Assets-Personal-Pass-2026!'
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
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
  userId: number
  username: string
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; csrfToken: string; user: { id: number; username: string } }
  const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
  const cookie = (setCookies ?? []).map((c) => c.split(';')[0]).join('; ')
  return { token: body.accessToken, csrf: body.csrfToken, cookie, userId: body.user.id, username: body.user.username }
}

async function request(
  baseUrl: string,
  creds: Creds | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(creds ? { authorization: `Bearer ${creds.token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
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

async function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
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
  return { status: res.status, body: parsed, text }
}

const encode = (p: string): string => encodeURIComponent(p)

describe('personal code asset isolation, DELETE and audit', () => {
  const dataDir = tempDir('eps-assets-personal-')
  const assetsDir = join(dataDir, 'assets')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds
  let operator: Creds

  const get = (creds: Creds | null, path: string) => request(server.url, creds, 'GET', `/api/assets/code?path=${encode(path)}`)
  const put = (creds: Creds | null, path: string, content: string, expectedSha256: string | null) =>
    request(server.url, creds, 'PUT', '/api/assets/code', { path, content, expectedSha256 })
  const del = (creds: Creds | null, path: string) => request(server.url, creds, 'DELETE', `/api/assets/code?path=${encode(path)}`)
  const list = (creds: Creds | null) => request(server.url, creds, 'GET', '/api/assets/code/files')
  const userRoot = (creds: Creds, ...segments: string[]): string =>
    join(realpathSync(assetsDir), 'users', String(creds.userId), ...segments)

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
    admin = await login(server.url, 'admin', ADMIN_PASS)
    for (const role of ['viewer', 'operator', 'editor'] as const) {
      const username = `personal-${role}`
      const created = await request(server.url, admin, 'POST', '/api/users', {
        username,
        displayName: role,
        password: 'Role-Pass-2026!',
        role,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const creds = await login(server.url, username, 'Role-Pass-2026!')
      if (role === 'viewer') viewer = creds
      else if (role === 'operator') operator = creds
      else editor = creds
    }
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('isolates same-named files per user, allows every role to CRUD own files, and leaks nothing across users (including admin)', async () => {
    // Anonymous 401 for all four routes.
    expect((await list(null)).status).toBe(401)
    expect((await get(null, 'x.py')).status).toBe(401)
    expect((await put(null, 'x.py', 'x', null)).status).toBe(401)
    expect((await del(null, 'x.py')).status).toBe(401)

    // Each role creates the same logical path with distinct content and only sees its own.
    for (const creds of [viewer, operator, editor, admin]) {
      const content = `// owner:${creds.username}:${creds.userId}\n`
      const created = await put(creds, 'shared/app.js', content, null)
      expect(created.status, `${creds.username}: ${JSON.stringify(created.body)}`).toBe(200)
      expect(created.body.path).toBe('shared/app.js')
      const own = await get(creds, 'shared/app.js')
      expect(own.status).toBe(200)
      expect(own.body.content).toBe(content)
      expect(readFileSync(userRoot(creds, 'shared', 'app.js'), 'utf8')).toBe(content)
      expect(existsSync(join(realpathSync(assetsDir), 'shared', 'app.js'))).toBe(false)
    }
    for (const creds of [viewer, operator, editor, admin]) {
      const listed = await list(creds)
      expect(listed.status).toBe(200)
      expect(listed.body.items.map((i: any) => i.path)).toEqual(['shared/app.js'])
      expect(Object.keys(listed.body.items[0]).sort()).toEqual(['bytes', 'modifiedAt', 'path'])
    }

    // Editor-only file: admin GET/DELETE see 404, never the editor's bytes, and cannot modify it.
    const editorFile = await put(editor, 'editor-only.py', 'editor secret = 1\n', null)
    expect(editorFile.status).toBe(200)
    const editorSha = sha256('editor secret = 1\n')
    for (const creds of [admin, viewer, operator]) {
      const crossGet = await get(creds, 'editor-only.py')
      expect(crossGet.status).toBe(404)
      expect(crossGet.body.error.code).toBe('asset_not_found')
      expect(JSON.stringify(crossGet.body)).not.toContain('editor secret')
      const crossDel = await del(creds, 'editor-only.py')
      expect(crossDel.status).toBe(404)
      expect(crossDel.body.error.code).toBe('asset_not_found')
    }
    // Admin PUT against its own (missing) scope with the editor's sha conflicts; editor's file is untouched.
    const crossPut = await put(admin, 'editor-only.py', 'admin overwrite\n', editorSha)
    expect(crossPut.status).toBe(409)
    expect(crossPut.body.error.code).toBe('asset_conflict')
    expect(crossPut.body.error.details).toMatchObject({ reason: 'missing' })
    expect((await get(editor, 'editor-only.py')).body.content).toBe('editor secret = 1\n')
    // Admin can create its own independent file at the same logical path; editor still sees its own content.
    expect((await put(admin, 'editor-only.py', 'admin own copy\n', null)).status).toBe(200)
    expect((await get(admin, 'editor-only.py')).body.content).toBe('admin own copy\n')
    expect((await get(editor, 'editor-only.py')).body.content).toBe('editor secret = 1\n')
    // user-id/username path prefixes are just ordinary relative paths inside the caller's own scope.
    for (const p of [`users/${editor.userId}/editor-only.py`, `users/editor/editor-only.py`]) {
      const prefixed = await get(admin, p)
      expect(prefixed.status).toBe(404)
      expect(prefixed.body.error.code).toBe('asset_not_found')
      const prefixedDel = await del(admin, p)
      expect(prefixedDel.status).toBe(404)
    }
    expect((await get(editor, 'editor-only.py')).body.content).toBe('editor secret = 1\n')

    // viewer/operator own DELETE works (read capability includes delete for own files).
    for (const creds of [viewer, operator]) {
      expect((await del(creds, 'shared/app.js')).status).toBe(204)
      expect((await get(creds, 'shared/app.js')).status).toBe(404)
      expect((await list(creds)).body.items).toEqual([])
      // Other users' same-named file remains.
      expect((await get(admin, 'shared/app.js')).status).toBe(200)
    }
    // Editor still sees only its own files.
    expect((await list(editor)).body.items.map((i: any) => i.path).sort()).toEqual(['editor-only.py', 'shared/app.js'])
  })

  it('enforces CSRF for cookie PUT/DELETE, validates DELETE paths/extensions/symlinks and audits successful deletes only', async () => {
    const root = userRoot(viewer)
    mkdirSync(root, { recursive: true })

    // Cookie PUT requires CSRF; without it nothing is written.
    const cookiePutNoCsrf = await rawRequest(server.url, 'PUT', '/api/assets/code', { cookie: viewer.cookie }, { path: 'cookie/a.py', content: 'a\n', expectedSha256: null })
    expect(cookiePutNoCsrf.status).toBe(403)
    expect(cookiePutNoCsrf.body.error.code).toBe('csrf_failed')
    expect(existsSync(join(root, 'cookie', 'a.py'))).toBe(false)
    const cookiePut = await rawRequest(
      server.url,
      'PUT',
      '/api/assets/code',
      { cookie: viewer.cookie, 'x-csrf-token': viewer.csrf },
      { path: 'cookie/a.py', content: 'a\n', expectedSha256: null },
    )
    expect(cookiePut.status, JSON.stringify(cookiePut.body)).toBe(200)
    // Cookie DELETE requires CSRF; wrong/missing token leaves file intact.
    const noCsrfDel = await rawRequest(server.url, 'DELETE', `/api/assets/code?path=${encode('cookie/a.py')}`, { cookie: viewer.cookie })
    expect(noCsrfDel.status).toBe(403)
    expect(noCsrfDel.body.error.code).toBe('csrf_failed')
    expect(existsSync(join(root, 'cookie', 'a.py'))).toBe(true)
    const wrongCsrfDel = await rawRequest(
      server.url,
      'DELETE',
      `/api/assets/code?path=${encode('cookie/a.py')}`,
      { cookie: viewer.cookie, 'x-csrf-token': 'wrong' },
    )
    expect(wrongCsrfDel.status).toBe(403)
    expect(existsSync(join(root, 'cookie', 'a.py'))).toBe(true)
    const okCookieDel = await rawRequest(
      server.url,
      'DELETE',
      `/api/assets/code?path=${encode('cookie/a.py')}`,
      { cookie: viewer.cookie, 'x-csrf-token': viewer.csrf },
    )
    expect(okCookieDel.status).toBe(204)
    expect(okCookieDel.text).toBe('')
    expect(existsSync(join(root, 'cookie', 'a.py'))).toBe(false)

    // Successful Bearer DELETE: 204 with empty body, file removed, GET 404; second delete 404.
    const adminRoot = join(realpathSync(assetsDir), 'users', String(admin.userId))
    mkdirSync(join(adminRoot, 'jobs'), { recursive: true })
    writeFileSync(join(adminRoot, 'jobs', 'del.py'), 'del = 1\n')
    const deleted = await rawRequest(server.url, 'DELETE', `/api/assets/code?path=${encode('jobs/del.py')}`, { authorization: `Bearer ${admin.token}` })
    expect(deleted.status).toBe(204)
    expect(deleted.text).toBe('')
    expect(existsSync(join(adminRoot, 'jobs', 'del.py'))).toBe(false)
    expect((await get(admin, 'jobs/del.py')).status).toBe(404)
    expect((await get(admin, 'jobs/del.py')).body.error.code).toBe('asset_not_found')
    expect((await del(admin, 'jobs/del.py')).status).toBe(404)

    // Query/path validation.
    expect((await request(server.url, admin, 'DELETE', '/api/assets/code')).status).toBe(400)
    expect((await request(server.url, admin, 'DELETE', '/api/assets/code')).body.error.code).toBe('invalid_request')
    expect((await request(server.url, admin, 'DELETE', '/api/assets/code?path=5')).body.error.code).toBe('asset_unsupported_type')
    for (const bad of ['../x.py', 'a/../b.py', 'a\\b.py', 'CON.py', 'a:b.py', 'dir/file.py.', '/tmp/x.py']) {
      const res = await del(admin, bad)
      expect(res.status, `DELETE ${JSON.stringify(bad)}: ${JSON.stringify(res.body)}`).toBe(400)
      expect(res.body.error.code).toBe('invalid_asset_path')
    }
    // Unsupported extension → 422 (even if missing); non-code files are never deleted by this API.
    writeFileSync(join(adminRoot, 'notes.txt'), 'keep\n')
    const badExt = await del(admin, 'notes.txt')
    expect(badExt.status).toBe(422)
    expect(badExt.body.error.code).toBe('asset_unsupported_type')
    expect(readFileSync(join(adminRoot, 'notes.txt'), 'utf8')).toBe('keep\n')
    expect((await del(admin, 'missing.py')).body.error.code).toBe('asset_not_found')

    // Symlinks (file/dir, inside/outside): DELETE refuses without touching targets.
    const outsideDir = tempDir('eps-personal-outside-')
    writeFileSync(join(outsideDir, 'secret.py'), 'outside\n')
    writeFileSync(join(adminRoot, 'jobs', 'target.py'), 'target\n')
    symlinkSync(join(adminRoot, 'jobs', 'target.py'), join(adminRoot, 'jobs', 'link.py'))
    mkdirSync(join(adminRoot, 'ops'), { recursive: true })
    writeFileSync(join(adminRoot, 'ops', 'real.py'), 'ops\n')
    symlinkSync(join(adminRoot, 'ops'), join(adminRoot, 'jobs', 'linkdir'))
    symlinkSync(join(outsideDir, 'secret.py'), join(adminRoot, 'outside.py'))
    for (const p of ['jobs/link.py', 'jobs/linkdir/real.py', 'outside.py']) {
      const res = await del(admin, p)
      expect(res.status, `DELETE symlink ${p}: ${JSON.stringify(res.body)}`).toBe(400)
      expect(res.body.error.code).toBe('invalid_asset_path')
    }
    expect(readFileSync(join(adminRoot, 'jobs', 'target.py'), 'utf8')).toBe('target\n')
    expect(readFileSync(join(adminRoot, 'ops', 'real.py'), 'utf8')).toBe('ops\n')
    expect(readFileSync(join(outsideDir, 'secret.py'), 'utf8')).toBe('outside\n')

    // Directory / intermediate-file targets are not regular files.
    mkdirSync(join(adminRoot, 'folder.py'), { recursive: true })
    expect((await del(admin, 'folder.py')).body.error.code).toBe('invalid_asset_path')
    expect(existsSync(join(adminRoot, 'folder.py'))).toBe(true)
    writeFileSync(join(adminRoot, 'plain.py'), 'plain\n')
    expect((await del(admin, 'plain.py/child.py')).status).toBe(400)
    expect((await del(admin, 'plain.py/child.py')).body.error.code).toBe('invalid_asset_path')
    expect(readFileSync(join(adminRoot, 'plain.py'), 'utf8')).toBe('plain\n')

    // Audit: exactly one asset.delete entry for the successful delete with target/details and actor; failures add none.
    const audits = await request(server.url, admin, 'GET', '/api/system/audits?action=asset.delete&size=100')
    expect(audits.status).toBe(200)
    const entries = audits.body.items.filter((a: any) => a.target === 'jobs/del.py')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: 'admin', action: 'asset.delete', target: 'jobs/del.py', details: { path: 'jobs/del.py' } })
    expect(typeof entries[0].ip).toBe('string')
    expect(Object.keys(entries[0].details)).toEqual(['path'])
    expect(audits.body.items.some((a: any) => a.details?.path === 'notes.txt')).toBe(false)
    expect(audits.body.items.some((a: any) => a.details?.path === 'jobs/link.py')).toBe(false)
    // Cookie delete audit uses the caller's username too.
    const viewerAudits = await request(server.url, admin, 'GET', '/api/system/audits?action=asset.delete&size=100')
    expect(viewerAudits.body.items.some((a: any) => a.actor === viewer.username && a.target === 'cookie/a.py')).toBe(true)

    // Component gating: disabling api:assets (after its dependents) removes GET/PUT/list/DELETE.
    for (const [name, component] of [
      ['@epscheduler/plugin-assets', 'web:files'],
      ['@epscheduler/plugin-jobs', 'web:job-editor'],
      ['@epscheduler/plugin-assets', 'api:assets'],
    ] as const) {
      const res = await request(server.url, admin, 'POST', '/api/plugins/components/disable', { name, component })
      expect(res.status, `${name} ${component}`).toBe(200)
    }
    expect((await get(admin, 'plain.py')).status).toBe(404)
    expect((await put(admin, 'x.py', 'x', null)).status).toBe(404)
    expect((await list(admin)).status).toBe(404)
    expect((await del(admin, 'plain.py')).status).toBe(404)
    for (const [name, component] of [
      ['@epscheduler/plugin-assets', 'api:assets'],
      ['@epscheduler/plugin-assets', 'web:files'],
      ['@epscheduler/plugin-jobs', 'web:job-editor'],
    ] as const) {
      expect((await request(server.url, admin, 'POST', '/api/plugins/components/enable', { name, component })).status).toBe(200)
    }
    expect((await get(admin, 'plain.py')).status).toBe(200)
  })
})
