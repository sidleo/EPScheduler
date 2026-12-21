/**
 * 在线代码资产读写 API 黑盒契约（docs/api-contract.md「Online code editing」）：
 * - GET/PUT /api/assets/code：editor/admin 可读写；viewer/operator 403；匿名 401
 * - 新建（expectedSha256:null）、读取、匹配 sha 覆盖、嵌套目录；GET 无 CSRF、cookie PUT 需 CSRF、Bearer 免 CSRF
 * - 404 asset_not_found；409 asset_conflict（stale sha / 已有文件 expected=null / 缺失文件 expected=sha）
 * - 400 invalid_asset_path（绝对、..、反斜杠、NUL、点段、盘符、~、尾部点/空格、Windows 保留名、symlink 穿越）
 * - 422 asset_unsupported_type / asset_not_text；413 asset_too_large（>512KiB，按 UTF-8 字节）
 * - 审计 asset.write 记录 path/sha256/bytes/created 且不含内容；GET 不审计
 * - 在线保存的 .py/.js/.ts 资产可被真实 general.code / general.script 运行；覆盖后后续运行读取新内容
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk, type ApiClient, type ApiResponse } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const MAX_BYTES = 524288
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

let editor: TestAccount
let operator: TestAccount
let viewer: TestAccount
let editorBearer: ApiClient

beforeAll(async () => {
  editor = await createAccount(admin(), 'editor')
  operator = await createAccount(admin(), 'operator')
  viewer = await createAccount(admin(), 'viewer')
  editorBearer = editor.client.withBearer()
}, 30_000)

/** 个人资产根（task-108）：editor 账号的个人目录 <dataDir>/assets/users/<editorId>/。 */
function assetsRoot(): string {
  expect(editor, 'beforeAll 已创建 editor 账号').toBeTruthy()
  return join(serverOf(ctx).dataDir, 'assets', 'users', String(editor.id))
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function byteLen(content: string): number {
  return Buffer.byteLength(content, 'utf8')
}

function getAsset(client: ApiClient, path: string, opts: Parameters<ApiClient['get']>[1] = {}) {
  return client.get(`/api/assets/code?path=${encodeURIComponent(path)}`, opts)
}

function putAsset(
  client: ApiClient,
  body: { path: string; content: string; expectedSha256: string | null } | Record<string, unknown>,
  opts: Parameters<ApiClient['put']>[2] = {},
) {
  return client.put('/api/assets/code', body, opts)
}

function expectErr(res: ApiResponse, status: number, code: string, label: string) {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

function expectOk(res: ApiResponse, label: string): any {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(200)
  return res.body
}

/** 在隔离实例的资产根目录下直接落盘（用于准备 symlink / 二进制 / 超大文件等无法经 PUT 写入的夹具）。 */
function writeRaw(rel: string, data: string | Buffer): string {
  const abs = join(assetsRoot(), rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, data)
  return abs
}

async function readAudits(): Promise<any[]> {
  const all: any[] = []
  for (let page = 1; page <= 20; page++) {
    const res = await admin().get(`/api/system/audits?page=${page}&size=100`)
    expect(res.status, `audits page ${page}：${describeResponse(res)}`).toBe(200)
    all.push(...res.body.items)
    if (all.length >= res.body.total || res.body.items.length === 0) break
  }
  return all
}

async function runRealAndWait(code: string): Promise<any> {
  const res = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
  expect(res.status, `触发 real 运行 ${code}：${describeResponse(res)}`).toBe(201)
  return waitFor(
    async () => {
      const cur = await admin().get(`/api/runs/${code}/${res.body.runSeq}`)
      if (cur.status !== 200) return undefined
      return TERMINAL.includes(cur.body.status) ? cur.body : undefined
    },
    { timeoutMs: 20_000, intervalMs: 100, label: `real run ${code}/${res.body.runSeq}` },
  )
}

describe('GET/PUT /api/assets/code 基本链路（editor/admin）', () => {
  it('editor 新建 .py（expectedSha256:null）→ 读取一致 → 匹配 sha 覆盖 → 嵌套目录/空文件/各扩展名', async () => {
    const base = `tests/${uniqueCode('asset-basic')}`
    const p1 = `${base}/nested/deep/hello.py`
    const c1 = 'def run(params):\n    return {"ok": True, "v": 1}\n'
    const created = expectOk(
      await putAsset(editor.client, { path: p1, content: c1, expectedSha256: null }),
      'editor 新建嵌套 .py',
    )
    expect(created).toEqual({ path: p1, sha256: sha256(c1), bytes: byteLen(c1), created: true })
    // 文件真实落盘在隔离实例资产目录（EPS_ASSETS_DIR）
    expect(readFileSync(join(assetsRoot(), p1), 'utf8')).toBe(c1)

    const got = expectOk(await getAsset(editor.client, p1), 'editor 读取')
    expect(got).toEqual({ path: p1, content: c1, sha256: sha256(c1), bytes: byteLen(c1) })
    expect(created.sha256).toMatch(/^[0-9a-f]{64}$/)

    // 匹配当前 sha 才可覆盖；created=false
    const c2 = 'def run(params):\n    return {"ok": True, "v": 2}\n'
    const overwritten = expectOk(
      await putAsset(editor.client, { path: p1, content: c2, expectedSha256: created.sha256 }),
      'editor 按匹配 sha 覆盖',
    )
    expect(overwritten).toEqual({ path: p1, sha256: sha256(c2), bytes: byteLen(c2), created: false })
    const got2 = expectOk(await getAsset(editor.client, p1), '覆盖后读取')
    expect(got2).toEqual({ path: p1, content: c2, sha256: sha256(c2), bytes: byteLen(c2) })

    // 空内容允许（bytes=0，sha256 为空串摘要）
    const emptyPath = `${base}/empty.py`
    const emptyRes = expectOk(
      await putAsset(editor.client, { path: emptyPath, content: '', expectedSha256: null }),
      '新建空文件',
    )
    expect(emptyRes).toEqual({ path: emptyPath, sha256: sha256(''), bytes: 0, created: true })
    const emptyGot = expectOk(await getAsset(editor.client, emptyPath), '读取空文件')
    expect(emptyGot).toEqual({ path: emptyPath, content: '', sha256: sha256(''), bytes: 0 })

    // 支持的扩展名（大小写不敏感）：.py/.js/.mjs/.cjs/.ts/.mts/.cts + 大写 .PY
    // 注意：macOS 文件系统大小写不敏感，每个扩展名使用不同 basename，避免 .py 与 .PY 同文件撞名
    for (const [i, ext] of ['.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.PY'].entries()) {
      const p = `${base}/ext/file-${i}${ext}`
      const res = expectOk(
        await putAsset(editor.client, { path: p, content: 'x\n', expectedSha256: null }),
        `新建 ${ext}`,
      )
      expect(res.created).toBe(true)
      expect(res.path).toBe(p)
      expect(expectOk(await getAsset(editor.client, p), `读取 ${ext}`).content).toBe('x\n')
    }
  })

  it('admin 也可 GET/PUT 自己的个人文件；不能读取/覆盖 editor 的文件（同逻辑路径各用户独立）；GET 不需 CSRF', async () => {
    const p = `tests/${uniqueCode('asset-admin')}/admin.py`
    const c1 = 'print("editor-one")\n'
    const c2 = 'print("admin-own")\n'
    expectOk(await putAsset(editor.client, { path: p, content: c1, expectedSha256: null }), 'editor 创建')
    const adminClient = admin()
    // admin 看不到 editor 的文件（即使同逻辑路径）
    expectErr(await getAsset(adminClient, p), 404, 'asset_not_found', 'admin GET editor 的文件')
    // admin 带 editor sha 覆盖（自己目录无文件）→ 409 asset_conflict，不能覆盖 editor
    const conflict = await adminClient.put('/api/assets/code', { path: p, content: 'print("hack")\n', expectedSha256: sha256(c1) })
    expectErr(conflict, 409, 'asset_conflict', 'admin 带 editor sha 覆盖')
    expect(expectOk(await getAsset(editor.client, p), 'editor 文件未变').content).toBe(c1)
    // admin 以 expectedSha256:null 在自己的个人目录创建同逻辑路径独立文件
    const created = expectOk(await putAsset(adminClient, { path: p, content: c2, expectedSha256: null }), 'admin 创建自己的文件')
    expect(created).toEqual({ path: p, sha256: sha256(c2), bytes: byteLen(c2), created: true })
    expect(expectOk(await getAsset(adminClient, p), 'admin GET 新内容').content).toBe(c2)
    // editor 仍是自己的内容，GET 不需要 CSRF（显式不带 x-csrf-token）
    expect(expectOk(await getAsset(editor.client, p, { csrf: false }), 'GET 无 CSRF').sha256).toBe(sha256(c1))
    // editor 的写入落盘在 editor 个人根（admin 同名文件不在此）
    expect(readFileSync(join(assetsRoot(), p), 'utf8')).toBe(c1)
  })
})

describe('RBAC、CSRF 与 Bearer', () => {
  it('匿名 401；viewer/operator 与 editor/admin 一样可管理自己的个人文件（cap read）；跨用户不可见', async () => {
    const p = `tests/${uniqueCode('asset-rbac')}/own.py`
    const anon = admin().anonymous()
    expectErr(await getAsset(anon, p), 401, 'unauthenticated', '匿名 GET')
    expectErr(await putAsset(anon, { path: p, content: 'x\n', expectedSha256: null }), 401, 'unauthenticated', '匿名 PUT')
    expectErr(await anon.delete(`/api/assets/code?path=${encodeURIComponent(p)}`), 401, 'unauthenticated', '匿名 DELETE')
    expectErr(await anon.get('/api/assets/code/files'), 401, 'unauthenticated', '匿名 list')

    for (const [role, acct] of [
      ['viewer', viewer],
      ['operator', operator],
      ['editor', editor],
    ] as [string, TestAccount][]) {
      const content = `def run(params):\n    return {"role": "${role}"}\n`
      const w = expectOk(
        await putAsset(acct.client, { path: p, content, expectedSha256: null }),
        `${role} PUT 自己的文件`,
      )
      expect(w.created, `${role} 创建自己的文件`).toBe(true)
      expect(expectOk(await getAsset(acct.client, p), `${role} GET 自己的文件`).content).toBe(content)
      const list = await acct.client.get('/api/assets/code/files')
      expect(list.status, `${role} list：${describeResponse(list)}`).toBe(200)
      expect(list.body.items.map((i: any) => i.path), `${role} 列表含自己的文件`).toContain(p)
    }
    // 同逻辑路径各用户独立：viewer/operator/editor 各自读自己的 role；admin 未创建该文件 → 404（读不到别人）
    for (const [role, acct] of [['viewer', viewer], ['operator', operator], ['editor', editor]] as [string, TestAccount][]) {
      expect(expectOk(await getAsset(acct.client, p), `${role} 读自己的 p`).content, `${role} 自己的内容`).toContain(`"role": "${role}"`)
    }
    expectErr(await getAsset(admin(), p), 404, 'asset_not_found', 'admin 未创建该路径 → 读不到别人的')
    const viewerOnly = p.replace(/own\.py$/, 'viewer_only.py')
    expectOk(await putAsset(viewer.client, { path: viewerOnly, content: 'def run(params):\n    return {"only": "viewer"}\n', expectedSha256: null }), 'viewer 创建仅自己文件')
    expectErr(await getAsset(admin(), viewerOnly), 404, 'asset_not_found', 'admin 不能读 viewer 独有文件')
    expectErr(await getAsset(editor.client, viewerOnly), 404, 'asset_not_found', 'editor 不能读 viewer 独有文件')
    expectErr(await getAsset(operator.client, viewerOnly), 404, 'asset_not_found', 'operator 不能读 viewer 独有文件')
    // viewer 自有文件确实落盘在 viewer 个人根
    expect(existsSync(join(assetsRoot(), p)), 'editor 个人根存在 p').toBe(true)
    const viewerRoot = join(serverOf(ctx).dataDir, 'assets', 'users', String(viewer.id))
    expect(existsSync(join(viewerRoot, p)), 'viewer 个人根存在 p').toBe(true)
  })

  it('cookie PUT 缺/错 x-csrf-token → 403 且不落库；正确 token 200；Bearer PUT 无需 CSRF', async () => {
    const base = `tests/${uniqueCode('asset-csrf')}`
    const noCsrf = await putAsset(editor.client, { path: `${base}/no.py`, content: 'x\n', expectedSha256: null }, { csrf: false })
    expect(noCsrf.status, `缺 CSRF：${describeResponse(noCsrf)}`).toBe(403)
    expect(errorShapeOk(noCsrf.body), `缺 CSRF 错误体：${noCsrf.text}`).toBe(true)
    expect(existsSync(join(assetsRoot(), `${base}/no.py`))).toBe(false)

    const badCsrf = await putAsset(
      editor.client,
      { path: `${base}/bad.py`, content: 'x\n', expectedSha256: null },
      { csrf: 'not-the-right-csrf-token' },
    )
    expect(badCsrf.status, `错误 CSRF：${describeResponse(badCsrf)}`).toBe(403)
    expect(existsSync(join(assetsRoot(), `${base}/bad.py`))).toBe(false)

    const ok = expectOk(
      await putAsset(editor.client, { path: `${base}/ok.py`, content: 'ok\n', expectedSha256: null }),
      '正确 CSRF PUT',
    )
    expect(ok.created).toBe(true)

    // Bearer 客户端（无 cookie）PUT 无需 x-csrf-token
    const bearerRes = expectOk(
      await putAsset(editorBearer, { path: `${base}/bearer.py`, content: 'bearer\n', expectedSha256: null }),
      'Bearer PUT 免 CSRF',
    )
    expect(bearerRes.created).toBe(true)
    expect(expectOk(await getAsset(editorBearer, `${base}/bearer.py`), 'Bearer GET').content).toBe('bearer\n')

    // DELETE 同样需要 CSRF（cookie）；Bearer DELETE 免 CSRF
    const delCookie = `${base}/del-cookie.py`
    expectOk(await putAsset(editor.client, { path: delCookie, content: 'delete\n', expectedSha256: null }), '创建待删除 cookie 文件')
    const delNoCsrf = await editor.client.delete(`/api/assets/code?path=${encodeURIComponent(delCookie)}`, { csrf: false })
    expectErr(delNoCsrf, 403, 'csrf_failed', 'DELETE 缺 CSRF')
    expect(existsSync(join(assetsRoot(), delCookie)), '缺 CSRF 删除失败文件仍在').toBe(true)
    const delOk = await editor.client.delete(`/api/assets/code?path=${encodeURIComponent(delCookie)}`)
    expect(delOk.status, `正确 CSRF DELETE：${describeResponse(delOk)}`).toBe(204)
    expect(existsSync(join(assetsRoot(), delCookie)), '正确 CSRF 删除后文件消失').toBe(false)
    const delBearer = `${base}/del-bearer.py`
    expectOk(await putAsset(editorBearer, { path: delBearer, content: 'delete bearer\n', expectedSha256: null }), 'Bearer 创建待删文件')
    const bearerDel = await editorBearer.delete(`/api/assets/code?path=${encodeURIComponent(delBearer)}`)
    expect(bearerDel.status, `Bearer DELETE：${describeResponse(bearerDel)}`).toBe(204)
    expect(existsSync(join(assetsRoot(), delBearer))).toBe(false)
  })
})

describe('不存在 / 冲突语义（404 / 409）', () => {
  it('GET 缺失资产 → 404 asset_not_found', async () => {
    const res = await getAsset(editor.client, `tests/${uniqueCode('asset-missing')}/nope.py`)
    expectErr(res, 404, 'asset_not_found', 'GET 缺失文件')
  })

  it('409 asset_conflict：stale sha / 已有文件 expected=null / 缺失文件 expected=sha；均不覆盖/不创建', async () => {
    const base = `tests/${uniqueCode('asset-conflict')}`
    const p = `${base}/race.py`
    const v1 = 'v1\n'
    const v2 = 'v2\n'
    const v3 = 'v3\n'
    const first = expectOk(await putAsset(editor.client, { path: p, content: v1, expectedSha256: null }), '初始创建')

    // 1) stale sha：先由 editor 用 v1 sha 覆盖成 v2，另一客户端仍拿 v1 sha 写 v3 → 409
    expectOk(await putAsset(editor.client, { path: p, content: v2, expectedSha256: first.sha256 }), '先覆盖为 v2')
    const stale = await putAsset(editor.client, { path: p, content: v3, expectedSha256: first.sha256 })
    expectErr(stale, 409, 'asset_conflict', 'stale sha 覆盖')
    expect(expectOk(await getAsset(editor.client, p), '读取冲突后内容').content, '冲突不得覆盖当前内容').toBe(v2)

    // 2) 已有文件 expectedSha256:null（仅新建）→ 409
    const createOnly = await putAsset(editor.client, { path: p, content: v3, expectedSha256: null })
    expectErr(createOnly, 409, 'asset_conflict', '已有文件 + expected=null')
    expect(expectOk(await getAsset(editor.client, p), '再次读取').content).toBe(v2)

    // 3) 缺失文件 + expectedSha256=<sha> → 409（不做隐式创建）
    const missingPath = `${base}/missing.py`
    const missing = await putAsset(editor.client, { path: missingPath, content: v1, expectedSha256: sha256(v1) })
    expectErr(missing, 409, 'asset_conflict', '缺失文件 + expected=sha')
    expect(existsSync(join(assetsRoot(), missingPath))).toBe(false)
    expectErr(await getAsset(editor.client, missingPath), 404, 'asset_not_found', '缺失文件仍不存在')

    // 4) 当前 sha 正确可覆盖（对照）
    const current = expectOk(await getAsset(editor.client, p), '取当前 sha')
    const ok = expectOk(
      await putAsset(editor.client, { path: p, content: v3, expectedSha256: current.sha256 }),
      '当前 sha 覆盖',
    )
    expect(ok.created).toBe(false)
    expect(ok.sha256).toBe(sha256(v3))
  })

  it('格式非法的请求体（缺 expectedSha256 / 非 64 位小写 hex / content 非字符串）→ 400', async () => {
    const base = `tests/${uniqueCode('asset-body')}`
    const cases: [string, Record<string, unknown>][] = [
      ['缺少 expectedSha256 键', { path: `${base}/a.py`, content: 'x\n' }],
      ['缺少 content 键', { path: `${base}/b.py`, expectedSha256: null }],
      ['缺少 path 键', { content: 'x\n', expectedSha256: null }],
      ['content 非字符串', { path: `${base}/c.py`, content: 123, expectedSha256: null }],
      ['expectedSha256 大写 hex', { path: `${base}/d.py`, content: 'x\n', expectedSha256: sha256('x\n').toUpperCase() }],
      ['expectedSha256 长度不足', { path: `${base}/e.py`, content: 'x\n', expectedSha256: 'abc123' }],
      ['expectedSha256 非 hex 字符', { path: `${base}/f.py`, content: 'x\n', expectedSha256: 'z'.repeat(64) }],
      ['expectedSha256 为数字', { path: `${base}/g.py`, content: 'x\n', expectedSha256: 42 }],
    ]
    for (const [label, body] of cases) {
      const res = await putAsset(editor.client, body)
      expect(res.status, `${label}：${describeResponse(res)}`).toBe(400)
      expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
    }
    for (const f of ['a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py', 'g.py']) {
      expect(existsSync(join(assetsRoot(), base, f)), `非法请求不应创建 ${f}`).toBe(false)
    }
  })
})

describe('路径安全（400 invalid_asset_path）', () => {
  it('绝对路径 / .. / 反斜杠 / NUL / 点段 / 盘符 / ~ 均被拒（GET 与 PUT）', async () => {
    const badPaths = [
      '/etc/passwd.py',
      '../escape.py',
      'tests/../escape.py',
      'tests\\..\\escape.py',
      'tests\\evil.py',
      'tests/a\0b.py',
      'tests/./dot.py',
      '.',
      '..',
      '',
      '   ',
      'C:/windows/evil.py',
      '~/evil.py',
    ]
    const base = `tests/${uniqueCode('asset-path')}`
    for (const bad of badPaths) {
      const g = await getAsset(editor.client, bad)
      expectErr(g, 400, 'invalid_asset_path', `GET 非法路径 ${JSON.stringify(bad)}`)
      const w = await putAsset(editor.client, { path: bad, content: 'x\n', expectedSha256: null })
      expectErr(w, 400, 'invalid_asset_path', `PUT 非法路径 ${JSON.stringify(bad)}`)
    }
    // PUT 额外规则：尾部点/空格段、Windows 保留名
    const writeBad = [
      `${base}/trailing./a.py`,
      `${base}/trailing /a.py`,
      `${base}/CON/a.py`,
      `${base}/con/x.py`,
      `${base}/AUX/x.py`,
      `${base}/NUL/x.py`,
    ]
    for (const bad of writeBad) {
      const w = await putAsset(editor.client, { path: bad, content: 'x\n', expectedSha256: null })
      expectErr(w, 400, 'invalid_asset_path', `PUT 保留/尾随路径 ${bad}`)
    }
    // 确认没有任何越界写入
    expect(existsSync(join(assetsRoot(), '..', 'escape.py'))).toBe(false)
    expect(existsSync(join(assetsRoot(), 'trailing..', 'a.py'))).toBe(false)
  })

  it('路径长度限制：总长 >240 字符或单段 UTF-8 字节 >255 → 400 invalid_asset_path；恰 240 字符路径可正常创建/读取', async () => {
    const base = `tests/${uniqueCode('asset-len')}`

    // 总长超限（241+ 字符）→ GET/PUT 均 400，不落盘
    const overTotal = `${base}/` + 'a'.repeat(241) + '.py'
    expect(overTotal.length).toBeGreaterThan(240)
    expectErr(await getAsset(editor.client, overTotal), 400, 'invalid_asset_path', 'GET 总长>240')
    expectErr(
      await putAsset(editor.client, { path: overTotal, content: 'x\n', expectedSha256: null }),
      400,
      'invalid_asset_path',
      'PUT 总长>240',
    )

    // 单段 UTF-8 字节 >255（总字符数仍 ≤240）：多字节字符段
    const longSeg = '你'.repeat(100) + '.py' // 103 字符；UTF-8 字节 = 300 + 3 = 303
    const segPath = `${base}/${longSeg}`
    expect(segPath.length).toBeLessThanOrEqual(240)
    expect(Buffer.byteLength(longSeg, 'utf8')).toBeGreaterThan(255)
    expectErr(await getAsset(editor.client, segPath), 400, 'invalid_asset_path', 'GET 单段字节>255')
    expectErr(
      await putAsset(editor.client, { path: segPath, content: 'x\n', expectedSha256: null }),
      400,
      'invalid_asset_path',
      'PUT 单段字节>255',
    )

    // 恰 240 字符、每段字节 ≤255：可创建并读回（不被截断）
    const prefix = `${base}/exact-`
    const name = 'b'.repeat(240 - prefix.length - 3) + '.py'
    const exactPath = prefix + name
    expect(exactPath.length).toBe(240)
    expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255)
    const created = expectOk(
      await putAsset(editor.client, { path: exactPath, content: 'exact\n', expectedSha256: null }),
      'PUT 恰 240 字符路径',
    )
    expect(created.path, '≤240 字符路径应原样保留').toBe(exactPath)
    expect(created.created).toBe(true)
    expect(expectOk(await getAsset(editor.client, exactPath), 'GET 恰 240 字符路径').content).toBe('exact\n')

    // 恰超 1（241 字符）→ 400
    const overByOne = prefix + 'c'.repeat(241 - prefix.length - 3) + '.py'
    expect(overByOne.length).toBe(241)
    expectErr(
      await putAsset(editor.client, { path: overByOne, content: 'x\n', expectedSha256: null }),
      400,
      'invalid_asset_path',
      'PUT 总长 241',
    )
    expectErr(await getAsset(editor.client, overByOne), 400, 'invalid_asset_path', 'GET 总长 241')
    expect(existsSync(join(assetsRoot(), overByOne))).toBe(false)
  })

  it('symlink 文件/目录穿越：GET 与 PUT 均 400 invalid_asset_path，不读取/不写入外部目标', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'eps-assets-outside-'))
    try {
      const secret = 'OUTSIDE_SECRET_CONTENT\n'
      writeFileSync(join(outside, 'secret.py'), secret)
      const base = `tests/${uniqueCode('asset-link')}`
      const assetsBase = join(assetsRoot(), base)
      mkdirSync(assetsBase, { recursive: true })
      // 指向外部的文件 symlink
      symlinkSync(join(outside, 'secret.py'), join(assetsBase, 'link.py'))
      // 指向外部目录的 symlink
      symlinkSync(outside, join(assetsBase, 'linkdir'))

      const gFile = await getAsset(editor.client, `${base}/link.py`)
      expectErr(gFile, 400, 'invalid_asset_path', 'GET symlink 文件穿越')
      expect(gFile.text, '不应返回外部文件内容').not.toContain('OUTSIDE_SECRET_CONTENT')

      const gDir = await getAsset(editor.client, `${base}/linkdir/secret.py`)
      expectErr(gDir, 400, 'invalid_asset_path', 'GET symlink 目录穿越')

      const wFile = await putAsset(editor.client, {
        path: `${base}/link.py`,
        content: 'overwritten\n',
        expectedSha256: null,
      })
      expectErr(wFile, 400, 'invalid_asset_path', 'PUT 经 symlink 文件写入')
      expect(readFileSync(join(outside, 'secret.py'), 'utf8'), '外部目标不得被覆盖').toBe(secret)

      const wDir = await putAsset(editor.client, {
        path: `${base}/linkdir/newfile.py`,
        content: 'injected\n',
        expectedSha256: null,
      })
      expectErr(wDir, 400, 'invalid_asset_path', 'PUT 经 symlink 目录写入')
      expect(existsSync(join(outside, 'newfile.py')), '不得通过 symlink 目录在外部创建文件').toBe(false)
      expect(existsSync(join(outside, 'secret.py'))).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('类型/文本/大小限制（422 / 413）', () => {
  it('422 asset_unsupported_type：GET 已有非代码文件 / PUT 非允许扩展名；文件不被创建', async () => {
    const base = `tests/${uniqueCode('asset-type')}`
    writeRaw(`${base}/notes.txt`, 'plain text\n')
    writeRaw(`${base}/run.sh`, 'echo hi\n')
    writeRaw(`${base}/README`, 'no extension\n')
    for (const rel of [`${base}/notes.txt`, `${base}/run.sh`, `${base}/README`]) {
      const g = await getAsset(editor.client, rel)
      expectErr(g, 422, 'asset_unsupported_type', `GET 不支持扩展 ${rel}`)
    }
    for (const rel of [`${base}/new.txt`, `${base}/new.sh`, `${base}/new.md`, `${base}/noext`]) {
      const w = await putAsset(editor.client, { path: rel, content: 'x\n', expectedSha256: null })
      expectErr(w, 422, 'asset_unsupported_type', `PUT 不支持扩展 ${rel}`)
      expect(existsSync(join(assetsRoot(), rel))).toBe(false)
    }
  })

  it('422 asset_not_text：GET 非 UTF-8 / 含 NUL 文件；PUT 含 NUL（或孤立代理项无法编码）被拒', async () => {
    const base = `tests/${uniqueCode('asset-text')}`
    // 非 UTF-8 字节（0xff 0xfe ...）
    writeRaw(`${base}/binary.py`, Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80]))
    // 合法 UTF-8 但含 NUL
    writeRaw(`${base}/withnulbyte.py`, Buffer.from('print(1)\0print(2)\n', 'utf8'))

    for (const rel of [`${base}/binary.py`, `${base}/withnulbyte.py`]) {
      const g = await getAsset(editor.client, rel)
      expectErr(g, 422, 'asset_not_text', `GET 非文本 ${rel}`)
    }
    const putNul = await putAsset(editor.client, {
      path: `${base}/put-nul.py`,
      content: 'abc\u0000def',
      expectedSha256: null,
    })
    expectErr(putNul, 422, 'asset_not_text', 'PUT 内容含 NUL')
    expect(existsSync(join(assetsRoot(), base, 'put-nul.py'))).toBe(false)

    // 已有的 out-of-range UTF-8 文本拒绝；对照：普通 UTF-8 文本可读写
    const okText = '中文注释 + emoji 🙂\n'
    const ok = expectOk(
      await putAsset(editor.client, { path: `${base}/utf8.py`, content: okText, expectedSha256: null }),
      'PUT 合法 UTF-8',
    )
    expect(ok.bytes).toBe(byteLen(okText))
    expect(expectOk(await getAsset(editor.client, `${base}/utf8.py`), 'GET 合法 UTF-8').content).toBe(okText)
  })

  it('413 asset_too_large：PUT >512KiB（ASCII 与多字节 UTF-8 按字节计）与 GET 超大已有文件；恰好 512KiB 允许', async () => {
    const base = `tests/${uniqueCode('asset-size')}`

    // 恰好 524288 字节（ASCII）允许
    const exact = 'a'.repeat(MAX_BYTES)
    const exactRes = expectOk(
      await putAsset(editor.client, { path: `${base}/exact.py`, content: exact, expectedSha256: null }),
      'PUT 恰好 512KiB',
    )
    expect(exactRes.bytes).toBe(MAX_BYTES)
    expect(exactRes.sha256).toBe(sha256(exact))
    const exactGot = expectOk(await getAsset(editor.client, `${base}/exact.py`), 'GET 恰好 512KiB')
    expect(exactGot.bytes).toBe(MAX_BYTES)

    // 524289 字节（ASCII）→ 413
    const overAscii = 'a'.repeat(MAX_BYTES + 1)
    const overRes = await putAsset(editor.client, { path: `${base}/over-ascii.py`, content: overAscii, expectedSha256: null })
    expectErr(overRes, 413, 'asset_too_large', 'PUT 512KiB+1 ASCII')
    expect(existsSync(join(assetsRoot(), base, 'over-ascii.py'))).toBe(false)

    // 多字节：字符数少于 512K 但 UTF-8 字节数 = 524289 → 413
    const overMulti = '你'.repeat(Math.ceil((MAX_BYTES + 1) / 3))
    expect(byteLen(overMulti)).toBeGreaterThan(MAX_BYTES)
    const overMultiRes = await putAsset(editor.client, { path: `${base}/over-multi.py`, content: overMulti, expectedSha256: null })
    expectErr(overMultiRes, 413, 'asset_too_large', 'PUT 多字节 UTF-8 超限')
    expect(existsSync(join(assetsRoot(), base, 'over-multi.py'))).toBe(false)

    // 已有超大文件：GET → 413
    writeRaw(`${base}/big-on-disk.py`, 'b'.repeat(MAX_BYTES + 10))
    const bigGet = await getAsset(editor.client, `${base}/big-on-disk.py`)
    expectErr(bigGet, 413, 'asset_too_large', 'GET 超大已有文件')

    // 覆盖时超限同样 413，旧内容不被改
    const smallPath = `${base}/small.py`
    expectOk(await putAsset(editor.client, { path: smallPath, content: 'small\n', expectedSha256: null }), '创建小文件')
    const grow = await putAsset(editor.client, { path: smallPath, content: overAscii, expectedSha256: sha256('small\n') })
    expectErr(grow, 413, 'asset_too_large', 'PUT 覆盖超限')
    expect(expectOk(await getAsset(editor.client, smallPath), '超限覆盖失败后读取').content).toBe('small\n')
  })
})

describe('审计语义（asset.write 不含内容；GET 不审计）', () => {
  it('成功写入记录 asset.write{path,sha256,bytes,created}，不存 content；GET 不产生审计', async () => {
    const base = `tests/${uniqueCode('asset-audit')}`
    const p = `${base}/audited.py`
    const marker = `AUDIT_SECRET_MARKER_${uniqueCode('m').replace(/-/g, '_')}`
    const c1 = `# ${marker}\ndef run(params):\n    return {"marker": "${marker}"}\n`
    const before = (await readAudits()).filter((a) => a.action === 'asset.write' && a.target === p).length
    expect(before).toBe(0)

    // 新建 → 审计 asset.write created=true
    const created = expectOk(await putAsset(editor.client, { path: p, content: c1, expectedSha256: null }), '审计创建')
    const c2 = `# ${marker} v2\ndef run(params):\n    return {"marker": "${marker}-v2"}\n`
    const updated = expectOk(
      await putAsset(editor.client, { path: p, content: c2, expectedSha256: created.sha256 }),
      '审计覆盖',
    )

    // 读取多次不应新增 asset.write
    for (let i = 0; i < 3; i++) expectOk(await getAsset(editor.client, p), `审计 GET #${i}`)

    const writes = (await readAudits()).filter((a) => a.action === 'asset.write' && a.target === p)
    expect(writes, `该路径应恰有 2 条 asset.write（GET 不审计）：${JSON.stringify(writes)}`).toHaveLength(2)
    const sorted = [...writes].sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id - b.id)
    expect(sorted[0].details, `首次 write 审计 details：${JSON.stringify(sorted[0])}`).toMatchObject({
      path: p,
      sha256: created.sha256,
      bytes: byteLen(c1),
      created: true,
    })
    expect(sorted[1].details).toMatchObject({
      path: p,
      sha256: updated.sha256,
      bytes: byteLen(c2),
      created: false,
    })
    for (const w of sorted) {
      expect('content' in w.details, `审计 details 不应包含 content 键：${JSON.stringify(w.details)}`).toBe(false)
      expect(JSON.stringify(w), '审计记录不得包含写入内容/秘密标记').not.toContain(marker)
      expect(typeof w.actor).toBe('string')
      expect(w.actor.length).toBeGreaterThan(0)
    }
    const allAudits = await readAudits()
    expect(JSON.stringify(allAudits), '任何审计记录均不得包含资产内容').not.toContain(marker)
  })
})

describe('个人资产可被真实 general.code / general.script 运行（editor 上传并发布；admin 触发 real → 使用 revision publisher=editor 的文件）', () => {
  it('PUT 保存 .py/.js/.ts 代码与脚本资产 → 发布 real 运行成功；覆盖后下一次运行读取新内容', async () => {
    const base = `tests/${uniqueCode('asset-run')}`

    // 1) Python general.code：在线保存后直接运行；覆盖（匹配 sha）后同一已发布修订读取新内容
    const pyPath = `${base}/online_code.py`
    const pyV1 = 'def run(params):\n    return {"source": "online-py", "region": params.get("region"), "v": 1}\n'
    expectOk(await putAsset(editor.client, { path: pyPath, content: pyV1, expectedSha256: null }), 'PUT python code')
    const pyJob = uniqueCode('online-py')
    const pyDraft = makeDraft({
      defaultParams: { region: 'east' },
      graph: { nodes: [{ nodeKey: 'py', typeCode: 'general.code', title: 'online py', config: { module_path: pyPath, entry: 'run' } }], edges: [], hooks: [] },
    })
    await createPublished(editor.client, pyJob, pyDraft)
    const run1 = await runRealAndWait(pyJob)
    expect(run1.status, `在线保存的 Python 代码应可运行：${JSON.stringify(run1)}`).toBe('success')
    expect(run1.nodes[0].output).toMatchObject({ source: 'online-py', region: 'east', v: 1 })

    // Python general.code 不应把 __pycache__/*.pyc 写进 EPS_ASSETS_DIR（会污染操作员资产目录并导致旧字节码复用）
    const strayPycs = readdirSync(join(assetsRoot(), 'tests'), { recursive: true } as any)
      .map(String)
      .filter((f) => f.endsWith('.pyc') || f.includes('__pycache__'))
    expect(strayPycs, `运行 Python 代码节点后资产目录不应出现 __pycache__/.pyc：${JSON.stringify(strayPycs)}`).toEqual([])

    const cur = expectOk(await getAsset(editor.client, pyPath), '读取当前 sha')
    const absPy = join(assetsRoot(), pyPath)
    const beforeStat = statSync(absPy)
    const pyV2 = 'def run(params):\n    return {"source": "online-py", "region": params.get("region"), "v": 2}\n'
    expect(byteLen(pyV2), 'v1/v2 必须同字节长度以确定性复现旧字节码复用').toBe(byteLen(pyV1))
    expectOk(await putAsset(editor.client, { path: pyPath, content: pyV2, expectedSha256: cur.sha256 }), '覆盖 python code')
    // 固定 mtime 为覆盖前值，确定性地模拟“同一秒内同长度编辑”（pyc 以 mtime+size 校验缓存）
    utimesSync(absPy, beforeStat.atime, beforeStat.mtime)
    expect(expectOk(await getAsset(editor.client, pyPath), '覆盖后读取').content, '在线 PUT 后文件内容应为新代码').toBe(pyV2)
    const run2 = await runRealAndWait(pyJob) // 同一已发布修订，不重新发布
    expect(run2.status, `覆盖后同一修订再次运行应成功：${JSON.stringify(run2)}`).toBe('success')
    expect(run2.nodes[0].output, '同秒同长度在线编辑后，后续运行应读取新内容（不得复用旧 .pyc）').toMatchObject({ source: 'online-py', region: 'east', v: 2 })

    // 2) JavaScript general.code（.mjs）
    const jsPath = `${base}/online_code.mjs`
    const jsSrc = 'export async function run(params) {\n  return { source: "online-js", region: params.region ?? null }\n}\n'
    expectOk(await putAsset(editor.client, { path: jsPath, content: jsSrc, expectedSha256: null }), 'PUT javascript code')
    const jsJob = uniqueCode('online-js')
    await createPublished(editor.client, jsJob, makeDraft({
      defaultParams: { region: 'west' },
      graph: { nodes: [{ nodeKey: 'js', typeCode: 'general.code', title: 'online js', config: { language: 'javascript', module_path: jsPath, entry: 'run' } }], edges: [], hooks: [] },
    }))
    const jsRun = await runRealAndWait(jsJob)
    expect(jsRun.status, `在线保存的 JS 代码应可运行：${JSON.stringify(jsRun)}`).toBe('success')
    expect(jsRun.nodes[0].output).toMatchObject({ source: 'online-js', region: 'west' })

    // 3) TypeScript general.code（.ts，Node 24 transform）
    const tsPath = `${base}/online_code.ts`
    const tsSrc = [
      'interface Params { region?: string }',
      'export async function run(params: Params): Promise<{ source: string; region: string }> {',
      "  return { source: 'online-ts', region: params.region ?? '' }",
      '}',
      '',
    ].join('\n')
    expectOk(await putAsset(editor.client, { path: tsPath, content: tsSrc, expectedSha256: null }), 'PUT typescript code')
    const tsJob = uniqueCode('online-ts')
    await createPublished(editor.client, tsJob, makeDraft({
      defaultParams: { region: 'north' },
      graph: { nodes: [{ nodeKey: 'tscode', typeCode: 'general.code', title: 'online ts', config: { language: 'typescript', module_path: tsPath, entry: 'run' } }], edges: [], hooks: [] },
    }))
    const tsRun = await runRealAndWait(tsJob)
    expect(tsRun.status, `在线保存的 TS 代码应可运行：${JSON.stringify(tsRun)}`).toBe('success')
    expect(tsRun.nodes[0].output).toMatchObject({ source: 'online-ts', region: 'north' })

    // 4) Python general.script（.py）
    const pyScriptPath = `${base}/online_script.py`
    expectOk(
      await putAsset(editor.client, { path: pyScriptPath, content: 'print(\'{"source": "online-script-py"}\')\n', expectedSha256: null }),
      'PUT python script',
    )
    const pyScriptJob = uniqueCode('online-pyscript')
    await createPublished(editor.client, pyScriptJob, makeDraft({
      graph: { nodes: [{ nodeKey: 'pys', typeCode: 'general.script', title: 'online py script', config: { path: pyScriptPath, parse_stdout_json: true } }], edges: [], hooks: [] },
    }))
    const pyScriptRun = await runRealAndWait(pyScriptJob)
    expect(pyScriptRun.status, `在线保存的 Python 脚本应可运行：${JSON.stringify(pyScriptRun)}`).toBe('success')
    expect(pyScriptRun.nodes[0].output.json).toMatchObject({ source: 'online-script-py' })

    // 5) JavaScript general.script（.mjs）
    const jsScriptPath = `${base}/online_script.mjs`
    expectOk(
      await putAsset(editor.client, { path: jsScriptPath, content: 'console.log(JSON.stringify({ source: "online-script-js" }))\n', expectedSha256: null }),
      'PUT javascript script',
    )
    const jsScriptJob = uniqueCode('online-jsscript')
    await createPublished(editor.client, jsScriptJob, makeDraft({
      graph: { nodes: [{ nodeKey: 'jss', typeCode: 'general.script', title: 'online js script', config: { language: 'javascript', path: jsScriptPath, parse_stdout_json: true } }], edges: [], hooks: [] },
    }))
    const jsScriptRun = await runRealAndWait(jsScriptJob)
    expect(jsScriptRun.status, `在线保存的 JS 脚本应可运行：${JSON.stringify(jsScriptRun)}`).toBe('success')
    expect(jsScriptRun.nodes[0].output.json).toMatchObject({ source: 'online-script-js' })

    // 6) TypeScript general.script（.ts）
    const tsScriptPath = `${base}/online_script.ts`
    const tsScript = ["const source: string = 'online-script-ts'", 'console.log(JSON.stringify({ source }))', ''].join('\n')
    expectOk(await putAsset(editor.client, { path: tsScriptPath, content: tsScript, expectedSha256: null }), 'PUT typescript script')
    const tsScriptJob = uniqueCode('online-tsscript')
    await createPublished(editor.client, tsScriptJob, makeDraft({
      graph: { nodes: [{ nodeKey: 'tss', typeCode: 'general.script', title: 'online ts script', config: { language: 'typescript', path: tsScriptPath, parse_stdout_json: true } }], edges: [], hooks: [] },
    }))
    const tsScriptRun = await runRealAndWait(tsScriptJob)
    expect(tsScriptRun.status, `在线保存的 TS 脚本应可运行：${JSON.stringify(tsScriptRun)}`).toBe('success')
    expect(tsScriptRun.nodes[0].output.json).toMatchObject({ source: 'online-script-ts' })
  }, 60_000)

  it('general.code Python 兄弟 import：同 mtime 同字节长度覆盖 helper.py 后读到新代码，资产目录不产生 __pycache__/.pyc', async () => {
    const base = `tests/${uniqueCode('asset-helper')}`
    const helperPath = `${base}/helper.py`
    const mainPath = `${base}/main.py`
    const helperV1 = 'VALUE = 1\n'
    const helperV2 = 'VALUE = 2\n'
    expect(byteLen(helperV2)).toBe(byteLen(helperV1))
    const mainSrc = 'import helper\ndef run(params):\n    return {"helper": helper.VALUE}\n'

    expectOk(await putAsset(editor.client, { path: helperPath, content: helperV1, expectedSha256: null }), 'PUT helper v1')
    expectOk(await putAsset(editor.client, { path: mainPath, content: mainSrc, expectedSha256: null }), 'PUT main')

    const code = uniqueCode('online-helper')
    await createPublished(editor.client, code, makeDraft({
      graph: {
        nodes: [{ nodeKey: 'py', typeCode: 'general.code', title: 'helper import', config: { module_path: mainPath, entry: 'run' } }],
        edges: [],
        hooks: [],
      },
    }))
    const run1 = await runRealAndWait(code)
    expect(run1.status, `兄弟 import 首次运行应成功：${JSON.stringify(run1)}`).toBe('success')
    expect(run1.nodes[0].output).toMatchObject({ helper: 1 })

    // 同 mtime、同字节长度覆盖 helper.py（旧 pyc 复用缺陷的确定性复现条件）
    const absHelper = join(assetsRoot(), helperPath)
    const before = statSync(absHelper)
    const curHelper = expectOk(await getAsset(editor.client, helperPath), '读取 helper sha')
    expectOk(await putAsset(editor.client, { path: helperPath, content: helperV2, expectedSha256: curHelper.sha256 }), '覆盖 helper v2')
    utimesSync(absHelper, before.atime, before.mtime)

    const run2 = await runRealAndWait(code)
    expect(run2.status, `helper 覆盖后再次运行应成功：${JSON.stringify(run2)}`).toBe('success')
    expect(run2.nodes[0].output, '兄弟 import 必须读取新 helper（不得复用旧 .pyc）').toMatchObject({ helper: 2 })

    const stray = readdirSync(join(assetsRoot(), 'tests'), { recursive: true } as any)
      .map(String)
      .filter((f) => f.endsWith('.pyc') || f.includes('__pycache__'))
    expect(stray, `资产目录不应出现任何 __pycache__/.pyc：${JSON.stringify(stray)}`).toEqual([])
  }, 30_000)
})

/** 创建 → 保存 draft → 发布（发布校验会检查节点 schema/扩展名等）。 */
async function createPublished(client: ApiClient, code: string, draft: any): Promise<void> {
  const create = await client.post('/api/jobs', { code, name: `online asset ${code}` })
  expect(create.status, `创建作业 ${code}：${describeResponse(create)}`).toBe(201)
  const put = await client.put(`/api/jobs/${code}`, draft)
  expect(put.status, `保存草稿 ${code}：${describeResponse(put)}`).toBe(200)
  const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'online asset fixture' })
  expect(pub.status, `发布 ${code}：${describeResponse(pub)}`).toBe(200)
}
