import { adminPlugin } from '@epscheduler/plugin-admin'
import { alertsFeaturePlugin } from '@epscheduler/plugin-alerts'
import { assetsFeaturePlugin } from '@epscheduler/plugin-assets'
import { backfillFeaturePlugin } from '@epscheduler/plugin-backfill'
import { catalogFeaturePlugin } from '@epscheduler/plugin-catalog'
import { jobsFeaturePlugin } from '@epscheduler/plugin-jobs'
import { nodesPlugin } from '@epscheduler/plugin-nodes'
import { runsFeaturePlugin } from '@epscheduler/plugin-runs'
import { schedulerPlugin } from '@epscheduler/plugin-scheduler'
import type { BuiltinPluginInput } from '@epscheduler/sdk'

export interface BuiltinManifestOptions {
  assetsDir: string
  dataDir: string
  version: string
  defaultTimezone: string
  schedulerTickMs: number
  schedulerDisabled: boolean
}

/**
 * Single declarative manifest for the in-memory built-in feature plugins registered by the
 * server composition root. The bundled general node pack is appended dynamically after
 * init() because its node metadata depends on the loaded node registry (order 0).
 */
export function builtinManifest(options: BuiltinManifestOptions): BuiltinPluginInput[] {
  const { assetsDir, dataDir, version, defaultTimezone, schedulerTickMs, schedulerDisabled } = options
  return [
    {
      name: '@epscheduler/plugin-nodes',
      version: '1.0.0',
      displayName: '节点注册表',
      description: '管理节点类型注册与可用性目录',
      permissions: [],
      nodes: [],
      canDisable: false,
      requires: [],
      order: 10,
      component: nodesPlugin,
    },
    {
      name: '@epscheduler/plugin-assets',
      version: '1.0.0',
      displayName: '代码资源',
      description: '代码资源存储与在编辑器中的读取/写入',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: [],
      components: [{ id: 'web:files', type: 'web', label: '文件管理', requires: ['api:assets'] }],
      order: 20,
      component: assetsFeaturePlugin,
      config: { dir: assetsDir },
    },
    {
      name: '@epscheduler/plugin-jobs',
      version: '1.0.0',
      displayName: '作业管理',
      description: '作业管理、在线编辑、发布回滚、导入导出与 Webhook 触发',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: ['nodes', 'assets'],
      components: [
        { id: 'web:jobs', type: 'web', label: '作业列表', requires: ['api:jobs'] },
        { id: 'web:job-editor', type: 'web', label: '在线编辑器', requires: ['api:assets', 'api:catalog', 'api:jobs'] },
      ],
      order: 30,
      component: jobsFeaturePlugin,
      config: { hostVersion: version, defaultTimezone },
    },
    {
      name: '@epscheduler/plugin-runs',
      version: '1.0.0',
      displayName: '运行与历史',
      description: '运行触发、历史查询、停止重试与节点日志',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: ['nodes', 'assets', 'jobs'],
      components: [
        { id: 'web:runs', type: 'web', label: '运行历史', requires: ['api:runs'] },
        { id: 'web:run-detail', type: 'web', label: '运行详情', requires: ['api:runs'] },
      ],
      order: 40,
      component: runsFeaturePlugin,
      config: { hostVersion: version },
    },
    {
      name: '@epscheduler/plugin-backfill',
      version: '1.0.0',
      displayName: '批量运行',
      description: '按日期与时段批量创建历史运行（补数中心）',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: ['jobs', 'runs'],
      components: [
        { id: 'api:backfill', type: 'api', label: 'API backfill', requires: [] },
        { id: 'web:batch-runs', type: 'web', label: '批量运行', requires: ['api:backfill'] },
      ],
      order: 45,
      component: backfillFeaturePlugin,
    },
    {
      name: '@epscheduler/plugin-alerts',
      version: '1.0.0',
      displayName: '告警中心',
      description: '多渠道告警节点、告警源聚合、确认与数据新鲜度',
      permissions: [],
      nodes: [{ code: 'alerts.notify', displayName: '告警' }],
      canDisable: true,
      requires: [],
      components: [
        { id: 'api:alerts', type: 'api', label: 'API alerts', requires: [] },
        { id: 'web:alerts', type: 'web', label: '告警中心', requires: ['api:alerts'] },
      ],
      order: 47,
      component: alertsFeaturePlugin,
      config: { dataDir },
    },
    {
      name: '@epscheduler/plugin-scheduler',
      version: '1.0.0',
      displayName: '调度器',
      description: '定时调度与错过触发回收',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: ['jobs', 'runs'],
      order: 50,
      component: schedulerPlugin,
      config: { tickMs: schedulerTickMs, disabled: schedulerDisabled },
    },
    {
      name: '@epscheduler/plugin-catalog',
      version: '1.0.0',
      displayName: '节点目录',
      description: '节点类型目录与运行时环境目录',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: ['nodes'],
      components: [{ id: 'web:catalog', type: 'web', label: '节点目录', requires: ['api:catalog'] }],
      order: 60,
      component: catalogFeaturePlugin,
    },
    {
      name: '@epscheduler/plugin-plugins',
      version: '1.0.0',
      displayName: '插件管理',
      description: '内置插件目录与插件管理控制面（管理 API 常驻内核）',
      permissions: [],
      nodes: [],
      canDisable: false,
      requires: [],
      components: [{ id: 'web:plugins', type: 'web', label: '插件管理', canDisable: false }],
      order: 70,
    },
    {
      name: '@epscheduler/plugin-settings',
      version: '1.0.0',
      displayName: '设置',
      description: '设置页壳（系统管理与插件设置分区）',
      permissions: [],
      nodes: [],
      canDisable: false,
      requires: [],
      components: [{ id: 'web:settings', type: 'web', label: '设置', canDisable: false }],
      order: 75,
    },
    {
      name: '@epscheduler/plugin-admin',
      version: '1.0.0',
      displayName: '系统管理',
      description: '用户管理与审计查询',
      permissions: [],
      nodes: [],
      canDisable: true,
      requires: [],
      order: 80,
      component: adminPlugin,
    },
  ]
}
