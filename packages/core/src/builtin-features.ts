import type { Component, Context } from 'cordis'
import type {
  AssetsService,
  Capability,
  JobsService,
  NodeRegistryService,
  PluginExtensionsService,
  PluginHostRouteContext,
  PluginRuntimeInfo,
  RunnerService,
  BackfillService,
  BackfillRequest,
  BackfillRecord,
} from '@epscheduler/sdk'
import { isPluginExtensionResponse } from '@epscheduler/sdk'
import { assetsPlugin, type CodeAssetListResult, type CodeAssetReadResult, type CodeAssetWriteResult } from './assets.js'
import { buildRuntimeEnvironments } from './api.js'
import { AppError, ERR } from './errors.js'
import { graphPlugin } from './graph.js'
import { jobsPlugin } from './jobs.js'
import { processPlugin } from './process.js'
import { runnerPlugin } from './runner.js'
import { backfillPlugin } from './backfill.js'
import { readAlertsView, resolveWatchdogStateFile, writeAlertAck } from './alerts.js'
import { maskSecretParams } from './variable-defs.js'
import { secretsPlugin } from './secrets.js'
import { isPlainObject, parsePagination } from './util.js'

/** Shared config shape merged with `{ epsPlugin }` by the plugin manager for built-in components. */
export interface BuiltinFeatureConfig {
  epsPlugin?: PluginRuntimeInfo
  dir?: string
  hostVersion?: string
  defaultTimezone?: string
  /** Resolved data directory (used to locate the default watchdog state file next to it). */
  dataDir?: string
}

export interface CodeAssetsService extends AssetsService {
  forUser(userId?: number): CodeAssetsService
  readCodeAsset(relativePath: string): CodeAssetReadResult
  listCodeAssets(): CodeAssetListResult
  writeCodeAsset(relativePath: string, content: string, expectedSha256: string | null): CodeAssetWriteResult
  deleteCodeAsset(relativePath: string): void
}

export class BuiltinHttpResult {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

function asObject(body: unknown, what = 'request body'): Record<string, unknown> {
  if (body === undefined || body === null) return {}
  if (!isPlainObject(body)) throw ERR.invalidRequest(`${what} must be a JSON object`)
  return body
}

function parseId(value: unknown, field = 'id'): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) throw ERR.invalidRequest(`${field} must be a positive integer`)
  return n
}

function parseBooleanQuery(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === '') return undefined
  if (value === true || value === 'true' || value === '1') return true
  if (value === false || value === 'false' || value === '0') return false
  throw ERR.invalidRequest(`${field} must be true or false`)
}


interface HostRuntime {
  extensions: PluginExtensionsService
  getService: <T>(name: string) => T
  getOptionalService: <T>(name: string) => T | undefined
  register: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    capability: Capability | 'public',
    defaultStatus: number,
    handler: (c: PluginHostRouteContext) => unknown | Promise<unknown>,
  ) => void
}

function hostRuntime(ctx: Context, owner: PluginRuntimeInfo, resolveComponent?: (url: string) => string | undefined): HostRuntime {
  const getOptionalService = <T>(name: string): T | undefined => {
    try {
      const getter = (ctx as unknown as { get?: (n: string) => unknown }).get
      const value = typeof getter === 'function' ? getter.call(ctx, name) : undefined
      return value as T | undefined
    } catch {
      return undefined
    }
  }
  const getService = <T>(name: string): T => {
    const value = getOptionalService<T>(name)
    if (!value) throw new Error(`built-in plugin requires service "${name}"`)
    return value
  }
  const extensions = getService<PluginExtensionsService>('extensions')
  const register: HostRuntime['register'] = (method, url, capability, defaultStatus, handler) => {
    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method,
        url,
        capability,
        ...(resolveComponent?.(url) ? { component: resolveComponent(url) } : {}),
        handler: async (c: PluginHostRouteContext) => {
          const result = await handler(c)
          if ((c.reply as { sent?: boolean }).sent) return result
          if (isPluginExtensionResponse(result)) return result
          if (result instanceof BuiltinHttpResult) return extensions.reply(result.status, result.body)
          if (defaultStatus === 204) return extensions.reply(204)
          if (result === undefined) return extensions.reply(defaultStatus)
          return extensions.reply(defaultStatus, result)
        },
      }),
    )
  }
  return { extensions, getService, getOptionalService, register }
}

function requireBuiltinOwner(componentName: string, config: BuiltinFeatureConfig | undefined): PluginRuntimeInfo {
  const owner = config?.epsPlugin
  if (!owner || owner.builtin !== true) throw new Error(`${componentName} requires a built-in runtime config`)
  return owner
}

/** Built-in assets plugin (`@epscheduler/plugin-assets`, id assets, canDisable true): assets service + /api/assets/code. */
export const assetsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-assets-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('assets plugin', config)
    await ctx.plugin(assetsPlugin, { dir: config.dir ?? '' })
    const runtime = hostRuntime(ctx, owner)
    const { register } = runtime
    const assets = runtime.getService<CodeAssetsService>('assets')
    // --- per-user code assets (online editor/file manager) ------------------
    // All authenticated roles manage only their own personal scope; the legacy base root is
    // never served by these routes. Component gating stays on the assets plugin (`api:assets`).
    register('GET', '/api/assets/code', 'read', 200, (c) => {
      const q = c.query
      if (typeof q.path !== 'string') throw ERR.invalidRequest('path query parameter is required')
      return assets.forUser(c.user!.id).readCodeAsset(q.path)
    })
    register('GET', '/api/assets/code/files', 'read', 200, (c) => assets.forUser(c.user!.id).listCodeAssets())
    register('PUT', '/api/assets/code', 'read', 200, (c) => {
      const body = asObject(c.body)
      if (typeof body.path !== 'string') throw ERR.invalidRequest('path must be a string')
      if (typeof body.content !== 'string') throw ERR.invalidRequest('content must be a string')
      if (!Object.prototype.hasOwnProperty.call(body, 'expectedSha256')) {
        throw ERR.invalidRequest('expectedSha256 is required (null for a new file, or the current sha256 hex to overwrite)')
      }
      const expected = body.expectedSha256
      if (expected !== null && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))) {
        throw ERR.invalidRequest('expectedSha256 must be null or a 64-character lowercase hex SHA-256')
      }
      const result = assets.forUser(c.user!.id).writeCodeAsset(body.path, body.content, expected)
      c.audit(c.user!.username, 'asset.write', result.path, { path: result.path, sha256: result.sha256, bytes: result.bytes, created: result.created }, c.ip)
      return result
    })
    register('DELETE', '/api/assets/code', 'read', 204, (c) => {
      const q = c.query
      if (typeof q.path !== 'string') throw ERR.invalidRequest('path query parameter is required')
      const userAssets = assets.forUser(c.user!.id)
      userAssets.deleteCodeAsset(q.path)
      c.audit(c.user!.username, 'asset.delete', q.path, { path: q.path }, c.ip)
    })

  },
}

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

/** Built-in runs plugin (`@epscheduler/plugin-runs`, id runs, requires nodes+assets+jobs): process/secrets/runner services + run routes. */
export const runsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-runs-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('runs plugin', config)
    const hostVersion = config.hostVersion ?? '1.0.0'
    await ctx.plugin(processPlugin)
    await ctx.plugin(secretsPlugin)
    await ctx.plugin(runnerPlugin, { hostVersion })
    await ctx.plugin(backfillPlugin)
    const runtime = hostRuntime(ctx, owner, (url) =>
      url.startsWith('/api/jobs/') || url.startsWith('/api/backfills') || url.startsWith('/api/alerts') ? 'api:runs' : undefined,
    )
    const { register } = runtime
    const runner = runtime.getService<RunnerService>('runner')
    const backfill = runtime.getService<BackfillService>('backfill')
    const jobsService = runtime.getOptionalService<JobsService>('jobs')
    const maskBackfill = (record: BackfillRecord): BackfillRecord => {
      const defs = jobsService?.get(record.jobCode)?.draft.variableDefs
      if (!Array.isArray(defs) || defs.length === 0) return record
      return { ...record, params: maskSecretParams(defs, record.params) }
    }
    // --- runs ---------------------------------------------------------------
    register('POST', '/api/jobs/:code/runs', 'run', 201, async (c) => {
      const body = asObject(c.body)
      const mode = body.mode
      if (mode !== 'test' && mode !== 'real') throw ERR.invalidRequest('mode must be "test" or "real"')
      if (body.params !== undefined && body.params !== null && !isPlainObject(body.params)) throw ERR.invalidRequest('params must be an object')
      return runner.startRun({
        jobCode: c.params.code!,
        mode,
        triggerType: mode === 'test' ? 'manual_test' : 'manual_real',
        params: (body.params as Record<string, unknown> | undefined) ?? {},
        actor: c.user!.username,
      })
    })
    register('GET', '/api/runs', 'read', 200, (c) => {
      const q = c.query
      const { page, size } = parsePagination(q)
      const jobCodeRaw = q.jobCode ?? q.job_code
      const parentJobRaw = q.parentJobCode ?? q.parent_job_code
      const parentSeqRaw = q.parentRunSeq ?? q.parent_run_seq
      if ((parentJobRaw === undefined) !== (parentSeqRaw === undefined)) {
        throw ERR.invalidRequest('parentJobCode and parentRunSeq must be provided together')
      }
      let parentJobCode: string | undefined
      let parentRunSeq: number | undefined
      if (parentJobRaw !== undefined && parentSeqRaw !== undefined) {
        if (typeof parentJobRaw !== 'string' || parentJobRaw.trim() === '') {
          throw ERR.invalidRequest('parentJobCode must be a non-empty string')
        }
        if (typeof parentSeqRaw !== 'string' || !/^[1-9]\d*$/.test(parentSeqRaw.trim())) {
          throw ERR.invalidRequest('parentRunSeq must be a positive integer')
        }
        parentJobCode = parentJobRaw
        parentRunSeq = Number(parentSeqRaw)
      }
      const rootOnly = parseBooleanQuery(q.rootOnly ?? q.root_only, 'rootOnly')
      if (rootOnly === true && parentJobCode !== undefined) {
        throw ERR.invalidRequest('rootOnly cannot be combined with parentJobCode/parentRunSeq')
      }
      return runner.listRuns({
        page,
        size,
        jobCode: typeof jobCodeRaw === 'string' && jobCodeRaw !== '' ? jobCodeRaw : undefined,
        parentJobCode,
        parentRunSeq,
        rootOnly: rootOnly === true ? true : undefined,
      })
    })
    register('GET', '/api/runs/:jobCode/:runSeq', 'read', 200, (c) => {
      const detail = runner.getRun(c.params.jobCode!, parseId(c.params.runSeq, 'runSeq'))
      if (!detail) throw ERR.notFound('Run not found')
      return detail
    })
    register('POST', '/api/runs/:jobCode/:runSeq/stop', 'run', 200, async (c) => {
      const detail = await runner.stopRun(c.params.jobCode!, parseId(c.params.runSeq, 'runSeq'))
      c.audit(c.user!.username, 'run.stop', `${c.params.jobCode}/${c.params.runSeq}`, { jobCode: c.params.jobCode, runSeq: Number(c.params.runSeq) }, c.ip)
      return detail
    })
    register('POST', '/api/runs/:jobCode/:runSeq/retry-failed', 'run', 201, async (c) => {
      return runner.retryFailed(c.params.jobCode!, parseId(c.params.runSeq, 'runSeq'), c.user!.username)
    })
    register('POST', '/api/runs/:jobCode/:runSeq/rerun', 'run', 201, async (c) => {
      const body = asObject(c.body)
      if (typeof body.nodeKey !== 'string' || body.nodeKey.trim() === '') throw ERR.invalidRequest('nodeKey is required')
      let scope: 'node' | 'downstream' | undefined
      if (body.scope !== undefined) {
        if (body.scope !== 'node' && body.scope !== 'downstream') throw ERR.invalidRequest('scope must be "node" or "downstream"')
        scope = body.scope
      }
      if (body.params !== undefined && body.params !== null && !isPlainObject(body.params)) {
        throw ERR.invalidRequest('params must be an object')
      }
      return runner.rerunFromNode(
        c.params.jobCode!,
        parseId(c.params.runSeq, 'runSeq'),
        body.nodeKey,
        {
          ...(scope ? { scope } : {}),
          ...(isPlainObject(body.params) ? { params: body.params as Record<string, unknown> } : {}),
        },
        c.user!.username,
      )
    })
    register('GET', '/api/runs/:jobCode/:runSeq/nodes/:nodeKey/log', 'read', 200, (c) => {
      return { text: runner.getNodeLog(c.params.jobCode!, parseId(c.params.runSeq, 'runSeq'), c.params.nodeKey!) }
    })

    // --- backfill -----------------------------------------------------------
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

    // --- watchdog alerts ----------------------------------------------------
    register('GET', '/api/alerts', 'read', 200, () => readAlertsView(resolveWatchdogStateFile(config.dataDir)))
    register('POST', '/api/alerts/:key/ack', 'run', 200, (c) => {
      const key = c.params.key
      if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
        throw ERR.invalidRequest('key must be a non-empty string of at most 200 characters')
      }
      const stateFile = resolveWatchdogStateFile(config.dataDir)
      const ack = writeAlertAck(stateFile, key, c.user!.username)
      c.audit(c.user!.username, 'alert.ack', key, { key, by: ack.by, at: ack.at }, c.ip)
      return { key, ack }
    })

  },
}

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
