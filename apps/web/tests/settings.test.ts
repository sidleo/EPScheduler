import { describe, expect, it } from 'vitest'
import { safeTestId } from '../src/utils/plugins'
import {
  SETTINGS_BUILTIN_SECTIONS,
  legacySystemRedirectTarget,
  normalizePluginSettings,
  pluginSettingsTabKey,
  resolveSettingsTab,
  resolveSettingsTabForRole,
  settingsBackedExternalPageKeys,
  settingsExternalPageKey,
  settingsPluginFrameTestId,
  settingsPluginSectionTestId,
  sortPluginSettings,
} from '../src/utils/settings'

function settingsItem(overrides: Record<string, unknown>) {
  return {
    pluginId: 'acme-eps-plugin-notify',
    pluginName: '@acme/eps-plugin-notify',
    pluginVersion: '1.2.0',
    pluginDisplayName: '通知节点包',
    id: 'notify',
    title: '通知设置',
    description: '配置通知渠道与默认接收人。',
    order: 100,
    pageId: 'settings',
    url: '/api/ext/assets/acme-eps-plugin-notify/notify.html?v=1.2.0',
    path: '/ext/acme-eps-plugin-notify/settings',
    label: '通知设置',
    ...overrides,
  }
}

describe('safeTestId（插件/组件 testid 片段）', () => {
  it('既有 ASCII 插件包名/组件 id 保持不变；中文与其它字符安全折叠', () => {
    expect(safeTestId('@epscheduler/plugin-jobs')).toBe('epscheduler-plugin-jobs')
    expect(safeTestId('@acme/eps-plugin-notify')).toBe('acme-eps-plugin-notify')
    expect(safeTestId('web:jobs')).toBe('web-jobs')
    expect(safeTestId('node:general.noop')).toBe('node-general-noop')
    expect(safeTestId('  A -- B  ')).toBe('A-B')
    expect(safeTestId('!!!')).toBe('')
  })
})

describe('设置页分区纯函数', () => {
  it('内置分区固定为 系统概览/用户管理/操作记录，保留 system-tab-* testid', () => {
    expect(SETTINGS_BUILTIN_SECTIONS.map((s) => [s.key, s.title, s.testId])).toEqual([
      ['info', '系统概览', 'system-tab-info'],
      ['users', '用户管理', 'system-tab-users'],
      ['audit', '操作记录', 'system-tab-audit'],
    ])
    for (const section of SETTINGS_BUILTIN_SECTIONS) {
      expect(section.description.length).toBeGreaterThan(0)
    }
  })

  it('normalizePluginSettings：过滤缺少 pluginId/id/url 的脏条目；description 缺省 ""；order 缺省/非法按 100；字段回退', () => {
    const normalized = normalizePluginSettings([
      settingsItem({ id: 'notify', order: 20 }),
      settingsItem({ id: 'no-description', description: undefined, order: 10, title: '', label: '账号设置', pluginDisplayName: '', pluginVersion: undefined }),
      settingsItem({ pluginId: '' }),
      settingsItem({ id: '' }),
      settingsItem({ url: '' }),
      null,
      'bad',
    ])
    expect(normalized).toHaveLength(2)
    const noDescription = normalized.find((item) => item.id === 'no-description')!
    expect(noDescription.description).toBe('')
    expect(noDescription.title).toBe('账号设置')
    expect(noDescription.pluginDisplayName).toBe('@acme/eps-plugin-notify')
    expect(noDescription.pluginVersion).toBe('')
    expect(normalizePluginSettings([settingsItem({ order: 'bad' as unknown as number })]).map((i) => i.order)).toEqual([100])
    expect(normalizePluginSettings(undefined)).toEqual([])
    expect(normalizePluginSettings({ items: [] })).toEqual([])
  })

  it('sortPluginSettings：order 升序 → pluginDisplayName → pluginName → id（码点比较），不修改原数组', () => {
    const items = [
      settingsItem({ id: 'b', order: 20, pluginDisplayName: 'Beta', pluginName: '@z/plugin' }),
      settingsItem({ id: 'a', order: 10, pluginDisplayName: 'Zeta', pluginName: '@z/plugin' }),
      settingsItem({ id: 'c', order: 20, pluginDisplayName: 'Alpha', pluginName: '@a/plugin' }),
      settingsItem({ id: 'd', order: 20, pluginDisplayName: 'Alpha', pluginName: '@a/plugin' }),
      settingsItem({ id: 'e', order: 20, pluginDisplayName: 'Alpha', pluginName: '@a/plugin' }),
    ]
    const sorted = sortPluginSettings(items)
    expect(sorted.map((i) => i.id)).toEqual(['a', 'c', 'd', 'e', 'b'])
    expect(items.map((i) => i.id)).toEqual(['b', 'a', 'c', 'd', 'e'])
  })

  it('pluginSettingsTabKey/testids：plugin:<pluginId>:<id>；selector/testid 按 pluginId-id 拼接', () => {
    const item = settingsItem({})
    expect(pluginSettingsTabKey(item)).toBe('plugin:acme-eps-plugin-notify:notify')
    expect(settingsPluginSectionTestId(item)).toBe('settings-plugin-section-acme-eps-plugin-notify-notify')
    expect(settingsPluginFrameTestId(item)).toBe('settings-plugin-frame-acme-eps-plugin-notify-notify')
  })

  it('resolveSettingsTab：保留 ?tab=info|users|audit；插件分区仅在 API 返回项存在时有效；未知/缺失回退 info', () => {
    const pluginKeys = ['plugin:acme-eps-plugin-notify:notify', 'plugin:acme-eps-plugin-export:export']
    expect(resolveSettingsTab('info', pluginKeys)).toBe('info')
    expect(resolveSettingsTab('users', pluginKeys)).toBe('users')
    expect(resolveSettingsTab('audit', pluginKeys)).toBe('audit')
    expect(resolveSettingsTab(pluginKeys[0], pluginKeys)).toBe(pluginKeys[0])
    expect(resolveSettingsTab('plugin:gone:settings', pluginKeys)).toBe('info')
    expect(resolveSettingsTab(null, pluginKeys)).toBe('info')
    expect(resolveSettingsTab('', pluginKeys)).toBe('info')
    expect(resolveSettingsTab('unknown', pluginKeys)).toBe('info')
  })

  it('legacySystemRedirectTarget：/system → /settings，保留 ?tab= 查询参数与 hash（不重复前导符号）', () => {
    expect(legacySystemRedirectTarget('', '')).toBe('/settings')
    expect(legacySystemRedirectTarget('?tab=users', '')).toBe('/settings?tab=users')
    expect(legacySystemRedirectTarget('?tab=audit&page=2', '')).toBe('/settings?tab=audit&page=2')
    expect(legacySystemRedirectTarget('?tab=users', '#section')).toBe('/settings?tab=users#section')
    expect(legacySystemRedirectTarget('tab=users', 'section')).toBe('/settings?tab=users#section')
    expect(legacySystemRedirectTarget('', '#audit')).toBe('/settings#audit')
  })
})

describe('设置页角色与外部导航隐藏（task-94）', () => {
  const notifyKey = 'plugin:acme-eps-plugin-notify:notify'
  const exportKey = 'plugin:acme-eps-plugin-export:export'

  it('admin 分区解析保持原行为：内置 info/users/audit 与插件分区可用，未知回退 info', () => {
    expect(resolveSettingsTabForRole('info', [notifyKey], true)).toBe('info')
    expect(resolveSettingsTabForRole('users', [notifyKey], true)).toBe('users')
    expect(resolveSettingsTabForRole('audit', [notifyKey], true)).toBe('audit')
    expect(resolveSettingsTabForRole(notifyKey, [notifyKey], true)).toBe(notifyKey)
    expect(resolveSettingsTabForRole('unknown', [notifyKey], true)).toBe('info')
    expect(resolveSettingsTabForRole(null, [notifyKey], true)).toBe('info')
  })

  it('非 admin 只允许插件分区：默认第一个插件分区；?tab=users/audit/未知回退第一个插件分区；无插件分区返回 null', () => {
    const pluginKeys = [notifyKey, exportKey]
    expect(resolveSettingsTabForRole(null, pluginKeys, false)).toBe(notifyKey)
    expect(resolveSettingsTabForRole('', pluginKeys, false)).toBe(notifyKey)
    expect(resolveSettingsTabForRole(exportKey, pluginKeys, false)).toBe(exportKey)
    expect(resolveSettingsTabForRole(notifyKey, pluginKeys, false)).toBe(notifyKey)
    // 内置参数对非 admin 不可用，回退到第一个插件分区
    expect(resolveSettingsTabForRole('users', pluginKeys, false)).toBe(notifyKey)
    expect(resolveSettingsTabForRole('audit', pluginKeys, false)).toBe(notifyKey)
    expect(resolveSettingsTabForRole('info', pluginKeys, false)).toBe(notifyKey)
    expect(resolveSettingsTabForRole('plugin:gone:x', pluginKeys, false)).toBe(notifyKey)
    // 没有任何插件设置 → 空态（返回 null），不会落到系统概览
    expect(resolveSettingsTabForRole(null, [], false)).toBeNull()
    expect(resolveSettingsTabForRole('users', [], false)).toBeNull()
  })

  it('settingsBackedExternalPageKeys：按 (pluginId,pageId) 匹配外部页面入口；pageId 为空不参与', () => {
    const items = normalizePluginSettings([
      settingsItem({ pluginId: 'demo-accounts', pluginName: '@acme/plugin-demo-accounts', id: 'accounts', title: '账号设置', pageId: 'accounts' }),
      settingsItem({ pluginId: 'acme-eps-plugin-notify', id: 'notify', pageId: 'notify' }),
      settingsItem({ pluginId: 'acme-eps-plugin-export', id: 'export', pageId: '' }),
    ])
    const keys = settingsBackedExternalPageKeys(items)
    expect(keys.has(settingsExternalPageKey('demo-accounts', 'accounts'))).toBe(true)
    expect(keys.has(settingsExternalPageKey('acme-eps-plugin-notify', 'notify'))).toBe(true)
    expect(keys.has(settingsExternalPageKey('acme-eps-plugin-export', 'export'))).toBe(false)
    // 同 pluginId 但不同 pageId 不匹配；同 pageId 不同 pluginId 不匹配
    expect(keys.has(settingsExternalPageKey('demo-accounts', 'other'))).toBe(false)
    expect(keys.has(settingsExternalPageKey('other-plugin', 'accounts'))).toBe(false)
    expect(settingsBackedExternalPageKeys([]).size).toBe(0)
  })
})
