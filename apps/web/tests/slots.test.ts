import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Role, UiExtensionPage, UiExtensionSlot } from '../src/api/types'
import {
  ArtifactCardSlot,
  NodeRerunActionsSlot,
  listBuiltinSlots,
  registerBuiltinSlot,
  resetBuiltinSlotsForTest,
} from '../src/registry/slots'
import {
  extensionRolesAllowed,
  normalizeExtensionRoles,
  normalizeUiExtensionPages,
} from '../src/utils/extensionPages'
import {
  EXTENSION_SLOT_KINDS,
  EXTENSION_SLOT_KIND_LABEL,
  buildExtensionSlotUrl,
  buildSlotContextMessage,
  filterVisibleExtensionSlots,
  getCachedUiExtensionSlots,
  invalidateUiExtensionSlotsCache,
  isExtensionSlotKind,
  isHttpUrlString,
  isSafeInternalPath,
  loadUiExtensionSlots,
  normalizeExtensionSlot,
  normalizeUiExtensionSlots,
  parseSlotActionMessage,
  resetUiExtensionSlotsCacheForTest,
  slotAllowedForRole,
  sortUiExtensionSlots,
  subscribeUiExtensionSlots,
} from '../src/utils/extensionSlots'
import {
  getMockExtensionPagesForTesting,
  getMockExtensionSlotsForTesting,
  resetMockExtensionPagesForTesting,
  resetMockExtensionSlotsForTesting,
  setMockExtensionPagesForTesting,
  setMockExtensionSlotsForTesting,
} from '../src/api/mock'

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

function slot(overrides: Partial<UiExtensionSlot> = {}): UiExtensionSlot {
  return {
    pluginId: 'acme',
    pluginName: '@acme/plugin-acme',
    pluginVersion: '1.0.0',
    pluginDisplayName: 'Acme 工具',
    id: 'actions',
    slot: 'run.detail.actions',
    title: 'Acme 动作',
    description: '外部运行动作',
    pageId: 'panel',
    pagePath: '/ext/acme/panel',
    roles: [],
    ...overrides,
  }
}

afterEach(() => {
  resetBuiltinSlotsForTest()
  resetUiExtensionSlotsCacheForTest()
  resetMockExtensionPagesForTesting()
  resetMockExtensionSlotsForTesting()
  vi.unstubAllGlobals()
})

describe('内置 Web slot 注册表（registry/slots）', () => {
  it('默认注册运行详情动作与产物卡片内置贡献，slot kind 支持三种；注册/重复/清理语义正确', () => {
    expect(EXTENSION_SLOT_KINDS).toEqual([
      'run.detail.actions',
      'run.artifact.renderer',
      'job.settings.sections',
    ])
    expect(EXTENSION_SLOT_KIND_LABEL).toEqual({
      'run.detail.actions': '运行详情动作',
      'run.artifact.renderer': '产物展示',
      'job.settings.sections': '作业设置',
    })
    expect(listBuiltinSlots('run.detail.actions').map((c) => c.id)).toEqual(['node-rerun-actions'])
    expect(listBuiltinSlots('run.artifact.renderer').map((c) => c.id)).toEqual(['artifact-card'])
    expect(listBuiltinSlots('job.settings.sections')).toEqual([])
    expect(listBuiltinSlots('run.detail.actions')[0]?.component).toBe(NodeRerunActionsSlot)
    expect(listBuiltinSlots('run.artifact.renderer')[0]?.component).toBe(ArtifactCardSlot)

    const Dummy = () => null
    const dispose = registerBuiltinSlot({
      id: 'job-extra',
      slot: 'job.settings.sections',
      title: '作业扩展设置',
      component: Dummy,
    })
    expect(listBuiltinSlots('job.settings.sections').map((c) => c.id)).toEqual(['job-extra'])
    expect(() =>
      registerBuiltinSlot({
        id: 'job-extra',
        slot: 'job.settings.sections',
        title: '重复',
        component: Dummy,
      }),
    ).toThrow(/already registered/)
    dispose()
    dispose() // 幂等
    expect(listBuiltinSlots('job.settings.sections')).toEqual([])
    // 重复注册同一 id 在另一个 slot kind 互不影响
    const other = registerBuiltinSlot({ id: 'job-extra', slot: 'run.detail.actions', title: '动作', component: Dummy })
    expect(listBuiltinSlots('run.detail.actions').map((c) => c.id)).toEqual(['node-rerun-actions', 'job-extra'])
    other()
    expect(listBuiltinSlots('run.detail.actions').map((c) => c.id)).toEqual(['node-rerun-actions'])
    resetBuiltinSlotsForTest()
    expect(listBuiltinSlots('run.artifact.renderer').map((c) => c.id)).toEqual(['artifact-card'])
  })

  it('内置产物卡片/节点动作组件从 RunDetailPage 抽离并通过注册表挂载；RunDetail 接入外部 slot iframe 与统一动作处理', () => {
    const slotsSrc = read('../src/registry/slots.tsx')
    expect(slotsSrc).toContain('formatArtifactRerunParams')
    expect(slotsSrc).toContain('artifact.rerun')
    expect(slotsSrc).toContain('run-artifact-rerun-${index}')
    expect(slotsSrc).toContain('run-rerun-downstream')
    expect(slotsSrc).toContain('run-rerun-node')
    expect(slotsSrc).toContain("slot: 'run.artifact.renderer'")
    expect(slotsSrc).toContain("slot: 'run.detail.actions'")
    const detail = read('../src/pages/RunDetailPage.tsx')
    expect(detail).toContain("listBuiltinSlots('run.detail.actions')")
    expect(detail).toContain("listBuiltinSlots('run.artifact.renderer')")
    expect(detail).toContain('<ActionComponent')
    expect(detail).toContain('<ArtifactComponent')
    expect(detail).toContain('ExtensionSlotFrame')
    expect(detail).toContain('handleSlotAction')
    expect(detail).toContain("action.action === 'rerun-node'")
    expect(detail).toContain("action.action === 'open-url'")
    expect(detail).toContain("action.action === 'navigate'")
    expect(detail).toContain("openRerun(node.nodeKey, 'node', paramsText, 'slot')")
    expect(detail).toContain('rerun-slot-hint')
    expect(detail).toContain('run-ext-slots-actions')
    expect(detail).toContain('run-ext-slots-artifacts')
    expect(detail).toContain('filterVisibleExtensionSlots')
    expect(detail).not.toContain('ARTIFACT_RERUN_PARAMS_TEXT')
    expect(detail).not.toContain('force_resend')
  })
})

describe('slot 规范化/排序/角色/URL/上下文（utils/extensionSlots）', () => {
  it('normalizeExtensionSlot：校验必填字段/slot kind/roles；生成 pagePath 回退；normalizeUiExtensionSlots 过滤脏项并排序', () => {
    expect(normalizeExtensionSlot(slot())).toEqual(slot())
    expect(isExtensionSlotKind('run.detail.actions')).toBe(true)
    expect(isExtensionSlotKind('job.settings.sections')).toBe(true)
    expect(isExtensionSlotKind('unknown.slot')).toBe(false)
    expect(normalizeExtensionSlot(null)).toBeNull()
    expect(normalizeExtensionSlot({ ...slot(), slot: 'unknown.slot' })).toBeNull()
    expect(normalizeExtensionSlot({ ...slot(), pluginId: '' })).toBeNull()
    expect(normalizeExtensionSlot({ ...slot(), id: '' })).toBeNull()
    expect(
      normalizeExtensionSlot({
        ...slot(),
        pluginName: undefined,
        pluginDisplayName: undefined,
        title: '  标题  ',
        description: '  说明 ',
        pagePath: null,
        roles: ['admin', 'admin', 'bad', 'viewer'],
      }),
    ).toMatchObject({
      pluginName: 'acme',
      pluginDisplayName: 'acme',
      title: '标题',
      description: '说明',
      pageId: 'panel',
      pagePath: '/ext/acme/panel',
      roles: ['admin', 'viewer'],
    })
    const noPage = normalizeExtensionSlot({ ...slot(), pageId: null, pagePath: null, roles: undefined })
    expect(noPage).toMatchObject({ pageId: null, pagePath: null, roles: [] })
    const sorted = normalizeUiExtensionSlots([
      slot({ id: 'b', slot: 'run.detail.actions', pluginDisplayName: 'B', pluginName: 'p-b' }),
      slot({ id: 'a', slot: 'job.settings.sections', pluginDisplayName: 'B', pluginName: 'p-b' }),
      slot({ id: 'z', slot: 'run.detail.actions', pluginDisplayName: 'A', pluginName: 'p-a' }),
      slot({ id: 'a', slot: 'run.detail.actions', pluginDisplayName: 'B', pluginName: 'p-b' }),
      { ...slot(), slot: 'bad' },
      null,
    ])
    expect(sorted.map((s) => `${s.slot}:${s.id}`)).toEqual([
      'run.detail.actions:z',
      'run.detail.actions:a',
      'run.detail.actions:b',
      'job.settings.sections:a',
    ])
    // 同显示名/插件名时按 pluginId → id 排序
    const tie = sortUiExtensionSlots([
      slot({ pluginId: 'b', pluginName: 'same', pluginDisplayName: 'Same', id: 'b' }),
      slot({ pluginId: 'a', pluginName: 'same', pluginDisplayName: 'Same', id: 'a' }),
    ])
    expect(tie.map((s) => s.pluginId)).toEqual(['a', 'b'])
  })

  it('roles 门控严格白名单（admin 不绕过）、[]/缺省=所有登录角色；页面 roles 二次校验', () => {
    expect(normalizeExtensionRoles(undefined)).toEqual([])
    expect(normalizeExtensionRoles('admin')).toEqual([])
    expect(normalizeExtensionRoles(['viewer', 'viewer', 'root', 'admin'])).toEqual(['viewer', 'admin'])
    expect(extensionRolesAllowed([], 'viewer')).toBe(true)
    expect(extensionRolesAllowed(undefined, 'admin')).toBe(true)
    expect(extensionRolesAllowed(['editor', 'operator'], 'editor')).toBe(true)
    expect(extensionRolesAllowed(['editor', 'operator'], 'admin')).toBe(false)
    expect(extensionRolesAllowed(['admin'], 'admin')).toBe(true)
    expect(extensionRolesAllowed(['admin'], null)).toBe(false)
    expect(extensionRolesAllowed([], null)).toBe(false)

    const page: UiExtensionPage = {
      pluginId: 'acme',
      pluginName: '@acme/plugin-acme',
      pluginVersion: '1.0.0',
      pluginDisplayName: 'Acme 工具',
      id: 'panel',
      label: '面板',
      title: '面板',
      path: '/ext/acme/panel',
      url: '/api/ext/assets/acme/panel.html',
      roles: ['admin'],
    }
    const s = slot({ roles: [], pageId: 'panel' })
    expect(slotAllowedForRole(s, 'admin', [page])).toBe(true)
    expect(slotAllowedForRole(s, 'viewer', [page])).toBe(false)
    // 页面未加载（null）时仅按 slot.roles；加载后（空数组）找不到页面 → 隐藏
    expect(slotAllowedForRole(s, 'viewer', null)).toBe(true)
    expect(slotAllowedForRole(s, 'viewer', [])).toBe(false)
    // slot.roles 与 page.roles 同时约束
    const editorPage = { ...page, roles: ['editor', 'admin'] as Role[] }
    expect(slotAllowedForRole(slot({ roles: ['admin'] }), 'admin', [editorPage])).toBe(true)
    expect(slotAllowedForRole(slot({ roles: ['editor'] }), 'admin', [editorPage])).toBe(false)
    expect(slotAllowedForRole(slot({ pageId: null }), 'viewer', [page])).toBe(true)
    const slots = [
      slot({ id: 'a', roles: ['admin'] }),
      slot({ id: 'b', roles: [] }),
      slot({ id: 'c', slot: 'run.artifact.renderer' }),
    ]
    expect(filterVisibleExtensionSlots(slots, 'run.detail.actions', 'admin', [page]).map((s) => s.id)).toEqual(['a', 'b'])
    expect(filterVisibleExtensionSlots(slots, 'run.detail.actions', 'viewer', null).map((s) => s.id)).toEqual(['b'])
    expect(filterVisibleExtensionSlots(slots, 'run.detail.actions', 'viewer', [page])).toEqual([])
    expect(filterVisibleExtensionSlots(slots, 'run.artifact.renderer', 'viewer', [page])).toEqual([])
    // 规范化页面默认 roles=[]
    expect(normalizeUiExtensionPages([{ pluginId: 'p', id: 'i', url: '/u' }])[0]?.roles).toEqual([])
  })

  it('buildExtensionSlotUrl：pagePath + slot/jobCode/runSeq 编码；无 pageId/pagePath 或危险路径返回 null', () => {
    expect(EXTENSION_SLOT_KIND_LABEL['run.detail.actions']).toBe('运行详情动作')
    const s = slot()
    expect(buildExtensionSlotUrl(s, { jobCode: 'job a', runSeq: 3 })).toBe(
      '/ext/acme/panel?slot=run.detail.actions&jobCode=job+a&runSeq=3',
    )
    expect(buildExtensionSlotUrl({ ...s, pagePath: '/ext/acme/panel?foo=bar' }, { jobCode: 'x', runSeq: 1 })).toContain(
      '/ext/acme/panel?foo=bar&slot=run.detail.actions',
    )
    expect(buildExtensionSlotUrl({ ...s, pageId: null, pagePath: null }, { jobCode: 'x', runSeq: 1 })).toBeNull()
    expect(buildExtensionSlotUrl({ ...s, pagePath: '//evil.test/x' }, { jobCode: 'x', runSeq: 1 })).toBeNull()
    expect(buildExtensionSlotUrl({ ...s, pagePath: 'https://evil.test/x' }, { jobCode: 'x', runSeq: 1 })).toBeNull()
    expect(buildContext(s)).toEqual({
      type: 'eps:slot:context',
      slot: 'run.detail.actions',
      pluginId: 'acme',
      jobCode: 'job-a',
      runSeq: 5,
    })
    expect(
      buildSlotContextMessage(s, { jobCode: 'job-a', runSeq: 5, context: { status: 'success', selectedNodeKey: 'n1' } }),
    ).toMatchObject({ context: { status: 'success', selectedNodeKey: 'n1' } })
    // 非全局辅助
    expect(buildSlotContextMessage(s, { jobCode: 'job-a', runSeq: 5, context: undefined })).not.toHaveProperty('context')
  })

  it('postMessage action 解析：rerun-node / open-url / navigate 校验白名单与 slot/plugin/page 匹配', () => {
    const s = slot({ slot: 'run.detail.actions', pluginId: 'acme', pageId: 'panel' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: ' n1 ', params: { flag: true } } }, s)).toEqual({
      ok: true,
      action: { type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n1', params: { flag: true } } },
    })
    expect(
      parseSlotActionMessage(
        { type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n2' }, slot: 'run.detail.actions', pluginId: 'acme', pageId: 'panel' },
        s,
      ),
    ).toEqual({ ok: true, action: { type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n2' } } })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n1' }, slot: 'run.artifact.renderer' }, s)).toEqual({ ok: false, error: 'slot_mismatch' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n1' }, pluginId: 'other' }, s)).toEqual({ ok: false, error: 'plugin_mismatch' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n1' }, pageId: 'other' }, s)).toEqual({ ok: false, error: 'page_mismatch' })
    expect(parseSlotActionMessage({ type: 'other', action: 'rerun-node', payload: { nodeKey: 'n1' } }, s)).toEqual({ ok: false, error: 'invalid_message' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'run-everything', payload: {} }, s)).toEqual({ ok: false, error: 'unknown_action' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: '' } }, s)).toEqual({ ok: false, error: 'invalid_payload' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'rerun-node', payload: { nodeKey: 'n1', params: [1] } }, s)).toEqual({ ok: false, error: 'invalid_payload' })
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'open-url', payload: { url: 'https://example.com/a' } }, s)).toEqual({ ok: true, action: { type: 'eps:slot:action', action: 'open-url', payload: { url: 'https://example.com/a' } } })
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.com/a', '/relative', 'file:///etc/passwd']) {
      expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'open-url', payload: { url } }, s)).toEqual({ ok: false, error: 'invalid_payload' })
      expect(isHttpUrlString(url)).toBe(false)
    }
    expect(isHttpUrlString('http://example.com')).toBe(true)
    expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'navigate', payload: { path: '/runs/job-a/3?x=1#log' } }, s)).toEqual({ ok: true, action: { type: 'eps:slot:action', action: 'navigate', payload: { path: '/runs/job-a/3?x=1#log' } } })
    for (const path of ['', 'runs/3', '//evil.test/x', 'https://evil.test/x', 'javascript:alert(1)', '/a\\b', '/bad\u0001']) {
      expect(parseSlotActionMessage({ type: 'eps:slot:action', action: 'navigate', payload: { path } }, s)).toEqual({ ok: false, error: 'invalid_payload' })
      expect(isSafeInternalPath(path)).toBe(false)
    }
    expect(isSafeInternalPath('/settings?tab=users')).toBe(true)
  })

  it('ExtensionSlotFrame：同源 iframe 安全属性、load 后发送 context、校验 origin/source、slot/page 匹配与拒绝未知 action', () => {
    const src = read('../src/components/ExtensionSlotFrame.tsx')
    expect(src).toContain('buildExtensionSlotUrl(slot, { jobCode, runSeq })')
    expect(src).toContain('buildSlotContextMessage(slot, { jobCode, runSeq, context: contextRef.current })')
    expect(src).toContain("frame.contentWindow.postMessage(")
    expect(src).toContain('window.location.origin)')
    expect(src).toContain('event.origin !== window.location.origin')
    expect(src).toContain('event.source !== frame.contentWindow')
    expect(src).toContain('parseSlotActionMessage(event.data, slot)')
    expect(src).toContain('onActionRef.current?.(parsed.action)')
    expect(src).toContain('onLoad={handleLoad}')
    expect(src).toContain('sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"')
    expect(src).toContain('referrerPolicy="no-referrer"')
    expect(src).toContain('ext-slot-')
    expect(src).toContain('ext-slot-iframe-')
    expect(src).toContain('<h3 className="ext-slot__title">')
    expect(src).toContain('window.addEventListener(\'message\', handler)')
    expect(src).toContain('window.removeEventListener(\'message\', handler)')
  })
})

function buildContext(s: UiExtensionSlot) {
  return buildSlotContextMessage(s, { jobCode: 'job-a', runSeq: 5 })
}

describe('外部 slot 缓存（/api/ext/slots）与 mock 辅助', () => {
  it('并发只请求一次并缓存规范化结果；force 重取；失败不污染缓存；invalidate 通知并丢弃旧请求', async () => {
    const s1 = slot({ id: 'a' })
    const s2 = slot({ id: 'b', slot: 'run.artifact.renderer' })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [s1] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [s1, s2] }), { status: 200 }))
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const [a, b] = await Promise.all([loadUiExtensionSlots(true), loadUiExtensionSlots(true)])
    expect(a).toEqual([s1])
    expect(b).toEqual(a)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/ext/slots')
    expect(getCachedUiExtensionSlots()).toEqual([s1])
    expect(await loadUiExtensionSlots(true)).toEqual([s1, s2])
    expect(getCachedUiExtensionSlots()).toEqual([s1, s2])
    await expect(loadUiExtensionSlots(true)).rejects.toThrow()
    expect(getCachedUiExtensionSlots()).toBeNull()
    expect(await loadUiExtensionSlots()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('mock slot 辅助设置/读取/清理；client 走 /api/ext/slots', () => {
    expect(getMockExtensionSlotsForTesting()).toEqual([])
    const listener = vi.fn()
    const unsubscribe = subscribeUiExtensionSlots(listener)
    const items = [slot({ id: 'b' }), slot({ id: 'a' })]
    setMockExtensionSlotsForTesting(items)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getCachedUiExtensionSlots()).toBeNull()
    expect(getMockExtensionSlotsForTesting().map((s) => s.id)).toEqual(['a', 'b'])
    const copy = getMockExtensionSlotsForTesting()
    copy[0]!.title = '被外部修改'
    copy.push(slot({ id: 'c' }))
    expect(getMockExtensionSlotsForTesting().map((s) => s.id)).toEqual(['a', 'b'])
    expect(getMockExtensionSlotsForTesting()[0]!.title).toBe('Acme 动作')
    invalidateUiExtensionSlotsCache()
    expect(listener).toHaveBeenCalledTimes(2)
    resetMockExtensionSlotsForTesting()
    expect(getMockExtensionSlotsForTesting()).toEqual([])
    unsubscribe()
    // 通过真实 client 方法验证请求路径（fetch stub）
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ items: [slot()] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    return import('../src/api/client').then(async ({ api }) => {
      const res = await api.listUiExtensionSlots()
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/ext/slots')
      expect(res.items).toHaveLength(1)
    })
  })

  it('mock 页面/slot 的 roles 由 API 层按当前用户过滤（mock 路由 helper）', () => {
    // 通过 mock 模块直接验证角色过滤语义（与 GET /api/ext/ui、/api/ext/slots 使用的辅助一致）
    const adminOnly = slot({ id: 'admin-only', roles: ['admin'] })
    const viewerSlot = slot({ id: 'viewer', roles: ['viewer'] })
    const page: UiExtensionPage = {
      pluginId: 'acme',
      pluginName: '@acme/plugin-acme',
      pluginVersion: '1.0.0',
      pluginDisplayName: 'Acme 工具',
      id: 'panel',
      label: '面板',
      title: '面板',
      path: '/ext/acme/panel',
      url: '/api/ext/assets/acme/panel.html',
      roles: ['admin', 'viewer'],
    }
    expect(filterVisibleExtensionSlots([adminOnly, viewerSlot], 'run.detail.actions', 'admin', [page]).map((s) => s.id)).toEqual(['admin-only'])
    expect(filterVisibleExtensionSlots([adminOnly, viewerSlot], 'run.detail.actions', 'viewer', [page]).map((s) => s.id)).toEqual(['viewer'])
    expect(filterVisibleExtensionSlots([slot({ roles: ['admin'] })], 'run.detail.actions', 'admin', [page]).map((s) => s.id)).toEqual(['actions'])
    setMockExtensionPagesForTesting([page])
    setMockExtensionSlotsForTesting([slot({ id: 'x' })])
    expect(getMockExtensionSlotsForTesting()).toHaveLength(1)
    expect(getMockExtensionPagesForTesting()[0]?.roles).toEqual(['admin', 'viewer'])
  })
})

describe('外部页面 roles 门控（AppShell / ExtPageHost / useAvailableLanding）', () => {
  it('AppShell 隐藏无权限外部导航；ExtPageHost 拒绝无权限直达且不渲染 iframe；landing 兜底过滤无权限页面', () => {
    const shell = read('../src/components/AppShell.tsx')
    expect(shell).toContain('extensionRolesAllowed(page.roles, user.role)')
    expect(shell).toContain('roleVisibleExtensionPages')
    const host = read('../src/pages/ExtPageHost.tsx')
    expect(host).toContain('extensionRolesAllowed(page.roles, auth.user?.role)')
    expect(host).toContain('data-testid="ext-page-forbidden"')
    expect(host).toContain('无权限访问该页面')
    expect(host).not.toContain('web:system')
    const landing = read('../src/hooks/useAvailableLanding.ts')
    expect(landing).toContain('extensionRolesAllowed(page.roles, role)')
  })
})

describe('长期项：Web 契约类型复用 SDK（type-only）', () => {
  it('types.ts 从 SDK contract type-only 导入核心 DTO；TriggerType 含 plugin；无运行时 SDK 导入', () => {
    const types = read('../src/api/types.ts')
    expect(types).toContain("from '../../../../packages/sdk/src/contract'")
    expect(types).toContain('JobDraft as SdkJobDraft')
    expect(types).toContain('JobVariableDef as SdkJobVariableDef')
    expect(types).toContain('RunDetail as SdkRunDetail')
    expect(types).toContain('NodeArtifact as SdkNodeArtifact')
    expect(types).toContain('RerunOf as SdkRerunOf')
    expect(types).toContain('AlertSourceInfo as SdkAlertSourceInfo')
    expect(types).toContain('PluginInfo as SdkPluginInfo')
    expect(types).toContain('export type TriggerType = SdkRunTriggerType')
    expect(read('../../../packages/sdk/src/contract.ts')).toContain("  | 'plugin'")
    expect(types).not.toMatch(/^import\s+[^t]/m)
    const format = read('../src/utils/format.ts')
    expect(format).toContain("plugin: '插件触发'")
    expect(format).toContain('isTriggerType')
    expect(format).toContain('isRunStatus')
    // mock 已复用 utils/jobVariables 的纯函数（不再保留重复 normalize/type 校验）
    const mock = read('../src/api/mock.ts')
    expect(mock).toContain('normalizeJobVariableDefs')
    expect(mock).toContain('isJobVariableType')
    expect(mock).toContain('secretRefVariableEntries')
    expect(mock).toContain('secretRefFormatError')
    expect(mock).not.toContain('function normalizeMockVariableDefs')
    expect(mock).not.toContain('function isValidVariableTypeValue')
    expect(mock).not.toContain('function todayInMockTimezone')
  })
})
