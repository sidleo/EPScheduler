/**
 * 细分内置插件目录（第二波）：顺序固定 general → nodes → assets → jobs → runs → backfill → alerts → scheduler → catalog → plugins → settings → admin → 外部。
 * 仅测试期望常量，不 import 产品实现。
 */
export interface BuiltinPluginSpec {
  name: string
  id: string
  displayName: string
  canDisable: boolean
  requires: string[]
  /** Plugin package version when it differs from the 1.0.0 built-in kernel plugins. */
  version?: string
  nodes?: { code: string; displayName: string }[]
}

export const BUILTIN_SPECS: BuiltinPluginSpec[] = [
  { name: '@epscheduler/plugin-general', id: 'general', displayName: '通用节点', canDisable: false, requires: [], version: '1.2.2' },
  { name: '@epscheduler/plugin-nodes', id: 'nodes', displayName: '节点注册表', canDisable: false, requires: [] },
  { name: '@epscheduler/plugin-assets', id: 'assets', displayName: '代码资源', canDisable: true, requires: [] },
  { name: '@epscheduler/plugin-jobs', id: 'jobs', displayName: '作业管理', canDisable: true, requires: ['nodes', 'assets'] },
  { name: '@epscheduler/plugin-runs', id: 'runs', displayName: '运行与历史', canDisable: true, requires: ['nodes', 'assets', 'jobs'] },
  { name: '@epscheduler/plugin-backfill', id: 'backfill', displayName: '批量运行', canDisable: true, requires: ['jobs', 'runs'] },
  { name: '@epscheduler/plugin-alerts', id: 'alerts', displayName: '告警中心', canDisable: true, requires: [], nodes: [{ code: 'alerts.notify', displayName: '告警' }] },
  { name: '@epscheduler/plugin-scheduler', id: 'scheduler', displayName: '调度器', canDisable: true, requires: ['jobs', 'runs'] },
  { name: '@epscheduler/plugin-catalog', id: 'catalog', displayName: '节点目录', canDisable: true, requires: ['nodes'] },
  { name: '@epscheduler/plugin-plugins', id: 'plugins', displayName: '插件管理', canDisable: false, requires: [] },
  { name: '@epscheduler/plugin-settings', id: 'settings', displayName: '设置', canDisable: false, requires: [] },
  { name: '@epscheduler/plugin-admin', id: 'admin', displayName: '系统管理', canDisable: true, requires: [] },
]

export const BUILTIN_NAMES: string[] = BUILTIN_SPECS.map((s) => s.name)
export const BUILTIN_COUNT = BUILTIN_SPECS.length
export const BUILTIN_BY_ID: Record<string, BuiltinPluginSpec> = Object.fromEntries(BUILTIN_SPECS.map((s) => [s.id, s]))
export const BUILTIN_BY_NAME: Record<string, BuiltinPluginSpec> = Object.fromEntries(BUILTIN_SPECS.map((s) => [s.name, s]))

/** PluginInfo 全部字段（17 个：含 task-66 requires、task-71 components；task-85 已移除 group）。 */
export const PLUGIN_INFO_KEYS = [
  'activeVersion', 'builtin', 'canDisable', 'components', 'description', 'displayName', 'enabled', 'error',
  'installedAt', 'installedVersions', 'name', 'nodes', 'permissions', 'requires', 'source', 'status', 'version',
].sort()

export interface ExpectedComponent {
  id: string
  type: 'node' | 'web' | 'api' | 'cli'
  label: string
  enabled: boolean
  canDisable: boolean
  requires: string[]
}

const comp = (id: string, type: ExpectedComponent['type'], label: string, opts: { canDisable?: boolean; requires?: string[] } = {}): ExpectedComponent => ({
  id, type, label, enabled: true, canDisable: opts.canDisable ?? true, requires: opts.requires ?? [],
})

const node = (code: string, label: string, requires: string[] = []): ExpectedComponent => comp(`node:${code}`, 'node', label, { requires })
const web = (id: string, label: string, opts: { canDisable?: boolean; requires?: string[] } = {}): ExpectedComponent => comp(`web:${id}`, 'web', label, opts)
const api = (group: string, requires: string[] = []): ExpectedComponent => comp(`api:${group}`, 'api', `API ${group}`, { requires })

/** 12 个内置插件的组件清单（排序：type node→web→api→cli，组内 id 升序；全部 enabled:true；仅 web:plugins / web:settings canDisable:false）。 */
export const BUILTIN_COMPONENTS: Record<string, ExpectedComponent[]> = {
  '@epscheduler/plugin-general': [
    node('general.code', '代码'),
    node('general.command', '命令'),
    node('general.condition', '条件判断'),
    node('general.file_list', '列出文件'),
    node('general.file_read', '读取文件'),
    node('general.file_write', '写入文件'),
    node('general.foreach', '遍历调用作业'),
    node('general.glue', '字段映射'),
    node('general.http_request', 'HTTP 请求'),
    node('general.job_call', '调用作业'),
    node('general.noop', '空操作'),
    node('general.rows_transform', '表格行变换'),
    node('general.script', '脚本'),
  ],
  '@epscheduler/plugin-nodes': [],
  '@epscheduler/plugin-assets': [web('files', '文件管理', { requires: ['api:assets'] }), api('assets')],
  '@epscheduler/plugin-jobs': [
    web('job-editor', '在线编辑器', { requires: ['api:assets', 'api:catalog', 'api:jobs'] }),
    web('jobs', '作业列表', { requires: ['api:jobs'] }),
    api('jobs'),
    api('transfer'),
    api('webhooks'),
  ],
  '@epscheduler/plugin-runs': [web('run-detail', '运行详情', { requires: ['api:runs'] }), web('runs', '运行历史', { requires: ['api:runs'] }), api('runs')],
  '@epscheduler/plugin-backfill': [web('batch-runs', '批量运行', { requires: ['api:backfill'] }), api('backfill')],
  '@epscheduler/plugin-alerts': [node('alerts.notify', '告警', ['api:alerts']), web('alerts', '告警中心', { requires: ['api:alerts'] }), api('alerts')],
  '@epscheduler/plugin-scheduler': [],
  '@epscheduler/plugin-catalog': [web('catalog', '节点目录', { requires: ['api:catalog'] }), api('catalog')],
  '@epscheduler/plugin-plugins': [web('plugins', '插件管理', { canDisable: false })],
  '@epscheduler/plugin-settings': [web('settings', '设置', { canDisable: false })],
  '@epscheduler/plugin-admin': [api('audits'), api('users')],
}
