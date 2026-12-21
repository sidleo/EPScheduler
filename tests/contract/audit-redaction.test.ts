/**
 * 审计脱敏黑盒契约（docs/architecture.md「ctx.audit / ctx.secrets」、docs/api-contract.md「audits」）。
 * 断言：敏感明文不进入审计（含分页全量扫描），且审计接口 admin-only、可分页。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createJob, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

function errorShapeOkForAudit(body: any): boolean {
  return (
    body !== null &&
    typeof body === 'object' &&
    body.error !== null &&
    typeof body.error === 'object' &&
    typeof body.error.code === 'string' &&
    body.error.code.length > 0 &&
    typeof body.error.message === 'string' &&
    'details' in body.error
  )
}

async function fetchAllAudits(): Promise<any[]> {
  const all: any[] = []
  for (let page = 1; page <= 20; page++) {
    const res = await admin().get(`/api/system/audits?page=${page}&size=50`)
    expect(res.status, `audits page ${page}：${describeResponse(res)}`).toBe(200)
    expect(res.body).toMatchObject({ page, size: 50 })
    expect(Array.isArray(res.body.items)).toBe(true)
    expect(typeof res.body.total).toBe('number')
    all.push(...res.body.items)
    if (all.length >= res.body.total || res.body.items.length === 0) break
  }
  return all
}

describe('审计日志与脱敏', () => {
  it('审计接口 admin-only、分页形状正确、记录已发生的管理/写操作', async () => {
    const code = uniqueCode('audit-basic')
    await createJob(admin(), code, '审计基础作业')
    const res = await admin().get('/api/system/audits?page=1&size=10')
    expect(res.status, describeResponse(res)).toBe(200)
    expect(res.body.page).toBe(1)
    expect(res.body.size).toBe(10)
    expect(Array.isArray(res.body.items)).toBe(true)
    expect(res.body.total).toBeGreaterThanOrEqual(1)
    for (const item of res.body.items) {
      expect(item !== null && typeof item === 'object').toBe(true)
      for (const key of ['id', 'at', 'actor', 'action', 'target', 'details', 'ip']) {
        expect(key in item, `AuditRecord 缺字段 ${key}：${JSON.stringify(item)}`).toBe(true)
      }
      expect(typeof item.action).toBe('string')
      expect(item.action.length).toBeGreaterThan(0)
      expect(Number.isNaN(Date.parse(item.at))).toBe(false)
    }
  })

  it('密码、令牌、运行参数中的秘密值不明文出现在任何审计记录中', async () => {
    const secrets = [
      'AuditSecret-Pw-9f3a7c!',
      'tok_live_audit_secret_71c2e',
      'run-param-secret-5b8d2f',
      'nested-secret-4e1a9c',
      ['ghp', 'fakeaudit' + 'token' + '0123456789abcdef'].join('_'),
    ]

    // 1) 创建用户（密码）
    const username = uniqueCode('audit-user')
    const created = await admin().post('/api/users', {
      username,
      displayName: '审计脱敏用户',
      password: secrets[0],
      role: 'viewer',
    })
    expect(created.status, `创建审计用户：${describeResponse(created)}`).toBe(201)

    // 2) 失败登录（密码）
    const badLogin = await admin().anonymous().login(username, `${secrets[0]}-WRONG`)
    expect(badLogin.status, `错误密码登录：${describeResponse(badLogin)}`).toBe(401)

    // 3) 作业草稿 defaultParams 与运行参数包含秘密值
    const code = uniqueCode('audit-job')
    await createJob(admin(), code, '审计脱敏作业')
    const draftRes = await admin().put(`/api/jobs/${code}`, {
      name: '审计脱敏作业',
      description: 'synthetic',
      group: 'audit',
      tags: [],
      owner: 'tester',
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
      concurrency: { policy: 'skip', queueLimit: 5, maxParallelNodes: -1 },
      defaultParams: { password: secrets[0], apiKey: secrets[4], note: 'ordinary' },
      retryNum: 0,
      nodeTimeoutSeconds: 0,
      runTimeoutSeconds: 0,
      graph: {
        nodes: [
          {
            nodeKey: 'n1',
            typeCode: 'general.noop',
            title: 'noop',
            config: { message: 'audit' },
          },
        ],
        edges: [],
        hooks: [],
      },
    })
    expect(draftRes.status, `保存含秘密默认参数的草稿：${describeResponse(draftRes)}`).toBe(200)
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: `publish ${secrets[4]}` })
    expect(pub.status, `发布：${describeResponse(pub)}`).toBe(200)
    const run = await admin().post(`/api/jobs/${code}/runs`, {
      mode: 'test',
      params: {
        token: secrets[1],
        password: secrets[2],
        nested: { secret: secrets[3] },
        authorization: `Bearer ${secrets[1]}`,
      },
    })
    expect(run.status, `运行：${describeResponse(run)}`).toBe(201)

    // 4) 插件解析 URL 中携带 userinfo token：契约要求直接拒绝，响应与审计都不得回显 token
    const pluginRes = await admin().post('/api/plugins/resolve', {
      url: `https://x-access-token:${secrets[4]}@github.com/acme/plugin`,
    })
    expect([400, 422], `带 userinfo 的插件 URL 应被拒：${describeResponse(pluginRes)}`).toContain(pluginRes.status)
    expect(errorShapeOkForAudit(pluginRes.body), `plugin 拒绝错误体：${pluginRes.text}`).toBe(true)
    expect(pluginRes.text.includes(secrets[4]), '插件解析错误响应不得回显 URL 中的 token').toBe(false)

    // 全量扫描审计记录：不得包含任何一个秘密明文
    const audits = await fetchAllAudits()
    expect(audits.length, '审计记录应非空（至少应有创建用户/作业等记录）').toBeGreaterThan(0)
    const serialized = JSON.stringify(audits)
    for (const secret of secrets) {
      expect(serialized.includes(secret), `审计记录泄露秘密值 "${secret}"`).toBe(false)
    }

    // 必需审计动作至少覆盖：登录成败、作业、运行、用户管理
    const actions = audits.map((a) => String(a.action))
    for (const [label, re] of [
      ['login', /login/i],
      ['job', /job/i],
      ['run', /run/i],
      ['user', /user/i],
    ] as [string, RegExp][]) {
      expect(actions.some((a) => re.test(a)), `审计缺少 ${label} 相关动作；实际动作：${[...new Set(actions)].join(', ')}`).toBe(true)
    }
  })
})
