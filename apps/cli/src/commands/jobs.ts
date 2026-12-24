import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { Command } from 'commander'
import { CliError, call, parseJsonArg, parseParams, print } from '../runtime.js'
import type { BuiltinCliPlugin } from './registry.js'

function readLocalFile(path: string): string {
  if (!existsSync(path)) throw new CliError(`Invalid --file: file not found (${path}).`)
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    throw new CliError(`Invalid --file: cannot read file (${path}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

function validateSha(value: string): string {
  const sha = value.trim()
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new CliError(
      'Invalid --sha: expected a 64-character lowercase hex sha256. Read the current sha256 with `eps job resource list --job <code>` or `eps job resource get --job <code> --path <path>`.',
    )
  }
  return sha
}

function validateJobCode(value: string, flag: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new CliError(
      `Invalid ${flag}: expected 1-64 characters starting with a letter or digit, containing only letters, digits, ".", "_" or "-".`,
    )
  }
  return value
}

interface JobResourceBundle {
  format: string
  version: number
  definition: Record<string, unknown>
  resources: unknown[]
}

function readBundleFile(path: string): JobResourceBundle {
  const text = readLocalFile(path)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new CliError('Invalid --file: bundle is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError('Invalid --file: expected an eps-job-bundle JSON object.')
  }
  const bundle = parsed as Record<string, unknown>
  if (bundle.format !== 'eps-job-bundle') throw new CliError('Invalid --file: expected format "eps-job-bundle".')
  if (bundle.version !== 1) throw new CliError('Invalid --file: expected eps-job-bundle version 1.')
  if (!bundle.definition || typeof bundle.definition !== 'object' || Array.isArray(bundle.definition)) {
    throw new CliError('Invalid --file: bundle.definition must be an object.')
  }
  if (!Array.isArray(bundle.resources)) throw new CliError('Invalid --file: bundle.resources must be an array.')
  for (const [index, entry] of bundle.resources.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CliError(`Invalid --file: bundle.resources[${index}] must be an object.`)
    }
  }
  return {
    format: 'eps-job-bundle',
    version: 1,
    definition: bundle.definition as Record<string, unknown>,
    resources: bundle.resources,
  }
}

function resourceHint(err: unknown, hint: string): never {
  if (err instanceof CliError) throw new CliError(`${err.message} ${hint}`)
  throw err
}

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

    const resource = job.command('resource').description('Manage job-scoped resource files')

    resource
      .command('list')
      .description('List job resource files and the draft resourcesDigest')
      .requiredOption('--job <code>', 'Job code')
      .action(async (opts: { job: string }) => {
        print(await call('GET', `/api/jobs/${encodeURIComponent(opts.job)}/resources/files`))
      })

    resource
      .command('get')
      .description('Show one job resource (JSON including content and sha256)')
      .requiredOption('--job <code>', 'Job code')
      .requiredOption('--path <path>', 'Job resource path (for example jobs/etl.py)')
      .action(async (opts: { job: string; path: string }) => {
        const query = new URLSearchParams({ path: opts.path })
        try {
          print(await call('GET', `/api/jobs/${encodeURIComponent(opts.job)}/resources?${query.toString()}`))
        } catch (err) {
          if (err instanceof CliError && err.message.includes('[job_resource_not_found]')) {
            resourceHint(err, `Run \`eps job resource list --job ${opts.job}\` to list available resources.`)
          }
          throw err
        }
      })

    resource
      .command('put')
      .description('Create or update a text job resource in the job draft')
      .requiredOption('--job <code>', 'Job code')
      .requiredOption('--path <path>', 'Job resource path (for example jobs/etl.py)')
      .option('--file <path>', 'Read UTF-8 text content from a local file')
      .option('--content <text>', 'Inline UTF-8 text content')
      .option('--create', 'Create only; fail with 409 if the resource already exists (expectedSha256: null; default)')
      .option('--sha <sha256>', 'Expected current sha256 for an optimistic-concurrency update')
      .action(async (opts: { job: string; path: string; file?: string; content?: string; create?: boolean; sha?: string }) => {
        if ((opts.file === undefined) === (opts.content === undefined)) {
          throw new CliError('Provide exactly one of --file <path> or --content <text>.')
        }
        if (opts.create && opts.sha !== undefined) throw new CliError('Use only one of --create or --sha.')
        const content = opts.file !== undefined ? readLocalFile(opts.file) : opts.content!
        const expectedSha256 = opts.sha !== undefined ? validateSha(opts.sha) : null
        try {
          print(
            await call('PUT', `/api/jobs/${encodeURIComponent(opts.job)}/resources`, {
              path: opts.path,
              content,
              expectedSha256,
            }),
          )
        } catch (err) {
          if (err instanceof CliError && err.message.includes('[job_resource_conflict]')) {
            resourceHint(
              err,
              `Re-read the current resource with \`eps job resource get --job ${opts.job} --path ${opts.path}\`, then retry with --sha <sha256>.`,
            )
          }
          throw err
        }
      })

    resource
      .command('delete')
      .description('Delete a job resource from the job draft')
      .requiredOption('--job <code>', 'Job code')
      .requiredOption('--path <path>', 'Job resource path (for example jobs/etl.py)')
      .option('-y, --yes', 'Confirm deleting the job resource file')
      .action(async (opts: { job: string; path: string; yes?: boolean }) => {
        if (!opts.yes) {
          throw new CliError(`Refusing to delete job resource "${opts.path}" from job "${opts.job}" without confirmation. Re-run with --yes.`)
        }
        const query = new URLSearchParams({ path: opts.path })
        try {
          await call('DELETE', `/api/jobs/${encodeURIComponent(opts.job)}/resources?${query.toString()}`, undefined, {
            expect: [204],
          })
        } catch (err) {
          if (err instanceof CliError && err.message.includes('[job_resource_not_found]')) {
            resourceHint(err, `Run \`eps job resource list --job ${opts.job}\` to list available resources.`)
          }
          throw err
        }
        print({ job: opts.job, deleted: opts.path })
      })

    resource
      .command('migrate')
      .description('Copy personal resources into the job draft, optionally rewriting draft references')
      .requiredOption('--job <code>', 'Job code')
      .requiredOption('--from <path>', 'Personal resource path to copy (for example jobs/etl.py)')
      .option('--to <path>', 'Destination job-resource path (defaults to --from)')
      .option('--rewrite-config', 'Rewrite matching module_path/path references in the draft to job://<path>')
      .option('--dry-run', 'Validate and report the migration without copying or rewriting')
      .action(async (opts: { job: string; from: string; to?: string; rewriteConfig?: boolean; dryRun?: boolean }) => {
        const item: { fromPath: string; toPath?: string } = { fromPath: opts.from }
        if (opts.to !== undefined) item.toPath = opts.to
        print(
          await call('POST', `/api/jobs/${encodeURIComponent(opts.job)}/resources/migrate`, {
            items: [item],
            rewriteConfig: opts.rewriteConfig === true,
            dryRun: opts.dryRun === true,
          }),
        )
      })

    resource
      .command('export')
      .description('Export a job as a self-contained eps-job-bundle (definition plus job resources)')
      .requiredOption('--job <code>', 'Job code')
      .option('--out <file>', 'Write the bundle JSON to this file and print a summary (omit to print the bundle JSON to stdout)')
      .action(async (opts: { job: string; out?: string }) => {
        const job = validateJobCode(opts.job, '--job')
        if (opts.out !== undefined && opts.out.trim() === '') throw new CliError('Invalid --out: path must not be empty.')
        const bundle = await call<{ format: string; version: number; resources?: unknown[] }>(
          'GET',
          `/api/jobs/${encodeURIComponent(job)}/export?include=resources`,
        )
        if (opts.out === undefined) {
          print(bundle)
          return
        }
        try {
          writeFileSync(opts.out, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
        } catch (err) {
          throw new CliError(`Cannot write --out file (${opts.out}): ${err instanceof Error ? err.message : String(err)}`)
        }
        print({
          job,
          out: opts.out,
          format: bundle.format,
          version: bundle.version,
          resources: Array.isArray(bundle.resources) ? bundle.resources.length : 0,
        })
      })

    resource
      .command('import')
      .description('Import an eps-job-bundle JSON file (defaults to a preview; pass --apply to create the job)')
      .requiredOption('--file <bundle.json>', 'Path to an eps-job-bundle JSON file')
      .requiredOption('--code <new-code>', 'New job code (1-64 chars; starts with a letter or digit; letters, digits, ".", "_", "-")')
      .option('--preview', 'Validate the bundle and print an import preview (default; does not create the job)')
      .option('--apply', 'Create the new job and its resources from the bundle (mutating)')
      .action(async (opts: { file: string; code: string; preview?: boolean; apply?: boolean }) => {
        if (opts.preview && opts.apply) throw new CliError('Use only one of --preview or --apply.')
        const code = validateJobCode(opts.code, '--code')
        const bundle = readBundleFile(opts.file)
        if (opts.apply) {
          try {
            print(await call('POST', '/api/transfer/import/apply', { bundle, code, apply: true }))
          } catch (err) {
            if (
              err instanceof CliError &&
              (err.message.includes('[job_exists]') || err.message.includes('[conflict]'))
            ) {
              resourceHint(err, `Choose a different --code; job "${code}" already exists.`)
            }
            throw err
          }
          return
        }
        print(await call('POST', '/api/transfer/import/preview', { bundle, code }))
      })

    const archive = resource.command('archive').description('List and restore archived job resources')

    archive
      .command('list')
      .description('List archived job resource bundles')
      .option('--job <code>', 'Filter by job code')
      .action(async (opts: { job?: string }) => {
        const result = await call<unknown>('GET', '/api/jobs/resource-archives')
        if (opts.job === undefined) {
          print(result)
          return
        }
        const matches = (item: unknown): boolean => {
          if (!item || typeof item !== 'object') return false
          const record = item as Record<string, unknown>
          return (record.jobCode ?? record.job_code ?? record.job) === opts.job
        }
        if (Array.isArray(result)) {
          print(result.filter(matches))
          return
        }
        if (result && typeof result === 'object' && Array.isArray((result as { items?: unknown }).items)) {
          const record = result as Record<string, unknown>
          const items = (record.items as unknown[]).filter(matches)
          print({ ...record, items, total: items.length })
          return
        }
        print(result)
      })

    archive
      .command('restore')
      .description('Restore an archived job resource bundle (fails if the job code already exists)')
      .argument('<id>', 'Archive id')
      .action(async (id: string) => {
        try {
          const result = await call<unknown>(
            'POST',
            `/api/jobs/resource-archives/${encodeURIComponent(id)}/restore`,
            {},
          )
          print(result ?? { restored: id })
        } catch (err) {
          if (err instanceof CliError && err.message.includes('[job_resource_archive_exists]')) {
            resourceHint(err, 'Choose a different job code or remove the existing job before restoring.')
          }
          throw err
        }
      })
  },
}
