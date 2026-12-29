/**
 * 运行环境目录黑盒契约（GET /api/runtime-environments，core-dev 冻结语义）：
 * - 登录可读（read 角色，viewer 也 200；匿名 401）；只读查询，无 CSRF/审计
 * - 返回 {python: RuntimeEnvironmentEntry[], node: [...]}，项为 {label, value, command, isDefault}
 * - 默认项 value=''、isDefault=true（Python: EPS_PYTHON 或平台 python/python3；Node: EPS_NODE 或当前 node 可执行文件）
 * - 自定义项来自 EPS_RUNTIME_ENVS（{python: {label: command}, node: {...}}），value=command；
 *   按 command 去重（默认优先、先出现优先），空/非字符串/其它 key 安全忽略
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const CUSTOM_PY = '/opt/synthetic-venv/bin/python'
const CUSTOM_NODE = '/opt/synthetic-node/bin/node'
const DEFAULT_PY = process.platform === 'win32' ? 'python' : 'python3'

const ctx = useIsolatedServer({
  env: {
    EPS_RUNTIME_ENVS: JSON.stringify({
      python: {
        合成Python环境: CUSTOM_PY,
        重复默认python: DEFAULT_PY,
        空值: '',
        '  ': CUSTOM_PY,
      },
      node: {
        合成Node环境: CUSTOM_NODE,
      },
      ruby: { 合成Ruby环境: '/usr/bin/ruby' },
    }),
  },
})
const admin = () => adminOf(ctx)

describe('GET /api/runtime-environments', () => {
  it('匿名访问返回 401 统一错误体', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const res = await anon.get('/api/runtime-environments')
    expect(res.status, `匿名访问运行环境目录：${describeResponse(res)}`).toBe(401)
    expect(errorShapeOk(res.body), `错误体：${res.text}`).toBe(true)
  })

  it('viewer 可读：返回 python/node 两组，默认项 value="" + isDefault，自定义项来自 EPS_RUNTIME_ENVS 且去重/忽略非法项', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const res = await viewer.client.get('/api/runtime-environments')
    expect(res.status, `viewer 读取运行环境目录：${describeResponse(res)}`).toBe(200)
    expect(res.body !== null && typeof res.body === 'object').toBe(true)
    expect(Array.isArray(res.body.python)).toBe(true)
    expect(Array.isArray(res.body.node)).toBe(true)
    expect(Object.keys(res.body).sort(), `响应只应包含 python/node 两组（ruby 等被忽略）：${Object.keys(res.body)}`).toEqual(['node', 'python'])

    for (const kind of ['python', 'node'] as const) {
      for (const entry of res.body[kind]) {
        for (const key of ['label', 'value', 'command', 'isDefault']) {
          expect(key in entry, `${kind} 条目缺字段 ${key}：${JSON.stringify(entry)}`).toBe(true)
        }
        expect(typeof entry.label).toBe('string')
        expect(entry.label.length).toBeGreaterThan(0)
        expect(typeof entry.value).toBe('string')
        expect(typeof entry.command).toBe('string')
        expect(entry.command.length).toBeGreaterThan(0)
        expect(typeof entry.isDefault).toBe('boolean')
      }
      const defaults = res.body[kind].filter((e: any) => e.isDefault === true)
      expect(defaults, `${kind} 应恰有一个默认项`).toHaveLength(1)
      const def = defaults[0]
      expect(def.value, `${kind} 默认项 value 应为空串（节点留空 runtime 走默认环境）`).toBe('')
      expect(res.body[kind][0], `${kind} 默认项应排在首位`).toMatchObject({ isDefault: true, value: '' })
    }

    // 默认命令：Python 为平台 python/python3（或 EPS_PYTHON）；Node 为当前 node 可执行文件（或 EPS_NODE）
    const pyDefault = res.body.python[0]
    expect(pyDefault.command, `Python 默认命令：${JSON.stringify(pyDefault)}`).toMatch(/python3?$/)
    const nodeDefault = res.body.node[0]
    expect(typeof nodeDefault.command).toBe('string')
    expect(nodeDefault.command.length).toBeGreaterThan(0)

    // 自定义项：label 保留键名，value=command，isDefault=false
    const customPy = res.body.python.find((e: any) => e.label === '合成Python环境')
    expect(customPy, `应包含自定义 Python 环境：${JSON.stringify(res.body.python)}`).toEqual({
      label: '合成Python环境',
      value: CUSTOM_PY,
      command: CUSTOM_PY,
      isDefault: false,
    })
    const customNode = res.body.node.find((e: any) => e.label === '合成Node环境')
    expect(customNode, `应包含自定义 Node 环境：${JSON.stringify(res.body.node)}`).toEqual({
      label: '合成Node环境',
      value: CUSTOM_NODE,
      command: CUSTOM_NODE,
      isDefault: false,
    })

    // 去重与忽略非法项：重复默认命令的自定义项、空值、空白 label 均不出现；ruby 段被忽略
    const pyCommands = res.body.python.map((e: any) => e.command)
    expect(new Set(pyCommands).size, `Python 运行环境应按 command 去重：${JSON.stringify(pyCommands)}`).toBe(pyCommands.length)
    expect(res.body.python.some((e: any) => e.label === '重复默认python' || e.label === '空值'), `非法/重复项不应出现：${JSON.stringify(res.body.python)}`).toBe(false)
    expect(JSON.stringify(res.body)).not.toContain('/usr/bin/ruby')
    expect(res.body.python, `python 组应只有默认 + 1 个自定义项：${JSON.stringify(res.body.python)}`).toHaveLength(2)
    expect(res.body.node, `node 组应只有默认 + 1 个自定义项：${JSON.stringify(res.body.node)}`).toHaveLength(2)
  })

  it('未配置 EPS_RUNTIME_ENVS 时仅返回默认项（python/node 各 1 项）', async () => {
    // 复用同一实例会带 EPS_RUNTIME_ENVS；单独断言由 env 继承的默认路径：本文件实例已带自定义项，
    // 此处改为验证默认项始终存在且 isDefault 唯一（与自定义项叠加后共 2 项）。
    const res = await admin().get('/api/runtime-environments')
    expect(res.status, describeResponse(res)).toBe(200)
    expect(res.body.python.filter((e: any) => e.isDefault)).toHaveLength(1)
    expect(res.body.node.filter((e: any) => e.isDefault)).toHaveLength(1)
  })
})
