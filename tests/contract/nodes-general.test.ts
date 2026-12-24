/**
 * 通用节点与 test/real 通道语义黑盒契约（plugins/builtin/general 节点定义 + docs/plugin-spec.md §5）：
 * - general.command：test 通道默认 skip 只预览、不执行；real 非零退出不抛错（返回 returncode/success=false）；test_mode=run 时非零 → ok:false 节点失败
 * - general.code：资产目录模块；language 默认 python，可选 javascript/typescript；test_mode=check 只检查不执行；real 执行并返回输出；抛错 → 节点失败
 * - general.script：资产目录脚本；language 默认 python，可选 javascript/typescript（Node 24 transform）；test 通道默认 syntax_check 不执行；real 执行并解析 stdout JSON
 * - general.http_request：test 通道默认跳过不发请求；real 发出请求并返回 status/body/json
 * - 节点 schema 必填校验；language 默认/python/枚举、runtime 可选与覆盖、扩展名与 language 匹配、旧 python 字段被 schema 拒绝
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { makeDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

function adminAssetsRoot(): string {
  const uid = admin().user?.id
  expect(uid, '管理员登录后应有 user.id').toBeTruthy()
  return join(serverOf(ctx).dataDir, 'assets', 'users', String(uid))
}

function writeAsset(rel: string, content: string): string {
  const abs = join(adminAssetsRoot(), rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return rel
}

function markerPath(tag: string): string {
  return join(tmpdir(), `eps-node-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}.marker`)
}

async function startAndWait(code: string, mode: 'test' | 'real', timeoutMs = 15_000): Promise<any> {
  const res = await admin().post(`/api/jobs/${code}/runs`, { mode, params: {} })
  expect(res.status, `触发 ${mode} 运行：${describeResponse(res)}`).toBe(201)
  return waitFor(
    async () => {
      const cur = await admin().get(`/api/runs/${code}/${res.body.runSeq}`)
      if (cur.status !== 200) return undefined
      return TERMINAL.includes(cur.body.status) ? cur.body : undefined
    },
    { timeoutMs, intervalMs: 80, label: `run ${code}/${res.body.runSeq}` },
  )
}

function singleNodeDraft(node: JobDraft['graph']['nodes'][number]): JobDraft {
  return makeDraft({ graph: { nodes: [node], edges: [], hooks: [] } })
}

describe('副作用节点：test 通道默认不产生副作用，real 通道真实执行', () => {
  it('general.command：test 模式只预览（不执行 touch）；real 模式执行并返回 returncode/stdout/stderr/success', async () => {
    const code = uniqueCode('cmd-touch')
    const marker = markerPath('touch')
    const draft = singleNodeDraft({
      nodeKey: 'cmd',
      typeCode: 'general.command',
      title: 'touch marker',
      config: { command: ['touch', marker] },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `test 模式 command 应成功（预览）：${JSON.stringify(testRun)}`).toBe('success')
    expect(existsSync(marker), 'test 模式不得执行 command 副作用').toBe(false)
    expect(testRun.nodes[0].output, 'test 模式应返回 dryRun 预览输出').toBeTruthy()

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `real 模式 command 应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(existsSync(marker), 'real 模式应真实执行 command').toBe(true)
    const out = realRun.nodes[0].output
    expect(out, 'command 输出应存在').toBeTruthy()
    expect(out.returncode, `command 输出字段：${JSON.stringify(out)}`).toBe(0)
    expect(out.success).toBe(true)
    expect(typeof out.stdout).toBe('string')
    expect(typeof out.stderr).toBe('string')
    expect(typeof out.elapsed_ms).toBe('number')
    expect(realRun.nodes[0].attempts).toBe(1)
  })

  it('general.command 非零退出：real 模式节点仍 success 并输出 returncode=3/success=false；test_mode=run 时判节点失败', async () => {
    const code = uniqueCode('cmd-exit3')
    const draft = singleNodeDraft({
      nodeKey: 'cmd',
      typeCode: 'general.command',
      title: '退出码 3',
      config: { command: ['sh', '-c', 'echo boom >&2; exit 3'] },
    })
    await createPublishedJob(admin(), code, draft)
    const run = await startAndWait(code, 'real')
    expect(run.status, `real 非零退出不由 command 节点抛错：${JSON.stringify(run)}`).toBe('success')
    const node = run.nodes[0]
    expect(node.status).toBe('success')
    expect(node.output.returncode, `节点输出 returncode 应为 3：${JSON.stringify(node.output)}`).toBe(3)
    expect(node.output.success).toBe(false)
    expect(String(node.output.stderr ?? '')).toContain('boom')

    // test 通道 test_mode=run：非零退出 → dryRun ok:false → 节点失败、run failed
    const code2 = uniqueCode('cmd-exit3-test')
    const draft2 = singleNodeDraft({
      nodeKey: 'cmd',
      typeCode: 'general.command',
      title: '退出码 3（test_mode=run）',
      config: { command: ['sh', '-c', 'exit 3'], test_mode: 'run' },
    })
    await createPublishedJob(admin(), code2, draft2)
    const testRun = await startAndWait(code2, 'test')
    expect(testRun.status, `test_mode=run 非零退出应失败：${JSON.stringify(testRun)}`).toBe('failed')
    expect(testRun.nodes[0].status).toBe('failed')
    expect(typeof testRun.nodes[0].error).toBe('string')
    expect(testRun.nodes[0].error.length).toBeGreaterThan(0)
  })

  it('general.code（资产 Python 模块）：test_mode=check 不执行写入；real 执行返回 dict 输出；模块抛错 → 节点失败', async () => {
    const code = uniqueCode('code-py')
    const marker = markerPath('py')
    const modulePath = writeAsset(
      `tests/probe_${code.replace(/[^a-z0-9]/g, '_')}.py`,
      [
        'def run(params):',
        `    open(${JSON.stringify(marker)}, 'w').write('written')`,
        '    return {"answer": 42, "channel": params.get("_eps", {}).get("channel")}',
        '',
      ].join('\n'),
    )
    const draft = singleNodeDraft({
      nodeKey: 'py',
      typeCode: 'general.code',
      title: 'python code',
      config: { module_path: modulePath, entry: 'run', test_mode: 'check' },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `test_mode=check 应成功且不执行入口：${JSON.stringify(testRun)}`).toBe('success')
    expect(existsSync(marker), 'test_mode=check 不得执行模块入口（无副作用）').toBe(false)

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `real 模式 code 应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(existsSync(marker), 'real 模式应执行 code 模块').toBe(true)
    const out = realRun.nodes[0].output
    expect(out.answer, `code 输出应为入口返回的 dict：${JSON.stringify(out)}`).toBe(42)
    expect(out.channel).toBe('real')

    // 抛错模块 → 节点失败
    const code2 = uniqueCode('code-fail')
    const badModule = writeAsset(
      `tests/fail_${code2.replace(/[^a-z0-9]/g, '_')}.py`,
      ['def run(params):', '    raise RuntimeError("intentional-code-failure")', ''].join('\n'),
    )
    const draft2 = singleNodeDraft({
      nodeKey: 'pyfail',
      typeCode: 'general.code',
      config: { module_path: badModule, entry: 'run' },
    })
    await createPublishedJob(admin(), code2, draft2)
    const failed = await startAndWait(code2, 'real')
    expect(failed.status, `抛错模块应导致 run failed：${JSON.stringify(failed)}`).toBe('failed')
    expect(failed.nodes[0].status).toBe('failed')
    expect(String(failed.nodes[0].error ?? '')).toContain('intentional-code-failure')
  })

  it('general.code：language=javascript（Node ESM .mjs）测试通道与真实通道均可执行入口并返回输出', async () => {
    const code = uniqueCode('code-js')
    const modulePath = writeAsset(
      `tests/js_${code.replace(/[^a-z0-9]/g, '_')}.mjs`,
      [
        'export async function run(params) {',
        "  return { language: 'javascript', region: params.region ?? null, channel: params._eps?.channel ?? null }",
        '}',
        '',
      ].join('\n'),
    )
    const draft = makeDraft({
      defaultParams: { region: 'east' },
      graph: {
        nodes: [
          {
            nodeKey: 'js',
            typeCode: 'general.code',
            title: 'javascript code',
            config: { language: 'javascript', module_path: modulePath, entry: 'run', test_mode: 'execute' },
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `JS 代码节点 test 通道应成功：${JSON.stringify(testRun)}`).toBe('success')
    expect(testRun.nodes[0].typeCode).toBe('general.code')
    expect(testRun.nodes[0].output, `JS test 输出：${JSON.stringify(testRun.nodes[0].output)}`).toMatchObject({
      language: 'javascript',
      region: 'east',
      channel: 'test',
    })

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `JS 代码节点 real 通道应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(realRun.nodes[0].output).toMatchObject({ language: 'javascript', region: 'east', channel: 'real' })
  })

  it('general.code：language=typescript（Node 24 transform .ts）测试通道与真实通道均可执行入口并返回输出', async () => {
    const code = uniqueCode('code-ts')
    const modulePath = writeAsset(
      `tests/ts_${code.replace(/[^a-z0-9]/g, '_')}.ts`,
      [
        'interface CodeParams { region?: string; _eps?: { channel?: string } }',
        'export async function run(params: CodeParams): Promise<{ language: string; region: string; channel: string; tsCheck: boolean }> {',
        "  const label: string = 'typescript-ok'",
        "  return { language: 'typescript', region: params.region ?? '', channel: params._eps?.channel ?? '', tsCheck: label.length > 0 }",
        '}',
        '',
      ].join('\n'),
    )
    const draft = makeDraft({
      defaultParams: { region: 'north' },
      graph: {
        nodes: [
          {
            nodeKey: 'ts_code',
            typeCode: 'general.code',
            title: 'typescript code',
            config: { language: 'typescript', module_path: modulePath, entry: 'run', test_mode: 'execute' },
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `TS 代码节点 test 通道应成功：${JSON.stringify(testRun)}`).toBe('success')
    expect(testRun.nodes[0].output, `TS test 输出：${JSON.stringify(testRun.nodes[0].output)}`).toMatchObject({
      language: 'typescript',
      region: 'north',
      channel: 'test',
      tsCheck: true,
    })

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `TS 代码节点 real 通道应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(realRun.nodes[0].output).toMatchObject({ language: 'typescript', region: 'north', channel: 'real', tsCheck: true })
  })

  it('general.script：language=javascript + runtime 覆盖（显式 Node 可执行路径）默认 syntax_check 不执行；real 执行并解析 stdout JSON', async () => {
    const code = uniqueCode('script-js')
    const marker = markerPath('js-script')
    const scriptPath = writeAsset(
      `tests/js_script_${code.replace(/[^a-z0-9]/g, '_')}.mjs`,
      [
        "import fs from 'node:fs'",
        'const marker = process.argv[2]',
        "if (marker) fs.writeFileSync(marker, 'ran-js')",
        "console.log(JSON.stringify({ language: 'javascript', answer: 11, channel: process.env.EPS_CHANNEL ?? null }))",
        '',
      ].join('\n'),
    )
    const draft = singleNodeDraft({
      nodeKey: 'jsscript',
      typeCode: 'general.script',
      title: 'javascript script',
      config: { language: 'javascript', path: scriptPath, args: [marker], runtime: process.execPath, parse_stdout_json: true },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `JS 脚本 test 通道默认 syntax_check 应成功且不执行：${JSON.stringify(testRun)}`).toBe('success')
    expect(testRun.nodes[0].typeCode).toBe('general.script')
    expect(existsSync(marker), 'syntax_check 不得执行 JS 脚本副作用').toBe(false)

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `JS 脚本 real 通道（runtime=当前 Node）应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(existsSync(marker), 'real 模式应执行 JS 脚本').toBe(true)
    const out = realRun.nodes[0].output
    expect(out.returncode, `JS 脚本输出：${JSON.stringify(out)}`).toBe(0)
    expect(out.json, `parse_stdout_json 应解析 JSON：${JSON.stringify(out)}`).toMatchObject({ language: 'javascript', answer: 11, channel: 'real' })
  })

  it('general.script：language=typescript（Node 24 transform）默认 syntax_check 不执行；real 执行并解析 stdout JSON', async () => {
    const code = uniqueCode('script-ts')
    const marker = markerPath('ts-script')
    const scriptPath = writeAsset(
      `tests/ts_script_${code.replace(/[^a-z0-9]/g, '_')}.ts`,
      [
        "import fs from 'node:fs'",
        'const marker: string | undefined = process.argv[2]',
        "if (marker) fs.writeFileSync(marker, 'ran-ts')",
        "const answer: number = 7",
        "console.log(JSON.stringify({ language: 'typescript', answer, channel: process.env.EPS_CHANNEL ?? null }))",
        '',
      ].join('\n'),
    )
    const draft = singleNodeDraft({
      nodeKey: 'tsscript',
      typeCode: 'general.script',
      title: 'typescript script',
      config: { language: 'typescript', path: scriptPath, args: [marker], parse_stdout_json: true },
    })
    await createPublishedJob(admin(), code, draft)

    const testRun = await startAndWait(code, 'test')
    expect(testRun.status, `TS 脚本 test 通道 syntax_check 应成功且不执行：${JSON.stringify(testRun)}`).toBe('success')
    expect(existsSync(marker), 'TS syntax_check 不得执行脚本副作用').toBe(false)

    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `TS 脚本 real 通道（Node 24 transform）应成功：${JSON.stringify(realRun)}`).toBe('success')
    expect(existsSync(marker), 'real 模式应执行 TS 脚本').toBe(true)
    const out = realRun.nodes[0].output
    expect(out.returncode, `TS 脚本输出：${JSON.stringify(out)}`).toBe(0)
    expect(out.json, `parse_stdout_json 应解析 JSON：${JSON.stringify(out)}`).toMatchObject({ language: 'typescript', answer: 7, channel: 'real' })
  })

  it('general.script：runtime 指定的运行环境不存在 → real 运行节点失败（证明 runtime 生效）', async () => {
    const code = uniqueCode('script-badrt')
    const scriptPath = writeAsset(
      `tests/rt_${code.replace(/[^a-z0-9]/g, '_')}.mjs`,
      ["console.log('never')", ''].join('\n'),
    )
    const draft = singleNodeDraft({
      nodeKey: 'badrt',
      typeCode: 'general.script',
      title: 'bad runtime',
      config: { language: 'javascript', path: scriptPath, runtime: '/nonexistent/eps-node-runtime-xyz', test_mode: 'skip' },
    })
    await createPublishedJob(admin(), code, draft)
    const realRun = await startAndWait(code, 'real')
    expect(realRun.status, `runtime 不存在时 real 运行应失败：${JSON.stringify(realRun)}`).toBe('failed')
    expect(realRun.nodes[0].status).toBe('failed')
    expect(typeof realRun.nodes[0].error).toBe('string')
    expect(realRun.nodes[0].error.length).toBeGreaterThan(0)
  })

  it('general.http_request：test 模式默认不发请求（返回预览）；real 模式请求本地服务一次并返回 status/body/json', async () => {
    let hits = 0
    const server: Server = createServer((req, res) => {
      hits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const url = `http://127.0.0.1:${port}/probe`
    try {
      const code = uniqueCode('http-req')
      const draft = singleNodeDraft({
        nodeKey: 'http',
        typeCode: 'general.http_request',
        title: 'HTTP 探测',
        config: { method: 'GET', url },
      })
      await createPublishedJob(admin(), code, draft)

      const testRun = await startAndWait(code, 'test')
      expect(testRun.status, `test 模式 http_request 应成功（预览）：${JSON.stringify(testRun)}`).toBe('success')
      expect(hits, 'test 模式不得发出真实 HTTP 请求').toBe(0)
      const previewOut = testRun.nodes[0].output
      expect(previewOut, 'test 模式应返回 preview 输出').toBeTruthy()
      expect(JSON.stringify(previewOut)).toContain('/probe')

      const realRun = await startAndWait(code, 'real')
      expect(realRun.status, `real 模式 http_request 应成功：${JSON.stringify(realRun)}`).toBe('success')
      expect(hits, 'real 模式应发出一次 HTTP 请求').toBe(1)
      const out = realRun.nodes[0].output
      expect(out.status, `http_request 输出字段：${JSON.stringify(out)}`).toBe(200)
      expect(JSON.stringify(out.json ?? out.body)).toContain('/probe')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('节点配置 schema 校验', () => {
  it('language/runtime 校验：language 枚举与扩展名匹配；旧 python 字段被 additionalProperties 拒绝', async () => {
    const code = uniqueCode('lang-validate')
    await createPublishedJob(admin(), code, singleNodeDraft({ nodeKey: 'n1', typeCode: 'general.noop', config: {} }))
    const invalidCases: { name: string; node: any; expectNodeKey: string }[] = [
      {
        name: 'code javascript + .py 扩展名不匹配',
        node: { nodeKey: 'c1', typeCode: 'general.code', config: { language: 'javascript', module_path: 'x/mod.py', entry: 'run' } },
        expectNodeKey: 'c1',
      },
      {
        name: 'code python + .ts 扩展名不匹配',
        node: { nodeKey: 'c2', typeCode: 'general.code', config: { language: 'python', module_path: 'x/mod.ts', entry: 'run' } },
        expectNodeKey: 'c2',
      },
      {
        name: 'code typescript + .js 扩展名不匹配',
        node: { nodeKey: 'c3', typeCode: 'general.code', config: { language: 'typescript', module_path: 'x/mod.js', entry: 'run' } },
        expectNodeKey: 'c3',
      },
      {
        name: 'script typescript + .py 扩展名不匹配',
        node: { nodeKey: 's1', typeCode: 'general.script', config: { language: 'typescript', path: 'x/run.py' } },
        expectNodeKey: 's1',
      },
      {
        name: 'script python + .mjs 扩展名不匹配',
        node: { nodeKey: 's2', typeCode: 'general.script', config: { language: 'python', path: 'x/run.mjs' } },
        expectNodeKey: 's2',
      },
      {
        name: 'code language 枚举外（ruby）',
        node: { nodeKey: 'c4', typeCode: 'general.code', config: { language: 'ruby', module_path: 'x/mod.rb', entry: 'run' } },
        expectNodeKey: 'c4',
      },
      {
        name: 'script language 枚举外（go）',
        node: { nodeKey: 's3', typeCode: 'general.script', config: { language: 'go', path: 'x/run.go' } },
        expectNodeKey: 's3',
      },
      {
        name: '新草稿 general.code 含旧 python 字段 → schema additionalProperties 拒绝',
        node: { nodeKey: 'c5', typeCode: 'general.code', config: { module_path: 'x/mod.py', entry: 'run', python: '/custom/python' } },
        expectNodeKey: 'c5',
      },
      {
        name: '新草稿 general.script 含旧 python 字段 → schema additionalProperties 拒绝（不做导入归一）',
        node: { nodeKey: 's4', typeCode: 'general.script', config: { path: 'x/run.py', python: '/custom/python' } },
        expectNodeKey: 's4',
      },
    ]
    for (const c of invalidCases) {
      const res = await admin().post(`/api/jobs/${code}/validate`, singleNodeDraft(c.node))
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.length, `${c.name} 应有 error issue：${res.text}`).toBeGreaterThan(0)
      expect(errors.some((i: any) => i.nodeKey === c.expectNodeKey), `${c.name} 的 issue 应定位到节点 ${c.expectNodeKey}：${res.text}`).toBe(true)
    }

    // 正向对照：合法组合校验通过（显式 language + 匹配扩展名，runtime 可选）
    const validDrafts = [
      { nodeKey: 'ok1', typeCode: 'general.code', config: { language: 'javascript', module_path: 'x/mod.mjs', entry: 'run' } },
      { nodeKey: 'ok2', typeCode: 'general.code', config: { language: 'typescript', module_path: 'x/mod.ts', entry: 'run', runtime: process.execPath } },
      { nodeKey: 'ok3', typeCode: 'general.script', config: { language: 'python', path: 'x/run.py' } },
      { nodeKey: 'ok4', typeCode: 'general.script', config: { language: 'javascript', path: 'x/run.cjs', runtime: process.execPath } },
    ]
    for (const node of validDrafts) {
      const res = await admin().post(`/api/jobs/${code}/validate`, singleNodeDraft(node))
      expect(res.status, `${node.nodeKey} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `合法语言/扩展名组合应通过校验（${JSON.stringify(node.config)}）：${res.text}`).toBe(true)
    }
  })

  it('validate 拒绝缺少必填配置的节点：general.condition 缺 key/rules、general.command 缺 command', async () => {
    const code = uniqueCode('schema-validate')
    await createPublishedJob(admin(), code, singleNodeDraft({ nodeKey: 'n1', typeCode: 'general.noop', config: {} }))
    const cases: { name: string; node: any }[] = [
      { name: 'condition 缺 key/rules', node: { nodeKey: 'c', typeCode: 'general.condition', config: {} } },
      { name: 'command 缺 command', node: { nodeKey: 'cmd', typeCode: 'general.command', config: {} } },
      { name: 'code 缺 module_path/entry', node: { nodeKey: 'py', typeCode: 'general.code', config: {} } },
    ]
    for (const c of cases) {
      const draft = singleNodeDraft(c.node)
      const res = await admin().post(`/api/jobs/${code}/validate`, draft)
      expect(res.status, `${c.name} validate：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.length, `${c.name} 应有 error issue：${res.text}`).toBeGreaterThan(0)
      expect(errors.some((i: any) => i.nodeKey === c.node.nodeKey), `issue 应定位到节点 ${c.node.nodeKey}：${res.text}`).toBe(true)
    }
  })
})
