import { useState } from 'react'
import { Avatar, Button, Dropdown, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { AppstoreOutlined, LockOutlined, LogoutOutlined, RightOutlined, RobotOutlined } from '@ant-design/icons'
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../auth/AuthContext'
import { AiTokensModal } from './AiTokensModal'
import { ChangePasswordModal } from './ChangePasswordModal'
import { useExtensionPages } from '../hooks/useExtensionPages'
import { usePluginCatalog } from '../hooks/usePluginCatalog'
import { usePluginSettings } from '../hooks/usePluginSettings'
import { registeredBuiltinPages } from '../registry/builtinRegistry'
import {
  builtinPageAllowedForRole,
  isBuiltinPageAvailable,
  matchBuiltinPageByPath,
  sortNavItems,
} from '../utils/builtinPlugins'
import { settingsBackedExternalPageKeys, settingsExternalPageKey } from '../utils/settings'
import { extensionRolesAllowed } from '../utils/extensionPages'
import { ErrorState, LoadingBlock } from './StateBlocks'
import { RoleTag } from './StatusTag'
import { ROLE_LABEL } from '../utils/format'
import {
  extensionPageNavTestId,
  extensionPagePath,
  findUiExtensionPageForPath,
  sortUiExtensionPages,
} from '../utils/extensionPages'

interface NavItem {
  key: string
  to: string
  label: string
  icon: React.ReactNode
  /** 统一导航排序（内置插件页按注册表 order；外部 iframe 插件页追加在后） */
  order: number
  /** 导航项 testid（内置页沿用 nav-jobs/nav-runs/...；外部页 nav-ext-<pluginId>-<pageId>） */
  testId?: string
}

/** 仅用于兜底面包屑（正常路径由内置注册表/外部插件页匹配命中） */
function fallbackSection(pathname: string): string {
  if (pathname === '/') return '工作台'
  if (pathname.startsWith('/ext/')) return '扩展页面'
  return '页面不存在'
}

export function FullPageState({ children }: { children: React.ReactNode }) {
  return (
    <div className="fullscreen-state">
      <div className="fullscreen-state__brand">
        <span className="brand-mark" aria-hidden>
          <img src="/logo-mark.svg" alt="" />
        </span>
        <span className="brand-name">EPScheduler</span>
      </div>
      <div className="fullscreen-state__body">{children}</div>
    </div>
  )
}

export function RequireAuth() {
  const auth = useAuth()
  const location = useLocation()
  if (auth.loading) {
    return (
      <FullPageState>
        <LoadingBlock label="正在检查登录状态…" rows={3} />
      </FullPageState>
    )
  }
  if (auth.bootstrapError) {
    return (
      <FullPageState>
        <ErrorState
          title="无法连接服务器"
          error={auth.bootstrapError}
          onRetry={() => void auth.refresh()}
        />
      </FullPageState>
    )
  }
  if (!auth.user) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: `${location.pathname}${location.search}` }}
      />
    )
  }
  return <AppShell />
}

function AppShell() {
  const auth = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [loggingOut, setLoggingOut] = useState(false)
  const [changePasswordOpen, setChangePasswordOpen] = useState(false)
  const [aiTokensOpen, setAiTokensOpen] = useState(false)
  // 外部插件贡献的 Web 页面：路径变化或插件安装/启停/回滚/卸载后自动重取；无页面时不添加任何导航项
  const extensionPagesState = useExtensionPages(location.pathname)
  const extensionPages = sortUiExtensionPages(extensionPagesState.pages ?? [])
  // 插件设置分区（GET /api/ext/settings，cap read）：用于隐藏「已由设置页承载」的外部插件页面入口。
  // 失败/加载中不隐藏（fail-open），设置页不可用（settings 插件/web:settings 不可用）时也不隐藏，保证外部页面仍可达。
  // 设置页独立于 admin：admin 停用不影响设置页与插件设置分区。
  const settingsState = usePluginSettings(location.pathname)
  const user = auth.user
  // 内置插件页面状态源（GET /api/plugins 的 builtin 启用状态，core cap read，所有已登录角色可读）：
  // 只要当前角色可能看到某个内置导航页就请求；角色不允许的页面（如非 admin 的插件页）不会命中。
  const builtinPages = registeredBuiltinPages()
  const needsBuiltinCatalog = Boolean(
    user &&
      builtinPages.some(
        ({ page }) =>
          page.nav !== false && builtinPageAllowedForRole(page.roles, user.role),
      ),
  )
  const pluginCatalog = usePluginCatalog({ enabled: needsBuiltinCatalog, refreshKey: location.pathname })
  if (!user) return null

  // 导航全部来自注册表：业务页（作业/运行/批量运行/告警/节点目录/文件）与插件/设置页，按内置插件/组件启用状态 + 角色过滤
  const builtinNavItems: NavItem[] = builtinPages
    .filter(
      ({ pluginId, canDisable, page }) =>
        page.nav !== false &&
        isBuiltinPageAvailable(pluginCatalog.plugins, { pluginId, canDisable }, page, user.role),
    )
    .map(({ pluginId, page }) => ({
      key: `builtin-${pluginId}-${page.id}`,
      to: page.path,
      label: page.label,
      icon: page.icon,
      order: page.order,
      testId: page.testId ?? `nav-builtin-${pluginId}-${page.id}`,
    }))
  const settingsEntry = builtinPages.find(({ pluginId, page }) => pluginId === 'settings' && page.id === 'settings')
  const settingsPageAvailable = Boolean(
    settingsEntry &&
      isBuiltinPageAvailable(pluginCatalog.plugins, settingsEntry, settingsEntry.page, user.role),
  )
  // 仅在设置页可用且设置列表成功加载时隐藏被引用的外部页面入口；加载中/失败/设置页不可用时保持显示
  const settingsBackedKeys =
    settingsPageAvailable && settingsState.items !== null && (settingsState.error === null || settingsState.error === undefined)
      ? settingsBackedExternalPageKeys(settingsState.items)
      : null
  // 首次加载设置列表期间先不渲染外部导航（避免「先显示再隐藏」闪烁）；出错/设置页不可用时立刻 fail-open 展示全部
  const settingsPending =
    settingsPageAvailable &&
    settingsState.items === null &&
    settingsState.loading &&
    (settingsState.error === null || settingsState.error === undefined)
  const roleVisibleExtensionPages = extensionPages.filter((page) =>
    extensionRolesAllowed(page.roles, user.role),
  )
  const visibleExtensionPages = settingsPending
    ? []
    : settingsBackedKeys
      ? roleVisibleExtensionPages.filter((page) => !settingsBackedKeys.has(settingsExternalPageKey(page.pluginId, page.id)))
      : roleVisibleExtensionPages
  const extensionNavItems: NavItem[] = visibleExtensionPages.map((page, index) => ({
    key: `ext-${page.pluginId}-${page.id}`,
    to: extensionPagePath(page),
    label: page.label || page.title || page.id,
    icon: <AppstoreOutlined aria-hidden />,
    order: 1000 + index,
    testId: extensionPageNavTestId(page),
  }))
  // 内置插件页与外部 iframe 插件页统一按 order 排序（内置在前，外部追加在后）
  const navItems = sortNavItems<NavItem>([...builtinNavItems, ...extensionNavItems])
  const extensionCurrent = findUiExtensionPageForPath(extensionPages, location.pathname)
  const builtinCurrent = matchBuiltinPageByPath(builtinPages.map((entry) => entry.page), location.pathname)
  const section = builtinCurrent?.label || extensionCurrent?.label || fallbackSection(location.pathname)

  const menuItems: MenuProps['items'] = [
    {
      key: 'profile',
      disabled: true,
      label: (
        <div className="user-menu-profile">
          <div className="user-menu-profile__name">{user.displayName}</div>
          <div className="user-menu-profile__meta">
            <span className="mono">{user.username}</span>
            <span aria-hidden>·</span>
            <span>{ROLE_LABEL[user.role]}</span>
          </div>
        </div>
      ),
    },
    { type: 'divider' },
    {
      key: 'ai-tokens',
      icon: <RobotOutlined aria-hidden />,
      label: <span data-testid="user-menu-ai-tokens">Agent 接入</span>,
    },
    {
      key: 'change-password',
      icon: <LockOutlined aria-hidden />,
      label: <span data-testid="user-menu-change-password">修改密码</span>,
    },
    { type: 'divider' },
    {
      key: 'logout',
      icon: <LogoutOutlined aria-hidden />,
      label: loggingOut ? '正在退出…' : '退出登录',
      disabled: loggingOut,
    },
  ]

  const handleMenuClick: MenuProps['onClick'] = async ({ key }) => {
    if (key === 'ai-tokens') {
      setAiTokensOpen(true)
      return
    }
    if (key === 'change-password') {
      setChangePasswordOpen(true)
      return
    }
    if (key !== 'logout') return
    setLoggingOut(true)
    try {
      await auth.logout()
      navigate('/login', { replace: true })
    } finally {
      setLoggingOut(false)
    }
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>
      <aside className="app-sidebar" aria-label="主导航">
        <div className="app-brand">
          <span className="brand-mark" aria-hidden>
            <img src="/logo-mark.svg" alt="" />
          </span>
          <span className="app-brand__text">
            <span className="brand-name">EPScheduler</span>
            <span className="app-brand__sub">调度控制台</span>
          </span>
        </div>
        <nav className="app-nav">
          {navItems.map((item) => (
            <Tooltip key={item.key} title={item.label} placement="right">
              <NavLink
                to={item.to}
                className={({ isActive }) => `app-nav__item${isActive ? ' is-active' : ''}`}
                aria-label={item.label}
                data-testid={item.testId ?? `nav-${item.key}`}
              >
                <span className="app-nav__icon">{item.icon}</span>
                <span className="app-nav__label">{item.label}</span>
              </NavLink>
            </Tooltip>
          ))}
        </nav>
        <div className="app-sidebar__foot">
          <span className="app-sidebar__version">v1.0.0</span>
        </div>
      </aside>
      <div className="app-main">
        <header className="app-topbar">
          <div className="app-topbar__crumb" aria-label="当前位置">
            <span className="app-topbar__crumb-root">控制台</span>
            <RightOutlined className="app-topbar__crumb-sep" aria-hidden />
            <span className="app-topbar__crumb-current">{section}</span>
          </div>
          <div className="app-topbar__right">
            {import.meta.env.VITE_USE_MOCK === 'true' && (
              <Tooltip title="演示模式：这里的修改只保存在当前页面，刷新后恢复，不会影响真实数据。">
                <span className="mock-badge" role="status" data-testid="mock-badge">
                  演示数据
                </span>
              </Tooltip>
            )}
            <Tooltip title="Agent 接入">
              <Button
                type="text"
                shape="circle"
                icon={<RobotOutlined aria-hidden />}
                aria-label="Agent 接入"
                onClick={() => setAiTokensOpen(true)}
                data-testid="ai-entry"
              />
            </Tooltip>
            <Dropdown
              menu={{ items: menuItems, onClick: (info) => void handleMenuClick(info) }}
              trigger={['click']}
              placement="bottomRight"
            >
              <button
                type="button"
                className="user-menu-trigger"
                aria-haspopup="menu"
              >
                <span className="sr-only">用户菜单</span>
                <Avatar size={28} className="user-menu-trigger__avatar" aria-hidden>
                  {(user.displayName || user.username).slice(0, 1).toUpperCase()}
                </Avatar>
                <span className="user-menu-trigger__name">{user.displayName || user.username}</span>
                <span className="user-menu-trigger__role">
                  <RoleTag role={user.role} />
                </span>
              </button>
            </Dropdown>
          </div>
        </header>
        <main className="app-content" id="main-content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
      <ChangePasswordModal open={changePasswordOpen} onClose={() => setChangePasswordOpen(false)} />
      <AiTokensModal open={aiTokensOpen} onClose={() => setAiTokensOpen(false)} />
    </div>
  )
}

export { AppShell }
