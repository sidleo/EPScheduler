import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Legacy-Migration-Pass-2026!'
const ROLE_PASS = 'Legacy-Role-Pass-2026!'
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
  const body = (await res.json()) as { accessToken: string; user: { id: number; username: string } }
  return { token: body.accessToken, userId: body.user.id, username: body.user.username }
}

async function api(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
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

function writeLegacy(base: string, rel: string, content: string): void {
  const abs = join(base, ...rel.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

describe('legacy global assets one-time migration into personal roots', () => {
  it('copies all regular legacy files to admin/editor/revision publishers only, skips symlinks/special/unsafe/existing, marks once and never resurrects deleted copies', async () => {
    const dataDir = tempDir('eps-legacy-migrate-')
    const seedDir = join(dataDir, 'seed-assets')
    const legacyDir = join(dataDir, 'assets')
    let first: RunningServer | undefined
    let second: RunningServer | undefined
    let third: RunningServer | undefined
    try {
      // First boot (separate asset root) seeds DB/users and a published revision.
      first = await startServer({
        dataDir,
        assetsDir: seedDir,
        port: 0,
        host: '127.0.0.1',
        adminUsername: 'admin',
        adminPassword: ADMIN_PASS,
        schedulerDisabled: true,
        onLog: () => undefined,
      })
      const admin1 = await login(first.url, 'admin', ADMIN_PASS)
      const createdUsers: Record<string, Creds> = { admin: admin1 }
      for (const [username, role] of [
        ['legacy-editor', 'editor'],
        ['legacy-viewer', 'viewer'],
        ['legacy-pub', 'viewer'],
        ['legacy-operator', 'operator'],
      ] as const) {
        const res = await api(first.url, admin1.token, 'POST', '/api/users', {
          username,
          displayName: username,
          password: ROLE_PASS,
          role,
        })
        expect(res.status, JSON.stringify(res.body)).toBe(201)
        createdUsers[username] = await login(first.url, username, ROLE_PASS)
      }
      expect((await api(first.url, admin1.token, 'POST', '/api/jobs', { code: 'legacy-job', name: 'Legacy job' })).status).toBe(201)
      const draft = {
        name: 'Legacy job',
        description: '',
        group: '',
        tags: [],
        owner: 'legacy-editor',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
        defaultParams: {},
        retryNum: 0,
        nodeTimeoutSeconds: 0,
        runTimeoutSeconds: 0,
        graph: { nodes: [{ nodeKey: 'noop', typeCode: 'general.noop', config: {} }], edges: [], hooks: [] },
      }
      expect((await api(first.url, admin1.token, 'PUT', '/api/jobs/legacy-job', draft)).status).toBe(200)
      expect((await api(first.url, admin1.token, 'POST', '/api/jobs/legacy-job/publish', {})).status).toBe(200)
      await first.close()
      first = undefined
      // Simulate an old revision published by the plain viewer user "legacy-pub": they become eligible.
      const raw = new DatabaseSync(join(dataDir, 'eps.db'))
      try {
        raw.prepare("UPDATE job_revisions SET created_by = 'legacy-pub' WHERE job_code = 'legacy-job'").run()
      } finally {
        raw.close()
      }

      // Prepare legacy files directly under the global assets root.
      writeLegacy(legacyDir, 'scripts/script.py', 'legacy script\n')
      writeLegacy(legacyDir, 'files/z/data.txt', 'legacy data\n')
      writeLegacy(legacyDir, 'nested/info.json', '{"legacy":true}\n')
      writeLegacy(legacyDir, 'notes.md', '# notes\n')
      // Top-level users/ is excluded from the legacy scan (already personal storage).
      writeLegacy(legacyDir, 'users/old-stuff/a.py', 'old personal\n')
      // Stale atomic-write temp files are excluded.
      writeLegacy(legacyDir, '.eps-asset-write-123-dead.tmp', 'temp\n')
      const posix = process.platform !== 'win32'
      if (posix) {
        writeLegacy(legacyDir, 'CON.py', 'reserved\n')
        writeLegacy(legacyDir, 'bad\\name.py', 'backslash\n')
      }
      let symlinksCreated = false
      try {
        symlinkSync('scripts/script.py', join(legacyDir, 'link-file.py'))
        symlinkSync('scripts', join(legacyDir, 'link-dir'))
        symlinkSync('missing-target.py', join(legacyDir, 'broken.py'))
        symlinksCreated = true
      } catch {
        symlinksCreated = false
      }
      // Pre-existing personal file for admin must NOT be overwritten (skipExisting).
      const adminRoot = join(legacyDir, 'users', String(createdUsers.admin.userId))
      mkdirSync(join(adminRoot, 'scripts'), { recursive: true })
      writeFileSync(join(adminRoot, 'scripts', 'script.py'), 'already personal\n')

      // Second boot with the legacy asset root: migration runs once after seedAdmin.
      const logs2: string[] = []
      second = await startServer({
        dataDir,
        assetsDir: legacyDir,
        port: 0,
        host: '127.0.0.1',
        adminUsername: 'admin',
        adminPassword: ADMIN_PASS,
        schedulerDisabled: true,
        onLog: (_level, message) => logs2.push(message),
      })
      const markerPath = join(realpathSync(legacyDir), '.legacy-assets-migrated-v1')
      expect(existsSync(markerPath)).toBe(true)
      const markerText = readFileSync(markerPath, 'utf8')
      const marker = JSON.parse(markerText)
      expect(marker).toMatchObject({ version: 1, files: 4, copied: 11, skippedExisting: 1, failed: 0 })
      expect(marker.users.map((entry: any) => entry.username).sort()).toEqual(['admin', 'legacy-editor', 'legacy-pub'])
      expect(logs2.some((m) => m.includes('Legacy assets migration: 11 copied, 1 existing skipped, 0 failed across 3 user(s) (4 legacy file(s))'))).toBe(true)

      const adminId = createdUsers.admin.userId
      const editorId = createdUsers['legacy-editor'].userId
      const pubId = createdUsers['legacy-pub'].userId
      const viewerId = createdUsers['legacy-viewer'].userId
      const operatorId = createdUsers['legacy-operator'].userId
      const u = (id: number, ...segs: string[]): string => join(realpathSync(legacyDir), 'users', String(id), ...segs)
      // Admin: pre-existing file preserved; other regular files (including non-code) copied.
      expect(readFileSync(u(adminId, 'scripts', 'script.py'), 'utf8')).toBe('already personal\n')
      expect(readFileSync(u(adminId, 'files', 'z', 'data.txt'), 'utf8')).toBe('legacy data\n')
      expect(readFileSync(u(adminId, 'nested', 'info.json'), 'utf8')).toBe('{"legacy":true}\n')
      expect(readFileSync(u(adminId, 'notes.md'), 'utf8')).toBe('# notes\n')
      // Editor: all four regular files copied; symlinks/unsafe/excluded entries never copied.
      for (const id of [editorId, pubId]) {
        expect(readFileSync(u(id, 'scripts', 'script.py'), 'utf8')).toBe('legacy script\n')
        expect(readFileSync(u(id, 'files', 'z', 'data.txt'), 'utf8')).toBe('legacy data\n')
        expect(readFileSync(u(id, 'nested', 'info.json'), 'utf8')).toBe('{"legacy":true}\n')
        expect(readFileSync(u(id, 'notes.md'), 'utf8')).toBe('# notes\n')
        for (const skipped of ['link-file.py', 'link-dir', 'broken.py', 'CON.py', 'bad\\name.py', '.eps-asset-write-123-dead.tmp', 'users/old-stuff/a.py', 'late.py']) {
          expect(existsSync(u(id, ...skipped.split('/'))), `must not copy ${skipped}`).toBe(false)
        }
      }
      // Plain viewer (never published) and operator (never edited/published) are not recipients.
      for (const id of [viewerId, operatorId]) {
        expect(existsSync(u(id, 'scripts', 'script.py'))).toBe(false)
        expect(existsSync(u(id, 'files', 'z', 'data.txt'))).toBe(false)
      }
      // Legacy files stay on disk (copy, not move); symlinks preserved at source.
      expect(readFileSync(join(legacyDir, 'scripts', 'script.py'), 'utf8')).toBe('legacy script\n')
      expect(readFileSync(join(legacyDir, 'files', 'z', 'data.txt'), 'utf8')).toBe('legacy data\n')
      if (symlinksCreated) {
        expect(existsSync(join(legacyDir, 'link-file.py'))).toBe(true)
        expect(existsSync(join(legacyDir, 'link-dir'))).toBe(true)
      }

      // Personal APIs only serve users/<id>/ roots; legacy base files are NOT visible to ineligible users.
      const editor2 = await login(second.url, 'legacy-editor', ROLE_PASS)
      const pub2 = await login(second.url, 'legacy-pub', ROLE_PASS)
      const viewer2 = await login(second.url, 'legacy-viewer', ROLE_PASS)
      const operator2 = await login(second.url, 'legacy-operator', ROLE_PASS)
      const admin2 = await login(second.url, 'admin', ADMIN_PASS)
      const getScript = (creds: Creds) => api(second!.url, creds.token, 'GET', '/api/assets/code?path=scripts/script.py')
      expect((await getScript(editor2)).body.content).toBe('legacy script\n')
      expect((await getScript(pub2)).body.content).toBe('legacy script\n')
      expect((await getScript(admin2)).body.content).toBe('already personal\n')
      expect((await getScript(viewer2)).status).toBe(404)
      expect((await getScript(viewer2)).body.error.code).toBe('asset_not_found')
      expect((await getScript(operator2)).status).toBe(404)
      // Code list API only exposes code files; non-code migrated files exist on disk but are not listed.
      const editorList = await api(second.url, editor2.token, 'GET', '/api/assets/code/files')
      expect(editorList.body.items.map((i: any) => i.path)).toEqual(['scripts/script.py'])
      const viewerList = await api(second.url, viewer2.token, 'GET', '/api/assets/code/files')
      expect(viewerList.body).toEqual({ items: [] })

      // One-time marker: delete an editor copy, mutate/add legacy sources, restart → no re-copy/resurrection.
      expect((await api(second.url, editor2.token, 'DELETE', '/api/assets/code?path=scripts/script.py')).status).toBe(204)
      expect(existsSync(u(editorId, 'scripts', 'script.py'))).toBe(false)
      writeFileSync(join(legacyDir, 'scripts', 'script.py'), 'legacy CHANGED\n')
      writeLegacy(legacyDir, 'late.py', 'late legacy\n')
      const markerBefore = readFileSync(markerPath, 'utf8')
      await second.close()
      second = undefined

      const logs3: string[] = []
      third = await startServer({
        dataDir,
        assetsDir: legacyDir,
        port: 0,
        host: '127.0.0.1',
        adminUsername: 'admin',
        adminPassword: ADMIN_PASS,
        schedulerDisabled: true,
        onLog: (_level, message) => logs3.push(message),
      })
      expect(logs3.some((m) => m.includes('Legacy assets migration'))).toBe(false)
      expect(readFileSync(markerPath, 'utf8')).toBe(markerBefore)
      const editor3 = await login(third.url, 'legacy-editor', ROLE_PASS)
      const pub3 = await login(third.url, 'legacy-pub', ROLE_PASS)
      const admin3 = await login(third.url, 'admin', ADMIN_PASS)
      expect((await api(third.url, editor3.token, 'GET', '/api/assets/code?path=scripts/script.py')).status).toBe(404)
      expect((await api(third.url, pub3.token, 'GET', '/api/assets/code?path=scripts/script.py')).body.content).toBe('legacy script\n')
      expect((await api(third.url, admin3.token, 'GET', '/api/assets/code?path=scripts/script.py')).body.content).toBe('already personal\n')
      for (const creds of [editor3, pub3, admin3]) {
        expect((await api(third.url, creds.token, 'GET', '/api/assets/code?path=late.py')).status).toBe(404)
      }
      expect(existsSync(u(editorId, 'late.py'))).toBe(false)
      expect(existsSync(u(pubId, 'late.py'))).toBe(false)
      expect(existsSync(u(adminId, 'late.py'))).toBe(false)
      expect(readFileSync(join(legacyDir, 'late.py'), 'utf8')).toBe('late legacy\n')
    } finally {
      if (first) await first.close()
      if (second) await second.close()
      if (third) await third.close()
    }
  }, 40_000)
})
