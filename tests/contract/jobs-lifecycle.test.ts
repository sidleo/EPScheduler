/**
 * 作业与修订生命周期黑盒契约（docs/api-contract.md「Jobs and revisions」）。
 */
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk } from '../helpers/client.ts'
import { makeDraft, noopNode, singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createJob, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()

function admin() {
  return adminOf(ctx)
}

function fullDraft(overrides: Partial<JobDraft> = {}): JobDraft {
  return makeDraft({
    name: '完整字段作业',
    description: '包含全部可选字段的合成夹具',
    group: 'fixture-group',
    tags: ['alpha', 'beta'],
    defaultParams: { sdate: '2026-01-01', nested: { flag: true } },
    retryNum: 1,
    nodeTimeoutSeconds: 30,
    runTimeoutSeconds: 120,
    graph: {
      nodes: [
        {
          nodeKey: 'n1',
          typeCode: 'general.noop',
          title: '入口',
          config: { message: 'hi' },
          retryOverride: null,
          retryIntervalSeconds: null,
          timeoutOverride: null,
          pos: { x: 120, y: 80 },
        },
        {
          nodeKey: 'n2',
          typeCode: 'general.noop',
          title: '下游',
          config: { message: 'bye' },
          retryOverride: 2,
          retryIntervalSeconds: 0,
          timeoutOverride: 10,
          resource: { warehouse: 'account-a', region: 'east' },
          pos: { x: 360, y: 80 },
        },
      ],
      edges: [{ fromNodeKey: 'n1', toNodeKey: 'n2', condition: null }],
      hooks: [],
    },
    ...overrides,
  })
}

async function getDetail(code: string): Promise<any> {
  const res = await admin().get(`/api/jobs/${code}`)
  expect(res.status, `GET /api/jobs/${code}：${describeResponse(res)}`).toBe(200)
  return res.body
}

describe('作业创建与查询', () => {
  it('POST /api/jobs 新作业默认：禁用、manual 调度、空图、无修订', async () => {
    const code = uniqueCode('new-job')
    const res = await admin().post('/api/jobs', { code, name: '新作业', description: '描述文本', group: 'g1' })
    expect(res.status, describeResponse(res)).toBe(201)
    const job = res.body
    expect(job.code).toBe(code)
    expect(job.name).toBe('新作业')
    expect(job.description).toBe('描述文本')
    expect(job.group).toBe('g1')
    expect(job.enabled).toBe(false)
    expect(job.schedule).toMatchObject({ kind: 'manual', timezone: 'Asia/Shanghai' })
    // 新作业默认值（core-dev 冻结的接口约定）
    expect(job.draft.concurrency).toEqual({ policy: 'allow', queueLimit: 0, maxParallelNodes: 4 })
    expect(job.draft.retryNum).toBe(0)
    expect(job.draft.nodeTimeoutSeconds).toBe(300)
    expect(job.draft.runTimeoutSeconds).toBe(3600)
    expect(job.owner).toBe('admin')
    expect(job.ownerUserId).toBeTypeOf('number')
    expect('owner' in job.draft).toBe(false)
    expect(job.draft).toMatchObject({ name: '新作业', description: '描述文本', group: 'g1' })
    expect(job.draft.graph).toEqual({ nodes: [], edges: [], hooks: [] })
    expect(job.draft.schedule.kind).toBe('manual')
    expect(job.revisionNo).toBeNull()
    expect(job.revisionDirty).toBeTypeOf('boolean')
    expect(job.nextRunAt).toBeNull()
    expect(job.lastRun).toBeNull()
    expect(job.revision).toBeNull()
    // 新作业尚未生成 webhook token（rotate 才生成并返回明文一次）；JobDetail 只暴露 webhookConfigured
    expect(job.webhookConfigured, '新作业未 rotate 前 webhookConfigured 应为 false').toBe(false)
    expect(job.webhookToken == null, 'JobDetail 不应含 webhookToken 明文字段').toBe(true)
    expect(typeof job.updatedAt).toBe('string')
    expect(Number.isNaN(Date.parse(job.updatedAt))).toBe(false)

    const detail = await getDetail(code)
    expect(detail.code).toBe(code)
    expect(detail.enabled).toBe(false)
    expect(detail.revisionNo).toBeNull()
    expect(detail.webhookConfigured).toBe(false)
    expect(detail.webhookToken == null, 'GET JobDetail 不应返回 webhook token 明文').toBe(true)
  })

  it('创建：重复 code 409；非法 code 400；缺 name 400；非法 JSON 400；均带统一错误体', async () => {
    const code = uniqueCode('dup-job')
    await createJob(admin(), code)

    const dup = await admin().post('/api/jobs', { code, name: '重复' })
    expect(dup.status, `重复 code：${describeResponse(dup)}`).toBe(409)
    expect(errorShapeOk(dup.body), `409 错误体：${dup.text}`).toBe(true)

    const badCode = await admin().post('/api/jobs', { code: 'Bad Code With Spaces!', name: 'x' })
    expect([400, 422], `非法 code：${describeResponse(badCode)}`).toContain(badCode.status)
    expect(errorShapeOk(badCode.body), `非法 code 错误体：${badCode.text}`).toBe(true)

    const missingName = await admin().post('/api/jobs', { code: uniqueCode('noname') })
    expect([400, 422], `缺 name：${describeResponse(missingName)}`).toContain(missingName.status)

    const badJson = await admin().request('POST', '/api/jobs', { rawBody: '{"code": ', csrf: true })
    expect([400, 422], `非法 JSON：${describeResponse(badJson)}`).toContain(badJson.status)
    expect(errorShapeOk(badJson.body), `非法 JSON 错误体：${badJson.text}`).toBe(true)
  })

  it('GET 不存在的作业返回 404 统一错误体', async () => {
    const res = await admin().get('/api/jobs/definitely-not-exist-xyz')
    expect(res.status, describeResponse(res)).toBe(404)
    expect(errorShapeOk(res.body), `404 错误体：${res.text}`).toBe(true)
  })

  it('GET /api/jobs 支持分页、search、group、enabled 过滤', async () => {
    const token = uniqueCode('listtok')
    const gA = `${token}-ga`
    const gB = `${token}-gb`
    const c1 = `${token}-1`
    const c2 = `${token}-2`
    const c3 = `${token}-3`
    await createJob(admin(), c1, `${token} 草莓`, { group: gA })
    await createJob(admin(), c2, `${token} 苹果`, { group: gA })
    await createJob(admin(), c3, `${token} 香蕉`, { group: gB })

    const all = await admin().get(`/api/jobs?search=${token}&page=1&size=10`)
    expect(all.status, describeResponse(all)).toBe(200)
    expect(all.body).toMatchObject({ total: 3, page: 1, size: 10 })
    expect(all.body.items.map((j: any) => j.code).sort()).toEqual([c1, c2, c3].sort())
    // JobSummary 必备字段
    for (const item of all.body.items) {
      for (const key of [
        'code', 'name', 'description', 'group', 'tags', 'owner', 'ownerUserId', 'enabled', 'schedule',
        'revisionNo', 'revisionDirty', 'nextRunAt', 'lastRun', 'updatedAt',
      ]) {
        expect(key in item, `JobSummary 缺字段 ${key}：${JSON.stringify(item)}`).toBe(true)
      }
    }

    const byName = await admin().get(`/api/jobs?search=${encodeURIComponent(`${token} 苹果`)}`)
    expect(byName.status).toBe(200)
    expect(byName.body.items.map((j: any) => j.code)).toEqual([c2])

    const byGroup = await admin().get(`/api/jobs?search=${token}&group=${encodeURIComponent(gA)}`)
    expect(byGroup.status).toBe(200)
    expect(byGroup.body.items.map((j: any) => j.code).sort()).toEqual([c1, c2].sort())

    const paged = await admin().get(`/api/jobs?search=${token}&page=2&size=2`)
    expect(paged.status).toBe(200)
    expect(paged.body.total).toBe(3)
    expect(paged.body.page).toBe(2)
    expect(paged.body.size).toBe(2)
    expect(paged.body.items).toHaveLength(1)

    const defaults = await admin().get(`/api/jobs?search=${token}`)
    expect(defaults.status, describeResponse(defaults)).toBe(200)
    expect(defaults.body.page).toBe(1)
    expect(defaults.body.size).toBe(20)

    const enabledFalse = await admin().get(`/api/jobs?search=${token}&enabled=false`)
    expect(enabledFalse.status).toBe(200)
    expect(enabledFalse.body.total).toBe(3)
    const enabledTrue = await admin().get(`/api/jobs?search=${token}&enabled=true`)
    expect(enabledTrue.status).toBe(200)
    expect(enabledTrue.body.total).toBe(0)
  })
})

describe('草稿、校验与发布', () => {
  it('PUT 只保存草稿（不产生修订、不启用）；GET 返回同一草稿', async () => {
    const code = uniqueCode('draft')
    await createJob(admin(), code)
    const draft = fullDraft()
    const put = await admin().put(`/api/jobs/${code}`, draft)
    expect(put.status, `PUT draft：${describeResponse(put)}`).toBe(200)
    expect(put.body.draft).toMatchObject(draft)
    expect(put.body.enabled).toBe(false)
    expect(put.body.revisionNo).toBeNull()
    expect(put.body.revisionDirty).toBe(true)

    const detail = await getDetail(code)
    expect(detail.draft).toMatchObject(draft)
    expect(detail.draft.graph.nodes).toHaveLength(2)
    expect(detail.draft.graph.edges).toHaveLength(1)
    expect(detail.revisionNo).toBeNull()
    expect(detail.enabled).toBe(false)

    const revs = await admin().get(`/api/jobs/${code}/revisions`)
    expect(revs.status, describeResponse(revs)).toBe(200)
    expect(revs.body.items).toEqual([])
  })

  it('PUT 不符合 JobDraft 结构返回 400/422', async () => {
    const code = uniqueCode('baddraft')
    await createJob(admin(), code)
    const res = await admin().put(`/api/jobs/${code}`, { name: 123, schedule: { kind: 'nonsense' } })
    expect([400, 422], `非法 draft：${describeResponse(res)}`).toContain(res.status)
    expect(errorShapeOk(res.body), `非法 draft 错误体：${res.text}`).toBe(true)
  })

  it('validate：合法草稿 ok=true；悬空边/环/重复节点/未知节点类型 → ok=false 且 Issue 形状完整', async () => {
    const code = uniqueCode('validate')
    await createJob(admin(), code)
    const valid = singleNoopDraft()
    const putValid = await admin().put(`/api/jobs/${code}`, valid)
    expect(putValid.status, describeResponse(putValid)).toBe(200)

    const ok = await admin().post(`/api/jobs/${code}/validate`, {})
    expect(ok.status, describeResponse(ok)).toBe(200)
    expect(ok.body.ok).toBe(true)
    expect(Array.isArray(ok.body.issues)).toBe(true)
    expect(ok.body.issues.filter((i: any) => i.level === 'error')).toEqual([])

    const invalidCases: { name: string; draft: JobDraft }[] = [
      {
        name: '悬空边',
        draft: makeDraft({
          graph: {
            nodes: [noopNode('a')],
            edges: [{ fromNodeKey: 'a', toNodeKey: 'ghost' }],
            hooks: [],
          },
        }),
      },
      {
        name: '环路',
        draft: makeDraft({
          graph: {
            nodes: [noopNode('a'), noopNode('b')],
            edges: [
              { fromNodeKey: 'a', toNodeKey: 'b' },
              { fromNodeKey: 'b', toNodeKey: 'a' },
            ],
            hooks: [],
          },
        }),
      },
      {
        name: '重复 nodeKey',
        draft: makeDraft({
          graph: { nodes: [noopNode('dup'), noopNode('dup')], edges: [], hooks: [] },
        }),
      },
      {
        name: '未知节点类型',
        draft: makeDraft({
          graph: {
            nodes: [{ nodeKey: 'x', typeCode: 'general.definitely_missing', config: {} }],
            edges: [],
            hooks: [],
          },
        }),
      },
    ]
    for (const c of invalidCases) {
      const res = await admin().post(`/api/jobs/${code}/validate`, c.draft)
      expect(res.status, `${c.name} validate 响应：${describeResponse(res)}`).toBe(200)
      expect(res.body.ok, `${c.name} 应校验失败：${res.text}`).toBe(false)
      const errors = (res.body.issues ?? []).filter((i: any) => i.level === 'error')
      expect(errors.length, `${c.name} 应至少有一条 error issue：${res.text}`).toBeGreaterThan(0)
      for (const issue of errors) {
        expect(typeof issue.code, `Issue.code：${JSON.stringify(issue)}`).toBe('string')
        expect(issue.code.length).toBeGreaterThan(0)
        expect(typeof issue.message, `Issue.message：${JSON.stringify(issue)}`).toBe('string')
        expect(issue.message.length).toBeGreaterThan(0)
        expect(['error', 'warning']).toContain(issue.level)
        if (issue.scope !== undefined) {
          expect(['graph', 'node', 'edge', 'schedule', 'hook']).toContain(issue.scope)
        }
      }
    }

    // 传入草稿校验不应改动已保存的合法草稿
    const stillValid = await admin().post(`/api/jobs/${code}/validate`, {})
    expect(stillValid.body.ok).toBe(true)
    expect((await getDetail(code)).draft).toMatchObject(valid)
  })

  it('保存非法图草稿后，validate 未传 draft 时校验已保存草稿 → ok=false', async () => {
    const code = uniqueCode('saved-invalid')
    await createJob(admin(), code)
    const bad = makeDraft({
      graph: {
        nodes: [noopNode('a')],
        edges: [{ fromNodeKey: 'a', toNodeKey: 'ghost' }],
        hooks: [],
      },
    })
    const put = await admin().put(`/api/jobs/${code}`, bad)
    expect(put.status, `非法图草稿仍应可保存（validate 负责校验）：${describeResponse(put)}`).toBe(200)
    const res = await admin().post(`/api/jobs/${code}/validate`, {})
    expect(res.status, describeResponse(res)).toBe(200)
    expect(res.body.ok).toBe(false)
    expect(res.body.issues.some((i: any) => i.level === 'error')).toBe(true)

    // 非法草稿不可发布，且不产生修订
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'should fail' })
    expect([400, 409, 422], `非法草稿发布应被拒：${describeResponse(pub)}`).toContain(pub.status)
    expect(errorShapeOk(pub.body), `发布失败错误体：${pub.text}`).toBe(true)
    const revs = await admin().get(`/api/jobs/${code}/revisions`)
    expect(revs.body.items).toEqual([])
    expect((await getDetail(code)).revisionNo).toBeNull()
  })

  it('publish 创建不可变修订、清除 dirty；再次发布递增 revNo 且旧修订定义不变', async () => {
    const code = uniqueCode('publish')
    await createJob(admin(), code)
    const d1 = fullDraft({ name: '第一版' })
    await admin().put(`/api/jobs/${code}`, d1)
    const pub1 = await admin().post(`/api/jobs/${code}/publish`, { message: 'first' })
    expect(pub1.status, `publish#1：${describeResponse(pub1)}`).toBe(200)
    const rev1 = pub1.body
    expect(typeof rev1.id).toBe('number')
    expect(rev1.jobCode).toBe(code)
    expect(rev1.revNo).toBe(1)
    expect(rev1.message).toBe('first')
    expect(rev1.definition).toMatchObject(d1)
    expect(rev1.pluginPins).toBeTypeOf('object')
    expect(rev1.pluginPins).not.toBeNull()
    expect(typeof rev1.hostVersion).toBe('string')
    const health = await admin().get('/api/health')
    expect(rev1.hostVersion, 'hostVersion 应等于宿主版本').toBe(health.body.version)
    const pinNames = Object.keys(rev1.pluginPins)
    expect(pinNames.length, `修订应钉住实际使用的 provider（general 节点包）：${JSON.stringify(rev1.pluginPins)}`).toBeGreaterThan(0)
    for (const [provider, pin] of Object.entries(rev1.pluginPins)) {
      expect(pin !== null && typeof pin === 'object', `pluginPins.${provider} 应为 {version, sha256?}：${JSON.stringify(pin)}`).toBe(true)
      expect(typeof (pin as any).version, `pluginPins.${provider}.version`).toBe('string')
      expect((pin as any).version.length).toBeGreaterThan(0)
      if ('sha256' in (pin as any) && (pin as any).sha256 !== undefined) {
        expect((pin as any).sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    }
    expect(typeof rev1.createdAt).toBe('string')
    expect(typeof rev1.createdBy).toBe('string')

    const after1 = await getDetail(code)
    expect(after1.revisionNo).toBe(1)
    expect(after1.revisionDirty).toBe(false)
    expect(after1.revision?.revNo ?? after1.revision?.id).toBe(rev1.revNo)
    expect(after1.revision?.definition).toEqual(rev1.definition)

    // 修改草稿 → dirty，再发布 revNo=2
    const d2 = fullDraft({ name: '第二版', description: '改过' })
    await admin().put(`/api/jobs/${code}`, d2)
    const dirty = await getDetail(code)
    expect(dirty.revisionNo).toBe(1)
    expect(dirty.revisionDirty).toBe(true)
    const pub2 = await admin().post(`/api/jobs/${code}/publish`, { message: 'second' })
    expect(pub2.status, `publish#2：${describeResponse(pub2)}`).toBe(200)
    expect(pub2.body.revNo).toBe(2)
    expect(pub2.body.definition).toMatchObject(d2)
    expect(pub2.body.id).not.toBe(rev1.id)

    const revs = await admin().get(`/api/jobs/${code}/revisions`)
    expect(revs.status).toBe(200)
    expect(revs.body.items).toHaveLength(2)
    const stored1 = revs.body.items.find((r: any) => r.revNo === 1)
    const stored2 = revs.body.items.find((r: any) => r.revNo === 2)
    expect(stored1, '缺少 revNo=1').toBeTruthy()
    expect(stored2, '缺少 revNo=2').toBeTruthy()
    expect(stored1.definition).toEqual(rev1.definition)
    expect(stored1.definition.name).toBe('第一版')
    expect(stored2.definition.name).toBe('第二版')
    expect(stored1.message).toBe('first')
    expect(stored2.message).toBe('second')
  })

  it('rollback 把历史修订恢复到草稿，不改当前生效修订；再发布生成新 revNo', async () => {
    const code = uniqueCode('rollback')
    const d1 = singleNoopDraft({ name: '版本一', description: 'v1 desc' }, { message: 'v1' })
    const d2 = singleNoopDraft({ name: '版本二', description: 'v2 desc' }, { message: 'v2' })
    await createJob(admin(), code)
    await admin().put(`/api/jobs/${code}`, d1)
    const pub1 = await admin().post(`/api/jobs/${code}/publish`, { message: 'v1' })
    expect(pub1.status, describeResponse(pub1)).toBe(200)
    await admin().put(`/api/jobs/${code}`, d2)
    const pub2 = await admin().post(`/api/jobs/${code}/publish`, { message: 'v2' })
    expect(pub2.status, describeResponse(pub2)).toBe(200)

    const rb = await admin().post(`/api/jobs/${code}/rollback`, { revNo: 1 })
    expect(rb.status, `rollback：${describeResponse(rb)}`).toBe(200)
    expect(rb.body.draft).toEqual(pub1.body.definition)
    expect(rb.body.draft.name).toBe('版本一')
    // 回滚只恢复草稿，生效修订仍是 v2，等待再次发布
    expect(rb.body.revisionNo).toBe(2)
    const detailAfterRb = await getDetail(code)
    expect(detailAfterRb.draft.name).toBe('版本一')
    expect(detailAfterRb.revisionNo).toBe(2)

    const pub3 = await admin().post(`/api/jobs/${code}/publish`, { message: 'rollback to v1' })
    expect(pub3.status, describeResponse(pub3)).toBe(200)
    expect(pub3.body.revNo).toBe(3)
    expect(pub3.body.definition).toEqual(pub1.body.definition)

    const bad = await admin().post(`/api/jobs/${code}/rollback`, { revNo: 999 })
    expect([400, 404], `回滚不存在修订：${describeResponse(bad)}`).toContain(bad.status)
    const missing = await admin().post(`/api/jobs/${code}/rollback`, {})
    expect([400, 422], `回滚缺 revNo：${describeResponse(missing)}`).toContain(missing.status)
  })
})

describe('启停与删除', () => {
  it('enable/disable 是纯调度开关：不改 revision 与 draft；manual 作业 nextRunAt 为 null', async () => {
    const code = uniqueCode('toggle')
    const draft = singleNoopDraft()
    const { detail: before } = await createPublishedJob(admin(), code, draft)

    const enabled = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(enabled.status, describeResponse(enabled)).toBe(200)
    expect(enabled.body.enabled).toBe(true)
    expect(enabled.body.revisionNo).toBe(before.revisionNo)
    expect(enabled.body.revision).toEqual(before.revision)
    expect(enabled.body.draft).toEqual(before.draft)
    expect(enabled.body.schedule).toEqual(before.schedule)

    const afterEnable = await getDetail(code)
    expect(afterEnable.enabled).toBe(true)
    expect(afterEnable.revisionNo).toBe(before.revisionNo)
    expect(afterEnable.draft).toEqual(before.draft)

    const disabled = await admin().post(`/api/jobs/${code}/disable`, {})
    expect(disabled.status, describeResponse(disabled)).toBe(200)
    expect(disabled.body.enabled).toBe(false)
    expect(disabled.body.revisionNo).toBe(before.revisionNo)
    expect(disabled.body.revision).toEqual(before.revision)
    expect(disabled.body.draft).toEqual(before.draft)

    const missing = await admin().post('/api/jobs/no-such-job-xyz/enable', {})
    expect(missing.status, describeResponse(missing)).toBe(404)
  })

  it('删除：启用中的作业必须先进禁用；禁用后 204；再次删除 404', async () => {
    const code = uniqueCode('delete')
    await createPublishedJob(admin(), code, singleNoopDraft(), '待删作业')
    const en = await admin().post(`/api/jobs/${code}/enable`, {})
    expect(en.status, describeResponse(en)).toBe(200)

    const delEnabled = await admin().delete(`/api/jobs/${code}`)
    expect(delEnabled.status, `启用中删除应 409：${describeResponse(delEnabled)}`).toBe(409)
    expect(errorShapeOk(delEnabled.body), `409 错误体：${delEnabled.text}`).toBe(true)

    const dis = await admin().post(`/api/jobs/${code}/disable`, {})
    expect(dis.status, describeResponse(dis)).toBe(200)
    const del = await admin().delete(`/api/jobs/${code}`)
    expect(del.status, `禁用后删除应 204：${describeResponse(del)}`).toBe(204)
    expect((await admin().get(`/api/jobs/${code}`)).status).toBe(404)
    expect((await admin().delete(`/api/jobs/${code}`)).status).toBe(404)
  })
})

describe('导出 / 导入预览 / 导入应用', () => {
  it('export 返回 {format:"yaml", yaml, definition}，definition 与草稿一致；preview/apply 往返保持定义一致', async () => {
    const code = uniqueCode('export')
    await createJob(admin(), code)
    const draft = fullDraft({ name: '导出往返作业' })
    await admin().put(`/api/jobs/${code}`, draft)
    const pub = await admin().post(`/api/jobs/${code}/publish`, { message: 'export fixture' })
    expect(pub.status, describeResponse(pub)).toBe(200)
    const before = await getDetail(code)

    const exp = await admin().get(`/api/jobs/${code}/export`)
    expect(exp.status, `export：${describeResponse(exp)}`).toBe(200)
    expect(exp.body.format).toBe('yaml')
    expect(typeof exp.body.yaml).toBe('string')
    expect(exp.body.yaml.length).toBeGreaterThan(0)
    expect(exp.body.yaml).toContain(code)
    expect(exp.body.definition).toEqual(before.draft)

    const preview = await admin().post('/api/transfer/import/preview', { yaml: exp.body.yaml })
    expect(preview.status, `preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `preview 应通过：${preview.text}`).toBe(true)
    expect(Array.isArray(preview.body.issues)).toBe(true)
    expect(preview.body.issues.filter((i: any) => i.level === 'error')).toEqual([])
    expect(preview.body.definition, `preview 应返回带 code 的 ImportedJobDefinition：${preview.text}`).toBeTruthy()
    expect(preview.body.definition).toMatchObject(before.draft)
    expect(preview.body.definition.code).toBe(code)

    // 已存在的作业 code 再次 apply 应 409（不覆盖线上定义），不产生部分写入
    const dupApply = await admin().post('/api/transfer/import/apply', { yaml: exp.body.yaml })
    expect(dupApply.status, `对已存在 code 的 apply：${describeResponse(dupApply)}`).toBe(409)
    expect(errorShapeOk(dupApply.body), `重复导入错误体：${dupApply.text}`).toBe(true)
    const dupDetails = dupApply.body.error.details ?? {}
    if (Array.isArray(dupDetails.codes)) expect(dupDetails.codes).toContain(code)

    // 删除原作业后，同一份导出 YAML 可重新导入（往返 apply）：草稿定义保持一致
    const del = await admin().delete(`/api/jobs/${code}`)
    expect(del.status, `删除原作业：${describeResponse(del)}`).toBe(204)
    const apply = await admin().post('/api/transfer/import/apply', { yaml: exp.body.yaml })
    expect(apply.status, `apply：${describeResponse(apply)}`).toBe(201)
    expect(apply.body.code).toBe(code)
    expect(apply.body.draft).toEqual(before.draft)
    expect(typeof apply.body.webhookConfigured, '导入后 JobDetail 应带 webhookConfigured 布尔字段').toBe('boolean')
    expect(apply.body.webhookToken == null, '导入响应不得含 webhookToken 明文字段').toBe(true)

    const after = await getDetail(code)
    expect(after.draft).toEqual(before.draft)
    expect(after.name).toBe('导出往返作业')
    expect(after.revisionNo, '导入会生成新的 rev1').toBe(1)
    expect(after.revisionDirty, '导入后草稿与 rev1 一致（规范化比较）').toBe(false)

    // 重新导入后再次导出：definition 不变
    const exp2 = await admin().get(`/api/jobs/${code}/export`)
    expect(exp2.status).toBe(200)
    expect(exp2.body.definition).toEqual(exp.body.definition)
  })

  it('非法 YAML：preview 返回 ok=false（或 400），apply 返回 400/422 且不落库', async () => {
    const badYaml = 'jobs: [this is not valid'
    const preview = await admin().post('/api/transfer/import/preview', { yaml: badYaml })
    if (preview.status === 200) {
      expect(preview.body.ok, `非法 YAML preview 应 ok=false：${preview.text}`).toBe(false)
      expect(preview.body.issues.some((i: any) => i.level === 'error')).toBe(true)
    } else {
      expect([400, 422], `非法 YAML preview：${describeResponse(preview)}`).toContain(preview.status)
      expect(errorShapeOk(preview.body), `preview 错误体：${preview.text}`).toBe(true)
    }
    const apply = await admin().post('/api/transfer/import/apply', { yaml: badYaml })
    expect([400, 422], `非法 YAML apply：${describeResponse(apply)}`).toContain(apply.status)
    expect(errorShapeOk(apply.body), `apply 错误体：${apply.text}`).toBe(true)

    const empty = await admin().post('/api/transfer/import/preview', { yaml: '' })
    if (empty.status === 200) {
      expect(empty.body.ok).toBe(false)
    } else {
      expect([400, 422]).toContain(empty.status)
    }
  })
})
