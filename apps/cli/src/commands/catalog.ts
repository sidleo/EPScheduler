import type { Command } from 'commander'
import { call, print } from '../runtime.js'
import type { BuiltinCliPlugin } from './registry.js'

/** Built-in catalog CLI plugin (`catalog`): the `nodetypes` command. */
export const catalogCliPlugin: BuiltinCliPlugin = {
  pluginId: 'catalog',
  displayName: 'Catalog',
  description: 'List node types and show one by code',
  commands: ['nodetypes'],
  canDisable: true,
  register(program: Command): void {
    program
      .command('nodetypes')
      .description('List node types, or show one by code')
      .argument('[code]', 'Node type code; omit to list all')
      .action(async (code?: string) => {
        if (code) print(await call('GET', `/api/nodetypes/${encodeURIComponent(code)}`))
        else print(await call('GET', '/api/nodetypes'))
      })
  },
}
