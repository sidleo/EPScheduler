import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UiExtensionPage } from '../src/api/types'
import {
  getMockExtensionPagesForTesting,
  resetMockExtensionPagesForTesting,
  setMockExtensionPagesForTesting,
} from '../src/api/mock'
import {
  extensionPageNavTestId,
  extensionPagePath,
  findUiExtensionPage,
  findUiExtensionPageForPath,
  getCachedUiExtensionPages,
  invalidateUiExtensionPagesCache,
  loadUiExtensionPages,
  normalizeUiExtensionPages,
  resetUiExtensionPagesCacheForTest,
  sortUiExtensionPages,
  subscribeUiExtensionPages,
} from '../src/utils/extensionPages'

const PAGE_A: UiExtensionPage = {
  pluginId: 'warehouse',
  pluginName: '@acme/plugin-warehouse',
  pluginVersion: '2.0.0',
  pluginDisplayName: '仓储数据',
  id: 'accounts',
  label: '账号',
  title: '仓储账号',
  path: '/ext/warehouse/accounts',
  url: '/api/ext/assets/warehouse/accounts.html?v=2.0.0',
  roles: [],
}
const PAGE_B: UiExtensionPage = {
  pluginId: 'warehouse',
  pluginName: '@acme/plugin-warehouse',
  pluginVersion: '2.0.0',
  pluginDisplayName: '仓储数据',
  id: 'settings',
  label: '数据设置',
  title: '数据设置',
  path: '/ext/warehouse/settings',
  url: '/api/ext/assets/warehouse/settings.html?v=2.0.0',
  roles: [],
}
const PAGE_C: UiExtensionPage = {
  pluginId: 'acme',
  pluginName: '@acme/eps-plugin-acme',
  pluginVersion: '1.0.0',
  pluginDisplayName: 'Acme 工具',
  id: 'dashboard',
  label: '看板',
  title: 'Acme 看板',
  path: '/ext/acme/dashboard',
  url: '/api/ext/assets/acme/dashboard.html?v=1.0.0',
  roles: [],
}

function jsonResponse(items: UiExtensionPage[]): Response {
  return new Response(JSON.stringify({ items }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  resetUiExtensionPagesCacheForTest()
  resetMockExtensionPagesForTesting()
  vi.unstubAllGlobals()
})

describe('插件 Web 页面：规范化/排序/查找/路由辅助', () => {
  it('normalizeUiExtensionPages 过滤缺少 pluginId/id/url 的条目并补齐展示字段与 path 回退', () => {
    expect(
      normalizeUiExtensionPages([
        PAGE_A,
        { pluginId: 'acme', id: 'dashboard', url: '/api/ext/assets/acme/d.html' },
        { pluginId: 'x', id: 'no-url' },
        { pluginId: '', id: 'empty-plugin', url: '/x' },
        { id: 'no-plugin', url: '/x' },
        null,
        'bad',
      ]),
    ).toEqual([
      PAGE_A,
      {
        pluginId: 'acme',
        pluginName: 'acme',
        pluginVersion: '',
        pluginDisplayName: 'acme',
        id: 'dashboard',
        label: 'dashboard',
        title: 'dashboard',
        path: '/ext/acme/dashboard',
        url: '/api/ext/assets/acme/d.html',
        roles: [],
      },
    ])
    expect(normalizeUiExtensionPages(null)).toEqual([])
    expect(normalizeUiExtensionPages({ items: [] })).toEqual([])
    // 非法 path（非 / 开头或 // 开头）回退为 /ext/<pluginId>/<id>（并编码）
    expect(
      normalizeUiExtensionPages([{ pluginId: 'a b', id: 'c/d', url: '/u', path: 'https://evil' }])[0].path,
    ).toBe('/ext/a%20b/c%2Fd')
    expect(extensionPagePath(PAGE_B)).toBe('/ext/warehouse/settings')
  })

  it('按插件显示名（再插件 id）→ 页面 label/id 排序；不修改原数组', () => {
    const input = [PAGE_B, PAGE_C, PAGE_A]
    const snapshot = input.map((p) => `${p.pluginId}/${p.id}`)
    const sorted = sortUiExtensionPages(input)
    expect(sorted.map((p) => `${p.pluginId}/${p.id}`)).toEqual(['acme/dashboard', 'warehouse/settings', 'warehouse/accounts'])
    expect(input.map((p) => `${p.pluginId}/${p.id}`)).toEqual(snapshot)
    expect(sorted).not.toBe(input)
    // 插件显示名相同则按 pluginId 排
    const sameName = sortUiExtensionPages([
      { ...PAGE_A, pluginId: 'z', pluginDisplayName: '同名', id: 'p', label: 'P1' },
      { ...PAGE_A, pluginId: 'a', pluginDisplayName: '同名', id: 'p', label: 'P1' },
    ])
    expect(sameName.map((p) => p.pluginId)).toEqual(['a', 'z'])
  })

  it('导航 testid / 按 pluginId+pageId 查找 / 按 pathname 查找（含 URL 编码与尾斜杠）', () => {
    expect(extensionPageNavTestId(PAGE_A)).toBe('nav-ext-warehouse-accounts')
    expect(findUiExtensionPage([PAGE_A, PAGE_B], 'warehouse', 'settings')).toEqual(PAGE_B)
    expect(findUiExtensionPage([PAGE_A], 'warehouse', 'missing')).toBeUndefined()
    expect(findUiExtensionPageForPath([PAGE_A], '/ext/warehouse/accounts')).toEqual(PAGE_A)
    expect(findUiExtensionPageForPath([PAGE_A], '/ext/warehouse/accounts/')).toEqual(PAGE_A)
    expect(findUiExtensionPageForPath([PAGE_A], '/ext/warehouse/other')).toBeUndefined()
    const encoded = { ...PAGE_A, pluginId: 'a b', id: 'c/d', path: '/ext/a%20b/c%2Fd' }
    expect(findUiExtensionPageForPath([encoded], '/ext/a%20b/c%2Fd')).toEqual(encoded)
    expect(findUiExtensionPageForPath([PAGE_A], '/accounts')).toBeUndefined()
  })
})

describe('插件 Web 页面缓存（/api/ext/ui）', () => {
  it('并发加载只请求一次并缓存；空列表也会被缓存', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse([PAGE_A, PAGE_C]))
    vi.stubGlobal('fetch', fetchMock)
    const [first, second] = await Promise.all([loadUiExtensionPages(true), loadUiExtensionPages(true)])
    expect(first).toEqual([PAGE_A, PAGE_C])
    expect(second).toEqual([PAGE_A, PAGE_C])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/ext/ui')
    expect(await loadUiExtensionPages()).toEqual([PAGE_A, PAGE_C])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getCachedUiExtensionPages()).toEqual([PAGE_A, PAGE_C])

    resetUiExtensionPagesCacheForTest()
    const emptyFetch = vi.fn().mockResolvedValueOnce(jsonResponse([]))
    vi.stubGlobal('fetch', emptyFetch)
    expect(await loadUiExtensionPages()).toEqual([])
    expect(getCachedUiExtensionPages()).toEqual([])
    expect(await loadUiExtensionPages()).toEqual([])
    expect(emptyFetch).toHaveBeenCalledTimes(1)
  })

  it('force 重新拉取；失败不污染缓存且可重试', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse([PAGE_A]))
      .mockResolvedValueOnce(jsonResponse([PAGE_A, PAGE_B]))
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(jsonResponse([]))
    vi.stubGlobal('fetch', fetchMock)
    expect(await loadUiExtensionPages()).toEqual([PAGE_A])
    expect(await loadUiExtensionPages(true)).toEqual([PAGE_A, PAGE_B])
    expect(getCachedUiExtensionPages()).toEqual([PAGE_A, PAGE_B])
    await expect(loadUiExtensionPages(true)).rejects.toThrow()
    expect(getCachedUiExtensionPages()).toBeNull()
    expect(await loadUiExtensionPages()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('invalidate 清空缓存并通知订阅者；丢弃进行中的旧请求；取消订阅后不再通知', async () => {
    let resolveFirst: (res: Response) => void = () => {}
    const firstPending = new Promise<Response>((resolve) => {
      resolveFirst = resolve
    })
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstPending)
      .mockResolvedValueOnce(jsonResponse([PAGE_C]))
    vi.stubGlobal('fetch', fetchMock)
    const firstLoad = loadUiExtensionPages()
    const listener = vi.fn()
    const unsubscribe = subscribeUiExtensionPages(listener)
    invalidateUiExtensionPagesCache()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getCachedUiExtensionPages()).toBeNull()
    const secondLoad = loadUiExtensionPages()
    resolveFirst(jsonResponse([PAGE_A]))
    expect(await firstLoad).toEqual([PAGE_A])
    expect(await secondLoad).toEqual([PAGE_C])
    expect(getCachedUiExtensionPages()).toEqual([PAGE_C])
    unsubscribe()
    invalidateUiExtensionPagesCache()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('mock 插件页面（/api/ext/ui 演示辅助）', () => {
  it('默认没有页面；setMockExtensionPagesForTesting 设置后通知缓存失效并可读取；reset 清空', () => {
    expect(getMockExtensionPagesForTesting()).toEqual([])
    const listener = vi.fn()
    const unsubscribe = subscribeUiExtensionPages(listener)
    setMockExtensionPagesForTesting([PAGE_A])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getCachedUiExtensionPages()).toBeNull()
    expect(getMockExtensionPagesForTesting()).toEqual([PAGE_A])
    // 返回副本，修改不影响 mock 内部状态
    const copy = getMockExtensionPagesForTesting()
    copy[0].label = '被外部修改'
    copy.push(PAGE_B)
    expect(getMockExtensionPagesForTesting()).toEqual([PAGE_A])
    resetMockExtensionPagesForTesting()
    expect(getMockExtensionPagesForTesting()).toEqual([])
    unsubscribe()
  })
})
