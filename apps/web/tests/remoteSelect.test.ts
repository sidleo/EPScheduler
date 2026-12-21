import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import {
  REMOTE_SELECT_DEFAULT_EMPTY_TEXT,
  REMOTE_SELECT_UNKNOWN_NOTE,
  buildRemoteSelectOptions,
  isSafeRemotePath,
  normalizeRemoteOptions,
} from '../src/utils/remoteSelect'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('remote-select：通用远程选项（纯函数）', () => {
  it('只允许同源相对路径，拒绝外部地址、协议相对地址与反斜杠', () => {
    expect(isSafeRemotePath('/api/ext/api/demo-accounts/accounts/options')).toBe(true)
    expect(isSafeRemotePath('/api/ext/api/demo/options?format=options')).toBe(true)
    expect(isSafeRemotePath('//evil.example/options')).toBe(false)
    expect(isSafeRemotePath('https://evil.example/options')).toBe(false)
    expect(isSafeRemotePath('api/ext/api/demo/options')).toBe(false)
    expect(isSafeRemotePath('/\\evil')).toBe(false)
    expect(isSafeRemotePath('')).toBe(false)
    expect(isSafeRemotePath(undefined)).toBe(false)
    expect(isSafeRemotePath(null)).toBe(false)
  })

  it('规范化 {items:[{value,label}]}：保留字符串项、按 value 去重、忽略非法项', () => {
    expect(
      normalizeRemoteOptions({
        items: [
          { value: 'acct_a', label: '账号 A' },
          { value: 'acct_b', label: '账号 B' },
          { value: 'acct_a', label: '重复值只保留第一条' },
          { value: '', label: '空值忽略' },
          { value: 123, label: '非字符串值忽略' },
          { value: 'no_label' },
          { label: 'no_value' },
          null,
          'x',
        ],
      }),
    ).toEqual([
      { value: 'acct_a', label: '账号 A' },
      { value: 'acct_b', label: '账号 B' },
    ])
    expect(normalizeRemoteOptions(null)).toEqual([])
    expect(normalizeRemoteOptions({})).toEqual([])
    expect(normalizeRemoteOptions({ items: 'not-array' })).toEqual([])
    expect(normalizeRemoteOptions([{ value: 'a', label: 'A' }])).toEqual([])
  })

  it('未知当前值保留为禁用项「选项不可用（原值）」；无当前值/命中正常项不追加；不修改原数组', () => {
    const options = [
      { value: 'a', label: '选项 A' },
      { value: 'b', label: '选项 B' },
    ]
    const snapshot = JSON.stringify(options)
    expect(buildRemoteSelectOptions(options, 'a')).toEqual({
      options: [
        { value: 'a', label: '选项 A' },
        { value: 'b', label: '选项 B' },
      ],
      hasUnknownValue: false,
    })
    const unknown = buildRemoteSelectOptions(options, 'legacy_id')
    expect(unknown.hasUnknownValue).toBe(true)
    expect(unknown.options).toEqual([
      { value: 'a', label: '选项 A' },
      { value: 'b', label: '选项 B' },
      { value: 'legacy_id', label: '选项不可用（legacy_id）', disabled: true },
    ])
    expect(buildRemoteSelectOptions(options, '').hasUnknownValue).toBe(false)
    expect(buildRemoteSelectOptions(options, undefined).options).toHaveLength(2)
    expect(buildRemoteSelectOptions(options, 42).hasUnknownValue).toBe(false)
    // 远端返回空列表但配置里有旧值：仍保留为不可用项
    const emptyWithValue = buildRemoteSelectOptions([], 'old')
    expect(emptyWithValue.hasUnknownValue).toBe(true)
    expect(emptyWithValue.options).toEqual([{ value: 'old', label: '选项不可用（old）', disabled: true }])
    expect(JSON.stringify(options)).toBe(snapshot)
    expect(REMOTE_SELECT_UNKNOWN_NOTE).toContain('已保留原值')
    expect(REMOTE_SELECT_DEFAULT_EMPTY_TEXT).toBe('暂无可选项')
  })

  it('api.getRemoteOptions 以同源 GET + cookie 拉取，返回原始 JSON 供规范化', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [{ value: 'x', label: '选项 X' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const res = await api.getRemoteOptions('/api/ext/api/demo/options')
    expect(res).toEqual({ items: [{ value: 'x', label: '选项 X' }] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/ext/api/demo/options')
    expect(init).toMatchObject({ method: 'GET', credentials: 'include' })
    expect((init?.headers as Record<string, string>).Accept).toBe('application/json')
    expect((init?.headers as Record<string, string>)['x-csrf-token']).toBeUndefined()
  })
})
