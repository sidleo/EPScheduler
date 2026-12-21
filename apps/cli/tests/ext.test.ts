import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

const COMMANDS = {
  items: [
    {
      pluginId: 'demo',
      pluginName: '@acme/eps-plugin-demo',
      pluginDisplayName: 'Demo plugin',
      name: 'echo',
      summary: 'Echo arguments back',
      usage: 'eps ext demo echo <text...>',
    },
  ],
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
      const path = (req.url ?? '/').split('?')[0] ?? '/'
      const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : null
      requests.push({ method: req.method ?? 'GET', path, authorization, contentType, body: raw })
      if (authorization !== 'Bearer test-token') {
        sendJson(res, 401, { error: { code: 'unauthenticated', message: 'Authentication required' } })
        return
      }
      if (req.method === 'GET' && path === '/api/ext/commands') {
        sendJson(res, 200, COMMANDS)
        return
      }
      if (req.method === 'POST' && path === '/api/ext/cli/demo/echo') {
        let args: string[] = []
        try {
          args = (JSON.parse(raw) as { args?: string[] }).args ?? []
        } catch {
          sendJson(res, 400, { error: { code: 'bad_request', message: 'Body must be JSON' } })
          return
        }
        switch (args[0]) {
          case 'text':
            sendJson(res, 200, 'hello from plugin')
            return
          case 'created':
            sendJson(res, 201, { created: true, args })
            return
          case 'empty':
            sendJson(res, 204)
            return
          case 'fail':
            sendJson(res, 404, { error: { code: 'not_found', message: 'Command demo/fail is not registered' } })
            return
          case 'boom':
            sendJson(res, 500, { error: { code: 'internal_error', message: 'Plugin handler failed' } })
            return
          default:
            sendJson(res, 200, { plugin: 'demo', command: 'echo', args })
        }
        return
      }
      sendJson(res, 404, { error: { code: 'not_found', message: `No route for ${req.method} ${path}` } })
    })
  })
  let url = ''
  return new Promise((resolvePromise, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('failed to bind fake server'))
        return
      }
      url = `http://127.0.0.1:${address.port}`
      resolvePromise({
        url,
        server,
        requests,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      })
    })
  })
}

describe('eps ext (plugin-contributed CLI commands)', () => {
  let fake: FakeEps
  let configDir: string
  let env: Record<string, string>

  beforeAll(async () => {
    fake = await startFakeEps()
    configDir = mkdtempSync(join(tmpdir(), 'eps-cli-ext-cfg-'))
    env = { EPS_SERVER: fake.url, EPS_CONFIG_DIR: configDir, EPS_TOKEN: 'test-token' }
  })

  afterAll(async () => {
    await fake.close()
    rmSync(configDir, { recursive: true, force: true })
  })

  it('ext list calls GET /api/ext/commands with bearer auth and prints JSON', async () => {
    for (const extra of [[], ['--json']]) {
      const res = await cli(['ext', 'list', ...extra], env)
      expect(res.code, res.stderr).toBe(0)
      expect(JSON.parse(res.stdout)).toEqual(COMMANDS)
      const request = fake.requests.at(-1)!
      expect(request.method).toBe('GET')
      expect(request.path).toBe('/api/ext/commands')
      expect(request.authorization).toBe('Bearer test-token')
      expect(request.body).toBe('')
    }
  })

  it('honours the global --token flag for ext commands', async () => {
    // The fake server only accepts "Bearer test-token"; an explicit --token overrides EPS_TOKEN.
    const res = await cli(['ext', 'list', '--token', 'test-token'], { ...env, EPS_TOKEN: 'wrong-token' })
    expect(res.code, res.stderr).toBe(0)
    expect(fake.requests.at(-1)!.authorization).toBe('Bearer test-token')
  })

  it('ext <pluginId> <command> POSTs args and pretty-prints object results', async () => {
    const res = await cli(['ext', 'demo', 'echo', 'hello', 'world', '--flag', 'value'], env)
    expect(res.code, res.stderr).toBe(0)
    const expected = { plugin: 'demo', command: 'echo', args: ['hello', 'world', '--flag', 'value'] }
    expect(res.stdout).toBe(`${JSON.stringify(expected, null, 2)}\n`)
    const request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/ext/cli/demo/echo')
    expect(request.authorization).toBe('Bearer test-token')
    expect(request.contentType).toBe('application/json')
    expect(JSON.parse(request.body)).toEqual({ args: ['hello', 'world', '--flag', 'value'] })
  })

  it('sends an empty args array when no command arguments are given', async () => {
    const res = await cli(['ext', 'demo', 'echo'], env)
    expect(res.code, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout).args).toEqual([])
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ args: [] })
  })

  it('preserves arguments after --, including CLI-looking options', async () => {
    const res = await cli(
      ['ext', 'demo', 'echo', '--', '--json', '--server', 'http://example.invalid', 'tail'],
      env,
    )
    expect(res.code, res.stderr).toBe(0)
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({
      args: ['--json', '--server', 'http://example.invalid', 'tail'],
    })
    expect(JSON.parse(res.stdout).args).toEqual(['--json', '--server', 'http://example.invalid', 'tail'])
  })

  it('prints string results raw by default and as JSON with leading --json', async () => {
    const plain = await cli(['ext', 'demo', 'echo', 'text'], env)
    expect(plain.code, plain.stderr).toBe(0)
    expect(plain.stdout).toBe('hello from plugin\n')
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ args: ['text'] })

    const forced = await cli(['ext', '--json', 'demo', 'echo', 'text'], env)
    expect(forced.code, forced.stderr).toBe(0)
    expect(forced.stdout).toBe('"hello from plugin"\n')
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ args: ['text'] })
  })

  it('accepts any 2xx result status and prints nothing for 204', async () => {
    const created = await cli(['ext', 'demo', 'echo', 'created'], env)
    expect(created.code, created.stderr).toBe(0)
    expect(JSON.parse(created.stdout)).toEqual({ created: true, args: ['created'] })

    const empty = await cli(['ext', 'demo', 'echo', 'empty'], env)
    expect(empty.code, empty.stderr).toBe(0)
    expect(empty.stdout).toBe('')
  })

  it('reports 401/404/500 error envelopes on stderr with non-zero exit code', async () => {
    const unauthorized = await cli(['ext', 'list'], { ...env, EPS_TOKEN: '' })
    expect(unauthorized.code).not.toBe(0)
    expect(unauthorized.stdout).toBe('')
    expect(unauthorized.stderr).toContain('401')
    expect(unauthorized.stderr).toContain('[unauthenticated]')
    expect(unauthorized.stderr).toContain('Authentication required')
    expect(unauthorized.stderr).toContain('Run `eps login --username <username> --password <password>` or pass --token/EPS_TOKEN.')

    const notFound = await cli(['ext', 'demo', 'echo', 'fail'], env)
    expect(notFound.code).not.toBe(0)
    expect(notFound.stderr).toContain('Request failed (404) [not_found]: Command demo/fail is not registered')

    const thrown = await cli(['ext', 'demo', 'echo', 'boom'], env)
    expect(thrown.code).not.toBe(0)
    expect(thrown.stderr).toContain('Request failed (500) [internal_error]: Plugin handler failed')
  })

  it('prints usage and exits non-zero when pluginId or command is missing', async () => {
    const countBefore = fake.requests.length
    for (const args of [['ext'], ['ext', 'demo']]) {
      const res = await cli(args, env)
      expect(res.code).not.toBe(0)
      expect(res.stderr).toContain('Usage: eps ext <pluginId> <command> [args...]')
    }
    const extra = await cli(['ext', 'list', 'extra'], env)
    expect(extra.code).not.toBe(0)
    expect(extra.stderr).toContain('Unexpected argument for "ext list": extra')
    expect(extra.stderr).toContain('Usage: eps ext list [--json].')
    expect(fake.requests.length).toBe(countBefore)
  })

  it('shows ext help with the list and run forms', async () => {
    const res = await cli(['ext', '--help'], env)
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('eps ext list [--json]')
    expect(res.stdout).toContain('eps ext <pluginId> <command> [args...]')
    expect(res.stdout).toContain('Output is JSON; prefix `--json` to force JSON output for string results.')
    expect(res.stdout).not.toContain('Built-in command groups')
  })

  it('reports an unreachable server with an actionable hint', async () => {
    const res = await cli(['health'], { ...env, EPS_SERVER: 'http://127.0.0.1:1' })
    expect(res.code).not.toBe(0)
    expect(res.stderr).toContain('Cannot reach EPScheduler at http://127.0.0.1:1')
    expect(res.stderr).toContain('Check --server/EPS_SERVER and that the server is running.')
  })
})
