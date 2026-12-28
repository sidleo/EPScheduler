import type { Component, Context } from 'cordis'
import { join } from 'node:path'
import type { AuthService, JobResourceArchiveInfo, JobsService, PluginHostRouteContext, RunnerService } from '@epscheduler/sdk'
import {
  AppError,
  BuiltinHttpResult,
  ERR,
  asObject,
  graphPlugin,
  hostRuntime,
  isPlainObject,
  jobsPlugin,
  parseBooleanQuery,
  parseId,
  parsePagination,
  requireBuiltinOwner,
  type BuiltinFeatureConfig,
  type Assets,
  type JobResources,
  type Jobs,
} from '@epscheduler/core'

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
    const jobs = runtime.getService<Jobs>('jobs')
    const jobResources = runtime.getService<JobResources>('jobResources')
    const assets = runtime.getService<Assets>('assets')
    const auth = runtime.getService<AuthService>('auth')
    const isAdmin = (c: PluginHostRouteContext): boolean => auth.can(c.user!.role, 'admin')
    /** Owner, authorized grantee, or administrator; other callers receive 404 so hidden jobs do not leak. */
    const visibleJobOr404 = (c: PluginHostRouteContext, code: string) => {
      const job = jobs.get(code)
      if (!job || (!isAdmin(c) && !jobs.isVisibleTo(code, c.user!.id))) throw ERR.notFound(`Job "${code}" not found`)
      return job
    }
    const archivedJobVisible = (c: PluginHostRouteContext, archive: JobResourceArchiveInfo): boolean => {
      if (isAdmin(c)) return true
      const manifest = isPlainObject(archive.manifest) ? archive.manifest : {}
      const job = isPlainObject(manifest.job) ? manifest.job : {}
      const hasOwnerField = Object.prototype.hasOwnProperty.call(job, 'owner_user_id')
      const ownerUserId = Number(job.owner_user_id)
      if (!hasOwnerField) {
        // Only pre-v5 archives with no owner column fall back to matching the stored free-text owner.
        try {
          const draft = typeof job.draft_json === 'string' ? JSON.parse(job.draft_json) : null
          return isPlainObject(draft) && typeof draft.owner === 'string' && draft.owner.trim() === c.user!.username
        } catch {
          return false
        }
      }
      if (!Number.isInteger(ownerUserId) || ownerUserId < 1) return false
      const owner = auth.getUser(ownerUserId)
      if (!owner) return false
      if (ownerUserId === c.user!.id) return true
      // Explicit grants are honored only while the job still has a valid owner account.
      const grants = Array.isArray(manifest.authorizations) ? manifest.authorizations : []
      return grants.some((grant) => isPlainObject(grant) && Number(grant.user_id) === c.user!.id)
    }
    // --- jobs / revisions / import-export ----------------------------------
    register('GET', '/api/jobs', 'read', 200, (c) => {
      const q = c.query
      const { page, size } = parsePagination(q)
      return jobs.list(
        {
          page,
          size,
          search: typeof q.search === 'string' ? q.search : undefined,
          group: typeof q.group === 'string' ? q.group : undefined,
          enabled: parseBooleanQuery(q.enabled, 'enabled'),
        },
        { userId: c.user!.id, isAdmin: isAdmin(c) },
      )
    })
    register('POST', '/api/jobs', 'edit', 201, (c) => {
      const body = asObject(c.body)
      const input: Record<string, unknown> = { code: body.code, name: body.name }
      if (body.description !== undefined) input.description = body.description
      if (body.group !== undefined) input.group = body.group
      return jobs.create(input as { code: string; name: string }, c.user!.username)
    })
    // Static routes MUST precede `/api/jobs/:code`.
    register('GET', '/api/jobs/assignable-users', 'read', 200, () => ({ items: jobs.listAssignableUsers() }))
    register('GET', '/api/jobs/resource-archives', 'read', 200, (c) => ({
      items: jobResources.listArchives().filter((archive) => archivedJobVisible(c, archive)),
    }))
    register('POST', '/api/jobs/resource-archives/:id/restore', 'edit', 200, async (c) => {
      const archiveId = c.params.id!
      const archive = jobResources.listArchives().find((item) => item.id === archiveId)
      if (!archive || !archivedJobVisible(c, archive)) {
        throw new AppError(404, 'job_resource_archive_not_found', `Resource archive "${archiveId}" not found`)
      }
      const result = await jobResources.restoreArchive(archiveId, c.user!.username)
      const job = jobs.get(result.jobCode)
      c.audit(c.user!.username, 'job.resource.restore', result.jobCode, { archiveId: result.archiveId, jobCode: result.jobCode, resourcesDigest: result.resourcesDigest, restoredFiles: result.restoredFiles, restoredRevisions: result.restoredRevisions }, c.ip)
      return { ...result, job: job ?? null }
    })
    register('GET', '/api/jobs/:code', 'read', 200, (c) => visibleJobOr404(c, c.params.code!))
    register('PUT', '/api/jobs/:code/access', 'read', 200, (c) => {
      const code = c.params.code!
      visibleJobOr404(c, code)
      const body = asObject(c.body)
      const input: { ownerUserId?: unknown; authorizedUserIds?: unknown } = {}
      if (body.ownerUserId !== undefined) input.ownerUserId = body.ownerUserId
      if (body.authorizedUserIds !== undefined) input.authorizedUserIds = body.authorizedUserIds
      // Jobs.setJobAccess re-checks visibility and ownership after acquiring the per-job lock.
      return jobs.setJobAccess(
        code,
        input as { ownerUserId?: number; authorizedUserIds?: number[] },
        c.user!.username,
        { userId: c.user!.id, isAdmin: isAdmin(c) },
      )
    })
    register('PUT', '/api/jobs/:code', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return jobs.saveDraft(c.params.code!, c.body as never, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
    })
    register('DELETE', '/api/jobs/:code', 'edit', 204, async (c) => {
      visibleJobOr404(c, c.params.code!)
      await jobs.remove(c.params.code!, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
      return undefined
    })
    register('POST', '/api/jobs/:code/validate', 'edit', 200, async (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = c.body
      let draft: Parameters<JobsService['validate']>[1]
      if (isPlainObject(body) && Object.keys(body).length > 0) draft = body as never
      else if (body !== undefined && body !== null && !isPlainObject(body)) throw ERR.invalidRequest('validate body must be a JobDraft object')
      return jobs.validate(c.params.code!, draft, c.user!.username)
    })
    register('POST', '/api/jobs/:code/publish', 'edit', 200, async (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = asObject(c.body)
      return jobs.publish(c.params.code!, body.message as string | undefined, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
    })
    register('GET', '/api/jobs/:code/revisions', 'read', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return { items: jobs.revisions(c.params.code!) }
    })
    register('POST', '/api/jobs/:code/rollback', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = asObject(c.body)
      if (body.revNo === undefined || body.revNo === null) throw ERR.invalidRequest('revNo is required')
      const revNo = parseId(body.revNo, 'revNo')
      return jobs.rollback(c.params.code!, revNo, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
    })
    register('POST', '/api/jobs/:code/enable', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return jobs.setEnabled(c.params.code!, true, c.user!.username)
    })
    register('POST', '/api/jobs/:code/disable', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return jobs.setEnabled(c.params.code!, false, c.user!.username)
    })
    register('GET', '/api/jobs/:code/webhook-token', 'run', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return { configured: jobs.getWebhookConfigured(c.params.code!) }
    })
    register('POST', '/api/jobs/:code/webhook-token/rotate', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      const webhookToken = jobs.rotateWebhookToken(c.params.code!, c.user!.username)
      return { webhookToken }
    })
    register('GET', '/api/jobs/:code/export', 'run', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      const include = c.query.include
      if (include === 'resources') return jobs.exportBundle(c.params.code!)
      return jobs.exportYaml(c.params.code!)
    })
    const importInput = (body: Record<string, unknown>): { yaml: string; resources: unknown } => {
      let yaml = body.yaml
      const directBundle = body.format === 'eps-job-bundle' && isPlainObject(body.definition) ? body : undefined
      const bundle = isPlainObject(body.bundle) ? body.bundle : directBundle
      const resources = body.resources !== undefined ? body.resources : bundle
      if (typeof yaml !== 'string' && bundle && isPlainObject(bundle.definition)) {
        const definition = { ...bundle.definition }
        if (typeof body.code === 'string' && body.code !== '') definition.code = body.code
        yaml = JSON.stringify(definition)
      }
      if (typeof yaml !== 'string') throw ERR.invalidRequest('yaml must be a string')
      return { yaml, resources }
    }
    register('POST', '/api/transfer/import/preview', 'edit', 200, async (c) => {
      const { yaml, resources } = importInput(asObject(c.body))
      return jobs.previewImport(yaml, c.user!.username, resources)
    })
    register('POST', '/api/transfer/import/apply', 'edit', 201, async (c) => {
      const body = asObject(c.body)
      const { yaml, resources } = importInput(body)
      if (body.apply !== undefined && typeof body.apply !== 'boolean') throw ERR.invalidRequest('apply must be a boolean')
      const apply = body.apply !== false
      if (!apply) return new BuiltinHttpResult(200, await jobs.previewImport(yaml, c.user!.username, resources))
      return jobs.applyImport(yaml, c.user!.username, true, resources)
    })

    // --- job-scoped resources ---------------------------------------------
    register('GET', '/api/jobs/:code/resources/files', 'read', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      return jobResources.listFiles(c.params.code!)
    })
    register('GET', '/api/jobs/:code/resources', 'read', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      if (typeof c.query.path !== 'string' || c.query.path === '') throw ERR.invalidRequest('path is required')
      return jobResources.readFile(c.params.code!, c.query.path)
    })
    register('PUT', '/api/jobs/:code/resources', 'edit', 200, async (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = asObject(c.body)
      if (typeof body.path !== 'string') throw ERR.invalidRequest('path is required')
      const expected = body.expectedSha256 === undefined ? null : body.expectedSha256
      if (expected !== null && typeof expected !== 'string') throw ERR.invalidRequest('expectedSha256 must be null or a SHA-256 string')
      const result = await jobs.putResource(c.params.code!, body.path, body.content as string, expected, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
      c.audit(c.user!.username, result.created ? 'job.resource.create' : 'job.resource.update', c.params.code!, { path: result.path, sha256: result.sha256, bytes: result.bytes }, c.ip)
      return result
    })
    register('DELETE', '/api/jobs/:code/resources', 'edit', 204, async (c) => {
      visibleJobOr404(c, c.params.code!)
      if (typeof c.query.path !== 'string' || c.query.path === '') throw ERR.invalidRequest('path is required')
      await jobs.deleteResource(c.params.code!, c.query.path, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
      c.audit(c.user!.username, 'job.resource.delete', c.params.code!, { path: c.query.path }, c.ip)
      return undefined
    })
    register('POST', '/api/jobs/:code/resources/migrate', 'edit', 200, (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = asObject(c.body)
      if (!Array.isArray(body.items)) throw new AppError(400, 'invalid_request', 'items must be a non-empty array')
      if (body.rewriteConfig !== undefined && typeof body.rewriteConfig !== 'boolean') throw ERR.invalidRequest('rewriteConfig must be a boolean')
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw ERR.invalidRequest('dryRun must be a boolean')
      const userId = c.user!.id
      const scoped = typeof assets.forUser === 'function' ? assets.forUser(userId) : undefined
      const personalRoot = scoped ? scoped.root : join(assets.root, 'users', String(userId))
      return jobs.migrateResources(c.params.code!, c.user!.username, userId, personalRoot, body.items as Array<{ fromPath: string; toPath?: string; expectedSha256?: string | null }>, body.rewriteConfig === true, body.dryRun === true, { userId: c.user!.id, isAdmin: isAdmin(c) })
    })
    register('POST', '/api/jobs/:code/copy', 'edit', 201, (c) => {
      visibleJobOr404(c, c.params.code!)
      const body = asObject(c.body)
      if (typeof body.code !== 'string' || body.code.trim() === '') throw ERR.invalidRequest('code is required')
      if (body.name !== undefined && typeof body.name !== 'string') throw ERR.invalidRequest('name must be a string')
      return jobs.copy(c.params.code!, body.code, body.name as string | undefined, c.user!.username, { userId: c.user!.id, isAdmin: isAdmin(c) })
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

export default jobsFeaturePlugin
