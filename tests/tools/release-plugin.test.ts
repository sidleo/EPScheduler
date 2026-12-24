/**
 * Release pipeline tool tests (scripts/release-plugin.mjs).
 *
 * These tests spawn the script as a child process against temporary git
 * repositories and a local fake HTTP server. They never touch a real server,
 * publish anything, or read real credentials.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT = join(REPO_ROOT, 'scripts/release-plugin.mjs')

const tempDirs: string[] = []
function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `eps-release-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const result = spawnSyncResult('git', ['-C', cwd, ...args])
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

// Small synchronous spawn helper used only for git setup; the CLI itself is spawned asynchronously so
// in-process fake HTTP servers can answer its requests.
import { spawnSync } from 'node:child_process'
function spawnSyncResult(command: string, args: string[], cwd?: string) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 15000 })
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function baseManifest(): Record<string, unknown> {
  return {
    name: '@acme/plugin-demo',
    version: '1.2.3',
    description: 'Demo plugin for release pipeline tests',
    license: 'MIT',
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      '.': {
        types: './dist/index.d.ts',
        default: './dist/index.js',
      },
    },
    files: ['dist', 'src', 'web', 'files'],
    engines: { epscheduler: '>=1.0.0 <2' },
    epscheduler: {
      apiVersion: 1,
      displayName: 'Demo nodes',
      description: 'Demo nodes for release pipeline tests',
      permissions: ['network'],
      nodes: [
        { code: 'demo.echo', displayName: 'Echo' },
        { code: 'demo.read', displayName: 'Read' },
      ],
    },
  }
}

function packageDirOf(repo: string): string {
  return join(repo, 'plugins/demo')
}

function makeRepo(manifest: Record<string, unknown> = baseManifest(), tag = 'base'): string {
  const dir = tempDir(`repo-${tag}`)
  const pkg = packageDirOf(dir)
  const write = (relative: string, content: string) => {
    const absolute = join(pkg, relative)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
  const writeRoot = (relative: string, content: string) => {
    const absolute = join(dir, relative)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
  write('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  write(
    'README.md',
    `# @acme/plugin-demo\n\n- Package: \`@acme/plugin-demo\`, version \`1.2.3\`, license MIT\n- Example: \`node scripts/release-plugin.mjs --release 1.2.3\`\n- Output: \`acme-plugin-demo-1.2.3.tgz\`\n`,
  )
  write(
    'README.zh-CN.md',
    `# @acme/plugin-demo\n\n- 包名：\`@acme/plugin-demo\`，版本 \`1.2.3\`，许可证 MIT\n- 产物：\`acme-plugin-demo-1.2.3.tgz\`\n`,
  )
  write('dist/index.js', `export default { name: '@acme/plugin-demo', apply() {} }\n`)
  write('dist/index.d.ts', `declare const plugin: { name: string; apply(): void }\nexport default plugin\n`)
  write('src/helper.js', 'export const helper = 1\n')
  write('web/index.html', '<!doctype html><title>demo</title>\n')
  write('files/data.txt', 'demo data\n')
  write('secret.txt', 'not part of the release\n')
  write('node_modules/dep/index.js', 'export const ignored = true\n')
  writeRoot('other.txt', 'outside package\n')
  writeRoot('.gitignore', 'node_modules/\n')
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'release-test@example.invalid')
  git(dir, 'config', 'user.name', 'Release Test')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', `fixture ${tag}`)
  return dir
}

interface CliResult {
  status: number
  stdout: string
  stderr: string
}

function runCli(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: options.cwd ?? options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('close', (code) => resolvePromise({ status: code ?? -1, stdout, stderr }))
  })
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

interface TarEntry {
  name: string
  mode: number
  mtime: number
  uid: number
  gid: number
  size: number
  type: string
  data: Buffer
}

function readTarEntries(data: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  const octal = (buffer: Buffer, start: number, length: number) => {
    const text = buffer.subarray(start, start + length).toString('ascii').replace(/\0.*$/s, '').trim()
    return text === '' ? 0 : Number.parseInt(text, 8)
  }
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')
    const size = octal(header, 124, 12)
    const entry: TarEntry = {
      name: prefix ? `${prefix}/${name}` : name,
      mode: octal(header, 100, 8),
      uid: octal(header, 108, 8),
      gid: octal(header, 116, 8),
      size,
      mtime: octal(header, 136, 12),
      type: String.fromCharCode(header[156]),
      data: data.subarray(offset + 512, offset + 512 + size),
    }
    const checksumField = header.subarray(148, 156)
    const checksum = octal(header, 148, 8)
    let computed = 0
    for (let index = 0; index < 512; index += 1) computed += index >= 148 && index < 156 ? 0x20 : header[index]
    expect(checksum, `tar checksum for ${entry.name} (${checksumField.toString('ascii')})`).toBe(computed)
    entries.push(entry)
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

function buildArgs(repo: string, out: string, extra: string[] = []): string[] {
  return ['--package', packageDirOf(repo), '--out', out, '--release', '1.2.3', ...extra]
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
  run: (server: { url: string; requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: unknown }> }) => Promise<void>,
): Promise<void> {
  const requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: unknown }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      let body: unknown = raw.toString('utf8')
      if (raw.length > 0 && String(req.headers['content-type'] ?? '').includes('application/json')) {
        try {
          body = JSON.parse(raw.toString('utf8'))
        } catch {
          body = raw.toString('utf8')
        }
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      Promise.resolve(handler(req, res, raw)).catch((error) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'fake_error', message: String(error) } }))
      })
    })
  })
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fake server did not bind a TCP port')
  const url = `http://127.0.0.1:${address.port}`
  try {
    await run({ url, requests })
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

interface FakePluginState {
  name: string
  version: string
  activeVersion: string | null
  installedVersions: string[]
  enabled: boolean
  status: 'active' | 'disabled' | 'failed'
  nodes: Array<{ code: string; displayName: string }>
}

function pluginInfo(state: FakePluginState) {
  return {
    name: state.name,
    version: state.activeVersion ?? state.version,
    activeVersion: state.activeVersion,
    installedVersions: [...state.installedVersions],
    enabled: state.enabled,
    status: state.status,
    error: null,
    displayName: 'Demo nodes',
    description: 'Demo nodes for release pipeline tests',
    source: null,
    permissions: ['network'],
    nodes: state.nodes,
    installedAt: '2026-01-01T00:00:00.000Z',
    builtin: false,
    canDisable: true,
    components: [],
  }
}

interface ReleaseIndexLike {
  format: number
  release: string
  commit: string
  plugins: Array<{
    name: string
    version: string
    displayName: string
    description: string
    tarball: string
    sha256: string
    engines: { epscheduler: string }
    apiVersion: number
    permissions: string[]
    nodes: Array<{ code: string; displayName: string }>
  }>
}

function readBuiltBundle(outDir: string) {
  const index = JSON.parse(readFileSync(join(outDir, 'eps-plugins.json'), 'utf8')) as ReleaseIndexLike
  return { index, entry: index.plugins[0]! }
}

const OLD_NODES = [
  { code: 'demo.echo', displayName: 'Echo' },
  { code: 'demo.old', displayName: 'Old node' },
]

function makeFakeHandler(options: {
  token: string
  bundleDir: string
  index: ReleaseIndexLike
  state: FakePluginState
  rollbackOldFails?: boolean
  failVerifyNodes?: boolean
  echoTokenInError?: boolean
}) {
  const { token, bundleDir, index, state } = options
  const entry = index.plugins[0]!
  const authorized = (req: IncomingMessage) => req.headers.authorization === `Bearer ${token}`
  return (req: IncomingMessage, res: ServerResponse, raw: Buffer) => {
    const url = req.url ?? ''
    if (!authorized(req)) {
      const message = options.echoTokenInError ? `bad token ${String(req.headers.authorization ?? '')}` : 'unauthorized'
      sendJson(res, 401, { error: { code: 'unauthorized', message } })
      return
    }
    if (req.method === 'GET' && url === '/api/plugins') {
      const nodes = options.failVerifyNodes && state.activeVersion === entry.version ? [{ code: 'wrong.node', displayName: 'Wrong' }] : state.nodes
      sendJson(res, 200, { items: [pluginInfo({ ...state, nodes })] })
      return
    }
    if (req.method === 'POST' && url === '/api/plugins/resolve-bundle') {
      const body = JSON.parse(raw.toString('utf8'))
      if (body.path !== bundleDir) {
        sendJson(res, 422, { error: { code: 'invalid_path', message: `path mismatch: ${body.path}` } })
        return
      }
      sendJson(res, 200, {
        release: { tag: index.release, commit: index.commit, url: bundleDir },
        plugins: [entry],
      })
      return
    }
    if (req.method === 'POST' && url === '/api/plugins/install-bundle') {
      const body = JSON.parse(raw.toString('utf8'))
      if (body.package !== entry.name || body.confirm !== true) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'bad install payload' } })
        return
      }
      if (body.expected?.commit !== index.commit || body.expected?.sha256 !== entry.sha256) {
        sendJson(res, 409, { error: { code: 'plugin.release_mismatch', message: 'expected mismatch' } })
        return
      }
      if (!state.installedVersions.includes(entry.version)) state.installedVersions.push(entry.version)
      if (state.activeVersion === null) {
        state.activeVersion = entry.version
        state.enabled = true
        state.status = 'active'
        state.nodes = entry.nodes
      }
      sendJson(res, 200, pluginInfo(state))
      return
    }
    if (req.method === 'POST' && url === '/api/plugins/rollback') {
      const body = JSON.parse(raw.toString('utf8'))
      if (body.name !== entry.name) {
        sendJson(res, 404, { error: { code: 'not_found', message: 'plugin not found' } })
        return
      }
      if (body.version === entry.version) {
        state.activeVersion = entry.version
        state.enabled = true
        state.status = 'active'
        state.nodes = entry.nodes
        sendJson(res, 200, pluginInfo(state))
        return
      }
      if (body.version === '1.2.2') {
        if (options.rollbackOldFails) {
          const message = options.echoTokenInError ? `rollback exploded for ${String(req.headers.authorization ?? '')}` : 'rollback exploded'
          sendJson(res, 500, { error: { code: 'plugin.activation_failed', message } })
          return
        }
        state.activeVersion = '1.2.2'
        state.enabled = true
        state.status = 'active'
        state.nodes = OLD_NODES
        sendJson(res, 200, pluginInfo(state))
        return
      }
      sendJson(res, 404, { error: { code: 'not_found', message: `version ${body.version} not installed` } })
      return
    }
    if (req.method === 'POST' && url === '/api/plugins/disable') {
      state.activeVersion = null
      state.enabled = false
      state.status = 'disabled'
      sendJson(res, 200, pluginInfo(state))
      return
    }
    sendJson(res, 404, { error: { code: 'not_found', message: `unknown route ${req.method} ${url}` } })
  }
}

describe('release-plugin script', () => {
  it('builds a deterministic tarball and eps-plugins.json honoring files and metadata', async () => {
    const repo = makeRepo()
    const out1 = join(tempDir('out'), 'bundle')
    const out2 = join(tempDir('out'), 'bundle')
    const first = await runCli(buildArgs(repo, out1))
    expect(first.status, first.stderr).toBe(0)
    expect(first.stdout).toContain('built @acme/plugin-demo@1.2.3')
    const tgz1 = readFileSync(join(out1, 'acme-plugin-demo-1.2.3.tgz'))
    const index1 = readFileSync(join(out1, 'eps-plugins.json'), 'utf8')

    // Change source mtimes; deterministic output must not depend on them.
    const indexJs = join(packageDirOf(repo), 'dist/index.js')
    utimesSync(indexJs, new Date('2030-01-02T03:04:05Z'), new Date('2030-01-02T03:04:05Z'))
    const second = await runCli(buildArgs(repo, out2))
    expect(second.status, second.stderr).toBe(0)
    expect(readFileSync(join(out2, 'acme-plugin-demo-1.2.3.tgz')).equals(tgz1)).toBe(true)
    expect(readFileSync(join(out2, 'eps-plugins.json'), 'utf8')).toBe(index1)

    const parsed = JSON.parse(index1)
    const head = git(repo, 'rev-parse', 'HEAD')
    expect(parsed.format).toBe(1)
    expect(parsed.release).toBe('1.2.3')
    expect(parsed.commit).toBe(head)
    expect(parsed.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(parsed.plugins).toHaveLength(1)
    const entry = parsed.plugins[0]
    expect(entry).toMatchObject({
      name: '@acme/plugin-demo',
      version: '1.2.3',
      displayName: 'Demo nodes',
      description: 'Demo nodes for release pipeline tests',
      tarball: 'acme-plugin-demo-1.2.3.tgz',
      sha256: sha256(tgz1),
      engines: { epscheduler: '>=1.0.0 <2' },
      apiVersion: 1,
      permissions: ['network'],
    })
    expect(entry.nodes).toEqual([
      { code: 'demo.echo', displayName: 'Echo' },
      { code: 'demo.read', displayName: 'Read' },
    ])

    // Gzip header MTIME must be zero.
    expect([...tgz1.subarray(4, 8)]).toEqual([0, 0, 0, 0])
    const tar = gunzipSync(tgz1)
    const entries = readTarEntries(tar)
    const names = entries.map((item) => item.name)
    expect(names).toEqual([
      'package/README.md',
      'package/README.zh-CN.md',
      'package/dist/index.d.ts',
      'package/dist/index.js',
      'package/files/data.txt',
      'package/package.json',
      'package/src/helper.js',
      'package/web/index.html',
    ])
    expect(names).toEqual([...names].sort())
    for (const item of entries) {
      expect(item.mtime, `${item.name} mtime`).toBe(0)
      expect(item.uid, `${item.name} uid`).toBe(0)
      expect(item.gid, `${item.name} gid`).toBe(0)
      expect(item.type).toBe('0')
    }
    expect(names).not.toContain('package/secret.txt')
    expect(names.some((name) => name.includes('node_modules'))).toBe(false)
    expect(readFileSync(join(out1, 'eps-plugins.json'), 'utf8').endsWith('\n')).toBe(true)
  })

  it('--check-only validates and reports without writing any files', async () => {
    const repo = makeRepo()
    const parent = tempDir('check-only')
    const out = join(parent, 'nested', 'bundle')
    const result = await runCli(buildArgs(repo, out, ['--check-only']))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('check-only ok: @acme/plugin-demo@1.2.3')
    expect(result.stdout).toContain('sha256')
    expect(existsSync(parent) && existsSync(join(parent, 'nested'))).toBe(false)

    const json = await runCli(buildArgs(repo, out, ['--check-only', '--json']))
    expect(json.status, json.stderr).toBe(0)
    const summary = JSON.parse(json.stdout)
    expect(summary.ok).toBe(true)
    expect(summary.mode).toBe('check-only')
    expect(summary.written).toBe(false)
    expect(summary.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(out)).toBe(false)
  })

  it('rejects dirty or untracked release paths by default and honors --allow-dirty', async () => {
    const repo = makeRepo()
    const out = join(tempDir('dirty-out'), 'bundle')

    writeFileSync(join(packageDirOf(repo), 'dist/index.js'), 'export default { changed: true }\n')
    const modified = await runCli(buildArgs(repo, out))
    expect(modified.status).not.toBe(0)
    expect(modified.stderr).toMatch(/release paths are not clean/)
    expect(modified.stderr).toMatch(/dist\/index\.js/)
    expect(existsSync(out)).toBe(false)
    git(repo, 'checkout', '--', 'plugins/demo/dist/index.js')

    writeFileSync(join(packageDirOf(repo), 'src/untracked.js'), 'export const x = 1\n')
    const untracked = await runCli(buildArgs(repo, out))
    expect(untracked.status).not.toBe(0)
    expect(untracked.stderr).toMatch(/release paths are not clean/)
    expect(untracked.stderr).toMatch(/src\/untracked\.js/)
    rmSync(join(packageDirOf(repo), 'src/untracked.js'))

    // Changes outside the package directory do not block the release (for example other worktree edits in a monorepo).
    writeFileSync(join(repo, 'other.txt'), 'changed outside package\n')
    const outside = await runCli(buildArgs(repo, out))
    expect(outside.status, outside.stderr).toBe(0)
    expect(existsSync(join(out, 'acme-plugin-demo-1.2.3.tgz'))).toBe(true)
    rmSync(out, { recursive: true, force: true })

    // Dirty release paths succeed only with explicit --allow-dirty.
    const allowed = await runCli(buildArgs(repo, out, ['--allow-dirty']))
    expect(allowed.status, allowed.stderr).toBe(0)
    const index = JSON.parse(readFileSync(join(out, 'eps-plugins.json'), 'utf8'))
    expect(index.commit).toBe(git(repo, 'rev-parse', 'HEAD'))

    // Generated output inside the package does not block a subsequent clean release.
    rmSync(join(repo, 'other.txt'), { recursive: true, force: false })
    git(repo, 'checkout', '--', 'other.txt')
    const inPackageOut = join(packageDirOf(repo), 'release-out')
    const rerun1 = await runCli(buildArgs(repo, inPackageOut))
    expect(rerun1.status, rerun1.stderr).toBe(0)
    const rerun2 = await runCli(buildArgs(repo, inPackageOut))
    expect(rerun2.status, rerun2.stderr).toBe(0)
    expect(readFileSync(join(inPackageOut, 'acme-plugin-demo-1.2.3.tgz')).length).toBeGreaterThan(0)
  })

  it('rejects invalid manifests, missing entry targets and README version mismatches', async () => {
    const cases: Array<{ name: string; mutate: (repo: string) => void; expected: RegExp }> = [
      {
        name: 'missing main target',
        mutate: (repo) => {
          const manifest = baseManifest()
          manifest.main = './dist/missing.js'
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /missing-main-target/,
      },
      {
        name: 'missing exports target',
        mutate: (repo) => {
          rmSync(join(packageDirOf(repo), 'dist/index.js'))
        },
        expected: /missing-(main|exports)-target/,
      },
      {
        name: 'missing README.md',
        mutate: (repo) => {
          rmSync(join(packageDirOf(repo), 'README.md'))
        },
        expected: /readme-missing/,
      },
      {
        name: 'README.md version mismatch',
        mutate: (repo) => {
          writeFileSync(join(packageDirOf(repo), 'README.md'), '# demo\n\n- Package: `@acme/plugin-demo`, version `9.9.9`\n')
        },
        expected: /readme-version-mismatch[\s\S]*README\.md|README\.md[\s\S]*readme-version-mismatch/,
      },
      {
        name: 'README.zh-CN.md version mismatch',
        mutate: (repo) => {
          writeFileSync(join(packageDirOf(repo), 'README.zh-CN.md'), '# demo\n\n- 版本 `9.9.9`\n')
        },
        expected: /README\.zh-CN\.md/,
      },
      {
        name: 'README without a version declaration',
        mutate: (repo) => {
          writeFileSync(join(packageDirOf(repo), 'README.md'), '# demo\n\nNo version here.\n')
        },
        expected: /readme-version-missing/,
      },
      {
        name: 'empty nodes',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.epscheduler.nodes = []
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /empty-nodes/,
      },
      {
        name: 'invalid node code',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.epscheduler.nodes[0].code = 'bad code!'
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /invalid-node-code/,
      },
      {
        name: 'duplicate node code',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.epscheduler.nodes[1].code = 'demo.echo'
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /duplicate-node-code/,
      },
      {
        name: 'unsupported apiVersion',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.epscheduler.apiVersion = 2
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /unsupported-api-version/,
      },
      {
        name: 'missing engines.epscheduler',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.engines = {}
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /engines-missing/,
      },
      {
        name: 'invalid engines range',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.engines.epscheduler = 'not a range'
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /engines-invalid/,
      },
      {
        name: 'empty displayName',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.epscheduler.displayName = '  '
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /invalid-display-name/,
      },
      {
        name: 'entry target excluded by files whitelist',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.files = ['src', 'web', 'files']
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /exports target .* is not included by package\.json files/,
      },
      {
        name: 'install lifecycle script',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.scripts = { postinstall: 'node build.js' }
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /lifecycle-script/,
      },
      {
        name: 'runtime dependencies',
        mutate: (repo) => {
          const manifest = baseManifest() as any
          manifest.dependencies = { leftpad: '1.0.0' }
          writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
        },
        expected: /runtime-dependencies/,
      },
    ]
    for (const item of cases) {
      const repo = makeRepo(baseManifest(), item.name.replace(/[^a-z0-9]+/gi, '-'))
      item.mutate(repo)
      const out = join(tempDir('invalid-out'), 'bundle')
      const result = await runCli(buildArgs(repo, out, ['--allow-dirty']))
      expect(result.status, `${item.name}: ${result.stdout} ${result.stderr}`).not.toBe(0)
      expect(result.stderr, item.name).toMatch(item.expected)
      expect(existsSync(join(out, 'acme-plugin-demo-1.2.3.tgz')), `${item.name} must not write a tarball`).toBe(false)
    }
  })

  it('collects src/web/files directories from the files allowlist and rejects symlinks', async () => {
    const repo = makeRepo()
    const manifest = baseManifest() as any
    manifest.files = ['dist', 'src', 'web', 'files']
    writeFileSync(join(packageDirOf(repo), 'package.json'), JSON.stringify(manifest, null, 2))
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'keep files')
    const out = join(tempDir('whitelist'), 'bundle')
    const result = await runCli(buildArgs(repo, out))
    expect(result.status, result.stderr).toBe(0)
    const tar = gunzipSync(readFileSync(join(out, 'acme-plugin-demo-1.2.3.tgz')))
    const names = readTarEntries(tar).map((item) => item.name)
    expect(names).toContain('package/src/helper.js')
    expect(names).toContain('package/web/index.html')
    expect(names).toContain('package/files/data.txt')
    expect(names).not.toContain('package/secret.txt')
    expect(names).not.toContain('package/other.txt')

    // Symlinks are refused before any tarball is written.
    const linkPath = join(packageDirOf(repo), 'dist/link.js')
    try {
      const { symlinkSync } = await import('node:fs')
      symlinkSync('../secret.txt', linkPath)
    } catch {
      return // symlink creation may be unavailable on some platforms
    }
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'add symlink')
    const out2 = join(tempDir('symlink'), 'bundle')
    const symlinkResult = await runCli(buildArgs(repo, out2))
    expect(symlinkResult.status).not.toBe(0)
    expect(symlinkResult.stderr).toMatch(/symlink-in-package/)
    expect(existsSync(join(out2, 'acme-plugin-demo-1.2.3.tgz'))).toBe(false)
  })

  it('deploys to a fake server: resolve -> install -> activate via rollback -> verify, without leaking the token', async () => {
    const repo = makeRepo()
    const out = join(tempDir('deploy-ok'), 'bundle')
    const build = await runCli(buildArgs(repo, out))
    expect(build.status, build.stderr).toBe(0)
    const { index, entry } = readBuiltBundle(out)
    const token = 'eps-test-secret-token-0123456789abcdef'
    const tokenFile = join(tempDir('token'), 'token.txt')
    writeFileSync(tokenFile, `${token}\n`)
    const state: FakePluginState = {
      name: entry.name,
      version: '1.2.2',
      activeVersion: '1.2.2',
      installedVersions: ['1.2.2'],
      enabled: true,
      status: 'active',
      nodes: OLD_NODES,
    }
    let requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: unknown }> = []
    await withServer(
      makeFakeHandler({ token, bundleDir: out, index, state }),
      async ({ url, requests: seen }) => {
        requests = seen
        const result = await runCli([
          ...buildArgs(repo, out),
          '--deploy',
          '--server',
          url,
          '--token-file',
          tokenFile,
          '--activate',
        ])
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
        expect(result.stdout).toContain('deployed @acme/plugin-demo@1.2.3')
        expect(result.stdout).toContain('activeVersion=1.2.3')
        expect(result.stdout).toContain('resolve-bundle ok')
        expect(result.stdout).toContain('rollback activation ok')
        expect(result.stdout).toContain('verified activeVersion=1.2.3 nodes=2')
        expect(result.stdout).not.toContain(token)
        expect(result.stderr).not.toContain(token)
      },
    )
    expect(state.activeVersion).toBe('1.2.3')
    expect(state.installedVersions).toEqual(['1.2.2', '1.2.3'])
    expect(state.nodes).toEqual(entry.nodes)
    expect(requests.map((item) => `${item.method} ${item.url}`)).toEqual([
      'POST /api/plugins/resolve-bundle',
      'GET /api/plugins',
      'POST /api/plugins/install-bundle',
      'GET /api/plugins',
      'POST /api/plugins/rollback',
      'GET /api/plugins',
    ])
    for (const request of requests) {
      expect(request.headers.authorization).toBe(`Bearer ${token}`)
    }
    const resolveReq = requests.find((item) => item.url === '/api/plugins/resolve-bundle')!
    expect(resolveReq.body).toEqual({ path: out })
    const installReq = requests.find((item) => item.url === '/api/plugins/install-bundle')!
    expect(installReq.body).toEqual({
      path: out,
      package: entry.name,
      confirm: true,
      expected: { commit: index.commit, sha256: entry.sha256 },
    })
    const rollbackReq = requests.find((item) => item.url === '/api/plugins/rollback')!
    expect(rollbackReq.body).toEqual({ name: entry.name, version: '1.2.3' })
  })

  it('restores the previous active version when post-activation verification fails', async () => {
    const repo = makeRepo()
    const out = join(tempDir('deploy-verify-fail'), 'bundle')
    const build = await runCli(buildArgs(repo, out))
    expect(build.status, build.stderr).toBe(0)
    const { index, entry } = readBuiltBundle(out)
    const token = 'eps-test-secret-token-verify-failure'
    const tokenFile = join(tempDir('token'), 'token.txt')
    writeFileSync(tokenFile, `${token}\n`)
    const state: FakePluginState = {
      name: entry.name,
      version: '1.2.2',
      activeVersion: '1.2.2',
      installedVersions: ['1.2.2'],
      enabled: true,
      status: 'active',
      nodes: OLD_NODES,
    }
    let requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: unknown }> = []
    let result!: CliResult
    await withServer(
      makeFakeHandler({ token, bundleDir: out, index, state, failVerifyNodes: true }),
      async ({ url, requests: seen }) => {
        requests = seen
        result = await runCli([
          ...buildArgs(repo, out),
          '--deploy',
          '--server',
          url,
          '--token-file',
          tokenFile,
          '--activate',
        ])
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/node catalog/i)
    expect(result.stderr).toMatch(/rollback: restored previous active @acme\/plugin-demo@1\.2\.2/)
    expect(result.stderr).not.toContain(token)
    expect(result.stdout).not.toContain(token)
    expect(state.activeVersion).toBe('1.2.2')
    expect(state.nodes).toEqual(OLD_NODES)
    const rollbacks = requests.filter((item) => item.url === '/api/plugins/rollback').map((item) => item.body)
    expect(rollbacks).toEqual([
      { name: entry.name, version: '1.2.3' },
      { name: entry.name, version: '1.2.2' },
    ])
  })

  it('reports a failed restore clearly and redacts secrets echoed by server errors', async () => {
    const repo = makeRepo()
    const out = join(tempDir('deploy-rollback-fail'), 'bundle')
    const build = await runCli(buildArgs(repo, out))
    expect(build.status, build.stderr).toBe(0)
    const { index, entry } = readBuiltBundle(out)
    const token = 'eps-test-secret-token-rollback-failure'
    const tokenFile = join(tempDir('token'), 'token.txt')
    writeFileSync(tokenFile, `${token}\n`)
    const state: FakePluginState = {
      name: entry.name,
      version: '1.2.2',
      activeVersion: '1.2.2',
      installedVersions: ['1.2.2'],
      enabled: true,
      status: 'active',
      nodes: OLD_NODES,
    }
    let result!: CliResult
    await withServer(
      makeFakeHandler({
        token,
        bundleDir: out,
        index,
        state,
        failVerifyNodes: true,
        rollbackOldFails: true,
        echoTokenInError: true,
      }),
      async ({ url }) => {
        result = await runCli([
          ...buildArgs(repo, out),
          '--deploy',
          '--server',
          url,
          '--token-file',
          tokenFile,
          '--activate',
        ])
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/node catalog/i)
    expect(result.stderr).toMatch(/FAILED to restore previous active @acme\/plugin-demo@1\.2\.2/)
    expect(result.stderr).toContain('[REDACTED]')
    expect(result.stderr).not.toContain(token)
    expect(result.stdout).not.toContain(token)
    expect(state.activeVersion).toBe('1.2.3')
  })

  it('without --activate only installs and keeps the previous active version', async () => {
    const repo = makeRepo()
    const out = join(tempDir('deploy-install-only'), 'bundle')
    const build = await runCli(buildArgs(repo, out))
    expect(build.status, build.stderr).toBe(0)
    const { index, entry } = readBuiltBundle(out)
    const token = 'eps-test-secret-token-install-only'
    const tokenFile = join(tempDir('token'), 'token.txt')
    writeFileSync(tokenFile, `${token}\n`)
    const state: FakePluginState = {
      name: entry.name,
      version: '1.2.2',
      activeVersion: '1.2.2',
      installedVersions: ['1.2.2'],
      enabled: true,
      status: 'active',
      nodes: OLD_NODES,
    }
    let requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: unknown }> = []
    let result!: CliResult
    await withServer(
      makeFakeHandler({ token, bundleDir: out, index, state }),
      async ({ url, requests: seen }) => {
        requests = seen
        result = await runCli([...buildArgs(repo, out), '--deploy', '--server', url, '--token-file', tokenFile])
      },
    )
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('verified installed version 1.2.3 (activeVersion=1.2.2)')
    expect(result.stdout).toContain('activeVersion=1.2.2')
    expect(result.stdout).not.toContain(token)
    expect(state.activeVersion).toBe('1.2.2')
    expect(state.installedVersions).toEqual(['1.2.2', '1.2.3'])
    expect(requests.some((item) => item.url === '/api/plugins/rollback')).toBe(false)
  })

  it('redacts the token when resolve-bundle fails and never prints token file contents', async () => {
    const repo = makeRepo()
    const out = join(tempDir('deploy-error'), 'bundle')
    const build = await runCli(buildArgs(repo, out))
    expect(build.status, build.stderr).toBe(0)
    const token = 'eps-test-secret-token-resolve-error'
    const tokenFile = join(tempDir('token'), 'token.txt')
    writeFileSync(tokenFile, `${token}\n`)
    let result!: CliResult
    await withServer(
      (req, res) => {
        sendJson(res, 401, {
          error: { code: 'unauthorized', message: `invalid bearer ${String(req.headers.authorization ?? '')} (${token})` },
        })
      },
      async ({ url }) => {
        result = await runCli([...buildArgs(repo, out), '--deploy', '--server', url, '--token-file', tokenFile, '--activate'])
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/resolve-bundle failed: HTTP 401 unauthorized/)
    expect(result.stderr).toContain('[REDACTED]')
    expect(result.stderr).not.toContain(token)
    expect(result.stdout).not.toContain(token)

    const missing = await runCli([
      ...buildArgs(repo, out),
      '--deploy',
      '--server',
      'http://127.0.0.1:9',
      '--token-file',
      join(tempDir('token'), 'missing-token.txt'),
      '--activate',
    ])
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toMatch(/cannot read token file/)
    expect(missing.stderr).not.toContain(token)
  })

  it('rejects invalid CLI flag combinations before touching files or network', async () => {
    const repo = makeRepo()
    const out = join(tempDir('flags'), 'bundle')
    const checkDeploy = await runCli(buildArgs(repo, out, ['--check-only', '--deploy', '--server', 'http://127.0.0.1:9', '--token-file', 'x']))
    expect(checkDeploy.status).not.toBe(0)
    expect(checkDeploy.stderr).toMatch(/--check-only cannot be combined with --deploy/)
    const activateOnly = await runCli(buildArgs(repo, out, ['--activate']))
    expect(activateOnly.status).not.toBe(0)
    expect(activateOnly.stderr).toMatch(/--activate requires --deploy/)
    const deployNoAuth = await runCli(buildArgs(repo, out, ['--deploy']))
    expect(deployNoAuth.status).not.toBe(0)
    expect(deployNoAuth.stderr).toMatch(/--deploy requires --server and --token-file/)
    const help = await runCli(['--help'])
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('--deploy')
    expect(existsSync(out)).toBe(false)
  })
})
