import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import {
  allowedExtensionsText,
  buildLanguageSchemaProperties,
  extensionAllowed,
  languageLabel,
  resolveLanguage,
  resolveRuntime,
  type Language,
} from './languages.js'
import {
  errorMessage,
  isPlainObject,
  isSafeResourcePath,
  resolveConfiguredFile,
  resourceExtensionPath,
  secondsToTimeoutMs,
  truncate,
} from './util.js'

export type CodeTestMode = 'execute' | 'check' | 'skip'
const CODE_TEST_MODES: CodeTestMode[] = ['execute', 'check', 'skip']
const ENTRY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/

export interface CodeConfig {
  language?: Language
  runtime?: string
  module_path: string
  entry: string
  params?: Record<string, unknown>
  output_keys?: string[]
  pass_context?: boolean
  timeout_seconds?: number
  test_mode?: CodeTestMode
}

export interface CodeOutput {
  [key: string]: unknown
}

/**
 * Python launcher that loads the operator-provided module directly from its
 * source (compile + exec, no bytecode cache), calls `entry` (zero-arg, single
 * `params` positional, or `**params`), normalizes the return value and writes
 * the JSON result to a dedicated file so user prints on stdout never corrupt
 * the protocol. Reading/compiling the source on every run ensures an edited
 * asset takes effect immediately even when mtime (second granularity) and
 * file size are unchanged, and keeps `__pycache__`/`.pyc` out of the assets
 * directory.
 */
const PYTHON_LAUNCHER = [
  'import asyncio, importlib.machinery, inspect, json, os, sys, traceback, types',
  '',
  'def fail(message):',
  '    sys.stderr.write(str(message) + "\\n")',
  '    sys.exit(1)',
  '',
  'def main():',
  '    spec = json.loads(os.environ.get("EPS_CODE_SPEC", "{}"))',
  '    mode = spec.get("mode", "execute")',
  '    module_path = spec["module_path"]',
  '    entry = spec["entry"]',
  '    params = spec.get("params", {})',
  '    if spec.get("pycache_prefix"):',
  '        sys.pycache_prefix = spec["pycache_prefix"]',
  '    sys.path.insert(0, os.path.dirname(os.path.abspath(module_path)))',
  '    sys.dont_write_bytecode = True',
  '    try:',
  '        with open(module_path, "rb") as handle:',
  '            source = handle.read()',
  '        code = compile(source, module_path, "exec")',
  '        module = types.ModuleType("eps_user_module")',
  '        module.__file__ = module_path',
  '        module.__package__ = ""',
  '        module.__spec__ = importlib.machinery.ModuleSpec("eps_user_module", loader=None, origin=module_path)',
  '        sys.modules["eps_user_module"] = module',
  '        exec(code, module.__dict__)',
  '        target = module',
  '        for part in entry.split("."):',
  '            target = getattr(target, part)',
  '        if not callable(target):',
  '            fail("entry is not callable: " + entry)',
  '        if mode == "check":',
  '            output = {"checked": True, "module_path": module_path, "entry": entry}',
  '        else:',
  '            sig = inspect.signature(target)',
  '            positional = [p for p in sig.parameters.values() if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]',
  '            has_varargs = any(p.kind == p.VAR_POSITIONAL for p in sig.parameters.values())',
  '            has_varkw = any(p.kind == p.VAR_KEYWORD for p in sig.parameters.values())',
  '            if len(positional) == 0 and has_varkw and not has_varargs and isinstance(params, dict):',
  '                result = target(**params)',
  '            elif len(positional) == 0 and not has_varargs:',
  '                result = target()',
  '            else:',
  '                result = target(params)',
  '            if inspect.isawaitable(result):',
  '                result = asyncio.run(result)',
  '            if result is None:',
  '                output = {}',
  '            elif isinstance(result, dict):',
  '                output = result',
  '            else:',
  '                output = {"_result": result}',
  '    except SystemExit:',
  '        raise',
  '    except Exception:',
  '        traceback.print_exc()',
  '        sys.exit(1)',
  '    with open(spec["result_file"], "w", encoding="utf-8") as handle:',
  '        json.dump({"ok": True, "output": output}, handle, ensure_ascii=False, default=str)',
  '',
  'if __name__ == "__main__":',
  '    main()',
  '',
].join('\n')

/**
 * Node.js ESM launcher for JavaScript/TypeScript code nodes. It dynamically
 * imports the user module (file URL), resolves the entry export (or a property
 * on the default export), calls it with `params`, awaits the result and writes
 * the normalized JSON output to `spec.result_file`.
 */
const NODE_LAUNCHER = [
  "import { writeFileSync } from 'node:fs'",
  "import { pathToFileURL } from 'node:url'",
  '',
  'function fail(message) {',
  "  process.stderr.write('[eps] ' + message + '\\n')",
  '  process.exit(1)',
  '}',
  '',
  'function isPlainObject(value) {',
  "  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false",
  '  const proto = Object.getPrototypeOf(value)',
  '  return proto === Object.prototype || proto === null',
  '}',
  '',
  'async function main() {',
  "  const spec = JSON.parse(process.env.EPS_CODE_SPEC || '{}')",
  "  const mode = spec.mode || 'execute'",
  "  const entryName = String(spec.entry || '')",
  "  const language = spec.language || 'javascript'",
  '  let namespace',
  '  try {',
  '    namespace = await import(pathToFileURL(spec.module_path).href)',
  '  } catch (error) {',
  '    const detail = error && error.stack ? error.stack : String(error)',
  "    fail('无法加载 ' + language + ' 模块 ' + spec.module_path + ': ' + detail)",
  '  }',
  '  const lookup = (root) => {',
  '    let current = root',
  "    for (const part of entryName.split('.')) {",
  '      if (current === null || current === undefined) return undefined',
  "      if (typeof current !== 'object' && typeof current !== 'function') return undefined",
  '      if (!(part in Object(current))) return undefined',
  '      current = current[part]',
  '    }',
  '    return current',
  '  }',
  '  let target = lookup(namespace)',
  '  if (target === undefined && namespace && namespace.default !== undefined) {',
  '    const viaDefault = lookup(namespace.default)',
  '    if (viaDefault !== undefined) target = viaDefault',
  '  }',
  '  if (target === undefined) {',
  "    const names = namespace ? Object.keys(namespace).join(', ') : ''",
  "    fail('无法解析入口 \"' + entryName + '\"（模块导出: ' + names + '）；需要导出同名函数，或默认导出对象上的属性')",
  '  }',
  "  if (typeof target !== 'function') {",
  "    fail('入口 \"' + entryName + '\" 不是函数（实际类型: ' + typeof target + '）')",
  '  }',
  '  let output',
  "  if (mode === 'check') {",
  '    output = { checked: true, entry_callable: true }',
  '  } else {',
  '    try {',
  '      let result = target(spec.params || {})',
  "      if (result && typeof result.then === 'function') result = await result",
  '      if (result === undefined || result === null) output = {}',
  '      else if (isPlainObject(result)) output = result',
  '      else output = { _result: result }',
  '    } catch (error) {',
  '      const detail = error && error.stack ? error.stack : String(error)',
  "      fail('执行入口 \"' + entryName + '\" 失败: ' + detail)",
  '    }',
  '  }',
  '  let text',
  '  try {',
  '    text = JSON.stringify({ ok: true, output })',
  '  } catch (error) {',
  '    const detail = error && error.message ? error.message : String(error)',
  "    fail('输出无法序列化为 JSON: ' + detail)",
  '  }',
  "  writeFileSync(spec.result_file, text, 'utf8')",
  '}',
  '',
  'main().catch((error) => {',
  '  const detail = error && error.stack ? error.stack : String(error)',
  '  fail(detail)',
  '})',
  '',
].join('\n')

export function codeOutputsFromConfig(config: unknown): string[] {
  const typed = (config ?? {}) as Partial<CodeConfig>
  const keys = ['rows_affected', '_result']
  if (Array.isArray(typed.output_keys)) {
    for (const key of typed.output_keys) {
      if (typeof key === 'string' && key !== '' && !keys.includes(key)) keys.push(key)
    }
  }
  return keys
}

function buildEntryParams(
  config: CodeConfig,
  input: { params: Record<string, unknown>; variables: Record<string, unknown> },
  ctx: { jobCode: string; runSeq: number; nodeKey: string; attempt: number; mode: string },
): Record<string, unknown> {
  const entryParams: Record<string, unknown> = {}
  if (config.pass_context !== false) {
    // Legacy pass_context: merge the flattened scope (params + ancestor namespaces + builtins) into the function params.
    Object.assign(entryParams, input.variables ?? {})
  }
  if (isPlainObject(config.params)) Object.assign(entryParams, config.params)
  entryParams._eps = {
    job_code: ctx.jobCode,
    run_seq: ctx.runSeq,
    node_key: ctx.nodeKey,
    attempt: ctx.attempt,
    channel: ctx.mode,
  }
  return entryParams
}

interface CodeRunContext {
  jobCode: string
  runSeq: number
  nodeKey: string
  attempt: number
  mode: string
  signal: AbortSignal
  assets: { resolve(relativePath: string): string }
  /** Per-run personal assets (NodeExecutionContext.userAssets); preferred over global assets. */
  userAssets?: { resolve(relativePath: string): string }
  /** Job-scoped read-only resources (job://). */
  jobAssets?: { root: string; resolve(relativePath: string): string }
  process: { run(options: any): Promise<any> }
  logger: { info(message: string): void; warn(message: string): void }
}

async function runCode(
  config: CodeConfig,
  input: { params: Record<string, unknown>; variables: Record<string, unknown> },
  ctx: CodeRunContext,
  mode: 'execute' | 'check',
): Promise<Record<string, unknown>> {
  const language = resolveLanguage(config.language)
  const label = languageLabel(language)
  if (!isSafeResourcePath(config.module_path)) {
    throw new Error(`module_path 必须是个人或 job:// 资源目录下的安全相对路径: ${String(config.module_path)} (invalid_asset_path)`)
  }
  if (!extensionAllowed(resourceExtensionPath(config.module_path), language)) {
    throw new Error(
      `${label} 代码模块 module_path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.module_path}）`,
    )
  }
  const entry = typeof config.entry === 'string' ? config.entry.trim() : ''
  if (entry === '' || !ENTRY_RE.test(entry)) throw new Error(`非法的入口名称 entry: ${String(config.entry)}`)
  const moduleAbs = resolveConfiguredFile(ctx, config.module_path)
  const tempDir = mkdtempSync(join(tmpdir(), `eps-general-${language}-code-`))
  try {
    const resultFile = join(tempDir, 'result.json')
    const params = buildEntryParams(config, input, ctx)
    const spec: Record<string, unknown> = { language, module_path: moduleAbs, entry, params, mode, result_file: resultFile }
    const timeoutMs = secondsToTimeoutMs(config.timeout_seconds)
    const runtime = resolveRuntime(language, config.runtime)
    const env: Record<string, string> = {
      EPS_JOB_CODE: ctx.jobCode,
      EPS_RUN_SEQ: String(ctx.runSeq),
      EPS_NODE_KEY: ctx.nodeKey,
      EPS_ATTEMPT: String(ctx.attempt),
      EPS_CHANNEL: ctx.mode,
    }
    let command: string
    let args: string[]
    if (language === 'python') {
      const launcherFile = join(tempDir, 'launcher.py')
      writeFileSync(launcherFile, PYTHON_LAUNCHER, { encoding: 'utf8', mode: 0o600 })
      command = runtime
      args = ['-u', launcherFile]
      env.PYTHONIOENCODING = 'utf-8'
      env.PYTHONDONTWRITEBYTECODE = '1'
      // Point the interpreter's bytecode cache at an empty per-run directory so
      // an existing stale __pycache__ in the assets directory is never read for
      // sibling imports, and nothing is written into the assets directory.
      const pycachePrefix = join(tempDir, 'pycache')
      mkdirSync(pycachePrefix, { recursive: true })
      env.PYTHONPYCACHEPREFIX = pycachePrefix
      // Belt and suspenders: the launcher also sets sys.pycache_prefix from the spec.
      spec.pycache_prefix = pycachePrefix
    } else {
      const launcherFile = join(tempDir, 'launcher.mjs')
      writeFileSync(launcherFile, NODE_LAUNCHER, { encoding: 'utf8', mode: 0o600 })
      command = runtime
      args = language === 'typescript' ? ['--experimental-transform-types', launcherFile] : [launcherFile]
    }
    env.EPS_CODE_SPEC = JSON.stringify(spec)
    ctx.logger.info(`运行 ${label} 代码入口 ${entry}（${config.module_path}，runtime: ${command}）`)
    const result = await ctx.process.run({
      command,
      args,
      env,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal: ctx.signal,
    })
    if (result.error) throw new Error(`${label} 运行环境启动失败: ${result.error}`)
    if (result.aborted || ctx.signal.aborted) throw new Error(`${label} 代码执行已取消`)
    if (result.timedOut) throw new Error(`${label} 代码执行超时（${config.timeout_seconds}s）`)
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() ? `: ${truncate(result.stderr.trim(), 1200)}` : ''
      throw new Error(`${label} 代码执行失败（退出码 ${result.exitCode === null ? 'null' : result.exitCode}）${detail}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(resultFile, 'utf8'))
    } catch {
      throw new Error(`${label} 代码执行未产出结果文件（stdout: ${truncate(result.stdout.trim(), 300)}）`)
    }
    if (!isPlainObject(parsed) || parsed.ok !== true || !isPlainObject(parsed.output)) {
      throw new Error(`${label} 代码执行结果格式异常`)
    }
    const output: Record<string, unknown> = { ...parsed.output }
    if (mode === 'execute' && ctx.mode === 'real') output.duration_ms = Math.round(result.durationMs)
    return output
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export const codeNode: NodeDefinition<CodeConfig, CodeOutput> = {
  code: 'general.code',
  category: CATEGORY,
  displayName: '代码',
  description:
    '按所选语言运行当前执行用户个人资源目录中的模块入口函数（ctx.userAssets 优先，缺失不回退全局）：Python（fn(params)）、JavaScript（Node.js ESM）、TypeScript（Node.js 类型转换，需 Node.js >= 24）；输出函数返回值（None/undefined 为 {}，非对象包装为 {_result}），测试通道按 test_mode 预览/检查/执行',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: codeOutputsFromConfig,
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '代码节点配置',
    required: ['module_path', 'entry'],
    properties: {
      ...buildLanguageSchemaProperties(),
      module_path: {
        type: 'string',
        minLength: 1,
        title: '模块路径',
        description:
          '执行用户个人资源目录内的模块逻辑相对路径，如 jobs/etl.py（Web 在文件管理器上传/选择文件并隐藏该字段；API/CLI 仍填逻辑相对路径）；扩展名必须与 language 匹配：Python .py；JavaScript .js/.mjs/.cjs；TypeScript .ts/.mts/.cts。禁止绝对路径、.. 与反斜杠；运行期经 ctx.userAssets ?? ctx.assets 解析，提供 userAssets 时缺失不会回退旧全局资产',
        'x-help': '个人资源目录内的模块路径，如 jobs/etl.py；Web 可直接上传或选择文件。',
        placeholder: 'jobs/etl.py',
      },
      entry: {
        type: 'string',
        minLength: 1,
        title: '入口函数',
        description:
          '模块内的入口名（支持点号属性路径，如 main、Task.run、default）。Python 入口签名为 fn(params)，兼容零参与 **params；JavaScript/TypeScript 入口为导出函数（命名空间无该导出时尝试 default 对象上的属性），接收 params，返回 Promise 会自动 await',
        'x-help': '入口函数名，如 main 或 Task.run；需在代码中定义。',
        placeholder: 'main',
      },
      params: {
        type: 'object',
        title: '函数参数',
        description: '传给入口函数的参数对象；运行器先对整份配置做 ${...} 插值（整串引用保持类型），最后与 scope 合并并覆盖同名键',
        'x-help': '传给入口函数的参数（键值对）；与上游同名时以这里为准。',
      },
      output_keys: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        title: '产出声明',
        description: '仅用于校验期的产出键声明（不裁剪实际返回输出）；用于补充 rows_affected/_result 之外的字段。未提供时旧实现读取 Python 模块顶层 OUTPUTS 常量（v1 不静态读取）',
        'x-help': '可选：声明额外输出字段用于校验，如 ["rows"]；不裁剪实际返回。',
      },
      pass_context: {
        type: 'boolean',
        title: '合并上下文',
        description: '默认 true：把扁平 scope（params、上游命名空间、内置变量）合并进函数 params；false：只传 params 配置（仍注入 _eps）',
        'x-help': '默认开启：把参数和上游数据一起传给入口函数。',
        default: true,
      },
      timeout_seconds: {
        type: 'number',
        minimum: 0,
        title: '超时秒数',
        description: '0 或不填表示不额外计时（仅受运行器节点超时/取消信号约束）；大于 0 时超时抛错',
        'x-help': '超时秒数；0 表示不限时（沿用作业超时）。',
        default: 0,
      },
      test_mode: {
        type: 'string',
        enum: CODE_TEST_MODES,
        title: '测试通道模式',
        description: 'skip（默认，只返回预览不执行）、execute（测试通道执行入口函数）、check（只导入模块并确认入口为可调用函数，不调用入口；模块顶层代码会被执行，不是纯语法检查）',
        'x-help': '测试通道：skip 只预览（默认）/ execute 执行入口 / check 检查入口。',
        default: 'skip',
      },
    },
  },
  docs: [
    '## 代码（general.code）',
    '',
    '按 `language` 选择运行语言（`python` 默认 / `javascript` / `typescript`），执行当前执行用户个人资源目录中模块的入口函数（`ctx.userAssets ?? ctx.assets`）；兼容旧版配置字段 `module_path`、`entry`（必填）、`params`、`output_keys`、`pass_context`、`timeout_seconds`、`test_mode`。',
    '',
    '### 语言与运行环境',
    '- `language`：`python`（默认）、`javascript`、`typescript`；缺省或旧配置未写时按 `python` 运行。',
    '- `runtime`：运行环境，默认空。留空时：Python 依次使用 `EPS_PYTHON` 环境变量、Windows `python` / 其他平台 `python3`；JavaScript/TypeScript 依次使用 `EPS_NODE` 环境变量、当前 Node.js 可执行文件（`process.execPath`）。管理员可通过 `runtime` 指定 Python 虚拟环境解释器或特定 Node.js；自定义 runtime 必须是**单个可执行文件（命令名或完整路径，不支持附加参数）**（如 `python3 -u` 会启动失败），启动失败会报错。',
    '- 允许的扩展名必须与 `language` 匹配：Python `.py`；JavaScript `.js`/`.mjs`/`.cjs`；TypeScript `.ts`/`.mts`/`.cts`，不匹配会在校验与运行时被拒绝。`.cts`/`.cjs` 按 Node.js 规则是 CommonJS（ESM 语法请用 `.ts`/`.mts`/`.mjs`/`.js`）。',
    '',
    '### 入口与参数',
    '- `module_path` 是执行用户个人资源目录内的逻辑安全相对路径（如 `jobs/etl.py`）；运行期经 `ctx.userAssets ?? ctx.assets` 解析：测试运行按发起者、真实运行按已发布修订发布者的个人资源服务。提供 `userAssets` 时优先使用，个人文件缺失或不可用直接失败，不回退全局 `ctx.assets`。Web 隐藏路径输入，通过文件管理器的上传/选择/在线编辑维护个人文件；API/CLI 仍使用逻辑相对路径。`entry` 是模块内入口（支持点号属性路径，如 `main`、`Task.run`、`default`）。',
    '- Python 入口签名只有 `fn(params)`；同时兼容零参 `fn()` 与 `fn(**params)`；返回 awaitable 时会自动 await。',
    '- Python 模块每次运行都从资产文件直接读取源码并编译执行（compile + exec），不读取也不写入 `__pycache__`/`.pyc`；在线编辑保存后下一次运行立即使用新源码，即使 mtime（秒级）与文件大小不变。',
    '- JavaScript/TypeScript 入口是模块导出的函数（也尝试 `default` 导出对象上的属性），以 ESM 动态 `import` 加载；调用 `fn(params)`，返回 Promise 会自动 await。模块需可被 Node.js 直接导入运行；TypeScript 通过 Node.js >= 24 的 `--experimental-transform-types` 运行（支持 enum/namespace 等类型转换），不支持 tsconfig path alias 与 JSX。',
    '- `pass_context` 默认 `true`：把当前扁平变量 scope（params、上游节点命名空间、内置变量）合并进函数 `params`；`false` 时只传 `config.params`。`config.params` 最后合并并覆盖同名键。',
    '- 始终注入 `params._eps = { job_code, run_seq, node_key, attempt, channel }`（`channel` 为 `test` 或 `real`）。',
    '',
    '### 返回值与错误',
    '- 返回值规范：`None`/`undefined`/`null` → `{}`；对象（Python dict / JS plain object）→ 整份作为节点输出；其他值 → `{ "_result": value }`。真实运行额外附带 `duration_ms`。',
    '- JavaScript/TypeScript 输出若无法序列化为 JSON（循环引用、BigInt 等）会给出明确的序列化错误并让节点失败；模块/入口解析失败、入口非函数、执行异常都会带语言与入口信息及 stderr 摘要。',
    '- `output_keys` 只用于校验期的产出声明（`outputsFromConfig` 返回 `rows_affected`、`_result` 加这些键），不会裁剪实际返回输出。',
    '- `timeout_seconds` 大于 0 时作为节点级超时传给进程服务并抛错；取消信号会终止进程树；非零退出/入口异常会抛错并附带 stderr 摘要。',
    '',
    '### 测试通道',
    '- `test_mode`：默认 `skip`（只返回预览，不执行代码）；`execute` 测试通道执行入口返回真实输出（显式开启，可能产生真实副作用）；`check` 只导入模块并确认入口为可调用函数，不调用入口（注意：`import` 会执行模块顶层代码，可能产生副作用，**不是纯语法检查**）。真实运行不受该字段影响。',
    '- 预览包含 `language`、解析后的 `runtime` 命令、`module_path`、`entry` 等字段。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-code-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    if (config.language !== undefined) {
      try {
        resolveLanguage(config.language)
      } catch (error) {
        push(errorMessage(error), 'language')
      }
    }
    if (config.runtime !== undefined && typeof config.runtime !== 'string') push('runtime 必须是字符串（解释器命令或路径）', 'runtime')
    let language: Language = 'python'
    try {
      language = resolveLanguage(config.language)
    } catch {
      language = 'python'
    }
    if (!isSafeResourcePath(config.module_path)) {
      push('module_path 必须是个人或 job:// 资源目录下的安全相对路径（禁止绝对路径、.. 与反斜杠）', 'module_path')
    } else if (!extensionAllowed(resourceExtensionPath(config.module_path), language)) {
      push(`${languageLabel(language)} 代码模块 module_path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.module_path}）`, 'module_path')
    }
    if (typeof config.entry !== 'string' || !ENTRY_RE.test(config.entry.trim())) {
      push('entry 必须是合法的入口函数/属性名（如 main、Task.run 或 default）', 'entry')
    }
    if (config.params !== undefined && !isPlainObject(config.params)) push('params 必须是对象', 'params')
    if (config.output_keys !== undefined) {
      if (!Array.isArray(config.output_keys) || config.output_keys.some((key) => typeof key !== 'string' || key.trim() === '')) {
        push('output_keys 必须是非空字符串数组', 'output_keys')
      }
    }
    if (config.pass_context !== undefined && typeof config.pass_context !== 'boolean') push('pass_context 必须是布尔值', 'pass_context')
    if (config.timeout_seconds !== undefined && (typeof config.timeout_seconds !== 'number' || !Number.isFinite(config.timeout_seconds) || config.timeout_seconds < 0)) {
      push('timeout_seconds 必须是非负数字', 'timeout_seconds')
    }
    if (config.test_mode !== undefined && !CODE_TEST_MODES.includes(config.test_mode)) {
      push(`test_mode 必须是 ${CODE_TEST_MODES.join('/')} 之一`, 'test_mode')
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const testMode: CodeTestMode = config.test_mode ?? 'skip'
    const logs: string[] = []
    let language: Language
    try {
      language = resolveLanguage(config.language)
    } catch (error) {
      return { ok: false, message: errorMessage(error), logs }
    }
    const label = languageLabel(language)
    const runtime = resolveRuntime(language, config.runtime)
    if (!isSafeResourcePath(config.module_path)) {
      return { ok: false, message: `module_path 必须是个人或 job:// 资源目录下的安全相对路径: ${String(config.module_path)} (invalid_asset_path)`, logs }
    }
    if (!extensionAllowed(resourceExtensionPath(config.module_path), language)) {
      return {
        ok: false,
        message: `${label} 代码模块 module_path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.module_path}）`,
        logs,
      }
    }
    if (testMode === 'skip') {
      const preview = {
        dryRun: true,
        skipped: true,
        test_mode: 'skip',
        language,
        runtime,
        module_path: config.module_path,
        entry: config.entry,
        pass_context: config.pass_context !== false,
      }
      logs.push(`[dryRun] test_mode=skip，跳过 ${label} 代码 ${config.module_path}:${config.entry}（runtime: ${runtime}）`)
      ctx.logger.info(logs[0]!)
      return { ok: true, preview, output: preview, logs }
    }
    const input = { params: ctx.params ?? {}, variables: ctx.variables ?? {} }
    try {
      if (testMode === 'check') {
        logs.push(`[dryRun] test_mode=check，仅检查 ${label} 模块可导入与入口存在: ${config.module_path}:${config.entry}`)
        await runCode(config, input, ctx, 'check')
        const output = { checked: true, module_path: config.module_path, entry: config.entry }
        return { ok: true, preview: { dryRun: true, test_mode: 'check', language, runtime, ...output }, output, logs }
      }
      logs.push(`[dryRun] test_mode=execute，在测试通道执行 ${label} 入口函数: ${config.module_path}:${config.entry}`)
      const output = await runCode(config, input, ctx, 'execute')
      return { ok: true, output, logs }
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] 执行失败: ${message}`)
      return { ok: false, message, logs }
    }
  },
  async execute(input, ctx): Promise<CodeOutput> {
    const config = input.config ?? ({} as CodeConfig)
    return await runCode(config, { params: input.params ?? {}, variables: input.variables ?? {} }, ctx, 'execute')
  },
}
