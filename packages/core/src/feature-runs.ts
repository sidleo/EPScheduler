import type { Component, Context } from 'cordis'
import type { RunnerService } from '@epscheduler/sdk'
import { ERR } from './errors.js'
import { runnerPlugin } from './runner.js'
import { isPlainObject, parsePagination } from './util.js'
import {
  asObject,
  hostRuntime,
  parseBooleanQuery,
  parseId,
  requireBuiltinOwner,
  type BuiltinFeatureConfig,
} from './feature-shared.js'

/** Built-in runs plugin (`@epscheduler/plugin-runs`, id runs, requires nodes+assets+jobs): runner service + run routes. */
export const runsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-runs-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('runs plugin', config)
    const hostVersion = config.hostVersion ?? '1.0.0'
    await ctx.plugin(runnerPlugin, { hostVersion })
    const runtime = hostRuntime(ctx, owner, (url) => (url.startsWith('/api/jobs/') ? 'api:runs' : undefined))
    const { register } = runtime
    const runner = runtime.getService<RunnerService>('runner')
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
  },
}
