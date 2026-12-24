import type { Component, Context } from 'cordis'
import type { NodeRegistryService } from '@epscheduler/sdk'
import { buildRuntimeEnvironments } from './api.js'
import { ERR } from './errors.js'
import { hostRuntime, requireBuiltinOwner, type BuiltinFeatureConfig } from './feature-shared.js'

/** Built-in catalog plugin (`@epscheduler/plugin-catalog`, id catalog, requires nodes): nodetypes + runtime-environments routes. */
export const catalogFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-catalog-builtin',
  apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('catalog plugin', config)
    const runtime = hostRuntime(ctx, owner, (url) => (url.startsWith('/api/nodetypes') || url === '/api/runtime-environments' ? 'api:catalog' : undefined))
    const { register } = runtime
    const nodes = runtime.getService<NodeRegistryService>('nodes')
    // --- node catalog --------------------------------------------------------
    register('GET', '/api/nodetypes', 'read', 200, () => ({ items: nodes.listInfo() }))
    register('GET', '/api/nodetypes/:code', 'read', 200, (c) => {
      const info = nodes.getInfo(c.params.code!)
      if (!info) throw ERR.notFound(`Node type "${c.params.code}" not found`)
      return info
    })

    // --- runtime environments catalog for editor dropdowns ------------------
    register('GET', '/api/runtime-environments', 'read', 200, () => {
      try {
        return buildRuntimeEnvironments(process.env)
      } catch {
        const platformPython = process.platform === 'win32' ? 'python' : 'python3'
        return {
          python: [{ label: `默认 Python（${platformPython}）`, value: '', command: platformPython, isDefault: true }],
          node: [{ label: `默认 Node.js（${process.version}）`, value: '', command: process.execPath, isDefault: true }],
        }
      }
    })
  },
}
