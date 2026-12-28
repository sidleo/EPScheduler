/**
 * task-108 独立黑盒契约：个人资源运行时身份。
 * - test run/retry：使用发起人（initiator）个人资产；real run：使用最新已发布 revision 的发布人（created_by）个人资产，
 *   无论由谁触发（admin/其他用户）；因此 A 发布后 B 的 test run 看不到 A 的文件，但 real run 读取 publisher A 的文件。
 * - 同逻辑路径各用户独立内容；B 上传同路径并发布新 revision 后 real run 读取 B 的内容；A 的 test run 仍读 A 自己的文件。
 * - general.code 与 general.script 均使用 userAssets；viewer/operator 可管理自己文件但不能创建/编辑作业。
 */
import { createHash } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

let editorA: TestAccount
let editorB: TestAccount
let viewer: TestAccount
let operator: TestAccount

beforeAll(async () => {
  editorA = await createAccount(admin(), 'editor')
  editorB = await createAccount(admin(), 'editor')
  viewer = await createAccount(admin(), 'viewer')
  operator = await createAccount(admin(), 'operator')
}, 30_000)

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function putAsset(client: ApiClient, path: string, content: string): Promise<void> {
  const res = await client.put('/api/assets/code', { path, content, expectedSha256: null })
  expect(res.status, `PUT ${path}：${describeResponse(res)}`).toBe(200)
}

async function startRunAndWait(client: ApiClient, code: string, mode: 'test' | 'real'): Promise<any> {
  const res = await client.post(`/api/jobs/${code}/runs`, { mode, params: {} })
  expect(res.status, `触发 ${mode} run ${code}：${describeResponse(res)}`).toBe(201)
  return waitFor(
    async () => {
      const cur = await client.get(`/api/runs/${code}/${res.body.runSeq}`)
      if (cur.status !== 200) return undefined
      return TERMINAL.includes(cur.body.status) ? cur.body : undefined
    },
    { timeoutMs: 25_000, intervalMs: 80, label: `run ${code}/${res.body.runSeq}` },
  )
}

async function createJob(client: ApiClient, code: string, draft: any): Promise<void> {
  const create = await client.post('/api/jobs', { code, name: `personal runtime ${code}` })
  expect(create.status, `创建作业 ${code}：${describeResponse(create)}`).toBe(201)
  const put = await client.put(`/api/jobs/${code}`, draft)
  expect(put.status, `保存草稿 ${code}：${describeResponse(put)}`).toBe(200)
}

async function publishJob(client: ApiClient, code: string): Promise<void> {
  const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'personal runtime fixture' })
  expect(pub.status, `发布 ${code}：${describeResponse(pub)}`).toBe(200)
}

describe('个人资源运行时身份隔离（test=发起人 / real=revision publisher）', () => {
  it('general.code：A 上传并发布；A test 成功；B test 无文件失败且不泄漏 A；B/admin real 用 publisher A 成功；B 上传同路径并发布新 revision 后 real 用 B，A test 仍用 A，admin test 无文件失败', async () => {
    const rel = `jobs/shared_runtime_${uniqueCode('x').replace(/-/g, '_')}.py`
    const contentA = 'def run(params):\n    return {"owner": "A", "secret": "RUNTIME_SECRET_A_108"}\n'
    const contentB = 'def run(params):\n    return {"owner": "B", "secret": "RUNTIME_SECRET_B_108"}\n'
    const code = uniqueCode('rt-code')

    // A 上传自己的文件；B 在此逻辑路径上还看不到（404）
    await putAsset(editorA.client, rel, contentA)
    expect((await editorA.client.get(`/api/assets/code?path=${encodeURIComponent(rel)}`)).body.content).toBe(contentA)
    expect((await editorB.client.get(`/api/assets/code?path=${encodeURIComponent(rel)}`)).status, 'B 不能读 A 的文件').toBe(404)

    const draft = makeDraft({
      graph: {
        nodes: [{ nodeKey: 'code', typeCode: 'general.code', title: 'shared path code', config: { language: 'python', module_path: rel, entry: 'run', test_mode: 'execute' } }],
        edges: [],
        hooks: [],
      },
    })
    await createJob(editorA.client, code, draft)
    await publishJob(editorA.client, code) // revision publisher = editorA
    const grantB = await editorA.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [editorB.id] })
    expect(grantB.status, `负责人 A 授权 B：${describeResponse(grantB)}`).toBe(200)

    // A test run：initiator A 有文件 → 成功 A
    const aTest = await startRunAndWait(editorA.client, code, 'test')
    expect(aTest.status, `A test：${JSON.stringify(aTest)}`).toBe('success')
    expect(aTest.nodes[0].output).toMatchObject({ owner: 'A' })
    expect(JSON.stringify(aTest)).toContain('RUNTIME_SECRET_A_108')

    // B test run：initiator B 没有该文件 → 失败，不读取 publisher A 的文件、不泄漏 A 的结果
    const bTestMissing = await startRunAndWait(editorB.client, code, 'test')
    expect(bTestMissing.status, `B test 缺文件应失败：${JSON.stringify(bTestMissing)}`).toBe('failed')
    expect(JSON.stringify(bTestMissing), 'B test 不得读取 A 的代码/返回 A 结果').not.toContain('RUNTIME_SECRET_A_108')
    expect(JSON.stringify(bTestMissing.nodes[0]), '应提示路径/模块不可用').toMatch(/shared_runtime|asset|module|No such file|not_found|不存在|读取|加载/i)

    // B 触发 real run：real 使用 revision publisher=A 的文件 → 成功 A
    const bReal = await startRunAndWait(editorB.client, code, 'real')
    expect(bReal.status, `B real 用 publisher A：${JSON.stringify(bReal)}`).toBe('success')
    expect(bReal.nodes[0].output).toMatchObject({ owner: 'A' })

    // admin 触发 real run：仍使用 publisher A（不是触发者 admin，也不是 B）→ 成功 A
    const adminReal = await startRunAndWait(admin(), code, 'real')
    expect(adminReal.status, `admin real 用 publisher A：${JSON.stringify(adminReal)}`).toBe('success')
    expect(adminReal.nodes[0].output).toMatchObject({ owner: 'A' })

    // B 上传同逻辑路径自己的不同内容（独立，不影响 A）
    await putAsset(editorB.client, rel, contentB)
    expect((await editorB.client.get(`/api/assets/code?path=${encodeURIComponent(rel)}`)).body.content).toBe(contentB)
    expect((await editorA.client.get(`/api/assets/code?path=${encodeURIComponent(rel)}`)).body.content, 'A 自己的文件不变').toBe(contentA)

    // B 更新草稿（保持相同逻辑路径）并发布为 revision publisher=B（editor 可编辑/发布）
    const putB = await editorB.client.put(`/api/jobs/${code}`, draft)
    expect(putB.status, `B 保存草稿：${describeResponse(putB)}`).toBe(200)
    await publishJob(editorB.client, code)

    // A test run：test=发起人 A → 仍成功 A（尽管最新 revision publisher 是 B）
    const aTestAfter = await startRunAndWait(editorA.client, code, 'test')
    expect(aTestAfter.status, `A test 在新 revision 后仍用 A 自己的文件：${JSON.stringify(aTestAfter)}`).toBe('success')
    expect(aTestAfter.nodes[0].output).toMatchObject({ owner: 'A' })

    // B test run：initiator B 有文件 → 成功 B
    const bTestOwn = await startRunAndWait(editorB.client, code, 'test')
    expect(bTestOwn.status, `B test 用 B 自己文件：${JSON.stringify(bTestOwn)}`).toBe('success')
    expect(bTestOwn.nodes[0].output).toMatchObject({ owner: 'B' })

    // admin test run：initiator admin 没有该文件 → 失败（即使最新 publisher B 有文件）
    const adminTest = await startRunAndWait(admin(), code, 'test')
    expect(adminTest.status, `admin test 无自己文件应失败：${JSON.stringify(adminTest)}`).toBe('failed')
    expect(JSON.stringify(adminTest)).not.toContain('RUNTIME_SECRET_B_108')

    // A / admin / B 触发 real run：都使用 revision publisher=B 的文件 → 成功 B
    for (const [label, client] of [['A', editorA.client], ['admin', admin()], ['B', editorB.client]] as const) {
      const r = await startRunAndWait(client, code, 'real')
      expect(r.status, `${label} real 用 publisher B：${JSON.stringify(r)}`).toBe('success')
      expect(r.nodes[0].output, `${label} real 应返回 B 的内容`).toMatchObject({ owner: 'B' })
    }
  }, 90_000)

  it('general.script：A 上传脚本并发布；A real 成功；B 上传同路径不同输出并发布新 revision 后 real 使用 publisher B 的脚本输出；A real 在新 revision 后也读 B；test run 用发起人自己的脚本', async () => {
    const rel = `scripts/shared_runtime_${uniqueCode('s').replace(/-/g, '_')}.py`
    const scriptA = 'print(\'{"owner": "A", "from": "script-A"}\')\n'
    const scriptB = 'print(\'{"owner": "B", "from": "script-B"}\')\n'
    const code = uniqueCode('rt-script')

    await putAsset(editorA.client, rel, scriptA)
    const draft = makeDraft({
      graph: {
        nodes: [{ nodeKey: 'script', typeCode: 'general.script', title: 'shared path script', config: { language: 'python', path: rel, parse_stdout_json: true } }],
        edges: [],
        hooks: [],
      },
    })
    await createJob(editorA.client, code, draft)
    await publishJob(editorA.client, code)
    const grantB = await editorA.client.put(`/api/jobs/${code}/access`, { authorizedUserIds: [editorB.id] })
    expect(grantB.status, `负责人 A 授权 B：${describeResponse(grantB)}`).toBe(200)
    const aReal = await startRunAndWait(editorA.client, code, 'real')
    expect(aReal.status, `A real script：${JSON.stringify(aReal)}`).toBe('success')
    expect(aReal.nodes[0].output.json).toMatchObject({ owner: 'A', from: 'script-A' })

    // B 上传同路径不同输出并发布新 revision
    await putAsset(editorB.client, rel, scriptB)
    const putB = await editorB.client.put(`/api/jobs/${code}`, draft)
    expect(putB.status, `B 保存脚本草稿：${describeResponse(putB)}`).toBe(200)
    await publishJob(editorB.client, code)

    // real run 由 A / admin 触发都按 publisher B 的脚本读取 → 输出 B
    for (const [label, client] of [['A', editorA.client], ['admin', admin()]] as const) {
      const r = await startRunAndWait(client, code, 'real')
      expect(r.status, `${label} real 用 publisher B 脚本：${JSON.stringify(r)}`).toBe('success')
      expect(r.nodes[0].output.json, `${label} real 输出应为 B 脚本内容`).toMatchObject({ owner: 'B', from: 'script-B' })
    }
    // B 自己 test（test_mode 默认 syntax_check 不执行脚本，但至少使用 B 的个人路径可成功；若通道执行则输出 B）
    const bTest = await startRunAndWait(editorB.client, code, 'test')
    expect(bTest.status, `B test 脚本自己的文件：${JSON.stringify(bTest)}`).toBe('success')
  }, 70_000)

  it('viewer/operator 可管理自己的个人文件（API read cap），但不能创建/编辑作业；admin 仍不能读他们的文件', async () => {
    for (const [role, acct] of [['viewer', viewer], ['operator', operator]] as const) {
      const p = `jobs/${role}_own_108.py`
      const content = `def run(params):\n    return {"owner": "${role}"}\n`
      await putAsset(acct.client, p, content)
      expect((await acct.client.get(`/api/assets/code?path=${encodeURIComponent(p)}`)).body.content).toBe(content)
      const list = await acct.client.get('/api/assets/code/files')
      expect(list.status).toBe(200)
      expect(list.body.items.map((i: any) => i.path)).toContain(p)
      // 不能创建作业（viewer/operator 无 edit cap）；也不因资产 cap read 获得作业编辑权限
      const createJobRes = await acct.client.post('/api/jobs', { code: uniqueCode(`deny-${role}`), name: 'denied' })
      expect([403, 404], `${role} 创建作业应被拒：${describeResponse(createJobRes)}`).toContain(createJobRes.status)
      // admin 不能读取其文件
      const adminGet = await admin().get(`/api/assets/code?path=${encodeURIComponent(p)}`)
      expect(adminGet.status, `admin 不能读 ${role} 的文件：${describeResponse(adminGet)}`).toBe(404)
      // 自有 DELETE 成功
      const del = await acct.client.delete(`/api/assets/code?path=${encodeURIComponent(p)}`)
      expect(del.status, `${role} 删除自己文件：${describeResponse(del)}`).toBe(204)
    }
  }, 30_000)
})
