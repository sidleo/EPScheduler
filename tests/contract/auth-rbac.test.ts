/**
 * 认证 / CSRF / RBAC 黑盒契约（docs/api-contract.md「Auth and roles」「System and users」）。
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { makeDraft, singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createJob, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { TEST_ADMIN, waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()

describe('认证与会话', () => {
  it('GET /api/health 无需登录，返回 {status:"ok", version, uptimeSeconds}', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const res = await anon.get('/api/health')
    expect(res.status, describeResponse(res)).toBe(200)
    expect(res.body.status).toBe('ok')
    expect(typeof res.body.version).toBe('string')
    expect(res.body.version.length).toBeGreaterThan(0)
    expect(typeof res.body.uptimeSeconds).toBe('number')
    expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(0)
  })

  it('未认证访问受保护接口返回 401 且错误体符合统一形状', async () => {
    const anon = new ApiClient(ctx.baseUrl)
    const res = await anon.get('/api/jobs')
    expect(res.status, describeResponse(res)).toBe(401)
    expect(errorShapeOk(res.body), `错误体形状不符：${res.text}`).toBe(true)
    const me = await anon.get('/api/auth/me')
    expect(me.status, describeResponse(me)).toBe(401)
  })

  // 注意：登录失败按用户名/IP 节流（5 次/5 分钟）。本文件全程只做 2 次失败登录，
  // 其余失败登录断言放在用户管理用例中（合计 4 次 < 阈值），避免测试自身触发 429。
  it('错误密码 401 且不建立会话；未知用户与错误密码响应一致（不泄露用户是否存在）', async () => {
    const wrongClient = new ApiClient(ctx.baseUrl)
    const wrong = await wrongClient.login(TEST_ADMIN.username, 'definitely-wrong-password')
    expect(wrong.status, describeResponse(wrong)).toBe(401)
    expect(errorShapeOk(wrong.body), `错误体形状不符：${wrong.text}`).toBe(true)
    const me = await wrongClient.get('/api/auth/me')
    expect(me.status, `失败登录后 /me 应为 401：${describeResponse(me)}`).toBe(401)

    const unknown = await new ApiClient(ctx.baseUrl).login('no-such-user-zzz', 'definitely-wrong-password')
    expect(unknown.status, describeResponse(unknown)).toBe(401)
    expect(unknown.body?.error?.code).toBe(wrong.body?.error?.code)
    expect(unknown.body?.error?.message).toBe(wrong.body?.error?.message)
  })

  it('登录响应包含 user/csrfToken/accessToken，并设置 HttpOnly eps_session 与可读 eps_csrf', async () => {
    const c = new ApiClient(ctx.baseUrl)
    const res = await c.login(TEST_ADMIN.username, TEST_ADMIN.password, 'cookie')
    expect(res.status, describeResponse(res)).toBe(200)
    const body = res.body
    expect(body.user).toMatchObject({
      username: TEST_ADMIN.username,
      role: 'admin',
      active: true,
    })
    expect(['number', 'string']).toContain(typeof body.user.id)
    expect(typeof body.user.displayName).toBe('string')
    expect(typeof body.csrfToken).toBe('string')
    expect(body.csrfToken.length).toBeGreaterThan(0)
    expect(typeof body.accessToken).toBe('string')
    expect(body.accessToken.length).toBeGreaterThan(0)

    const setCookies: string[] = (res.headers as any).getSetCookie?.() ?? []
    const sessionCookie = setCookies.find((s) => s.startsWith('eps_session='))
    const csrfCookie = setCookies.find((s) => s.startsWith('eps_csrf='))
    expect(sessionCookie, `Set-Cookie 缺少 eps_session：${JSON.stringify(setCookies)}`).toBeTruthy()
    expect(sessionCookie!.toLowerCase()).toContain('httponly')
    expect(sessionCookie!.toLowerCase()).toContain('samesite=lax')
    expect(sessionCookie!.toLowerCase()).toContain('path=/')
    expect(csrfCookie, `Set-Cookie 缺少 eps_csrf：${JSON.stringify(setCookies)}`).toBeTruthy()
    expect(csrfCookie!.toLowerCase()).not.toContain('httponly')
    // 登录后的会话：cookie 客户端 me 返回 {user, csrfToken}
    const me = await c.get('/api/auth/me')
    expect(me.status, describeResponse(me)).toBe(200)
    expect(me.body.user).toMatchObject({ username: TEST_ADMIN.username, role: 'admin' })
    expect(me.body.csrfToken).toBe(body.csrfToken)
  })

  it('Bearer accessToken 可访问 /api/auth/me 与 /api/jobs', async () => {
    const c = new ApiClient(ctx.baseUrl)
    const login = await c.login(TEST_ADMIN.username, TEST_ADMIN.password, 'bearer')
    expect(login.status, describeResponse(login)).toBe(200)
    const bearer = c.withBearer()
    const me = await bearer.get('/api/auth/me')
    expect(me.status, describeResponse(me)).toBe(200)
    expect(me.body.user.username).toBe(TEST_ADMIN.username)
    const jobs = await bearer.get('/api/jobs')
    expect(jobs.status, describeResponse(jobs)).toBe(200)
    expect(Array.isArray(jobs.body.items)).toBe(true)
  })

  it('Cookie 写入缺少或错误 x-csrf-token 返回 403；正确 token 成功；Bearer 写入无需 CSRF', async () => {
    const admin = adminOf(ctx)
    const noCsrf = await admin.post('/api/jobs', { code: uniqueCode('csrf-none'), name: 'no csrf' }, { csrf: false })
    expect(noCsrf.status, `缺 CSRF 应为 403：${describeResponse(noCsrf)}`).toBe(403)
    expect(errorShapeOk(noCsrf.body), `403 错误体形状不符：${noCsrf.text}`).toBe(true)

    const badCsrf = await admin.post(
      '/api/jobs',
      { code: uniqueCode('csrf-bad'), name: 'bad csrf' },
      { csrf: 'not-the-right-token' },
    )
    expect(badCsrf.status, `错误 CSRF 应为 403：${describeResponse(badCsrf)}`).toBe(403)

    const ok = await admin.post('/api/jobs', { code: uniqueCode('csrf-ok'), name: 'ok csrf' })
    expect(ok.status, `正确 CSRF 应成功：${describeResponse(ok)}`).toBe(201)

    const bearer = new ApiClient(ctx.baseUrl)
    await bearer.loginAdmin('bearer')
    const code = uniqueCode('csrf-bearer')
    const bearerCreate = await bearer.post('/api/jobs', { code, name: 'bearer create' })
    expect(bearerCreate.status, `Bearer 写入无需 CSRF：${describeResponse(bearerCreate)}`).toBe(201)
  })

  it('POST /api/auth/logout 清除会话：之后 /api/auth/me 返回 401', async () => {
    const c = new ApiClient(ctx.baseUrl)
    await c.loginAdmin('cookie')
    expect((await c.get('/api/auth/me')).status).toBe(200)
    const out = await c.post('/api/auth/logout')
    expect([200, 204], `logout 响应：${describeResponse(out)}`).toContain(out.status)
    const me = await c.get('/api/auth/me')
    expect(me.status, `注销后 /me 应为 401：${describeResponse(me)}`).toBe(401)
  })

  it('登录用户可修改自己的密码：需原密码与 CSRF；保留当前会话、撤销其他会话并审计', async () => {
    const admin = adminOf(ctx)
    const username = `u-selfpw-${Date.now().toString(36)}`
    const oldPassword = 'OldPass-2026!'
    const newPassword = 'NewPass-2026!'
    const created = await admin.post('/api/users', {
      username,
      displayName: '自助改密用户',
      password: oldPassword,
      role: 'viewer',
    })
    expect(created.status, describeResponse(created)).toBe(201)
    const userId = created.body.id
    const cookieClient = new ApiClient(ctx.baseUrl)
    expect((await cookieClient.login(username, oldPassword, 'cookie')).status).toBe(200)
    const bearerClient = new ApiClient(ctx.baseUrl)
    expect((await bearerClient.login(username, oldPassword, 'bearer')).status).toBe(200)

    const anon = new ApiClient(ctx.baseUrl)
    const anonymous = await anon.post('/api/auth/change-password', { currentPassword: oldPassword, newPassword })
    expect(anonymous.status, `匿名改密应 401：${describeResponse(anonymous)}`).toBe(401)
    expect(errorShapeOk(anonymous.body)).toBe(true)
    const noCsrf = await cookieClient.post(
      '/api/auth/change-password',
      { currentPassword: oldPassword, newPassword },
      { csrf: false },
    )
    expect(noCsrf.status, `缺 CSRF 应 403：${describeResponse(noCsrf)}`).toBe(403)
    expect(noCsrf.body?.error?.code).toBe('csrf_failed')
    const wrongCurrent = await cookieClient.post('/api/auth/change-password', {
      currentPassword: 'WrongPass-2026!',
      newPassword,
    })
    expect(wrongCurrent.status, `原密码错误应 400：${describeResponse(wrongCurrent)}`).toBe(400)
    expect(wrongCurrent.body?.error?.code).toBe('invalid_current_password')
    const tooShort = await cookieClient.post('/api/auth/change-password', {
      currentPassword: oldPassword,
      newPassword: '12345',
    })
    expect(tooShort.status, `新密码 5 位应 400：${describeResponse(tooShort)}`).toBe(400)
    expect(tooShort.body?.error?.code).toBe('invalid_request')
    expect((await cookieClient.get('/api/auth/me')).status).toBe(200)
    expect((await bearerClient.get('/api/auth/me')).status).toBe(200)

    const changed = await cookieClient.post('/api/auth/change-password', {
      currentPassword: oldPassword,
      newPassword,
    })
    expect(changed.status, describeResponse(changed)).toBe(200)
    expect(changed.body).toEqual({ ok: true })
    expect((await cookieClient.get('/api/auth/me')).status, '当前会话应保留').toBe(200)
    expect((await bearerClient.get('/api/auth/me')).status, '其他会话应失效').toBe(401)
    const oldLogin = await new ApiClient(ctx.baseUrl).login(username, oldPassword, 'cookie')
    expect(oldLogin.status, `旧密码应失效：${describeResponse(oldLogin)}`).toBe(401)
    const newLogin = await new ApiClient(ctx.baseUrl).login(username, newPassword, 'cookie')
    expect(newLogin.status, `新密码应可登录：${describeResponse(newLogin)}`).toBe(200)

    const audits = await admin.get('/api/system/audits?page=1&size=100')
    expect(audits.status, describeResponse(audits)).toBe(200)
    const row = audits.body.items.find(
      (item: any) => item.action === 'auth.password.change' && item.target === username,
    )
    expect(row, '应有 auth.password.change 审计').toBeTruthy()
    expect(row.actor).toBe(username)
    expect(row.details).toEqual({ username })
    expect(JSON.stringify(audits.body)).not.toContain(oldPassword)
    expect(JSON.stringify(audits.body)).not.toContain(newPassword)
    expect((await admin.delete(`/api/users/${userId}`)).status).toBe(204)
  })
})

describe('RBAC 能力矩阵', () => {
  it('admin 可管理用户：创建/改密/停用/删除；停用后不能登录、既有会话失效', async () => {
    const admin = adminOf(ctx)
    const username = `u-manage-${Date.now().toString(36)}`
    const password = 'Manage-Pass-2026!'
    const created = await admin.post('/api/users', {
      username,
      displayName: '被管理用户',
      password,
      role: 'viewer',
    })
    expect(created.status, describeResponse(created)).toBe(201)
    const user = created.body
    expect(user).toMatchObject({ username, displayName: '被管理用户', role: 'viewer', active: true })
    expect(['number', 'string']).toContain(typeof user.id)

    const list = await admin.get('/api/users')
    expect(list.status, describeResponse(list)).toBe(200)
    expect(Array.isArray(list.body.items)).toBe(true)
    expect(list.body.items.some((u: any) => u.username === username)).toBe(true)

    // 改密码：新密码可登录，旧密码失效
    const patchPw = await admin.patch(`/api/users/${user.id}`, { password: 'New-Pass-2026!' })
    expect(patchPw.status, describeResponse(patchPw)).toBe(200)
    const oldLogin = await new ApiClient(ctx.baseUrl).login(username, password, 'cookie')
    expect(oldLogin.status, `旧密码应失效：${describeResponse(oldLogin)}`).toBe(401)
    const newClient = new ApiClient(ctx.baseUrl)
    expect((await newClient.login(username, 'New-Pass-2026!', 'cookie')).status).toBe(200)

    // 停用：既有会话失效 & 重新登录被拒
    const patchActive = await admin.patch(`/api/users/${user.id}`, { active: false })
    expect(patchActive.status, describeResponse(patchActive)).toBe(200)
    expect(patchActive.body.active).toBe(false)
    const meAfter = await newClient.get('/api/auth/me')
    expect([401, 403], `停用后既有会话应失效：${describeResponse(meAfter)}`).toContain(meAfter.status)
    const relogin = await new ApiClient(ctx.baseUrl).login(username, 'New-Pass-2026!', 'cookie')
    expect([401, 403], `停用后登录应被拒：${describeResponse(relogin)}`).toContain(relogin.status)

    // 删除
    const del = await admin.delete(`/api/users/${user.id}`)
    expect(del.status, describeResponse(del)).toBe(204)
    const delUser = await admin.delete(`/api/users/${user.id}`)
    expect(delUser.status, `删除不存在用户应 404：${describeResponse(delUser)}`).toBe(404)
  })

  it('最后一个管理员不能被停用/删除；用户不能删除自己的账号', async () => {
    const admin = adminOf(ctx)
    const me = (await admin.get('/api/auth/me')).body.user
    expect(typeof me.id).toBe('number')

    const disableSelf = await admin.patch(`/api/users/${me.id}`, { active: false })
    expect([400, 403, 409], `停用最后一个管理员应被拒：${describeResponse(disableSelf)}`).toContain(disableSelf.status)
    const stillActive = await admin.get('/api/auth/me')
    expect(stillActive.status).toBe(200)
    expect(stillActive.body.user.active).toBe(true)

    const deleteSelf = await admin.delete(`/api/users/${me.id}`)
    expect([400, 403, 409], `删除自己账号应被拒：${describeResponse(deleteSelf)}`).toContain(deleteSelf.status)
    const stillThere = await admin.get('/api/auth/me')
    expect(stillThere.status).toBe(200)
  })

  it('viewer 只读：可读作业列表，不能创建/编辑/运行/启停/删除', async () => {
    const admin = adminOf(ctx)
    const viewer = await createAccount(admin, 'viewer')
    const code = uniqueCode('rbac-viewer')
    await createPublishedJob(admin, code, singleNoopDraft(), 'viewer 目标作业')

    const hiddenList = await viewer.client.get('/api/jobs')
    expect(hiddenList.status).toBe(200)
    expect(hiddenList.body.items.map((j: any) => j.code)).not.toContain(code)
    expect((await viewer.client.get(`/api/jobs/${code}`)).status).toBe(404)
    const grant = await admin.put(`/api/jobs/${code}/access`, { authorizedUserIds: [viewer.id] })
    expect(grant.status, `管理员授权 viewer：${describeResponse(grant)}`).toBe(200)

    expect((await viewer.client.get('/api/jobs')).status).toBe(200)
    expect((await viewer.client.get('/api/jobs')).body.items.map((j: any) => j.code)).toContain(code)
    expect((await viewer.client.get(`/api/jobs/${code}`)).status).toBe(200)

    const create = await viewer.client.post('/api/jobs', { code: uniqueCode('v'), name: 'viewer create' })
    expect(create.status, `viewer 创建作业应 403：${describeResponse(create)}`).toBe(403)

    const put = await viewer.client.put(`/api/jobs/${code}`, makeDraft())
    expect(put.status, `viewer 编辑应 403：${describeResponse(put)}`).toBe(403)

    const publish = await viewer.client.post(`/api/jobs/${code}/publish`, {})
    expect(publish.status, `viewer 发布应 403：${describeResponse(publish)}`).toBe(403)

    const run = await viewer.client.post(`/api/jobs/${code}/runs`, { mode: 'test' })
    expect(run.status, `viewer 运行应 403：${describeResponse(run)}`).toBe(403)

    const enable = await viewer.client.post(`/api/jobs/${code}/enable`, {})
    expect(enable.status, `viewer 启用应 403：${describeResponse(enable)}`).toBe(403)

    const del = await viewer.client.delete(`/api/jobs/${code}`)
    expect(del.status, `viewer 删除应 403：${describeResponse(del)}`).toBe(403)

    const exp = await viewer.client.get(`/api/jobs/${code}/export`)
    expect(exp.status, `viewer 导出应 403：${describeResponse(exp)}`).toBe(403)
    const wh = await viewer.client.get(`/api/jobs/${code}/webhook-token`)
    expect(wh.status, `viewer 读取 webhook 配置状态应 403：${describeResponse(wh)}`).toBe(403)

    const users = await viewer.client.get('/api/users')
    expect(users.status, `viewer 读用户列表应 403：${describeResponse(users)}`).toBe(403)
    const audits = await viewer.client.get('/api/system/audits')
    expect(audits.status, `viewer 读审计应 403：${describeResponse(audits)}`).toBe(403)
  })

  it('operator 可运行/停止，不能创建/编辑/发布/启停/管理用户与插件', async () => {
    const admin = adminOf(ctx)
    const operator = await createAccount(admin, 'operator')
    const code = uniqueCode('rbac-op')
    const draft = singleNoopDraft(
      { concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: -1 } },
      { sleep_seconds: 2 },
    )
    await createPublishedJob(admin, code, draft, 'operator 目标作业')

    const hiddenList = await operator.client.get('/api/jobs')
    expect(hiddenList.status).toBe(200)
    expect(hiddenList.body.items.map((j: any) => j.code)).not.toContain(code)
    expect((await operator.client.get(`/api/jobs/${code}`)).status).toBe(404)
    expect((await operator.client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })).status).toBe(404)
    const grant = await admin.put(`/api/jobs/${code}/access`, { authorizedUserIds: [operator.id] })
    expect(grant.status, `管理员授权 operator：${describeResponse(grant)}`).toBe(200)

    expect((await operator.client.get('/api/jobs')).status).toBe(200)
    expect((await operator.client.get('/api/jobs')).body.items.map((j: any) => j.code)).toContain(code)

    // 运行（test 模式 noop 纯节点会真实执行 sleep_seconds）
    const run = await operator.client.post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(run.status, `operator 运行应 201：${describeResponse(run)}`).toBe(201)
    const runSeq = run.body.runSeq
    // 停止（运行中）
    await waitFor(async () => {
      const cur = await operator.client.get(`/api/runs/${code}/${runSeq}`)
      return cur.status === 200 && (cur.body.status === 'running' || cur.body.status === 'success') ? cur.body : undefined
    }, { timeoutMs: 5000, label: 'run 进入 running' })
    const stop = await operator.client.post(`/api/runs/${code}/${runSeq}/stop`, {})
    expect(stop.status, `operator 停止应 200：${describeResponse(stop)}`).toBe(200)
    const terminal = await waitFor(async () => {
      const cur = await admin.get(`/api/runs/${code}/${runSeq}`)
      return cur.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(cur.body.status)
        ? cur.body
        : undefined
    }, { timeoutMs: 8000, label: 'run 终止' })
    expect(['cancelled', 'success'], `停止后的终态：${terminal.status}`).toContain(terminal.status)

    // operator 可导出作业、读取 webhook 配置状态（不可读明文）
    const opExport = await operator.client.get(`/api/jobs/${code}/export`)
    expect(opExport.status, `operator 导出应 200：${describeResponse(opExport)}`).toBe(200)
    expect(opExport.body.format).toBe('yaml')
    const rotate = await admin.post(`/api/jobs/${code}/webhook-token/rotate`, {})
    expect(rotate.status, describeResponse(rotate)).toBe(200)
    const opWh = await operator.client.get(`/api/jobs/${code}/webhook-token`)
    expect(opWh.status, `operator 读取 webhook 配置状态应 200：${describeResponse(opWh)}`).toBe(200)
    expect(opWh.body.configured).toBe(true)
    expect(opWh.body.webhookToken, 'GET webhook-token 不应返回明文').toBeUndefined()

    const create = await operator.client.post('/api/jobs', { code: uniqueCode('op'), name: 'operator create' })
    expect(create.status, `operator 创建作业应 403：${describeResponse(create)}`).toBe(403)
    const put = await operator.client.put(`/api/jobs/${code}`, makeDraft())
    expect(put.status, `operator 编辑应 403：${describeResponse(put)}`).toBe(403)
    const publish = await operator.client.post(`/api/jobs/${code}/publish`, {})
    expect(publish.status, `operator 发布应 403：${describeResponse(publish)}`).toBe(403)
    const enable = await operator.client.post(`/api/jobs/${code}/enable`, {})
    expect(enable.status, `operator 启用应 403：${describeResponse(enable)}`).toBe(403)
    const del = await operator.client.delete(`/api/jobs/${code}`)
    expect(del.status, `operator 删除应 403：${describeResponse(del)}`).toBe(403)
    expect((await operator.client.get('/api/users')).status).toBe(403)
    expect((await operator.client.get('/api/system/audits')).status).toBe(403)
    const resolve = await operator.client.post('/api/plugins/resolve', { url: 'https://github.com/example/plugin' })
    expect(resolve.status, `operator 解析插件应 403：${describeResponse(resolve)}`).toBe(403)
  })

  it('editor 可创建/编辑/校验/发布，不能管理用户、审计与插件', async () => {
    const admin = adminOf(ctx)
    const editor = await createAccount(admin, 'editor')
    const code = uniqueCode('rbac-editor')
    const created = await editor.client.post('/api/jobs', { code, name: 'editor 作业' })
    expect(created.status, `editor 创建应 201：${describeResponse(created)}`).toBe(201)
    const put = await editor.client.put(`/api/jobs/${code}`, singleNoopDraft())
    expect(put.status, `editor 编辑应 200：${describeResponse(put)}`).toBe(200)
    const validate = await editor.client.post(`/api/jobs/${code}/validate`, {})
    expect(validate.status, `editor 校验应 200：${describeResponse(validate)}`).toBe(200)
    expect(validate.body.ok).toBe(true)
    const publish = await editor.client.post(`/api/jobs/${code}/publish`, { message: 'editor publish' })
    expect(publish.status, `editor 发布应 200：${describeResponse(publish)}`).toBe(200)
    expect(publish.body.revNo).toBe(1)

    // editor 可启停与删除作业
    const en = await editor.client.post(`/api/jobs/${code}/enable`, {})
    expect(en.status, `editor 启用应 200：${describeResponse(en)}`).toBe(200)
    expect(en.body.enabled).toBe(true)
    const dis = await editor.client.post(`/api/jobs/${code}/disable`, {})
    expect(dis.status, `editor 禁用应 200：${describeResponse(dis)}`).toBe(200)
    const del = await editor.client.delete(`/api/jobs/${code}`)
    expect(del.status, `editor 删除作业应 204：${describeResponse(del)}`).toBe(204)

    expect((await editor.client.get('/api/users')).status).toBe(403)
    expect((await editor.client.post('/api/users', {
      username: 'x-editor-made', displayName: 'x', password: 'Pass-2026!', role: 'viewer',
    })).status).toBe(403)
    expect((await editor.client.get('/api/system/audits')).status).toBe(403)
    const resolve = await editor.client.post('/api/plugins/resolve', { url: 'https://github.com/example/plugin' })
    expect(resolve.status, `editor 解析插件应 403：${describeResponse(resolve)}`).toBe(403)
  })
})
