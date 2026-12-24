import { describe, expect, it } from 'vitest'
import type { NodeDefinition } from '@epscheduler/sdk'
import {
  createMemorySecrets,
  createMockProcessService,
  createPluginTestHost,
  createRecordingLogger,
} from '../src/testing.js'
import { validManifest } from './helpers.js'

const PLUGIN_NAME = '@example/eps-plugin-demo'
const PLUGIN_VERSION = '1.2.0'

function echoDefinition(): NodeDefinition {
  return {
    code: 'demo.echo',
    category: 'demo',
    displayName: 'Echo',
    description: 'Echoes config and upstream values',
    version: PLUGIN_VERSION,
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prefix: { type: 'string' },
        templated: { type: 'string' },
      },
    },
    outputs: ['data', 'value'],
    sideEffects: false,
    plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
    execute(input, ctx) {
      const previous = (ctx.upstream.prev as { value?: unknown } | undefined)?.value
      return {
        data: {
          message: `${input.config.prefix ?? ''}${previous === undefined ? '' : String(previous)}`,
          templated: input.config.templated,
          param: input.resolveVariable('params.name'),
          mode: input.mode,
        },
        value: input.interpolate('hello ${params.name}'),
      }
    },
  }
}

function echoPlugin(definition: NodeDefinition = echoDefinition()) {
  return {
    name: 'demo',
    inject: ['nodes'],
    apply(ctx: any) {
      ctx.effect(() => ctx.nodes.register(definition))
    },
  }
}

describe('plugin contract host', () => {
  it('applies a plugin, checks manifest/catalog and disposes cleanly', async () => {
    const host = await createPluginTestHost(echoPlugin(), { manifest: validManifest(), engineVersion: '1.0.0' })
    expect(host.contractIssues).toEqual([])
    expect(host.ok).toBe(true)
    expect([...host.definitions.keys()]).toEqual(['demo.echo'])
    await host.dispose()
    expect(host.definitions.size).toBe(0)
    expect(host.ok).toBe(true)
  })

  it('runs pure nodes normally in test mode and resolves variables/templates', async () => {
    const host = await createPluginTestHost(echoPlugin(), { manifest: validManifest(), params: { name: 'world' }, upstream: { prev: { value: '!' } } })
    const result = await host.runNode('demo.echo', { prefix: 'Hi ', templated: '${params.name}' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      data: { message: 'Hi !', templated: 'world', param: 'world', mode: 'test' },
      value: 'hello world',
    })
    const real = await host.runNode('demo.echo', { prefix: 'R' }, { mode: 'real', params: { name: 'real' } })
    expect(real.output).toMatchObject({ value: 'hello real', data: { mode: 'real' } })
    await host.dispose()
  })

  it('fails cleanly on invalid config and exposes validation issues', async () => {
    const host = await createPluginTestHost(echoPlugin(), { manifest: validManifest() })
    const result = await host.runNode('demo.echo', { prefix: 5 })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('prefix')
    expect(result.validationIssues?.length).toBeGreaterThan(0)
    expect((await host.validateNode('demo.echo', { prefix: 5 })).length).toBeGreaterThan(0)
    expect(await host.validateNode('demo.echo', { prefix: 'ok' })).toEqual([])
    expect((await host.runNode('demo.missing', {})).status).toBe('failed')
    await host.dispose()
  })

  it('uses dryRun in test mode for side effects and never calls execute', async () => {
    let executed = 0
    let dryRuns = 0
    const definition: NodeDefinition = {
      ...echoDefinition(),
      code: 'demo.side',
      sideEffects: true,
      dryRun(config, ctx) {
        dryRuns += 1
        expect(ctx.mode).toBe('test')
        if (config.prefix === 'fail') return { ok: false, message: 'not allowed' }
        return { ok: true, preview: { wouldCall: config.prefix ?? 'default' }, logs: ['previewed'] }
      },
      execute() {
        executed += 1
        return { data: { executed: true } }
      },
    }
    const manifest = validManifest()
    ;(manifest.epscheduler as Record<string, unknown>).nodes = [{ code: 'demo.side', displayName: 'Echo' }]
    const host = await createPluginTestHost(echoPlugin(definition), { manifest })
    expect(host.contractIssues).toEqual([])

    const preview = await host.runNode('demo.side', { prefix: 'x' })
    expect(preview.status).toBe('success')
    expect(preview.output).toEqual({ wouldCall: 'x' })
    expect(preview.logs).toContain('previewed')
    expect(preview.dryRun).toMatchObject({ ok: true })
    const failed = await host.runNode('demo.side', { prefix: 'fail' })
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('not allowed')
    expect(failed.dryRun?.ok).toBe(false)
    expect(executed).toBe(0)
    expect(dryRuns).toBe(2)

    const real = await host.runNode('demo.side', { prefix: 'x' }, { mode: 'real' })
    expect(real.status).toBe('success')
    expect(real.output).toEqual({ data: { executed: true } })
    expect(executed).toBe(1)
    const direct = await host.dryRunNode('demo.side', { prefix: 'y' })
    expect(direct).toMatchObject({ ok: true, preview: { wouldCall: 'y' } })
    await host.dispose()
  })

  it('skips side-effecting nodes without dryRun in test mode', async () => {
    const definition: NodeDefinition = { ...echoDefinition(), sideEffects: true, dryRun: undefined }
    const host = await createPluginTestHost(echoPlugin(definition), { manifest: validManifest() })
    expect(host.contractIssues.map((item) => item.code)).toContain('side-effect-without-dry-run')
    const result = await host.runNode('demo.echo', {})
    expect(result.status).toBe('skipped')
    expect(result.logs.join('\n')).toContain('skipped in test mode')
    await host.dispose()
  })

  it('reports missing inject, invalid export, apply failures and cleanup leaks', async () => {
    const missingInject = await createPluginTestHost({ name: 'x', apply() {} })
    expect(missingInject.contractIssues.map((item) => item.code)).toContain('missing-inject')
    const invalid = await createPluginTestHost({ nope: true })
    expect(invalid.contractIssues.map((item) => item.code)).toContain('invalid-plugin-export')

    const leaky = await createPluginTestHost({ inject: ['nodes'], apply(ctx: any) { ctx.nodes.register(echoDefinition()) } }, { manifest: validManifest() })
    expect(leaky.contractIssues.filter((item) => item.code === 'dispose-leak')).toEqual([])
    await leaky.dispose()
    expect(leaky.contractIssues.map((item) => item.code)).toContain('dispose-leak')
    expect(leaky.ok).toBe(false)

    const duplicate = await createPluginTestHost({
      inject: ['nodes'],
      apply(ctx: any) {
        ctx.effect(() => ctx.nodes.register(echoDefinition()))
        ctx.effect(() => ctx.nodes.register(echoDefinition()))
      },
    })
    expect(duplicate.contractIssues.map((item) => item.code)).toContain('apply-failed')
  })

  it('reports catalog mismatches, bad schemas, missing outputs and plugin metadata mismatches', async () => {
    const missingNode = await createPluginTestHost(echoPlugin(), {
      manifest: validManifest({ epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'demo.other', displayName: 'Other' }] } }),
    })
    expect(missingNode.contractIssues.map((item) => item.code)).toEqual(
      expect.arrayContaining(['node-not-registered', 'node-not-in-manifest']),
    )

    const wrongName = await createPluginTestHost(echoPlugin(), {
      manifest: validManifest({ epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'demo.echo', displayName: 'Different' }] } }),
    })
    expect(wrongName.contractIssues.map((item) => item.code)).toContain('node-display-name-mismatch')

    const badDefinition: NodeDefinition = {
      ...echoDefinition(),
      configSchema: { type: 'string' },
      outputs: [],
      plugin: { name: PLUGIN_NAME, version: '9.9.9' },
    }
    const badHost = await createPluginTestHost(echoPlugin(badDefinition), { manifest: validManifest() })
    expect(badHost.contractIssues.map((item) => item.code)).toEqual(
      expect.arrayContaining(['config-schema-invalid', 'outputs-missing', 'plugin-metadata-mismatch']),
    )

    const noMetadata = await createPluginTestHost(echoPlugin({ ...echoDefinition(), plugin: undefined }), { manifest: validManifest() })
    expect(noMetadata.contractIssues.map((item) => item.code)).toContain('plugin-metadata-missing')
    expect(noMetadata.ok).toBe(true)
  })

  it('supports async apply, function exports and module namespaces', async () => {
    const definition = { ...echoDefinition(), code: 'demo.async', plugin: undefined }
    const manifest = validManifest({ epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'demo.async', displayName: 'Echo' }] } })
    async function plugin(ctx: any) {
      ctx.effect(() => ctx.nodes.register(definition))
    }
    ;(plugin as any).inject = ['nodes']
    const host = await createPluginTestHost({ default: plugin }, { manifest })
    expect(host.contractIssues.filter((item) => item.level === 'error')).toEqual([])
    expect(host.definitions.has('demo.async')).toBe(true)
    await host.dispose()
    expect(host.definitions.size).toBe(0)
  })

  it('mirrors runner fallbacks for data/value/branch ancestor references', async () => {
    const definition: NodeDefinition = {
      ...echoDefinition(),
      execute(input) {
        return {
          data: {
            fromData: input.resolveVariable('A.data.rows_affected'),
            whole: input.resolveVariable('A.data'),
            value: input.resolveVariable('A.value'),
            branch: input.resolveVariable('A.branch'),
          },
        }
      },
    }
    const manifest = validManifest()
    const host = await createPluginTestHost(echoPlugin(definition), { manifest, upstream: { A: { rows_affected: 3, _value: 'v', _branch: 'send' } } })
    const result = await host.runNode('demo.echo', {})
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      data: {
        fromData: 3,
        whole: { rows_affected: 3, _value: 'v', _branch: 'send' },
        value: 'v',
        branch: 'send',
      },
    })
    // When the output owns `data`/`value`/`branch`, those fields take precedence.
    const explicit = await createPluginTestHost(echoPlugin(definition), {
      manifest,
      upstream: { A: { data: { rows_affected: 9 }, value: 'own', branch: 'own-branch' } },
    })
    const second = await explicit.runNode('demo.echo', {})
    expect(second.output).toEqual({ data: { fromData: 9, whole: { rows_affected: 9 }, value: 'own', branch: 'own-branch' } })
    await host.dispose()
    await explicit.dispose()
  })

  it('provides recording logger, memory secrets and mock process doubles', async () => {
    const logger = createRecordingLogger()
    logger.info('hello')
    logger.log('raw')
    expect(logger.lines).toEqual(['[info] hello', 'raw'])

    const secrets = createMemorySecrets({ 'secret://token': 'value' })
    expect(secrets.get('token')).toBe('value')
    expect(secrets.has('secret:token')).toBe(true)
    expect(secrets.require('token')).toBe('value')
    expect(secrets.get('missing')).toBeUndefined()
    expect(() => secrets.require('missing')).toThrow()
    secrets.set('other', 'v2')
    expect(secrets.delete('other')).toBe(true)

    const process = createMockProcessService((options) => ({ exitCode: 3, signal: null, stdout: options.command, stderr: '', timedOut: false, aborted: false, durationMs: 1, error: null }))
    const result = await process.run({ command: 'echo', args: ['hi'] })
    expect(result.exitCode).toBe(3)
    expect(process.calls).toHaveLength(1)
    expect(process.calls[0].args).toEqual(['hi'])
  })
})
