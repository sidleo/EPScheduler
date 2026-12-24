import type { Component, Context } from 'cordis'
import type { JobsService, PluginHostRouteContext, RunnerService } from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { graphPlugin } from './graph.js'
import { jobsPlugin } from './jobs.js'
import { isPlainObject, parsePagination } from './util.js'
import {
  BuiltinHttpResult,
  asObject,
  hostRuntime,
  parseBooleanQuery,
  parseId,
  requireBuiltinOwner,
  type BuiltinFeatureConfig,
} from './feature-shared.js'

/** Built-in jobs plugin (`@epscheduler/plugin-jobs`, id jobs, requires nodes+assets): graph/jobs services + jobs/transfer/webhooks routes. */
export const jobsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-jobs-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('jobs plugin', config)
    const hostVersion = config.hostVersion ?? '1.0.0'
    const defaultTimezone = config.defaultTimezone ?? 'Asia/Shanghai'
    await ctx.plugin(graphPlugin)
    await ctx.plugin(jobsPlugin, { hostVersion, defaultTimezone })
    const runtime = hostRuntime(ctx, owner, (url) =>
      ['/webhook/:token', '/api/webhooks/:token', '/api/hooks/:token'].includes(url) ? 'api:webhooks' : undefined,
    )
    const { register } = runtime
    const jobs = runtime.getService<JobsService>('jobs')
    const getJobOr404 = (code: string) => {
      const job = jobs.get(code)
      if (!job) throw ERR.notFound(`Job "${code}" not found`)
      return job
    }
    // --- jobs / revisions / import-export ----------------------------------
    register('GET', '/api/jobs', 'read', 200, (c) => {
      const q = c.query
      const { page, size } = parsePagination(q)
      return jobs.list({
        page,
        size,
        search: typeof q.search === 'string' ? q.search : undefined,
        group: typeof q.group === 'string' ? q.group : undefined,
        enabled: parseBooleanQuery(q.enabled, 'enabled'),
      })
    })
    register('POST', '/api/jobs', 'edit', 201, (c) => {
      const body = asObject(c.body)
      const input: Record<string, unknown> = { code: body.code, name: body.name }
      if (body.description !== undefined) input.description = body.description
      if (body.group !== undefined) input.group = body.group
      return jobs.create(input as { code: string; name: string }, c.user!.username)
    })
    register('GET', '/api/jobs/:code', 'read', 200, (c) => getJobOr404(c.params.code!))
    register('PUT', '/api/jobs/:code', 'edit', 200, (c) => jobs.saveDraft(c.params.code!, c.body as never, c.user!.username))
    register('DELETE', '/api/jobs/:code', 'edit', 204, (c) => {
      jobs.remove(c.params.code!, c.user!.username)
      return undefined
    })
    register('POST', '/api/jobs/:code/validate', 'edit', 200, async (c) => {
      const body = c.body
      let draft: Parameters<JobsService['validate']>[1]
      if (isPlainObject(body) && Object.keys(body).length > 0) draft = body as never
      else if (body !== undefined && body !== null && !isPlainObject(body)) throw ERR.invalidRequest('validate body must be a JobDraft object')
      return jobs.validate(c.params.code!, draft, c.user!.username)
    })
    register('POST', '/api/jobs/:code/publish', 'edit', 200, async (c) => {
      const body = asObject(c.body)
      return jobs.publish(c.params.code!, body.message as string | undefined, c.user!.username)
    })
    register('GET', '/api/jobs/:code/revisions', 'read', 200, (c) => {
      getJobOr404(c.params.code!)
      return { items: jobs.revisions(c.params.code!) }
    })
    register('POST', '/api/jobs/:code/rollback', 'edit', 200, (c) => {
      const body = asObject(c.body)
      if (body.revNo === undefined || body.revNo === null) throw ERR.invalidRequest('revNo is required')
      const revNo = parseId(body.revNo, 'revNo')
      return jobs.rollback(c.params.code!, revNo, c.user!.username)
    })
    register('POST', '/api/jobs/:code/enable', 'edit', 200, (c) => jobs.setEnabled(c.params.code!, true, c.user!.username))
    register('POST', '/api/jobs/:code/disable', 'edit', 200, (c) => jobs.setEnabled(c.params.code!, false, c.user!.username))
    register('GET', '/api/jobs/:code/webhook-token', 'run', 200, (c) => {
      getJobOr404(c.params.code!)
      return { configured: jobs.getWebhookConfigured(c.params.code!) }
    })
    register('POST', '/api/jobs/:code/webhook-token/rotate', 'edit', 200, (c) => {
      getJobOr404(c.params.code!)
      const webhookToken = jobs.rotateWebhookToken(c.params.code!, c.user!.username)
      return { webhookToken }
    })
    register('GET', '/api/jobs/:code/export', 'run', 200, (c) => jobs.exportYaml(c.params.code!))
    register('POST', '/api/transfer/import/preview', 'edit', 200, async (c) => {
      const body = asObject(c.body)
      if (typeof body.yaml !== 'string') throw ERR.invalidRequest('yaml must be a string')
      return jobs.previewImport(body.yaml, c.user!.username)
    })
    register('POST', '/api/transfer/import/apply', 'edit', 201, async (c) => {
      const body = asObject(c.body)
      if (typeof body.yaml !== 'string') throw ERR.invalidRequest('yaml must be a string')
      if (body.apply !== undefined && typeof body.apply !== 'boolean') throw ERR.invalidRequest('apply must be a boolean')
      const apply = body.apply !== false
      if (!apply) return new BuiltinHttpResult(200, await jobs.previewImport(body.yaml, c.user!.username))
      return jobs.applyImport(body.yaml, c.user!.username, true)
    })

    // --- webhooks (public, original URLs) ----------------------------------
    const webhookHandler = async (c: PluginHostRouteContext) => {
      const found = jobs.findJobByWebhookToken(c.params.token!)
      if (!found) throw ERR.notFound('Webhook not found')
      let params: Record<string, unknown> = {}
      if (c.body !== undefined && c.body !== null) {
        if (!isPlainObject(c.body)) throw ERR.invalidRequest('Webhook body must be a JSON object')
        params = c.body
      }
      const runner = runtime.getOptionalService<RunnerService>('runner')
      if (!runner) throw new AppError(409, 'plugin.dependency_unavailable', 'Cannot trigger webhook: plugin "runs" is disabled', { missing: ['runs'] })
      const detail = await runner.startRun({
        jobCode: found.code,
        mode: 'real',
        triggerType: 'webhook',
        params,
        actor: 'webhook',
      })
      c.audit('webhook', 'webhook.trigger', found.code, { jobCode: found.code, runSeq: detail.runSeq }, c.ip)
      return runtime.extensions.reply(201, detail)
    }
    for (const path of ['/webhook/:token', '/api/webhooks/:token', '/api/hooks/:token']) {
      register('POST', path, 'public', 201, webhookHandler)
    }
  },
}
