import { App as AntdApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { AuthProvider } from './auth/AuthContext'
import { RequireAuth } from './components/AppShell'
import { ExtPageHost } from './pages/ExtPageHost'
import { LandingPage } from './pages/LandingPage'
import { LegacyBatchRunsRedirect } from './pages/LegacyBatchRunsRedirect'
import { LegacySystemRedirect } from './pages/LegacySystemRedirect'
import { LoginPage } from './pages/LoginPage'
import { NotFoundPage, RouteErrorPage } from './pages/NotFoundPage'
import { BuiltinPageHost } from './components/BuiltinPageHost'
import { builtinRouteEntries } from './registry/builtinRegistry'
import { antdTheme } from './styles/theme'

dayjs.locale('zh-cn')

const router = createBrowserRouter([
  {
    path: '/login',
    element: <LoginPage />,
    errorElement: <RouteErrorPage />,
  },
  {
    element: <RequireAuth />,
    errorElement: <RouteErrorPage />,
    children: [
      // 根路径：按当前角色 + 插件启用状态选择第一个可用页面（无硬编码 /jobs；无可用页显示内核空态）
      { index: true, element: <LandingPage /> },
      // 业务页面统一由内置插件页注册表生成（jobs/runs/backfill/alerts/catalog/assets/plugins/settings），App.tsx 不再硬编码页面组件
      ...builtinRouteEntries().map((entry) => ({
        path: entry.path,
        element: <BuiltinPageHost pluginId={entry.pluginId} pageId={entry.pageId} />,
      })),
      // 旧 /system 深链兼容：重定向到 /settings（保留查询参数与 hash）；设置页由独立 settings 插件承载，不可用时由 BuiltinPageHost 兜底
      { path: 'system', element: <LegacySystemRedirect /> },
      // 旧 /backfill 深链兼容：重定向到 /batch-runs（保留查询参数与 hash）
      { path: 'backfill', element: <LegacyBatchRunsRedirect /> },
      // 外部插件 iframe 页面宿主（内核能力）
      { path: 'ext/:pluginId/:pageId', element: <ExtPageHost /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
])

export default function App() {
  return (
    <ConfigProvider locale={zhCN} theme={antdTheme} button={{ autoInsertSpace: false }}>
      <AntdApp>
        <AuthProvider>
          <RouterProvider router={router} />
        </AuthProvider>
      </AntdApp>
    </ConfigProvider>
  )
}
