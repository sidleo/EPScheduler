/**
 * 创建指定角色账号并登录（供 RBAC 测试复用）。
 */
import { expect } from 'vitest'
import { ApiClient, describeResponse } from './client.ts'

let counter = 0

export interface TestAccount {
  id: number | string
  username: string
  password: string
  role: 'admin' | 'editor' | 'operator' | 'viewer'
  client: ApiClient
}

export async function createAccount(
  admin: ApiClient,
  role: 'admin' | 'editor' | 'operator' | 'viewer',
  mode: 'cookie' | 'bearer' = 'cookie',
): Promise<TestAccount> {
  counter += 1
  const username = `u-${role}-${Date.now().toString(36)}-${counter}`
  const password = `User-Pass-${role}-2026!`
  const res = await admin.post('/api/users', {
    username,
    displayName: `测试 ${role} ${counter}`,
    password,
    role,
  })
  expect(res.status, `管理员创建 ${role} 用户失败：${describeResponse(res)}`).toBe(201)
  const user = res.body
  expect(user.username).toBe(username)
  expect(user.role).toBe(role)
  expect(user.active).toBe(true)
  const client = new ApiClient(admin.baseUrl)
  const login = await client.login(username, password, mode)
  expect(login.status, `${role} 登录失败：${describeResponse(login)}`).toBe(200)
  return { id: user.id, username, password, role, client }
}
