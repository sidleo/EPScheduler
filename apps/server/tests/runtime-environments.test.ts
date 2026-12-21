import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer, type RunningServer } from '../src/app.js'

const ADMIN_PASS = 'Runtime-Env-Pass-2026!'
const ENV_KEYS = ['EPS_PYTHON', 'EPS_NODE', 'EPS_RUNTIME_ENVS'] as const
const PLATFORM_PYTHON = process.platform === 'win32' ? 'python' : 'python3'

const cleanup: string[] = []
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

interface Entry {
  label: string
  value: string
  command: string
  isDefault: boolean
}

async function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  try {
    for (const key of ENV_KEYS) {
      const v = values[key]
      if (v === undefined) delete process.env[key]
      else process.env[key] = v
    }
    await fn()
  } finally {
    for (const key of ENV_KEYS) {
      const v = saved.get(key)
      if (v === undefined) delete process.env[key]
      else process.env[key] = v
    }
  }
}

function assertEntryShape(entry: unknown): asserts entry is Entry {
  expect(entry && typeof entry === 'object').toBe(true)
  const e = entry as Record<string, unknown>
  expect(Object.keys(e).sort()).toEqual(['command', 'isDefault', 'label', 'value'])
  expect(typeof e.label).toBe('string')
  expect(typeof e.value).toBe('string')
  expect(typeof e.command).toBe('string')
  expect(typeof e.isDefault).toBe('boolean')
}

describe('GET /api/runtime-environments', () => {
  let server: RunningServer
  let adminToken: string
  const tokens: Record<string, string> = {}

  const login = async (username: string, password: string): Promise<string> => {
    const res = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return ((await res.json()) as { accessToken: string }).accessToken
  }

  const getEnvs = async (token: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${server.url}/api/runtime-environments`, { headers: { authorization: `Bearer ${token}` } })
    const text = await res.text()
    let parsed: any = undefined
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = text
    }
    return { status: res.status, body: parsed }
  }

  beforeAll(async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-runtime-env-'))
    cleanup.push(dataDir)
    server = await startServer({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      adminUsername: 'admin',
      adminPassword: ADMIN_PASS,
      schedulerDisabled: true,
      loadGeneral: false,
      onLog: () => undefined,
    })
    adminToken = await login('admin', ADMIN_PASS)
    for (const role of ['viewer', 'operator', 'editor'] as const) {
      const username = `env-${role}`
      const token = adminToken
      const created = await fetch(`${server.url}/api/users`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ username, displayName: role, password: 'Role-Pass-2026!', role }),
      })
      expect(created.status).toBe(201)
      tokens[role] = await login(username, 'Role-Pass-2026!')
    }
  }, 30_000)

  afterAll(async () => {
    await server.close()
  })

  it('returns the default python and node environments with the documented shape; requires authentication and is readable by every role', async () => {
    // Anonymous access is rejected with the standard error shape.
    const anon = await fetch(`${server.url}/api/runtime-environments`)
    expect(anon.status).toBe(401)
    const anonBody = (await anon.json()) as any
    expect(anonBody.error.code).toBe('unauthenticated')
    expect(typeof anonBody.error.message).toBe('string')

    await withEnv({ EPS_PYTHON: undefined, EPS_NODE: undefined, EPS_RUNTIME_ENVS: undefined }, async () => {
      // Every authenticated role (viewer, operator, editor, admin) can read the catalog.
      for (const token of [tokens.viewer!, tokens.operator!, tokens.editor!, adminToken]) {
        const res = await getEnvs(token)
        expect(res.status).toBe(200)
        expect(Object.keys(res.body).sort()).toEqual(['node', 'python'])
        expect(Array.isArray(res.body.python)).toBe(true)
        expect(Array.isArray(res.body.node)).toBe(true)
        expect(res.body.python).toHaveLength(1)
        expect(res.body.node).toHaveLength(1)

        const py = res.body.python[0]
        assertEntryShape(py)
        expect(py).toEqual({ label: `默认 Python（${PLATFORM_PYTHON}）`, value: '', command: PLATFORM_PYTHON, isDefault: true })

        const node = res.body.node[0]
        assertEntryShape(node)
        expect(node).toEqual({
          label: `默认 Node.js（${process.version}）`,
          value: '',
          command: process.execPath,
          isDefault: true,
        })
      }
    })
  })

  it('reads EPS_PYTHON / EPS_NODE defaults and EPS_RUNTIME_ENVS custom entries (label=key, value=command, dedup keeps first)', async () => {
    const custom = {
      python: {
        生产环境: '/opt/venv/bin/python',
        生产重复: '/opt/venv/bin/python',
        备用: '/usr/bin/python3.11',
        空值: '',
        空白: '   ',
        非字符串: 123,
        '  ': '/usr/bin/ignored-by-empty-label',
      },
      node: {
        'Node 20': '/usr/local/bin/node20',
        当前进程: process.execPath,
        另一个: '/opt/node20/bin/node',
        空: '   ',
      },
      ruby: { Ruby: '/usr/bin/ruby' },
    }
    await withEnv(
      { EPS_PYTHON: '/opt/venv/bin/python', EPS_NODE: '/usr/local/bin/node20', EPS_RUNTIME_ENVS: JSON.stringify(custom) },
      async () => {
        const res = await getEnvs(adminToken)
        expect(res.status, JSON.stringify(res.body)).toBe(200)
        // Python: default uses EPS_PYTHON and its label shows the default command; custom duplicates and empty values dropped.
        expect(res.body.python).toEqual([
          { label: '默认 Python（/opt/venv/bin/python）', value: '', command: '/opt/venv/bin/python', isDefault: true },
          { label: '备用', value: '/usr/bin/python3.11', command: '/usr/bin/python3.11', isDefault: false },
        ])
        // Node: default uses EPS_NODE; commands equal to the default are skipped; custom order preserved.
        expect(res.body.node).toEqual([
          { label: `默认 Node.js（${process.version}）`, value: '', command: '/usr/local/bin/node20', isDefault: true },
          { label: '当前进程', value: process.execPath, command: process.execPath, isDefault: false },
          { label: '另一个', value: '/opt/node20/bin/node', command: '/opt/node20/bin/node', isDefault: false },
        ])
        for (const list of [res.body.python, res.body.node]) {
          for (const entry of list) {
            assertEntryShape(entry)
            if (!entry.isDefault) expect(entry.value).toBe(entry.command)
          }
        }
        // The unknown "ruby" section is ignored entirely.
        expect(JSON.stringify(res.body)).not.toContain('ruby')
        expect(JSON.stringify(res.body)).not.toContain('/usr/bin/ruby')
      },
    )
  })

  it('keeps defaults when EPS_PYTHON/EPS_NODE are unset and custom commands collide with the platform defaults', async () => {
    const custom = {
      python: {
        同名默认: PLATFORM_PYTHON,
        可用: '/opt/python-custom/bin/python',
      },
      node: {
        默认进程: process.execPath,
        自定义: '/opt/node-custom/bin/node',
      },
    }
    await withEnv({ EPS_PYTHON: undefined, EPS_NODE: undefined, EPS_RUNTIME_ENVS: JSON.stringify(custom) }, async () => {
      const res = await getEnvs(tokens.viewer!)
      expect(res.status).toBe(200)
      expect(res.body.python).toEqual([
        { label: `默认 Python（${PLATFORM_PYTHON}）`, value: '', command: PLATFORM_PYTHON, isDefault: true },
        { label: '可用', value: '/opt/python-custom/bin/python', command: '/opt/python-custom/bin/python', isDefault: false },
      ])
      expect(res.body.node).toEqual([
        { label: `默认 Node.js（${process.version}）`, value: '', command: process.execPath, isDefault: true },
        { label: '自定义', value: '/opt/node-custom/bin/node', command: '/opt/node-custom/bin/node', isDefault: false },
      ])
    })
  })

  it('ignores malformed or non-object EPS_RUNTIME_ENVS safely and stays available', async () => {
    const badValues: Array<string | undefined> = [
      '{not valid json',
      'not json at all',
      '[]',
      'null',
      '"a string"',
      '123',
      'true',
      '',
      '   ',
      '{"python":[]}',
      '{"python":"bad","node":42}',
      '{"python":null,"node":{"":""}}',
      '{"ruby":{"Ruby":"/usr/bin/ruby"}}',
    ]
    for (const raw of badValues) {
      await withEnv({ EPS_PYTHON: undefined, EPS_NODE: undefined, EPS_RUNTIME_ENVS: raw }, async () => {
        const res = await getEnvs(adminToken)
        expect(res.status, `EPS_RUNTIME_ENVS=${String(raw)}`).toBe(200)
        expect(Object.keys(res.body).sort()).toEqual(['node', 'python'])
        expect(res.body.python).toEqual([
          { label: `默认 Python（${PLATFORM_PYTHON}）`, value: '', command: PLATFORM_PYTHON, isDefault: true },
        ])
        expect(res.body.node).toEqual([
          { label: `默认 Node.js（${process.version}）`, value: '', command: process.execPath, isDefault: true },
        ])
      })
    }
    // A later valid value is read again (environment is evaluated per request).
    await withEnv({ EPS_RUNTIME_ENVS: '{"python":{"恢复":"/opt/recovered/python"}}' }, async () => {
      const res = await getEnvs(adminToken)
      expect(res.status).toBe(200)
      expect(res.body.python).toHaveLength(2)
      expect(res.body.python[1]).toEqual({ label: '恢复', value: '/opt/recovered/python', command: '/opt/recovered/python', isDefault: false })
    })
    // Server stayed healthy throughout.
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200)
  })
})
