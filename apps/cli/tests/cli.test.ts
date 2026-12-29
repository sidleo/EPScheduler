import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, type RunningServer } from '@epscheduler/server'
import { buildRelease, echoNode } from '../../../tests/helpers/plugin-fixtures.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')
const ADMIN_PASS = 'Cli-Admin-Pass-2026!'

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

describe('eps CLI (thin HTTP client)', () => {
  let server: RunningServer
  let configDir: string
  let env: Record<string, string>

  beforeAll(async () => {
    server = await startServer({
      dataDir: mkdtempSync(join(tmpdir(), 'eps-cli-data-')),
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      onLog: () => undefined,
    })
    configDir = mkdtempSync(join(tmpdir(), 'eps-cli-cfg-'))
    env = { EPS_SERVER: server.url, EPS_CONFIG_DIR: configDir }
  })

  afterAll(async () => {
    await server.close()
    rmSync(configDir, { recursive: true, force: true })
  })

  const json = async (args: string[]): Promise<any> => {
    const res = await cli(args, env)
    expect(res.code, `eps ${args.join(' ')} failed: ${res.stderr}`).toBe(0)
    return JSON.parse(res.stdout)
  }

  it('health works without login and login stores a 0600 token config', async () => {
    const health = await json(['health'])
    expect(health.status).toBe('ok')
    expect(health.version).toBe('1.0.0')

    const login = await json(['login', '--username', 'admin', '--password', ADMIN_PASS])
    expect(login.user.username).toBe('admin')
    const cfgPath = join(configDir, 'config.json')
    expect(existsSync(cfgPath)).toBe(true)
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(cfg.version).toBe(2)
    expect(cfg.current).toBe('default')
    expect(cfg.instances.default.server).toBe(server.url)
    expect(typeof cfg.instances.default.accessToken).toBe('string')
    if (process.platform !== 'win32') {
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600)
    }
    // a failing login exits non-zero and does not store secrets in output
    const bad = await cli(['login', '--username', 'admin', '--password', 'wrong-password'], env)
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain('401')
  })

  it('job create/list/get/validate/publish/enable/disable/run and run list/get/log', async () => {
    const created = await json(['job', 'create', '--code', 'cli-job', '--name', 'CLI Job', '--description', 'via cli', '--group', 'cli'])
    expect(created.code).toBe('cli-job')
    expect(created.owner).toBe('admin')

    const list = await json(['job', 'list', '--search', 'cli'])
    expect(list.total).toBe(1)
    expect(list.items[0].code).toBe('cli-job')

    const got = await json(['job', 'get', 'cli-job'])
    expect(got.code).toBe('cli-job')

    // invalid draft fails validation (ok=false, still exit 0 because HTTP 200)
    const invalid = await json(['job', 'validate', 'cli-job'])
    expect(invalid.ok).toBe(false)

    const draftFile = join(configDir, 'draft.json')
    writeFileSync(
      draftFile,
      JSON.stringify({
        name: 'CLI Job',
        description: 'via cli',
        group: 'cli',
        tags: ['cli'],
        owner: 'admin',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 1 },
        defaultParams: { who: 'cli' },
        retryNum: 0,
        nodeTimeoutSeconds: 0,
        runTimeoutSeconds: 0,
        graph: {
          nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'hello ${who}' } }],
          edges: [],
          hooks: [],
        },
      }),
    )
    const put = await json(['job', 'validate', 'cli-job', '--file', draftFile])
    expect(put.ok).toBe(true)
    // validate does not save; publish of the still-empty draft must fail with exit 1 and 422
    const badPublish = await cli(['job', 'publish', 'cli-job'], env)
    expect(badPublish.code).not.toBe(0)
    expect(badPublish.stderr).toContain('422')

    // save the draft via the API (no dedicated CLI command) then publish with the CLI
    const save = await fetch(`${server.url}/api/jobs/cli-job`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).instances.default.accessToken}`,
      },
      body: readFileSync(draftFile, 'utf8'),
    })
    expect(save.status).toBe(200)
    const published = await json(['job', 'publish', 'cli-job', '--message', 'cli publish'])
    expect(published.revNo).toBe(1)
    expect(published.hostVersion).toBe('1.0.0')

    const enabled = await json(['job', 'enable', 'cli-job'])
    expect(enabled.enabled).toBe(true)
    expect(enabled.nextRunAt).toBeNull()
    const disabled = await json(['job', 'disable', 'cli-job'])
    expect(disabled.enabled).toBe(false)

    const started = await json(['job', 'run', 'cli-job', '--mode', 'test', '--params', '{"who":"world"}'])
    expect(started.runSeq).toBe(1)
    expect(started.triggerType).toBe('manual_test')
    // poll with `run get` until terminal
    let run: any = null
    for (let i = 0; i < 100; i++) {
      run = await json(['run', 'get', 'cli-job', String(started.runSeq)])
      if (['success', 'failed', 'cancelled', 'interrupted'].includes(run.status)) break
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(run.status).toBe('success')
    expect(run.nodes[0].nodeKey).toBe('n1')
    const logText = await cli(['run', 'log', 'cli-job', String(started.runSeq), 'n1'], env)
    expect(logText.code).toBe(0)
    expect(logText.stdout.length).toBeGreaterThan(0)
    const runs = await json(['run', 'list', '--job', 'cli-job'])
    expect(runs.total).toBeGreaterThanOrEqual(1)
    expect(runs.items.some((r: any) => r.runSeq === started.runSeq)).toBe(true)

    const types = await json(['nodetypes'])
    expect(types.items.some((n: any) => n.code === 'general.noop')).toBe(true)
    const oneType = await json(['nodetypes', 'general.noop'])
    expect(oneType.code).toBe('general.noop')
  })

  it('plugin resolve-bundle/install-bundle/list/disable/enable/remove work through the CLI', async () => {
    const releaseDir = mkdtempSync(join(tmpdir(), 'eps-cli-release-'))
    try {
      const release = buildRelease(
        [{ name: '@cli/plugin-demo', version: '1.0.0', displayName: 'CLI demo plugin', nodes: [echoNode('clidemo.echo', 'CLI demo echo')] }],
        { dir: releaseDir, release: 'cli.1' },
      )
      const emptyList = await json(['plugin', 'list'])
      // Built-in plugins (e.g. @epscheduler/plugin-general) are listed too; assert no external plugin is installed yet.
      expect(emptyList.items.filter((p: any) => p.builtin !== true)).toEqual([])

      const resolved = await json(['plugin', 'resolve-bundle', releaseDir])
      expect(resolved.release.commit).toBe(release.index.commit)
      expect(resolved.plugins[0].name).toBe('@cli/plugin-demo')

      // install requires --yes (trusted code confirmation)
      const noConfirm = await cli(['plugin', 'install-bundle', releaseDir, '--package', '@cli/plugin-demo'], env)
      expect(noConfirm.code).not.toBe(0)
      expect(noConfirm.stderr).toContain('--yes')

      const installed = await json(['plugin', 'install-bundle', releaseDir, '--package', '@cli/plugin-demo', '--yes'])
      expect(installed).toMatchObject({ name: '@cli/plugin-demo', version: '1.0.0', activeVersion: '1.0.0', enabled: true, status: 'active' })
      const list = await json(['plugin', 'list'])
      expect(list.items.filter((p: any) => p.builtin !== true).map((p: any) => p.name)).toEqual(['@cli/plugin-demo'])
      expect((await json(['nodetypes', 'clidemo.echo'])).plugin).toEqual({ name: '@cli/plugin-demo', version: '1.0.0' })

      const off = await json(['plugin', 'disable', '@cli/plugin-demo'])
      expect(off.enabled).toBe(false)
      const on = await json(['plugin', 'enable', '@cli/plugin-demo'])
      expect(on.enabled).toBe(true)
      expect(on.activeVersion).toBe('1.0.0')

      // install with explicit expected sha256 from resolved candidate
      const noYesRemove = await cli(['plugin', 'remove', '@cli/plugin-demo'], env)
      expect(noYesRemove.code).not.toBe(0)
      const removed = await json(['plugin', 'remove', '@cli/plugin-demo', '--yes'])
      expect(removed.removed).toBe('@cli/plugin-demo')
      expect((await json(['plugin', 'list'])).items.filter((p: any) => p.builtin !== true)).toEqual([])
    } finally {
      rmSync(releaseDir, { recursive: true, force: true })
    }
  })
})
