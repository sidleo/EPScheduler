import { describe, expect, it } from 'vitest'
import { definitionOf } from './helpers.js'

function makeCtx(calls: any[]) {
  return {
    jobCode: 'parent', runSeq: 1, nodeKey: 'call', attempt: 1, mode: 'real', signal: new AbortController().signal,
    logger: { info() {}, warn() {} }, secrets: {}, process: {}, params: {}, variables: {}, upstream: {}, assets: {},
    subjobs: {
      async call(input: any) {
        calls.push(input)
        return { jobCode: input.jobCode, runSeq: calls.length, status: 'success', outputs: { p0: { ok: true, item: input.params?.item } } }
      },
    },
  }
}

describe('general.job_call', () => {
  it('passes params, returns child outputs and previews by default in test mode', async () => {
    const calls: any[] = []
    const node = definitionOf('general.job_call') as any
    const result = await node.execute({ config: { job_code: 'child', params: { a: 1 }, timeout_seconds: 10 }, params: {}, variables: {} }, makeCtx(calls))
    expect(calls).toEqual([{ jobCode: 'child', params: { a: 1 }, timeoutSeconds: 10 }])
    expect(result).toEqual({ job_code: 'child', run_seq: 1, status: 'success', outputs: { p0: { ok: true, item: undefined } } })
    expect(Object.keys(result).sort()).toEqual(['job_code', 'outputs', 'run_seq', 'status'])
    const preview = await node.dryRun({ job_code: 'child', test_mode: 'skip' }, makeCtx(calls))
    expect(preview.ok).toBe(true)
    expect(preview.output).toMatchObject({ skipped: true, job_code: 'child' })
    expect(calls).toHaveLength(1)
    const tested = await node.dryRun({ job_code: 'child', params: { x: 2 }, test_mode: 'run' }, makeCtx(calls))
    expect(tested.ok).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ jobCode: 'child', params: { x: 2 } })
    expect(tested.output).toEqual({ job_code: 'child', run_seq: 2, status: 'success', outputs: { p0: { ok: true, item: undefined } } })
    expect((await node.validate({ job_code: '', params: [] }, { nodeKey: 'n', typeCode: 'general.job_call', params: {} })).length).toBeGreaterThanOrEqual(2)
  })
})

describe('general.foreach', () => {
  it('calls the child once per item sequentially with common params, item and index', async () => {
    const calls: any[] = []
    const node = definitionOf('general.foreach') as any
    const result = await node.execute({ config: { items: [{ id: 'a' }, { id: 'b' }], job_code: 'child', params: { tenant: 'x' }, max_items: 5 }, params: {}, variables: {} }, makeCtx(calls))
    expect(calls).toEqual([
      { jobCode: 'child', params: { tenant: 'x', item: { id: 'a' }, index: 0 }, timeoutSeconds: undefined },
      { jobCode: 'child', params: { tenant: 'x', item: { id: 'b' }, index: 1 }, timeoutSeconds: undefined },
    ])
    expect(result).toMatchObject({ job_code: 'child', count: 2 })
    expect(result.results.map((r: any) => r.index)).toEqual([0, 1])
    expect(result.results[0]).toMatchObject({ job_code: 'child', run_seq: 1, status: 'success' })
    const preview = await node.dryRun({ items: [1, 2, 3], job_code: 'child', max_items: 2 }, makeCtx(calls))
    expect(preview.ok).toBe(false)
    expect(preview.message).toContain('max_items')
    const skip = await node.dryRun({ items: [1, 2], job_code: 'child', test_mode: 'skip' }, makeCtx(calls))
    expect(skip.ok).toBe(true)
    expect(skip.output).toMatchObject({ skipped: true, count: 2 })
    expect(calls).toHaveLength(2)
    const tested = await node.dryRun({ items: [1, 2], job_code: 'child', test_mode: 'run' }, makeCtx(calls))
    expect(tested.ok).toBe(true)
    expect(calls).toHaveLength(4)
    expect((await node.validate({ items: [], job_code: '', item_param: 'x', index_param: 'x' }, { nodeKey: 'n', typeCode: 'general.foreach', params: {} })).length).toBeGreaterThan(0)
  })
})
