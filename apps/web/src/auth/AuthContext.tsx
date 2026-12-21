import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { api, ApiError, isAbortError, setCsrfToken, setUnauthorizedHandler } from '../api/client'
import type { Role, User } from '../api/types'
import { hasRole } from '../utils/format'
import { clearUiExtensionPagesCache } from '../utils/extensionPages'
import { clearPluginSettingsCache } from '../utils/pluginSettings'
import { clearPluginCatalogCache } from '../utils/pluginCatalog'

interface AuthContextValue {
  user: User | null
  loading: boolean
  bootstrapError: unknown
  login: (username: string, password: string) => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
  can: (min: Role) => boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [bootstrapError, setBootstrapError] = useState<unknown>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setBootstrapError(null)
    // 真实模式：没有可读的 eps_csrf cookie 时无需请求 /api/auth/me，避免未登录首屏产生 401 噪音；mock 模式没有真实 cookie，始终询问 mock 会话。
    if (import.meta.env.VITE_USE_MOCK !== 'true') {
      const hasCsrfCookie = document.cookie
        .split('; ')
        .some((part) => part.startsWith('eps_csrf=') && part.length > 'eps_csrf='.length)
      if (!hasCsrfCookie) {
        setCsrfToken(null)
        setUser(null)
        setLoading(false)
        return
      }
    }
    try {
      const res = await api.me()
      setCsrfToken(res.csrfToken)
      setUser(res.user)
    } catch (err) {
      if (isAbortError(err)) return
      if (err instanceof ApiError && err.status === 401) {
        setCsrfToken(null)
        setUser(null)
      } else {
        setUser(null)
        setBootstrapError(err)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 用户切换 / 退出登录时清空个人账号缓存，避免把上一个用户的账号列表带给下一个用户
  useEffect(() => {
    // 用户切换/退出时清空插件页面缓存与插件目录缓存，避免把上一个用户的页面列表/内置插件状态带给下一个用户
    clearUiExtensionPagesCache()
    clearPluginCatalogCache()
    clearPluginSettingsCache()
  }, [user?.id])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCsrfToken(null)
      setUser(null)
    })
    return () => setUnauthorizedHandler(null)
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    const res = await api.login(username, password)
    setCsrfToken(res.csrfToken)
    setUser(res.user)
    setBootstrapError(null)
  }, [])

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch (err) {
      // 即使登出请求失败（如会话已失效），本地也清空登录态
      if (!(err instanceof ApiError && err.status === 401)) {
        // 仍继续清理本地状态
      }
    } finally {
      setCsrfToken(null)
      setUser(null)
    }
  }, [])

  const can = useCallback((min: Role) => hasRole(user?.role, min), [user])

  const value = useMemo<AuthContextValue>(
    () => ({ user, loading, bootstrapError, login, logout, refresh, can }),
    [user, loading, bootstrapError, login, logout, refresh, can],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用')
  return ctx
}
