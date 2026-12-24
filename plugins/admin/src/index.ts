import type { Component, Context } from 'cordis'
import type { AuditService, AuthService, PluginRuntimeInfo, Role } from '@epscheduler/sdk'
import { ERR, isPlainObject, parsePagination } from '@epscheduler/core'

function asObject(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {}
  if (!isPlainObject(body)) throw ERR.invalidRequest('request body must be a JSON object')
  return body
}

function parseId(value: unknown, field = 'id'): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) throw ERR.invalidRequest(`${field} must be a positive integer`)
  return n
}

interface AdminPluginConfig {
  epsPlugin?: PluginRuntimeInfo
}

/**
 * Built-in administration plugin (`@epscheduler/plugin-admin`, id `admin`, canDisable: true).
 * Owns the user-management API and the audit query API as full host routes so they preserve
 * their original URLs, RBAC, CSRF and audit behaviour while remaining disableable.
 */
export const adminPlugin: Component<AdminPluginConfig> = {
  name: 'eps-admin',
  inject: ['auth', 'audit', 'extensions'],
  apply(ctx: Context, config?: AdminPluginConfig) {
    const owner = config?.epsPlugin
    if (!owner || owner.builtin !== true) throw new Error('admin plugin requires a built-in runtime config')
    const auth = ctx.auth as AuthService
    const audit = ctx.audit as AuditService
    const extensions = ctx.extensions
    const reply = (status: number, body?: unknown) => extensions.reply(status, body)

    // --- user management (previous /api/users* routes) --------------------
    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method: 'GET',
        url: '/api/users',
        capability: 'admin',
        component: 'api:users',
        handler: () => ({ items: auth.listUsers() }),
      }),
    )

    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method: 'POST',
        url: '/api/users',
        capability: 'admin',
        handler: (c) => {
          const body = asObject(c.body)
          const user = auth.createUser({
            username: body.username as string,
            displayName: (body.displayName as string | undefined) ?? '',
            password: body.password as string,
            role: body.role as Role,
            active: body.active as boolean | undefined,
          })
          c.audit(c.user!.username, 'user.create', user.username, { userId: user.id, username: user.username, role: user.role }, c.ip)
          return reply(201, user)
        },
      }),
    )

    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method: 'PATCH',
        url: '/api/users/:id',
        capability: 'admin',
        component: 'api:users',
        handler: (c) => {
          const userId = parseId(c.params.id)
          const body = asObject(c.body)
          const patch: Record<string, unknown> = {}
          for (const key of ['username', 'displayName', 'password', 'role', 'active'] as const) {
            if (body[key] !== undefined) patch[key] = body[key]
          }
          const user = auth.updateUser(userId, patch)
          c.audit(c.user!.username, 'user.update', user.username, { userId: user.id, changed: Object.keys(patch) }, c.ip)
          return user
        },
      }),
    )

    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method: 'DELETE',
        url: '/api/users/:id',
        capability: 'admin',
        component: 'api:users',
        handler: (c) => {
          const userId = parseId(c.params.id)
          const target = auth.getUser(userId)
          auth.deleteUser(userId, c.user!.id)
          c.audit(c.user!.username, 'user.delete', target?.username ?? String(userId), { userId, username: target?.username ?? null }, c.ip)
          return reply(204)
        },
      }),
    )

    // --- system audit query (previous /api/system/audits) ------------------
    ctx.effect(() =>
      extensions.registerHostRoute(owner, {
        method: 'GET',
        url: '/api/system/audits',
        capability: 'admin',
        component: 'api:audits',
        handler: (c) => {
          const q = c.query
          const { page, size } = parsePagination(q)
          return audit.list({
            page,
            size,
            action: typeof q.action === 'string' ? q.action : undefined,
            actor: typeof q.actor === 'string' ? q.actor : undefined,
          })
        },
      }),
    )
  },
}

export default adminPlugin
