import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { Command } from 'commander'
import {
  CliError,
  call,
  collectGlobalOptions,
  configPath,
  globalInstanceOption,
  globalOptionsSnapshot,
  loadConfig,
  parseJsonArg,
  print,
  resolveInstanceServerForLogin,
  selectedInstance,
  updateConfig,
  validateInstanceName,
  validateServerUrl,
} from './runtime.js'
import { builtinCliPluginRegistry } from './commands/index.js'
import { CLI_VERSION, compareVersions } from './version.js'

declare const __EPS_SKILL__: boolean | undefined

function addGlobalOptions(cmd: Command): Command {
  return cmd
    .option('--server <url>', 'Server base URL (env EPS_SERVER; default http://127.0.0.1:9434)')
    .option('--token <token>', 'Bearer access token (overrides stored token; env EPS_TOKEN is a fallback)')
    .option('--instance <name>', 'Named instance from ~/.eps/config.json (default current instance)')
}

function buildProgram(): Command {
  const program = addGlobalOptions(new Command())
  program
    .name('eps')
    .description('Agent-oriented EPScheduler CLI: JSON output, non-zero exit on error')
    .version(CLI_VERSION, '-V, --version', 'Print CLI version')
    .helpOption('-h, --help', 'Show help')
    .helpCommand('help [command]', 'Show help for a command')
    .hook('preAction', (thisCommand, actionCommand) => {
      collectGlobalOptions(actionCommand)
    })

  // --- kernel: serve (omitted from the bundled skill CLI) -----------------
  if (typeof __EPS_SKILL__ === 'undefined' || !__EPS_SKILL__) {
    program
      .command('serve')
      .description('Start an EPScheduler server in the foreground')
      .option('--host <host>', 'Listen host (env EPS_HOST; default 127.0.0.1)')
      .option('--port <port>', 'Listen port (env EPS_PORT; default 9434)')
      .option('--data-dir <dir>', 'Data directory (env EPS_DATA_DIR; default ./data)')
      .action(async (opts: { host?: string; port?: string; dataDir?: string }) => {
        const require = createRequire(import.meta.url)
        let entry: string
        try {
          const pkgJsonPath = require.resolve('@epscheduler/server/package.json')
          entry = join(dirname(pkgJsonPath), 'dist', 'index.js')
          if (!existsSync(entry)) throw new Error('missing dist/index.js')
        } catch {
          throw new CliError('Server entrypoint is not built. Run `pnpm --filter @epscheduler/server build`.')
        }
        const env = { ...process.env }
        if (opts.host) env.EPS_HOST = opts.host
        if (opts.port) env.EPS_PORT = opts.port
        if (opts.dataDir) env.EPS_DATA_DIR = resolve(opts.dataDir)
        const child = spawn(process.execPath, [entry], { stdio: 'inherit', env })
        await new Promise<void>((resolvePromise, reject) => {
          child.on('error', reject)
          child.on('exit', (code, signal) => {
            if (signal) resolvePromise()
            else if (code && code !== 0) reject(new CliError(`Server exited with code ${code}`))
            else resolvePromise()
          })
        })
      })
  }

  // --- kernel: login / health --------------------------------------------
  program
    .command('login')
    .description('Authenticate and store the access token in ~/.eps/config.json')
    .requiredOption('--username <username>', 'Username')
    .option('--password <password>', 'Password (or env EPS_PASSWORD)')
    .action(async (opts: { username: string; password?: string }) => {
      const password = opts.password ?? process.env.EPS_PASSWORD
      if (!password) throw new CliError('Missing password. Pass --password <password> or set EPS_PASSWORD.')
      const config = loadConfig()
      const rawName = globalInstanceOption() ?? config.current ?? 'default'
      const name = validateInstanceName(rawName)
      const server = resolveInstanceServerForLogin(name)
      const res = await call<{ user: unknown; accessToken: string }>(
        'POST',
        '/api/auth/login',
        { username: opts.username, password },
        { auth: false, expect: [200], serverOverride: server },
      )
      updateConfig((next) => {
        next.instances[name] = { server, accessToken: res.accessToken }
        if (!next.current) next.current = name
      })
      print({ server, instance: name, user: res.user, tokenStored: configPath() })
    })

  program
    .command('health')
    .description('Check server health (no authentication required)')
    .action(async () => {
      print(await call('GET', '/api/health', undefined, { auth: false, expect: [200] }))
    })

  // --- kernel: named instances --------------------------------------------
  const instance = program.command('instance').description('Manage named EPScheduler instances')
  instance
    .command('add <name>')
    .description('Validate a server URL and agent access token, then store the named instance')
    .option('--server <url>', 'Server base URL')
    .option('--token <token>', 'Agent access token (prefer --token-stdin when possible)')
    .option('--token-stdin', 'Read the agent access token from stdin')
    .option('--use', 'Make this the current instance')
    .option('--replace', 'Overwrite an existing instance with the same name')
    .action(async (name: string, opts: { server: string; token?: string; tokenStdin?: boolean; use?: boolean; replace?: boolean }) => {
      validateInstanceName(name)
      // --server/--token are also global flags; Commander may bind them on the root command.
      const captured = globalOptionsSnapshot()
      const rawServer = opts.server ?? captured.server
      if (!rawServer) throw new CliError('Missing --server <url>.')
      const server = validateServerUrl(rawServer)
      const explicitToken = opts.token ?? captured.token
      if (explicitToken !== undefined && opts.tokenStdin) throw new CliError('Use only one of --token or --token-stdin.')
      let token = explicitToken
      if (opts.tokenStdin) {
        try {
          token = readFileSync(0, 'utf8').trim()
        } catch {
          throw new CliError('Failed to read the agent access token from stdin.')
        }
      }
      if (!token) throw new CliError('Missing agent access token. Pass --token <token> or --token-stdin.')
      if (Object.hasOwn(loadConfig().instances, name) && !opts.replace) {
        throw new CliError(`Instance "${name}" already exists. Pass --replace to overwrite it.`)
      }
      const me = await call<{ user: { username: string; role: string } }>('GET', '/api/auth/me', undefined, {
        expect: [200],
        serverOverride: server,
        tokenOverride: token,
      })
      const current = updateConfig((config) => {
        if (Object.hasOwn(config.instances, name) && !opts.replace) {
          throw new CliError(`Instance "${name}" already exists. Pass --replace to overwrite it.`)
        }
        config.instances[name] = { server, accessToken: token }
        if (opts.use || !config.current || !Object.hasOwn(config.instances, config.current)) config.current = name
        return config.current === name
      })
      print({ name, server, current, user: me.user, config: configPath() })
    })
  instance
    .command('list')
    .description('List configured instances (tokens are never printed)')
    .action(() => {
      const config = loadConfig()
      const instances = Object.keys(config.instances)
        .sort()
        .map((name) => ({ name, server: config.instances[name]!.server, current: config.current === name }))
      print({ current: config.current ?? null, instances })
    })
  instance
    .command('use <name>')
    .description('Set the current instance')
    .action((name: string) => {
      const server = updateConfig((config) => {
        if (!Object.hasOwn(config.instances, name)) {
          throw new CliError(`Unknown instance "${name}". Run \`eps instance list\` to see configured instances.`)
        }
        config.current = name
        return config.instances[name]!.server
      })
      print({ current: name, server })
    })
  instance
    .command('remove <name>')
    .description('Remove a named instance')
    .action((name: string) => {
      const current = updateConfig((config) => {
        if (!Object.hasOwn(config.instances, name)) {
          throw new CliError(`Unknown instance "${name}". Run \`eps instance list\` to see configured instances.`)
        }
        delete config.instances[name]
        if (config.current === name) config.current = Object.keys(config.instances).sort()[0]
        return config.current ?? null
      })
      print({ removed: name, current })
    })

  // --- kernel: generic API escape hatch ------------------------------------
  program
    .command('api <method> <path>')
    .description('Call any EPScheduler HTTP API endpoint on the selected instance')
    .option('--body <json>', 'JSON request body')
    .action(async (methodRaw: string, path: string, opts: { body?: string }) => {
      const method = methodRaw.toUpperCase()
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        throw new CliError('method must be one of GET, POST, PUT, PATCH or DELETE.')
      }
      if (!path.startsWith('/')) throw new CliError('path must start with "/".')
      const body = opts.body === undefined ? undefined : parseJsonArg(opts.body, '--body')
      const result = await call(method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path, body, { any2xx: true })
      if (result === undefined) process.stdout.write('null\n')
      else print(result)
    })

  // --- kernel: skill update check ------------------------------------------
  const skill = program.command('skill').description('Manage the bundled EPScheduler agent skill')
  skill
    .command('check-update')
    .description('Compare this skill/CLI version with the skill manifest of the target instance')
    .option('--all', 'Check every configured instance')
    .action(async (opts: { all?: boolean }) => {
      type SkillManifest = { version: string; filename?: string; bytes?: number; sha256?: string; downloadUrl?: string }
      const check = async (server: string) => {
        const manifest = await call<SkillManifest>('GET', '/api/agent/skill/manifest', undefined, {
          auth: false,
          expect: [200],
          serverOverride: server,
        })
        const cmp = compareVersions(manifest.version, CLI_VERSION)
        return {
          latestVersion: manifest.version,
          updateAvailable: cmp > 0,
          ...(cmp < 0 ? { skillNewer: true } : {}),
          ...(manifest.downloadUrl ? { downloadUrl: manifest.downloadUrl.startsWith('http') ? manifest.downloadUrl : `${server}${manifest.downloadUrl}` } : {}),
        }
      }
      if (opts.all) {
        const config = loadConfig()
        const names = Object.keys(config.instances).sort()
        if (names.length === 0) throw new CliError('No instances configured. Run `eps instance add <name> --server <url> --token <token>` first.')
        const results: Array<Record<string, unknown>> = []
        for (const name of names) {
          const inst = config.instances[name]!
          const base = { name, server: inst.server, current: config.current === name }
          try {
            results.push({ ...base, ...(await check(inst.server)) })
          } catch (err) {
            results.push({ ...base, error: err instanceof Error ? err.message : String(err) })
          }
        }
        print({ skillVersion: CLI_VERSION, instances: results, updateAvailable: results.some((r) => r.updateAvailable === true) })
        return
      }
      const target = selectedInstance()
      print({ skillVersion: CLI_VERSION, instance: target.name, server: target.server, ...(await check(target.server)) })
    })

  // --- built-in CLI plugin command modules --------------------------------
  builtinCliPluginRegistry.registerCommands(program)

  // --- kernel: ext host ---------------------------------------------------
  program
    .command('ext [args...]')
    .description('List or run CLI commands contributed by enabled server plugins')
    .allowUnknownOption()
    .addHelpText(
      'after',
      [
        '',
        'Commands:',
        '  eps ext list [--json]                     List server plugin CLI commands',
        '  eps ext <pluginId> <command> [args...]    Run a server plugin CLI command',
        '',
        'Arguments after <pluginId> <command> are passed through unchanged; use `--` before values like --server or --token.',
        'Output is JSON; prefix `--json` to force JSON output for string results.',
      ].join('\n'),
    )
    .action(async (args: string[]) => {
      if (args[0] === 'list') {
        for (const arg of args.slice(1)) {
          if (arg !== '--json') throw new CliError(`Unexpected argument for "ext list": ${arg}. Usage: eps ext list [--json].`)
        }
        print(await call('GET', '/api/ext/commands'))
        return
      }
      let forceJson = false
      const rest = [...args]
      if (rest[0] === '--json') {
        forceJson = true
        rest.shift()
      }
      const [pluginId, command, ...pluginArgs] = rest
      if (!pluginId || !command || pluginId.startsWith('-') || command.startsWith('-')) {
        throw new CliError('Missing or invalid <pluginId> <command>. Usage: eps ext <pluginId> <command> [args...]; run `eps ext list` to list commands.')
      }
      const result = await call(
        'POST',
        `/api/ext/cli/${encodeURIComponent(pluginId)}/${encodeURIComponent(command)}`,
        { args: pluginArgs },
        { any2xx: true },
      )
      if (forceJson) {
        if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      } else {
        print(result)
      }
    })

  const builtinSummary = builtinCliPluginRegistry
    .list()
    .map((plugin) => `${plugin.pluginId} (${plugin.commands.join(', ')})`)
    .join('; ')
  program.addHelpText(
    'after',
    [
      '',
      `Built-in CLI plugins: ${builtinSummary}.`,
      'Discover server plugin commands with `eps ext list`; run them with `eps ext <pluginId> <command> [args...]`.',
    ].join('\n'),
  )

  return program
}

async function main(): Promise<void> {
  const program = buildProgram()
  // Commander exits itself for --help/--version; other errors are normalized below.
  program.exitOverride()
  try {
    await program.parseAsync(process.argv)
  } catch (err) {
    const e = err as { code?: string; message?: string; exitCode?: number }
    if (e && (e.code === 'commander.helpDisplayed' || e.code === 'commander.version' || e.code === 'commander.help')) return
    if (err instanceof CliError) {
      process.stderr.write(`Error: ${err.message}\n`)
      process.exitCode = 1
      return
    }
    if (e && typeof e.exitCode === 'number' && e.exitCode === 0) return
    process.stderr.write(`Error: ${e?.message ?? String(err)}\n`)
    process.exitCode = e?.exitCode && e.exitCode !== 0 ? e.exitCode : 1
  }
}

void main()
