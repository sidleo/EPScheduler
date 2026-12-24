import type { Component, Context } from 'cordis'
import type { AlertsService } from '@epscheduler/sdk'
import { alertsPlugin } from './alerts.js'
import { ERR } from './errors.js'
import { hostRuntime, requireBuiltinOwner, type BuiltinFeatureConfig } from './feature-shared.js'

/** Built-in alerts plugin (`@epscheduler/plugin-alerts`, id alerts): ctx.alerts + /api/alerts routes. */
export const alertsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-alerts-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('alerts plugin', config)
    await ctx.plugin(alertsPlugin, { dataDir: config.dataDir, staleAfterSeconds: config.staleAfterSeconds })
    const runtime = hostRuntime(ctx, owner, () => 'api:alerts')
    const { register } = runtime
    const alerts = runtime.getService<AlertsService>('alerts')
    register('GET', '/api/alerts', 'read', 200, (c) => {
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      return alerts.read(provider ? { provider } : undefined)
    })
    register('POST', '/api/alerts/:key/ack', 'run', 200, async (c) => {
      const key = c.params.key
      if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
        throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
      }
      const raw = c.query.provider
      const provider = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      const ack = await alerts.ack(key, c.user!.username, provider ? { provider } : undefined)
      c.audit(c.user!.username, 'alert.ack', key, { key, by: ack.by, at: ack.at }, c.ip)
      return { key, ack }
    })
  },
}
