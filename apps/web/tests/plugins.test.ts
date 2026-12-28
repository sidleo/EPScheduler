import { describe, expect, it } from 'vitest'
import type { PluginInfo } from '../src/api/types'
import {
  assertMockPluginWritableForTesting,
  getMockNodeCatalogForTesting,
  getMockPluginsForTesting,
  setMockBuiltinPluginEnabledForTesting,
  setMockPluginComponentEnabledForTesting,
} from '../src/api/mock'
import {
  BUILTIN_PLUGIN_NOTICE,
  canManagePlugin,
  canTogglePlugin,
  groupPluginsForList,
  pluginDisplayName,
  pluginsSummaryText,
  showsBuiltinReadonlyNotice,
  sortPluginComponents,
  sortPluginsForList,
} from '../src/utils/plugins'
import { describePermission } from '../src/utils/permissions'
import { ApiError } from '../src/api/client'
import { pluginErrorMessage, resolveComponentDependencies, resolvePluginDependencies } from '../src/utils/plugins'
import { describePluginError } from '../src/utils/pluginErrors'

function plugin(overrides: Partial<PluginInfo> & { name: string }): PluginInfo {
  return {
    version: '1.0.0',
    activeVersion: '1.0.0',
    installedVersions: ['1.0.0'],
    enabled: true,
    status: 'active',
    error: null,
    builtin: false,
    canDisable: true,
    displayName: '示例插件',
    description: '示例说明',
    source: null,
    permissions: [],
    nodes: [],
    requires: [],
    components: [],
    installedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}


/** 测试用：按 mock 真实组件元数据定位所属内置插件（不再手写 web:system 等虚构组件）。 */
function pluginNameForComponent(componentId: string): string {
  const builtin = getMockPluginsForTesting().find(
    (p) => p.builtin && p.components.some((c) => c.id === componentId),
  )
  if (!builtin) throw new Error(`test setup: no builtin plugin declares component ${componentId}`)
  return builtin.name
}

describe('插件列表排序与内置只读判断（纯函数）', () => {
  it('内置插件排在最前，其余按包名升序；不修改传入数组', () => {
    const input = [
      plugin({ name: 'zeta/plugin', displayName: 'Z' }),
      plugin({ name: 'alpha/plugin', displayName: 'A' }),
      plugin({ name: '@epscheduler/plugin-general', displayName: '通用节点', builtin: true, canDisable: false }),
      plugin({ name: 'beta/plugin', displayName: 'B' }),
    ]
    const snapshot = input.map((p) => p.name)
    const sorted = sortPluginsForList(input)
    expect(sorted.map((p) => p.name)).toEqual([
      '@epscheduler/plugin-general',
      'alpha/plugin',
      'beta/plugin',
      'zeta/plugin',
    ])
    expect(input.map((p) => p.name)).toEqual(snapshot)
    expect(sorted).not.toBe(input)
  })

  it('多个内置插件之间也按包名排序', () => {
    const sorted = sortPluginsForList([
      plugin({ name: 'z-builtin', builtin: true, canDisable: false }),
      plugin({ name: 'a-builtin', builtin: true, canDisable: false }),
      plugin({ name: 'a-external' }),
    ])
    expect(sorted.map((p) => p.name)).toEqual(['a-builtin', 'z-builtin', 'a-external'])
  })

  it('启用/停用按钮条件：外部插件始终显示；内置仅 canDisable=true 才显示', () => {
    expect(canTogglePlugin(plugin({ name: 'ext', builtin: false, canDisable: true }))).toBe(true)
    expect(canTogglePlugin(plugin({ name: 'ext2', builtin: false, canDisable: false }))).toBe(true)
    expect(canTogglePlugin(plugin({ name: 'builtin-readonly', builtin: true, canDisable: false }))).toBe(false)
    expect(canTogglePlugin(plugin({ name: 'builtin-flex', builtin: true, canDisable: true }))).toBe(true)
  })

  it('切换版本/卸载只对外部插件提供；内置不可停用时才显示只读说明', () => {
    expect(canManagePlugin(plugin({ name: 'ext' }))).toBe(true)
    expect(canManagePlugin(plugin({ name: 'builtin', builtin: true, canDisable: false }))).toBe(false)
    expect(showsBuiltinReadonlyNotice(plugin({ name: 'builtin', builtin: true, canDisable: false }))).toBe(true)
    expect(showsBuiltinReadonlyNotice(plugin({ name: 'builtin-flex', builtin: true, canDisable: true }))).toBe(false)
    expect(showsBuiltinReadonlyNotice(plugin({ name: 'ext' }))).toBe(false)
    expect(BUILTIN_PLUGIN_NOTICE).toBe('内置插件，随调度器启动，不能停用')
  })

  it('显示名称缺省回退到包名；列表概览按内置/第三方分组计数，并提示启动失败', () => {
    expect(pluginDisplayName({ name: 'pkg/x', displayName: '' })).toBe('pkg/x')
    expect(pluginDisplayName({ name: 'pkg/x', displayName: '显示名' })).toBe('显示名')
    const builtin = plugin({ name: 'builtin', builtin: true, canDisable: false })
    expect(pluginsSummaryText([builtin])).toBe('共 1 个插件（内置 1 个）')
    expect(pluginsSummaryText([builtin, plugin({ name: 'ext' })])).toBe('共 2 个插件（内置 1 个）')
    expect(pluginsSummaryText([plugin({ name: 'ext' })])).toBe('共 1 个插件')
    expect(pluginsSummaryText([builtin, plugin({ name: 'bad', status: 'failed' })])).toBe(
      '共 2 个插件（内置 1 个），有插件暂不可用',
    )
  })

  it('列表拆分：内置插件单一扁平列表、第三方保持扁平，各自按包名升序', () => {
    const groups = groupPluginsForList([
      plugin({ name: 'z-ext' }),
      plugin({ name: 'z-builtin', builtin: true, canDisable: false }),
      plugin({ name: 'a-ext' }),
      plugin({ name: 'a-builtin', builtin: true, canDisable: true }),
    ])
    expect(groups.builtin.map((p) => p.name)).toEqual(['a-builtin', 'z-builtin'])
    expect(groups.thirdParty.map((p) => p.name)).toEqual(['a-ext', 'z-ext'])
    const onlyBuiltin = groupPluginsForList([plugin({ name: 'b', builtin: true })])
    expect(onlyBuiltin.builtin.map((p) => p.name)).toEqual(['b'])
    expect(onlyBuiltin.thirdParty).toEqual([])
  })

  it('组件排序：node → web → api → cli，组内按 id 升序；不修改原数组', () => {
    const input = [
      { id: 'cli:accounts', type: 'cli' as const },
      { id: 'api:accounts', type: 'api' as const },
      { id: 'web:jobs', type: 'web' as const },
      { id: 'node:general.noop', type: 'node' as const },
      { id: 'web:job-editor', type: 'web' as const },
      { id: 'api:jobs', type: 'api' as const },
    ]
    const snapshot = input.map((c) => c.id)
    expect(sortPluginComponents(input).map((c) => c.id)).toEqual([
      'node:general.noop',
      'web:job-editor',
      'web:jobs',
      'api:accounts',
      'api:jobs',
      'cli:accounts',
    ])
    expect(input.map((c) => c.id)).toEqual(snapshot)
  })
})

describe('mock 插件数据：12 个细分内置插件 + 4 个外部插件（16 条），requires 与启停依赖', () => {
  it('默认列表：general/nodes/assets/jobs/runs/backfill/alerts/scheduler/catalog/plugins/settings/admin + 4 外部；内置字段与 requires 契约一致', () => {
    const plugins = getMockPluginsForTesting()
    expect(plugins.length).toBe(16)
    const builtins = plugins.filter((p) => p.builtin)
    expect(builtins.map((p) => p.name)).toEqual([
      '@epscheduler/plugin-general',
      '@epscheduler/plugin-nodes',
      '@epscheduler/plugin-assets',
      '@epscheduler/plugin-jobs',
      '@epscheduler/plugin-runs',
      '@epscheduler/plugin-backfill',
      '@epscheduler/plugin-alerts',
      '@epscheduler/plugin-scheduler',
      '@epscheduler/plugin-catalog',
      '@epscheduler/plugin-plugins',
      '@epscheduler/plugin-settings',
      '@epscheduler/plugin-admin',
    ])
    expect(builtins.map((p) => p.displayName)).toEqual([
      '通用节点',
      '节点注册表',
      '代码资源',
      '作业管理',
      '运行与历史',
      '批量运行',
      '告警中心',
      '调度器',
      '节点目录',
      '插件管理',
      '设置',
      '系统管理',
    ])
    const requiresById = Object.fromEntries(
      builtins.map((p) => [p.name.replace('@epscheduler/plugin-', ''), p.requires]),
    )
    expect(requiresById).toEqual({
      general: [],
      nodes: [],
      assets: [],
      jobs: ['nodes', 'assets'],
      runs: ['nodes', 'assets', 'jobs'],
      backfill: ['jobs', 'runs'],
      alerts: [],
      scheduler: ['jobs', 'runs'],
      catalog: ['nodes'],
      plugins: [],
      settings: [],
      admin: [],
    })
    const canDisableById = Object.fromEntries(
      builtins.map((p) => [p.name.replace('@epscheduler/plugin-', ''), p.canDisable]),
    )
    expect(canDisableById).toEqual({
      general: false,
      nodes: false,
      assets: true,
      jobs: true,
      runs: true,
      backfill: true,
      alerts: true,
      scheduler: true,
      catalog: true,
      plugins: false,
      settings: false,
      admin: true,
    })
    const general = builtins[0]
    expect(general).toMatchObject({
      builtin: true,
      enabled: true,
      status: 'active',
      version: '1.2.2',
      activeVersion: '1.2.2',
      installedVersions: ['1.2.2'],
      source: null,
      error: null,
    })
    expect(general.description).toBe(
      '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点',
    )
    expect(general.nodes.map((n) => n.code)).toEqual([
      'general.noop',
      'general.condition',
      'general.glue',
      'general.http_request',
      'general.code',
      'general.script',
      'general.command',
      'general.file_list',
      'general.file_read',
      'general.file_write',
      'general.rows_transform',
      'general.job_call',
      'general.foreach',
    ])
    expect(general.nodes).toHaveLength(13)
    expect(general.nodes.find((n) => n.code === 'general.glue')?.displayName).toBe('字段映射')
    expect(general.nodes.find((n) => n.code === 'general.rows_transform')?.displayName).toBe('表格行变换')
    expect(general.permissions).toEqual(['subprocess', 'network'])
    const alerts = builtins.find((plugin) => plugin.name === '@epscheduler/plugin-alerts')
    expect(alerts?.nodes).toEqual([{ code: 'alerts.notify', displayName: '告警' }])
    for (const plugin of builtins.slice(1).filter((item) => item.name !== '@epscheduler/plugin-alerts')) {
      expect(plugin).toMatchObject({
        builtin: true,
        enabled: true,
        status: 'active',
        version: '1.0.0',
        activeVersion: '1.0.0',
        installedVersions: ['1.0.0'],
        source: null,
        permissions: [],
        nodes: [],
        error: null,
      })
      expect(plugin.description.length).toBeGreaterThan(0)
    }
    const external = plugins.filter((p) => !p.builtin)
    expect(external.length).toBe(4)
    expect(external.every((p) => p.canDisable === true && Array.isArray(p.requires) && p.requires.length === 0)).toBe(true)
    // Web 插件页排序：内置在前（包名升序：admin 最前），其余外部按包名
    expect(sortPluginsForList(plugins)[0].name).toBe('@epscheduler/plugin-admin')
    expect(sortPluginsForList(plugins).filter((p) => p.builtin).map((p) => p.name)).toEqual([
      '@epscheduler/plugin-admin',
      '@epscheduler/plugin-alerts',
      '@epscheduler/plugin-assets',
      '@epscheduler/plugin-backfill',
      '@epscheduler/plugin-catalog',
      '@epscheduler/plugin-general',
      '@epscheduler/plugin-jobs',
      '@epscheduler/plugin-nodes',
      '@epscheduler/plugin-plugins',
      '@epscheduler/plugin-runs',
      '@epscheduler/plugin-scheduler',
      '@epscheduler/plugin-settings',
    ])
    const catalog = getMockNodeCatalogForTesting()
    const expectedCatalog: Array<[string, string]> = [
      ['general.noop', '空操作'],
      ['general.condition', '条件判断'],
      ['general.glue', '字段映射'],
      ['general.http_request', 'HTTP 请求'],
      ['general.code', '代码'],
      ['general.script', '脚本'],
      ['general.command', '命令'],
      ['general.file_list', '列出文件'],
      ['general.file_read', '读取文件'],
      ['general.file_write', '写入文件'],
      ['general.rows_transform', '表格行变换'],
      ['general.job_call', '调用作业'],
      ['general.foreach', '遍历调用作业'],
    ]
    for (const [code, displayName] of expectedCatalog) {
      const found = catalog.find((item) => item.code === code)
      expect(found, `缺少演示节点 ${code}`).toBeTruthy()
      expect(found!.displayName).toBe(displayName)
    }
    const props = (code: string) => {
      const found = catalog.find((item) => item.code === code)
      return Object.fromEntries(
        Object.entries((found?.configSchema.properties as Record<string, Record<string, unknown>> | undefined) ?? {}),
      )
    }
    expect(Object.keys(props('general.glue'))).toEqual(['rename', 'extract', 'template', 'cast', 'keep_only'])
    expect(Object.keys(props('general.http_request'))).toEqual(expect.arrayContaining(['auth', 'query', 'raw_body', 'timeout_seconds', 'max_response_bytes', 'expect_status', 'parse_json', 'test_method']))
    expect(props('general.http_request').max_response_bytes).toMatchObject({ type: 'integer', minimum: 1, maximum: 500000000, default: 10000000 })
    expect(Object.keys(props('general.code'))).toEqual(expect.arrayContaining(['language', 'runtime', 'module_path', 'entry', 'params', 'output_keys', 'pass_context', 'timeout_seconds', 'test_mode']))
    expect(props('general.code').test_mode).toMatchObject({ enum: ['execute', 'check', 'skip'], default: 'skip' })
    expect(Object.keys(props('general.script'))).toEqual(expect.arrayContaining(['language', 'runtime', 'path', 'args', 'pass_params_env', 'params_env_keys', 'timeout_seconds', 'parse_stdout_json', 'test_mode']))
    expect(props('general.script').pass_params_env).toMatchObject({ default: false })
    expect(props('general.script').test_mode).toMatchObject({ enum: ['syntax_check', 'skip', 'run'], default: 'syntax_check' })
    expect(Object.keys(props('general.file_list'))).toEqual(['dir', 'recursive', 'max_entries'])
    expect(Object.keys(props('general.file_read'))).toEqual(['path', 'format', 'csv_delimiter', 'max_bytes'])
    expect(Object.keys(props('general.file_write'))).toEqual(['path', 'content', 'format', 'columns', 'csv_delimiter', 'append', 'overwrite'])
    expect(Object.keys(props('general.rows_transform'))).toEqual(expect.arrayContaining(['rows', 'select', 'rename', 'cast', 'filter', 'sort', 'dedupe_by', 'limit', 'timezone', 'preview_limit']))
    expect(Object.keys(props('general.job_call'))).toEqual(['job_code', 'params', 'timeout_seconds', 'test_mode'])
    expect(Object.keys(props('general.foreach'))).toEqual(['items', 'job_code', 'params', 'item_param', 'index_param', 'max_items', 'timeout_seconds', 'test_mode'])
  })

  it('写操作规则：canDisable:false 内置(general/nodes/plugins/settings)启停也只读；可停用内置允许启停但不可切换版本/卸载；外部不受保护', () => {
    const plugins = getMockPluginsForTesting()
    const readonlyBuiltins = plugins.filter((p) => p.builtin && !p.canDisable)
    expect(readonlyBuiltins.map((p) => p.name)).toEqual([
      '@epscheduler/plugin-general',
      '@epscheduler/plugin-nodes',
      '@epscheduler/plugin-plugins',
      '@epscheduler/plugin-settings',
    ])
    const toggleableBuiltins = plugins.filter((p) => p.builtin && p.canDisable)
    expect(toggleableBuiltins.map((p) => p.name)).toEqual([
      '@epscheduler/plugin-assets',
      '@epscheduler/plugin-jobs',
      '@epscheduler/plugin-runs',
      '@epscheduler/plugin-backfill',
      '@epscheduler/plugin-alerts',
      '@epscheduler/plugin-scheduler',
      '@epscheduler/plugin-catalog',
      '@epscheduler/plugin-admin',
    ])
    for (const action of ['enable', 'disable', 'rollback', 'remove'] as const) {
      for (const readonlyPlugin of readonlyBuiltins) {
        try {
          assertMockPluginWritableForTesting(readonlyPlugin, action)
          throw new Error(`expected ${readonlyPlugin.name} ${action} to be readonly`)
        } catch (err) {
          expect(err).toMatchObject({ status: 409, code: 'plugin.builtin_readonly' })
          expect((err as Error).message).toContain('内置插件')
        }
      }
      for (const toggleable of toggleableBuiltins) {
        if (action === 'enable' || action === 'disable') {
          expect(() => assertMockPluginWritableForTesting(toggleable, action)).not.toThrow()
        } else {
          try {
            assertMockPluginWritableForTesting(toggleable, action)
            throw new Error(`expected ${toggleable.name} ${action} to be readonly`)
          } catch (err) {
            expect(err).toMatchObject({ status: 409, code: 'plugin.builtin_readonly' })
          }
        }
      }
    }
    for (const external of plugins.filter((p) => !p.builtin)) {
      expect(() => assertMockPluginWritableForTesting(external)).not.toThrow()
    }
  })

  it('mock 支持启用/停用可停用内置 admin 并反映在插件列表；只读内置停用被拒绝', () => {
    try {
      const disabled = setMockBuiltinPluginEnabledForTesting('@epscheduler/plugin-admin', false)
      expect(disabled).toMatchObject({ builtin: true, canDisable: true, enabled: false, status: 'disabled' })
      const afterDisable = getMockPluginsForTesting().find((p) => p.name === '@epscheduler/plugin-admin')!
      expect(afterDisable).toMatchObject({ enabled: false, status: 'disabled', canDisable: true })
      const enabled = setMockBuiltinPluginEnabledForTesting('@epscheduler/plugin-admin', true)
      expect(enabled).toMatchObject({ enabled: true, status: 'active' })
      for (const readonlyName of ['@epscheduler/plugin-general', '@epscheduler/plugin-nodes', '@epscheduler/plugin-plugins', '@epscheduler/plugin-settings']) {
        expect(() => setMockBuiltinPluginEnabledForTesting(readonlyName, false)).toThrow()
        expect(getMockPluginsForTesting().find((p) => p.name === readonlyName)).toMatchObject({
          enabled: true,
          status: 'active',
        })
      }
    } finally {
      setMockBuiltinPluginEnabledForTesting('@epscheduler/plugin-admin', true)
    }
  })

  it('依赖校验：停用被依赖插件报 plugin.required_by（details.dependents）；按 scheduler→runs→jobs 顺序可停用；启用反向缺依赖报 plugin.dependency_unavailable（details.missing）', () => {
    const plugins = () => getMockPluginsForTesting()
    const toggle = (short: string, enabled: boolean) =>
      setMockBuiltinPluginEnabledForTesting(`@epscheduler/plugin-${short}`, enabled)
    const errorOf = (fn: () => unknown) => {
      try {
        fn()
        throw new Error('expected dependency error')
      } catch (err) {
        return err as { status?: number; code?: string; message?: string; details?: Record<string, unknown> }
      }
    }
    try {
      // 停用 jobs：被 runs / backfill / scheduler 依赖 → 409 plugin.required_by
      const blockJobs = errorOf(() => toggle('jobs', false))
      expect(blockJobs).toMatchObject({ status: 409, code: 'plugin.required_by' })
      expect((blockJobs.details as { dependents: string[] }).dependents.sort()).toEqual([
        '@epscheduler/plugin-backfill',
        '@epscheduler/plugin-runs',
        '@epscheduler/plugin-scheduler',
      ])
      expect(blockJobs.message).toContain('依赖')
      expect(plugins().find((p) => p.name === '@epscheduler/plugin-jobs')).toMatchObject({ enabled: true, status: 'active' })
      // 停用 assets：被 jobs / runs 依赖
      const blockAssets = errorOf(() => toggle('assets', false))
      expect(blockAssets).toMatchObject({ status: 409, code: 'plugin.required_by' })
      expect((blockAssets.details as { dependents: string[] }).dependents.sort()).toEqual([
        '@epscheduler/plugin-jobs',
        '@epscheduler/plugin-runs',
      ])
      expect(blockAssets.details).toMatchObject({
        componentDependents: [{ plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' }],
      })
      // alerts 独立（requires []）→ 可单独停用，不影响 runs/jobs；恢复后再继续
      expect(toggle('alerts', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(plugins().find((p) => p.name === '@epscheduler/plugin-runs')).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('alerts', true)).toMatchObject({ enabled: true, status: 'active' })
      // scheduler 不依赖自身被依赖 → 可停用；runs 仍被 backfill 依赖（requires jobs/runs）→ 先停 backfill 再停 runs；最后 jobs
      expect(toggle('scheduler', false)).toMatchObject({ enabled: false, status: 'disabled' })
      const blockRuns = errorOf(() => toggle('runs', false))
      expect(blockRuns).toMatchObject({ status: 409, code: 'plugin.required_by' })
      expect((blockRuns.details as { dependents: string[] }).dependents).toEqual(['@epscheduler/plugin-backfill'])
      expect(toggle('backfill', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(toggle('runs', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(toggle('jobs', false)).toMatchObject({ enabled: false, status: 'disabled' })
      // catalog 只依赖 nodes（不可停用）→ 可单独停用
      expect(toggle('catalog', false)).toMatchObject({ enabled: false, status: 'disabled' })
      // 启用 scheduler 缺 runs（jobs 也停了）→ 409 plugin.dependency_unavailable details.missing ['jobs','runs']
      const failScheduler = errorOf(() => toggle('scheduler', true))
      expect(failScheduler).toMatchObject({ status: 409, code: 'plugin.dependency_unavailable' })
      expect((failScheduler.details as { missing: string[] }).missing).toEqual(['jobs', 'runs'])
      expect(failScheduler.details).toMatchObject({
        name: '@epscheduler/plugin-scheduler',
        requires: ['jobs', 'runs'],
      })
      // 停用 assets 后启用 jobs → 插件级缺 assets，且 jobs 的 enabled 组件 web:job-editor 依赖 api:assets/api:catalog（catalog 仍停用）
      expect(toggle('assets', false)).toMatchObject({ enabled: false, status: 'disabled' })
      const failJobs = errorOf(() => toggle('jobs', true))
      expect(failJobs.code).toBe('plugin.dependency_unavailable')
      expect((failJobs.details as { missing: string[] }).missing).toEqual(['assets', 'api:assets', 'api:catalog'])
      expect(failJobs.details).toMatchObject({
        name: '@epscheduler/plugin-jobs',
        requires: ['nodes', 'assets'],
        missing: ['assets', 'api:assets', 'api:catalog'],
        componentMissing: [
          {
            component: 'web:job-editor',
            requires: ['api:assets', 'api:catalog', 'api:jobs'],
            missing: ['api:assets', 'api:catalog'],
          },
        ],
      })
      // 恢复顺序：assets → catalog → jobs → runs → scheduler
      expect(toggle('assets', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('catalog', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('jobs', true)).toMatchObject({ enabled: true, status: 'active' })
      const failRuns = errorOf(() => toggle('scheduler', true))
      expect(failRuns.code).toBe('plugin.dependency_unavailable')
      expect((failRuns.details as { missing: string[] }).missing).toEqual(['runs'])
      expect(toggle('runs', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('backfill', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('scheduler', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(plugins().filter((p) => p.builtin).every((p) => p.enabled && p.status === 'active')).toBe(true)
    } finally {
      for (const short of ['assets', 'catalog', 'jobs', 'backfill', 'alerts', 'runs', 'scheduler', 'settings', 'admin']) {
        try {
          toggle(short, true)
        } catch {
          /* 已启用等忽略 */
        }
      }
    }
  })
})

describe('插件依赖展示与错误提示（纯函数）', () => {
  it('pluginErrorMessage 拼接后端 message + details（missing / dependents / 冲突 id）；普通错误仅 message', () => {
    expect(
      pluginErrorMessage(new ApiError(409, 'plugin.dependency_unavailable', '启用失败：缺少依赖', { missing: ['assets', 'nodes'] })),
    ).toBe('启用失败：缺少依赖（缺少依赖：assets、nodes）')
    expect(
      pluginErrorMessage(new ApiError(409, 'plugin.required_by', '停用失败：仍被依赖', { dependents: ['runs', 'scheduler'] })),
    ).toBe('停用失败：仍被依赖（被以下插件依赖：runs、scheduler）')
    expect(
      pluginErrorMessage(new ApiError(409, 'plugin.extension_id_conflict', '标识冲突', { id: 'jobs', name: '@acme/plugin-jobs' })),
    ).toBe('标识冲突（冲突的插件标识：jobs）')
    expect(pluginErrorMessage(new ApiError(409, 'plugin.builtin_readonly', '内置插件不能启用、停用、切换版本或卸载'))).toBe(
      '内置插件不能启用、停用、切换版本或卸载',
    )
    expect(pluginErrorMessage(new Error('普通错误'))).toBe('普通错误')
  })

  it('describePluginError 对依赖/冲突错误保留后端 message + details（安装向导/现有错误提示）', () => {
    const install = describePluginError(
      new ApiError(409, 'plugin.extension_id_conflict', '插件标识 jobs 已被占用', { id: 'jobs' }),
    )
    expect(install.title).toBe('插件标识冲突')
    expect(install.description).toContain('插件标识 jobs 已被占用')
    expect(install.description).toContain('冲突的插件标识：jobs')
    const dep = describePluginError(
      new ApiError(409, 'plugin.dependency_unavailable', '缺少依赖', { missing: ['nodes'] }),
    )
    expect(dep.title).toBe('缺少依赖插件')
    expect(dep.description).toContain('缺少依赖：nodes')
    const requiredBy = describePluginError(new ApiError(409, 'plugin.required_by', '仍被依赖', { dependents: ['runs'] }))
    expect(requiredBy.title).toBe('仍被其他插件依赖')
    expect(requiredBy.description).toContain('被以下插件依赖：runs')
  })

  it('resolvePluginDependencies 展示依赖的显示名+包名；替换内置插件时优先展示 active 的外部提供方；缺失依赖回退 id', () => {
    const plugins = getMockPluginsForTesting()
    expect(resolvePluginDependencies(plugins.find((p) => p.name === '@epscheduler/plugin-jobs')?.requires, plugins)).toEqual([
      { id: 'nodes', name: '@epscheduler/plugin-nodes', label: '节点注册表', available: true },
      { id: 'assets', name: '@epscheduler/plugin-assets', label: '代码资源', available: true },
    ])
    expect(resolvePluginDependencies([], plugins)).toEqual([])
    expect(resolvePluginDependencies(undefined, plugins)).toEqual([])
    const replaced = plugins.map((p) =>
      p.name === '@epscheduler/plugin-jobs' ? { ...p, enabled: false, status: 'disabled' as const } : p,
    )
    replaced.push(
      plugin({
        name: '@acme/plugin-jobs',
        builtin: false,
        displayName: '外部作业插件',
        requires: [],
      }),
    )
    expect(resolvePluginDependencies(['jobs'], replaced)).toEqual([
      { id: 'jobs', name: '@acme/plugin-jobs', label: '外部作业插件', available: true },
    ])
    const missing = resolvePluginDependencies(['unknown-plugin'], plugins)
    expect(missing).toEqual([{ id: 'unknown-plugin', name: 'unknown-plugin', label: 'unknown-plugin', available: false }])
  })
})

describe('内置插件权限说明', () => {
  it('内置通用节点的 subprocess / network 都翻译成中文（保留原始标识）', () => {
    expect(describePermission('subprocess')).toBe('运行子进程（subprocess）')
    expect(describePermission('network')).toBe('访问网络（network）')
  })
})

describe('组件 requires 展示与组件级错误文案（纯函数，task-75）', () => {
  it('resolveComponentDependencies：解析当前插件目录中的组件 label（优先 active+enabled 提供方），缺失回退 id', () => {
    const plugins = getMockPluginsForTesting()
    const jobs = plugins.find((p) => p.name === '@epscheduler/plugin-jobs')!
    expect(resolveComponentDependencies(jobs.components.find((c) => c.id === 'web:jobs')?.requires, plugins)).toEqual([
      { id: 'api:jobs', label: 'API jobs', available: true },
    ])
    expect(resolveComponentDependencies(jobs.components.find((c) => c.id === 'web:job-editor')?.requires, plugins)).toEqual([
      { id: 'api:assets', label: 'API assets', available: true },
      { id: 'api:catalog', label: 'API catalog', available: true },
      { id: 'api:jobs', label: 'API jobs', available: true },
    ])
    expect(resolveComponentDependencies([], plugins)).toEqual([])
    expect(resolveComponentDependencies(undefined, plugins)).toEqual([])
    expect(resolveComponentDependencies(['api:missing', 'api:missing'], plugins)).toEqual([
      { id: 'api:missing', label: 'api:missing', available: false },
    ])
    // 替换场景：同 id 外部提供方 active+enabled 时优先展示外部组件 label
    const replaced = plugins.map((p) =>
      p.name === '@epscheduler/plugin-jobs'
        ? {
            ...p,
            enabled: false,
            status: 'disabled' as const,
            components: p.components.map((c) => (c.id === 'api:jobs' ? { ...c, enabled: false } : c)),
          }
        : p,
    )
    replaced.push({
      ...plugin({ name: '@acme/plugin-jobs', builtin: false }),
      displayName: '外部作业插件',
      components: [
        { id: 'api:jobs', type: 'api', label: '外部 API jobs', enabled: true, canDisable: true, requires: [] },
      ],
    })
    expect(resolveComponentDependencies(['api:jobs'], replaced)).toEqual([
      { id: 'api:jobs', label: '外部 API jobs', available: true },
    ])
    const disabled = plugins.map((p) =>
      p.name === '@epscheduler/plugin-jobs'
        ? {
            ...p,
            components: p.components.map((c) => (c.id === 'api:jobs' ? { ...c, enabled: false } : c)),
          }
        : p,
    )
    expect(resolveComponentDependencies(['api:jobs'], disabled)).toEqual([
      { id: 'api:jobs', label: 'API jobs', available: false },
    ])
  })

  it('pluginErrorMessage 支持组件依赖/占用与插件级 componentDependents（message + details）', () => {
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.component_required_by', '停用失败：组件仍被依赖', {
          name: '@epscheduler/plugin-jobs',
          component: 'api:jobs',
          dependents: [
            { plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' },
            { plugin: '@epscheduler/plugin-jobs', component: 'web:jobs' },
          ],
        }),
      ),
    ).toBe(
      '停用失败：组件仍被依赖（被以下组件依赖：@epscheduler/plugin-jobs 的 web:job-editor、@epscheduler/plugin-jobs 的 web:jobs）',
    )
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.component_dependency_unavailable', '启用失败：组件依赖不可用', {
          name: '@epscheduler/plugin-jobs',
          component: 'web:job-editor',
          missing: ['api:catalog', 'api:jobs'],
        }),
      ),
    ).toBe('启用失败：组件依赖不可用（缺少依赖组件：api:catalog、api:jobs）')
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.component_in_use', '停用失败：组件正在被使用', {
          name: '@epscheduler/plugin-general',
          component: 'node:general.noop',
          code: 'general.noop',
          jobs: ['job-a', 'job-b'],
          runs: ['live-watch/1', 'job-a/3'],
        }),
      ),
    ).toBe('停用失败：组件正在被使用（节点 general.noop 被作业/运行引用：作业：job-a、job-b；运行：live-watch/1、job-a/3）')
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.component_in_use', 'in use', {
          name: 'p',
          component: 'node:general.noop',
          code: 'general.noop',
          jobs: [{ code: 'job-a' }],
          runs: [{ jobCode: 'job-a', runSeq: 3 }],
        }),
      ),
    ).toBe('in use（节点 general.noop 被作业/运行引用：作业：job-a；运行：job-a#3）')
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.required_by', '插件停用失败', {
          name: '@epscheduler/plugin-catalog',
          id: 'catalog',
          dependents: ['@epscheduler/plugin-jobs'],
          componentDependents: [{ plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' }],
        }),
      ),
    ).toBe('插件停用失败（被以下插件依赖：@epscheduler/plugin-jobs；被以下组件依赖：@epscheduler/plugin-jobs 的 web:job-editor）')
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.required_by', '插件停用失败', {
          name: '@epscheduler/plugin-jobs',
          id: 'jobs',
          dependents: [],
          componentDependents: [{ plugin: '@acme/plugin-x', component: 'web:panel' }],
        }),
      ),
    ).toBe('插件停用失败（被以下组件依赖：@acme/plugin-x 的 web:panel）')
    // 插件级 enable 组件缺项（missing 混合插件 id 与组件 id；componentMissing 不回显到 details 后缀）
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.dependency_unavailable', '插件启用失败', {
          name: '@epscheduler/plugin-jobs',
          requires: ['nodes', 'assets'],
          missing: ['assets', 'api:assets', 'api:catalog'],
          componentMissing: [{ component: 'web:job-editor', requires: ['api:assets', 'api:catalog', 'api:jobs'], missing: ['api:assets', 'api:catalog'] }],
        }),
      ),
    ).toBe('插件启用失败（缺少依赖：assets、api:assets、api:catalog）')
  })
})

describe('mock 组件模型与组件级启停 API（对齐 core task-71）', () => {
  it('12 内置 + 4 外部均带 components，内置 Web/API/节点组件与契约一致', () => {
    const plugins = getMockPluginsForTesting()
    expect(plugins).toHaveLength(16)
    const components = (name: string) => plugins.find((p) => p.name === name)?.components ?? []
    expect(components('@epscheduler/plugin-jobs').map((c) => `${c.type}:${c.id}:${c.label}:${c.enabled}`)).toEqual([
      'web:web:job-editor:在线编辑器:true',
      'web:web:jobs:作业列表:true',
      'api:api:jobs:API jobs:true',
      'api:api:transfer:API transfer:true',
      'api:api:webhooks:API webhooks:true',
    ])
    expect(components('@epscheduler/plugin-runs').map((c) => c.id)).toEqual(['web:run-detail', 'web:runs', 'api:runs'])
    expect(components('@epscheduler/plugin-catalog').map((c) => c.id)).toEqual(['web:catalog', 'api:catalog'])
    expect(components('@epscheduler/plugin-plugins')).toEqual([
      { id: 'web:plugins', type: 'web', label: '插件管理', enabled: true, canDisable: false, requires: [] },
    ])
    expect(components('@epscheduler/plugin-jobs').every((c) => c.canDisable === true)).toBe(true)
    expect(components('@epscheduler/plugin-admin').map((c) => c.id)).toEqual(['api:audits', 'api:users'])
    expect(components('@epscheduler/plugin-runs').map((c) => c.id)).toEqual(['web:run-detail', 'web:runs', 'api:runs'])
    expect(components('@epscheduler/plugin-runs').some((c) => c.id === 'web:backfill' || c.id === 'web:alerts')).toBe(false)
    expect(components('@epscheduler/plugin-backfill').map((c) => `${c.id}:${c.type}:${c.label}:${c.requires.join(',')}`)).toEqual([
      'web:batch-runs:web:批量运行:api:backfill',
      'api:backfill:api:API backfill:',
    ])
    expect(components('@epscheduler/plugin-alerts').map((c) => `${c.id}:${c.type}:${c.label}:${c.requires.join(',')}`)).toEqual([
      'node:alerts.notify:node:告警:api:alerts',
      'web:alerts:web:告警中心:api:alerts',
      'api:alerts:api:API alerts:',
    ])
    expect(components('@epscheduler/plugin-settings')).toEqual([
      { id: 'web:settings', type: 'web', label: '设置', enabled: true, canDisable: false, requires: [] },
    ])
    expect(components('@epscheduler/plugin-assets').map((c) => c.id)).toEqual(['web:files', 'api:assets'])
    expect(components('@epscheduler/plugin-nodes')).toEqual([])
    expect(components('@epscheduler/plugin-scheduler')).toEqual([])
    const general = components('@epscheduler/plugin-general')
    expect(general).toHaveLength(13)
    expect(general.every((c) => c.type === 'node' && c.id.startsWith('node:general.') && c.enabled && c.canDisable)).toBe(true)
    expect(general.map((c) => c.id)).toEqual([
      'node:general.code',
      'node:general.command',
      'node:general.condition',
      'node:general.file_list',
      'node:general.file_read',
      'node:general.file_write',
      'node:general.foreach',
      'node:general.glue',
      'node:general.http_request',
      'node:general.job_call',
      'node:general.noop',
      'node:general.rows_transform',
      'node:general.script',
    ])
    expect(general.find((c) => c.id === 'node:general.glue')?.label).toBe('字段映射')
    const notify = components('@acme/eps-plugin-notify')
    expect(notify.map((c) => `${c.type}:${c.id}`)).toEqual(['node:node:general.webhook_notify', 'node:node:notify.email'])
    const external = plugins.filter((p) => !p.builtin)
    expect(external.every((p) => Array.isArray(p.components) && p.components.length > 0)).toBe(true)
  })

  it('组件启停：未知插件 404、未知组件 404 plugin.component_not_found、只读组件 409 plugin.component_readonly、父插件停用 409 plugin.disabled；状态保持/恢复', () => {
    const errorOf = (fn: () => unknown) => {
      try {
        fn()
        throw new Error('expected component error')
      } catch (err) {
        return err as { status?: number; code?: string; message?: string; details?: Record<string, unknown> }
      }
    }
    const jobs = '@epscheduler/plugin-jobs'
    const admin = '@epscheduler/plugin-admin'
    try {
      // 正常停用/启用组件（jobs 插件本身保持 active）
      const disabled = setMockPluginComponentEnabledForTesting(jobs, 'web:jobs', false)
      expect(disabled.components.find((c) => c.id === 'web:jobs')?.enabled).toBe(false)
      expect(disabled.components.find((c) => c.id === 'web:job-editor')?.enabled).toBe(true)
      expect(disabled).toMatchObject({ enabled: true, status: 'active' })
      expect(
        getMockPluginsForTesting()
          .find((p) => p.name === jobs)
          ?.components.find((c) => c.id === 'web:jobs')?.enabled,
      ).toBe(false)
      const reEnabled = setMockPluginComponentEnabledForTesting(jobs, 'web:jobs', true)
      expect(reEnabled.components.find((c) => c.id === 'web:jobs')?.enabled).toBe(true)
      // 未知组件 / 未知插件
      const unknownComponent = errorOf(() => setMockPluginComponentEnabledForTesting(jobs, 'web:missing', false))
      expect(unknownComponent).toMatchObject({ status: 404, code: 'plugin.component_not_found' })
      expect(unknownComponent.details).toEqual({ name: jobs, component: 'web:missing' })
      expect(unknownComponent.message).toContain('web:missing')
      const unknownPlugin = errorOf(() => setMockPluginComponentEnabledForTesting('@acme/missing', 'web:x', false))
      expect(unknownPlugin).toMatchObject({ status: 404, code: 'not_found' })
      // canDisable:false 组件只读：disable 409；enable 幂等成功 200（始终 enabled）
      const readonly = errorOf(() => setMockPluginComponentEnabledForTesting('@epscheduler/plugin-plugins', 'web:plugins', false))
      expect(readonly).toMatchObject({ status: 409, code: 'plugin.component_readonly' })
      expect(readonly.details).toEqual({ name: '@epscheduler/plugin-plugins', component: 'web:plugins' })
      const readonlyEnable = setMockPluginComponentEnabledForTesting('@epscheduler/plugin-plugins', 'web:plugins', true)
      expect(readonlyEnable.components.find((c) => c.id === 'web:plugins')).toMatchObject({ enabled: true, canDisable: false })
      // 参数校验先于插件/组件查找：空 name/component → 400 invalid_request
      expect(errorOf(() => setMockPluginComponentEnabledForTesting('', 'web:jobs', false))).toMatchObject({
        status: 400,
        code: 'invalid_request',
      })
      expect(errorOf(() => setMockPluginComponentEnabledForTesting(jobs, '', false))).toMatchObject({
        status: 400,
        code: 'invalid_request',
      })
      // 父插件停用：组件不可切换；重新启用后保留之前的组件禁用状态
      expect(setMockPluginComponentEnabledForTesting(admin, 'api:users', false).components.find((c) => c.id === 'api:users')?.enabled).toBe(false)
      expect(setMockBuiltinPluginEnabledForTesting(admin, false)).toMatchObject({ enabled: false, status: 'disabled' })
      const pluginDisabled = errorOf(() => setMockPluginComponentEnabledForTesting(admin, 'api:users', true))
      expect(pluginDisabled).toMatchObject({ status: 409, code: 'plugin.disabled' })
      expect(pluginDisabled.details).toEqual({ name: admin })
      // 父插件停用检查先于组件查找（即使组件不存在也返回 plugin.disabled）
      expect(errorOf(() => setMockPluginComponentEnabledForTesting(admin, 'web:missing', true))).toMatchObject({
        status: 409,
        code: 'plugin.disabled',
      })
      const reEnabledPlugin = setMockBuiltinPluginEnabledForTesting(admin, true)
      expect(reEnabledPlugin).toMatchObject({ enabled: true, status: 'active' })
      expect(reEnabledPlugin.components.find((c) => c.id === 'api:users')?.enabled).toBe(false)
      expect(setMockPluginComponentEnabledForTesting(admin, 'api:users', true).components.find((c) => c.id === 'api:users')?.enabled).toBe(true)
    } finally {
      try {
        setMockBuiltinPluginEnabledForTesting(admin, true)
      } catch {
        /* ignore */
      }
      for (const [name, component] of [
        [jobs, 'web:jobs'],
        [admin, 'api:users'],
      ] as const) {
        try {
          setMockPluginComponentEnabledForTesting(name, component, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('pluginErrorMessage 对组件/插件级错误拼接后端 message + details', () => {
    expect(
      pluginErrorMessage(
        new ApiError(409, 'plugin.component_readonly', '组件不可停用', {
          name: '@epscheduler/plugin-plugins',
          component: 'web:plugins',
        }),
      ),
    ).toBe('组件不可停用（name=@epscheduler/plugin-plugins；component=web:plugins）')
    expect(
      pluginErrorMessage(new ApiError(409, 'plugin.disabled', '插件当前未启用', { name: '@epscheduler/plugin-admin' })),
    ).toBe('插件当前未启用（name=@epscheduler/plugin-admin）')
    expect(
      pluginErrorMessage(new ApiError(404, 'plugin.component_not_found', '没有找到组件', { name: 'p', component: 'web:x' })),
    ).toBe('没有找到组件（name=p；component=web:x）')
  })
})

describe('mock 组件依赖与节点占用校验（task-75 安全加固）', () => {
  const COMPONENT_RESTORE_ORDER = [
    'api:jobs',
    'api:transfer',
    'api:webhooks',
    'api:runs',
    'api:catalog',
    'api:audits',
    'api:users',
    'api:assets',
    'web:jobs',
    'web:job-editor',
    'web:runs',
    'web:run-detail',
    'web:catalog',
    'web:batch-runs',
    'api:backfill',
    'web:alerts',
    'api:alerts',
    'web:settings',
  ] as const
  const errorOf = (fn: () => unknown) => {
    try {
      fn()
      throw new Error('expected dependency error')
    } catch (err) {
      return err as { status?: number; code?: string; message?: string; details?: Record<string, unknown> }
    }
  }

  it('16 插件组件 requires 契约：内置/外部依赖 id 按 core 规则（排序升序、默认 []）', () => {
    const plugins = getMockPluginsForTesting()
    const comps = (name: string) => plugins.find((p) => p.name === name)?.components ?? []
    for (const plugin of plugins) {
      for (const component of plugin.components) {
        expect(Array.isArray(component.requires)).toBe(true)
        expect(Object.keys(component).sort()).toEqual(['canDisable', 'enabled', 'id', 'label', 'requires', 'type'])
        expect([...component.requires].sort()).toEqual(component.requires)
      }
    }
    expect(comps('@epscheduler/plugin-jobs').find((c) => c.id === 'web:jobs')?.requires).toEqual(['api:jobs'])
    expect(comps('@epscheduler/plugin-jobs').find((c) => c.id === 'web:job-editor')?.requires).toEqual([
      'api:assets',
      'api:catalog',
      'api:jobs',
    ])
    expect(comps('@epscheduler/plugin-jobs').filter((c) => c.id.startsWith('api:')).every((c) => c.requires.length === 0)).toBe(true)
    expect(comps('@epscheduler/plugin-runs').find((c) => c.id === 'web:runs')?.requires).toEqual(['api:runs'])
    expect(comps('@epscheduler/plugin-runs').find((c) => c.id === 'web:run-detail')?.requires).toEqual(['api:runs'])
    expect(comps('@epscheduler/plugin-runs').find((c) => c.id === 'api:runs')?.requires).toEqual([])
    expect(comps('@epscheduler/plugin-catalog').find((c) => c.id === 'web:catalog')?.requires).toEqual(['api:catalog'])
    expect(comps('@epscheduler/plugin-catalog').find((c) => c.id === 'api:catalog')?.requires).toEqual([])
    expect(comps('@epscheduler/plugin-backfill').find((c) => c.id === 'web:batch-runs')?.requires).toEqual(['api:backfill'])
    expect(comps('@epscheduler/plugin-backfill').find((c) => c.id === 'api:backfill')?.requires).toEqual([])
    expect(comps('@epscheduler/plugin-alerts').find((c) => c.id === 'web:alerts')?.requires).toEqual(['api:alerts'])
    expect(comps('@epscheduler/plugin-alerts').find((c) => c.id === 'api:alerts')?.requires).toEqual([])
    expect(comps('@epscheduler/plugin-settings').find((c) => c.id === 'web:settings')).toMatchObject({ canDisable: false, enabled: true, requires: [] })
    expect(comps('@epscheduler/plugin-admin').map((c) => c.id)).toEqual(['api:audits', 'api:users'])
    expect(comps('@epscheduler/plugin-admin').every((c) => c.requires.length === 0)).toBe(true)
    expect(comps('@epscheduler/plugin-admin').some((c) => c.id === 'web:system')).toBe(false)
    expect(comps('@epscheduler/plugin-plugins').find((c) => c.id === 'web:plugins')?.requires).toEqual([])
    expect(comps('@epscheduler/plugin-general').every((c) => c.requires.length === 0)).toBe(true)
    expect(comps('@epscheduler/plugin-assets').find((c) => c.id === 'web:files')?.requires).toEqual(['api:assets'])
    expect(comps('@epscheduler/plugin-assets').find((c) => c.id === 'api:assets')?.requires).toEqual([])
    expect(plugins.filter((p) => !p.builtin).every((p) => p.components.every((c) => c.requires.length === 0))).toBe(true)
  })

  it('组件依赖链：停 api:jobs 被 web:jobs/web:job-editor 阻止；停 api:catalog 需先关 web:catalog 与 web:job-editor；enable 缺依赖阻止且状态不变', () => {
    const jobs = '@epscheduler/plugin-jobs'
    const setComp = (name: string, component: string, enabled: boolean) =>
      setMockPluginComponentEnabledForTesting(name, component, enabled)
    const compEnabled = (name: string, component: string) =>
      getMockPluginsForTesting()
        .find((p) => p.name === name)
        ?.components.find((c) => c.id === component)?.enabled
    try {
      // 停用 api:jobs：被 web:job-editor、web:jobs 依赖（按 component 排序）
      const blockApiJobs = errorOf(() => setComp(jobs, 'api:jobs', false))
      expect(blockApiJobs).toMatchObject({ status: 409, code: 'plugin.component_required_by' })
      expect(blockApiJobs.details).toEqual({
        name: jobs,
        component: 'api:jobs',
        dependents: [
          { plugin: jobs, component: 'web:job-editor' },
          { plugin: jobs, component: 'web:jobs' },
        ],
      })
      expect(compEnabled(jobs, 'api:jobs')).toBe(true)
      // 先停 web:job-editor；再停 api:catalog：仍被 catalog 的 web:catalog 依赖
      setComp(jobs, 'web:job-editor', false)
      expect(compEnabled(jobs, 'web:job-editor')).toBe(false)
      const blockApiCatalog = errorOf(() => setComp('@epscheduler/plugin-catalog', 'api:catalog', false))
      expect(blockApiCatalog).toMatchObject({ status: 409, code: 'plugin.component_required_by' })
      expect(blockApiCatalog.details).toEqual({
        name: '@epscheduler/plugin-catalog',
        component: 'api:catalog',
        dependents: [{ plugin: '@epscheduler/plugin-catalog', component: 'web:catalog' }],
      })
      // 停 web:catalog 后 api:catalog 可停用
      setComp('@epscheduler/plugin-catalog', 'web:catalog', false)
      expect(compEnabled('@epscheduler/plugin-catalog', 'web:catalog')).toBe(false)
      setComp('@epscheduler/plugin-catalog', 'api:catalog', false)
      expect(compEnabled('@epscheduler/plugin-catalog', 'api:catalog')).toBe(false)
      // 启用 web:job-editor 缺 api:catalog（api:assets、api:jobs 仍启用）
      const failEditor = errorOf(() => setComp(jobs, 'web:job-editor', true))
      expect(failEditor).toMatchObject({ status: 409, code: 'plugin.component_dependency_unavailable' })
      expect(failEditor.details).toEqual({ name: jobs, component: 'web:job-editor', missing: ['api:catalog'] })
      expect(compEnabled(jobs, 'web:job-editor')).toBe(false)
      // 停 web:jobs 后仍不能停 api:jobs（web:job-editor 自身 enabled? 上面启用失败仍 disabled；但 web:jobs 待会停）
      setComp(jobs, 'web:jobs', false)
      expect(compEnabled(jobs, 'web:jobs')).toBe(false)
      setComp(jobs, 'api:jobs', false)
      expect(compEnabled(jobs, 'api:jobs')).toBe(false)
      // 启用 web:jobs 缺 api:jobs
      const failWebJobs = errorOf(() => setComp(jobs, 'web:jobs', true))
      expect(failWebJobs).toMatchObject({ status: 409, code: 'plugin.component_dependency_unavailable' })
      expect(failWebJobs.details).toEqual({ name: jobs, component: 'web:jobs', missing: ['api:jobs'] })
      expect(compEnabled(jobs, 'web:jobs')).toBe(false)
      // 恢复顺序：api:catalog → api:jobs → web:jobs → web:job-editor
      setComp('@epscheduler/plugin-catalog', 'api:catalog', true)
      setComp('@epscheduler/plugin-catalog', 'web:catalog', true)
      setComp(jobs, 'api:jobs', true)
      setComp(jobs, 'web:jobs', true)
      setComp(jobs, 'web:job-editor', true)
      for (const [name, component] of [
        ['@epscheduler/plugin-catalog', 'api:catalog'],
        ['@epscheduler/plugin-catalog', 'web:catalog'],
        [jobs, 'api:jobs'],
        [jobs, 'web:jobs'],
        [jobs, 'web:job-editor'],
      ] as const) {
        expect(compEnabled(name, component)).toBe(true)
      }
      expect(getMockPluginsForTesting().filter((p) => p.builtin).every((p) => p.components.every((c) => c.enabled))).toBe(true)
    } finally {
      for (const component of COMPONENT_RESTORE_ORDER) {
        const name = pluginNameForComponent(component)
        try {
          setMockPluginComponentEnabledForTesting(name, component, true)
        } catch {
          /* ignore */
        }
      }
      for (const short of ['catalog', 'jobs', 'backfill', 'runs', 'scheduler', 'assets', 'admin']) {
        try {
          setMockBuiltinPluginEnabledForTesting(`@epscheduler/plugin-${short}`, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('插件级组件依赖：停 catalog 被 jobs web:job-editor 阻止；启用 jobs 缺 api:catalog；禁用 web:job-editor 后可在 catalog 停用时启用 jobs', () => {
    const toggle = (short: string, enabled: boolean) =>
      setMockBuiltinPluginEnabledForTesting(`@epscheduler/plugin-${short}`, enabled)
    const setComp = (name: string, component: string, enabled: boolean) =>
      setMockPluginComponentEnabledForTesting(name, component, enabled)
    const plugins = () => getMockPluginsForTesting()
    try {
      // 停 catalog 插件：被 jobs 的 web:job-editor（requires api:catalog）阻止 → plugin.required_by + componentDependents
      const blockCatalog = errorOf(() => toggle('catalog', false))
      expect(blockCatalog).toMatchObject({ status: 409, code: 'plugin.required_by' })
      expect(blockCatalog.details).toEqual({
        name: '@epscheduler/plugin-catalog',
        id: 'catalog',
        dependents: [],
        componentDependents: [{ plugin: '@epscheduler/plugin-jobs', component: 'web:job-editor' }],
      })
      expect(plugins().find((p) => p.name === '@epscheduler/plugin-catalog')).toMatchObject({ enabled: true, status: 'active' })
      // 停 scheduler→backfill→runs→jobs 插件；停 catalog（jobs 不活跃 → 无组件依赖方）
      expect(toggle('scheduler', false)).toMatchObject({ enabled: false })
      expect(toggle('backfill', false)).toMatchObject({ enabled: false })
      expect(toggle('runs', false)).toMatchObject({ enabled: false })
      expect(toggle('jobs', false)).toMatchObject({ enabled: false })
      expect(toggle('catalog', false)).toMatchObject({ enabled: false })
      // 启用 jobs：web:job-editor enabled 依赖 api:catalog，但 catalog 插件停用 → 409 plugin.dependency_unavailable + componentMissing
      const failJobs = errorOf(() => toggle('jobs', true))
      expect(failJobs).toMatchObject({ status: 409, code: 'plugin.dependency_unavailable' })
      expect(failJobs.details).toMatchObject({
        name: '@epscheduler/plugin-jobs',
        requires: ['nodes', 'assets'],
        missing: ['api:catalog'],
        componentMissing: [
          {
            component: 'web:job-editor',
            requires: ['api:assets', 'api:catalog', 'api:jobs'],
            missing: ['api:catalog'],
          },
        ],
      })
      expect(plugins().find((p) => p.name === '@epscheduler/plugin-jobs')).toMatchObject({ enabled: false, status: 'disabled' })
      // 启用 catalog 后可启用 jobs；再恢复 runs/scheduler
      expect(toggle('catalog', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('jobs', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('runs', true)).toMatchObject({ enabled: true })
      expect(toggle('backfill', true)).toMatchObject({ enabled: true })
      expect(toggle('scheduler', true)).toMatchObject({ enabled: true })
      // 场景二：先禁用 web:job-editor 组件，则可在 catalog 停用状态下启用 jobs
      setComp('@epscheduler/plugin-jobs', 'web:job-editor', false)
      expect(
        plugins()
          .find((p) => p.name === '@epscheduler/plugin-jobs')
          ?.components.find((c) => c.id === 'web:job-editor')?.enabled,
      ).toBe(false)
      expect(toggle('scheduler', false)).toMatchObject({ enabled: false })
      expect(toggle('backfill', false)).toMatchObject({ enabled: false })
      expect(toggle('runs', false)).toMatchObject({ enabled: false })
      expect(toggle('jobs', false)).toMatchObject({ enabled: false })
      expect(toggle('catalog', false)).toMatchObject({ enabled: false })
      expect(toggle('jobs', true)).toMatchObject({ enabled: true, status: 'active' })
      expect(plugins().find((p) => p.name === '@epscheduler/plugin-catalog')).toMatchObject({ enabled: false })
      // 恢复：catalog→runs→backfill→scheduler→web:job-editor
      expect(toggle('catalog', true)).toMatchObject({ enabled: true })
      expect(toggle('runs', true)).toMatchObject({ enabled: true })
      expect(toggle('backfill', true)).toMatchObject({ enabled: true })
      expect(toggle('scheduler', true)).toMatchObject({ enabled: true })
      setComp('@epscheduler/plugin-jobs', 'web:job-editor', true)
      expect(
        plugins()
          .find((p) => p.name === '@epscheduler/plugin-jobs')
          ?.components.find((c) => c.id === 'web:job-editor')?.enabled,
      ).toBe(true)
      expect(plugins().filter((p) => p.builtin).every((p) => p.enabled && p.status === 'active')).toBe(true)
      expect(plugins().filter((p) => p.builtin).every((p) => p.components.every((c) => c.enabled))).toBe(true)
    } finally {
      for (const component of COMPONENT_RESTORE_ORDER) {
        const name = pluginNameForComponent(component)
        try {
          setMockPluginComponentEnabledForTesting(name, component, true)
        } catch {
          /* ignore */
        }
      }
      for (const short of ['assets', 'catalog', 'jobs', 'backfill', 'alerts', 'runs', 'scheduler', 'settings', 'admin']) {
        try {
          toggle(short, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('节点组件占用（mock 简化）：被 published 修订/运行中的节点禁用报 plugin.component_in_use（jobs/runs 摘要）；未引用节点可停用并恢复', () => {
    const general = '@epscheduler/plugin-general'
    const toggleNode = (code: string, enabled: boolean) =>
      setMockPluginComponentEnabledForTesting(general, `node:${code}`, enabled)
    const inUse = errorOf(() => toggleNode('general.noop', false))
    expect(inUse).toMatchObject({ status: 409, code: 'plugin.component_in_use' })
    const details = inUse.details as { name: string; component: string; code: string; jobs: string[]; runs: string[] }
    expect(details.name).toBe(general)
    expect(details.component).toBe('node:general.noop')
    expect(details.code).toBe('general.noop')
    expect(details.jobs.length).toBeGreaterThan(0)
    expect(details.jobs).toEqual([...details.jobs].sort())
    expect(Array.isArray(details.runs)).toBe(true)
    expect(details.runs).toEqual([...details.runs].sort())
    // 节点状态未改变
    expect(
      getMockPluginsForTesting()
        .find((p) => p.name === general)
        ?.components.find((c) => c.id === 'node:general.noop')?.enabled,
    ).toBe(true)
    // 未引用节点 general.code 可停用/启用
    toggleNode('general.code', false)
    expect(
      getMockPluginsForTesting()
        .find((p) => p.name === general)
        ?.components.find((c) => c.id === 'node:general.code')?.enabled,
    ).toBe(false)
    toggleNode('general.code', true)
    expect(
      getMockPluginsForTesting()
        .find((p) => p.name === general)
        ?.components.find((c) => c.id === 'node:general.code')?.enabled,
    ).toBe(true)
  })
})

describe('第二波独立内置插件：backfill/alerts/settings/admin 启停与组件依赖（task-150）', () => {
  const toggle = (short: string, enabled: boolean) =>
    setMockBuiltinPluginEnabledForTesting(`@epscheduler/plugin-${short}`, enabled)
  const errorOf = (fn: () => unknown) => {
    try {
      fn()
      throw new Error('expected error')
    } catch (err) {
      return err as { status?: number; code?: string; message?: string; details?: Record<string, unknown> }
    }
  }
  const plugin = (short: string) => getMockPluginsForTesting().find((p) => p.name === `@epscheduler/plugin-${short}`)!

  it('停用 backfill 仅隐藏/停用批量运行，不影响 runs/alerts/settings；停用 alerts 不影响其它；settings 只读不可停用', () => {
    try {
      expect(toggle('backfill', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(plugin('runs')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('alerts')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('settings')).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('backfill', true)).toMatchObject({ enabled: true, status: 'active' })

      expect(toggle('alerts', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(plugin('backfill')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('runs')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('settings')).toMatchObject({ enabled: true, status: 'active' })
      expect(toggle('alerts', true)).toMatchObject({ enabled: true, status: 'active' })

      const error = errorOf(() => toggle('settings', false))
      expect(error).toMatchObject({ status: 409, code: 'plugin.builtin_readonly' })
      expect(plugin('settings')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('settings').components.find((c) => c.id === 'web:settings')).toMatchObject({
        enabled: true,
        canDisable: false,
      })
    } finally {
      for (const short of ['backfill', 'alerts', 'settings']) {
        try {
          toggle(short, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('停用 runs 被 backfill 与 scheduler 同时依赖阻止（details.dependents），状态不变；admin 停用不影响 settings', () => {
    try {
      const blockRuns = errorOf(() => toggle('runs', false))
      expect(blockRuns).toMatchObject({ status: 409, code: 'plugin.required_by' })
      expect((blockRuns.details as { dependents: string[] }).dependents.sort()).toEqual([
        '@epscheduler/plugin-backfill',
        '@epscheduler/plugin-scheduler',
      ])
      expect(plugin('runs')).toMatchObject({ enabled: true, status: 'active' })

      expect(toggle('admin', false)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(plugin('settings')).toMatchObject({ enabled: true, status: 'active' })
      expect(plugin('settings').components.find((c) => c.id === 'web:settings')).toMatchObject({ enabled: true })
      expect(toggle('admin', true)).toMatchObject({ enabled: true, status: 'active' })
    } finally {
      for (const short of ['runs', 'backfill', 'scheduler', 'alerts', 'admin', 'settings']) {
        try {
          toggle(short, true)
        } catch {
          /* ignore */
        }
      }
    }
  })

  it('alerts 组件依赖：停 api:alerts 被告警节点和 web:alerts 阻止；先停两者后可停 api:alerts；恢复后可重新启用', () => {
    const name = '@epscheduler/plugin-alerts'
    const setComp = (component: string, enabled: boolean) =>
      setMockPluginComponentEnabledForTesting(name, component, enabled)
    try {
      const blockApi = errorOf(() => setComp('api:alerts', false))
      expect(blockApi).toMatchObject({ status: 409, code: 'plugin.component_required_by' })
      expect(blockApi.details).toMatchObject({
        name,
        component: 'api:alerts',
        dependents: expect.arrayContaining([
          { plugin: name, component: 'node:alerts.notify' },
          { plugin: name, component: 'web:alerts' },
        ]),
      })
      expect(setComp('node:alerts.notify', false).components.find((c) => c.id === 'node:alerts.notify')?.enabled).toBe(false)
      expect(setComp('web:alerts', false).components.find((c) => c.id === 'web:alerts')?.enabled).toBe(false)
      expect(setComp('api:alerts', false).components.find((c) => c.id === 'api:alerts')?.enabled).toBe(false)
      const failWeb = errorOf(() => setComp('web:alerts', true))
      expect(failWeb).toMatchObject({ status: 409, code: 'plugin.component_dependency_unavailable' })
      expect(setComp('api:alerts', true).components.find((c) => c.id === 'api:alerts')?.enabled).toBe(true)
      expect(setComp('web:alerts', true).components.find((c) => c.id === 'web:alerts')?.enabled).toBe(true)
      expect(setComp('node:alerts.notify', true).components.find((c) => c.id === 'node:alerts.notify')?.enabled).toBe(true)
      expect(plugin('alerts')).toMatchObject({ enabled: true, status: 'active' })
    } finally {
      try {
        setMockPluginComponentEnabledForTesting(name, 'api:alerts', true)
        setMockPluginComponentEnabledForTesting(name, 'web:alerts', true)
        setMockPluginComponentEnabledForTesting(name, 'node:alerts.notify', true)
      } catch {
        /* ignore */
      }
      try {
        toggle('alerts', true)
      } catch {
        /* ignore */
      }
    }
  })
})
