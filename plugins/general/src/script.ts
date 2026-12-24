import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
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
  ENV_KEY_IDENTIFIER_RE,
  errorMessage,
  isSafeResourcePath,
  resolveConfiguredFile,
  resourceExtensionPath,
  parseLastLineJson,
  secondsToTimeoutMs,
  scriptEnv,
  truncate,
} from './util.js'

export type ScriptTestMode = 'syntax_check' | 'skip' | 'run'
const SCRIPT_TEST_MODES: ScriptTestMode[] = ['syntax_check', 'skip', 'run']

export interface ScriptConfig {
  language?: Language
  runtime?: string
  path: string
  args?: string[]
  pass_params_env?: boolean
  params_env_keys?: string[]
  timeout_seconds?: number
  parse_stdout_json?: boolean
  test_mode?: ScriptTestMode
}

export interface ScriptOutput {
  returncode: number | null
  stdout: string
  stderr: string
  json: Record<string, unknown> | null
}

interface ScriptRunContext {
  signal: AbortSignal
  assets: { resolve(relativePath: string): string }
  /** Per-run personal assets (NodeExecutionContext.userAssets); preferred over global assets. */
  userAssets?: { resolve(relativePath: string): string }
  /** Job-scoped read-only resources (job://). */
  jobAssets?: { root: string; resolve(relativePath: string): string }
  process: { run(options: any): Promise<any> }
  logger: { info(message: string): void }
  jobCode: string
  runSeq: number
  nodeKey: string
  mode: string
  upstream: Record<string, unknown>
}

function assertScriptPath(config: ScriptConfig, language: Language): void {
  if (!isSafeResourcePath(config.path)) {
    throw new Error(`path 必须是个人或 job:// 资源目录下的安全相对路径: ${String(config.path)} (invalid_asset_path)`)
  }
  if (!extensionAllowed(resourceExtensionPath(config.path), language)) {
    throw new Error(
      `${languageLabel(language)} 脚本 path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.path}）`,
    )
  }
}

/**
 * Build the language-specific command line:
 * - Python: `<runtime> -u <script> ...args`
 * - JavaScript: `<runtime> <script> ...args`
 * - TypeScript: `<runtime> --experimental-transform-types <script> ...args`
 */
function buildInvocation(language: Language, runtime: string, scriptAbs: string, args: string[]): { command: string; args: string[] } {
  if (language === 'python') return { command: runtime, args: ['-u', scriptAbs, ...args] }
  if (language === 'typescript') return { command: runtime, args: ['--experimental-transform-types', scriptAbs, ...args] }
  return { command: runtime, args: [scriptAbs, ...args] }
}

async function runScript(
  config: ScriptConfig,
  input: { params: Record<string, unknown> },
  ctx: ScriptRunContext,
): Promise<ScriptOutput & { durationMs: number }> {
  const language = resolveLanguage(config.language)
  const label = languageLabel(language)
  assertScriptPath(config, language)
  const scriptAbs = resolveConfiguredFile(ctx, config.path)
  const runtime = resolveRuntime(language, config.runtime)
  const args = Array.isArray(config.args) ? config.args.filter((item): item is string => typeof item === 'string') : []
  // Python scripts get an empty per-run bytecode cache prefix so stale
  // __pycache__ directories in the assets tree are never read for sibling
  // imports, and no bytecode is written into the assets directory.
  const pycachePrefix = language === 'python' ? mkdtempSync(join(tmpdir(), 'eps-general-pycache-')) : undefined
  const env = scriptEnv(
    ctx,
    input.params,
    ctx.upstream,
    config.pass_params_env === true,
    config.params_env_keys,
    language === 'python'
      ? { PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: pycachePrefix! }
      : undefined,
  )
  const timeoutMs = secondsToTimeoutMs(config.timeout_seconds)
  const invocation = buildInvocation(language, runtime, scriptAbs, args)
  ctx.logger.info(`运行 ${label} 脚本 ${config.path}（runtime: ${runtime}）`)
  try {
    const result = await ctx.process.run({
      command: invocation.command,
      args: invocation.args,
      env,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal: ctx.signal,
    })
    if (result.error) throw new Error(`${label} 运行环境启动失败: ${result.error}`)
    if (result.aborted || ctx.signal.aborted) throw new Error(`${label} 脚本执行已取消`)
    if (result.timedOut) throw new Error(`${label} 脚本执行超时（${config.timeout_seconds}s）`)
    const json = config.parse_stdout_json === true ? parseLastLineJson(result.stdout) : null
    return {
      returncode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      json,
      durationMs: result.durationMs,
    }
  } finally {
    if (pycachePrefix !== undefined) rmSync(pycachePrefix, { recursive: true, force: true })
  }
}

interface SyntaxCheckResult {
  ok: boolean
  stdout: string
  stderr: string
  returncode: number | null
}

function checkResult(result: any): SyntaxCheckResult {
  return {
    ok: result.exitCode === 0 && !result.error && !result.timedOut && !result.aborted,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' && result.stderr !== '' ? result.stderr : result.error ?? '',
    returncode: result.exitCode ?? null,
  }
}

/**
 * Syntax check without executing user code:
 * - Python: `ast.parse` through the Python runtime;
 * - JavaScript: `<runtime> --check <script>`;
 * - TypeScript: host Node 24 `stripTypeScriptTypes(..., { mode: 'transform' })`
 *   into a temporary `.mjs`, then `<runtime> --check <temp.mjs>`.
 */
async function syntaxCheck(config: ScriptConfig, language: Language, ctx: ScriptRunContext): Promise<SyntaxCheckResult> {
  const scriptAbs = resolveConfiguredFile(ctx, config.path)
  const runtime = resolveRuntime(language, config.runtime)
  if (language === 'python') {
    const probe = ['import ast, sys', 'src = open(sys.argv[1], encoding="utf-8").read()', 'ast.parse(src, filename=sys.argv[1])'].join('\n')
    const result = await ctx.process.run({
      command: runtime,
      args: ['-c', probe, scriptAbs],
      env: { PYTHONIOENCODING: 'utf-8' },
      signal: ctx.signal,
    })
    return checkResult(result)
  }
  if (language === 'javascript') {
    const result = await ctx.process.run({
      command: runtime,
      args: ['--check', scriptAbs],
      env: {},
      signal: ctx.signal,
    })
    return checkResult(result)
  }
  // TypeScript: type-transform in the host, then node --check on the generated .mjs.
  let transformed: string
  try {
    const source = readFileSync(scriptAbs, 'utf8')
    transformed = stripTypeScriptTypes(source, { mode: 'transform' })
  } catch (error) {
    return { ok: false, stdout: '', stderr: `TypeScript 类型转换失败: ${errorMessage(error)}`, returncode: null }
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'eps-general-ts-check-'))
  try {
    const tempFile = join(tempDir, 'check.mjs')
    writeFileSync(tempFile, transformed, { encoding: 'utf8', mode: 0o600 })
    const result = await ctx.process.run({
      command: runtime,
      args: ['--check', tempFile],
      env: {},
      signal: ctx.signal,
    })
    return checkResult(result)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export const scriptNode: NodeDefinition<ScriptConfig, ScriptOutput> = {
  code: 'general.script',
  category: CATEGORY,
  displayName: '脚本',
  description:
    '按所选语言运行当前执行用户个人资源目录中的脚本（ctx.userAssets 优先，缺失不回退全局）：Python（.py，由 Python 解释器执行）、JavaScript（.js/.mjs/.cjs，由 Node.js 执行）、TypeScript（.ts/.mts/.cts，由 Node.js 类型转换运行，需 Node.js >= 24），输出 returncode/stdout/stderr/json；测试通道按 test_mode 做语法检查（默认）、跳过或执行',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputs: ['returncode', 'stdout', 'stderr', 'json'],
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '脚本节点配置',
    required: ['path'],
    properties: {
      ...buildLanguageSchemaProperties(),
      path: {
        type: 'string',
        minLength: 1,
        title: '脚本路径',
        description:
          '执行用户个人资源目录内的脚本逻辑相对路径，如 scripts/job.py（Web 在文件管理器上传/选择文件并隐藏该字段；API/CLI 仍填逻辑相对路径）；扩展名必须与 language 匹配：Python .py；JavaScript .js/.mjs/.cjs；TypeScript .ts/.mts/.cts。禁止绝对路径、.. 与反斜杠；运行期经 ctx.userAssets ?? ctx.assets 解析，提供 userAssets 时缺失不会回退旧全局资产',
        'x-help': '个人资源目录内的脚本路径，如 scripts/job.py；Web 可直接上传或选择文件。',
        placeholder: 'scripts/job.py',
      },
      args: {
        type: 'array',
        items: { type: 'string' },
        title: '脚本参数',
        description: '传给脚本的命令行参数，默认 []',
        'x-help': '传给脚本的命令行参数（每项一个），如 --date ${bizDate}。',
      },
      pass_params_env: {
        type: 'boolean',
        title: '注入参数环境变量',
        description: '默认 false：不注入业务参数（仍注入 EPS_JOB_CODE、EPS_RUN_SEQ、EPS_NODE_KEY、EPS_CHANNEL）；显式开启 true 时按 params_env_keys 白名单注入 EPS_PARAM_<大写>，列表为空时保留旧行为注入全部合法键',
        'x-help': '默认关闭；开启后按 params_env_keys 白名单注入参数环境变量。',
        default: false,
      },
      params_env_keys: {
        type: 'array',
        items: { type: 'string' },
        default: [],
        title: '注入的参数键',
        description: 'pass_params_env=true 时只注入这些参数/上游键（大小写敏感匹配原名）；键必须是合法环境变量标识符（字母或下划线开头，仅字母数字下划线）；列表为空时注入全部合法键（兼容旧行为，建议显式列出）',
        'x-help': '只注入这些键到 EPS_PARAM_*；留空则注入全部合法键。',
      },
      timeout_seconds: {
        type: 'number',
        minimum: 0,
        title: '超时秒数',
        description: '大于 0 时作为节点级超时并抛错；0 或不填表示只受运行器节点超时/取消信号约束',
        'x-help': '超时秒数；0 表示不限时（沿用作业超时）。',
        default: 0,
      },
      parse_stdout_json: {
        type: 'boolean',
        title: '解析 stdout JSON',
        description: '默认 false；开启后把 stdout 最后一行解析为 JSON 对象才放入 json，否则 json 为 null',
        'x-help': '开启后把 stdout 最后一行解析为 JSON，供下游使用。',
        default: false,
      },
      test_mode: {
        type: 'string',
        enum: SCRIPT_TEST_MODES,
        title: '测试通道模式',
        description: 'syntax_check（默认，只做所选语言的语法检查，不执行脚本）、skip（跳过并返回预览）、run（测试通道真实运行脚本；returncode 非 0 时返回 ok:false）',
        'x-help': '试运行默认只做语法检查；run 会真实执行，skip 只预览。',
        default: 'syntax_check',
      },
    },
  },
  docs: [
    '## 脚本（general.script）',
    '',
    '按 `language` 选择运行语言（`python` 默认 / `javascript` / `typescript`），运行当前执行用户个人资源目录中的脚本（`ctx.userAssets ?? ctx.assets`）；兼容旧版配置字段 `path`（必填）、`args`、`pass_params_env`、`timeout_seconds`、`parse_stdout_json`、`test_mode`。',
    '',
    '### 语言与运行环境',
    '- `language`：`python`（默认）、`javascript`、`typescript`；缺省或旧配置未写时按 `python` 运行。',
    '- `runtime`：运行环境，默认空。留空时：Python 依次使用 `EPS_PYTHON` 环境变量、Windows `python` / 其他平台 `python3`；JavaScript/TypeScript 依次使用 `EPS_NODE` 环境变量、当前 Node.js 可执行文件（`process.execPath`）。管理员可用 `runtime` 指定 Python 虚拟环境解释器或特定 Node.js；自定义 runtime 必须是**单个可执行文件（命令名或完整路径，不支持附加参数）**（如 `python3 -u` 会启动失败），启动失败会报错。旧版 `python` 字段已移除（旧 YAML 由 core 导入映射为 `runtime`）。',
    '- 允许的扩展名必须与 `language` 匹配：Python `.py`；JavaScript `.js`/`.mjs`/`.cjs`；TypeScript `.ts`/`.mts`/`.cts`，不匹配会在校验与运行时被拒绝。`.cts`/`.cjs` 按 Node.js 规则是 CommonJS（ESM 语法请用 `.ts`/`.mts`/`.mjs`/`.js`）。',
    '',
    '### 执行语义',
    '- 通过 `ctx.process.run` 在子进程中运行，不阻塞事件循环；超时/取消会终止进程树。',
    '- `path` 是执行用户个人资源目录内的逻辑安全相对路径（如 `scripts/job.py`）；运行期经 `ctx.userAssets ?? ctx.assets` 解析：测试运行按发起者、真实运行按已发布修订发布者的个人资源服务。提供 `userAssets` 时优先使用，个人文件缺失或不可用直接失败，不回退全局 `ctx.assets`。Web 隐藏路径输入，通过文件管理器的上传/选择/在线编辑维护个人文件；API/CLI 仍使用逻辑相对路径。',
    '- 实际命令：Python 为 `python -u <解析后的绝对路径> ...args`；JavaScript 为 `<Node.js> <解析后的绝对路径> ...args`；TypeScript 为 `<Node.js> --experimental-transform-types <解析后的绝对路径> ...args`（需 Node.js >= 24）。',
    '- TypeScript 经 Node.js 24 类型转换直接运行（支持 enum/namespace 等）；不支持 tsconfig path alias 与 JSX，脚本需为 Node.js 可运行的 ESM/模块。',
    '- `pass_params_env` 默认 `false`：不注入业务参数；仍注入 `EPS_JOB_CODE`、`EPS_RUN_SEQ`、`EPS_NODE_KEY`、`EPS_CHANNEL`（`test`/`real`）。显式开启 `true` 时按 `params_env_keys` 白名单把 `{ ...upstream, ...params }` 的对应值注入 `EPS_PARAM_<大写>`（字符串/数字/布尔直接转字符串，对象 JSON 序列化）；`params_env_keys` 为空时注入全部合法键（兼容旧行为，非法标识符或 null/undefined 值静默跳过）；非空白名单中的键必须是合法环境变量标识符且在原参数/上游中存在、值不能为 null/undefined，否则在校验或运行时报错；大小写折叠后重名的键也会报错。',
    '- `timeout_seconds` 大于 0 时作为节点级超时抛错；`parse_stdout_json` 默认 `false`，开启后取 stdout 最后一个非空行解析，仅当结果是 JSON 对象（dict/plain object）时写入 `json`，否则 `json` 为 `null`。',
    '- 输出 `{ returncode, stdout, stderr, json }`。真实运行中脚本非零退出码抛错（带语言与 stderr 摘要）；测试 `run` 时非零退出码返回 `ok: false`。',
    '- 模块/脚本加载失败、入口不存在、运行时无法启动等错误信息会带上语言与 stderr 摘要。',
    '',
    '### 测试通道',
    '- `test_mode` 默认 `syntax_check`，只做语法检查、不执行用户代码：Python 用 `ast.parse`；JavaScript 用 `<runtime> --check <script>`；TypeScript 先用宿主 Node 24 的 `stripTypeScriptTypes(source, { mode: "transform" })` 生成临时 `.mjs`，再 `<runtime> --check <临时文件>`（临时目录用完即清理）。',
    '- `skip` 只返回预览；`run` 在测试通道真实运行脚本，`returncode != 0` 时返回 `ok: false` 判节点失败。',
    '- 预览包含 `language`、解析后的 `runtime` 命令、`path`、`args`、`test_mode` 等字段。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-script-config',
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
    if (!isSafeResourcePath(config.path)) {
      push('path 必须是个人或 job:// 资源目录下的安全相对路径（禁止绝对路径、.. 与反斜杠）', 'path')
    } else if (!extensionAllowed(resourceExtensionPath(config.path), language)) {
      push(`${languageLabel(language)} 脚本 path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.path}）`, 'path')
    }
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some((item) => typeof item !== 'string')) push('args 必须是字符串数组', 'args')
    }
    if (config.pass_params_env !== undefined && typeof config.pass_params_env !== 'boolean') push('pass_params_env 必须是布尔值', 'pass_params_env')
    if (config.params_env_keys !== undefined && (!Array.isArray(config.params_env_keys) || config.params_env_keys.some((k) => typeof k !== 'string' || !ENV_KEY_IDENTIFIER_RE.test(k)))) {
      push('params_env_keys 必须是非空字符串数组，且每项为合法环境变量标识符（字母/下划线开头，仅字母数字下划线）', 'params_env_keys')
    }
    if (config.timeout_seconds !== undefined && (typeof config.timeout_seconds !== 'number' || !Number.isFinite(config.timeout_seconds) || config.timeout_seconds < 0)) {
      push('timeout_seconds 必须是非负数字', 'timeout_seconds')
    }
    if (config.parse_stdout_json !== undefined && typeof config.parse_stdout_json !== 'boolean') {
      push('parse_stdout_json 必须是布尔值', 'parse_stdout_json')
    }
    if (config.test_mode !== undefined && !SCRIPT_TEST_MODES.includes(config.test_mode)) {
      push(`test_mode 必须是 ${SCRIPT_TEST_MODES.join('/')} 之一`, 'test_mode')
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const testMode: ScriptTestMode = config.test_mode ?? 'syntax_check'
    const logs: string[] = []
    let language: Language
    try {
      language = resolveLanguage(config.language)
    } catch (error) {
      return { ok: false, message: errorMessage(error), logs }
    }
    const label = languageLabel(language)
    const runtime = resolveRuntime(language, config.runtime)
    if (!isSafeResourcePath(config.path)) {
      return { ok: false, message: `path 必须是个人或 job:// 资源目录下的安全相对路径: ${String(config.path)} (invalid_asset_path)`, logs }
    }
    if (!extensionAllowed(resourceExtensionPath(config.path), language)) {
      return {
        ok: false,
        message: `${label} 脚本 path 的扩展名必须为 ${allowedExtensionsText(language)}（当前: ${config.path}）`,
        logs,
      }
    }
    const preview = {
      dryRun: true,
      test_mode: testMode,
      language,
      runtime,
      path: config.path,
      args: Array.isArray(config.args) ? config.args : [],
      pass_params_env: config.pass_params_env === true,
      params_env_keys: config.params_env_keys ?? [],
      timeout_seconds: config.timeout_seconds ?? 0,
      parse_stdout_json: config.parse_stdout_json === true,
    }
    if (testMode === 'skip') {
      logs.push(`[dryRun] test_mode=skip，跳过 ${label} 脚本 ${config.path}（runtime: ${runtime}）`)
      ctx.logger.info(logs[0]!)
      return { ok: true, preview: { ...preview, skipped: true }, output: { ...preview, skipped: true }, logs }
    }
    const runCtx: ScriptRunContext = ctx as unknown as ScriptRunContext
    const input = { params: ctx.params ?? {} }
    if (testMode === 'run') {
      logs.push(`[dryRun] test_mode=run，测试通道真实运行 ${label} 脚本 ${config.path}`)
      try {
        const output = await runScript(config, input, runCtx)
        if (output.returncode !== 0) {
          const message = `${label} 脚本退出码 ${output.returncode === null ? 'null' : output.returncode}${output.stderr.trim() ? `: ${truncate(output.stderr.trim())}` : ''}`
          logs.push(`[dryRun] ${message}`)
          return { ok: false, message, output: { returncode: output.returncode, stdout: output.stdout, stderr: output.stderr, json: output.json }, preview, logs }
        }
        return { ok: true, output: { returncode: output.returncode, stdout: output.stdout, stderr: output.stderr, json: output.json }, preview, logs }
      } catch (error) {
        const message = errorMessage(error)
        logs.push(`[dryRun] 运行失败: ${message}`)
        return { ok: false, message, preview, logs }
      }
    }
    logs.push(`[dryRun] test_mode=syntax_check，仅做 ${label} 语法检查: ${config.path}`)
    try {
      const checked = await syntaxCheck(config, language, runCtx)
      if (!checked.ok) {
        const message = `${label} 语法检查失败${checked.stderr.trim() ? `: ${truncate(checked.stderr.trim())}` : ''}`
        logs.push(`[dryRun] ${message}`)
        return { ok: false, message, preview: { ...preview, checked: false }, logs }
      }
      return { ok: true, preview: { ...preview, checked: true }, output: { ...preview, checked: true, syntax_ok: true }, logs }
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] ${label} 语法检查失败: ${message}`)
      return { ok: false, message, preview, logs }
    }
  },
  async execute(input, ctx): Promise<ScriptOutput> {
    const config = input.config ?? ({} as ScriptConfig)
    const language = resolveLanguage(config.language)
    const label = languageLabel(language)
    const runCtx: ScriptRunContext = ctx as unknown as ScriptRunContext
    const output = await runScript(config, { params: input.params ?? {} }, runCtx)
    if (output.returncode !== 0) {
      const detail = output.stderr.trim() ? `: ${truncate(output.stderr.trim())}` : ''
      throw new Error(`${label} 脚本退出码 ${output.returncode === null ? 'null' : output.returncode}${detail}`)
    }
    return { returncode: output.returncode, stdout: output.stdout, stderr: output.stderr, json: output.json }
  },
}
