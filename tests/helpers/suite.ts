/**
 * 每个测试文件一个隔离实例 + 管理员客户端的便捷封装。
 */
import { afterAll, beforeAll, expect } from 'vitest'
import { ApiClient, describeResponse } from './client.ts'
import { startInstance, type InstanceOptions, type ServerInstance } from './harness.ts'

export interface TestContext {
  server: ServerInstance | null
  admin: ApiClient | null
  baseUrl: string
}

export function useIsolatedServer(options: InstanceOptions = {}): TestContext {
  const ctx: TestContext = { server: null, admin: null, baseUrl: '' }

  beforeAll(async () => {
    const server = await startInstance(options)
    ctx.server = server
    ctx.baseUrl = server.baseUrl
    const admin = new ApiClient(server.baseUrl)
    await admin.loginAdmin('cookie')
    ctx.admin = admin
  }, 45_000)

  afterAll(async () => {
    if (ctx.server) {
      await ctx.server.stop()
      ctx.server.cleanup()
    }
  }, 20_000)

  return ctx
}

export function adminOf(ctx: TestContext): ApiClient {
  if (!ctx.admin) throw new Error('测试实例尚未就绪（beforeAll 未完成）')
  return ctx.admin
}

export function serverOf(ctx: TestContext): ServerInstance {
  if (!ctx.server) throw new Error('测试实例尚未就绪（beforeAll 未完成）')
  return ctx.server
}

/** 创建作业并保存 draft。 */
export async function createJob(
  client: ApiClient,
  code: string,
  name = `作业 ${code}`,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const res = await client.post('/api/jobs', { code, name, ...extra })
  expect(res.status, `创建作业 ${code} 失败：${describeResponse(res)}`).toBe(201)
  return res.body
}

/** 创建 → PUT draft → publish，返回 {job, revision, detail}。 */
export async function createPublishedJob(
  client: ApiClient,
  code: string,
  draft: any,
  name = `作业 ${code}`,
): Promise<{ draft: any; revision: any; detail: any }> {
  await createJob(client, code, name)
  const put = await client.put(`/api/jobs/${code}`, draft)
  expect(put.status, `保存 draft ${code} 失败：${describeResponse(put)}`).toBe(200)
  const pub = await client.post(`/api/jobs/${code}/publish`, { message: 'test fixture' })
  expect(pub.status, `发布 ${code} 失败：${describeResponse(pub)}`).toBe(200)
  const detail = await client.get(`/api/jobs/${code}`)
  expect(detail.status, `读取作业 ${code} 失败：${describeResponse(detail)}`).toBe(200)
  return { draft, revision: pub.body, detail: detail.body }
}
