import type { Command } from 'commander'
import { call, print } from '../runtime.js'
import type { BuiltinCliPlugin } from './registry.js'

/** Built-in runs CLI plugin (`runs`): the `run` command group. */
export const runsCliPlugin: BuiltinCliPlugin = {
  pluginId: 'runs',
  displayName: 'Runs',
  description: 'List, inspect, stop, and retry job runs',
  commands: ['run'],
  canDisable: true,
  register(program: Command): void {
    const run = program.command('run').description('Inspect and control runs')

    run
      .command('list')
      .description('List runs')
      .option('--job <jobCode>', 'Filter by exact job code')
      .option('--page <n>', 'Page number, 1-based', '1')
      .option('--size <n>', 'Page size', '20')
      .action(async (opts: { job?: string; page: string; size: string }) => {
        const q = new URLSearchParams()
        q.set('page', opts.page)
        q.set('size', opts.size)
        if (opts.job) q.set('jobCode', opts.job)
        print(await call('GET', `/api/runs?${q.toString()}`))
      })

    run
      .command('get')
      .description('Show one run')
      .argument('<jobCode>', 'Job code')
      .argument('<runSeq>', 'Run sequence number')
      .action(async (jobCode: string, runSeq: string) => {
        print(await call('GET', `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(runSeq)}`))
      })

    run
      .command('log')
      .description('Print a node run log (plain text)')
      .argument('<jobCode>', 'Job code')
      .argument('<runSeq>', 'Run sequence number')
      .argument('<nodeKey>', 'Node key')
      .action(async (jobCode: string, runSeq: string, nodeKey: string) => {
        const res = await call<{ text: string }>(
          'GET',
          `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(runSeq)}/nodes/${encodeURIComponent(nodeKey)}/log`,
        )
        print(res.text)
      })

    run
      .command('stop')
      .description('Stop a pending or running run')
      .argument('<jobCode>', 'Job code')
      .argument('<runSeq>', 'Run sequence number')
      .action(async (jobCode: string, runSeq: string) => {
        print(await call('POST', `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(runSeq)}/stop`, {}))
      })

    run
      .command('retry')
      .description('Retry failed nodes of a run')
      .argument('<jobCode>', 'Job code')
      .argument('<runSeq>', 'Run sequence number')
      .action(async (jobCode: string, runSeq: string) => {
        print(await call('POST', `/api/runs/${encodeURIComponent(jobCode)}/${encodeURIComponent(runSeq)}/retry-failed`, {}))
      })
  },
}
