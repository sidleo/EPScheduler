import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, type RunningServer } from '@epscheduler/server'
import { compareVersions } from '../src/version.js'
import { buildSkillArchive } from './skill-archive.js'
import { readZipEntries } from '../../../tests/helpers/zip.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')
const ADMIN_PASS = 'Cli-Admin-Pass-2026!'

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

function runNode(entry: string, args: string[], env: Record<string, string>, input?: string): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
    body: JSON.stringify({ name: 'Skill test' }),
  })
  expect(created.status).toBe(201)
  return ((await created.json()) as { token: string }).token
}

function extractZip(buf: Buffer, targetDir: string): string[] {
  const entries = readZipEntries(buf)
  for (const entry of entries) {
    const file = join(targetDir, entry.name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, entry.data)
  }
  return entries.map((entry) => entry.name)
}

describe('eps skill update check and bundled skill CLI', () => {
  let serverA: RunningServer
  let serverB: RunningServer
  let serverC: RunningServer
  let tokenA: string
  let tokenB: string
  let tokenC: string
  let cliVersion: string
  let archiveDir: string

  beforeAll(async () => {
    archiveDir = mkdtempSync(join(tmpdir(), 'eps-cli-skill-archives-'))
    const archive2 = buildSkillArchive('2.0.0', join(archiveDir, 'skill-2.0.0.zip'))
    const archive09 = buildSkillArchive('0.9.0', join(archiveDir, 'skill-0.9.0.zip'))
    serverA = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-skill-a-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      version: '1.0.0',
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    serverB = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-skill-b-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      version: '2.0.0',
      skillZipPath: archive2,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    serverC = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-skill-c-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      version: '0.9.0',
      skillZipPath: archive09,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    tokenA = await createAgentToken(serverA.url)
    tokenB = await createAgentToken(serverB.url)
    tokenC = await createAgentToken(serverC.url)
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-skill-version-'))
    try {
      const version = await runNode(BIN, ['--version'], cleanEnv(configDir))
      expect(version.code, version.stderr).toBe(0)
      cliVersion = version.stdout.trim()
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  afterAll(async () => {
    await serverA.close()
    await serverB.close()
    await serverC.close()
    rmSync(archiveDir, { recursive: true, force: true })
  })

  it('compares the local version with every configured instance manifest', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-skill-cfg-'))
    const env = cleanEnv(configDir)
    try {
      expect((await runNode(BIN, ['instance', 'add', 'alpha', '--server', serverA.url, '--token', tokenA], env)).code).toBe(0)
      expect((await runNode(BIN, ['instance', 'add', 'beta', '--server', serverB.url, '--token', tokenB, '--use'], env)).code).toBe(0)
      expect((await runNode(BIN, ['instance', 'add', 'gamma', '--server', serverC.url, '--token', tokenC], env)).code).toBe(0)
      const cfgPath = join(configDir, 'config.json')
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
      cfg.instances.offline = { server: 'http://127.0.0.1:1', accessToken: 'x' }
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 })
      const betaManifest = (await (await fetch(`${serverB.url}/api/agent/skill/manifest`)).json()) as { version: string }
      expect(betaManifest.version).toBe('2.0.0')
      const betaZip = Buffer.from(await (await fetch(`${serverB.url}/api/agent/skill/download`)).arrayBuffer())
      const betaSkill = readZipEntries(betaZip).find((entry) => entry.name === 'epscheduler/SKILL.md')!.data.toString('utf8')
      expect(betaSkill).toContain('Bundled CLI version: 2.0.0')

      const all = await runNode(BIN, ['skill', 'check-update', '--all'], env)
      expect(all.code, all.stderr).toBe(0)
      const report = JSON.parse(all.stdout)
      expect(report.skillVersion).toBe(cliVersion)
      expect(report.updateAvailable).toBe(true)
      const byName = new Map(report.instances.map((row: any) => [row.name, row]))
      expect(byName.get('alpha')).toMatchObject({
        server: serverA.url,
        current: false,
        latestVersion: '1.0.0',
        updateAvailable: false,
        downloadUrl: `${serverA.url}/api/agent/skill/download`,
      })
      expect(byName.get('beta')).toMatchObject({
        server: serverB.url,
        current: true,
        latestVersion: '2.0.0',
        updateAvailable: true,
        downloadUrl: `${serverB.url}/api/agent/skill/download`,
      })
      expect(byName.get('gamma')).toMatchObject({
        latestVersion: '0.9.0',
        updateAvailable: false,
        skillNewer: true,
      })
      expect(byName.get('offline').error).toBeTruthy()

      const current = await runNode(BIN, ['skill', 'check-update'], env)
      expect(current.code, current.stderr).toBe(0)
      expect(JSON.parse(current.stdout)).toMatchObject({
        skillVersion: cliVersion,
        instance: 'beta',
        server: serverB.url,
        latestVersion: '2.0.0',
        updateAvailable: true,
      })
      const explicit = await runNode(BIN, ['--instance', 'alpha', 'skill', 'check-update'], env)
      expect(explicit.code, explicit.stderr).toBe(0)
      expect(JSON.parse(explicit.stdout)).toMatchObject({
        instance: 'alpha',
        latestVersion: '1.0.0',
        updateAvailable: false,
      })
      const newerSkill = await runNode(BIN, ['--instance', 'gamma', 'skill', 'check-update'], env)
      expect(newerSkill.code, newerSkill.stderr).toBe(0)
      expect(JSON.parse(newerSkill.stdout)).toMatchObject({
        instance: 'gamma',
        latestVersion: '0.9.0',
        updateAvailable: false,
        skillNewer: true,
      })
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('compares semantic versions including prerelease identifiers', () => {
    expect(compareVersions('1.0.0-rc.10', '1.0.0-rc.2')).toBe(1)
    expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1)
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1)
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
    expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1)
    expect(compareVersions('v1.2.3+build.1', '1.2.3')).toBe(0)
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBe(1)
  })

  it('downloads a runnable single-file CLI bundle that manages instances and checks updates', async () => {
    const downloadRes = await fetch(`${serverA.url}/api/agent/skill/download`)
    expect(downloadRes.status).toBe(200)
    const zip = Buffer.from(await downloadRes.arrayBuffer())
    const skillDir = mkdtempSync(join(tmpdir(), 'eps-cli-skill-unpack-'))
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-skill-bundle-'))
    const env = cleanEnv(configDir)
    try {
      const names = extractZip(zip, skillDir)
      expect(names.sort()).toEqual([
        'epscheduler/SKILL.md',
        'epscheduler/references/api.md',
        'epscheduler/scripts/eps.mjs',
      ])
      const skillText = readFileSync(join(skillDir, 'epscheduler/SKILL.md'), 'utf8')
      expect(skillText).toContain(`Bundled CLI version: ${cliVersion}`)
      expect(skillText).toContain('Node.js 24')
      expect(skillText).not.toContain('{{VERSION}}')

      const bundled = join(skillDir, 'epscheduler/scripts/eps.mjs')
      const version = await runNode(bundled, ['--version'], env)
      expect(version.code, version.stderr).toBe(0)
      expect(version.stdout.trim()).toBe(cliVersion)

      const help = await runNode(bundled, ['--help'], env)
      expect(help.code, help.stderr).toBe(0)
      expect(help.stdout).not.toMatch(/^\s+serve\b/m)
      const serve = await runNode(bundled, ['serve'], env)
      expect(serve.code).not.toBe(0)
      expect(serve.stderr).toContain('unknown command')

      const empty = await runNode(bundled, ['instance', 'list'], env)
      expect(empty.code, empty.stderr).toBe(0)
      expect(JSON.parse(empty.stdout)).toEqual({ current: null, instances: [] })

      const addedA = await runNode(
        bundled,
        ['instance', 'add', 'alpha', '--server', serverA.url, '--token-stdin'],
        env,
        tokenA,
      )
      expect(addedA.code, addedA.stderr).toBe(0)
      expect(JSON.parse(addedA.stdout)).toMatchObject({ name: 'alpha', current: true, user: { username: 'admin' } })
      expect((await runNode(bundled, ['instance', 'add', 'beta', '--server', serverB.url, '--token', tokenB], env)).code).toBe(0)

      const report = await runNode(bundled, ['skill', 'check-update', '--all'], env)
      expect(report.code, report.stderr).toBe(0)
      const parsed = JSON.parse(report.stdout)
      expect(parsed.skillVersion).toBe(cliVersion)
      expect(parsed.instances.map((i: any) => [i.name, i.updateAvailable])).toEqual([
        ['alpha', false],
        ['beta', true],
      ])
      expect(parsed.updateAvailable).toBe(true)
      expect(parsed.instances.some((i: any) => i.latestVersion === '2.0.0')).toBe(true)
    } finally {
      rmSync(skillDir, { recursive: true, force: true })
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
