import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createMockProcessService, emptyProcessResult } from '@epscheduler/plugin-tooling'
import { makeAssets, makeHost, createRealProcessService } from './helpers.js'

const hasPython = (() => {
  const command = process.platform === 'win32' ? 'python' : 'python3'
  try {
    return spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0
  } catch {
    return false
  }
})()
const realProcess = createRealProcessService()
const pythonName = process.platform === 'win32' ? 'python' : 'python3'
const assetDirs: string[] = []
function assets(files: Record<string, string | Buffer>) {
  const created = makeAssets(files)
  assetDirs.push(created.root)
  return created
}

afterAll(() => {
  for (const dir of assetDirs) rmSync(dir, { recursive: true, force: true })
})

describe('general.code', () => {
  it('builds entry params from scope + config.params with _eps injection and writes the protocol file', async () => {
    const python = pythonName
    const assetsService = assets({ 'jobs/basic.py': 'def main(params):\n    return {"rows_affected": 1}\n' })
    const mock = createMockProcessService((options) => {
      const spec = JSON.parse((options.env as Record<string, string>).EPS_CODE_SPEC)
      spec.written = true
      writeFileSync(spec.result_file, JSON.stringify({ ok: true, output: { rows_affected: 1, _result: { env: spec.params.env, extra: spec.params.extra, eps: spec.params._eps, configOnly: spec.params.only } } }))
      return emptyProcessResult({ stdout: 'user print noise\n' })
    })
    const host = await makeHost({ process: mock, params: { env: 'prod' }, upstream: { A: { _result: { id: 7 } } } })
    const result = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.py', entry: 'main', params: { extra: 'x', only: 'cfg' } },
      { mode: 'real', assets: assetsService },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(output.rows_affected).toBe(1)
    expect(output._result.extra).toBe('x')
    expect(output._result.env).toBe('prod')
    expect(output._result.configOnly).toBe('cfg')
    expect(output._result.eps).toMatchObject({ job_code: 'test-job', run_seq: 1, node_key: 'general.code', attempt: 1, channel: 'real' })
    expect(typeof output.duration_ms).toBe('number')

    expect(mock.calls).toHaveLength(1)
    const call = mock.calls[0]!
    expect(call.command).toBe(python)
    expect(call.args?.[0]).toBe('-u')
    expect(call.args?.[1]).toMatch(/launcher\.py$/)
    const spec = JSON.parse((call.env as Record<string, string>).EPS_CODE_SPEC)
    expect(spec.module_path).toBe(join(assetsService.root, 'jobs/basic.py'))
    expect(spec.entry).toBe('main')
    expect(spec.mode).toBe('execute')
    expect(spec.params.A).toEqual({ _result: { id: 7 } })
    expect(spec.result_file).toMatch(/result\.json$/)
    expect((call.env as Record<string, string>).EPS_CHANNEL).toBe('real')
    // The launcher temp dir is cleaned up after the run.
    expect(existsSync(spec.result_file)).toBe(false)
    await host.dispose()
  })

  it('pass_context=false only passes config.params (plus _eps)', async () => {
    const assetsService = assets({ 'jobs/basic.py': 'def main(params):\n    return params\n' })
    const mock = createMockProcessService((options) => {
      const spec = JSON.parse((options.env as Record<string, string>).EPS_CODE_SPEC)
      writeFileSync(spec.result_file, JSON.stringify({ ok: true, output: spec.params }))
      return emptyProcessResult()
    })
    const host = await makeHost({ process: mock, params: { env: 'prod' } })
    const result = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.py', entry: 'main', pass_context: false, params: { only: 'cfg' } },
      { mode: 'real', assets: assetsService },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(output).toMatchObject({ only: 'cfg', _eps: { channel: 'real' } })
    expect(output.env).toBeUndefined()
    await host.dispose()
  })

  it('reports process failures, timeouts, cancellations and invalid result files', async () => {
    const assetsService = assets({ 'jobs/basic.py': 'def main(params):\n    return {}\n' })
    const config = { module_path: 'jobs/basic.py', entry: 'main' }
    const failing = createMockProcessService(() => emptyProcessResult({ exitCode: 1, stderr: 'Traceback: boom' }))
    const host1 = await makeHost({ process: failing })
    const failed = await host1.runNode('general.code', config, { mode: 'real', assets: assetsService })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('退出码 1')
    expect(failed.error).toContain('boom')
    await host1.dispose()

    const timedOut = createMockProcessService(() => emptyProcessResult({ exitCode: null, timedOut: true }))
    const host2 = await makeHost({ process: timedOut })
    const timeoutResult = await host2.runNode('general.code', { ...config, timeout_seconds: 3 }, { mode: 'real', assets: assetsService })
    expect(timeoutResult.status).toBe('failed')
    expect(timeoutResult.error).toContain('超时')
    expect(timedOut.calls[0]!.timeoutMs).toBe(3000)
    await host2.dispose()

    const controller = new AbortController()
    const aborting = createMockProcessService(() => {
      controller.abort()
      return emptyProcessResult({ exitCode: null, aborted: true })
    })
    const host3 = await makeHost({ process: aborting })
    const aborted = await host3.runNode('general.code', config, { mode: 'real', assets: assetsService, signal: controller.signal })
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host3.dispose()

    const noFile = createMockProcessService(() => emptyProcessResult({ stdout: 'no result' }))
    const host4 = await makeHost({ process: noFile })
    const missing = await host4.runNode('general.code', config, { mode: 'real', assets: assetsService })
    expect(missing.status).toBe('failed')
    expect(missing.error).toContain('结果文件')
    await host4.dispose()

    const spawnFail = createMockProcessService(() => emptyProcessResult({ exitCode: null, error: 'spawn python3 ENOENT' }))
    const host5 = await makeHost({ process: spawnFail })
    const spawn = await host5.runNode('general.code', config, { mode: 'real', assets: assetsService })
    expect(spawn.status).toBe('failed')
    expect(spawn.error).toContain('启动失败')
    await host5.dispose()
  })

  it('test_mode: skip (default) previews; execute runs the entry with channel=test, check verifies import/entry', async () => {
    const assetsService = assets({
      'jobs/echo.py': 'def main(params):\n    return {"_result": {"env": params.get("env"), "channel": params.get("_eps", {}).get("channel")}}\n',
    })
    const host = await makeHost({ process: realProcess, params: { env: 'prod' } })
    const defaultSkipped = await host.runNode('general.code', { module_path: 'jobs/echo.py', entry: 'main' }, { assets: assetsService })
    expect(defaultSkipped.status).toBe('success')
    expect(defaultSkipped.output).toMatchObject({ dryRun: true, skipped: true, test_mode: 'skip' })
    const ran = await host.runNode('general.code', { module_path: 'jobs/echo.py', entry: 'main', test_mode: 'execute' }, { assets: assetsService })
    expect(ran.status).toBe('success')
    expect(ran.output).toEqual({ _result: { env: 'prod', channel: 'test' } })

    const checked = await host.runNode('general.code', { module_path: 'jobs/echo.py', entry: 'main', test_mode: 'check' }, { assets: assetsService })
    expect(checked.status).toBe('success')
    expect(checked.output).toMatchObject({ checked: true, module_path: 'jobs/echo.py', entry: 'main' })

    const badEntry = await host.runNode('general.code', { module_path: 'jobs/echo.py', entry: 'nope', test_mode: 'check' }, { assets: assetsService })
    expect(badEntry.status).toBe('failed')
    expect(badEntry.dryRun?.ok).toBe(false)

    const skipped = await host.runNode('general.code', { module_path: 'jobs/echo.py', entry: 'main', test_mode: 'skip' }, { assets: assetsService })
    expect(skipped.status).toBe('success')
    expect(skipped.output).toMatchObject({ dryRun: true, skipped: true, test_mode: 'skip' })
    await host.dispose()
  })

  it('validates legacy config fields', async () => {
    const host = await makeHost()
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'main' })).toEqual([])
    const bad = await host.validateNode('general.code', {
      module_path: '../escape.py',
      entry: 'bad entry',
      params: 'x',
      output_keys: 'x',
      pass_context: 'yes',
      timeout_seconds: -1,
      test_mode: 'wat',
    })
    const messages = bad.map((item) => item.message).join('\n')
    expect(messages).toContain('module_path')
    expect(messages).toContain('entry')
    expect(messages).toContain('params')
    expect(messages).toContain('output_keys')
    expect(messages).toContain('pass_context')
    expect(messages).toContain('timeout_seconds')
    expect(messages).toContain('test_mode')
    const absolute = await host.validateNode('general.code', { module_path: '/etc/passwd.py', entry: 'main' })
    expect(absolute.length).toBeGreaterThan(0)
    const schema = await host.runNode('general.code', { module_path: 'a.py' })
    expect(schema.status).toBe('failed')
    await host.dispose()
  })
})

describe.skipIf(!hasPython)('general.code real Python execution', () => {
  const assetsService = assets({
    'jobs/basic.py': [
      'import time',
      'print("module import noise")',
      'def main(params):',
      '    print("user stdout noise")',
      '    items = params.get("items", [])',
      '    return {"rows_affected": len(items), "_result": {"env": params.get("env"), "extra": params.get("extra"), "eps": params.get("_eps")}}',
      'def zero():',
      '    return {"_result": "zero"}',
      'def kwargs(**params):',
      '    return {"_result": params.get("only")}',
      'def string_result(params):',
      '    return "plain"',
      'def none_result(params):',
      '    return None',
      'def boom(params):',
      '    raise RuntimeError("boom-message")',
      'def slow(params):',
      '    time.sleep(2)',
      '    return {}',
      'async def async_entry(params):',
      '    return {"_result": "async"}',
      '',
    ].join('\n'),
  })

  it('executes a module entry with params and adds duration_ms in real mode', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod' }, upstream: { A: { _result: { id: 7 } } } })
    const result = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.py', entry: 'main', params: { items: [1, 2, 3], extra: 'x' } },
      { mode: 'real', assets: assetsService },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(output.rows_affected).toBe(3)
    expect(output._result.env).toBe('prod')
    expect(output._result.extra).toBe('x')
    expect(output._result.eps).toMatchObject({ job_code: 'test-job', channel: 'real', node_key: 'general.code', attempt: 1 })
    expect(typeof output.duration_ms).toBe('number')
    await host.dispose()
  })

  it('supports zero-arg, **params, non-dict, None and async entries', async () => {
    const host = await makeHost({ process: realProcess, params: { only: 'from-scope' } })
    const zero = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'zero' }, { mode: 'real', assets: assetsService })
    expect(zero.output).toMatchObject({ _result: 'zero' })
    const kwargs = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'kwargs' }, { mode: 'real', assets: assetsService })
    expect(kwargs.output).toMatchObject({ _result: 'from-scope' })
    const stringResult = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'string_result' }, { mode: 'real', assets: assetsService })
    expect(stringResult.output).toMatchObject({ _result: 'plain' })
    expect(Object.keys(stringResult.output as object).sort()).toEqual(['_result', 'duration_ms'])
    const noneResult = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'none_result', test_mode: 'execute' }, { assets: assetsService })
    expect(noneResult.status).toBe('success')
    expect(noneResult.output).toEqual({})
    const asyncResult = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'async_entry', test_mode: 'execute' }, { assets: assetsService })
    expect(asyncResult.output).toEqual({ _result: 'async' })
    await host.dispose()
  })

  it('fails on entry exceptions, timeouts and cancellation with helpful errors', async () => {
    const host = await makeHost({ process: realProcess })
    const boom = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'boom' }, { mode: 'real', assets: assetsService })
    expect(boom.status).toBe('failed')
    expect(boom.error).toContain('boom-message')
    expect(boom.error).toContain('退出码 1')
    const timeout = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'slow', timeout_seconds: 0.1 }, { mode: 'real', assets: assetsService })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')
    const controller = new AbortController()
    const pending = host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'slow' }, { mode: 'real', assets: assetsService, signal: controller.signal })
    setTimeout(() => controller.abort(), 60)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    const missingEntry = await host.runNode('general.code', { module_path: 'jobs/basic.py', entry: 'nope' }, { mode: 'real', assets: assetsService })
    expect(missingEntry.status).toBe('failed')
    await host.dispose()
  })
})

describe('general.script', () => {
  it('builds the script invocation without running via a mock process double', async () => {
    const assetsService = assets({ 'scripts/a.py': 'print(1)\n' })
    const mock = createMockProcessService(() => emptyProcessResult({ exitCode: 2, stdout: 'out', stderr: 'err' }))
    const host = await makeHost({ process: mock, params: { env: 'prod' }, upstream: { A: { x: 1 } } })
    const result = await host.runNode(
      'general.script',
      { path: 'scripts/a.py', runtime: 'my-python', args: ['a'], timeout_seconds: 4, pass_params_env: false, parse_stdout_json: true },
      { mode: 'real', assets: assetsService },
    )
    expect(result.status).toBe('failed')
    expect(result.error).toContain('退出码 2')
    expect(mock.calls).toHaveLength(1)
    const call = mock.calls[0]!
    expect(call.command).toBe('my-python')
    expect(call.args).toEqual(['-u', join(assetsService.root, 'scripts/a.py'), 'a'])
    expect(call.timeoutMs).toBe(4000)
    const env = call.env as Record<string, string>
    expect(env.EPS_JOB_CODE).toBe('test-job')
    expect(env.EPS_CHANNEL).toBe('real')
    expect(env.EPS_PARAM_ENV).toBeUndefined()
    expect(env.EPS_PARAM_A).toBeUndefined()
    await host.dispose()
  })

  it('validates language-specific path extensions, runtime, args, timeout and test_mode', async () => {
    const host = await makeHost()
    expect(await host.validateNode('general.script', { path: 'scripts/a.py' })).toEqual([])
    expect(await host.validateNode('general.script', { path: 'scripts/a.mjs', language: 'javascript' })).toEqual([])
    expect(await host.validateNode('general.script', { path: 'scripts/a.cjs', language: 'javascript' })).toEqual([])
    expect(await host.validateNode('general.script', { path: 'scripts/a.ts', language: 'typescript' })).toEqual([])
    expect(await host.validateNode('general.script', { path: 'scripts/a.mts', language: 'typescript' })).toEqual([])
    for (const path of ['/abs/a.py', '../a.py', 'scripts\\a.py', 'scripts/a.txt', '']) {
      const issues = await host.validateNode('general.script', { path })
      expect(issues.length, path).toBeGreaterThan(0)
    }
    // Extension must match language (default language is python).
    for (const [path, language] of [
      ['scripts/a.js', 'python'],
      ['scripts/a.py', 'javascript'],
      ['scripts/a.js', 'typescript'],
      ['scripts/a.ts', 'javascript'],
    ] as const) {
      const issues = await host.validateNode('general.script', { path, language })
      expect(issues.length, `${path} as ${language}`).toBeGreaterThan(0)
      expect(issues[0]?.message).toContain('扩展名')
    }
    const badLanguage = await host.validateNode('general.script', { path: 'scripts/a.py', language: 'ruby' as any })
    expect(badLanguage.some((item) => item.message.includes('language'))).toBe(true)
    const badRuntime = await host.validateNode('general.script', { path: 'scripts/a.py', runtime: 5 as any })
    expect(badRuntime.some((item) => item.field === 'runtime')).toBe(true)
    const bad = await host.validateNode('general.script', { path: 'scripts/a.py', args: 'x', pass_params_env: 'yes', timeout_seconds: -2, parse_stdout_json: 'yes', test_mode: 'wat' })
    expect(bad.length).toBeGreaterThanOrEqual(5)
    const schema = await host.runNode('general.script', { path: 'scripts/a.py', extra: true })
    expect(schema.status).toBe('failed')
    // The old `python` field is gone from the new schema; legacy YAML -> runtime mapping belongs to core import.
    const legacyPython = await host.runNode('general.script', { path: 'scripts/a.py', python: 'my-python' })
    expect(legacyPython.status).toBe('failed')
    expect(legacyPython.error).toContain('not an allowed property')
    await host.dispose()
  })
})

describe.skipIf(!hasPython)('general.script real Python execution', () => {
  const markerDir = assets({})
  const markerFile = join(markerDir.root, 'marker.txt')
  const assetsService = assets({
    'scripts/hello.py': [
      'import json, os, sys',
      'print("log-line")',
      'print(json.dumps({"env": os.environ.get("EPS_PARAM_ENV"), "x": os.environ.get("EPS_PARAM_X"), "id": os.environ.get("EPS_PARAM_A"), "job": os.environ.get("EPS_JOB_CODE"), "channel": os.environ.get("EPS_CHANNEL"), "seq": os.environ.get("EPS_RUN_SEQ"), "node": os.environ.get("EPS_NODE_KEY"), "args": sys.argv[1:]}))',
      '',
    ].join('\n'),
    'scripts/good.py': [
      'import json, os, sys',
      `open(${JSON.stringify(markerFile)}, "w").write("ran")`,
      'print("log-line")',
      'print(json.dumps({"args": sys.argv[1:]}))',
      '',
    ].join('\n'),
    'scripts/bad.py': 'def broken(:\n',
    'scripts/lastline.py': 'print("{\\"first\\":1}")\nprint("not-json")\n',
    'scripts/fail.py': 'import sys\nprint("oops", file=sys.stderr)\nsys.exit(3)\n',
    'scripts/slow.py': 'import time\ntime.sleep(2)\n',
    'scripts/objline.py': 'print("[1, 2]")\n',
  })

  it('test_mode: syntax_check (default) checks without running, skip previews, run executes in test channel', async () => {
    const scripts = assetsService
    const host = await makeHost({ process: realProcess, params: { env: 'prod', x: 5, 'bad-key': 'skip' }, upstream: { A: { id: 1 } } })
    const config = { path: 'scripts/good.py', args: ['--flag', 'v'] }

    const checked = await host.runNode('general.script', config, { assets: scripts })
    expect(checked.status).toBe('success')
    expect(checked.output).toMatchObject({ dryRun: true, test_mode: 'syntax_check', checked: true, syntax_ok: true })
    expect(existsSync(markerFile)).toBe(false)

    const badSyntax = await host.runNode('general.script', { path: 'scripts/bad.py' }, { assets: scripts })
    expect(badSyntax.status).toBe('failed')
    expect(badSyntax.dryRun?.ok).toBe(false)
    expect(badSyntax.error).toContain('语法检查失败')

    const skipped = await host.runNode('general.script', { ...config, test_mode: 'skip' }, { assets: scripts })
    expect(skipped.status).toBe('success')
    expect(skipped.output).toMatchObject({ dryRun: true, test_mode: 'skip', skipped: true })
    expect(existsSync(markerFile)).toBe(false)

    const ran = await host.runNode('general.script', { ...config, test_mode: 'run' }, { assets: scripts })
    expect(ran.status).toBe('success')
    expect(existsSync(markerFile)).toBe(true)
    const output = ran.output as Record<string, any>
    expect(output.returncode).toBe(0)
    expect(output.stderr).toBe('')
    expect(output.stdout).toContain('log-line')
    expect(output.json).toBeNull()
    const ranJson = await host.runNode('general.script', { ...config, test_mode: 'run', parse_stdout_json: true }, { assets: scripts })
    expect((ranJson.output as Record<string, any>).json).toEqual({ args: ['--flag', 'v'] })

    const failedRun = await host.runNode('general.script', { path: 'scripts/fail.py', test_mode: 'run' }, { assets: scripts })
    expect(failedRun.status).toBe('failed')
    expect(failedRun.dryRun?.ok).toBe(false)
    expect(failedRun.error).toContain('3')
    expect(failedRun.error).toContain('oops')
    await host.dispose()
  })

  it('runs the script with args, params env and last-line JSON parsing', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod', x: 5 }, upstream: { A: { id: 1 } } })
    const result = await host.runNode(
      'general.script',
      { path: 'scripts/hello.py', args: ['--flag', 'v'], parse_stdout_json: true, pass_params_env: true, params_env_keys: ['env', 'x', 'A'] },
      { mode: 'real', assets: assetsService },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(Object.keys(output).sort()).toEqual(['json', 'returncode', 'stderr', 'stdout'])
    expect(output.returncode).toBe(0)
    expect(output.stderr).toBe('')
    expect(output.stdout).toContain('log-line')
    expect(output.json).toMatchObject({ env: 'prod', x: '5', job: 'test-job', channel: 'real', seq: '1', node: 'general.script', args: ['--flag', 'v'] })
    expect(JSON.parse(output.json.id)).toEqual({ id: 1 })

    const noParse = await host.runNode('general.script', { path: 'scripts/hello.py' }, { mode: 'real', assets: assetsService })
    expect((noParse.output as Record<string, any>).json).toBeNull()
    const lastLine = await host.runNode('general.script', { path: 'scripts/lastline.py', parse_stdout_json: true }, { mode: 'real', assets: assetsService })
    expect((lastLine.output as Record<string, any>).json).toBeNull()
    const nonDict = await host.runNode('general.script', { path: 'scripts/objline.py', parse_stdout_json: true }, { mode: 'real', assets: assetsService })
    expect((nonDict.output as Record<string, any>).json).toBeNull()

    const noEnv = await host.runNode('general.script', { path: 'scripts/hello.py', pass_params_env: false, parse_stdout_json: true }, { mode: 'real', assets: assetsService })
    const envJson = (noEnv.output as Record<string, any>).json
    // JSON.stringify drops undefined env vars in JS/TS (Python exposes them as null).
    expect(envJson.env).toBeNull()
    expect(envJson.x).toBeNull()
    expect(envJson.job).toBe('test-job')
    await host.dispose()
  })

  it('script env injection is opt-in, allowlisted by params_env_keys, and rejects missing/colliding keys', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod', x: 5, Foo: 'a', foo: 'b' }, upstream: { A: { id: 1 } } })
    const base = { path: 'scripts/hello.py', parse_stdout_json: true }
    const defaultRun = await host.runNode('general.script', base, { mode: 'real', assets: assetsService })
    expect(defaultRun.status).toBe('success')
    const defaultJson = (defaultRun.output as Record<string, any>).json
    expect(defaultJson.env).toBeNull()
    expect(defaultJson.x).toBeNull()
    expect(defaultJson.job).toBe('test-job')
    const allow = await host.runNode('general.script', { ...base, pass_params_env: true, params_env_keys: ['x'] }, { mode: 'real', assets: assetsService })
    expect(allow.status).toBe('success')
    const allowJson = (allow.output as Record<string, any>).json
    expect(allowJson.env).toBeNull()
    expect(allowJson.x).toBe('5')
    const missing = await host.runNode('general.script', { ...base, pass_params_env: true, params_env_keys: ['nope'] }, { mode: 'real', assets: assetsService })
    expect(missing.status).toBe('failed')
    expect(missing.error).toContain('params_env_keys')
    const collision = await host.runNode('general.script', { ...base, pass_params_env: true, params_env_keys: ['Foo', 'foo'] }, { mode: 'real', assets: assetsService })
    expect(collision.status).toBe('failed')
    expect(collision.error).toContain('冲突')
    const invalidKey = await host.runNode('general.script', { ...base, pass_params_env: true, params_env_keys: ['bad-key'] }, { mode: 'real', assets: assetsService })
    expect(invalidKey.status).toBe('failed')
    expect(invalidKey.error).toContain('非法环境变量标识符')
    const invalidEvenOff = await host.runNode('general.script', { ...base, pass_params_env: false, params_env_keys: ['1abc'] }, { mode: 'real', assets: assetsService })
    expect(invalidEvenOff.status).toBe('failed')
    expect(invalidEvenOff.error).toContain('非法环境变量标识符')
    const invalidValidation = await host.validateNode('general.script', { path: 'scripts/hello.py', pass_params_env: true, params_env_keys: ['bad-key', '1abc', 'ok_key'] })
    expect(invalidValidation.some((issue) => issue.field === 'params_env_keys')).toBe(true)
    const nullHost = await makeHost({ process: realProcess, params: { nullable: null } })
    const nullValue = await nullHost.runNode('general.script', { ...base, pass_params_env: true, params_env_keys: ['nullable'] }, { mode: 'real', assets: assetsService })
    expect(nullValue.status).toBe('failed')
    expect(nullValue.error).toContain('null/undefined')
    await nullHost.dispose()
    await host.dispose()
  })

  it('throws on non-zero exit in real mode and on spawn failure/timeout/abort', async () => {
    const host = await makeHost({ process: realProcess })
    const failed = await host.runNode('general.script', { path: 'scripts/fail.py' }, { mode: 'real', assets: assetsService })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('退出码 3')
    expect(failed.error).toContain('oops')

    const timeout = await host.runNode('general.script', { path: 'scripts/slow.py', timeout_seconds: 0.1 }, { mode: 'real', assets: assetsService })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')

    const controller = new AbortController()
    const pending = host.runNode('general.script', { path: 'scripts/slow.py' }, { mode: 'real', assets: assetsService, signal: controller.signal })
    setTimeout(() => controller.abort(), 60)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')

    const missingPython = await host.runNode('general.script', { path: 'scripts/fail.py', runtime: 'definitely-not-a-python-xyz' }, { mode: 'real', assets: assetsService })
    expect(missingPython.status).toBe('failed')
    expect(missingPython.error).toContain('启动失败')
    await host.dispose()
  })
})

describe('general.command', () => {
  const node = process.execPath
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

  it('runs argv commands, reports success/elapsed_ms and keeps non-zero exits as outputs', async () => {
    const host = await makeHost({ process: realProcess })
    const ok = await host.runNode('general.command', { command: [node, '-e', 'console.log("hello"); console.error("warn")'] }, { mode: 'real' })
    expect(ok.status).toBe('success')
    const output = ok.output as Record<string, any>
    expect(Object.keys(output).sort()).toEqual(['elapsed_ms', 'returncode', 'stderr', 'stdout', 'success'])
    expect(output.returncode).toBe(0)
    expect(output.stdout).toBe('hello\n')
    expect(output.stderr).toBe('warn\n')
    expect(output.success).toBe(true)
    expect(typeof output.elapsed_ms).toBe('number')
    expect(output.json).toBeUndefined()

    const nonzero = await host.runNode('general.command', { command: [node, '-e', 'console.error("bad"); process.exit(3)'] }, { mode: 'real' })
    expect(nonzero.status).toBe('success')
    expect(nonzero.output).toMatchObject({ returncode: 3, success: false, stderr: 'bad\n' })
    await host.dispose()
  })

  it('parses command strings with shlex rules in exec mode and shell mode when enabled', async () => {
    const host = await makeHost({ process: realProcess })
    const shlex = await host.runNode('general.command', { command: `${node} -e "console.log('shlex ok')"` }, { mode: 'real' })
    expect(shlex.status).toBe('success')
    expect((shlex.output as Record<string, any>).stdout).toBe('shlex ok\n')
    const shell = await host.runNode('general.command', { command: 'echo shell-ok', shell: true }, { mode: 'real' })
    expect(shell.status).toBe('success')
    expect((shell.output as Record<string, any>).stdout.trim()).toBe('shell-ok')
    const arrayShell = await host.runNode('general.command', { command: [node, '-e', 'console.log("array shell")'], shell: true }, { mode: 'real' })
    expect((arrayShell.output as Record<string, any>).stdout).toBe('array shell\n')
    await host.dispose()
  })

  it('blocks shell metacharacters unless allow_shell_injection is true', async () => {
    const host = await makeHost({ process: realProcess })
    const dangerous = 'echo first; echo second'
    const issues = await host.validateNode('general.command', { command: dangerous, shell: true })
    expect(issues[0]?.message).toContain('危险字符')
    const blocked = await host.runNode('general.command', { command: dangerous, shell: true }, { mode: 'real' })
    expect(blocked.status).toBe('failed')
    expect(blocked.error).toContain('allow_shell_injection')
    // cmd.exe has no `;` command separator; use `&` there to run two commands.
    const allowedCommand = process.platform === 'win32' ? 'echo first&echo second' : dangerous
    const allowed = await host.runNode('general.command', { command: allowedCommand, shell: true, allow_shell_injection: true }, { mode: 'real' })
    expect(allowed.status).toBe('success')
    expect((allowed.output as Record<string, any>).stdout.replace(/\r\n/g, '\n')).toBe('first\nsecond\n')
    // In exec mode the strings ";" "&" are just ordinary arguments and allowed.
    const execMode = await host.runNode('general.command', { command: [node, '-e', 'console.log(process.argv[1])', 'a;b'] }, { mode: 'real' })
    expect((execMode.output as Record<string, any>).stdout).toBe('a;b\n')
    await host.dispose()
  })

  it('test_mode: skip (default) previews without running; run executes and maps non-zero to ok:false', async () => {
    let calls = 0
    const mock = createMockProcessService(() => {
      calls += 1
      return emptyProcessResult({ stdout: 'ok\n', durationMs: 5 })
    })
    const host = await makeHost({ process: mock })
    const preview = await host.runNode('general.command', { command: ['echo', 'hi'], env: { A: '1' } })
    expect(preview.status).toBe('success')
    expect(calls).toBe(0)
    expect(preview.output).toMatchObject({ dryRun: true, test_mode: 'skip', shell: false, command: 'echo', args: ['hi'], cwd: null, envKeys: ['A'] })

    const ran = await host.runNode('general.command', { command: ['echo', 'hi'], test_mode: 'run' })
    expect(ran.status).toBe('success')
    expect(calls).toBe(1)
    expect(ran.output).toMatchObject({ returncode: 0, stdout: 'ok\n', success: true, elapsed_ms: 5 })
    expect(ran.output).not.toHaveProperty('json')

    const failing = createMockProcessService(() => emptyProcessResult({ exitCode: 4, stderr: 'bad', durationMs: 2 }))
    const host2 = await makeHost({ process: failing })
    const failedRun = await host2.runNode('general.command', { command: ['false'], test_mode: 'run' })
    expect(failedRun.status).toBe('failed')
    expect(failedRun.dryRun?.ok).toBe(false)
    expect(failedRun.error).toContain('4')
    await host.dispose()
    await host2.dispose()
  })

  it('parses stdout JSON when enabled and injects env/template values', async () => {
    const host = await makeHost({ process: realProcess, params: { value: 'from-param' } })
    const json = await host.runNode(
      'general.command',
      { command: [node, '-e', 'console.log("noise"); console.log(JSON.stringify({a: 1}))'], parse_stdout_json: true },
      { mode: 'real' },
    )
    expect(json.status).toBe('success')
    expect((json.output as Record<string, any>).json).toEqual({ a: 1 })

    const nonJson = await host.runNode(
      'general.command',
      { command: [node, '-e', 'console.log("not json")'], parse_stdout_json: true },
      { mode: 'real' },
    )
    expect((nonJson.output as Record<string, any>).json).toBeNull()

    const env = await host.runNode(
      'general.command',
      {
        command: [node, '-e', 'console.log(process.env.MY_VAR + "|" + process.env.EPS_JOB_CODE + "|" + process.env.EPS_CHANNEL)'],
        env: { MY_VAR: '${params.value}' },
      },
      { mode: 'real' },
    )
    expect((env.output as Record<string, any>).stdout).toBe('from-param|test-job|real\n')
    await host.dispose()
  })

  it('restricts cwd to the assets root', async () => {
    const assetsService = assets({ 'work/keep.txt': 'x' })
    const workDir = join(assetsService.root, 'work')
    const host = await makeHost({ process: realProcess })
    const inside = await host.runNode(
      'general.command',
      { command: [node, '-e', 'console.log(process.cwd())'], cwd: 'work' },
      { mode: 'real', assets: assetsService },
    )
    expect(inside.status).toBe('success')
    expect((inside.output as Record<string, any>).stdout.trim()).toBe(realpathSync(workDir))

    const absoluteInside = await host.runNode(
      'general.command',
      { command: [node, '-e', 'console.log(process.cwd())'], cwd: workDir },
      { mode: 'real', assets: assetsService },
    )
    expect(absoluteInside.status).toBe('success')

    const traversal = await host.runNode('general.command', { command: ['echo', 'x'], cwd: '../outside' }, { mode: 'real', assets: assetsService })
    expect(traversal.status).toBe('failed')
    expect(traversal.error).toContain('cwd')

    // A real directory outside the assets root on every platform (assets roots themselves live under tmpdir()).
    const outside = await host.runNode('general.command', { command: ['echo', 'x'], cwd: tmpdir() }, { mode: 'real', assets: assetsService })
    expect(outside.status).toBe('failed')
    expect(outside.error).toContain('资产根目录')

    const missing = await host.runNode('general.command', { command: ['echo', 'x'], cwd: 'missing-dir' }, { mode: 'real', assets: assetsService })
    expect(missing.status).toBe('failed')
    expect(missing.error).toContain('cwd')
    await host.dispose()
  })

  it('reports spawn failure, timeout and cancellation as failures', async () => {
    const host = await makeHost({ process: realProcess })
    const spawnFail = await host.runNode('general.command', { command: ['definitely-not-a-command-xyz'] }, { mode: 'real' })
    expect(spawnFail.status).toBe('failed')
    expect(spawnFail.error).toContain('启动失败')

    const timeout = await host.runNode('general.command', { command: [node, '-e', 'setTimeout(() => {}, 5000)'], timeout_seconds: 0.1 }, { mode: 'real' })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')

    const controller = new AbortController()
    const pending = host.runNode('general.command', { command: [node, '-e', 'setTimeout(() => {}, 5000)'] }, { mode: 'real', signal: controller.signal })
    setTimeout(() => controller.abort(), 60)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host.dispose()
  })

  it('validates command shapes, defaults and test_mode', async () => {
    const host = await makeHost()
    expect(await host.validateNode('general.command', { command: 'echo hi' })).toEqual([])
    expect(await host.validateNode('general.command', { command: ['echo', 'hi'] })).toEqual([])
    expect((await host.validateNode('general.command', { command: 'echo "unterminated' }))[0]?.message).toContain('引号')
    const bad = await host.validateNode('general.command', {
      command: [],
      shell: 'yes',
      allow_shell_injection: 'no',
      cwd: '../x',
      env: 'x',
      timeout_seconds: -1,
      parse_stdout_json: 'yes',
      test_mode: 'execute',
    })
    expect(bad.length).toBeGreaterThanOrEqual(7)
    const missing = await host.runNode('general.command', {})
    expect(missing.status).toBe('failed')
    // Default timeout for commands is 600s.
    const mock = createMockProcessService()
    const host2 = await makeHost({ process: mock })
    await host2.runNode('general.command', { command: ['echo', 'x'] }, { mode: 'real' })
    expect(mock.calls[0]!.timeoutMs).toBe(600_000)
    await host.dispose()
    await host2.dispose()
  })
})

describe('general.code JavaScript / TypeScript', () => {
  const markerDir = assets({})
  const jsMarker = join(markerDir.root, 'js-code-marker.txt')
  const tsMarker = join(markerDir.root, 'ts-code-marker.txt')
  const codeAssets = assets({
    'jobs/basic.mjs': [
      'export async function main(params) {',
      '  return { answer: 42, env: params.env, extra: params.extra, sum: (params.items || []).reduce((a, b) => a + b, 0), eps: params._eps }',
      '}',
      'export function zero() {}',
      "export function str() { return 'plain-js' }",
      "export async function asyn() { return { _result: 'async-js' } }",
      'export function arr() { return [1, 2] }',
      'export default { defaultEntry(params) { return { _result: params.fromDefault } } }',
      '',
    ].join('\n'),
    'jobs/default-fn.mjs': ["export default async function (params) { return { _result: 'default-fn-' + params.env } }", ''].join('\n'),
    'jobs/task.mjs': ["export const Task = { async run(params) { return { _result: 'task-' + params.env } } }", ''].join('\n'),
    'jobs/cjs.cjs': ["module.exports = { main: async function (params) { return { _result: 'cjs-' + params.env } } }", ''].join('\n'),
    'jobs/big.mjs': ['export function main() { return { big: 1n } }', ''].join('\n'),
    'jobs/boom.mjs': ["export function main() { throw new Error('js-boom') }", ''].join('\n'),
    'jobs/slow.mjs': ['export function main() { return new Promise((resolve) => setTimeout(() => resolve({}), 2000)) }', ''].join('\n'),
    'jobs/side-effect.mjs': [
      "import { writeFileSync } from 'node:fs'",
      `export function main() { writeFileSync(${JSON.stringify(jsMarker)}, 'ran'); return { _result: 'ran' } }`,
      '',
    ].join('\n'),
    'jobs/types.ts': [
      "enum Mode { Prod = 'prod', Dev = 'dev' }",
      'export async function main(params: { env?: string; extra?: string; items?: number[]; _eps?: Record<string, unknown> }): Promise<Record<string, unknown>> {',
      '  const total: number = (params.items ?? []).reduce((a: number, b: number) => a + b, 0)',
      '  return { enumValue: Mode.Prod, env: params.env, extra: params.extra, total, eps: params._eps }',
      '}',
      'export function scalar(): string { return \'ts-scalar\' }',
      '',
    ].join('\n'),
    'jobs/types-helper.ts': ['export interface Thing { ok: boolean; label?: string }', ''].join('\n'),
    'jobs/type-import.ts': [
      "import type { Thing } from './types-helper.ts'",
      'export function main(params: { env?: string }): { thing: Thing } { return { thing: { ok: true, label: params.env } } }',
      '',
    ].join('\n'),
    'jobs/ts-boom.ts': ["export function main(): never { throw new Error('ts-boom') }", ''].join('\n'),
    'jobs/ts-slow.ts': ['export function main(): Promise<Record<string, unknown>> { return new Promise((resolve) => setTimeout(() => resolve({}), 2000)) }', ''].join('\n'),
    'jobs/ts-side-effect.ts': [
      "import { writeFileSync } from 'node:fs'",
      `export function main(): Record<string, unknown> { writeFileSync(${JSON.stringify(tsMarker)}, 'ran'); return { _result: 'ran' } }`,
      '',
    ].join('\n'),
  })

  it('executes JavaScript ESM modules with params, context and return normalization', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod' }, upstream: { A: { x: 1 } } })
    const result = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.mjs', entry: 'main', language: 'javascript', params: { items: [1, 2, 3], extra: 'x' } },
      { mode: 'real', assets: codeAssets },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(output).toMatchObject({
      answer: 42,
      env: 'prod',
      extra: 'x',
      sum: 6,
      eps: { job_code: 'test-job', run_seq: 1, node_key: 'general.code', attempt: 1, channel: 'real' },
    })
    expect(typeof output.duration_ms).toBe('number')

    // pass_context=false only passes config.params (plus _eps).
    const noContext = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.mjs', entry: 'main', language: 'javascript', pass_context: false, params: { extra: 'only' } },
      { mode: 'real', assets: codeAssets },
    )
    expect(noContext.status).toBe('success')
    expect((noContext.output as Record<string, any>).env).toBeUndefined()
    expect((noContext.output as Record<string, any>).extra).toBe('only')
    expect((noContext.output as Record<string, any>).eps).toMatchObject({ channel: 'real' })

    // Explicit test_mode=execute runs the JS entry with channel=test and no duration_ms.
    const testChannel = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.mjs', entry: 'main', language: 'javascript', params: { items: [4] }, test_mode: 'execute' },
      { assets: codeAssets },
    )
    expect(testChannel.status).toBe('success')
    expect((testChannel.output as Record<string, any>).eps).toMatchObject({ channel: 'test' })
    expect((testChannel.output as Record<string, any>).sum).toBe(4)
    expect(testChannel.output).not.toHaveProperty('duration_ms')
    await host.dispose()
  })

  it('resolves entry names, default export fallbacks, CJS and non-object return values', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod' } })
    const cases: Array<[Record<string, unknown>, unknown]> = [
      [{ module_path: 'jobs/basic.mjs', entry: 'defaultEntry', language: 'javascript', params: { fromDefault: 'dv' } }, { _result: 'dv' }],
      [{ module_path: 'jobs/default-fn.mjs', entry: 'default', language: 'javascript' }, { _result: 'default-fn-prod' }],
      [{ module_path: 'jobs/task.mjs', entry: 'Task.run', language: 'javascript' }, { _result: 'task-prod' }],
      [{ module_path: 'jobs/cjs.cjs', entry: 'main', language: 'javascript' }, { _result: 'cjs-prod' }],
      [{ module_path: 'jobs/basic.mjs', entry: 'zero', language: 'javascript' }, {}],
      [{ module_path: 'jobs/basic.mjs', entry: 'str', language: 'javascript' }, { _result: 'plain-js' }],
      [{ module_path: 'jobs/basic.mjs', entry: 'asyn', language: 'javascript' }, { _result: 'async-js' }],
      [{ module_path: 'jobs/basic.mjs', entry: 'arr', language: 'javascript' }, { _result: [1, 2] }],
    ]
    for (const [config, expected] of cases) {
      const result = await host.runNode('general.code', { ...config, test_mode: 'execute' }, { assets: codeAssets })
      expect(result.status, JSON.stringify(config)).toBe('success')
      expect(result.output, JSON.stringify(config)).toEqual(expected)
    }
    await host.dispose()
  })

  it('check mode imports and verifies the entry without calling it; skip previews; execute runs the side effect', async () => {
    const host = await makeHost({ process: realProcess })
    const config = { module_path: 'jobs/side-effect.mjs', entry: 'main', language: 'javascript' }
    const checked = await host.runNode('general.code', { ...config, test_mode: 'check' }, { assets: codeAssets })
    expect(checked.status).toBe('success')
    expect(checked.output).toEqual({ checked: true, module_path: 'jobs/side-effect.mjs', entry: 'main' })
    expect(existsSync(jsMarker)).toBe(false)

    const badEntry = await host.runNode('general.code', { ...config, entry: 'nope', test_mode: 'check' }, { assets: codeAssets })
    expect(badEntry.status).toBe('failed')
    expect(badEntry.dryRun?.ok).toBe(false)
    expect(badEntry.error).toContain('JavaScript')
    expect(badEntry.error).toContain('无法解析入口')
    expect(badEntry.error).toContain('nope')

    const skipped = await host.runNode('general.code', { ...config, test_mode: 'skip' }, { assets: codeAssets })
    expect(skipped.status).toBe('success')
    expect(skipped.output).toMatchObject({
      dryRun: true,
      skipped: true,
      test_mode: 'skip',
      language: 'javascript',
      runtime: process.execPath,
      module_path: 'jobs/side-effect.mjs',
      entry: 'main',
      pass_context: true,
    })
    expect(existsSync(jsMarker)).toBe(false)

    const defaultSkipped = await host.runNode('general.code', config, { assets: codeAssets })
    expect(defaultSkipped.output).toMatchObject({ dryRun: true, skipped: true, test_mode: 'skip' })
    const ran = await host.runNode('general.code', { ...config, test_mode: 'execute' }, { assets: codeAssets })
    expect(ran.status).toBe('success')
    expect(ran.output).toEqual({ _result: 'ran' })
    expect(existsSync(jsMarker)).toBe(true)
    await host.dispose()
  })

  it('reports JavaScript failures, JSON serialization errors, timeouts, aborts and runtime overrides', async () => {
    const host = await makeHost({ process: realProcess })
    const boom = await host.runNode('general.code', { module_path: 'jobs/boom.mjs', entry: 'main', language: 'javascript' }, { mode: 'real', assets: codeAssets })
    expect(boom.status).toBe('failed')
    expect(boom.error).toContain('JavaScript')
    expect(boom.error).toContain('退出码 1')
    expect(boom.error).toContain('js-boom')

    const big = await host.runNode('general.code', { module_path: 'jobs/big.mjs', entry: 'main', language: 'javascript' }, { mode: 'real', assets: codeAssets })
    expect(big.status).toBe('failed')
    expect(big.error).toContain('JavaScript')
    expect(big.error).toContain('无法序列化为 JSON')

    const badRuntime = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.mjs', entry: 'main', language: 'javascript', runtime: 'definitely-not-a-node-runtime-xyz' },
      { mode: 'real', assets: codeAssets },
    )
    expect(badRuntime.status).toBe('failed')
    expect(badRuntime.error).toContain('运行环境启动失败')
    expect(badRuntime.error).toContain('JavaScript')

    const customRuntime = await host.runNode(
      'general.code',
      { module_path: 'jobs/basic.mjs', entry: 'main', language: 'javascript', runtime: process.execPath },
      { mode: 'real', assets: codeAssets },
    )
    expect(customRuntime.status).toBe('success')

    const timeout = await host.runNode(
      'general.code',
      { module_path: 'jobs/slow.mjs', entry: 'main', language: 'javascript', timeout_seconds: 0.1 },
      { mode: 'real', assets: codeAssets },
    )
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')
    expect(timeout.error).toContain('JavaScript')

    const controller = new AbortController()
    const pending = host.runNode('general.code', { module_path: 'jobs/slow.mjs', entry: 'main', language: 'javascript' }, { mode: 'real', assets: codeAssets, signal: controller.signal })
    setTimeout(() => controller.abort(), 70)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host.dispose()
  })

  it('executes TypeScript modules via Node transform-types (types, enums, import type) and normalizes results', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod' }, upstream: { A: { x: 1 } } })
    const typed = await host.runNode(
      'general.code',
      { module_path: 'jobs/types.ts', entry: 'main', language: 'typescript', params: { items: [1, 2, 3], extra: 'x' } },
      { mode: 'real', assets: codeAssets },
    )
    expect(typed.status).toBe('success')
    const output = typed.output as Record<string, any>
    expect(output).toMatchObject({
      enumValue: 'prod',
      env: 'prod',
      extra: 'x',
      total: 6,
      eps: { job_code: 'test-job', channel: 'real', node_key: 'general.code', attempt: 1 },
    })
    expect(typeof output.duration_ms).toBe('number')

    const scalar = await host.runNode('general.code', { module_path: 'jobs/types.ts', entry: 'scalar', language: 'typescript', test_mode: 'execute' }, { assets: codeAssets })
    expect(scalar.status).toBe('success')
    expect(scalar.output).toEqual({ _result: 'ts-scalar' })

    const typeImport = await host.runNode('general.code', { module_path: 'jobs/type-import.ts', entry: 'main', language: 'typescript', test_mode: 'execute' }, { assets: codeAssets })
    expect(typeImport.status).toBe('success')
    expect(typeImport.output).toEqual({ thing: { ok: true, label: 'prod' } })

    const tsSkip = await host.runNode(
      'general.code',
      { module_path: 'jobs/types.ts', entry: 'main', language: 'typescript', test_mode: 'skip' },
      { assets: codeAssets },
    )
    expect(tsSkip.output).toMatchObject({ dryRun: true, skipped: true, test_mode: 'skip', language: 'typescript', runtime: process.execPath, module_path: 'jobs/types.ts', entry: 'main' })
    await host.dispose()
  })

  it('TypeScript check mode does not call the entry; failures/timeouts/runtime overrides are reported in TypeScript terms', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod' } })
    const config = { module_path: 'jobs/ts-side-effect.ts', entry: 'main', language: 'typescript' }
    const checked = await host.runNode('general.code', { ...config, test_mode: 'check' }, { assets: codeAssets })
    expect(checked.status).toBe('success')
    expect(checked.output).toEqual({ checked: true, module_path: 'jobs/ts-side-effect.ts', entry: 'main' })
    expect(existsSync(tsMarker)).toBe(false)

    const badEntry = await host.runNode('general.code', { ...config, entry: 'nope', test_mode: 'check' }, { assets: codeAssets })
    expect(badEntry.status).toBe('failed')
    expect(badEntry.error).toContain('TypeScript')
    expect(badEntry.error).toContain('无法解析入口')

    const ran = await host.runNode('general.code', config, { mode: 'real', assets: codeAssets })
    expect(ran.status).toBe('success')
    expect(ran.output).toMatchObject({ _result: 'ran' })
    expect(existsSync(tsMarker)).toBe(true)

    const boom = await host.runNode('general.code', { module_path: 'jobs/ts-boom.ts', entry: 'main', language: 'typescript' }, { mode: 'real', assets: codeAssets })
    expect(boom.status).toBe('failed')
    expect(boom.error).toContain('TypeScript')
    expect(boom.error).toContain('ts-boom')
    expect(boom.error).toContain('退出码 1')

    const badRuntime = await host.runNode(
      'general.code',
      { module_path: 'jobs/types.ts', entry: 'main', language: 'typescript', runtime: 'definitely-not-a-node-runtime-xyz' },
      { mode: 'real', assets: codeAssets },
    )
    expect(badRuntime.status).toBe('failed')
    expect(badRuntime.error).toContain('TypeScript')
    expect(badRuntime.error).toContain('运行环境启动失败')

    const customRuntime = await host.runNode(
      'general.code',
      { module_path: 'jobs/types.ts', entry: 'main', language: 'typescript', runtime: process.execPath },
      { mode: 'real', assets: codeAssets },
    )
    expect(customRuntime.status).toBe('success')

    const timeout = await host.runNode(
      'general.code',
      { module_path: 'jobs/ts-slow.ts', entry: 'main', language: 'typescript', timeout_seconds: 0.1 },
      { mode: 'real', assets: codeAssets },
    )
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')
    expect(timeout.error).toContain('TypeScript')

    const controller = new AbortController()
    const pending = host.runNode('general.code', { module_path: 'jobs/ts-slow.ts', entry: 'main', language: 'typescript' }, { mode: 'real', assets: codeAssets, signal: controller.signal })
    setTimeout(() => controller.abort(), 80)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host.dispose()
  })

  it('validates language, extension matching and runtime for code configs', async () => {
    const host = await makeHost()
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'main' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'main', language: 'python' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.js', entry: 'main', language: 'javascript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.mjs', entry: 'main', language: 'javascript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.cjs', entry: 'main', language: 'javascript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.ts', entry: 'main', language: 'typescript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.mts', entry: 'main', language: 'typescript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.cts', entry: 'main', language: 'typescript' })).toEqual([])
    expect(await host.validateNode('general.code', { module_path: 'jobs/a.mjs', entry: 'Task.run', language: 'javascript', runtime: process.execPath })).toEqual([])
    for (const [modulePath, language] of [
      ['jobs/a.js', 'python'],
      ['jobs/a.ts', 'javascript'],
      ['jobs/a.py', 'typescript'],
      ['jobs/a.txt', 'javascript'],
    ] as const) {
      const issues = await host.validateNode('general.code', { module_path: modulePath, entry: 'main', language })
      expect(issues.length, `${modulePath} as ${language}`).toBeGreaterThan(0)
      expect(issues[0]?.message).toContain('扩展名')
    }
    const badLanguage = await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'main', language: 'ruby' as any })
    expect(badLanguage.some((item) => item.field === 'language')).toBe(true)
    const badRuntime = await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'main', runtime: 5 as any })
    expect(badRuntime.some((item) => item.field === 'runtime')).toBe(true)
    const badEntry = await host.validateNode('general.code', { module_path: 'jobs/a.py', entry: 'bad entry' })
    expect(badEntry.some((item) => item.field === 'entry')).toBe(true)
    const schema = await host.runNode('general.code', { module_path: 'jobs/a.js', entry: 'main', language: 'ruby' })
    expect(schema.status).toBe('failed')
    await host.dispose()
  })
})

describe('general.script JavaScript / TypeScript', () => {
  const markerDir = assets({})
  const jsMarker = join(markerDir.root, 'js-script-marker.txt')
  const tsMarker = join(markerDir.root, 'ts-script-marker.txt')
  const scriptAssets = assets({
    'scripts/hello.mjs': [
      "console.log('log-line')",
      'console.log(JSON.stringify({ env: process.env.EPS_PARAM_ENV, x: process.env.EPS_PARAM_X, id: process.env.EPS_PARAM_A, job: process.env.EPS_JOB_CODE, channel: process.env.EPS_CHANNEL, seq: process.env.EPS_RUN_SEQ, node: process.env.EPS_NODE_KEY, args: process.argv.slice(2) }))',
      '',
    ].join('\n'),
    'scripts/hello.cjs': ["console.log(JSON.stringify({ cjs: true, args: process.argv.slice(2) }))", ''].join('\n'),
    'scripts/hello.ts': [
      "enum Channel { Real = 'real' }",
      'const args: string[] = process.argv.slice(2)',
      "console.log('ts-log-line')",
      'console.log(JSON.stringify({ env: process.env.EPS_PARAM_ENV, x: process.env.EPS_PARAM_X, job: process.env.EPS_JOB_CODE, channel: process.env.EPS_CHANNEL, seq: process.env.EPS_RUN_SEQ, enumValue: Channel.Real, args }))',
      '',
    ].join('\n'),
    'scripts/fail.mjs': ["console.error('js-oops'); process.exit(3)", ''].join('\n'),
    'scripts/fail.ts': ["const code: number = 3; console.error('ts-oops'); process.exit(code)", ''].join('\n'),
    'scripts/slow.mjs': ["setTimeout(() => console.log('done'), 2000)", ''].join('\n'),
    'scripts/slow.ts': ['const wait = (): void => { setTimeout(() => {}, 2000) }; wait()', ''].join('\n'),
    'scripts/side-effect.mjs': [`import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(jsMarker)}, 'ran')\nconsole.log('js-executed')\n`, ''].join('\n'),
    'scripts/side-effect.ts': [`import { writeFileSync } from 'node:fs'\nconst marker: string = ${JSON.stringify(tsMarker)}\nwriteFileSync(marker, 'ran')\nconsole.log('ts-executed')\n`, ''].join('\n'),
    'scripts/bad.mjs': ['export function broken( {', ''].join('\n'),
    'scripts/bad.ts': ['const broken: number = ;', ''].join('\n'),
  })

  it('runs JavaScript scripts with args, params env and last-line JSON parsing', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod', x: 5 }, upstream: { A: { id: 1 } } })
    const result = await host.runNode(
      'general.script',
      { path: 'scripts/hello.mjs', language: 'javascript', args: ['--flag', 'v'], parse_stdout_json: true, pass_params_env: true, params_env_keys: ['env', 'x', 'A'] },
      { mode: 'real', assets: scriptAssets },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(Object.keys(output).sort()).toEqual(['json', 'returncode', 'stderr', 'stdout'])
    expect(output.returncode).toBe(0)
    expect(output.stderr).toBe('')
    expect(output.stdout).toContain('log-line')
    expect(output.json).toMatchObject({ env: 'prod', x: '5', job: 'test-job', channel: 'real', seq: '1', node: 'general.script', args: ['--flag', 'v'] })
    expect(JSON.parse(output.json.id)).toEqual({ id: 1 })

    const noParse = await host.runNode('general.script', { path: 'scripts/hello.mjs', language: 'javascript' }, { mode: 'real', assets: scriptAssets })
    expect((noParse.output as Record<string, any>).json).toBeNull()

    const cjs = await host.runNode('general.script', { path: 'scripts/hello.cjs', language: 'javascript', args: ['a'], parse_stdout_json: true }, { mode: 'real', assets: scriptAssets })
    expect(cjs.status).toBe('success')
    expect((cjs.output as Record<string, any>).json).toEqual({ cjs: true, args: ['a'] })

    const noEnv = await host.runNode('general.script', { path: 'scripts/hello.mjs', language: 'javascript', pass_params_env: false, parse_stdout_json: true }, { mode: 'real', assets: scriptAssets })
    const envJson = (noEnv.output as Record<string, any>).json
    // JSON.stringify drops undefined env vars in JS/TS (Python exposes them as null).
    expect(envJson.env).toBeUndefined()
    expect(envJson.x).toBeUndefined()
    expect(envJson.job).toBe('test-job')
    await host.dispose()
  })

  it('JavaScript syntax_check does not execute user code; skip previews; test run maps non-zero to ok:false', async () => {
    const host = await makeHost({ process: realProcess })
    const config = { path: 'scripts/side-effect.mjs', language: 'javascript', args: ['--flag', 'v'] }
    const checked = await host.runNode('general.script', config, { assets: scriptAssets })
    expect(checked.status).toBe('success')
    expect(checked.output).toMatchObject({ dryRun: true, test_mode: 'syntax_check', language: 'javascript', runtime: process.execPath, path: 'scripts/side-effect.mjs', checked: true, syntax_ok: true })
    expect(existsSync(jsMarker)).toBe(false)

    const badSyntax = await host.runNode('general.script', { path: 'scripts/bad.mjs', language: 'javascript' }, { assets: scriptAssets })
    expect(badSyntax.status).toBe('failed')
    expect(badSyntax.dryRun?.ok).toBe(false)
    expect(badSyntax.error).toContain('JavaScript')
    expect(badSyntax.error).toContain('语法检查失败')

    const skipped = await host.runNode('general.script', { ...config, test_mode: 'skip' }, { assets: scriptAssets })
    expect(skipped.status).toBe('success')
    expect(skipped.output).toMatchObject({ dryRun: true, test_mode: 'skip', language: 'javascript', runtime: process.execPath, path: 'scripts/side-effect.mjs', skipped: true })
    expect(existsSync(jsMarker)).toBe(false)

    const ran = await host.runNode('general.script', { ...config, test_mode: 'run' }, { assets: scriptAssets })
    expect(ran.status).toBe('success')
    expect(existsSync(jsMarker)).toBe(true)
    expect((ran.output as Record<string, any>).returncode).toBe(0)
    expect((ran.output as Record<string, any>).stdout).toContain('js-executed')

    const failedRun = await host.runNode('general.script', { path: 'scripts/fail.mjs', language: 'javascript', test_mode: 'run' }, { assets: scriptAssets })
    expect(failedRun.status).toBe('failed')
    expect(failedRun.dryRun?.ok).toBe(false)
    expect(failedRun.error).toContain('JavaScript')
    expect(failedRun.error).toContain('退出码 3')
    expect(failedRun.error).toContain('js-oops')
    await host.dispose()
  })

  it('JavaScript real non-zero exits throw; timeout/abort/runtime errors are JavaScript-specific', async () => {
    const host = await makeHost({ process: realProcess })
    const failed = await host.runNode('general.script', { path: 'scripts/fail.mjs', language: 'javascript' }, { mode: 'real', assets: scriptAssets })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('JavaScript')
    expect(failed.error).toContain('退出码 3')
    expect(failed.error).toContain('js-oops')

    const customRuntime = await host.runNode('general.script', { path: 'scripts/hello.mjs', language: 'javascript', runtime: process.execPath, parse_stdout_json: true }, { mode: 'real', assets: scriptAssets })
    expect(customRuntime.status).toBe('success')
    expect((customRuntime.output as Record<string, any>).json).toMatchObject({ job: 'test-job' })

    const badRuntime = await host.runNode('general.script', { path: 'scripts/hello.mjs', language: 'javascript', runtime: 'definitely-not-a-node-runtime-xyz' }, { mode: 'real', assets: scriptAssets })
    expect(badRuntime.status).toBe('failed')
    expect(badRuntime.error).toContain('JavaScript')
    expect(badRuntime.error).toContain('运行环境启动失败')

    const timeout = await host.runNode('general.script', { path: 'scripts/slow.mjs', language: 'javascript', timeout_seconds: 0.1 }, { mode: 'real', assets: scriptAssets })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('JavaScript')
    expect(timeout.error).toContain('超时')

    const controller = new AbortController()
    const pending = host.runNode('general.script', { path: 'scripts/slow.mjs', language: 'javascript' }, { mode: 'real', assets: scriptAssets, signal: controller.signal })
    setTimeout(() => controller.abort(), 70)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host.dispose()
  })

  it('runs TypeScript scripts (types + enum) with args/env/JSON parsing and handles failures', async () => {
    const host = await makeHost({ process: realProcess, params: { env: 'prod', x: 5 }, upstream: { A: { id: 1 } } })
    const result = await host.runNode(
      'general.script',
      { path: 'scripts/hello.ts', language: 'typescript', args: ['--flag', 'v'], parse_stdout_json: true, pass_params_env: true, params_env_keys: ['env', 'x', 'A'] },
      { mode: 'real', assets: scriptAssets },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(output.returncode).toBe(0)
    const stderr = String(output.stderr).replace(
      /^\(node:\d+\) ExperimentalWarning: Transform Types is an experimental feature and might change at any time\r?\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/,
      '',
    )
    expect(stderr).toBe('')
    expect(output.stdout).toContain('ts-log-line')
    expect(output.json).toMatchObject({ env: 'prod', x: '5', job: 'test-job', channel: 'real', seq: '1', enumValue: 'real', args: ['--flag', 'v'] })

    const noEnv = await host.runNode('general.script', { path: 'scripts/hello.ts', language: 'typescript', pass_params_env: false, parse_stdout_json: true }, { mode: 'real', assets: scriptAssets })
    expect((noEnv.output as Record<string, any>).json.env).toBeUndefined()

    const customRuntime = await host.runNode('general.script', { path: 'scripts/hello.ts', language: 'typescript', runtime: process.execPath, parse_stdout_json: true }, { mode: 'real', assets: scriptAssets })
    expect(customRuntime.status).toBe('success')
    expect((customRuntime.output as Record<string, any>).json.channel).toBe('real')

    const failed = await host.runNode('general.script', { path: 'scripts/fail.ts', language: 'typescript' }, { mode: 'real', assets: scriptAssets })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('TypeScript')
    expect(failed.error).toContain('退出码 3')
    expect(failed.error).toContain('ts-oops')

    const badRuntime = await host.runNode('general.script', { path: 'scripts/hello.ts', language: 'typescript', runtime: 'definitely-not-a-node-runtime-xyz' }, { mode: 'real', assets: scriptAssets })
    expect(badRuntime.status).toBe('failed')
    expect(badRuntime.error).toContain('TypeScript')
    expect(badRuntime.error).toContain('运行环境启动失败')

    const timeout = await host.runNode('general.script', { path: 'scripts/slow.ts', language: 'typescript', timeout_seconds: 0.1 }, { mode: 'real', assets: scriptAssets })
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('TypeScript')
    expect(timeout.error).toContain('超时')

    const controller = new AbortController()
    const pending = host.runNode('general.script', { path: 'scripts/slow.ts', language: 'typescript' }, { mode: 'real', assets: scriptAssets, signal: controller.signal })
    setTimeout(() => controller.abort(), 80)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    await host.dispose()
  })

  it('TypeScript syntax_check transforms types without executing; test run and skip semantics match Python', async () => {
    const host = await makeHost({ process: realProcess })
    const config = { path: 'scripts/side-effect.ts', language: 'typescript' }
    const checked = await host.runNode('general.script', config, { assets: scriptAssets })
    expect(checked.status).toBe('success')
    expect(checked.output).toMatchObject({ dryRun: true, test_mode: 'syntax_check', language: 'typescript', runtime: process.execPath, path: 'scripts/side-effect.ts', checked: true, syntax_ok: true })
    expect(existsSync(tsMarker)).toBe(false)

    const badSyntax = await host.runNode('general.script', { path: 'scripts/bad.ts', language: 'typescript' }, { assets: scriptAssets })
    expect(badSyntax.status).toBe('failed')
    expect(badSyntax.dryRun?.ok).toBe(false)
    expect(badSyntax.error).toContain('TypeScript')
    expect(badSyntax.error).toContain('语法检查失败')

    const skipped = await host.runNode('general.script', { ...config, test_mode: 'skip' }, { assets: scriptAssets })
    expect(skipped.status).toBe('success')
    expect(skipped.output).toMatchObject({ dryRun: true, test_mode: 'skip', language: 'typescript', runtime: process.execPath, path: 'scripts/side-effect.ts', skipped: true })
    expect(existsSync(tsMarker)).toBe(false)

    const ran = await host.runNode('general.script', { ...config, test_mode: 'run' }, { assets: scriptAssets })
    expect(ran.status).toBe('success')
    expect(existsSync(tsMarker)).toBe(true)
    expect((ran.output as Record<string, any>).returncode).toBe(0)
    expect((ran.output as Record<string, any>).stdout).toContain('ts-executed')

    const failedRun = await host.runNode('general.script', { path: 'scripts/fail.ts', language: 'typescript', test_mode: 'run' }, { assets: scriptAssets })
    expect(failedRun.status).toBe('failed')
    expect(failedRun.dryRun?.ok).toBe(false)
    expect(failedRun.error).toContain('TypeScript')
    expect(failedRun.error).toContain('退出码 3')
    expect(failedRun.error).toContain('ts-oops')

    // Syntax-check accepts valid TypeScript with enums/types (hello.ts).
    const enumCheck = await host.runNode('general.script', { path: 'scripts/hello.ts', language: 'typescript' }, { assets: scriptAssets })
    expect(enumCheck.status).toBe('success')
    expect(enumCheck.output).toMatchObject({ checked: true, syntax_ok: true, language: 'typescript' })
    await host.dispose()
  })

  it('validates JS/TS script extensions, language and rejects the removed python field', async () => {
    const host = await makeHost()
    for (const [path, language] of [
      ['scripts/a.txt', 'javascript'],
      ['scripts/a.py', 'javascript'],
      ['scripts/a.js', 'typescript'],
      ['scripts/a.ts', 'python'],
    ] as const) {
      const issues = await host.validateNode('general.script', { path, language })
      expect(issues.length, `${path} as ${language}`).toBeGreaterThan(0)
      expect(issues[0]?.message).toContain('扩展名')
    }
    const legacyPython = await host.runNode('general.script', { path: 'scripts/a.py', language: 'python', python: 'my-python' })
    expect(legacyPython.status).toBe('failed')
    expect(legacyPython.error).toContain('not an allowed property')
    const legacyCodePython = await host.runNode('general.code', { module_path: 'jobs/a.py', entry: 'main', python: 'my-python' })
    expect(legacyCodePython.status).toBe('failed')
    expect(legacyCodePython.error).toContain('not an allowed property')
    await host.dispose()
  })
})

describe.skipIf(!hasPython)('general.code Python source freshness (no bytecode cache)', () => {
  it('reloads edited source immediately (same-second, same-length) and never writes __pycache__/.pyc into assets', async () => {
    const modulePath = 'jobs/online.py'
    const v1 = 'def run(params):\n    return {"v": 1}\n'
    const v2 = 'def run(params):\n    return {"v": 2}\n'
    expect(Buffer.byteLength(v1)).toBe(Buffer.byteLength(v2))
    const assetsService = assets({ [modulePath]: v1 })
    const abs = join(assetsService.root, modulePath)
    const host = await makeHost({ process: realProcess })
    try {
      const first = await host.runNode('general.code', { module_path: modulePath, entry: 'run' }, { mode: 'real', assets: assetsService })
      expect(first.status).toBe('success')
      expect(first.output).toMatchObject({ v: 1 })
      // Keep the mtime and byte length identical: a stale .pyc would win under the old importlib loader.
      const original = statSync(abs)
      writeFileSync(abs, v2)
      utimesSync(abs, original.atime, original.mtime)
      const second = await host.runNode('general.code', { module_path: modulePath, entry: 'run' }, { mode: 'real', assets: assetsService })
      expect(second.status).toBe('success')
      expect(second.output).toMatchObject({ v: 2 })

      // check mode also reloads from source and confirms the entry is callable.
      const checked = await host.runNode('general.code', { module_path: modulePath, entry: 'run', test_mode: 'check' }, { assets: assetsService })
      expect(checked.status).toBe('success')
      expect(checked.output).toEqual({ checked: true, module_path: modulePath, entry: 'run' })

      // No __pycache__ directory or .pyc files anywhere under the assets root.
      const entries = readdirSync(assetsService.root, { recursive: true }).map(String)
      expect(entries.filter((entry) => entry.includes('__pycache__') || entry.endsWith('.pyc'))).toEqual([])
      expect(existsSync(join(assetsService.root, '__pycache__'))).toBe(false)
    } finally {
      await host.dispose()
    }
  })

  it('keeps module __file__/__name__/sys.modules and sibling imports working without writing bytecode caches', async () => {
    const assetsService = assets({
      'jobs/helper.py': 'MAGIC = "from-helper"\n',
      'jobs/meta.py': [
        'import os, sys',
        'import helper',
        'def run(params):',
        '    return {"file": os.path.basename(__file__), "name": __name__, "helper": helper.MAGIC, "inModules": "eps_user_module" in sys.modules}',
        '',
      ].join('\n'),
    })
    const host = await makeHost({ process: realProcess })
    try {
      const result = await host.runNode('general.code', { module_path: 'jobs/meta.py', entry: 'run' }, { mode: 'real', assets: assetsService })
      expect(result.status).toBe('success')
      expect(result.output).toMatchObject({ file: 'meta.py', name: 'eps_user_module', helper: 'from-helper', inModules: true })
      const entries = readdirSync(assetsService.root, { recursive: true }).map(String)
      expect(entries.filter((entry) => entry.includes('__pycache__') || entry.endsWith('.pyc'))).toEqual([])
    } finally {
      await host.dispose()
    }
  })
})

describe.skipIf(!hasPython)('Python nodes ignore pre-existing stale __pycache__ in assets', () => {
  function plantStalePyc(helperAbs: string, py: string): void {
    const compiled = spawnSync(py, ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], doraise=True)', helperAbs], { encoding: 'utf8' })
    expect(compiled.status, compiled.stderr ?? '').toBe(0)
  }

  it('general.code sibling imports read the fresh source instead of a stale legacy .pyc and leave assets untouched', async () => {
    const oldHelper = 'VALUE = "OLD"\n'
    const newHelper = 'VALUE = "NEW"\n'
    expect(Buffer.byteLength(oldHelper)).toBe(Buffer.byteLength(newHelper))
    const assetsService = assets({
      'jobs/helper.py': oldHelper,
      'jobs/uses_helper.py': 'import helper\ndef run(params):\n    return {"value": helper.VALUE}\n',
    })
    const helperAbs = join(assetsService.root, 'jobs/helper.py')
    const py = process.platform === 'win32' ? 'python' : 'python3'
    plantStalePyc(helperAbs, py)
    const original = statSync(helperAbs)
    writeFileSync(helperAbs, newHelper)
    utimesSync(helperAbs, original.atime, original.mtime)
    // Confirm the stale legacy bytecode cache exists before the run.
    expect(readdirSync(join(assetsService.root, 'jobs', '__pycache__')).some((name) => name.endsWith('.pyc'))).toBe(true)
    const snapshot = readdirSync(assetsService.root, { recursive: true }).map(String).sort()

    const host = await makeHost({ process: realProcess })
    try {
      const result = await host.runNode('general.code', { module_path: 'jobs/uses_helper.py', entry: 'run' }, { mode: 'real', assets: assetsService })
      expect(result.status).toBe('success')
      expect(result.output).toMatchObject({ value: 'NEW' })
      // Nothing new (no extra pycache files or directories) was written under assets.
      expect(readdirSync(assetsService.root, { recursive: true }).map(String).sort()).toEqual(snapshot)
    } finally {
      await host.dispose()
    }
  })

  it('general.script Python sibling imports ignore stale legacy .pyc and do not modify assets', async () => {
    const oldHelper = 'VALUE = "OLD"\n'
    const newHelper = 'VALUE = "NEW"\n'
    expect(Buffer.byteLength(oldHelper)).toBe(Buffer.byteLength(newHelper))
    const assetsService = assets({
      'scripts/helper.py': oldHelper,
      'scripts/use_helper.py': ['import helper', 'print("{\\"value\\": \\"" + helper.VALUE + "\\"}")', ''].join('\n'),
    })
    const helperAbs = join(assetsService.root, 'scripts/helper.py')
    const py = process.platform === 'win32' ? 'python' : 'python3'
    plantStalePyc(helperAbs, py)
    const original = statSync(helperAbs)
    writeFileSync(helperAbs, newHelper)
    utimesSync(helperAbs, original.atime, original.mtime)
    const snapshot = readdirSync(assetsService.root, { recursive: true }).map(String).sort()

    const host = await makeHost({ process: realProcess })
    try {
      const result = await host.runNode(
        'general.script',
        { path: 'scripts/use_helper.py', language: 'python', parse_stdout_json: true },
        { mode: 'real', assets: assetsService },
      )
      expect(result.status).toBe('success')
      expect((result.output as Record<string, any>).returncode).toBe(0)
      expect((result.output as Record<string, any>).json).toEqual({ value: 'NEW' })
      expect(readdirSync(assetsService.root, { recursive: true }).map(String).sort()).toEqual(snapshot)
    } finally {
      await host.dispose()
    }
  })
})
