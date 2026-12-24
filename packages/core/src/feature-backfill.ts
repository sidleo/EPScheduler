import type { Component, Context } from 'cordis'
import type { BackfillRecord, BackfillRequest, BackfillService, JobsService } from '@epscheduler/sdk'
import { backfillPlugin } from './backfill.js'
import { ERR } from './errors.js'
import { asObject, hostRuntime, requireBuiltinOwner, type BuiltinFeatureConfig } from './feature-shared.js'
import { maskSecretParams } from './variable-defs.js'

/** Built-in backfill plugin (`@epscheduler/plugin-backfill`, id backfill, requires jobs+runs): batch service + /api/backfills routes. */
export const backfillFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-backfill-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('backfill plugin', config)
    await ctx.plugin(backfillPlugin)
    const runtime = hostRuntime(ctx, owner, () => 'api:backfill')
    const { register } = runtime
    const backfill = runtime.getService<BackfillService>('backfill')
    const jobsService = runtime.getOptionalService<JobsService>('jobs')
    const maskBackfill = (record: BackfillRecord): BackfillRecord => {
      const defs = jobsService?.get(record.jobCode)?.draft.variableDefs
      if (!Array.isArray(defs) || defs.length === 0) return record
      return { ...record, params: maskSecretParams(defs, record.params) }
    }
    register('POST', '/api/jobs/:code/backfill/plan', 'run', 200, (c) => {
      const body = asObject(c.body)
      return backfill.plan(c.params.code!, body as unknown as BackfillRequest)
    })
    register('POST', '/api/jobs/:code/backfill', 'run', 201, async (c) => {
      const body = asObject(c.body)
      return maskBackfill(await backfill.create(c.params.code!, body as unknown as BackfillRequest, c.user!.username))
    })
    register('GET', '/api/backfills', 'read', 200, () => ({ items: backfill.list().map(maskBackfill) }))
    register('GET', '/api/backfills/:id', 'read', 200, (c) => {
      const record = backfill.get(c.params.id!)
      if (!record) throw ERR.notFound(`Backfill "${c.params.id}" not found`, 'backfill_not_found')
      return maskBackfill(record)
    })
    register('POST', '/api/backfills/:id/cancel', 'run', 200, async (c) => {
      return maskBackfill(await backfill.cancel(c.params.id!, c.user!.username))
    })
  },
}
