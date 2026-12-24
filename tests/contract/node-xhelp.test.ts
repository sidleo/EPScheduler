/**
 * task-87 独立黑盒契约：general 13 节点 schema 的 x-help（精简中文提示，<=60 字、单行、非空）；
 * 完整技术 description 保留（供 agent/API/CLI），x-help 与 description 不同；关键字段必须有人类提示。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

describe('节点 Schema x-help（general 13 节点）', () => {
  it('general 全部 x-help 为非空单行字符串且 <=60 字；完整 description 保留且不丢失；关键字段覆盖 code/noop/command/http_request/condition/glue', async () => {
    const res = await admin().get('/api/nodetypes')
    expect(res.status, describeResponse(res)).toBe(200)
    const general = res.body.items.filter((i: any) => String(i.code).startsWith('general.'))
    expect(general.map((i: any) => i.code).sort()).toEqual([
      'general.code', 'general.command', 'general.condition', 'general.file_list',
      'general.file_read', 'general.file_write', 'general.foreach', 'general.glue',
      'general.http_request', 'general.job_call', 'general.noop', 'general.rows_transform',
      'general.script',
    ])

    let helpCount = 0
    function countHelpKeys(value: unknown): number {
      if (Array.isArray(value)) return value.reduce((sum, item) => sum + countHelpKeys(item), 0)
      if (value && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).reduce(
          (sum, [key, child]) => sum + (key === 'x-help' ? 1 : 0) + countHelpKeys(child),
          0,
        )
      }
      return 0
    }
    const byCode: Record<string, any> = {}
    for (const item of general) {
      byCode[item.code] = item
      const props = item.configSchema?.properties ?? {}
      for (const [field, prop] of Object.entries<any>(props)) {
        if (prop && typeof prop === 'object' && 'x-help' in prop) {
          helpCount++
          const help = prop['x-help']
          expect(typeof help, `${item.code}.${field} x-help 应为 string`).toBe('string')
          expect(help.trim().length, `${item.code}.${field} x-help 非空`).toBeGreaterThan(0)
          expect(help.includes('\n'), `${item.code}.${field} x-help 应为单行`).toBe(false)
          expect([...help].length, `${item.code}.${field} x-help 应 <=60 字：${help}`).toBeLessThanOrEqual(60)
          // 完整技术 description 保留且与精简 x-help 不同
          expect(typeof prop.description, `${item.code}.${field} 保留技术 description`).toBe('string')
          expect(prop.description.trim().length, `${item.code}.${field} description 非空`).toBeGreaterThan(0)
          expect(prop.description, `${item.code}.${field} description 不应被 x-help 替换`).not.toBe(help)
        }
      }
    }
    // 13 个节点顶层字段的 x-help 计数（嵌套对象字段另行递归校验；共享 language/runtime 提示由 code/script 复用）
    expect(helpCount, 'general 13 节点顶层 x-help 总数').toBeGreaterThanOrEqual(80)
    expect(
      countHelpKeys(general.map((item: any) => item.configSchema)),
      'general 13 节点运行时下发 x-help 字段总数（99 = 97 个定义处 + code/script 共享的 language/runtime 各计一次）',
    ).toBe(99)

    const expectHelp = (code: string, fields: string[]) => {
      const props = byCode[code]?.configSchema?.properties ?? {}
      for (const field of fields) {
        const prop = props[field]
        expect(prop, `${code}.${field} 存在`).toBeTruthy()
        expect(typeof prop['x-help'], `${code}.${field} 应有 x-help`).toBe('string')
        expect(prop['x-help'].trim().length).toBeGreaterThan(0)
      }
    }
    expectHelp('general.code', ['module_path', 'entry', 'params', 'output_keys', 'pass_context', 'timeout_seconds', 'test_mode'])
    expectHelp('general.script', ['path', 'args', 'pass_params_env', 'params_env_keys', 'timeout_seconds', 'test_mode'])
    expectHelp('general.noop', ['sleep_seconds', 'output'])
    expectHelp('general.command', ['command', 'shell', 'cwd', 'env', 'timeout_seconds', 'test_mode'])
    expectHelp('general.http_request', ['url', 'method', 'headers', 'auth', 'query', 'body', 'raw_body', 'timeout_seconds', 'max_response_bytes', 'expect_status', 'parse_json', 'test_method'])
    expectHelp('general.file_list', ['dir', 'recursive', 'max_entries'])
    expectHelp('general.file_read', ['path', 'format', 'max_bytes'])
    expectHelp('general.file_write', ['path', 'format', 'content', 'append', 'overwrite'])
    expectHelp('general.rows_transform', ['rows', 'select', 'rename', 'cast', 'filter', 'sort', 'dedupe_by', 'limit', 'timezone'])
    expectHelp('general.job_call', ['job_code', 'params', 'timeout_seconds', 'test_mode'])
    expectHelp('general.foreach', ['job_code', 'items', 'params', 'max_items', 'test_mode'])
    // condition/glue 关键字段（复杂结构字段存在至少 1 个 x-help，且均为合法精简提示）
    for (const code of ['general.condition', 'general.glue']) {
      const props = Object.values<any>(byCode[code]?.configSchema?.properties ?? {})
      expect(props.some((p) => p && typeof p === 'object' && typeof p['x-help'] === 'string'), `${code} 至少一个字段有 x-help`).toBe(true)
    }
  })
})
