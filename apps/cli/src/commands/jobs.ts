import { existsSync, readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { CliError, call, parseJsonArg, parseParams, print } from '../runtime.js'
import type { BuiltinCliPlugin } from './registry.js'

/** Built-in jobs CLI plugin (`jobs`): the `job` command group. */
export const jobsCliPlugin: BuiltinCliPlugin = {
  pluginId: 'jobs',
  displayName: 'Jobs',
  description: 'Create, validate, publish, enable, disable, run, and delete jobs',
  commands: ['job'],
  canDisable: true,
  register(program: Command): void {
    const job = program.command('job').description('Manage jobs')

    job
      .command('list')
      .description('List jobs')
      .option('--search <text>', 'Filter by substring of code, name, description, group, owner, or tags')
      .option('--group <group>', 'Filter by exact group')
      .option('--enabled <true|false>', 'Filter by enabled state')
      .option('--page <n>', 'Page number, 1-based', '1')
      .option('--size <n>', 'Page size', '20')
      .action(async (opts: { search?: string; group?: string; enabled?: string; page: string; size: string }) => {
        const q = new URLSearchParams()
        q.set('page', opts.page)
        q.set('size', opts.size)
        if (opts.search) q.set('search', opts.search)
        if (opts.group) q.set('group', opts.group)
        if (opts.enabled) q.set('enabled', opts.enabled)
        print(await call('GET', `/api/jobs?${q.toString()}`))
      })

    job
      .command('get')
      .description('Show one job')
      .argument('<code>', 'Job code')
      .action(async (code: string) => {
        print(await call('GET', `/api/jobs/${encodeURIComponent(code)}`))
      })

    job
      .command('create')
      .description('Create a job with an empty manual draft')
      .requiredOption('--code <code>', 'Unique job code (1-64 chars; starts with a letter or digit; letters, digits, ".", "_", "-")')
      .requiredOption('--name <name>', 'Job display name')
      .option('--description <text>', 'Description')
      .option('--group <group>', 'Group name')
      .action(async (opts: { code: string; name: string; description?: string; group?: string }) => {
        print(await call('POST', '/api/jobs', opts))
      })

    job
      .command('validate')
      .description('Validate a job draft')
      .argument('<code>', 'Job code')
      .option('--file <path>', 'Path to a JobDraft JSON object; omit to validate the saved draft')
      .action(async (code: string, opts: { file?: string }) => {
        let body: unknown = {}
        if (opts.file) {
          if (!existsSync(opts.file)) throw new CliError(`Invalid --file: file not found (${opts.file}).`)
          const draft = parseJsonArg(readFileSync(opts.file, 'utf8'), '--file')
          if (!draft || typeof draft !== 'object') throw new CliError('Invalid --file: expected a JSON object.')
          body = draft
        }
        print(await call('POST', `/api/jobs/${encodeURIComponent(code)}/validate`, body))
      })

    job
      .command('publish')
      .description('Publish the saved draft as a new immutable revision')
      .argument('<code>', 'Job code')
      .option('--message <text>', 'Revision message')
      .action(async (code: string, opts: { message?: string }) => {
        print(await call('POST', `/api/jobs/${encodeURIComponent(code)}/publish`, opts.message !== undefined ? { message: opts.message } : {}))
      })

    job
      .command('enable')
      .description('Enable a job')
      .argument('<code>', 'Job code')
      .action(async (code: string) => {
        print(await call('POST', `/api/jobs/${encodeURIComponent(code)}/enable`, {}))
      })

    job
      .command('disable')
      .description('Disable a job')
      .argument('<code>', 'Job code')
      .action(async (code: string) => {
        print(await call('POST', `/api/jobs/${encodeURIComponent(code)}/disable`, {}))
      })

    job
      .command('run')
      .description('Start a test or real run')
      .argument('<code>', 'Job code')
      .option('--mode <test|real>', 'Run mode: test or real', 'test')
      .option('--params <json>', 'Run parameters as a JSON object')
      .option('--params-file <path>', 'Path to a JSON object with run parameters (mutually exclusive with --params)')
      .action(async (code: string, opts: { mode: string; params?: string; paramsFile?: string }) => {
        if (opts.mode !== 'test' && opts.mode !== 'real') throw new CliError('Invalid --mode: expected "test" or "real".')
        const params = parseParams(opts)
        print(await call('POST', `/api/jobs/${encodeURIComponent(code)}/runs`, { mode: opts.mode, params: params ?? {} }))
      })

    job
      .command('delete')
      .description('Delete a disabled job')
      .argument('<code>', 'Job code')
      .action(async (code: string) => {
        await call('DELETE', `/api/jobs/${encodeURIComponent(code)}`, undefined, { expect: [204] })
        print({ deleted: code })
      })
  },
}
