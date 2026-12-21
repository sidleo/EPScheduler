import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEnvironments } from '../src/api/types'
import {
  getCachedRuntimeEnvironments,
  isRuntimeValueAvailable,
  loadRuntimeEnvironments,
  resetRuntimeEnvironmentsCache,
  runtimeCommandFor,
  runtimeGroupForLanguage,
  runtimeOptionLabel,
  runtimeOptionsForLanguage,
} from '../src/utils/runtimeEnvs'

const envs: RuntimeEnvironments = {
  python: [
    { label: '默认 Python', value: '', command: 'python3', isDefault: true },
    { label: 'Python 3.12', value: '/usr/bin/python3.12', command: '/usr/bin/python3.12', isDefault: false },
  ],
  node: [
    { label: '默认 Node.js', value: '', command: 'node', isDefault: true },
    { label: 'Node.js 24', value: '/usr/local/bin/node', command: '/usr/local/bin/node', isDefault: false },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetRuntimeEnvironmentsCache()
})

describe('运行环境选择', () => {
  it('按语言选择分组：Python 用 python；JavaScript / TypeScript 用 node；未指定时按默认 Python', () => {
    expect(runtimeGroupForLanguage('python')).toBe('python')
    expect(runtimeGroupForLanguage('javascript')).toBe('node')
    expect(runtimeGroupForLanguage('typescript')).toBe('node')
    expect(runtimeGroupForLanguage(undefined)).toBe('python')
    expect(runtimeGroupForLanguage('go')).toBe('python')
  })

  it('下拉选项：默认项 value="" 显示接口 label 与命令辅助文字', () => {
    expect(runtimeOptionsForLanguage(envs, 'python', '')).toEqual([
      { value: '', label: '默认 Python（python3）' },
      { value: '/usr/bin/python3.12', label: 'Python 3.12（/usr/bin/python3.12）' },
    ])
    expect(runtimeOptionsForLanguage(envs, 'javascript', '')).toEqual([
      { value: '', label: '默认 Node.js（node）' },
      { value: '/usr/local/bin/node', label: 'Node.js 24（/usr/local/bin/node）' },
    ])
    expect(runtimeOptionsForLanguage(envs, 'typescript', '/usr/local/bin/node')).toHaveLength(2)
    expect(runtimeOptionLabel({ label: '默认 Python（python3）', value: '', command: 'python3', isDefault: true })).toBe(
      '默认 Python（python3）',
    )
  })

  it('接口无默认项或列表不可用时回退默认环境；当前值不在列表时保留并提示重新选择', () => {
    expect(runtimeOptionsForLanguage(null, 'node', '')).toEqual([{ value: '', label: '默认环境' }])
    expect(
      runtimeOptionsForLanguage({ python: [], node: [{ label: '默认 Node', value: '', command: 'node', isDefault: true }] }, 'javascript', '/opt/node22/bin/node'),
    ).toEqual([
      { value: '', label: '默认 Node（node）' },
      { value: '/opt/node22/bin/node', label: '/opt/node22/bin/node（当前值不在可选列表，请重新选择）' },
    ])
    expect(isRuntimeValueAvailable(envs, 'javascript', '')).toBe(true)
    expect(isRuntimeValueAvailable(envs, 'typescript', '/usr/local/bin/node')).toBe(true)
    expect(isRuntimeValueAvailable(envs, 'javascript', '/usr/bin/python3.12')).toBe(false)
    expect(isRuntimeValueAvailable(envs, 'javascript', '/opt/node22/bin/node')).toBe(false)
  })

  it('命令提示按当前语言与选中项解析（默认项取默认环境命令）', () => {
    expect(runtimeCommandFor(envs, 'python', '')).toBe('python3')
    expect(runtimeCommandFor(envs, 'python', '/usr/bin/python3.12')).toBe('/usr/bin/python3.12')
    expect(runtimeCommandFor(envs, 'typescript', '')).toBe('node')
    expect(runtimeCommandFor(envs, 'typescript', '/usr/local/bin/node')).toBe('/usr/local/bin/node')
    expect(runtimeCommandFor(envs, 'javascript', '/opt/other/node')).toBeNull()
    expect(runtimeCommandFor(null, 'javascript', '')).toBeNull()
  })

  it('运行时列表只请求一次并缓存；失败后可重试', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(envs), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const first = await loadRuntimeEnvironments()
    const second = await loadRuntimeEnvironments()
    expect(first).toEqual(envs)
    expect(second).toBe(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/runtime-environments')
    expect(getCachedRuntimeEnvironments()).toEqual(envs)

    resetRuntimeEnvironmentsCache()
    const retryFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify(envs), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', retryFetch)
    await expect(loadRuntimeEnvironments()).rejects.toThrow()
    expect(getCachedRuntimeEnvironments()).toBeNull()
    expect(await loadRuntimeEnvironments()).toEqual(envs)
    expect(retryFetch).toHaveBeenCalledTimes(2)
  })
})
