import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearTokenCache } from '../src/client.js'
import { bitableReadNode } from '../src/bitable.js'
import { clearFeishuEnv, installFetchStub, makeHost, setFeishuEnv, type StubCall } from './helpers.js'

const PATH = '/open-apis/bitable/v1/apps/app_1/tables/tbl_1/records/search'

beforeEach(() => {
  setFeishuEnv()
})

afterEach(() => {
  clearFeishuEnv()
  clearTokenCache()
})

describe('feishu.bitable_read', () => {
  it('paginates with page_token/page_size, passes field_names/filter and stops at max_records', async () => {
    const pages: Record<string, unknown> = {
      '': {
        items: [
          { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
          { record_id: 'rec2', fields: { 名称: 'B', 数量: 2 } },
        ],
        has_more: true,
        page_token: 'p2',
      },
      p2: {
        items: [
          { record_id: 'rec3', fields: { 名称: 'C', 数量: 3 } },
          { record_id: 'rec4', fields: { 名称: 'D', 数量: 4 } },
        ],
        has_more: true,
        page_token: 'p3',
      },
    }
    const stub = installFetchStub((call) => {
      expect(call.path).toBe(PATH)
      const token = call.searchParams.get('page_token') ?? ''
      return { status: 200, body: { code: 0, msg: 'ok', data: pages[token] } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', {
      app_token: 'app_1',
      table_id: 'tbl_1',
      field_names: ['名称', '数量'],
      filter_formula: 'CurrentValue.[数量]>1',
      max_records: 3,
    })
    expect(result.status).toBe('success')
    const output = result.output as Record<string, any>
    expect(Object.keys(output).sort()).toEqual(['record_count', 'records', 'records_count', 'rows_affected'])
    expect(output.record_count).toBe(3)
    expect(output.records_count).toBe(3)
    expect(output.rows_affected).toBe(3)
    expect(output.records).toEqual([
      { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
      { record_id: 'rec2', fields: { 名称: 'B', 数量: 2 } },
      { record_id: 'rec3', fields: { 名称: 'C', 数量: 3 } },
    ])
    const calls = stub.apiCalls()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.searchParams.get('page_size')).toBe('3')
    expect(calls[0]!.searchParams.get('page_token')).toBeNull()
    expect(calls[0]!.body).toEqual({
      field_names: ['名称', '数量'],
      filter: { conjunction: 'and', conditions: [{ formula: 'CurrentValue.[数量]>1' }] },
    })
    expect(calls[1]!.searchParams.get('page_size')).toBe('1')
    expect(calls[1]!.searchParams.get('page_token')).toBe('p2')
    expect(calls[1]!.body).toEqual(calls[0]!.body)
    expect(stub.tokenCalls()).toHaveLength(1)
    await host.dispose()
  })

  it('supports custom output_key, empty body and runs normally in the test channel (sideEffects=false)', async () => {
    const calls: StubCall[] = []
    installFetchStub((call) => {
      calls.push(call)
      return {
        status: 200,
        body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { a: 1 } }], has_more: false } },
      }
    })
    const host = await makeHost()
    const result = await host.runNode(
      'feishu.bitable_read',
      { app_token: 'app_1', table_id: 'tbl_1', output_key: 'rows', max_records: 10 },
      { mode: 'test' },
    )
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [{ record_id: 'rec1', fields: { a: 1 } }],
      record_count: 1,
      rows_count: 1,
      rows_affected: 1,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.searchParams.get('page_size')).toBe('10')
    expect(calls[0]!.searchParams.get('page_token')).toBeNull()
    expect(calls[0]!.body).toEqual({})
    await host.dispose()
  })

  it('returns standardized flat rows and columns when output_format=table', async () => {
    installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [
        { record_id: 'rec1', fields: { 名称: 'A', 数量: 1 } },
        { record_id: 'rec2', fields: { 名称: 'B', 备注: 'x' } },
      ], has_more: false } },
    }))
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table' })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      rows: [{ 名称: 'A', 数量: 1 }, { 名称: 'B', 备注: 'x' }],
      columns: ['名称', '数量', '备注'],
      rowcount: 2,
      record_count: 2,
      rows_count: 2,
      rows_affected: 2,
    })
    await host.dispose()
  })

  it('caps page_size at 500 and follows has_more until exhausted', async () => {
    let page = 0
    const stub = installFetchStub(() => {
      page += 1
      return {
        status: 200,
        body: {
          code: 0,
          msg: 'ok',
          data: { items: [{ record_id: `rec${page}`, fields: {} }], has_more: page < 2, page_token: page < 2 ? `next-${page}` : '' },
        },
      }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 1200 })
    expect(result.status).toBe('success')
    expect((result.output as Record<string, any>).record_count).toBe(2)
    const calls = stub.apiCalls()
    expect(calls).toHaveLength(2)
    expect(calls[0]!.searchParams.get('page_size')).toBe('500')
    expect(calls[1]!.searchParams.get('page_size')).toBe('500')
    expect(calls[1]!.searchParams.get('page_token')).toBe('next-1')
    await host.dispose()
  })

  it('stops when has_more is true but page_token repeats or is missing', async () => {
    let count = 0
    installFetchStub(() => {
      count += 1
      return { status: 200, body: { code: 0, msg: 'ok', data: { items: [{ record_id: `rec${count}`, fields: {} }], has_more: true, page_token: 'same' } } }
    })
    const host = await makeHost()
    const result = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100 })
    expect(result.status).toBe('success')
    expect((result.output as Record<string, any>).record_count).toBe(2)
    expect(count).toBe(2)
    await host.dispose()
  })

  it('validates required tokens, max_records bounds and output_key', async () => {
    const host = await makeHost()
    expect(await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1' })).toEqual([])
    expect(await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100000 })).toEqual([])
    const badMax = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 0 })
    expect(badMax.length).toBeGreaterThan(0)
    const huge = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 100001 })
    expect(huge.status).toBe('failed')
    const fractional = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', max_records: 1.5 })
    expect(fractional.length).toBeGreaterThan(0)
    const emptyKey = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: '  ' })
    expect(emptyKey.some((item) => item.field === 'output_key')).toBe(true)
    const missing = await host.runNode('feishu.bitable_read', { app_token: 'app_1' })
    expect(missing.status).toBe('failed')
    const unknown = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', lark_app: 'legacy' })
    expect(unknown.status).toBe('failed')
    expect(unknown.error).toContain('not an allowed property')
    const emptyFields = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', field_names: ['a', 2 as any] })
    expect(emptyFields.some((item) => item.field === 'field_names')).toBe(true)
    await host.dispose()
  })

  it('reports missing credentials, API errors and HTTP failures with API name/code/msg/log_id and no secrets', async () => {
    delete process.env.EPS_FEISHU_APP_ID
    installFetchStub(() => ({ status: 500, body: { code: 500, msg: 'should not be called' } }))
    const host = await makeHost()
    const missingCreds = await host.runNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1' })
    expect(missingCreds.status).toBe('failed')
    expect(missingCreds.error).toContain('缺少飞书应用凭据')

    setFeishuEnv()
    let mode: 'api' | 'http' = 'api'
    installFetchStub(() => {
      if (mode === 'api') return { status: 200, body: { code: 1254005, msg: 'table not found', log_id: 'log-bit' } }
      return { status: 502, body: { code: 502, msg: 'bad gateway', log_id: 'log-http' } }
    })
    const config = { app_token: 'app_1', table_id: 'tbl_1' }
    const apiFailure = await host.runNode('feishu.bitable_read', config, { mode: 'real' })
    expect(apiFailure.status).toBe('failed')
    expect(apiFailure.error).toContain('读取多维表格')
    expect(apiFailure.error).toContain('1254005')
    expect(apiFailure.error).toContain('table not found')
    expect(apiFailure.error).toContain('log-bit')
    expect(apiFailure.error).not.toContain('test_secret_value')
    expect(apiFailure.error).not.toContain('t-tenant-1')

    mode = 'http'
    const httpFailure = await host.runNode('feishu.bitable_read', config, { mode: 'real' })
    expect(httpFailure.status).toBe('failed')
    expect(httpFailure.error).toContain('HTTP 502')
    expect(httpFailure.error).toContain('bad gateway')
    await host.dispose()
  })
})

describe('feishu.bitable_read reserved output_key', () => {
  it('rejects reserved output_key in both records and table formats', async () => {
    const host = await makeHost()
    for (const key of ['record_count', 'rows_affected']) {
      const recordsIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: key })
      expect(recordsIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
      const tableIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: key })
      expect(tableIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
    }
    for (const key of ['columns', 'rowcount']) {
      const tableIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: key })
      expect(tableIssues.some((issue) => issue.field === 'output_key'), key).toBe(true)
      const recordsIssues = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: key })
      expect(recordsIssues, key).toEqual([])
    }
    const custom = await host.validateNode('feishu.bitable_read', { app_token: 'app_1', table_id: 'tbl_1', output_key: 'items' })
    expect(custom).toEqual([])
    await host.dispose()
  })

  it('refuses reserved output_key at runtime before losing the record array', async () => {
    const stub = installFetchStub(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { items: [{ record_id: 'rec1', fields: { a: 1 } }], has_more: false } },
    }))
    const ctx = { signal: new AbortController().signal, logger: { info() {} } } as any
    await expect(bitableReadNode.execute({ config: { app_token: 'app_1', table_id: 'tbl_1', output_key: 'record_count' } } as any, ctx)).rejects.toThrow(/保留键/)
    await expect(
      bitableReadNode.execute({ config: { app_token: 'app_1', table_id: 'tbl_1', output_format: 'table', output_key: 'columns' } } as any, ctx),
    ).rejects.toThrow(/保留键/)
    expect(stub.apiCalls()).toHaveLength(0)
  })
})
