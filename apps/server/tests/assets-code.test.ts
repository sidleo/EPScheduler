import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Assets-Code-Pass-2026!'
const MAX = 512 * 1024
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

interface Creds {
  token: string
  csrf: string
  cookie: string
  userId: number
}

async function login(baseUrl: string, username: string, password: string): Promise<Creds> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const body = (await res.json()) as { accessToken: string; csrfToken: string; user: { id: number } }
  const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
  const cookie = (setCookies ?? []).map((c) => c.split(';')[0]).join('; ')
  return { token: body.accessToken, csrf: body.csrfToken, cookie, userId: body.user.id }
}

async function request(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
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
  return { status: res.status, body: parsed }
}

async function rawRequest(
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

describe('code assets online editor API (/api/assets/code)', () => {
  const dataDir = tempDir('eps-assets-code-data-')
  const assetsDir = join(dataDir, 'assets')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds
  let operator: Creds

  const userRoot = (creds: Creds, ...segments: string[]): string =>
    join(realpathSync(assetsDir), 'users', String(creds.userId), ...segments)
  const ensureUserRoot = (creds: Creds): string => {
    const root = userRoot(creds)
    mkdirSync(root, { recursive: true })
    return root
  }
  const deleteAsset = (creds: Creds, path: string) => request(server.url, creds.token, 'DELETE', `/api/assets/code?path=${encodeURIComponent(path)}`)
  const getAsset = (token: string, path: string) => request(server.url, token, 'GET', `/api/assets/code?path=${encodeURIComponent(path)}`)
  const putAsset = (token: string, payload: unknown) => request(server.url, token, 'PUT', '/api/assets/code', payload)
  const putOk = async (token: string, path: string, content: string, expectedSha256: string | null) => {
    const res = await putAsset(token, { path, content, expectedSha256 })
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200)
    return res.body
  }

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
      const created = await request(server.url, admin.token, 'POST', '/api/users', {
        username: `asset-${role}`,
        displayName: role,
        password: 'Role-Pass-2026!',
        role,
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const creds = await login(server.url, `asset-${role}`, 'Role-Pass-2026!')
      if (role === 'viewer') viewer = creds
      else if (role === 'operator') operator = creds
      else editor = creds
    }
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('enforces auth, read capability for all roles, CSRF on cookie writes and personal isolation', async () => {
    // Anonymous: GET/PUT/list/DELETE all 401, nothing written.
    expect((await rawRequest(server.url, 'GET', '/api/assets/code?path=jobs/x.py', {})).status).toBe(401)
    expect((await rawRequest(server.url, 'GET', '/api/assets/code/files', {})).status).toBe(401)
    const anonPut = await rawRequest(server.url, 'PUT', '/api/assets/code', {}, { path: 'jobs/x.py', content: 'x', expectedSha256: null })
    expect(anonPut.status).toBe(401)
    expect(anonPut.body.error.code).toBe('unauthenticated')
    expect((await rawRequest(server.url, 'DELETE', '/api/assets/code?path=jobs/x.py', {})).status).toBe(401)
    expect(existsSync(userRoot(admin, 'jobs/x.py'))).toBe(false)

    // Every authenticated role (viewer/operator/editor/admin) can manage its own files; no more 403.
    for (const creds of [viewer, operator]) {
      const content = `own-${creds.userId}\n`
      const own = await putAsset(creds.token, { path: 'jobs/x.py', content, expectedSha256: null })
      expect(own.status, `${creds.userId}: ${JSON.stringify(own.body)}`).toBe(200)
      expect((await getAsset(creds.token, 'jobs/x.py')).body.content).toBe(content)
      expect((await request(server.url, creds.token, 'GET', '/api/assets/code/files')).body.items.map((i: any) => i.path)).toEqual(['jobs/x.py'])
      // Cookie write needs CSRF even for read-capability roles; with the token it succeeds.
      const cookieOwn = await rawRequest(
        server.url,
        'PUT',
        '/api/assets/code',
        { cookie: creds.cookie, 'x-csrf-token': creds.csrf },
        { path: 'jobs/x-cookie.py', content, expectedSha256: null },
      )
      expect(cookieOwn.status, JSON.stringify(cookieOwn.body)).toBe(200)
      expect((await getAsset(creds.token, 'jobs/x-cookie.py')).body.content).toBe(content)
    }

    // Cookie writes require x-csrf-token; GET never needs CSRF.
    const noCsrf = await rawRequest(server.url, 'PUT', '/api/assets/code', { cookie: admin.cookie }, { path: 'csrf/one.py', content: '# one\n', expectedSha256: null })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const wrongCsrf = await rawRequest(
      server.url,
      'PUT',
      '/api/assets/code',
      { cookie: admin.cookie, 'x-csrf-token': 'wrong-token' },
      { path: 'csrf/one.py', content: '# one\n', expectedSha256: null },
    )
    expect(wrongCsrf.status).toBe(403)
    expect(wrongCsrf.body.error.code).toBe('csrf_failed')
    expect(existsSync(userRoot(admin, 'csrf/one.py'))).toBe(false)
    const withCsrf = await rawRequest(
      server.url,
      'PUT',
      '/api/assets/code',
      { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
      { path: 'csrf/one.py', content: '# one\n', expectedSha256: null },
    )
    expect(withCsrf.status, JSON.stringify(withCsrf.body)).toBe(200)
    expect(withCsrf.body.created).toBe(true)
    const cookieGet = await rawRequest(server.url, 'GET', `/api/assets/code?path=${encodeURIComponent('csrf/one.py')}`, { cookie: admin.cookie })
    expect(cookieGet.status).toBe(200)
    expect(cookieGet.body.content).toBe('# one\n')

    // Bearer needs no CSRF; editor/admin can each read/write their own files, but never each other's.
    const editorPut = await putAsset(editor.token, { path: 'csrf/editor.py', content: 'x = 1\n', expectedSha256: null })
    expect(editorPut.status, JSON.stringify(editorPut.body)).toBe(200)
    expect((await getAsset(editor.token, 'csrf/editor.py')).status).toBe(200)
    expect((await getAsset(admin.token, 'csrf/editor.py')).status).toBe(404)
    expect((await getAsset(admin.token, 'csrf/editor.py')).body.error.code).toBe('asset_not_found')
    expect((await getAsset(editor.token, 'csrf/one.py')).status).toBe(404)
    expect((await getAsset(editor.token, 'csrf/one.py')).body.error.code).toBe('asset_not_found')
    const editorCookie = await rawRequest(
      server.url,
      'PUT',
      '/api/assets/code',
      { cookie: editor.cookie, 'x-csrf-token': editor.csrf },
      { path: 'csrf/editor-cookie.py', content: 'x = 2\n', expectedSha256: null },
    )
    expect(editorCookie.status, JSON.stringify(editorCookie.body)).toBe(200)
    expect(existsSync(userRoot(editor, 'csrf/editor-cookie.py'))).toBe(true)
    expect(existsSync(userRoot(admin, 'csrf/editor-cookie.py'))).toBe(false)
  })

  it('creates nested assets, reads them back, requires matching sha256 to overwrite and validates the body', async () => {
    const edRoot = ensureUserRoot(editor)
    const rel = 'jobs/nested/etl.py'
    const content = 'def main(params):\n    return {"ok": True}\n'
    const created = await putOk(editor.token, rel, content, null)
    expect(Object.keys(created).sort()).toEqual(['bytes', 'created', 'path', 'sha256'])
    expect(created).toEqual({ path: rel, sha256: sha256(content), bytes: Buffer.byteLength(content), created: true })
    expect(readFileSync(join(edRoot, rel), 'utf8')).toBe(content)

    const read = await getAsset(editor.token, rel)
    expect(read.status).toBe(200)
    expect(Object.keys(read.body).sort()).toEqual(['bytes', 'content', 'path', 'sha256'])
    expect(read.body).toEqual({ path: rel, content, sha256: sha256(content), bytes: Buffer.byteLength(content) })

    // Stale/wrong sha and null-on-existing are conflicts, never silent overwrites.
    const wrong = await putAsset(editor.token, { path: rel, content: 'overwritten', expectedSha256: '0'.repeat(64) })
    expect(wrong.status).toBe(409)
    expect(wrong.body.error.code).toBe('asset_conflict')
    expect(readFileSync(join(edRoot, rel), 'utf8')).toBe(content)
    const nullExisting = await putAsset(editor.token, { path: rel, content: 'nope', expectedSha256: null })
    expect(nullExisting.status).toBe(409)
    expect(nullExisting.body.error.code).toBe('asset_conflict')
    expect(readFileSync(join(edRoot, rel), 'utf8')).toBe(content)

    // Overwrite with the exact current sha succeeds; the old sha becomes stale.
    const content2 = 'def main(params):\n    return {"ok": False}\n'
    const updated = await putOk(editor.token, rel, content2, created.sha256)
    expect(updated).toEqual({ path: rel, sha256: sha256(content2), bytes: Buffer.byteLength(content2), created: false })
    const stale = await putAsset(editor.token, { path: rel, content: 'again', expectedSha256: created.sha256 })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('asset_conflict')
    expect((await getAsset(editor.token, rel)).body.content).toBe(content2)

    // Expected sha for a missing file is a conflict and does not create directories/files.
    const missingWithSha = await putAsset(editor.token, { path: 'ghost/project/none.py', content: 'x', expectedSha256: 'a'.repeat(64) })
    expect(missingWithSha.status).toBe(409)
    expect(missingWithSha.body.error.code).toBe('asset_conflict')
    expect(existsSync(join(edRoot, 'ghost'))).toBe(false)

    // GET missing file -> 404 asset_not_found.
    const missing = await getAsset(admin.token, 'jobs/missing.py')
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('asset_not_found')

    // Body validation: expectedSha256 key is mandatory and must be null or 64 lowercase hex.
    const missingKey = await putAsset(editor.token, { path: 'body/x.py', content: 'x' })
    expect(missingKey.status).toBe(400)
    expect(missingKey.body.error.code).toBe('invalid_request')
    for (const badExpected of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), 123, undefined]) {
      const payload: any = { path: 'body/x.py', content: 'x', expectedSha256: badExpected }
      if (badExpected === undefined) delete payload.expectedSha256
      const res = await putAsset(editor.token, payload)
      expect(res.status, JSON.stringify(badExpected)).toBe(400)
      expect(res.body.error.code).toBe('invalid_request')
    }
    for (const badBody of [
      { path: 'body/x.py', content: 123, expectedSha256: null },
      { path: 'body/x.py', expectedSha256: null },
      { path: 5, content: 'x', expectedSha256: null },
      [],
      null,
    ]) {
      const res = await putAsset(editor.token, badBody)
      expect(res.status, JSON.stringify(badBody)).toBe(400)
      expect(res.body.error.code).toBe('invalid_request')
    }
    expect(existsSync(join(edRoot, 'body'))).toBe(false)
    // GET query validation
    expect((await request(server.url, admin.token, 'GET', '/api/assets/code')).status).toBe(400)
    const emptyPath = await getAsset(admin.token, '   ')
    expect(emptyPath.status).toBe(400)
    expect(emptyPath.body.error.code).toBe('invalid_asset_path')

    // Allowed extensions (case-insensitive) and empty/BOM/Unicode content round-trips.
    for (const ext of ['.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.PY']) {
      const p = ext === '.PY' ? 'extensions/upper.PY' : `extensions/file${ext}`
      const body = `// ${ext}\n`
      const res = await putOk(editor.token, p, body, null)
      expect(res.path).toBe(p)
      expect(res.created).toBe(true)
      const got = await getAsset(editor.token, p)
      expect(got.status).toBe(200)
      expect(got.body.content).toBe(body)
    }
    const empty = await putOk(editor.token, 'extensions/empty.py', '', null)
    expect(empty).toEqual({ path: 'extensions/empty.py', sha256: EMPTY_SHA, bytes: 0, created: true })
    const emptyRead = await getAsset(editor.token, 'extensions/empty.py')
    expect(emptyRead.body).toEqual({ path: 'extensions/empty.py', content: '', sha256: EMPTY_SHA, bytes: 0 })
    const unicode = 'print("你好 🚀")\n'
    const unicodeRes = await putOk(editor.token, 'extensions/unicode.py', unicode, null)
    expect(unicodeRes.bytes).toBe(Buffer.byteLength(unicode, 'utf8'))
    expect(unicodeRes.sha256).toBe(sha256(unicode))
    expect((await getAsset(editor.token, 'extensions/unicode.py')).body.content).toBe(unicode)
    const bom = '\uFEFFprint(1)\n'
    const bomRes = await putOk(editor.token, 'extensions/bom.py', bom, null)
    expect(bomRes.bytes).toBe(Buffer.byteLength(bom, 'utf8'))
    const bomRead = await getAsset(editor.token, 'extensions/bom.py')
    expect(bomRead.body.content).toBe(bom)
    expect(bomRead.body.sha256).toBe(bomRes.sha256)

    // Unsupported extensions are rejected for both GET and PUT.
    for (const p of ['notes.txt', 'config.json', 'README.md', 'script.sh', 'Makefile', 'noext']) {
      if (p === 'notes.txt' || p === 'Makefile') writeFileSync(join(edRoot, p), 'content')
      const g = await getAsset(editor.token, p)
      expect(g.status, `GET ${p}`).toBe(422)
      expect(g.body.error.code).toBe('asset_unsupported_type')
      const putRes = await putAsset(editor.token, { path: p, content: 'x', expectedSha256: null })
      expect(putRes.status, `PUT ${p}`).toBe(422)
      expect(putRes.body.error.code).toBe('asset_unsupported_type')
    }
  })

  it('rejects invalid paths, traversal, Windows reserved names, symlinks and non-regular targets', async () => {
    const edRoot = ensureUserRoot(editor)
    const invalidPaths = [
      '/tmp/evil.py',
      'C:/evil.py',
      'C:evil.py',
      '~/evil.py',
      'a\\b.py',
      '../escape.py',
      'a/../b.py',
      './a.py',
      'a/./b.py',
      'a//b.py',
      'dir/',
      'bad\u0000name.py',
      'trail./x.py',
      'trail /x.py',
      'CON.py',
      'con.txt',
      'aux/x.py',
      'COM1.txt',
      'lpt9.py',
      'nul.py',
      'prn.py',
      'a:b.py',
      'dir/file.py.',
    ]
    for (const p of invalidPaths) {
      const put = await putAsset(editor.token, { path: p, content: 'x', expectedSha256: null })
      expect(put.status, `PUT ${JSON.stringify(p)}: ${JSON.stringify(put.body)}`).toBe(400)
      expect(put.body.error.code).toBe('invalid_asset_path')
      const get = await getAsset(editor.token, p)
      expect(get.status, `GET ${JSON.stringify(p)}`).toBe(400)
      expect(get.body.error.code).toBe('invalid_asset_path')
    }
    expect(existsSync(join(dataDir, 'escape.py'))).toBe(false)
    expect(existsSync('/tmp/evil.py')).toBe(false)

    // Length limits (aligned with the Web editor: <= 240 characters total, <= 255 bytes per segment) return 400, never 500.
    const tooLongTotal = `${'a'.repeat(238)}.py` // 241 characters
    const tooLongSegment = `${'a'.repeat(260)}.py` // single 263-character segment
    const tooLongBytes = `${'中'.repeat(90)}.py` // 93 characters but 273 UTF-8 bytes in one segment
    for (const p of [tooLongTotal, tooLongSegment, tooLongBytes]) {
      const put = await putAsset(editor.token, { path: p, content: 'x', expectedSha256: null })
      expect(put.status, `PUT long path (${p.length} chars): ${JSON.stringify(put.body)}`).toBe(400)
      expect(put.body.error.code).toBe('invalid_asset_path')
      const get = await getAsset(editor.token, p)
      expect(get.status, `GET long path (${p.length} chars): ${JSON.stringify(get.body)}`).toBe(400)
      expect(get.body.error.code).toBe('invalid_asset_path')
    }
    expect(existsSync(join(edRoot, tooLongSegment))).toBe(false)
    // Exactly 240 characters is accepted and still works end to end.
    const maxLenPath = `${'a'.repeat(237)}.py`
    expect(maxLenPath.length).toBe(240)
    const maxLenPut = await putOk(editor.token, maxLenPath, 'max_len = 240\n', null)
    expect(maxLenPut).toMatchObject({ path: maxLenPath, created: true, bytes: Buffer.byteLength('max_len = 240\n') })
    const maxLenGet = await getAsset(editor.token, maxLenPath)
    expect(maxLenGet.status).toBe(200)
    expect(maxLenGet.body.content).toBe('max_len = 240\n')

    // Symlinked directory pointing outside and inside the asset root: never followed.
    const outside = tempDir('eps-assets-outside-')
    writeFileSync(join(outside, 'secret.py'), 'secret')
    mkdirSync(join(edRoot, 'real-dir'), { recursive: true })
    writeFileSync(join(edRoot, 'real-dir', 'file.py'), 'real')
    symlinkSync(outside, join(edRoot, 'linkdir'))
    symlinkSync(join(edRoot, 'real-dir'), join(edRoot, 'inside-link'))
    for (const p of ['linkdir/secret.py', 'inside-link/file.py']) {
      const g = await getAsset(editor.token, p)
      expect(g.status, `GET ${p}`).toBe(400)
      expect(g.body.error.code).toBe('invalid_asset_path')
      const put = await putAsset(editor.token, { path: p, content: 'x', expectedSha256: null })
      expect(put.status, `PUT ${p}`).toBe(400)
      expect(put.body.error.code).toBe('invalid_asset_path')
    }
    const linkPut = await putAsset(editor.token, { path: 'linkdir/new.py', content: 'x', expectedSha256: null })
    expect(linkPut.status).toBe(400)
    expect(linkPut.body.error.code).toBe('invalid_asset_path')
    const insidePut = await putAsset(editor.token, { path: 'inside-link/new.py', content: 'x', expectedSha256: null })
    expect(insidePut.status).toBe(400)
    expect(insidePut.body.error.code).toBe('invalid_asset_path')
    expect(existsSync(join(outside, 'new.py'))).toBe(false)
    expect(existsSync(join(edRoot, 'real-dir', 'new.py'))).toBe(false)

    // Symlinked file target: GET/PUT refuse and the real target is untouched.
    const target = await putOk(editor.token, 'symlink-target.py', 'original\n', null)
    symlinkSync(join(edRoot, 'symlink-target.py'), join(edRoot, 'link-file.py'))
    const linkedGet = await getAsset(editor.token, 'link-file.py')
    expect(linkedGet.status).toBe(400)
    expect(linkedGet.body.error.code).toBe('invalid_asset_path')
    for (const expected of [null, target.sha256]) {
      const linkedPut = await putAsset(editor.token, { path: 'link-file.py', content: 'changed\n', expectedSha256: expected })
      expect(linkedPut.status, `expected=${String(expected)}`).toBe(400)
      expect(linkedPut.body.error.code).toBe('invalid_asset_path')
    }
    expect(readFileSync(join(edRoot, 'symlink-target.py'), 'utf8')).toBe('original\n')
    expect(lstatSync(join(edRoot, 'link-file.py')).isSymbolicLink()).toBe(true)

    // Directory target and intermediate file components are rejected.
    mkdirSync(join(edRoot, 'folder.py'))
    expect((await getAsset(editor.token, 'folder.py')).status).toBe(400)
    expect((await putAsset(editor.token, { path: 'folder.py', content: 'x', expectedSha256: null })).body.error.code).toBe('invalid_asset_path')
    expect((await putAsset(editor.token, { path: 'folder.py', content: 'x', expectedSha256: 'a'.repeat(64) })).status).toBe(400)
    expect(existsSync(join(edRoot, 'folder.py'))).toBe(true)

    await putOk(editor.token, 'plain.py', 'plain = 1\n', null)
    const interGet = await getAsset(editor.token, 'plain.py/child.py')
    expect(interGet.status).toBe(400)
    expect(interGet.body.error.code).toBe('invalid_asset_path')
    const interPut = await putAsset(editor.token, { path: 'plain.py/child.py', content: 'x', expectedSha256: null })
    expect(interPut.status).toBe(400)
    expect(interPut.body.error.code).toBe('invalid_asset_path')

    // Successful nested creation builds missing parents segment by segment.
    const deep = await putOk(editor.token, 'deep/a/b/c.py', 'c = 3\n', null)
    expect(deep.created).toBe(true)
    expect(readFileSync(join(edRoot, 'deep/a/b/c.py'), 'utf8')).toBe('c = 3\n')
  })

  it('enforces the 512 KiB byte limit and UTF-8 text rules on read and write', async () => {
    const edRoot = ensureUserRoot(editor)
    const admRoot = ensureUserRoot(admin)
    mkdirSync(join(admRoot, 'limits'), { recursive: true })
    // Exact limit is allowed.
    const limitContent = 'a'.repeat(MAX)
    const atLimit = await putOk(editor.token, 'limits/limit.py', limitContent, null)
    expect(atLimit.bytes).toBe(MAX)
    expect(atLimit.sha256).toBe(sha256(limitContent))
    const limitRead = await getAsset(editor.token, 'limits/limit.py')
    expect(limitRead.status).toBe(200)
    expect(limitRead.body.content.length).toBe(MAX)

    // One byte over is 413 asset_too_large; existing file is untouched and no new file is created.
    const over = await putAsset(editor.token, { path: 'limits/limit.py', content: 'a'.repeat(MAX + 1), expectedSha256: atLimit.sha256 })
    expect(over.status).toBe(413)
    expect(over.body.error.code).toBe('asset_too_large')
    expect(readFileSync(join(edRoot, 'limits/limit.py'), 'utf8')).toBe(limitContent)
    const overNew = await putAsset(editor.token, { path: 'limits/over.py', content: 'a'.repeat(MAX + 1), expectedSha256: null })
    expect(overNew.status).toBe(413)
    expect(overNew.body.error.code).toBe('asset_too_large')
    expect(existsSync(join(edRoot, 'limits/over.py'))).toBe(false)

    // Multi-byte UTF-8 counts bytes, not characters.
    const multibyte = '中'.repeat(Math.floor(MAX / 3) + 1)
    expect(multibyte.length).toBeLessThan(MAX)
    expect(Buffer.byteLength(multibyte, 'utf8')).toBeGreaterThan(MAX)
    const mbRes = await putAsset(editor.token, { path: 'limits/multibyte.py', content: multibyte, expectedSha256: null })
    expect(mbRes.status).toBe(413)
    expect(mbRes.body.error.code).toBe('asset_too_large')

    // NUL in written content is rejected as non-text and nothing is created.
    const nulContent = 'abc\u0000def'
    const nulPut = await putAsset(editor.token, { path: 'limits/nul-content.py', content: nulContent, expectedSha256: null })
    expect(nulPut.status, JSON.stringify(nulPut.body)).toBe(422)
    expect(nulPut.body.error.code).toBe('asset_not_text')
    expect(existsSync(join(edRoot, 'limits/nul-content.py'))).toBe(false)

    // Reading files written out of band: NUL bytes, invalid UTF-8 and oversize on disk.
    writeFileSync(join(admRoot, 'limits/nul-on-disk.py'), Buffer.from('abc\u0000def', 'utf8'))
    const nulGet = await getAsset(admin.token, 'limits/nul-on-disk.py')
    expect(nulGet.status).toBe(422)
    expect(nulGet.body.error.code).toBe('asset_not_text')

    writeFileSync(join(admRoot, 'limits/invalid-utf8.py'), Buffer.from([0x70, 0x72, 0x69, 0x6e, 0x74, 0xff, 0xfe, 0x0a]))
    const badUtf8Get = await getAsset(admin.token, 'limits/invalid-utf8.py')
    expect(badUtf8Get.status).toBe(422)
    expect(badUtf8Get.body.error.code).toBe('asset_not_text')

    writeFileSync(join(admRoot, 'limits/oversize-on-disk.py'), Buffer.alloc(MAX + 1, 0x61))
    const bigGet = await getAsset(admin.token, 'limits/oversize-on-disk.py')
    expect(bigGet.status).toBe(413)
    expect(bigGet.body.error.code).toBe('asset_too_large')
  })

  it('audits successful asset.write without recording content, and saved assets resolve for real general nodes', async () => {
    const secretContent = 'SECRET_CONTENT_MARKER_ONLINE_EDITOR_42 = "do-not-audit"\n'
    const saved = await putOk(admin.token, 'jobs/nested/audit-secret.py', secretContent, null)
    const conflictContent = 'OTHER_SECRET_MARKER_SHOULD_NOT_BE_AUDITED = 1\n'
    const conflict = await putAsset(admin.token, { path: 'jobs/nested/audit-secret.py', content: conflictContent, expectedSha256: 'f'.repeat(64) })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('asset_conflict')

    const audits = await request(server.url, admin.token, 'GET', '/api/system/audits?size=200')
    expect(audits.status).toBe(200)
    const entries = audits.body.items.filter((a: any) => a.action === 'asset.write' && a.target === 'jobs/nested/audit-secret.py')
    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry.details).toEqual({ path: 'jobs/nested/audit-secret.py', sha256: saved.sha256, bytes: saved.bytes, created: true })
    expect(Object.keys(entry.details).sort()).toEqual(['bytes', 'created', 'path', 'sha256'])
    const serialized = JSON.stringify(audits.body)
    expect(serialized).not.toContain('SECRET_CONTENT_MARKER_ONLINE_EDITOR_42')
    expect(serialized).not.toContain('do-not-audit')
    expect(serialized).not.toContain('OTHER_SECRET_MARKER_SHOULD_NOT_BE_AUDITED')
    // Failed writes never add asset.write audit rows.
    const failedOnly = audits.body.items.filter((a: any) => a.action === 'asset.write' && typeof a.details?.path === 'string' && a.details.path.includes('invalid'))
    expect(failedOnly).toHaveLength(0)

    // Saved assets live in the caller's personal scope and resolve only through forUser(owner).
    const resolved = server.ctx.assets.forUser(admin.userId).resolve('jobs/nested/audit-secret.py')
    expect(resolved).toBe(join(realpathSync(assetsDir), 'users', String(admin.userId), 'jobs/nested/audit-secret.py'))
    expect(readFileSync(resolved, 'utf8')).toBe(secretContent)
    await putOk(admin.token, 'web/app.js', 'console.log("online asset")\n', null)
    await putOk(admin.token, 'web/app.ts', 'const n: number = 1\n', null)
    expect(existsSync(server.ctx.assets.forUser(admin.userId).resolve('web/app.js'))).toBe(true)
    expect(readFileSync(server.ctx.assets.forUser(admin.userId).resolve('web/app.ts'), 'utf8')).toBe('const n: number = 1\n')

    // Real general.code / general.script nodes accept online-saved asset paths.
    const createdJob = await request(server.url, admin.token, 'POST', '/api/jobs', { code: 'online-assets', name: 'online assets' })
    expect(createdJob.status, JSON.stringify(createdJob.body)).toBe(201)
    const draft = {
      name: 'online assets',
      description: '',
      group: '',
      tags: [],
      owner: 'admin',
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
      concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
      defaultParams: {},
      retryNum: 0,
      nodeTimeoutSeconds: 0,
      runTimeoutSeconds: 0,
      graph: {
        nodes: [
          { nodeKey: 'py_code', typeCode: 'general.code', title: 'py', config: { module_path: 'jobs/nested/audit-secret.py', entry: 'main' } },
          { nodeKey: 'js_script', typeCode: 'general.script', title: 'js', config: { path: 'web/app.js', language: 'javascript' } },
          { nodeKey: 'ts_code', typeCode: 'general.code', title: 'ts', config: { module_path: 'web/app.ts', entry: 'main', language: 'typescript' } },
        ],
        edges: [],
        hooks: [],
      },
    }
    expect((await request(server.url, admin.token, 'PUT', '/api/jobs/online-assets', draft)).status).toBe(200)
    const validation = await request(server.url, admin.token, 'POST', '/api/jobs/online-assets/validate', {})
    expect(validation.status).toBe(200)
    expect(validation.body.ok, JSON.stringify(validation.body.issues)).toBe(true)
  })
})
