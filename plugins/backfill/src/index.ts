import type { Component, Context } from 'cordis'
import type { AuthService, BackfillRecord, BackfillRequest, BackfillService, JobsService, PluginHostRouteContext } from '@epscheduler/sdk'
import {
  ERR,
  asObject,
  backfillPlugin,
  hostRuntime,
  maskSecretParams,
  requireBuiltinOwner,
  type BuiltinFeatureConfig,
} from '@epscheduler/core'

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
    const auth = runtime.getService<AuthService>('auth')
    const isAdmin = (c: PluginHostRouteContext): boolean => auth.can(c.user!.role, 'admin')
    const assertJobVisible = (c: PluginHostRouteContext, code: string): void => {
      if (!isAdmin(c) && !(jobsService && jobsService.isVisibleTo(code, c.user!.id))) {
        throw ERR.notFound(`Job "${code}" not found`)
      }
    }
    const visibleBackfillOr404 = (c: PluginHostRouteContext, id: string): BackfillRecord => {
      const record = backfill.get(id)
      if (!record || (!isAdmin(c) && !(jobsService && jobsService.isVisibleTo(record.jobCode, c.user!.id)))) {
        throw ERR.notFound(`Backfill "${id}" not found`, 'backfill_not_found')
      }
      return record
    }
    const maskBackfill = (record: BackfillRecord): BackfillRecord => {
      const defs = jobsService?.get(record.jobCode)?.draft.variableDefs
      if (!Array.isArray(defs) || defs.length === 0) return record
      return { ...record, params: maskSecretParams(defs, record.params) }
    }
    register('POST', '/api/jobs/:code/backfill/plan', 'run', 200, (c) => {
      assertJobVisible(c, c.params.code!)
      const body = asObject(c.body)
      return backfill.plan(c.params.code!, body as unknown as BackfillRequest)
    })
    register('POST', '/api/jobs/:code/backfill', 'run', 201, async (c) => {
      assertJobVisible(c, c.params.code!)
      const body = asObject(c.body)
      return maskBackfill(await backfill.create(c.params.code!, body as unknown as BackfillRequest, c.user!.username))
    })
    register('GET', '/api/backfills', 'read', 200, (c) => {
      const visible = isAdmin(c) ? backfill.list() : backfill.list().filter((record) => jobsService?.isVisibleTo(record.jobCode, c.user!.id))
      return { items: visible.map(maskBackfill) }
    })
    register('GET', '/api/backfills/:id', 'read', 200, (c) => {
      const record = visibleBackfillOr404(c, c.params.id!)
      return maskBackfill(record)
    })
    register('POST', '/api/backfills/:id/cancel', 'run', 200, async (c) => {
      visibleBackfillOr404(c, c.params.id!)
      return maskBackfill(await backfill.cancel(c.params.id!, c.user!.username))
    })
  },
}

export default backfillFeaturePlugin
