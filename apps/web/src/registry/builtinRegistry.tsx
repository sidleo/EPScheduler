import type { ComponentType, ReactNode } from 'react'
import {
  ApartmentOutlined,
  AppstoreAddOutlined,
  BellOutlined,
  CalendarOutlined,
  FolderOutlined,
  HistoryOutlined,
  ProjectOutlined,
  SettingOutlined,
} from '@ant-design/icons'
import type { Role } from '../api/types'
import { AlertsPage } from '../pages/AlertsPage'
import { BatchRunsPage } from '../pages/BatchRunsPage'
import { CatalogPage } from '../pages/CatalogPage'
import { FilesPage } from '../pages/FilesPage'
import { JobEditorPage } from '../pages/JobEditorPage'
import { JobsPage } from '../pages/JobsPage'
import { PluginsPage } from '../pages/PluginsPage'
import { RunDetailPage } from '../pages/RunDetailPage'
import { RunsPage } from '../pages/RunsPage'
import { SettingsPage } from '../pages/SettingsPage'
import { pageRoutePatterns, routePathFromPagePath } from '../utils/builtinPlugins'

/**
 * 内置 Web 插件页面贡献（宿主只保留最小内核：登录/布局导航/插件页守卫/外部 iframe 页宿主/NotFound/空态）。
 * 细分内置插件（与 core 第二波对齐）：
 * - jobs（作业管理）：作业列表 + 在线编辑器（/jobs、/jobs/:code；/jobs/new 走 code='new' 新建模式）
 * - runs（运行与历史）：只保留运行历史 + 运行详情
 * - backfill（批量运行，canDisable:true）：/batch-runs（组件 web:batch-runs；旧 /backfill 重定向）
 * - alerts（告警中心，canDisable:true）：/alerts（组件 web:alerts）
 * - catalog（节点目录）：节点目录页面
 * - assets（代码资源，canDisable:true）：个人文件管理页面（/files，所有已登录角色可管理自己的文件）
 * - plugins（插件管理，只读控制面，canDisable:false，仅 admin）：插件列表/详情/启停/安装向导
 * - settings（设置，canDisable:false）：/settings（组件 web:settings；旧 /system 重定向）；系统分区由 SettingsPage 根据 admin 插件组件单独门控
 * 页面是否显示/可访问由统一插件状态（GET /api/plugins 中对应内置插件的 enabled/status 与组件）过滤；
 * 后续替换内置插件（外部插件同派生 id）时无需改注册表：只要对应 id 的插件处于启用状态，页面即可用。
 */
export interface BuiltinPageContribution {
  /** 页面 id（同一插件内唯一） */
  id: string
  /** 导航/面包屑显示的章节名 */
  label: string
  title: string
  /** 规范路径（导航跳转使用；未声明 routes 时也是唯一路由模式） */
  path: string
  /** 路由模式列表（默认 [path]）；支持 `:param` 段，如 ['/jobs/:code'] */
  routes?: readonly string[]
  component: ComponentType
  icon: ReactNode
  /** 统一导航排序权重：作业 10 / 运行历史 20 / 节点目录 30 / 插件 40 / 系统 50 / 外部 iframe 页 1000+ */
  order: number
  /** 允许访问/显示的角色（省略表示所有已登录角色）；不满足时导航隐藏，直访由页面自身展示无权限视图 */
  roles?: readonly Role[]
  /** 是否出现在导航中（默认 true）；详情/编辑类页面为 false（由列表页进入） */
  nav?: boolean
  /** 导航项 testid 覆盖（默认 nav-builtin-<pluginId>-<pageId>；业务页沿用既有 nav-jobs/nav-runs/...） */
  testId?: string
}

export interface BuiltinPluginContribution {
  /** 与 core 内置插件 id 对齐（由插件包名推导，如 @epscheduler/plugin-jobs → jobs） */
  pluginId: string
  displayName: string
  /** 是否允许停用（与 core 内置插件 canDisable 对齐） */
  canDisable: boolean
  pages: readonly BuiltinPageContribution[]
}

export const BUILTIN_WEB_PLUGINS: readonly BuiltinPluginContribution[] = [
  {
    pluginId: 'jobs',
    displayName: '作业管理',
    canDisable: true,
    pages: [
      {
        id: 'jobs',
        label: '作业',
        title: '作业',
        path: '/jobs',
        component: JobsPage,
        icon: <ProjectOutlined aria-hidden />,
        order: 10,
        testId: 'nav-jobs',
      },
      {
        id: 'job-editor',
        label: '作业',
        title: '作业编辑',
        // /jobs/new 与 /jobs/:code 都由此动态路由承载（code='new' 时 JobEditorPage 进入新建作业模式）
        path: '/jobs/:code',
        routes: ['/jobs/:code'],
        component: JobEditorPage,
        icon: null,
        order: 10.1,
        nav: false,
      },
    ],
  },
  {
    pluginId: 'runs',
    displayName: '运行与历史',
    canDisable: true,
    pages: [
      {
        id: 'runs',
        label: '运行历史',
        title: '运行历史',
        path: '/runs',
        component: RunsPage,
        icon: <HistoryOutlined aria-hidden />,
        order: 20,
        testId: 'nav-runs',
      },
      {
        id: 'run-detail',
        label: '运行历史',
        title: '运行详情',
        path: '/runs/:jobCode/:runSeq',
        routes: ['/runs/:jobCode/:runSeq'],
        component: RunDetailPage,
        icon: null,
        order: 20.1,
        nav: false,
      },
    ],
  },
  {
    pluginId: 'backfill',
    displayName: '批量运行',
    canDisable: true,
    pages: [
      {
        id: 'batch-runs',
        label: '批量运行',
        title: '批量运行',
        path: '/batch-runs',
        component: BatchRunsPage,
        icon: <CalendarOutlined aria-hidden />,
        order: 22,
        testId: 'nav-backfill',
      },
    ],
  },
  {
    pluginId: 'alerts',
    displayName: '告警中心',
    canDisable: true,
    pages: [
      {
        id: 'alerts',
        label: '告警中心',
        title: '告警中心',
        path: '/alerts',
        component: AlertsPage,
        icon: <BellOutlined aria-hidden />,
        order: 24,
        testId: 'nav-alerts',
      },
    ],
  },
  {
    pluginId: 'catalog',
    displayName: '节点目录',
    canDisable: true,
    pages: [
      {
        id: 'catalog',
        label: '节点目录',
        title: '节点目录',
        path: '/catalog',
        component: CatalogPage,
        icon: <ApartmentOutlined aria-hidden />,
        order: 30,
        testId: 'nav-catalog',
      },
    ],
  },
  {
    pluginId: 'assets',
    displayName: '代码资源',
    canDisable: true,
    pages: [
      {
        id: 'files',
        label: '文件管理',
        title: '文件管理',
        path: '/files',
        component: FilesPage,
        icon: <FolderOutlined aria-hidden />,
        order: 35,
        testId: 'nav-files',
      },
    ],
  },
  {
    pluginId: 'plugins',
    displayName: '插件管理',
    canDisable: false,
    pages: [
      {
        id: 'plugins',
        label: '插件',
        title: '插件',
        path: '/plugins',
        component: PluginsPage,
        icon: <AppstoreAddOutlined aria-hidden />,
        order: 40,
        roles: ['admin'],
        testId: 'nav-plugins',
      },
    ],
  },
  {
    pluginId: 'settings',
    displayName: '设置',
    canDisable: false,
    pages: [
      {
        // 设置页壳：独立 settings 插件提供（组件 web:settings，不可禁用）；旧 /system 由 App.tsx 重定向到 /settings。
        // 设置页对所有已登录角色开放；系统概览/用户管理/操作记录由 SettingsPage 按 admin 角色与 admin 插件组件单独门控。
        id: 'settings',
        label: '设置',
        title: '设置',
        path: '/settings',
        component: SettingsPage,
        icon: <SettingOutlined aria-hidden />,
        order: 50,
        testId: 'nav-settings',
      },
    ],
  },
]

export interface RegisteredBuiltinPage {
  pluginId: string
  pluginDisplayName: string
  canDisable: boolean
  page: BuiltinPageContribution
}

export function registeredBuiltinPages(): RegisteredBuiltinPage[] {
  return BUILTIN_WEB_PLUGINS.flatMap((plugin) =>
    plugin.pages.map((page) => ({
      pluginId: plugin.pluginId,
      pluginDisplayName: plugin.displayName,
      canDisable: plugin.canDisable,
      page,
    })),
  )
}

export function findRegisteredBuiltinPage(pluginId: string, pageId: string): RegisteredBuiltinPage | undefined {
  return registeredBuiltinPages().find((entry) => entry.pluginId === pluginId && entry.page.id === pageId)
}

/** 路由表条目：内置插件页（含多路由模式）统一由 App.tsx 从注册表生成（不再硬编码页面组件）。 */
export function builtinRouteEntries(): Array<{ path: string; pluginId: string; pageId: string }> {
  return registeredBuiltinPages().flatMap(({ pluginId, page }) =>
    pageRoutePatterns(page).map((pattern) => ({
      path: routePathFromPagePath(pattern),
      pluginId,
      pageId: page.id,
    })),
  )
}
