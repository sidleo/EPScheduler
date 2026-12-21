import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'
import { buildBundleTgz, buildRelease, echoNode, type BuiltRelease } from '../../../tests/helpers/plugin-fixtures.js'

const ADMIN_PASS = 'Upload-Admin-Pass-2026!'
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Minimal stored-ZIP writer (CRC32 + local headers + central directory + EOCD) so tests can forge
// hostile archives (symlinks, special files, traversal, duplicates, oversized declarations, …).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

interface ZipSpec {
  name: string
  content?: string | Buffer
  directory?: boolean
  /** Unix mode (file type + permissions), e.g. 0o120777 for a symlink. */
  mode?: number
  /** Declared uncompressed size override (for bomb/oversize tests; data stays short so the preflight rejects first). */
  declaredSize?: number
}

function buildZip(entries: ZipSpec[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const data = e.directory ? Buffer.alloc(0) : Buffer.from(e.content ?? '')
    const size = e.declaredSize ?? data.length
    const crc = e.directory ? 0 : crc32(data)
    const mode = e.mode ?? (e.directory ? 0o040755 : 0o100644)
    const madeBy = (3 << 8) | 20
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(size, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const localRec = Buffer.concat([local, name, data])
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(madeBy, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(size, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(((mode << 16) | (e.directory ? 0x10 : 0)) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(Buffer.concat([central, name]))
    localParts.push(localRec)
    offset += localRec.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const localBuf = Buffer.concat(localParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(localBuf.length, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([localBuf, centralBuf, eocd])
}

function zipFromRelease(release: BuiltRelease, opts: { prefix?: string; tamperTarball?: string; extraEntries?: ZipSpec[] } = {}): Buffer {
  const prefix = opts.prefix ? `${opts.prefix.replace(/\/+$/, '')}/` : ''
  const entries: ZipSpec[] = [{ name: `${prefix}eps-plugins.json`, content: readFileSync(release.indexFile) }]
  for (const p of release.plugins) {
    let content = readFileSync(p.tarballPath)
    if (opts.tamperTarball === p.tarball) content = Buffer.concat([content, Buffer.from('tampered')])
    entries.push({ name: `${prefix}${p.tarball}`, content })
  }
  entries.push(...(opts.extraEntries ?? []))
  return buildZip(entries)
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
async function login(baseUrl: string, username = 'admin', password = ADMIN_PASS): Promise<{ token: string; csrf: string; cookie: string }> {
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

async function apiJson(baseUrl: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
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

interface UploadResp {
  status: number
  body: any
}

async function uploadArchive(
  baseUrl: string,
  auth: { token?: string; cookie?: string; csrf?: string | null },
  filename: string | null,
  data: Uint8Array | Buffer | string,
  contentType = 'application/octet-stream',
  extraHeaders: Record<string, string> = {},
): Promise<UploadResp> {
  const headers: Record<string, string> = { ...extraHeaders }
  if (contentType !== '') headers['content-type'] = contentType
  if (auth.token) headers.authorization = `Bearer ${auth.token}`
  if (auth.cookie) headers.cookie = auth.cookie
  if (auth.csrf) headers['x-csrf-token'] = auth.csrf
  const qs = filename === null ? '' : `?filename=${encodeURIComponent(filename)}`
  const res = await fetch(`${baseUrl}/api/plugins/resolve-upload${qs}`, {
    method: 'POST',
    headers,
    body: data as any,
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

/** Send only request headers (no body) and wait for an immediate response (auth/precheck must not wait for the body). */
function earlyResponse(url: string, headers: Record<string, string>, timeoutMs = 2000): Promise<{ status: number; body: any }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const u = new URL(url)
    let responded = false
    const req = http.request({ hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'POST', headers, agent: false }, (res) => {
      responded = true
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        clearTimeout(timer)
        req.destroy()
        try {
          resolvePromise({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch (err) {
          rejectPromise(err)
        }
      })
    })
    const timer = setTimeout(() => {
      req.destroy()
      rejectPromise(new Error('timed out waiting for an early response without sending the body'))
    }, timeoutMs)
    req.on('error', (err: NodeJS.ErrnoException) => {
      // A reset after the response has been received is harmless; before that it is a real failure.
      if (responded && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) return
      clearTimeout(timer)
      rejectPromise(err)
    })
    req.flushHeaders()
  })
}

function expectedFor(release: BuiltRelease, packageName: string): { commit: string; sha256: string } {
  const entry = release.plugins.find((p) => p.spec.name === packageName)!
  return { commit: release.index.commit, sha256: entry.sha256 }
}

describe('local plugin upload: resolve-upload / install-upload and .zip bundles', () => {
  const dataDir = tempDir('eps-upload-data-')
  let server: RunningServer
  let admin: { token: string; csrf: string; cookie: string }
  let seq = 0

  const nextTag = (): string => `u${++seq}`
  const makeRelease = (tag: string): BuiltRelease => {
    const codeA = `${tag}.echo.a`
    const codeB = `${tag}.echo.b`
    return buildRelease(
      [
        { name: `@up/${tag}-a`, version: '1.0.0', displayName: `Upload ${tag} A`, nodes: [echoNode(codeA, 'Upload A')] },
        { name: `@up/${tag}-b`, version: '1.0.0', displayName: `Upload ${tag} B`, nodes: [echoNode(codeB, 'Upload B')] },
      ],
      { dir: join(tempDir(`eps-upload-rel-${tag}-`), 'release'), release: `release.${tag}` },
    )
  }
  const uploadsDir = (): string => join(dataDir, 'plugin-uploads')
  const stagedDirs = (): string[] => (existsSync(uploadsDir()) ? readdirSync(uploadsDir()).filter((n) => !n.startsWith('.')) : [])

  // start server once for the whole suite
  // eslint-disable-next-line @typescript-eslint/no-floating-promises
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
  }, 30_000)
  afterAll(async () => {
    await server.close()
  })

  it('uploads a .zip bundle, resolves candidates, installs the selected package and makes its nodes available', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const zip = zipFromRelease(release)
    const before = stagedDirs().length

    const resolved = await uploadArchive(server.url, { token: admin.token }, 'my-bundle.zip', zip, 'application/zip')
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    const uploadId: string = resolved.body.uploadId
    expect(uploadId).toMatch(/^[0-9a-f]{32}$/)
    expect(resolved.body.release).toMatchObject({ tag: `release.${tag}`, commit: release.index.commit, url: 'upload:my-bundle.zip' })
    expect(resolved.body.plugins.map((p: any) => p.name).sort()).toEqual([`@up/${tag}-a`, `@up/${tag}-b`].sort())
    for (const p of resolved.body.plugins) {
      expect(p).toMatchObject({ version: '1.0.0', apiVersion: 1, engines: { epscheduler: '>=1.0.0 <2' } })
      expect(typeof p.sha256).toBe('string')
    }
    // Staged directory exists with the bundle and metadata, id is valid for ~1h.
    const stageDir = join(uploadsDir(), uploadId)
    expect(existsSync(join(stageDir, 'bundle', 'eps-plugins.json'))).toBe(true)
    const meta = JSON.parse(readFileSync(join(stageDir, 'meta.json'), 'utf8'))
    expect(meta.uploadId).toBe(uploadId)
    expect(meta.filename).toBe('my-bundle.zip')
    expect(meta.release.commit).toBe(release.index.commit)
    const ttlMs = Date.parse(meta.expiresAt) - Date.parse(meta.createdAt)
    expect(ttlMs).toBe(60 * 60 * 1000)
    expect(stagedDirs().length).toBe(before + 1)

    const pkgA = `@up/${tag}-a`
    const expected = expectedFor(release, pkgA)
    // Wrong digest / wrong commit are rejected without consuming the upload.
    const wrongSha = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId,
      package: pkgA,
      confirm: true,
      expected: { commit: expected.commit, sha256: '0'.repeat(64) },
    })
    expect(wrongSha.status).toBe(409)
    expect(wrongSha.body.error.code).toBe('plugin.release_mismatch')
    const wrongCommit = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId,
      package: pkgA,
      confirm: true,
      expected: { commit: 'f'.repeat(40), sha256: expected.sha256 },
    })
    expect(wrongCommit.status).toBe(409)
    expect(wrongCommit.body.error.code).toBe('plugin.release_mismatch')
    expect(existsSync(stageDir)).toBe(true)
    // Missing confirm / unknown package / malformed body.
    expect((await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkgA, expected })).status).toBe(400)
    expect((await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: '@up/nope', confirm: true, expected })).status).toBe(404)
    expect((await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkgA, confirm: true, expected: { sha256: expected.sha256 } })).status).toBe(400)

    const installed = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId,
      package: pkgA,
      confirm: true,
      expected,
    })
    expect(installed.status, JSON.stringify(installed.body)).toBe(200)
    expect(installed.body).toMatchObject({ name: pkgA, version: '1.0.0', activeVersion: '1.0.0', enabled: true, status: 'active' })
    expect(installed.body.source).toMatchObject({ url: 'upload:my-bundle.zip', commit: release.index.commit, sha256: expected.sha256 })
    // Only the selected package was installed; the other one is not registered.
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.a`)).status).toBe(200)
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.b`)).status).toBe(404)
    const nodeInfo = await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.a`)
    expect(nodeInfo.body.plugin).toEqual({ name: pkgA, version: '1.0.0' })
    // Successful install removes the staged upload; reusing the id is gone.
    expect(existsSync(stageDir)).toBe(false)
    const reuse = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkgA, confirm: true, expected })
    expect(reuse.status).toBe(404)
    expect(reuse.body.error.code).toBe('plugin.upload_expired')

    // Audit records resolve/install-upload without archive contents or secrets.
    const audits = await apiJson(server.url, admin.token, 'GET', '/api/system/audits?size=200')
    const actions = audits.body.items.map((a: any) => a.action)
    expect(actions).toContain('plugin.resolve-upload')
    expect(actions).toContain('plugin.install-upload')
    const resolvedAudit = audits.body.items.find((a: any) => a.action === 'plugin.resolve-upload' && a.details?.uploadId === uploadId)
    expect(resolvedAudit.details).toMatchObject({ filename: 'my-bundle.zip', commit: release.index.commit })
    const installAudit = audits.body.items.find(
      (a: any) => a.action === 'plugin.install-upload' && a.details?.uploadId === uploadId && a.details?.activated === true,
    )
    expect(installAudit, 'successful install-upload audit should carry uploadId').toBeTruthy()
    expect(installAudit.details).toMatchObject({ name: pkgA, version: '1.0.0', commit: release.index.commit, uploadId })
    const serializedAudits = JSON.stringify(audits.body)
    expect(serializedAudits).not.toContain('PK\\u0003\\u0004')
    expect(serializedAudits.includes(Buffer.from(zip.subarray(0, 16)).toString('base64').slice(0, 12))).toBe(false)
  })

  it('accepts .tgz / .tar.gz uploads and zip bundles with a single top-level directory', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    // tgz bundle wrapped in a single top-level directory
    const tgzPath = buildBundleTgz(release, { wrapDir: 'bundle-root' })
    const tgzBytes = readFileSync(tgzPath)
    const res = await uploadArchive(server.url, { token: admin.token }, 'release.tar.gz', tgzBytes, 'application/gzip')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.uploadId).toMatch(/^[0-9a-f]{32}$/)
    expect(res.body.release).toMatchObject({ tag: `release.${tag}`, commit: release.index.commit, url: 'upload:release.tar.gz' })
    const pkgB = `@up/${tag}-b`
    const installed = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId: res.body.uploadId,
      package: pkgB,
      confirm: true,
      expected: expectedFor(release, pkgB),
    })
    expect(installed.status, JSON.stringify(installed.body)).toBe(200)
    expect(installed.body).toMatchObject({ name: pkgB, activeVersion: '1.0.0', status: 'active' })
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.b`)).status).toBe(200)
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.a`)).status).toBe(404)

    // root-layout .tgz accepted with application/x-gzip and with application/octet-stream
    const tagRoot = nextTag()
    const rootRelease = makeRelease(tagRoot)
    const rootTgz = readFileSync(buildBundleTgz(rootRelease))
    for (const [filename, contentType] of [
      ['root-bundle.tgz', 'application/x-gzip'],
      ['root-bundle-2.tgz', 'application/octet-stream'],
    ] as const) {
      const rootRes = await uploadArchive(server.url, { token: admin.token }, filename, rootTgz, contentType)
      expect(rootRes.status, `${filename} (${contentType}): ${JSON.stringify(rootRes.body)}`).toBe(200)
      expect(rootRes.body.uploadId).toMatch(/^[0-9a-f]{32}$/)
      expect(rootRes.body.release).toMatchObject({ tag: `release.${tagRoot}`, commit: rootRelease.index.commit, url: `upload:${filename}` })
      expect(rootRes.body.plugins).toHaveLength(2)
    }

    // zip bundle with a single top-level directory
    const tag2 = nextTag()
    const release2 = makeRelease(tag2)
    const nestedZip = zipFromRelease(release2, { prefix: 'plugin-bundle' })
    const res2 = await uploadArchive(server.url, { token: admin.token }, 'nested.zip', nestedZip, 'application/zip')
    expect(res2.status, JSON.stringify(res2.body)).toBe(200)
    expect(res2.body.plugins).toHaveLength(2)
    const pkg2 = `@up/${tag2}-a`
    const installed2 = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', {
      uploadId: res2.body.uploadId,
      package: pkg2,
      confirm: true,
      expected: expectedFor(release2, pkg2),
    })
    expect(installed2.status, JSON.stringify(installed2.body)).toBe(200)
  })

  it('accepts .zip files for the existing server-local resolve-bundle / install-bundle endpoints', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const zipFile = join(tempDir(`eps-upload-localzip-${tag}-`), 'bundle.zip')
    writeFileSync(zipFile, zipFromRelease(release, { prefix: 'local' }))
    const pkg = `@up/${tag}-a`
    const resolved = await apiJson(server.url, admin.token, 'POST', '/api/plugins/resolve-bundle', { path: zipFile })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    expect(resolved.body.release).toMatchObject({ tag: `release.${tag}`, commit: release.index.commit, url: zipFile })
    expect(resolved.body.plugins.map((p: any) => p.name).sort()).toEqual([`@up/${tag}-a`, `@up/${tag}-b`].sort())
    const installed = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-bundle', {
      path: zipFile,
      package: pkg,
      confirm: true,
      expected: expectedFor(release, pkg),
    })
    expect(installed.status, JSON.stringify(installed.body)).toBe(200)
    expect(installed.body).toMatchObject({ name: pkg, activeVersion: '1.0.0', status: 'active' })
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.a`)).status).toBe(200)
  })

  it('rejects hostile/corrupt/incomplete ZIP archives and unsupported types, leaving the server healthy', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const reject = async (label: string, zip: Buffer, expectedCode: string, status = 422, filename = 'hostile.zip', contentType = 'application/zip'): Promise<void> => {
      const before = stagedDirs().length
      const res = await uploadArchive(server.url, { token: admin.token }, filename, zip, contentType)
      expect(res.status, `${label}: ${JSON.stringify(res.body)}`).toBe(status)
      expect(res.body?.error?.code, `${label}: ${JSON.stringify(res.body)}`).toBe(expectedCode)
      expect(stagedDirs().length, `${label}: no staged upload should remain`).toBe(before)
    }

    // traversal, absolute path, backslash, symlink, special file, duplicate path, reserved name
    await reject('traversal', buildZip([{ name: '../escape.txt', content: 'x' }]), 'plugin.invalid_package')
    await reject('absolute', buildZip([{ name: '/etc/passwd', content: 'x' }]), 'plugin.invalid_package')
    await reject('backslash', buildZip([{ name: 'dir\\evil.txt', content: 'x' }]), 'plugin.invalid_package')
    await reject('symlink', buildZip([{ name: 'link', content: '/etc/passwd', mode: 0o120777 }]), 'plugin.invalid_package')
    await reject('special-fifo', buildZip([{ name: 'fifo', content: '', mode: 0o010644 }]), 'plugin.invalid_package')
    await reject('duplicate', buildZip([{ name: 'a.txt', content: '1' }, { name: 'a.txt', content: '2' }]), 'plugin.invalid_package')
    await reject('reserved-name', buildZip([{ name: 'CON.txt', content: 'x' }]), 'plugin.invalid_package')
    await reject('overlong-path', buildZip([{ name: `${'p'.repeat(200)}/${'n'.repeat(45)}.txt`, content: 'x' }]), 'plugin.invalid_package')
    // oversized declared entries (preflight before any extraction)
    await reject('oversized-single', buildZip([{ name: 'big.bin', content: 'x', declaredSize: 32 * 1024 * 1024 + 1 }]), 'plugin.invalid_package')
    await reject('oversized-total', buildZip([
      { name: 'a.bin', content: 'a', declaredSize: 25 * 1024 * 1024 },
      { name: 'b.bin', content: 'b', declaredSize: 25 * 1024 * 1024 },
      { name: 'c.bin', content: 'c', declaredSize: 25 * 1024 * 1024 },
    ]), 'plugin.invalid_package')
    // more than 512 entries
    const many: ZipSpec[] = [{ name: 'eps-plugins.json', content: '{}' }]
    for (let i = 0; i < 512; i++) many.push({ name: `f${i}.txt`, content: 'x' })
    await reject('too-many-entries', buildZip(many), 'plugin.invalid_package')
    // structurally valid zip but not a plugin bundle (no index / two top-level dirs / missing tarball / unsafe tarball name)
    await reject('no-index', buildZip([{ name: 'readme.txt', content: 'hello' }]), 'plugin.invalid_index')
    await reject('two-top-dirs', buildZip([
      { name: 'a/eps-plugins.json', content: '{}' },
      { name: 'b/readme.txt', content: 'x' },
    ]), 'plugin.invalid_index')
    const indexObj = JSON.parse(readFileSync(release.indexFile, 'utf8'))
    const missingTarballIndex = { ...indexObj, plugins: [{ ...indexObj.plugins[0], tarball: 'missing-1.0.0.tgz' }] }
    await reject('missing-tarball', buildZip([{ name: 'eps-plugins.json', content: JSON.stringify(missingTarballIndex) }]), 'plugin.invalid_index')
    const unsafeNameIndex = { ...indexObj, plugins: [{ ...indexObj.plugins[0], tarball: '-evil.tgz' }] }
    await reject('unsafe-tarball-name', buildZip([{ name: 'eps-plugins.json', content: JSON.stringify(unsafeNameIndex) }, { name: '-evil.tgz', content: 'x' }]), 'plugin.invalid_index')
    await reject('invalid-index-json', buildZip([{ name: 'eps-plugins.json', content: '{not json' }]), 'plugin.invalid_index')
    // duplicate entry names with different unix modes are still duplicate paths
    await reject('duplicate-dir-file', buildZip([{ name: 'a', content: 'x' }, { name: 'a/', directory: true }]), 'plugin.invalid_package')
    // not an archive / wrong magic
    await reject('corrupt-zip', Buffer.from('this is not a zip archive'), 'plugin.invalid_package')
    // gzip magic mismatch for .tgz
    await reject('corrupt-gzip', Buffer.from('not gzip bytes'), 'plugin.invalid_package', 422, 'bundle.tgz', 'application/gzip')
    // unsupported filename extension / content types / missing filename
    await reject('unsupported-ext', buildZip([]), 'plugin.unsupported_archive', 415, 'bundle.rar', 'application/octet-stream')
    await reject('unsupported-content-type', buildZip([]), 'plugin.unsupported_archive', 415, 'bundle.zip', 'text/plain')
    await reject('json-content-type', buildZip([]), 'plugin.unsupported_archive', 415, 'bundle.zip', 'application/json')
    const noFilename = await uploadArchive(server.url, { token: admin.token }, null, zipFromRelease(release), 'application/zip')
    expect(noFilename.status).toBe(400)
    expect(noFilename.body.error.code).toBe('invalid_request')

    // server survived every hostile archive and the staging area is clean
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
    expect((await apiJson(server.url, admin.token, 'GET', '/api/plugins')).body.items.some((p: any) => p.name.startsWith('@up/') && p.name.includes(tag))).toBe(false)
  })

  it('rejects tampered tarball content at install time and keeps the upload retryable', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const pkg = `@up/${tag}-a`
    const tampered = zipFromRelease(release, { tamperTarball: release.plugins[0]!.tarball })
    const resolved = await uploadArchive(server.url, { token: admin.token }, 'tampered.zip', tampered, 'application/zip')
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    const uploadId = resolved.body.uploadId
    const expected = expectedFor(release, pkg)
    const install = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkg, confirm: true, expected })
    expect(install.status).toBe(422)
    expect(install.body.error.code).toBe('plugin.digest_mismatch')
    // The staged upload survives a failed install so the operator can retry until expiry.
    expect(existsSync(join(uploadsDir(), uploadId, 'bundle', 'eps-plugins.json'))).toBe(true)
    const retry = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkg, confirm: true, expected })
    expect(retry.status).toBe(422)
    expect(retry.body.error.code).toBe('plugin.digest_mismatch')
    expect(existsSync(join(uploadsDir(), uploadId))).toBe(true)
  })

  it('enforces admin RBAC, CSRF for cookie writes, upload expiry and the 64 MiB size limit', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const zip = zipFromRelease(release)
    const pkg = `@up/${tag}-a`
    const expected = expectedFor(release, pkg)

    // RBAC: viewer / operator / editor are all denied for upload + install-upload.
    for (const role of ['viewer', 'operator', 'editor'] as const) {
      const username = `upload-${role}-${tag}`
      const created = await apiJson(server.url, admin.token, 'POST', '/api/users', { username, displayName: role, password: 'Role-Pass-2026!', role })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const creds = await login(server.url, username, 'Role-Pass-2026!')
      const res = await uploadArchive(server.url, { token: creds.token }, 'bundle.zip', zip, 'application/zip')
      expect(res.status, `${role} resolve-upload`).toBe(403)
      const install = await apiJson(server.url, creds.token, 'POST', '/api/plugins/install-upload', {
        uploadId: '0'.repeat(32),
        package: pkg,
        confirm: true,
        expected,
      })
      expect(install.status, `${role} install-upload`).toBe(403)
    }

    // Anonymous uploads are rejected (401).
    const anon = await uploadArchive(server.url, {}, 'bundle.zip', zip, 'application/zip')
    expect(anon.status).toBe(401)

    // Cookie-authenticated writes require x-csrf-token; Bearer does not.
    const noCsrf = await uploadArchive(server.url, { cookie: admin.cookie }, 'bundle.zip', zip, 'application/zip')
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    const wrongCsrf = await uploadArchive(server.url, { cookie: admin.cookie, csrf: 'wrong-token' }, 'bundle.zip', zip, 'application/zip')
    expect(wrongCsrf.status).toBe(403)
    const okCookie = await uploadArchive(server.url, { cookie: admin.cookie, csrf: admin.csrf }, 'bundle.zip', zip, 'application/zip')
    expect(okCookie.status, JSON.stringify(okCookie.body)).toBe(200)
    const uploadId = okCookie.body.uploadId
    const installNoCsrf = await fetch(`${server.url}/api/plugins/install-upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({ uploadId, package: pkg, confirm: true, expected }),
    })
    expect(installNoCsrf.status).toBe(403)
    expect(((await installNoCsrf.json()) as any).error.code).toBe('csrf_failed')

    // Unknown / malformed upload ids -> 404 plugin.upload_expired.
    for (const badId of ['0'.repeat(32), '../etc', 'not-an-id', 'A'.repeat(32)]) {
      const res = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId: badId, package: pkg, confirm: true, expected })
      expect(res.status, `uploadId=${badId}`).toBe(404)
      expect(res.body.error.code).toBe('plugin.upload_expired')
    }

    // Expired upload: rewriting expiresAt into the past makes install return 404 upload_expired and deletes the stage.
    const stageDir = join(uploadsDir(), uploadId)
    const metaPath = join(stageDir, 'meta.json')
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    meta.expiresAt = new Date(Date.now() - 1000).toISOString()
    writeFileSync(metaPath, JSON.stringify(meta))
    const expiredInstall = await apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId, package: pkg, confirm: true, expected })
    expect(expiredInstall.status).toBe(404)
    expect(expiredInstall.body.error.code).toBe('plugin.upload_expired')
    expect(existsSync(stageDir)).toBe(false)

    // Expired stages are swept on the next upload as well; live stages are preserved.
    const live = await uploadArchive(server.url, { token: admin.token }, 'live.zip', zip, 'application/zip')
    expect(live.status).toBe(200)
    const liveId = live.body.uploadId
    const staleId = 'a'.repeat(32)
    const staleDir = join(uploadsDir(), staleId)
    // Create a stale stage by copying the live one and marking it expired.
    const staleFiles = await import('node:fs/promises')
    await staleFiles.cp(join(uploadsDir(), liveId), staleDir, { recursive: true })
    const staleMeta = JSON.parse(readFileSync(join(staleDir, 'meta.json'), 'utf8'))
    staleMeta.uploadId = staleId
    staleMeta.expiresAt = new Date(Date.now() - 5000).toISOString()
    writeFileSync(join(staleDir, 'meta.json'), JSON.stringify(staleMeta))
    const another = await uploadArchive(server.url, { token: admin.token }, 'another.zip', zip, 'application/zip')
    expect(another.status).toBe(200)
    expect(existsSync(staleDir)).toBe(false)
    expect(existsSync(join(uploadsDir(), liveId))).toBe(true)
    expect(existsSync(join(uploadsDir(), another.body.uploadId))).toBe(true)

    // Uploads over 64 MiB are rejected with 413 plugin.upload_too_large (route-level limit). A raw
    // HTTP client is used because fetch/undici may surface EPIPE while still writing the oversized body.
    // Declare an oversized Content-Length (the server rejects from the header before reading the body) while
    // sending a tiny payload so the HTTP response is delivered deterministically instead of racing an EPIPE.
    const tooLarge = await new Promise<{ status: number; body: any }>((resolvePromise, rejectPromise) => {
      const url = new URL(`${server.url}/api/plugins/resolve-upload?filename=huge.zip`)
      const timer = setTimeout(() => rejectPromise(new Error('timed out waiting for 413 response')), 10_000)
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: {
            authorization: `Bearer ${admin.token}`,
            'content-type': 'application/zip',
            'content-length': String(64 * 1024 * 1024 + 4096),
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            clearTimeout(timer)
            try {
              resolvePromise({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
            } catch (err) {
              rejectPromise(err)
            }
          })
        },
      )
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EPIPE' || err.code === 'ECONNRESET') return
        clearTimeout(timer)
        rejectPromise(err)
      })
      req.end(Buffer.alloc(1024, 0x50))
    })
    expect(tooLarge.status, JSON.stringify(tooLarge.body)).toBe(413)
    expect(tooLarge.body.error.code).toBe('plugin.upload_too_large')
    expect(stagedDirs().length).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('rejects unauthenticated / CSRF-less requests and oversized Content-Length in onRequest before reading the body', async () => {
    const base = `${server.url}/api/plugins/resolve-upload?filename=bundle.zip`
    // Unauthenticated, headers only (Content-Length 1024, no body sent): must get 401 immediately.
    const unauth = await earlyResponse(base, { 'content-type': 'application/zip', 'content-length': '1024' })
    expect(unauth.status, JSON.stringify(unauth.body)).toBe(401)
    expect(unauth.body.error.code).toBe('unauthenticated')
    // Cookie session without CSRF token, headers only: 403 csrf_failed without waiting for the body.
    const noCsrf = await earlyResponse(base, { 'content-type': 'application/zip', 'content-length': '1024', cookie: admin.cookie })
    expect(noCsrf.status, JSON.stringify(noCsrf.body)).toBe(403)
    expect(noCsrf.body.error.code).toBe('csrf_failed')
    // Authenticated admin declaring >64 MiB: 413 before any body byte is read.
    const huge = await earlyResponse(base, {
      'content-type': 'application/zip',
      'content-length': String(64 * 1024 * 1024 + 4096),
      authorization: `Bearer ${admin.token}`,
    })
    expect(huge.status, JSON.stringify(huge.body)).toBe(413)
    expect(huge.body.error.code).toBe('plugin.upload_too_large')
    // Server is still healthy afterwards.
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
  })

  it('serialises concurrent installs of the same package (one 200, one 409) and keeps disk/DB consistent', async () => {
    const tag = nextTag()
    const release = makeRelease(tag)
    const zip = zipFromRelease(release)
    const resolved = await uploadArchive(server.url, { token: admin.token }, 'concurrent.zip', zip, 'application/zip')
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    const uploadId: string = resolved.body.uploadId
    const pkg = `@up/${tag}-a`
    const expected = expectedFor(release, pkg)
    const body = { uploadId, package: pkg, confirm: true, expected }
    const [first, second] = await Promise.all([
      apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', body),
      apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', body),
    ])
    const statuses = [first.status, second.status].sort((a, b) => a - b)
    expect(statuses, `concurrent installs: ${JSON.stringify([first.body, second.body])}`).toEqual([200, 409])
    const conflict = first.status === 409 ? first : second
    expect(conflict.body.error.code).toBe('plugin.already_installed')
    const winner = first.status === 200 ? first : second
    expect(winner.body).toMatchObject({ name: pkg, version: '1.0.0', activeVersion: '1.0.0', status: 'active', enabled: true })
    expect(winner.body.source?.sha256).toBe(expected.sha256)

    // DB row and on-disk immutable version directory agree.
    const row = server.ctx.db.get<{ dir: string; sha256: string }>('SELECT dir, sha256 FROM plugin_versions WHERE name = ? AND version = ?', [pkg, '1.0.0'])
    expect(row).toBeTruthy()
    expect(row!.sha256).toBe(expected.sha256)
    expect(existsSync(join(row!.dir, 'package.json'))).toBe(true)
    const versions = server.ctx.db.all<{ version: string }>('SELECT version FROM plugin_versions WHERE name = ?', [pkg])
    expect(versions.map((v) => v.version)).toEqual(['1.0.0'])
    // Plugin is active and usable; consumed upload stage is gone.
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag}.echo.a`)).status).toBe(200)
    expect(existsSync(join(uploadsDir(), uploadId))).toBe(false)
    const audits = await apiJson(server.url, admin.token, 'GET', '/api/system/audits?size=200')
    const successAudits = audits.body.items.filter((a: any) => a.action === 'plugin.install-upload' && a.details?.uploadId === uploadId && a.details?.activated === true)
    expect(successAudits).toHaveLength(1)

    // Two different packages from the same upload installed concurrently both succeed; cleanup waits for both.
    const tag2 = nextTag()
    const release2 = makeRelease(tag2)
    const resolved2 = await uploadArchive(server.url, { token: admin.token }, 'two-packages.zip', zipFromRelease(release2), 'application/zip')
    expect(resolved2.status, JSON.stringify(resolved2.body)).toBe(200)
    const uploadId2: string = resolved2.body.uploadId
    const pkgA = `@up/${tag2}-a`
    const pkgB = `@up/${tag2}-b`
    const pair = await Promise.all([
      apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId: uploadId2, package: pkgA, confirm: true, expected: expectedFor(release2, pkgA) }),
      apiJson(server.url, admin.token, 'POST', '/api/plugins/install-upload', { uploadId: uploadId2, package: pkgB, confirm: true, expected: expectedFor(release2, pkgB) }),
    ])
    expect(pair.map((r) => r.status), JSON.stringify(pair.map((r) => r.body))).toEqual([200, 200])
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag2}.echo.a`)).status).toBe(200)
    expect((await apiJson(server.url, admin.token, 'GET', `/api/nodetypes/${tag2}.echo.b`)).status).toBe(200)
    expect(existsSync(join(uploadsDir(), uploadId2))).toBe(false)
  })
})
