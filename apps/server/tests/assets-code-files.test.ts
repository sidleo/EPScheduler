import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Assets-Files-Pass-2026!'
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
  method: string,
  path: string,
  opts: { token?: string; cookie?: string; csrf?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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

function writeAsset(root: string, rel: string, content: string): void {
  const abs = join(root, ...rel.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

describe('code assets file listing GET /api/assets/code/files', () => {
  const dataDir = tempDir('eps-assets-files-')
  const assetsDir = join(dataDir, 'assets')
  let server: RunningServer
  let admin: Creds
  let editor: Creds
  let viewer: Creds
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
    admin = await login(server.url, 'admin', ADMIN_PASS)
    for (const role of ['viewer', 'operator', 'editor'] as const) {
      const created = await request(server.url, 'POST', '/api/users', {
        token: admin.token,
        body: { username: `files-${role}`, displayName: role, password: 'Role-Pass-2026!', role },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const creds = await login(server.url, `files-${role}`, 'Role-Pass-2026!')
      if (role === 'viewer') viewer = creds
      else if (role === 'operator') operator = creds
      else editor = creds
    }
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('returns empty listing, enforces auth and read capability (Bearer and cookie) and disappears when api:assets is disabled', async () => {
    const list = (opts: { token?: string; cookie?: string } = {}) => request(server.url, 'GET', '/api/assets/code/files', opts)

    // Anonymous → 401.
    const anon = await list()
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthenticated')

    // Every authenticated role can list its own (empty) personal scope; Bearer and cookie both work
    // and GET never needs CSRF.
    for (const creds of [viewer, operator, editor, admin]) {
      const g = await list({ token: creds.token })
      expect(g.status).toBe(200)
      expect(g.body).toEqual({ items: [] })
      const ck = await list({ cookie: creds.cookie })
      expect(ck.status).toBe(200)
      expect(ck.body).toEqual({ items: [] })
    }

    // Component gating follows api:assets: disable both dependents (assets web:files and jobs
    // web:job-editor) before the api:assets component can be disabled.
    for (const [name, component] of [
      ['@epscheduler/plugin-assets', 'web:files'],
      ['@epscheduler/plugin-jobs', 'web:job-editor'],
    ] as const) {
      expect(
        (await request(server.url, 'POST', '/api/plugins/components/disable', {
          token: admin.token,
          body: { name, component },
        })).status,
      ).toBe(200)
    }
    expect(
      (await request(server.url, 'POST', '/api/plugins/components/disable', {
        token: admin.token,
        body: { name: '@epscheduler/plugin-assets', component: 'api:assets' },
      })).status,
    ).toBe(200)
    const hidden = await list({ token: editor.token })
    expect(hidden.status).toBe(404)
    expect(hidden.body.error.code).toBe('not_found')
    expect((await request(server.url, 'GET', '/api/assets/code?path=a.py', { token: editor.token })).status).toBe(404)
    // Restore component states in dependency order.
    for (const [name, component] of [
      ['@epscheduler/plugin-assets', 'api:assets'],
      ['@epscheduler/plugin-assets', 'web:files'],
      ['@epscheduler/plugin-jobs', 'web:job-editor'],
    ] as const) {
      expect(
        (await request(server.url, 'POST', '/api/plugins/components/enable', {
          token: admin.token,
          body: { name, component },
        })).status,
      ).toBe(200)
    }
    expect((await list({ token: editor.token })).body).toEqual({ items: [] })
  })

  it('lists only supported code assets recursively, sorted by code-point path, with safe filtering, no symlink traversal, depth limit and bytes/modifiedAt metadata', async () => {
    const adminAssets = join(realpathSync(assetsDir), 'users', String(admin.userId))
    mkdirSync(adminAssets, { recursive: true })
    // Supported extensions (case-insensitive) across nested dirs and dot-dirs.
    const supported: Array<[string, string]> = [
      ['a.py', 'print("a")\n'],
      ['z.mjs', 'export const z = 1\n'],
      ['.hidden.py', '# hidden file\n'],
      ['jobs/nested/etl.py', 'def main():\n    return 1\n'],
      ['jobs/upper.JS', 'export default 1\n'],
      ['.config/helper.ts', 'export const helper = true\n'],
      ['exts/one.py', '1\n'],
      ['exts/two.js', '2\n'],
      ['exts/three.mjs', '3\n'],
      ['exts/four.cjs', '4\n'],
      ['exts/five.ts', '5\n'],
      ['exts/six.mts', '6\n'],
      ['exts/seven.cts', '7\n'],
      ['exts/EIGHT.PY', '8\n'],
      ['docs/code.py', 'docs code\n'],
      ['中文/工具.py', '中文脚本\n'],
      ['unsafe/ok.py', 'safe\n'],
      ['unsafe/ lead.py', 'leading space segment\n'],
    ]
    for (const [rel, content] of supported) writeAsset(adminAssets, rel, content)

    // Non-code files/dirs are ignored by extension.
    for (const [rel, content] of [
      ['README.md', 'readme'],
      ['notes.txt', 'notes'],
      ['data.json', '{}'],
      ['run.sh', 'echo hi'],
      ['noext', 'plain'],
      ['archive.py.bak', 'backup'],
    ]) {
      writeAsset(adminAssets, rel, content)
    }

    // Depth limit: depth 12 path is listed; depth 13 is not.
    const dirs = Array.from({ length: 12 }, (_, i) => `d${i + 1}`)
    const rootTo = (n: number): string => dirs.slice(0, n).join('/')
    const exactRel = `${rootTo(11)}/exact.py`
    const tooDeepRel = `${rootTo(12)}/too-deep.py`
    writeAsset(adminAssets, exactRel, 'exact depth\n')
    writeAsset(adminAssets, tooDeepRel, 'too deep\n')
    supported.push([exactRel, 'exact depth\n'])

    // Symlinks (file, directory, broken) must not be listed or traversed.
    let symlinksCreated = false
    try {
      symlinkSync('a.py', join(adminAssets, 'link-file.py'))
      symlinkSync('jobs', join(adminAssets, 'link-dir'))
      symlinkSync('missing-target.py', join(adminAssets, 'broken.py'))
      symlinksCreated = true
    } catch {
      symlinksCreated = false
    }

    // Unsafe POSIX file names must be skipped like readCodeAsset rejects them.
    const posix = process.platform !== 'win32'
    if (posix) {
      for (const [name, content] of [
        ['bad\\name.py', 'backslash\n'],
        ['colon:name.py', 'colon\n'],
        ['CON.py', 'reserved\n'],
        ['trail.py.', 'trailing dot\n'],
        ['trailspace.py ', 'trailing space\n'],
        ['ctrl\u0001.py', 'control char\n'],
      ]) {
        writeAsset(adminAssets, `unsafe/${name}`, content)
      }
    }

    // Set a deterministic mtime for metadata assertion.
    const fixedMtime = new Date('2026-01-02T03:04:05.000Z')
    utimesSync(join(adminAssets, 'a.py'), fixedMtime, fixedMtime)

    // Unreadable directory is skipped without failing the listing (non-root POSIX only).
    const canCheckUnreadable = posix && typeof process.getuid === 'function' && process.getuid() !== 0
    let lockedDir = ''
    if (canCheckUnreadable) {
      writeAsset(adminAssets, 'locked/secret.py', 'secret\n')
      lockedDir = join(adminAssets, 'locked')
      chmodSync(lockedDir, 0o000)
    }

    try {
      const res = await request(server.url, 'GET', '/api/assets/code/files', { token: viewer.token })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ items: [] })
      const ok = await request(server.url, 'GET', '/api/assets/code/files', { token: admin.token })
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      const items: any[] = ok.body.items
      const paths = items.map((i) => i.path)
      const expectedPaths = supported.map(([rel]) => rel).sort()
      expect(paths).toEqual(expectedPaths)
      expect([...paths].sort()).toEqual(paths)
      expect(Object.keys(ok.body)).toEqual(['items'])
      for (const item of items) {
        expect(Object.keys(item).sort()).toEqual(['bytes', 'modifiedAt', 'path'])
        expect(Number.isInteger(item.bytes)).toBe(true)
        expect(item.bytes).toBeGreaterThanOrEqual(0)
        expect(Number.isFinite(Date.parse(item.modifiedAt))).toBe(true)
      }
      const a = items.find((i) => i.path === 'a.py')
      expect(a).toEqual({ path: 'a.py', bytes: Buffer.byteLength('print("a")\n'), modifiedAt: fixedMtime.toISOString() })
      expect(items.find((i) => i.path === 'jobs/upper.JS').bytes).toBe(Buffer.byteLength('export default 1\n'))
      expect(items.some((i) => i.path.startsWith('link-dir/'))).toBe(false)
      expect(paths).not.toContain('link-file.py')
      expect(paths).not.toContain('broken.py')
      if (symlinksCreated) {
        expect(items.some((i) => i.path.includes('link'))).toBe(false)
      }
      expect(paths.some((p) => p.includes('\\'))).toBe(false)
      expect(paths.some((p) => p.includes(':'))).toBe(false)
      expect(paths).not.toContain('unsafe/CON.py')
      expect(paths).not.toContain('unsafe/trail.py.')
      expect(paths).not.toContain('unsafe/trailspace.py ')
      expect(paths).not.toContain(tooDeepRel)
      expect(paths).toContain(exactRel)
      expect(paths).not.toContain('locked/secret.py')
      // The code list must not expose content or sha fields; bytes come from stat.
      expect(items.every((i) => !('content' in i) && !('sha256' in i))).toBe(true)
      expect(a.bytes).toBe(statSync(join(adminAssets, 'a.py')).size)
    } finally {
      if (lockedDir) chmodSync(lockedDir, 0o755)
    }
  })

  it('caps the listing at maxFiles=2000 deterministically', async () => {
    const dir = tempDir('eps-assets-files-limit-')
    const server2 = await startServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    try {
      const creds = await login(server2.url, 'admin', ADMIN_PASS)
      const root = join(realpathSync(join(dir, 'assets')), 'users', String(creds.userId))
      const many = join(root, 'many')
      mkdirSync(many, { recursive: true })
      for (let i = 0; i < 2005; i++) {
        writeFileSync(join(many, `f${String(i).padStart(4, '0')}.py`), 'x\n')
      }
      const res = await request(server2.url, 'GET', '/api/assets/code/files', { token: creds.token })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.items).toHaveLength(2000)
      expect(res.body.items[0].path).toBe('many/f0000.py')
      expect(res.body.items[1999].path).toBe('many/f1999.py')
      const paths = res.body.items.map((i: any) => i.path)
      expect([...paths].sort()).toEqual(paths)
      const again = await request(server2.url, 'GET', '/api/assets/code/files', { token: creds.token })
      expect(again.body.items).toEqual(res.body.items)
    } finally {
      await server2.close()
    }
  }, 30_000)
})
