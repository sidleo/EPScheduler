import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import { BUILTIN_CLI_PLUGINS, BuiltinCliPluginRegistry, builtinCliPluginRegistry } from '../src/commands/index.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...process.env, ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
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
  url: string
  authorization: string | null
  contentType: string | null
  body: string
}

interface FakeEps {
  url: string
  server: Server
  requests: FakeRequest[]
  close: () => Promise<void>
}

function startFakeEps(): Promise<FakeEps> {
  const requests: FakeRequest[] = []
  const sendJson = (res: ServerResponse, status: number, body?: unknown): void => {
    if (body === undefined) {
      res.writeHead(status)
      res.end()
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : null
      requests.push({ method: req.method ?? 'GET', path: url.pathname, url: req.url ?? '/', authorization, contentType, body: raw })
      if (authorization !== 'Bearer test-token') {
        sendJson(res, 401, { error: { code: 'unauthenticated', message: 'Authentication required' } })
        return
      }
      const method = req.method ?? 'GET'
      const path = url.pathname
      let body: any = {}
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'Body must be JSON' } })
          return
        }
      }
      if (method === 'GET' && path === '/api/jobs') {
        sendJson(res, 200, { items: [{ code: 'cli-job', name: 'CLI Job' }], total: 1 })
        return
      }
      if (method === 'POST' && path === '/api/jobs') {
        sendJson(res, 201, { ...body, owner: 'admin' })
        return
      }
      if (method === 'GET' && path === '/api/jobs/cli-job') {
        sendJson(res, 200, { code: 'cli-job', name: 'CLI Job' })
        return
      }
      if (method === 'GET' && path === '/api/jobs/missing') {
        sendJson(res, 404, { error: { code: 'not_found', message: 'Job not found' } })
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/validate') {
        sendJson(res, 200, { ok: true, draft: body })
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/publish') {
        sendJson(res, 200, { revNo: 1, ...body })
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/enable') {
        sendJson(res, 200, { enabled: true })
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/disable') {
        sendJson(res, 200, { enabled: false })
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/runs') {
        sendJson(res, 201, { runSeq: 1, ...body })
        return
      }
      if (method === 'DELETE' && path === '/api/jobs/cli-job') {
        sendJson(res, 204)
        return
      }
      if (method === 'GET' && path === '/api/runs') {
        sendJson(res, 200, { items: [{ jobCode: 'cli-job', runSeq: 1 }], total: 1 })
        return
      }
      if (method === 'GET' && path === '/api/runs/cli-job/1') {
        sendJson(res, 200, { jobCode: 'cli-job', runSeq: 1, status: 'success' })
        return
      }
      if (method === 'GET' && path === '/api/runs/cli-job/1/nodes/n1/log') {
        sendJson(res, 200, { text: 'node log line\n' })
        return
      }
      if (method === 'POST' && path === '/api/runs/cli-job/1/stop') {
        sendJson(res, 200, { jobCode: 'cli-job', runSeq: 1, status: 'stopping' })
        return
      }
      if (method === 'POST' && path === '/api/runs/cli-job/1/retry-failed') {
        sendJson(res, 200, { jobCode: 'cli-job', runSeq: 2 })
        return
      }
      if (method === 'GET' && path === '/api/nodetypes') {
        sendJson(res, 200, { items: [{ code: 'general.noop' }] })
        return
      }
      if (method === 'GET' && path === '/api/nodetypes/general.noop') {
        sendJson(res, 200, { code: 'general.noop', displayName: 'Noop' })
        return
      }
      if (method === 'GET' && path === '/api/plugins') {
        sendJson(res, 200, { items: [{ name: '@acme/demo', builtin: false }] })
        return
      }
      if (method === 'POST' && path === '/api/plugins/resolve') {
        sendJson(res, 200, { release: { commit: 'commit-1' }, plugins: [{ name: '@acme/demo', sha256: 'sha-1' }] })
        return
      }
      if (method === 'POST' && path === '/api/plugins/resolve-bundle') {
        sendJson(res, 200, { release: { commit: 'bundle-commit' }, plugins: [{ name: '@acme/demo', sha256: 'bundle-sha' }] })
        return
      }
      if (method === 'POST' && path === '/api/plugins/install') {
        sendJson(res, 200, { installed: true, ...body })
        return
      }
      if (method === 'POST' && path === '/api/plugins/install-bundle') {
        sendJson(res, 200, { installed: true, ...body })
        return
      }
      if (method === 'POST' && path === '/api/plugins/enable') {
        sendJson(res, 200, { name: body.name, enabled: true })
        return
      }
      if (method === 'POST' && path === '/api/plugins/disable') {
        sendJson(res, 200, { name: body.name, enabled: false })
        return
      }
      if (method === 'POST' && path === '/api/plugins/rollback') {
        sendJson(res, 200, { name: body.name, activeVersion: body.version })
        return
      }
      if (method === 'POST' && path === '/api/plugins/remove') {
        sendJson(res, 204)
        return
      }
      sendJson(res, 404, { error: { code: 'not_found', message: `No route for ${method} ${path}` } })
    })
  })
  return new Promise((resolvePromise, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('failed to bind fake server'))
        return
      }
      resolvePromise({
        url: `http://127.0.0.1:${address.port}`,
        server,
        requests,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      })
    })
  })
}

const subcommands = (command: Command): string[] =>
  command.commands.map((child) => child.name()).filter((name) => name !== 'help')

describe('eps built-in CLI plugin registry', () => {
  it('registers the jobs, runs, catalog and plugins modules with their contributed commands', () => {
    expect(BUILTIN_CLI_PLUGINS.map((plugin) => plugin.pluginId)).toEqual(['jobs', 'runs', 'catalog', 'plugins'])
    expect(builtinCliPluginRegistry.list().map((plugin) => plugin.pluginId)).toEqual(['jobs', 'runs', 'catalog', 'plugins'])

    const jobs = builtinCliPluginRegistry.get('jobs')
    expect(jobs).toBeDefined()
    expect(jobs!.commands).toEqual(['job'])
    expect(jobs!.canDisable).toBe(true)

    const runs = builtinCliPluginRegistry.get('runs')
    expect(runs).toBeDefined()
    expect(runs!.commands).toEqual(['run'])
    expect(runs!.canDisable).toBe(true)

    const catalog = builtinCliPluginRegistry.get('catalog')
    expect(catalog).toBeDefined()
    expect(catalog!.commands).toEqual(['nodetypes'])
    expect(catalog!.canDisable).toBe(true)

    const plugins = builtinCliPluginRegistry.get('plugins')
    expect(plugins).toBeDefined()
    expect(plugins!.commands).toEqual(['plugin'])
    expect(plugins!.canDisable).toBe(false)
    expect(builtinCliPluginRegistry.get('workspace')).toBeUndefined()

    const program = new Command()
    builtinCliPluginRegistry.registerCommands(program)
    const topLevel = Object.fromEntries(program.commands.map((command) => [command.name(), command]))
    expect(Object.keys(topLevel).sort()).toEqual(['job', 'nodetypes', 'plugin', 'run'])
    expect(subcommands(topLevel.job!)).toEqual(['list', 'get', 'create', 'validate', 'publish', 'enable', 'disable', 'run', 'delete', 'resource'])
    expect(subcommands(topLevel.run!)).toEqual(['list', 'get', 'log', 'stop', 'retry'])
    expect(subcommands(topLevel.plugin!)).toEqual([
      'list',
      'resolve',
      'resolve-bundle',
      'fetch',
      'install',
      'install-bundle',
      'enable',
      'disable',
      'rollback',
      'remove',
    ])
  })

  it('is extensible and rejects duplicate or invalid plugin ids', () => {
    const registry = new BuiltinCliPluginRegistry()
    expect(registry.list()).toEqual([])
    registry.register({
      pluginId: 'custom',
      displayName: 'Custom',
      description: 'test module',
      commands: ['custom'],
      canDisable: true,
      register(program: Command) {
        program.command('custom').action(() => undefined)
      },
    })
    expect(registry.get('custom')?.commands).toEqual(['custom'])
    const program = new Command()
    registry.registerCommands(program)
    expect(subcommands(program)).toEqual(['custom'])
    expect(() =>
      registry.register({
        pluginId: 'custom',
        displayName: 'Duplicate',
        description: '',
        commands: [],
        canDisable: true,
        register: () => undefined,
      }),
    ).toThrow(/already registered/)
    expect(() =>
      new BuiltinCliPluginRegistry().register({
        pluginId: 'Bad Id',
        displayName: 'Invalid',
        description: '',
        commands: [],
        canDisable: true,
        register: () => undefined,
      }),
    ).toThrow(/Invalid built-in CLI plugin id/)
  })
})

describe('eps built-in CLI plugin commands (jobs / runs / catalog / plugins)', () => {
  let fake: FakeEps
  let configDir: string
  let env: Record<string, string>

  beforeAll(async () => {
    fake = await startFakeEps()
    configDir = mkdtempSync(join(tmpdir(), 'eps-cli-builtin-cfg-'))
    env = { EPS_SERVER: fake.url, EPS_CONFIG_DIR: configDir, EPS_TOKEN: 'test-token' }
  })

  afterAll(async () => {
    await fake.close()
    rmSync(configDir, { recursive: true, force: true })
  })

  const json = async (args: string[]): Promise<any> => {
    const res = await cli(args, env)
    expect(res.code, `eps ${args.join(' ')} failed: ${res.stderr}`).toBe(0)
    return JSON.parse(res.stdout)
  }

  it('help lists built-in plugin command groups and attribution', async () => {
    const res = await cli(['--help'], env)
    expect(res.code).toBe(0)
    const helpText = res.stdout.replace(/\s+/g, ' ')
    expect(helpText).toContain('Agent-oriented EPScheduler CLI: JSON output, non-zero exit on error')
    expect(helpText).toContain('Server base URL (env EPS_SERVER; default http://127.0.0.1:9434)')
    expect(helpText).toContain('Bearer access token (overrides stored token; env EPS_TOKEN is a fallback)')
    expect(helpText).toContain('jobs (job); runs (run); catalog (nodetypes); plugins (plugin)')
    expect(helpText).toContain('eps ext list')
  })

  it('documents arguments, options, defaults and confirmations for every command group', async () => {
    const help = async (args: string[]): Promise<string> => {
      const res = await cli(args, env)
      expect(res.code, `eps ${args.join(' ')} --help failed: ${res.stderr}`).toBe(0)
      return res.stdout.replace(/\s+/g, ' ')
    }
    const jobList = await help(['job', 'list', '--help'])
    expect(jobList).toContain('Filter by substring of code, name, description, group, owner, or tags')
    expect(jobList).toContain('Page number, 1-based (default: "1")')
    expect(jobList).toContain('Page size (default: "20")')
    const jobCreate = await help(['job', 'create', '--help'])
    expect(jobCreate).toContain('Unique job code')
    expect(jobCreate).toContain('Job display name')
    const jobEnable = await help(['job', 'enable', '--help'])
    expect(jobEnable).toContain('Enable a job')
    expect(jobEnable).toContain('Job code')
    const jobRun = await help(['job', 'run', '--help'])
    expect(jobRun).toContain('Run parameters as a JSON object')
    expect(jobRun).toContain('mutually exclusive with --params')
    expect(jobRun).toContain('Run mode: test or real (default: "test")')
    const runRetry = await help(['run', 'retry', '--help'])
    expect(runRetry).toContain('Retry failed nodes of a run')
    expect(runRetry).toContain('Run sequence number')
    const nodetypes = await help(['nodetypes', '--help'])
    expect(nodetypes).toContain('List node types, or show one by code')
    expect(nodetypes).toContain('Node type code; omit to list all')
    const pluginList = await help(['plugin', 'list', '--help'])
    expect(pluginList).toContain('List built-in and installed plugins')
    const pluginFetch = await help(['plugin', 'fetch', '--help'])
    expect(pluginFetch).toContain('Download a GitHub release into a local offline bundle (no server required)')
    expect(pluginFetch).toContain('repeatable; default: all packages')
    const pluginRollback = await help(['plugin', 'rollback', '--help'])
    expect(pluginRollback).toContain('Roll back a plugin to an installed version')
    expect(pluginRollback).toContain('Installed version to activate')
    const pluginRemove = await help(['plugin', 'remove', '--help'])
    expect(pluginRemove).toContain('Remove an installed plugin')
    expect(pluginRemove).toContain('--yes')
    expect(pluginRemove).toContain('Confirm removing the plugin')
    const login = await help(['login', '--help'])
    expect(login).toContain('Authenticate and store the access token')
    expect(login).toContain('Password (or env EPS_PASSWORD)')
    const serve = await help(['serve', '--help'])
    expect(serve).toContain('Listen host (env EPS_HOST; default 127.0.0.1)')
    expect(serve).toContain('Listen port (env EPS_PORT; default 9434)')
    expect(serve).toContain('Data directory (env EPS_DATA_DIR; default ./data)')
  })

  it('jobs plugin job commands use the same HTTP paths, bodies and auth as before', async () => {
    const list = await json(['job', 'list', '--search', 'cli', '--group', 'g', '--enabled', 'true', '--page', '2', '--size', '5'])
    expect(list.total).toBe(1)
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('GET')
    expect(request.url).toBe('/api/jobs?page=2&size=5&search=cli&group=g&enabled=true')
    expect(request.authorization).toBe('Bearer test-token')

    const created = await json(['job', 'create', '--code', 'cli-job', '--name', 'CLI Job', '--description', 'via cli', '--group', 'cli'])
    expect(created).toMatchObject({ code: 'cli-job', name: 'CLI Job', description: 'via cli', group: 'cli', owner: 'admin' })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/jobs')
    expect(request.contentType).toBe('application/json')
    expect(JSON.parse(request.body)).toEqual({ code: 'cli-job', name: 'CLI Job', description: 'via cli', group: 'cli' })

    const got = await json(['job', 'get', 'cli-job'])
    expect(got.code).toBe('cli-job')
    expect(fake.requests.at(-1)!.path).toBe('/api/jobs/cli-job')

    const draftFile = join(configDir, 'draft.json')
    writeFileSync(draftFile, JSON.stringify({ name: 'Draft' }))
    const validated = await json(['job', 'validate', 'cli-job', '--file', draftFile])
    expect(validated.draft).toEqual({ name: 'Draft' })
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/jobs/cli-job/validate')
    expect(JSON.parse(request.body)).toEqual({ name: 'Draft' })

    const published = await json(['job', 'publish', 'cli-job', '--message', 'release'])
    expect(published).toMatchObject({ revNo: 1, message: 'release' })
    expect(fake.requests.at(-1)!.path).toBe('/api/jobs/cli-job/publish')

    expect((await json(['job', 'enable', 'cli-job'])).enabled).toBe(true)
    expect((await json(['job', 'disable', 'cli-job'])).enabled).toBe(false)

    const started = await json(['job', 'run', 'cli-job', '--mode', 'real', '--params', '{"who":"world"}'])
    expect(started).toMatchObject({ runSeq: 1, mode: 'real', params: { who: 'world' } })
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/jobs/cli-job/runs')
    expect(JSON.parse(request.body)).toEqual({ mode: 'real', params: { who: 'world' } })

    const badMode = await cli(['job', 'run', 'cli-job', '--mode', 'bogus'], env)
    expect(badMode.code).not.toBe(0)
    expect(badMode.stderr).toContain('Invalid --mode: expected "test" or "real".')

    const missingDraft = await cli(['job', 'validate', 'cli-job', '--file', join(configDir, 'missing.json')], env)
    expect(missingDraft.code).not.toBe(0)
    expect(missingDraft.stderr).toContain('Invalid --file: file not found')

    const badParams = await cli(['job', 'run', 'cli-job', '--params', '{"who":'], env)
    expect(badParams.code).not.toBe(0)
    expect(badParams.stderr).toContain('Invalid JSON for --params')

    const mixedParams = await cli(['job', 'run', 'cli-job', '--params', '{}', '--params-file', draftFile], env)
    expect(mixedParams.code).not.toBe(0)
    expect(mixedParams.stderr).toContain('Use only one of --params or --params-file.')

    const deleted = await json(['job', 'delete', 'cli-job'])
    expect(deleted).toEqual({ deleted: 'cli-job' })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('DELETE')
    expect(request.path).toBe('/api/jobs/cli-job')

    const missing = await cli(['job', 'get', 'missing'], env)
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain('Request failed (404) [not_found]: Job not found')
  })

  it('runs and catalog plugin commands work through the registry', async () => {
    const runs = await json(['run', 'list', '--job', 'cli-job', '--page', '1', '--size', '20'])
    expect(runs.total).toBe(1)
    expect(fake.requests.at(-1)!.url).toBe('/api/runs?page=1&size=20&jobCode=cli-job')

    const run = await json(['run', 'get', 'cli-job', '1'])
    expect(run).toMatchObject({ jobCode: 'cli-job', runSeq: 1, status: 'success' })
    expect(fake.requests.at(-1)!.path).toBe('/api/runs/cli-job/1')

    const log = await cli(['run', 'log', 'cli-job', '1', 'n1'], env)
    expect(log.code, log.stderr).toBe(0)
    expect(log.stdout).toBe('node log line\n')
    expect(fake.requests.at(-1)!.path).toBe('/api/runs/cli-job/1/nodes/n1/log')

    const stopped = await json(['run', 'stop', 'cli-job', '1'])
    expect(stopped.status).toBe('stopping')
    expect(fake.requests.at(-1)!.path).toBe('/api/runs/cli-job/1/stop')

    const retried = await json(['run', 'retry', 'cli-job', '1'])
    expect(retried.runSeq).toBe(2)
    expect(fake.requests.at(-1)!.path).toBe('/api/runs/cli-job/1/retry-failed')

    const types = await json(['nodetypes'])
    expect(types.items[0].code).toBe('general.noop')
    expect(fake.requests.at(-1)!.path).toBe('/api/nodetypes')
    const oneType = await json(['nodetypes', 'general.noop'])
    expect(oneType).toEqual({ code: 'general.noop', displayName: 'Noop' })
    expect(fake.requests.at(-1)!.path).toBe('/api/nodetypes/general.noop')
  })

  it('plugins plugin-management commands use the same HTTP paths, bodies and confirmations', async () => {
    const list = await json(['plugin', 'list'])
    expect(list.items[0].name).toBe('@acme/demo')
    expect(fake.requests.at(-1)!.path).toBe('/api/plugins')

    const resolved = await json(['plugin', 'resolve', 'https://example.invalid/release', '--ref', 'v1'])
    expect(resolved.release.commit).toBe('commit-1')
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ url: 'https://example.invalid/release', ref: 'v1' })

    const bundleDir = join(configDir, 'bundle')
    const resolvedBundle = await json(['plugin', 'resolve-bundle', bundleDir])
    expect(resolvedBundle.release.commit).toBe('bundle-commit')
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ path: resolve(bundleDir) })

    const noConfirm = await cli(['plugin', 'install', 'https://example.invalid/release', '--package', '@acme/demo'], env)
    expect(noConfirm.code).not.toBe(0)
    expect(noConfirm.stderr).toContain('--yes')
    expect(fake.requests.at(-1)!.path).not.toBe('/api/plugins/install')

    const installed = await json([
      'plugin',
      'install',
      'https://example.invalid/release',
      '--package',
      '@acme/demo',
      '--ref',
      'v1',
      '--yes',
    ])
    expect(installed.installed).toBe(true)
    let request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/plugins/install')
    expect(JSON.parse(request.body)).toEqual({
      url: 'https://example.invalid/release',
      ref: 'v1',
      package: '@acme/demo',
      confirm: true,
      expected: { commit: 'commit-1', sha256: 'sha-1' },
    })

    const unknownPackage = await cli(
      ['plugin', 'install', 'https://example.invalid/release', '--package', '@acme/missing', '--yes'],
      env,
    )
    expect(unknownPackage.code).not.toBe(0)
    expect(unknownPackage.stderr).toContain('is not part of the release. Available packages: @acme/demo.')

    const installedBundle = await json(['plugin', 'install-bundle', bundleDir, '--package', '@acme/demo', '--yes'])
    expect(installedBundle.installed).toBe(true)
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/plugins/install-bundle')
    expect(JSON.parse(request.body)).toEqual({
      path: resolve(bundleDir),
      package: '@acme/demo',
      confirm: true,
      expected: { commit: 'bundle-commit', sha256: 'bundle-sha' },
    })

    expect((await json(['plugin', 'enable', 'demo'])).enabled).toBe(true)
    expect(fake.requests.at(-1)!.path).toBe('/api/plugins/enable')
    expect((await json(['plugin', 'disable', 'demo'])).enabled).toBe(false)
    expect(fake.requests.at(-1)!.path).toBe('/api/plugins/disable')

    // The spaced form of --version is shadowed by the pre-existing root --version flag; the
    // equals form reaches the rollback subcommand option (behaviour preserved from before the split).
    const rolledBack = await json(['plugin', 'rollback', 'demo', '--version=1.0.0'])
    expect(rolledBack.activeVersion).toBe('1.0.0')
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/plugins/rollback')
    expect(JSON.parse(request.body)).toEqual({ name: 'demo', version: '1.0.0' })

    const noYesRemove = await cli(['plugin', 'remove', 'demo'], env)
    expect(noYesRemove.code).not.toBe(0)
    expect(noYesRemove.stderr).toContain('--yes')
    const removed = await json(['plugin', 'remove', 'demo', '--yes'])
    expect(removed).toEqual({ removed: 'demo' })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/plugins/remove')
    expect(JSON.parse(request.body)).toEqual({ name: 'demo' })
  })
})
