import { resolve } from 'node:path'
import type { Command } from 'commander'
import { fetchPluginBundle } from '../fetch.js'
import { CliError, call, print } from '../runtime.js'
import type { BuiltinCliPlugin } from './registry.js'

/** Built-in plugin management (control plane) CLI plugin (`plugins`): the `plugin` command group. */
export const pluginsCliPlugin: BuiltinCliPlugin = {
  pluginId: 'plugins',
  displayName: 'Plugins',
  description: 'Install, enable, disable, roll back, and remove server plugins (admin)',
  commands: ['plugin'],
  canDisable: false,
  register(program: Command): void {
    // --- plugin ----------------------------------------------------------
    const plugin = program.command('plugin').description('Manage server plugins (admin)')

    plugin
      .command('list')
      .description('List built-in and installed plugins')
      .action(async () => {
        print(await call('GET', '/api/plugins'))
      })

    plugin
      .command('resolve')
      .description('Resolve a GitHub release into plugin candidates')
      .argument('<url>', 'GitHub repository URL')
      .option('--ref <ref>', 'Release tag or ref (default: latest release)')
      .action(async (url: string, opts: { ref?: string }) => {
        print(await call('POST', '/api/plugins/resolve', { url, ref: opts.ref }))
      })

    plugin
      .command('resolve-bundle')
      .description('Resolve an offline bundle stored on the server')
      .argument('<path>', 'Server-local bundle path (directory, .tgz, or .zip)')
      .action(async (path: string) => {
        print(await call('POST', '/api/plugins/resolve-bundle', { path: resolve(path) }))
      })

    plugin
      .command('fetch')
      .description('Download a GitHub release into a local offline bundle (no server required)')
      .argument('<url>', 'GitHub repository URL (https://github.com/<owner>/<repo>[/tree/<ref>])')
      .option('--ref <ref>', 'Release tag or commit SHA (default: latest release or URL /tree/<ref>)')
      .option('--out <dir>', 'Output directory (default: ./eps-plugin-bundle-<repo>-<ref>)')
      .option('--all', 'Download every package in the release (default unless --package is set)')
      .option('--package <name>', 'Download only this exact package (repeatable; default: all packages)', (value: string, previous: string[] = []) => previous.concat([value]))
      .option('--json', 'Print the fetch result as JSON')
      .action(async (url: string, opts: { ref?: string; out?: string; all?: boolean; package?: string[]; json?: boolean }) => {
        const result = await fetchPluginBundle({
          url,
          ref: opts.ref,
          out: opts.out,
          all: opts.all === true,
          packages: opts.package ?? [],
          env: process.env,
          cwd: process.cwd(),
        })
        if (opts.json) {
          print(result)
          return
        }
        for (const pkg of result.packages) {
          process.stdout.write(`${pkg.name}@${pkg.version} -> ${pkg.path} (sha256 ${pkg.sha256})\n`)
        }
        process.stdout.write(
          `Bundle written to ${result.outDir} (release ${result.release.tag || '-'}, commit ${result.release.commit}, ${result.packages.length} package${result.packages.length === 1 ? '' : 's'})\n`,
        )
      })

    plugin
      .command('install')
      .description('Install a plugin package from a GitHub release')
      .argument('<url>', 'GitHub repository URL')
      .requiredOption('--package <name>', 'Exact package name to install')
      .option('--ref <ref>', 'Release tag or ref (default: latest release)')
      .option('--commit <sha>', 'Expected release commit SHA (default: resolved commit)')
      .option('--sha256 <hex>', 'Expected tarball SHA-256 hex digest (default: resolved digest)')
      .option('-y, --yes', 'Confirm installing trusted plugin code')
      .action(
        async (
          url: string,
          opts: { package: string; ref?: string; commit?: string; sha256?: string; yes?: boolean },
        ) => {
          if (!opts.yes) throw new CliError('Installing executes trusted plugin code on the server. Re-run with --yes to confirm.')
          let commit = opts.commit
          let sha256 = opts.sha256
          if (!commit || !sha256) {
            const resolved = await call<{ release: { commit: string }; plugins: Array<{ name: string; sha256: string }> }>(
              'POST',
              '/api/plugins/resolve',
              { url, ref: opts.ref },
            )
            const candidate = resolved.plugins.find((p) => p.name === opts.package)
            if (!candidate) {
              const available = resolved.plugins.map((p) => p.name).join(', ') || 'none'
              throw new CliError(`Package "${opts.package}" is not part of the release. Available packages: ${available}.`)
            }
            commit = commit ?? resolved.release.commit
            sha256 = sha256 ?? candidate.sha256
          }
          print(await call('POST', '/api/plugins/install', { url, ref: opts.ref, package: opts.package, confirm: true, expected: { commit, sha256 } }))
        },
      )

    plugin
      .command('install-bundle')
      .description('Install a plugin package from an offline bundle stored on the server')
      .argument('<path>', 'Server-local bundle path (directory, .tgz, or .zip)')
      .requiredOption('--package <name>', 'Exact package name to install')
      .option('--sha256 <hex>', 'Expected tarball SHA-256 hex digest (default: resolved digest)')
      .option('--commit <sha>', 'Expected bundle index commit SHA (default: resolved commit)')
      .option('-y, --yes', 'Confirm installing trusted plugin code')
      .action(async (path: string, opts: { package: string; sha256?: string; commit?: string; yes?: boolean }) => {
        if (!opts.yes) throw new CliError('Installing executes trusted plugin code on the server. Re-run with --yes to confirm.')
        const absPath = resolve(path)
        let commit = opts.commit
        let sha256 = opts.sha256
        if (!commit || !sha256) {
          const resolved = await call<{ release: { commit: string }; plugins: Array<{ name: string; sha256: string }> }>(
            'POST',
            '/api/plugins/resolve-bundle',
            { path: absPath },
          )
          const candidate = resolved.plugins.find((p) => p.name === opts.package)
          if (!candidate) {
            const available = resolved.plugins.map((p) => p.name).join(', ') || 'none'
            throw new CliError(`Package "${opts.package}" is not part of the bundle. Available packages: ${available}.`)
          }
          commit = commit ?? resolved.release.commit
          sha256 = sha256 ?? candidate.sha256
        }
        print(
          await call('POST', '/api/plugins/install-bundle', {
            path: absPath,
            package: opts.package,
            confirm: true,
            expected: { commit, sha256 },
          }),
        )
      })

    plugin
      .command('enable')
      .description('Enable a plugin')
      .argument('<name>', 'Plugin package name')
      .action(async (name: string) => {
        print(await call('POST', '/api/plugins/enable', { name }))
      })

    plugin
      .command('disable')
      .description('Disable a plugin')
      .argument('<name>', 'Plugin package name')
      .action(async (name: string) => {
        print(await call('POST', '/api/plugins/disable', { name }))
      })

    plugin
      .command('rollback')
      .description('Roll back a plugin to an installed version')
      .argument('<name>', 'Plugin package name')
      .requiredOption('--version <version>', 'Installed version to activate')
      .action(async (name: string, opts: { version: string }) => {
        print(await call('POST', '/api/plugins/rollback', { name, version: opts.version }))
      })

    plugin
      .command('remove')
      .description('Remove an installed plugin')
      .argument('<name>', 'Plugin package name')
      .option('-y, --yes', 'Confirm removing the plugin')
      .action(async (name: string, opts: { yes?: boolean }) => {
        if (!opts.yes) throw new CliError('Re-run with --yes to remove the plugin.')
        await call('POST', '/api/plugins/remove', { name }, { expect: [204] })
        print({ removed: name })
      })
  },
}
