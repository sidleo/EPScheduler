import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, type RunningServer } from '@epscheduler/server'
import { buildRelease, echoNode, type BuiltRelease } from '../../../tests/helpers/plugin-fixtures.js'
import { verifyFetchedBundle } from '../src/fetch.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')
const ADMIN_PASS = 'Fetch-Admin-Pass-2026!'
// Built at runtime so secret scanners do not flag this synthetic fixture value.
const TOKEN = ['ghp', 'FAKEfetchclitoken0123456789'].join('_')

function cli(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...process.env, ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000, cwd, maxBuffer: 8 * 1024 * 1024 },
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

interface FakeRequest {
  method: string
  path: string
  authorization: string | null
}

interface FakeGithub {
  base: string
  server: Server
  requests: FakeRequest[]
  close: () => Promise<void>
}

function startFakeGithub(release: BuiltRelease): Promise<FakeGithub> {
  const requests: FakeRequest[] = []
  let base = ''
  const indexJson = JSON.stringify(release.index)
  const tamperedByName = new Map<string, Buffer>()
  for (const p of release.plugins) {
    tamperedByName.set(p.tarball, Buffer.concat([readFileSync(p.tarballPath), Buffer.from('tampered')]))
  }
  // Index whose tarball name passes schema validation (no slash) but fails the safe file-name rule.
  const unsafeIndex = {
    ...release.index,
    plugins: [{ ...release.plugins[0]!.indexEntry, name: '@cli/unsafe', tarball: '-evil.tgz' }],
  }
  const send = (res: ServerResponse, status: number, body: string | Buffer, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type })
    res.end(body)
  }
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    requests.push({ method: req.method ?? 'GET', path, authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : null })
    const releaseBody = (tag: string): string =>
      JSON.stringify({
        tag_name: tag,
        target_commitish: release.index.commit,
        draft: false,
        assets: [
          {
            name: 'eps-plugins.json',
            url: `${base}/assets/eps-plugins.json`,
            browser_download_url: `${base}/assets/eps-plugins.json`,
          },
          ...release.plugins.map((p) => ({
            name: p.tarball,
            url: `${base}/assets/${p.tarball}`,
            browser_download_url: `${base}/assets/${p.tarball}`,
          })),
        ],
      })
    if (path === '/assets/eps-plugins.json') return send(res, 200, indexJson)
    if (path === '/assets/unsafe-eps-plugins.json') return send(res, 200, JSON.stringify(unsafeIndex))
    if (path.startsWith('/assets/')) {
      const name = decodeURIComponent(path.slice('/assets/'.length))
      const p = release.plugins.find((x) => x.tarball === name)
      if (!p) return send(res, 404, JSON.stringify({ message: 'Not Found' }))
      return send(res, 200, readFileSync(p.tarballPath), 'application/octet-stream')
    }
    if (path === '/assets/tampered-eps-plugins.json') return send(res, 200, indexJson)
    if (path.startsWith('/assets-tampered/')) {
      const name = decodeURIComponent(path.slice('/assets-tampered/'.length))
      const bytes = tamperedByName.get(name)
      if (!bytes) return send(res, 404, '{}')
      return send(res, 200, bytes, 'application/octet-stream')
    }
    const m = /^\/repos\/fixture-org\/([^/]+)(?:\/releases\/(latest|tags\/(.+)))?$/.exec(path)
    if (!m) return send(res, 404, JSON.stringify({ message: 'Not Found' }))
    const repo = decodeURIComponent(m[1]!)
    const isRelease = path.includes('/releases/')
    if (repo === 'private-repo') return send(res, 404, JSON.stringify({ message: 'Not Found' }))
    if (repo === 'empty-repo') {
      if (isRelease) return send(res, 404, JSON.stringify({ message: 'Not Found' }))
      return send(res, 200, JSON.stringify({ full_name: 'fixture-org/empty-repo' }))
    }
    if (repo === 'unsafe-repo') {
      if (path.endsWith('/releases/latest')) {
        return send(
          res,
          200,
          JSON.stringify({
            tag_name: 'unsafe.1',
            target_commitish: release.index.commit,
            draft: false,
            assets: [{ name: 'eps-plugins.json', url: `${base}/assets/unsafe-eps-plugins.json`, browser_download_url: `${base}/assets/unsafe-eps-plugins.json` }],
          }),
        )
      }
      return send(res, 404, '{}')
    }
    if (repo === 'tampered-repo') {
      if (path.endsWith('/releases/latest')) {
        return send(
          res,
          200,
          JSON.stringify({
            tag_name: 'tampered.1',
            target_commitish: release.index.commit,
            draft: false,
            assets: [
              { name: 'eps-plugins.json', url: `${base}/assets/eps-plugins.json`, browser_download_url: `${base}/assets/eps-plugins.json` },
              ...release.plugins.map((p) => ({ name: p.tarball, url: `${base}/assets-tampered/${p.tarball}`, browser_download_url: `${base}/assets-tampered/${p.tarball}` })),
            ],
          }),
        )
      }
      return send(res, 404, '{}')
    }
    // default repo: fixture-org/fake-repo
    if (!isRelease) return send(res, 200, JSON.stringify({ full_name: `fixture-org/${repo}` }))
    if (path.endsWith('/releases/latest')) return send(res, 200, releaseBody('train.1'))
    const tag = decodeURIComponent(m[3] ?? '')
    if (tag === 'train.1' || tag === 'v1') return send(res, 200, releaseBody('train.1'))
    return send(res, 404, JSON.stringify({ message: 'Not Found' }))
  }
  return new Promise((resolvePromise, reject) => {
    const server = createServer(handle)
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr !== 'object') return reject(new Error('no address'))
      base = `http://127.0.0.1:${addr.port}`
      resolvePromise({
        base,
        server,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      })
    })
  })
}

describe('eps plugin fetch (standalone offline bundle builder)', () => {
  let release: BuiltRelease
  let github: FakeGithub
  let tmp: string
  let server: RunningServer
  let adminToken: string

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'eps-cli-fetch-'))
    release = buildRelease(
      [
        { name: '@cli/fetch-plugin-a', version: '1.0.0', displayName: 'Fetch A', nodes: [echoNode('fetcha.echo', 'Fetch A echo')] },
        { name: '@cli/fetch-plugin-b', version: '2.3.4', displayName: 'Fetch B', nodes: [echoNode('fetchb.echo', 'Fetch B echo')] },
      ],
      { dir: join(tmp, 'release'), release: 'train.1' },
    )
    github = await startFakeGithub(release)
    server = await startServer({
      dataDir: join(tmp, 'data'),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    const login = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
    })
    adminToken = ((await login.json()) as { accessToken: string }).accessToken
  }, 30_000)

  afterAll(async () => {
    await github.close()
    await server.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  const fetchEnv = (): Record<string, string> => ({
    EPS_GITHUB_API_BASE: github.base,
    EPS_GITHUB_TOKEN: TOKEN,
    EPS_CONFIG_DIR: join(tmp, 'cfg'),
  })

  it('fetches all packages from a GitHub Release and the resulting bundle installs offline', async () => {
    const outDir = join(tmp, 'bundle-all')
    const res = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo', '--out', outDir, '--json'], fetchEnv())
    expect(res.code, res.stderr).toBe(0)
    const result = JSON.parse(res.stdout)
    expect(result.outDir).toBe(outDir)
    expect(result.repository).toEqual({ url: 'https://github.com/fixture-org/fake-repo', owner: 'fixture-org', repo: 'fake-repo' })
    expect(result.release).toMatchObject({ tag: 'train.1', commit: release.index.commit, releaseName: 'train.1' })
    expect(result.requestedRef).toBeNull()
    expect(result.packages.map((p: any) => p.name).sort()).toEqual(['@cli/fetch-plugin-a', '@cli/fetch-plugin-b'])
    for (const pkg of result.packages) {
      expect(existsSync(pkg.path)).toBe(true)
      expect(pkg.path).toBe(join(outDir, pkg.tarball))
      const original = release.plugins.find((p) => p.spec.name === pkg.name)!
      expect(pkg.tarball).toBe(original.tarball)
      expect(pkg.sha256).toBe(original.sha256)
      expect(readFileSync(pkg.path).equals(readFileSync(original.tarballPath))).toBe(true)
    }
    // Files written and manifest consistent.
    const names = readdirSync(outDir).sort()
    expect(names).toEqual(['eps-plugin-bundle.json', 'eps-plugins.json', ...release.plugins.map((p) => p.tarball)].sort())
    const index = JSON.parse(readFileSync(join(outDir, 'eps-plugins.json'), 'utf8'))
    expect(index.format).toBe(1)
    expect(index.commit).toBe(release.index.commit)
    expect(index.plugins.map((p: any) => p.name).sort()).toEqual(['@cli/fetch-plugin-a', '@cli/fetch-plugin-b'])
    const manifest = JSON.parse(readFileSync(join(outDir, 'eps-plugin-bundle.json'), 'utf8'))
    expect(manifest).toMatchObject({ format: 1, generator: 'eps plugin fetch', repository: { url: 'https://github.com/fixture-org/fake-repo' } })
    expect(manifest.packages).toHaveLength(2)
    // Token was sent to the GitHub API (same origin as EPS_GITHUB_API_BASE) but never printed or persisted.
    expect(github.requests.some((r) => r.path.startsWith('/assets/') && r.authorization === `Bearer ${TOKEN}`)).toBe(true)
    expect(res.stdout.includes(TOKEN)).toBe(false)
    expect(res.stderr.includes(TOKEN)).toBe(false)
    expect(readFileSync(join(outDir, 'eps-plugin-bundle.json'), 'utf8').includes(TOKEN)).toBe(false)
    // Bundle self-check.
    const check = verifyFetchedBundle(outDir)
    expect(check.ok, JSON.stringify(check.issues)).toBe(true)

    // Offline installation self-check against a real server (no GitHub access involved).
    const a = release.plugins.find((p) => p.spec.name === '@cli/fetch-plugin-a')!
    const install = await fetch(`${server.url}/api/plugins/install-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ path: outDir, package: '@cli/fetch-plugin-a', confirm: true, expected: { commit: release.index.commit, sha256: a.sha256 } }),
    })
    expect(install.status, await install.clone().text()).toBe(200)
    const info: any = await install.json()
    expect(info).toMatchObject({ name: '@cli/fetch-plugin-a', version: '1.0.0', activeVersion: '1.0.0', enabled: true, status: 'active' })
    const nodes = await fetch(`${server.url}/api/nodetypes/fetcha.echo`, { headers: { authorization: `Bearer ${adminToken}` } })
    expect(nodes.status).toBe(200)
    expect(((await nodes.json()) as any).plugin).toEqual({ name: '@cli/fetch-plugin-a', version: '1.0.0' })
  })

  it('supports --package selection, --ref tags and default output directory names', async () => {
    const outDir = join(tmp, 'bundle-subset')
    const res = await cli(
      ['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo', '--ref', 'train.1', '--out', outDir, '--package', '@cli/fetch-plugin-a', '--json'],
      fetchEnv(),
    )
    expect(res.code, res.stderr).toBe(0)
    const result = JSON.parse(res.stdout)
    expect(result.requestedRef).toBe('train.1')
    expect(result.packages.map((p: any) => p.name)).toEqual(['@cli/fetch-plugin-a'])
    const files = readdirSync(outDir).sort()
    expect(files).toEqual(
      ['eps-plugin-bundle.json', 'eps-plugins.json', release.plugins.find((p) => p.spec.name === '@cli/fetch-plugin-a')!.tarball].sort(),
    )
    const index = JSON.parse(readFileSync(join(outDir, 'eps-plugins.json'), 'utf8'))
    expect(index.plugins.map((p: any) => p.name)).toEqual(['@cli/fetch-plugin-a'])
    expect(verifyFetchedBundle(outDir).ok).toBe(true)

    // --all together with --package is rejected
    const conflict = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo', '--out', join(tmp, 'x'), '--all', '--package', '@cli/fetch-plugin-a'], fetchEnv())
    expect(conflict.code).not.toBe(0)
    expect(conflict.stderr).toMatch(/--all or --package/)

    // default output directory: ./eps-plugin-bundle-<repo>-<ref> in the current working directory, ref from /tree/<ref>
    const cwd = join(tmp, 'cwd')
    mkdirSync(cwd, { recursive: true })
    const def = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo/tree/train.1', '--json'], fetchEnv(), cwd)
    expect(def.code, def.stderr).toBe(0)
    const defResult = JSON.parse(def.stdout)
    const expectedDir = join(realpathSync(cwd), 'eps-plugin-bundle-fake-repo-train.1')
    expect(defResult.outDir).toBe(expectedDir)
    expect(existsSync(join(expectedDir, 'eps-plugins.json'))).toBe(true)
    expect(defResult.packages).toHaveLength(2)

    // human-readable mode prints package lines and the bundle summary
    const human = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo', '--out', join(tmp, 'bundle-human')], fetchEnv())
    expect(human.code, human.stderr).toBe(0)
    expect(human.stdout).toContain('@cli/fetch-plugin-a@1.0.0 ->')
    expect(human.stdout).toContain('Bundle written to')
    expect(human.stdout).toContain(release.index.commit)
  })

  it('fails clearly on digest mismatch, unsafe tarball names, missing releases/private repos and bad URLs, leaving no partial bundle', async () => {
    // Tampered tarball -> SHA-256 mismatch, no bundle written.
    const tamperedOut = join(tmp, 'bundle-tampered')
    const tampered = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/tampered-repo', '--out', tamperedOut], fetchEnv())
    expect(tampered.code).not.toBe(0)
    expect(tampered.stderr).toMatch(/SHA-256 mismatch/)
    expect(existsSync(join(tamperedOut, 'eps-plugins.json'))).toBe(false)
    expect(existsSync(join(tamperedOut, release.plugins[0]!.tarball))).toBe(false)
    expect(tampered.stderr.includes(TOKEN)).toBe(false)

    // Unsafe tarball filename in the index.
    const unsafe = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/unsafe-repo', '--out', join(tmp, 'bundle-unsafe')], fetchEnv())
    expect(unsafe.code).not.toBe(0)
    expect(unsafe.stderr).toMatch(/unsafe tarball file name|-evil\.tgz/i)

    // Repository exists but has no release -> distinguishable error.
    const empty = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/empty-repo', '--out', join(tmp, 'bundle-empty')], fetchEnv())
    expect(empty.code).not.toBe(0)
    expect(empty.stderr).toMatch(/no published release/)

    // Private/nonexistent repository -> distinguishable error; token is not echoed.
    const priv = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/private-repo', '--out', join(tmp, 'bundle-private')], fetchEnv())
    expect(priv.code).not.toBe(0)
    expect(priv.stderr).toMatch(/private or does not exist/i)
    expect(priv.stderr.includes(TOKEN)).toBe(false)

    // Unknown package selection lists what is available.
    const unknownPkg = await cli(['plugin', 'fetch', 'https://github.com/fixture-org/fake-repo', '--out', join(tmp, 'bundle-unknown'), '--package', '@cli/nope'], fetchEnv())
    expect(unknownPkg.code).not.toBe(0)
    expect(unknownPkg.stderr).toMatch(/not found in release index/)
    expect(unknownPkg.stderr).toContain('@cli/fetch-plugin-a')

    // URL with credentials must be rejected and must not echo the token.
    const badUrl = await cli(['plugin', 'fetch', `https://user:${TOKEN}@github.com/fixture-org/fake-repo`, '--out', join(tmp, 'bundle-bad')], fetchEnv())
    expect(badUrl.code).not.toBe(0)
    expect(badUrl.stderr).toMatch(/Only https:\/\/github\.com/)
    expect(badUrl.stderr.includes(TOKEN)).toBe(false)
    expect(badUrl.stdout.includes(TOKEN)).toBe(false)

    // Non-GitHub host is rejected before any network access.
    const otherHost = await cli(['plugin', 'fetch', 'https://example.com/fixture-org/fake-repo', '--out', join(tmp, 'bundle-other')], fetchEnv())
    expect(otherHost.code).not.toBe(0)
    expect(otherHost.stderr).toMatch(/https:\/\/github\.com/)
  })
})
