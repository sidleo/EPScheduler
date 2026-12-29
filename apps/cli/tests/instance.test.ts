import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, type RunningServer } from '@epscheduler/server'
import { buildSkillArchive } from './skill-archive.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')
const ADMIN_PASS = 'Cli-Admin-Pass-2026!'

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

function runCli(args: string[], env: Record<string, string>, input?: string): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolvePromise({ code: 1, stdout, stderr: `${stderr}${err.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? 1, stdout, stderr })
    })
    child.stdin.end(input ?? '')
  })
}

function cleanEnv(configDir: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('EPS_') || value === undefined) continue
    env[key] = value
  }
  env.EPS_CONFIG_DIR = configDir
  env.NO_COLOR = '1'
  return env
}

async function createAgentToken(baseUrl: string): Promise<string> {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASS }),
  })
  expect(login.status).toBe(200)
  const session = (await login.json()) as { accessToken: string }
  const created = await fetch(`${baseUrl}/api/auth/ai-tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ name: 'CLI multi-instance test' }),
  })
  expect(created.status).toBe(201)
  return ((await created.json()) as { token: string }).token
}

describe('eps instance and api commands', () => {
  let serverA: RunningServer
  let serverB: RunningServer
  let tokenA: string
  let tokenB: string
  let archiveDir: string

  beforeAll(async () => {
    archiveDir = mkdtempSync(join(tmpdir(), 'eps-cli-inst-archives-'))
    const archive2 = buildSkillArchive('2.0.0', join(archiveDir, 'skill-2.0.0.zip'))
    serverA = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-inst-a-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      version: '1.0.0',
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    serverB = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-inst-b-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      version: '2.0.0',
      skillZipPath: archive2,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    tokenA = await createAgentToken(serverA.url)
    tokenB = await createAgentToken(serverB.url)
  })

  afterAll(async () => {
    await serverA.close()
    await serverB.close()
    rmSync(archiveDir, { recursive: true, force: true })
  })

  it('adds, lists, switches and removes named instances without printing tokens', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-inst-cfg-'))
    const env = cleanEnv(configDir)
    const cfgPath = join(configDir, 'config.json')
    try {
      const addedA = await runCli(['instance', 'add', 'alpha', '--server', serverA.url, '--token-stdin'], env, tokenA)
      expect(addedA.code, addedA.stderr).toBe(0)
      expect(addedA.stdout).not.toContain(tokenA)
      expect(addedA.stderr).not.toContain(tokenA)
      expect(JSON.parse(addedA.stdout)).toMatchObject({
        name: 'alpha',
        server: serverA.url,
        current: true,
        user: { username: 'admin' },
        config: cfgPath,
      })
      if (process.platform !== 'win32') {
        expect(statSync(cfgPath).mode & 0o777).toBe(0o600)
      }
      let cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
      expect(cfg).toEqual({
        version: 2,
        current: 'alpha',
        instances: { alpha: { server: serverA.url, accessToken: tokenA } },
      })

      const conflict = await runCli(['instance', 'add', 'alpha', '--server', serverA.url, '--token', tokenA], env)
      expect(conflict.code).not.toBe(0)
      expect(conflict.stderr).toContain('already exists')
      expect(conflict.stderr).toContain('--replace')
      expect(JSON.parse(readFileSync(cfgPath, 'utf8')).instances.alpha.accessToken).toBe(tokenA)
      const replaced = await runCli(
        ['instance', 'add', 'alpha', '--server', serverA.url, '--token', tokenA, '--replace'],
        env,
      )
      expect(replaced.code, replaced.stderr).toBe(0)

      const addedB = await runCli(['instance', 'add', 'beta', '--server', `${serverB.url}/`, '--token', tokenB, '--use'], env)
      expect(addedB.code, addedB.stderr).toBe(0)
      expect(addedB.stdout).not.toContain(tokenB)
      expect(JSON.parse(addedB.stdout)).toMatchObject({ name: 'beta', server: serverB.url, current: true })
      cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
      expect(cfg.current).toBe('beta')
      expect(cfg.instances.beta.server).toBe(serverB.url)

      const listed = await runCli(['instance', 'list'], env)
      expect(listed.code, listed.stderr).toBe(0)
      expect(listed.stdout).not.toContain(tokenA)
      expect(listed.stdout).not.toContain(tokenB)
      expect(JSON.parse(listed.stdout)).toEqual({
        current: 'beta',
        instances: [
          { name: 'alpha', server: serverA.url, current: false },
          { name: 'beta', server: serverB.url, current: true },
        ],
      })

      // An explicit server must not receive the selected instance's token; explicit/env tokens still work.
      const mismatched = await runCli(['--server', serverA.url, 'api', 'GET', '/api/auth/me'], env)
      expect(mismatched.code).not.toBe(0)
      expect(mismatched.stderr).toContain('401')
      const explicitToken = await runCli(
        ['--server', serverA.url, '--token', tokenA, 'api', 'GET', '/api/auth/me'],
        env,
      )
      expect(explicitToken.code, explicitToken.stderr).toBe(0)
      const envToken = await runCli(['--server', serverA.url, 'api', 'GET', '/api/auth/me'], { ...env, EPS_TOKEN: tokenA })
      expect(envToken.code, envToken.stderr).toBe(0)

      // Commands target the current instance; --instance switches only that command.
      expect((await runCli(['health'], env)).stdout).toContain('"version": "2.0.0"')
      expect((await runCli(['health'], { ...env, EPS_SERVER: serverA.url, EPS_TOKEN: 'wrong-token' })).stdout).toContain(
        '"version": "2.0.0"',
      )
      const savedTokenWins = await runCli(['api', 'GET', '/api/auth/me'], { ...env, EPS_TOKEN: 'wrong-token' })
      expect(savedTokenWins.code, savedTokenWins.stderr).toBe(0)
      expect((await runCli(['health'], { ...env, EPS_INSTANCE: 'alpha' })).stdout).toContain('"version": "2.0.0"')
      expect((await runCli(['--instance', 'alpha', 'health'], env)).stdout).toContain('"version": "1.0.0"')
      expect((await runCli(['health', '--instance', 'alpha'], env)).stdout).toContain('"version": "1.0.0"')
      const me = await runCli(['api', 'GET', '/api/auth/me', '--instance', 'alpha'], env)
      expect(me.code, me.stderr).toBe(0)
      expect(JSON.parse(me.stdout).user.username).toBe('admin')

      const created = await runCli(
        ['api', 'POST', '/api/jobs', '--body', JSON.stringify({ code: 'api-job', name: 'API Job' })],
        env,
      )
      expect(created.code, created.stderr).toBe(0)
      expect(JSON.parse(created.stdout).code).toBe('api-job')
      const fetched = await runCli(['api', 'GET', '/api/jobs/api-job'], env)
      expect(fetched.code, fetched.stderr).toBe(0)
      expect(JSON.parse(fetched.stdout).code).toBe('api-job')

      const used = await runCli(['instance', 'use', 'alpha'], env)
      expect(used.code, used.stderr).toBe(0)
      expect(JSON.parse(used.stdout)).toMatchObject({ current: 'alpha', server: serverA.url })
      expect((await runCli(['health'], env)).stdout).toContain('"version": "1.0.0"')
      expect((await runCli(['api', 'GET', '/api/health'], env)).stdout).toContain('"version": "1.0.0"')

      // A rejected token does not create or overwrite an instance.
      const before = readFileSync(cfgPath, 'utf8')
      const badToken = await runCli(['instance', 'add', 'ghost', '--server', serverA.url, '--token', 'not-a-real-token'], env)
      expect(badToken.code).not.toBe(0)
      expect(badToken.stderr).toContain('401')
      expect(readFileSync(cfgPath, 'utf8')).toBe(before)

      const badName = await runCli(['instance', 'add', 'bad name', '--server', serverA.url, '--token', tokenA], env)
      expect(badName.code).not.toBe(0)
      expect(badName.stderr).toContain('Invalid instance name')
      for (const badUrl of [
        'http://user:pass@127.0.0.1:9434',
        'http://127.0.0.1:9434/?x=1',
        'http://127.0.0.1:9434/#frag',
      ]) {
        const invalidUrl = await runCli(['instance', 'add', 'bad-url', '--server', badUrl, '--token', tokenA], env)
        expect(invalidUrl.code).not.toBe(0)
        expect(invalidUrl.stderr).toContain('Invalid --server URL')
      }
      const unknown = await runCli(['health', '--instance', 'missing'], env)
      expect(unknown.code).not.toBe(0)
      expect(unknown.stderr).toContain('Unknown instance "missing"')

      const removed = await runCli(['instance', 'remove', 'alpha'], env)
      expect(removed.code, removed.stderr).toBe(0)
      expect(JSON.parse(removed.stdout)).toEqual({ removed: 'alpha', current: 'beta' })
      const finalList = JSON.parse((await runCli(['instance', 'list'], env)).stdout)
      expect(finalList.current).toBe('beta')
      expect(finalList.instances.map((i: any) => i.name)).toEqual(['beta'])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('reads a legacy single-instance config as the default instance', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-inst-legacy-'))
    const env = cleanEnv(configDir)
    try {
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({ server: serverA.url, accessToken: tokenA }),
        { mode: 0o600 },
      )
      const listed = JSON.parse((await runCli(['instance', 'list'], env)).stdout)
      expect(listed).toEqual({
        current: 'default',
        instances: [{ name: 'default', server: serverA.url, current: true }],
      })
      const health = await runCli(['health'], env)
      expect(health.code, health.stderr).toBe(0)
      expect(JSON.parse(health.stdout).version).toBe('1.0.0')
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite corrupt config and rejects prototype instance names', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-inst-corrupt-'))
    const env = cleanEnv(configDir)
    const cfgPath = join(configDir, 'config.json')
    try {
      writeFileSync(cfgPath, '{not-json', { mode: 0o600 })
      const corrupt = await runCli(['instance', 'list'], env)
      expect(corrupt.code).not.toBe(0)
      expect(corrupt.stderr).toContain('not valid JSON')
      expect(readFileSync(cfgPath, 'utf8')).toBe('{not-json')

      writeFileSync(
        cfgPath,
        JSON.stringify({ version: 2, current: 'alpha', instances: { alpha: { server: serverA.url, accessToken: tokenA } } }),
        { mode: 0o600 },
      )
      const before = readFileSync(cfgPath, 'utf8')
      const proto = await runCli(['instance', 'use', 'toString'], env)
      expect(proto.code).not.toBe(0)
      expect(proto.stderr).toContain('Unknown instance "toString"')
      expect(readFileSync(cfgPath, 'utf8')).toBe(before)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('serializes concurrent instance additions without losing either entry', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-inst-concurrent-'))
    const env = cleanEnv(configDir)
    try {
      const [a, b] = await Promise.all([
        runCli(['instance', 'add', 'alpha', '--server', serverA.url, '--token', tokenA], env),
        runCli(['instance', 'add', 'beta', '--server', serverB.url, '--token', tokenB], env),
      ])
      expect(a.code, a.stderr).toBe(0)
      expect(b.code, b.stderr).toBe(0)
      const cfg = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'))
      expect(Object.keys(cfg.instances).sort()).toEqual(['alpha', 'beta'])
      expect(existsSync(join(configDir, 'config.json.lock'))).toBe(false)
      expect(readdirSync(configDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
