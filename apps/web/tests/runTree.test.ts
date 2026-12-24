import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import { getMockRunDetailForTesting, getMockRunsForTesting } from '../src/api/mock'
import { runParentOf, runPath } from '../src/utils/runTree'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('运行树辅助（父子运行入口）', () => {
  it('runParentOf 仅在父作业 code 与合法 runSeq 都存在时返回父引用，nodeKey 可缺省', () => {
    expect(runParentOf(null)).toBeNull()
    expect(runParentOf({ parentJobCode: null, parentRunSeq: null, parentNodeKey: null })).toBeNull()
    expect(runParentOf({ parentJobCode: '', parentRunSeq: 2, parentNodeKey: 'call' })).toBeNull()
    expect(runParentOf({ parentJobCode: 'parent', parentRunSeq: null, parentNodeKey: 'call' })).toBeNull()
    expect(runParentOf({ parentJobCode: 'parent', parentRunSeq: 0, parentNodeKey: 'call' })).toBeNull()
    expect(runParentOf({ parentJobCode: 'parent', parentRunSeq: 1.5, parentNodeKey: 'call' })).toBeNull()
    expect(runParentOf({ parentJobCode: 'parent', parentRunSeq: 3, parentNodeKey: 'call' })).toEqual({
      jobCode: 'parent',
      runSeq: 3,
      nodeKey: 'call',
    })
    expect(runParentOf({ parentJobCode: 'parent job/a', parentRunSeq: 3, parentNodeKey: '  ' })).toEqual({
      jobCode: 'parent job/a',
      runSeq: 3,
      nodeKey: null,
    })
  })

  it('runPath 对 jobCode 做 URL 编码并保留 runSeq', () => {
    expect(runPath('daily-metrics', 2)).toBe('/runs/daily-metrics/2')
    expect(runPath('job/a b', 7)).toBe('/runs/job%2Fa%20b/7')
  })
})

describe('mock 运行树数据与 GET /api/runs 过滤语义', () => {
  it('运行摘要/详情带父运行字段；种子包含子作业运行示例', () => {
    const all = getMockRunsForTesting()
    expect(all.length).toBeGreaterThan(0)
    for (const run of all) {
      expect(Object.keys(run)).toEqual(expect.arrayContaining(['parentJobCode', 'parentRunSeq', 'parentNodeKey']))
    }
    const child = all.find((run) => run.jobCode === 'api-health-check' && run.runSeq === 4)
    expect(child).toMatchObject({
      parentJobCode: 'daily-metrics',
      parentRunSeq: 2,
      parentNodeKey: 'aggregate_metrics',
    })
    expect(getMockRunDetailForTesting('api-health-check', 4)).toMatchObject({
      parentJobCode: 'daily-metrics',
      parentRunSeq: 2,
      parentNodeKey: 'aggregate_metrics',
    })
    expect(getMockRunDetailForTesting('daily-metrics', 2)).toMatchObject({
      parentJobCode: null,
      parentRunSeq: null,
      parentNodeKey: null,
    })
  })

  it('parentJobCode+parentRunSeq 只返回指定父运行的子作业；rootOnly 只返回顶层；默认不过滤', () => {
    const children = getMockRunsForTesting({ parentJobCode: 'daily-metrics', parentRunSeq: 2 })
    expect(children.map((run) => `${run.jobCode}#${run.runSeq}`)).toEqual(['api-health-check#4'])
    expect(children.every((run) => run.parentJobCode === 'daily-metrics' && run.parentRunSeq === 2)).toBe(true)
    expect(getMockRunsForTesting({ parentJobCode: 'daily-metrics', parentRunSeq: 1 })).toEqual([])

    const roots = getMockRunsForTesting({ rootOnly: true })
    const all = getMockRunsForTesting()
    expect(roots.length).toBeGreaterThan(0)
    expect(roots.every((run) => run.parentJobCode === null)).toBe(true)
    expect(roots.some((run) => run.jobCode === 'api-health-check' && run.runSeq === 4)).toBe(false)
    expect(all.some((run) => run.jobCode === 'api-health-check' && run.runSeq === 4)).toBe(true)
    expect(all.length).toBe(roots.length + 1)

    expect(
      getMockRunsForTesting({ jobCode: 'api-health-check', rootOnly: true }).map((run) => run.runSeq),
    ).toEqual([3, 2, 1])
  })

  it('过滤参数校验与后端一致：parent 必须成对、rootOnly 不能与 parent 同用', () => {
    const errorOf = (fn: () => unknown) => {
      try {
        fn()
        throw new Error('expected filter error')
      } catch (err) {
        return err as { status?: number; code?: string }
      }
    }
    expect(errorOf(() => getMockRunsForTesting({ parentJobCode: 'daily-metrics' }))).toMatchObject({
      status: 400,
      code: 'invalid_request',
    })
    expect(errorOf(() => getMockRunsForTesting({ parentRunSeq: 2 }))).toMatchObject({
      status: 400,
      code: 'invalid_request',
    })
    expect(() =>
      getMockRunsForTesting({ parentJobCode: 'daily-metrics', parentRunSeq: 2, rootOnly: true }),
    ).toThrow(/rootOnly/)
    expect(
      getMockRunsForTesting({ parentJobCode: 'daily-metrics', parentRunSeq: 2, rootOnly: false }),
    ).toHaveLength(1)
  })
})

describe('api.listRuns 查询参数', () => {
  const okPage = () =>
    new Response(JSON.stringify({ items: [], total: 0, page: 1, size: 20 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })

  it('默认只发送既有参数，不改变现有运行列表 URL', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(okPage())
    vi.stubGlobal('fetch', fetchMock)
    await api.listRuns({ jobCode: 'job-a', page: 2, size: 20 })
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost')
    expect(url.pathname).toBe('/api/runs')
    expect(Object.fromEntries(url.searchParams)).toEqual({ jobCode: 'job-a', page: '2', size: '20' })
  })

  it('传递 parentJobCode+parentRunSeq；rootOnly=true 序列化为 rootOnly=1，false 不发送', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPage())
    vi.stubGlobal('fetch', fetchMock)
    await api.listRuns({ parentJobCode: 'daily-metrics', parentRunSeq: 2, page: 1, size: 50 })
    let url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      parentJobCode: 'daily-metrics',
      parentRunSeq: '2',
      page: '1',
      size: '50',
    })
    await api.listRuns({ rootOnly: true })
    url = new URL(String(fetchMock.mock.calls[1][0]), 'http://localhost')
    expect(Object.fromEntries(url.searchParams)).toEqual({ rootOnly: '1' })
    await api.listRuns({ rootOnly: false })
    url = new URL(String(fetchMock.mock.calls[2][0]), 'http://localhost')
    expect(Object.fromEntries(url.searchParams)).toEqual({})
  })
})
