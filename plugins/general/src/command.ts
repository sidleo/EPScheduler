import type { DryRunResult, Issue, NodeDefinition } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import {
  errorMessage,
  hasOwn,
  hasShellMetaCharacters,
  isPlainObject,
  isSafeAssetRelativePath,
  parseLastLineJson,
  resolveAssetDirectory,
  secondsToTimeoutMs,
  shellQuote,
  shlexSplit,
  truncate,
} from './util.js'

export type CommandTestMode = 'skip' | 'run'
const COMMAND_TEST_MODES: CommandTestMode[] = ['skip', 'run']

export interface CommandConfig {
  command: string | string[]
  shell?: boolean
  allow_shell_injection?: boolean
  cwd?: string
  env?: Record<string, unknown>
  timeout_seconds?: number
  parse_stdout_json?: boolean
  test_mode?: CommandTestMode
}

export interface CommandOutput {
  returncode: number | null
  stdout: string
  stderr: string
  success: boolean
  elapsed_ms: number
  json?: Record<string, unknown> | null
}

interface CommandRunContext {
  signal: AbortSignal
  assets: { root: string; resolve(relativePath: string): string }
  process: { run(options: any): Promise<any> }
  logger: { info(message: string): void }
  jobCode: string
  runSeq: number
  nodeKey: string
  mode: string
  attempt?: number
}

export function commandOutputsFromConfig(config: unknown): string[] {
  const typed = (config ?? {}) as Partial<CommandConfig>
  const keys = ['returncode', 'stdout', 'stderr', 'success', 'elapsed_ms']
  if (typed.parse_stdout_json === true) keys.push('json')
  return keys
}

interface PreparedCommand {
  shell: boolean
  line: string
  executable: string
  args: string[]
  cwd: string | undefined
  env: Record<string, string | undefined>
  timeoutMs: number | undefined
  timeoutSeconds: number
  parseJson: boolean
}

function stringifyEnv(env: Record<string, unknown> | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!isPlainObject(env)) return result
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) continue
    result[key] = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
  }
  return result
}

function prepareCommand(config: CommandConfig, ctx: CommandRunContext): PreparedCommand {
  const shell = config.shell === true
  const allowInjection = config.allow_shell_injection === true
  const raw = config.command
  if (raw === undefined || raw === null) throw new Error('general.command 需要 command')
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.some((item) => typeof item !== 'string')) throw new Error('command 数组必须是非空字符串数组')
  } else if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('command 必须是非空字符串或字符串数组')
  }
  let cwd: string | undefined
  if (typeof config.cwd === 'string' && config.cwd.trim() !== '') {
    cwd = resolveAssetDirectory(ctx.assets as any, config.cwd.trim())
  }
  const env = {
    EPS_JOB_CODE: ctx.jobCode,
    EPS_RUN_SEQ: String(ctx.runSeq),
    EPS_NODE_KEY: ctx.nodeKey,
    EPS_CHANNEL: ctx.mode,
    EPS_ATTEMPT: String(ctx.attempt ?? 1),
    EPS_MODE: ctx.mode,
    ...stringifyEnv(config.env),
  }
  const timeoutSeconds = config.timeout_seconds === undefined ? 600 : config.timeout_seconds
  const timeoutMs = secondsToTimeoutMs(timeoutSeconds)
  const parseJson = config.parse_stdout_json === true

  if (shell) {
    let line: string
    if (Array.isArray(raw)) {
      line = raw.map((part) => shellQuote(part)).join(' ')
    } else {
      line = raw.trim()
      if (!allowInjection && hasShellMetaCharacters(line)) {
        throw new Error('shell=true 且 allow_shell_injection=false 时命令包含 shell 危险字符（; & | $ ` 引号括号重定向等）；如确需请显式设置 allow_shell_injection: true')
      }
    }
    if (line.trim() === '') throw new Error('command 为空')
    return { shell: true, line, executable: line, args: [], cwd, env, timeoutMs, timeoutSeconds, parseJson }
  }

  let argv: string[]
  if (Array.isArray(raw)) argv = [...raw]
  else {
    argv = shlexSplit(raw)
    if (argv.length === 0) throw new Error('command 解析后为空')
  }
  const [executable, ...args] = argv
  if (!executable) throw new Error('command 缺少可执行文件名')
  return { shell: false, line: '', executable, args, cwd, env, timeoutMs, timeoutSeconds, parseJson }
}

async function runCommand(prepared: PreparedCommand, ctx: CommandRunContext, config: CommandConfig): Promise<CommandOutput> {
  const options: Record<string, unknown> = {
    ...(prepared.shell ? { command: prepared.line, shell: true } : { command: prepared.executable, args: prepared.args }),
    env: prepared.env,
    ...(prepared.cwd !== undefined ? { cwd: prepared.cwd } : {}),
    ...(prepared.timeoutMs !== undefined ? { timeoutMs: prepared.timeoutMs } : {}),
    signal: ctx.signal,
  }
  ctx.logger.info(`运行命令（shell=${prepared.shell}）: ${prepared.shell ? prepared.line : [prepared.executable, ...prepared.args].join(' ')}`)
  const result = await ctx.process.run(options)
  if (result.error) throw new Error(`命令启动失败: ${result.error}`)
  if (result.aborted || ctx.signal.aborted) throw new Error('命令执行已取消')
  if (result.timedOut) throw new Error(`命令执行超时（${prepared.timeoutSeconds}s）`)
  const success = result.exitCode === 0
  const output: CommandOutput = {
    returncode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    success,
    elapsed_ms: Math.round(typeof result.durationMs === 'number' ? result.durationMs : 0),
  }
  if (prepared.parseJson) output.json = parseLastLineJson(result.stdout)
  return output
}

export const commandNode: NodeDefinition<CommandConfig, CommandOutput> = {
  code: 'general.command',
  category: CATEGORY,
  displayName: '命令',
  description: '通过子进程运行命令（数组 argv 或 shlex 拆分的字符串，也可经 shell 执行），输出 returncode/stdout/stderr/success/elapsed_ms；非零退出码不抛错',
  version: NODE_VERSION,
  plugin: PLUGIN_META,
  outputsFromConfig: commandOutputsFromConfig,
  sideEffects: true,
  configSchema: {
    type: 'object',
    additionalProperties: false,
    title: '命令节点配置',
    required: ['command'],
    properties: {
      command: {
        anyOf: [
          { type: 'string', minLength: 1 },
          { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        ],
        title: '命令',
        description: '字符串或字符串数组。shell=false（默认）时：数组即 argv，字符串按 shlex 规则拆分。shell=true 时字符串整条交给平台 shell；数组会被安全转义后拼接',
        'x-help': '要执行的命令，如 echo hello；多个参数可逐项填写。',
      },
      shell: {
        type: 'boolean',
        title: '使用 shell',
        description: '默认 false（直接 spawn，不经过 shell）；true 时通过平台 shell 执行',
        'x-help': '默认关闭直接执行；开启后经系统 shell 运行，可用管道等语法。',
        default: false,
      },
      allow_shell_injection: {
        type: 'boolean',
        title: '允许 shell 元字符',
        description: '默认 false：shell=true 且 command 为字符串时，包含 ; & | ` $ ( ) { } < > 换行等危险字符会报错；设为 true 放行（旧字段，v1 按此规则执行）',
        'x-help': '默认关闭并拦截危险元字符；仅可信命令需要 shell 语法时开启。',
        default: false,
      },
      cwd: {
        type: 'string',
        title: '工作目录',
        description: '为空使用默认工作目录；填写时必须是资产根目录（EPS_ASSETS_DIR）内的相对路径，或位于资产根内的绝对路径',
        'x-help': '命令工作目录：相对代码资源目录，如 scripts；留空为根目录。',
      },
      env: {
        type: 'object',
        title: '环境变量',
        description: '字符串键值对（运行器已做 ${...} 模板插值）；另注入 EPS_JOB_CODE、EPS_RUN_SEQ、EPS_NODE_KEY、EPS_CHANNEL',
        'x-help': '附加环境变量（键值对）；值可用 ${params.x} 这类变量。',
      },
      timeout_seconds: {
        type: 'number',
        minimum: 0,
        title: '超时秒数',
        description: '默认 600；0 表示不额外计时（仅受运行器节点超时/取消信号约束）；超时抛错并终止进程树',
        'x-help': '超时秒数（默认 600）；0 表示不限时。',
        default: 600,
      },
      parse_stdout_json: {
        type: 'boolean',
        title: '解析 stdout JSON',
        description: '默认 false；开启后取 stdout 最后一行解析为 JSON 对象写入 json（解析失败为 null），并在 outputs 中声明 json',
        'x-help': '开启后把 stdout 最后一行解析为 JSON，供下游使用。',
        default: false,
      },
      test_mode: {
        type: 'string',
        enum: COMMAND_TEST_MODES,
        title: '测试通道模式',
        description: 'skip（默认，只返回预览不执行）或 run（测试通道真实执行；success=false 时返回 ok:false 判节点失败）',
        'x-help': 'skip 默认只预览不执行；run 会在试运行时真实执行命令。',
        default: 'skip',
      },
    },
  },
  docs: [
    '## 命令（general.command）',
    '',
    '兼容旧版配置字段：`command`（必填）、`shell`、`allow_shell_injection`、`cwd`、`env`、`timeout_seconds`、`parse_stdout_json`、`test_mode`。',
    '',
    '- `command` 可为字符串或字符串数组。`shell=false`（默认）时数组即 argv，字符串按 shlex 规则拆分（支持引号与反斜杠转义）；`shell=true` 时字符串整条交给平台 shell，数组按平台规则转义后拼接。',
    '- `allow_shell_injection` 默认 `false`：`shell=true` 且 `command` 为字符串时，含 `; & | $ ` 反引号括号重定向等危险字符会报错；设为 true 放行。',
    '- `cwd` 为空使用默认工作目录；填写时必须在资产根目录（`EPS_ASSETS_DIR`）内（相对路径禁止 `..`，绝对路径经 realpath 校验不能逃出资产根）。',
    '- `env` 为字符串键值对，自动注入 `EPS_JOB_CODE`、`EPS_RUN_SEQ`、`EPS_NODE_KEY`、`EPS_CHANNEL`。',
    '- `timeout_seconds` 默认 `600`（0 表示不额外计时）；超时、取消、spawn 失败会抛错并终止进程树。',
    '- 输出 `{ returncode, stdout, stderr, success, elapsed_ms }`；`parse_stdout_json` 默认 false，开启后取 stdout 最后一行解析为 JSON 对象写入 `json`（非对象/失败为 null），并把 `json` 加入产出声明。',
    '- **真实运行非零退出码不抛错**，照常返回 `returncode` 与 `success: false`，由下游判断；仅 spawn 失败、超时、取消抛错。',
    '- 测试通道（`dryRun`）：`test_mode` 默认 `skip` 只返回预览（不执行）；`run` 时真实执行命令，`success=false` 返回 `ok:false` 判节点失败。',
  ].join('\n'),
  validate(config, ctx) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => {
      issues.push({
        level: 'error',
        code: 'invalid-command-config',
        message,
        nodeKey: ctx.nodeKey,
        scope: 'node',
        ...(field ? { field } : {}),
      })
    }
    const command = config.command
    if (typeof command === 'string') {
      if (command.trim() === '') push('command 不能为空', 'command')
      else if (config.shell === true) {
        if (config.allow_shell_injection !== true && hasShellMetaCharacters(command)) {
          push('shell=true 且 allow_shell_injection=false 时 command 含 shell 危险字符（; & | $ ` 引号括号重定向等）', 'command')
        }
      } else {
        try {
          if (shlexSplit(command).length === 0) push('command 解析后为空', 'command')
        } catch (error) {
          push(errorMessage(error), 'command')
        }
      }
    } else if (Array.isArray(command)) {
      if (command.length === 0 || command.some((item) => typeof item !== 'string' || item === '')) {
        push('command 数组必须是非空字符串数组', 'command')
      }
    } else {
      push('command 必须是字符串或字符串数组', 'command')
    }
    if (config.shell !== undefined && typeof config.shell !== 'boolean') push('shell 必须是布尔值', 'shell')
    if (config.allow_shell_injection !== undefined && typeof config.allow_shell_injection !== 'boolean') {
      push('allow_shell_injection 必须是布尔值', 'allow_shell_injection')
    }
    if (config.cwd !== undefined) {
      if (typeof config.cwd !== 'string') push('cwd 必须是字符串', 'cwd')
      else if (config.cwd.trim() !== '' && !config.cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(config.cwd) && !isSafeAssetRelativePath(config.cwd.trim())) {
        push('cwd 必须是资产根目录内的安全相对路径（禁止 .. 与反斜杠）', 'cwd')
      }
    }
    if (config.env !== undefined && !isPlainObject(config.env)) push('env 必须是对象', 'env')
    if (config.timeout_seconds !== undefined && (typeof config.timeout_seconds !== 'number' || !Number.isFinite(config.timeout_seconds) || config.timeout_seconds < 0)) {
      push('timeout_seconds 必须是非负数字', 'timeout_seconds')
    }
    if (config.parse_stdout_json !== undefined && typeof config.parse_stdout_json !== 'boolean') {
      push('parse_stdout_json 必须是布尔值', 'parse_stdout_json')
    }
    if (config.test_mode !== undefined && !COMMAND_TEST_MODES.includes(config.test_mode)) {
      push(`test_mode 必须是 ${COMMAND_TEST_MODES.join('/')} 之一`, 'test_mode')
    }
    return issues
  },
  async dryRun(config, ctx): Promise<DryRunResult> {
    const logs: string[] = []
    const testMode: CommandTestMode = config.test_mode ?? 'skip'
    const runCtx = ctx as unknown as CommandRunContext
    let prepared: PreparedCommand
    try {
      prepared = prepareCommand(config, runCtx)
    } catch (error) {
      const message = errorMessage(error)
      logs.push(`[dryRun] ${message}`)
      return { ok: false, message, logs }
    }
    if (testMode === 'run') {
      logs.push(`[dryRun] test_mode=run，测试通道真实运行命令`)
      try {
        const output = await runCommand(prepared, runCtx, config)
        if (!output.success) {
          const message = `命令退出码 ${output.returncode === null ? 'null' : output.returncode}${output.stderr.trim() ? `: ${truncate(output.stderr.trim())}` : ''}`
          logs.push(`[dryRun] ${message}`)
          return { ok: false, message, output, logs }
        }
        return { ok: true, output, logs }
      } catch (error) {
        const message = errorMessage(error)
        logs.push(`[dryRun] 运行失败: ${message}`)
        return { ok: false, message, logs }
      }
    }
    const envKeys = Object.keys(isPlainObject(config.env) ? config.env : {})
    const preview = {
      dryRun: true,
      test_mode: 'skip',
      shell: prepared.shell,
      command: prepared.shell ? prepared.line : prepared.executable,
      args: prepared.shell ? [] : prepared.args,
      cwd: prepared.cwd ?? null,
      envKeys,
      timeout_seconds: prepared.timeoutSeconds,
      parse_stdout_json: prepared.parseJson,
    }
    logs.push(`[dryRun] test_mode=skip，跳过命令: ${prepared.shell ? prepared.line : [prepared.executable, ...prepared.args].join(' ')}`)
    ctx.logger.info(logs[0]!)
    return { ok: true, preview, output: preview, logs }
  },
  async execute(input, ctx): Promise<CommandOutput> {
    const config = input.config ?? ({} as CommandConfig)
    const runCtx = ctx as unknown as CommandRunContext
    const prepared = prepareCommand(config, runCtx)
    return await runCommand(prepared, runCtx, config)
  },
}
