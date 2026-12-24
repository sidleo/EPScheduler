import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { Command } from 'commander'
import { CliError, call, collectGlobalOptions, configPath, loadConfig, print, resolveServer, saveConfig } from './runtime.js'
import { builtinCliPluginRegistry } from './commands/index.js'

function addGlobalOptions(cmd: Command): Command {
  return cmd
    .option('--server <url>', 'Server base URL (env EPS_SERVER; default http://127.0.0.1:9434)')
    .option('--token <token>', 'Bearer access token (env EPS_TOKEN; overrides saved login token)')
}

function buildProgram(): Command {
  const program = addGlobalOptions(new Command())
  program
    .name('eps')
    .description('Agent-oriented EPScheduler CLI: JSON output, non-zero exit on error')
    .version('1.0.0', '-V, --version', 'Print CLI version')
    .helpOption('-h, --help', 'Show help')
    .helpCommand('help [command]', 'Show help for a command')
    .hook('preAction', (thisCommand, actionCommand) => {
      collectGlobalOptions(actionCommand)
    })

  // --- kernel: serve ------------------------------------------------------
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

  // --- kernel: login / health --------------------------------------------
  program
    .command('login')
    .description('Authenticate and store the access token in ~/.eps/config.json')
    .requiredOption('--username <username>', 'Username')
    .option('--password <password>', 'Password (or env EPS_PASSWORD)')
    .action(async (opts: { username: string; password?: string }) => {
      const password = opts.password ?? process.env.EPS_PASSWORD
      if (!password) throw new CliError('Missing password. Pass --password <password> or set EPS_PASSWORD.')
      const server = resolveServer()
      const res = await call<{ user: unknown; accessToken: string }>(
        'POST',
        '/api/auth/login',
        { username: opts.username, password },
        { auth: false, expect: [200], serverOverride: server },
      )
      const config = loadConfig()
      config.server = server
      config.accessToken = res.accessToken
      saveConfig(config)
      print({ server, user: res.user, tokenStored: configPath() })
    })

  program
    .command('health')
    .description('Check server health (no authentication required)')
    .action(async () => {
      print(await call('GET', '/api/health', undefined, { auth: false, expect: [200] }))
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
