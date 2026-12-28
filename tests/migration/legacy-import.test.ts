/**
 * 迁移对拍（公开合成夹具）：旧版 EPScheduler YAML 导出 → v1 import preview/apply → v1 export 往返。
 * 真实 21 个作业的导出不可进入公开仓库；私有演练见 private-rehearsal.test.ts（需环境变量指定私有夹具目录）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk } from '../helpers/client.ts'
import { adminOf, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { REPO_ROOT, waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

async function waitForScheduledRun(client: any, code: string, timeoutMs: number): Promise<any> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const res = await client.get(`/api/runs?jobCode=${code}&page=1&size=20`)
    if (res.status === 200 && res.body.items.length > 0) return res.body.items[0]
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`等待 ${code} 调度运行超时（${timeoutMs}ms）`)
}

const FIXTURES = join(REPO_ROOT, 'tests/fixtures/migration')
const readFixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8')

/** legacy 导出字段 → v1 JobDraft 的期望映射（docs/api-contract.md + 旧版导出格式）。 */
function expectedFromLegacyCronFixture(): any {
  return {
    name: '合成迁移作业·定时',
    description: '脱敏合成夹具，用于旧版 YAML 导入对拍',
    group: '合成迁移',
    tags: ['alpha', 'beta'],
    schedule: {
      kind: 'cron',
      cron: '30 9 * * *',
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 3600,
      coalesce: true,
    },
    concurrency: { policy: 'skip', queueLimit: 3, maxParallelNodes: 2 },
    defaultParams: { sdate: '2026-01-01', send_card: false },
    retryNum: 2,
    nodeTimeoutSeconds: 60,
    runTimeoutSeconds: 900,
    graph: {
      nodes: [
        {
          nodeKey: 'start',
          typeCode: 'general.noop',
          title: '起点',
          config: { message: 'hello', output: { count: 1 } },
          retryOverride: null,
          retryIntervalSeconds: null,
          timeoutOverride: null,
          pos: { x: 80, y: 120 },
        },
        {
          nodeKey: 'route',
          typeCode: 'general.condition',
          title: '路由',
          config: {
            selector: 'params.send_card',
            compare: 'eq',
            value: false,
            branches: [
              {
                name: 'skip-send',
                selector: 'params.send_card',
                compare: 'eq',
                value: false,
                output: { decision: 'skip' },
              },
            ],
            defaultBranch: 'send',
            defaultOutput: { decision: 'send' },
          },
          retryOverride: 1,
          retryIntervalSeconds: 5,
          timeoutOverride: 30,
          resource: { account: 'synth' },
          pos: { x: 320, y: 120 },
        },
        {
          nodeKey: 'send',
          typeCode: 'general.noop',
          title: '发送',
          config: { message: 'send-card' },
          pos: { x: 560, y: 60 },
        },
        {
          nodeKey: 'skip',
          typeCode: 'general.noop',
          title: '跳过发送',
          config: { message: 'skip-card' },
          pos: { x: 560, y: 180 },
        },
      ],
      edges: [
        { fromNodeKey: 'start', toNodeKey: 'route', condition: null },
        { fromNodeKey: 'route', toNodeKey: 'send', condition: 'send' },
        { fromNodeKey: 'route', toNodeKey: 'skip', condition: 'skip-send' },
      ],
      hooks: [{ event: 'on_failure', typeCode: 'general.noop', config: { message: 'hook' } }],
    },
  }
}

describe('旧版 YAML 导入对拍（合成夹具）', () => {
  it('legacy 单作业 cron YAML：preview ok=true，definition 映射字段完整且不落库', async () => {
    const yaml = readFixture('legacy-single-cron.yaml')
    const expected = expectedFromLegacyCronFixture()
    const preview = await admin().post('/api/transfer/import/preview', { yaml })
    expect(preview.status, `preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `preview 应通过：${preview.text}`).toBe(true)
    expect(preview.body.issues.filter((i: any) => i.level === 'error')).toEqual([])
    const def = preview.body.definition
    expect(def, `preview 应返回 definition：${preview.text}`).toBeTruthy()
    expect(def.code).toBe('legacy-cron-demo')
    expect(def).toMatchObject(expected)
    expect('owner' in def).toBe(false)
    // preview 不落库
    const notYet = await admin().get('/api/jobs/legacy-cron-demo')
    expect(notYet.status, `preview 不应创建作业：${describeResponse(notYet)}`).toBe(404)
  })

  it('legacy 单作业 cron YAML：apply 201，JobDetail 与 legacy 定义一致（含 enabled=false、webhook token）', async () => {
    const yaml = readFixture('legacy-single-cron.yaml')
    const expected = expectedFromLegacyCronFixture()
    const apply = await admin().post('/api/transfer/import/apply', { yaml })
    expect(apply.status, `apply：${describeResponse(apply)}`).toBe(201)
    const job = apply.body
    expect(job.code).toBe('legacy-cron-demo')
    expect(job.name).toBe(expected.name)
    expect(job.owner).toBe('admin')
    expect(job.ownerUserId).toBeTypeOf('number')
    expect(job.description).toBe(expected.description)
    expect(job.group).toBe(expected.group)
    expect(job.tags).toEqual(expected.tags)
    expect(job.enabled).toBe(false)
    expect(job.draft).toMatchObject(expected)
    expect(job.webhookConfigured, '导入后应保留 webhook 配置').toBe(true)
    expect(job.webhookToken == null, 'JobDetail 不应回显 webhook token 明文').toBe(true)
    // 迁移保留旧 webhook token（hash 存储，明文不可再读，但旧 URL 仍可触发）
    const configured = await admin().get('/api/jobs/legacy-cron-demo/webhook-token')
    expect(configured.status, describeResponse(configured)).toBe(200)
    expect(configured.body.configured, '旧 webhook token 应保持 configured=true').toBe(true)
    const wh = await admin().anonymous().post('/webhook/legacy-cron-demo-token', {})
    expect(wh.status, `旧 webhook URL 应仍可触发：${describeResponse(wh)}`).toBe(201)
    // 迁移后作业可被读取
    const detail = await admin().get('/api/jobs/legacy-cron-demo')
    expect(detail.status, describeResponse(detail)).toBe(200)
    expect(detail.body.draft).toEqual(job.draft)
    expect(detail.body.webhookConfigured).toBe(true)
    expect(detail.body.webhookToken == null, 'GET JobDetail 不应回显 webhook token').toBe(true)
  })

  it('导入后的作业：v1 export → preview → apply 往返定义一致（无字段丢失）', async () => {
    const exp = await admin().get('/api/jobs/legacy-cron-demo/export')
    expect(exp.status, `export：${describeResponse(exp)}`).toBe(200)
    expect(exp.body.format).toBe('yaml')
    expect(typeof exp.body.yaml).toBe('string')
    const before = await admin().get('/api/jobs/legacy-cron-demo')
    expect(exp.body.definition).toEqual(before.body.draft)

    const preview = await admin().post('/api/transfer/import/preview', { yaml: exp.body.yaml })
    expect(preview.status, describeResponse(preview)).toBe(200)
    expect(preview.body.ok, `v1 导出的 YAML 应可再次导入：${preview.text}`).toBe(true)
    expect(preview.body.definition).toMatchObject(before.body.draft)
    expect(preview.body.definition.code).toBe('legacy-cron-demo')

    // v1 export YAML 不包含 webhook token 明文：re-import 会生成新 token（旧 token 失效）
    expect(exp.body.yaml.includes('legacy-cron-demo-token'), 'v1 export 不应泄露 webhook token 明文').toBe(false)
    // 已存在 code 的 apply 应 409 conflict（不覆盖线上定义）；删除后再导入同一份导出 YAML
    const dupApply = await admin().post('/api/transfer/import/apply', { yaml: exp.body.yaml })
    expect(dupApply.status, `已存在 code 再次 apply：${describeResponse(dupApply)}`).toBe(409)
    expect(dupApply.body.error.code, `重复导入错误码：${dupApply.text}`).toBe('conflict')
    expect(dupApply.body.error.details?.codes ?? []).toContain('legacy-cron-demo')
    const del = await admin().delete('/api/jobs/legacy-cron-demo')
    expect(del.status, `删除后重新导入：${describeResponse(del)}`).toBe(204)

    const apply = await admin().post('/api/transfer/import/apply', { yaml: exp.body.yaml })
    expect(apply.status, `re-apply：${describeResponse(apply)}`).toBe(201)
    expect(apply.body.draft).toEqual(before.body.draft)
    expect(apply.body.code).toBe('legacy-cron-demo')
    expect(apply.body.webhookConfigured, 'v1 导出不含 token，re-import 后未配置 webhook').toBe(false)
    expect(apply.body.webhookToken == null, 'apply 的 JobDetail 不应回显明文 token').toBe(true)
    const oldWh = await admin().anonymous().post('/webhook/legacy-cron-demo-token', {})
    expect(oldWh.status, `re-import 后旧 token 应失效：${describeResponse(oldWh)}`).toBe(404)
    const configuredBeforeRotate = await admin().get('/api/jobs/legacy-cron-demo/webhook-token')
    expect(configuredBeforeRotate.body).toEqual({ configured: false })
    const rotatedAfter = await admin().post('/api/jobs/legacy-cron-demo/webhook-token/rotate', {})
    expect(rotatedAfter.status, describeResponse(rotatedAfter)).toBe(200)
    const newWh = await admin().anonymous().post(`/webhook/${rotatedAfter.body.webhookToken}`, {})
    expect(newWh.status, `新 token 应可用：${describeResponse(newWh)}`).toBe(201)
    const configuredAfter = await admin().get('/api/jobs/legacy-cron-demo/webhook-token')
    expect(configuredAfter.body).toEqual({ configured: true })
  })

  it('legacy interval 作业（单作业夹具）：schedule/interval/misfire/coalesce 与 queue 并发映射正确', async () => {
    // 独立的单作业 interval legacy YAML（模拟逐作业导出）
    const single = readFixture('legacy-single-interval.yaml')
    const preview = await admin().post('/api/transfer/import/preview', { yaml: single })
    expect(preview.status, `interval preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `interval preview 应通过：${preview.text}`).toBe(true)
    const def = preview.body.definition
    expect(def.code).toBe('legacy-interval-demo')
    expect(def.schedule).toEqual({
      kind: 'interval',
      intervalSeconds: 300,
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 120,
      coalesce: false,
    })
    expect(def.concurrency).toEqual({ policy: 'queue', queueLimit: 4, maxParallelNodes: -1 })
    expect(def.defaultParams).toEqual({ region: 'east' })
    expect(def.retryNum).toBe(0)
    expect(def.runTimeoutSeconds).toBe(0)
    expect(def.nodeTimeoutSeconds).toBe(0)
    expect(def.graph.nodes).toHaveLength(1)
    expect(def.graph.nodes[0]).toMatchObject({
      nodeKey: 'collect',
      typeCode: 'general.noop',
      config: { message: 'collect-${region}' },
    })

    const apply = await admin().post('/api/transfer/import/apply', { yaml: single })
    expect(apply.status, `interval apply：${describeResponse(apply)}`).toBe(201)
    expect(apply.body.code).toBe('legacy-interval-demo')
    expect(apply.body.enabled).toBe(false)
    expect(apply.body.webhookConfigured).toBe(true)
    const wh2 = await admin().anonymous().post('/webhook/legacy-interval-demo-token', {})
    expect(wh2.status, `interval 作业旧 webhook URL 应可触发：${describeResponse(wh2)}`).toBe(201)
  })

  it('legacy 多作业 YAML：preview 返回 jobs[] 逐作业结果；apply 返回 {jobs[]} 事务导入；重复导入 409 不产生部分写入', async () => {
    const yaml = readFixture('legacy-multi.yaml')
    const preview = await admin().post('/api/transfer/import/preview', { yaml })
    expect(preview.status, `多作业 preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `多作业 preview 应通过：${preview.text}`).toBe(true)
    expect(preview.body.definition, '多作业 preview 不应返回单个 definition').toBeUndefined()
    expect(Array.isArray(preview.body.jobs), '多作业 preview 应返回 jobs 数组').toBe(true)
    expect(preview.body.jobs.map((j: any) => j.code)).toEqual(['legacy-batch-alpha', 'legacy-batch-beta'])
    for (const j of preview.body.jobs) {
      expect(typeof j.ok).toBe('boolean')
      expect(j.ok, `preview jobs[${j.code}] 应通过：${JSON.stringify(j)}`).toBe(true)
      expect(Array.isArray(j.issues)).toBe(true)
      expect(j.definition.code).toBe(j.code)
    }

    // apply:false 走 preview 语义，不落库
    const dry = await admin().post('/api/transfer/import/apply', { yaml, apply: false })
    expect(dry.status, `apply:false：${describeResponse(dry)}`).toBe(200)
    expect(dry.body.ok).toBe(true)
    expect(Array.isArray(dry.body.jobs)).toBe(true)
    expect((await admin().get('/api/jobs/legacy-batch-alpha')).status, 'apply:false 不应落库').toBe(404)
    expect((await admin().get('/api/jobs/legacy-batch-beta')).status, 'apply:false 不应落库').toBe(404)

    const apply = await admin().post('/api/transfer/import/apply', { yaml })
    expect(apply.status, `多作业 apply：${describeResponse(apply)}`).toBe(201)
    expect(Array.isArray(apply.body.jobs), '多作业 apply 应返回 {jobs: JobDetail[]}').toBe(true)
    expect(apply.body.jobs.map((j: any) => j.code)).toEqual(['legacy-batch-alpha', 'legacy-batch-beta'])
    for (const imported of apply.body.jobs) {
      expect(imported.enabled).toBe(false)
      expect(imported.draft, `多作业 apply JobDetail.draft：${imported.code}`).toBeTruthy()
      expect(imported.webhookConfigured).toBe(true)
    }
    for (const code of ['legacy-batch-alpha', 'legacy-batch-beta']) {
      const job = await admin().get(`/api/jobs/${code}`)
      expect(job.status, `多作业导入后 ${code} 应存在：${describeResponse(job)}`).toBe(200)
      expect(job.body.enabled).toBe(false)
    }
    const manual = await admin().get('/api/jobs/legacy-batch-beta')
    expect(manual.body.draft).toMatchObject({
      name: '合成迁移作业·手工',
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
      concurrency: { policy: 'allow', queueLimit: 5, maxParallelNodes: 1 },
      defaultParams: { region: 'west' },
      retryNum: 1,
      runTimeoutSeconds: 600,
      nodeTimeoutSeconds: 30,
      graph: {
        nodes: [
          {
            nodeKey: 'final',
            typeCode: 'general.noop',
            title: '收尾',
            config: { message: 'final-${params.region}' },
            pos: { x: 60, y: 60 },
          },
        ],
      },
    })

    // 再次 apply 同一份多作业 YAML：全部已存在 → 409 conflict，不产生部分写入
    const dup = await admin().post('/api/transfer/import/apply', { yaml })
    expect(dup.status, `重复多作业导入：${describeResponse(dup)}`).toBe(409)
    expect(errorShapeOk(dup.body), `重复导入错误体：${dup.text}`).toBe(true)
    expect(['conflict', 'job_exists'], `重复导入错误码：${dup.text}`).toContain(dup.body.error.code)
    const codes = dup.body.error.details?.codes ?? []
    expect(codes).toEqual(expect.arrayContaining(['legacy-batch-alpha', 'legacy-batch-beta']))
  })

  it('legacy enabled:true 作业导入后保持停用（enabled=false、nextRunAt=null、不自动排期），启用必须显式调用', async () => {
    const yaml = readFixture('legacy-enabled.yaml')
    const preview = await admin().post('/api/transfer/import/preview', { yaml })
    expect(preview.status, `enabled legacy preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `preview 应通过：${preview.text}`).toBe(true)
    expect(preview.body.definition?.code).toBe('legacy-enabled-demo')

    const apply = await admin().post('/api/transfer/import/apply', { yaml })
    expect(apply.status, `enabled legacy apply：${describeResponse(apply)}`).toBe(201)
    const job = apply.body
    expect(job.code).toBe('legacy-enabled-demo')
    expect(job.enabled, 'legacy enabled=true 不得自动启用').toBe(false)
    expect(job.nextRunAt, '导入后不应排期').toBeNull()
    expect(job.webhookConfigured, 'legacy webhook token 应保留').toBe(true)

    // 等待超过一个 interval 周期：停用状态下不得产生调度运行
    await new Promise((r) => setTimeout(r, 2500))
    const runsBefore = await admin().get('/api/runs?jobCode=legacy-enabled-demo&page=1&size=20')
    expect(runsBefore.status, describeResponse(runsBefore)).toBe(200)
    expect(runsBefore.body.total, '导入后未显式启用不应产生任何调度运行').toBe(0)
    const detailBefore = await admin().get('/api/jobs/legacy-enabled-demo')
    expect(detailBefore.body.enabled).toBe(false)
    expect(detailBefore.body.nextRunAt).toBeNull()

    // 显式启用后才开始调度
    const en = await admin().post('/api/jobs/legacy-enabled-demo/enable', {})
    expect(en.status, `显式启用：${describeResponse(en)}`).toBe(200)
    expect(en.body.enabled).toBe(true)
    expect(en.body.nextRunAt).toBeTruthy()
    const firstRun = await waitForScheduledRun(admin(), 'legacy-enabled-demo', 8000)
    expect(firstRun.triggerType).toBe('cron')
    expect(firstRun.mode).toBe('real')
    const dis = await admin().post('/api/jobs/legacy-enabled-demo/disable', {})
    expect(dis.status).toBe(200)
    expect(dis.body.nextRunAt).toBeNull()
  }, 30_000)

  it('旧 YAML general.script config.python → runtime（runtime 优先、hooks 同样映射）；可用 runtime 的作业校验/发布/试运行通过', async () => {
    const uid = admin().user?.id
    expect(uid, '管理员登录后应有 user.id').toBeTruthy()
    // task-108：general.script 运行时按用户个人资源目录解析（admin 的 <base>/users/<id>/）
    const assetsDir = join(serverOf(ctx).dataDir, 'assets', 'users', String(uid), 'legacy_runtime')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(assetsDir, 'notify.py'), ['print(\'{"notified": true}\')', ''].join('\n'))
    writeFileSync(join(assetsDir, 'keep.py'), ['print(\'{"kept": true}\')', ''].join('\n'))
    writeFileSync(join(assetsDir, 'run.py'), ['print(\'{"ran": true}\')', ''].join('\n'))
    writeFileSync(join(assetsDir, 'hook.py'), ['print(\'{"hook": true}\')', ''].join('\n'))

    const yaml = readFixture('legacy-script-runtime.yaml')
    const preview = await admin().post('/api/transfer/import/preview', { yaml })
    expect(preview.status, `preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `preview 应通过：${preview.text}`).toBe(true)
    expect(Array.isArray(preview.body.jobs), '多作业 preview 应返回 jobs[]').toBe(true)
    expect(preview.body.jobs.map((j: any) => j.code)).toEqual(['legacy-runtime-demo', 'legacy-runtime-runnable'])
    const def = preview.body.jobs[0].definition
    expect(def.code).toBe('legacy-runtime-demo')
    const nodes = def.graph.nodes
    expect(nodes.map((n: any) => n.typeCode)).toEqual(['general.script', 'general.script'])

    // python → runtime；显式 runtime 优先；不残留 python 字段；language 缺省（按 python 运行）
    expect(nodes[0].config).toMatchObject({ runtime: '/custom/python', path: 'legacy_runtime/notify.py' })
    expect('python' in nodes[0].config, `导入后不应残留 python 字段：${JSON.stringify(nodes[0].config)}`).toBe(false)
    expect(nodes[0].config.language ?? 'python', 'language 缺省即 python').toBe('python')
    expect(nodes[1].config).toMatchObject({ runtime: '/keep/python', path: 'legacy_runtime/keep.py' })
    expect('python' in nodes[1].config, 'runtime 已存在时应丢弃 legacy python 字段').toBe(false)
    expect(nodes[1].config.runtime, '显式 runtime 应优先于 legacy python').toBe('/keep/python')
    // hooks 的旧 python 字段同样映射为 runtime
    expect(def.graph.hooks).toHaveLength(1)
    expect(def.graph.hooks[0]).toMatchObject({ event: 'on_success', typeCode: 'general.script' })
    expect(def.graph.hooks[0].config).toMatchObject({ runtime: '/custom/python', path: 'legacy_runtime/hook.py' })
    expect('python' in def.graph.hooks[0].config, `hook config 不应残留 python 字段：${JSON.stringify(def.graph.hooks[0].config)}`).toBe(false)
    expect(def.graph.hooks[0].config.language ?? 'python').toBe('python')
    expect((await admin().get('/api/jobs/legacy-runtime-demo')).status, 'preview 不应落库').toBe(404)
    // 第二个作业：legacy python=python3 → runtime=python3，用于验证试运行可通过
    const defRunnable = preview.body.jobs[1].definition
    expect(defRunnable.graph.nodes[0].config).toMatchObject({ runtime: 'python3', path: 'legacy_runtime/run.py' })
    expect('python' in defRunnable.graph.nodes[0].config).toBe(false)
    expect(defRunnable.graph.hooks[0].config).toMatchObject({ runtime: 'python3', path: 'legacy_runtime/hook.py' })
    expect('python' in defRunnable.graph.hooks[0].config).toBe(false)

    const apply = await admin().post('/api/transfer/import/apply', { yaml })
    expect(apply.status, `apply：${describeResponse(apply)}`).toBe(201)
    expect(Array.isArray(apply.body.jobs), '多作业 apply 应返回 {jobs: JobDetail[]}').toBe(true)
    expect(apply.body.jobs.map((j: any) => j.code)).toEqual(['legacy-runtime-demo', 'legacy-runtime-runnable'])
    const job = apply.body.jobs[0]
    expect(job.enabled).toBe(false)
    expect(job.draft.graph.nodes.map((n: any) => n.typeCode)).toEqual(['general.script', 'general.script'])
    expect(job.draft.graph.nodes[0].config).toMatchObject({ runtime: '/custom/python' })
    expect(job.draft.graph.nodes[1].config).toMatchObject({ runtime: '/keep/python' })
    expect(job.draft.graph.hooks[0].config).toMatchObject({ runtime: '/custom/python' })
    for (const c of [job.draft.graph.nodes[0].config, job.draft.graph.nodes[1].config, job.draft.graph.hooks[0].config]) {
      expect('python' in c, `落库草稿不应残留 python 字段：${JSON.stringify(c)}`).toBe(false)
    }

    // 校验/发布：两个作业均应通过；修订定义同样保留 runtime 配置
    for (const code of ['legacy-runtime-demo', 'legacy-runtime-runnable']) {
      const validate = await admin().post(`/api/jobs/${code}/validate`, {})
      expect(validate.status, `${code} validate：${describeResponse(validate)}`).toBe(200)
      expect(validate.body.ok, `${code} 校验应通过：${validate.text}`).toBe(true)
      const publish = await admin().post(`/api/jobs/${code}/publish`, { message: 'legacy runtime mapping' })
      expect(publish.status, `${code} publish：${describeResponse(publish)}`).toBe(200)
      expect(publish.body.revNo, `${code}：apply 已生成 rev1，显式发布应为 rev2`).toBe(2)
    }
    const pub1 = (await admin().get('/api/jobs/legacy-runtime-demo/revisions')).body.items.find((r: any) => r.revNo === 2)
    expect(pub1.definition.graph.nodes[0].config).toMatchObject({ runtime: '/custom/python' })
    expect(pub1.definition.graph.hooks[0].config).toMatchObject({ runtime: '/custom/python' })

    const waitTerminal = (code: string, runSeq: number, timeoutMs = 15_000) =>
      waitFor(
        async () => {
          const cur = await admin().get(`/api/runs/${code}/${runSeq}`)
          if (cur.status !== 200) return undefined
          return ['success', 'failed', 'cancelled', 'interrupted'].includes(cur.body.status) ? cur.body : undefined
        },
        { timeoutMs, intervalMs: 80, label: `${code}/${runSeq}` },
      )

    // 试运行（可用 runtime=python3）：导入映射后的 general.script 节点在 test 通道 syntax_check 通过
    const run = await admin().post('/api/jobs/legacy-runtime-runnable/runs', { mode: 'test', params: {} })
    expect(run.status, `test run：${describeResponse(run)}`).toBe(201)
    const done = await waitTerminal('legacy-runtime-runnable', run.body.runSeq)
    expect(done.status, `可用 runtime 的试运行应成功：${JSON.stringify(done)}`).toBe('success')
    expect(done.nodes.map((n: any) => n.nodeKey)).toEqual(['run_script'])
    expect(done.nodes[0].typeCode).toBe('general.script')
    expect(done.nodes[0].status).toBe('success')
    expect(done.revisionNo).toBeNull()

    // 说明：runtime=/custom/python 在该机不存在，test 通道 syntax_check 会真实启动所选 runtime，
    // 因此该作业试运行以 ENOENT 失败（证明导入后的 runtime 确实生效；并非映射错误）。
    const runBad = await admin().post('/api/jobs/legacy-runtime-demo/runs', { mode: 'test', params: {} })
    expect(runBad.status, `test run（不可用 runtime）：${describeResponse(runBad)}`).toBe(201)
    const bad = await waitTerminal('legacy-runtime-demo', runBad.body.runSeq)
    expect(bad.status, `runtime 不存在时 syntax_check 应失败：${JSON.stringify(bad)}`).toBe('failed')
    expect(JSON.stringify(bad.nodes.map((n: any) => n.error)), `错误应指出 /custom/python 无法启动：${JSON.stringify(bad.nodes)}`).toContain('/custom/python')
  })

  it('扁平 v1 导出残留旧 python 字段：import 同样归一为 runtime（nodes 与 hooks），校验通过', async () => {
    const assetsDir = join(serverOf(ctx).dataDir, 'assets', 'legacy_runtime')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(join(assetsDir, 'notify.py'), ['print(\'{"notified": true}\')', ''].join('\n'))
    writeFileSync(join(assetsDir, 'hook.py'), ['print(\'{"hook": true}\')', ''].join('\n'))

    // 扁平 v1 导出文档（{code, ...JobDraft}）中残留旧 python 字段（例如从旧系统转换生成）
    const flatYaml = [
      'code: legacy-flat-runtime-demo',
      'name: 扁平 v1 导出残留 python 字段',
      'description: ""',
      'group: 合成迁移',
      'tags: []',
      'owner: tester',
      'schedule:',
      '  kind: manual',
      '  timezone: Asia/Shanghai',
      'concurrency:',
      '  policy: skip',
      '  queueLimit: 5',
      '  maxParallelNodes: -1',
      'defaultParams: {}',
      'retryNum: 0',
      'nodeTimeoutSeconds: 30',
      'runTimeoutSeconds: 120',
      'graph:',
      '  nodes:',
      '  - nodeKey: notify',
      '    typeCode: general.script',
      '    title: 扁平残留 python',
      '    config:',
      '      python: python3',
      '      path: legacy_runtime/notify.py',
      '  edges: []',
      '  hooks:',
      '  - event: on_success',
      '    typeCode: general.script',
      '    config:',
      '      python: python3',
      '      path: legacy_runtime/hook.py',
      '',
    ].join('\n')

    const preview = await admin().post('/api/transfer/import/preview', { yaml: flatYaml })
    expect(preview.status, `flat preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `flat preview 应通过：${preview.text}`).toBe(true)
    const def = preview.body.definition
    expect(def.code).toBe('legacy-flat-runtime-demo')
    expect(def.graph.nodes[0].typeCode).toBe('general.script')
    expect(def.graph.nodes[0].config).toMatchObject({ runtime: 'python3', path: 'legacy_runtime/notify.py' })
    expect('python' in def.graph.nodes[0].config, `扁平导出 node config 不应残留 python：${JSON.stringify(def.graph.nodes[0].config)}`).toBe(false)
    expect(def.graph.hooks[0].typeCode).toBe('general.script')
    expect(def.graph.hooks[0].config).toMatchObject({ runtime: 'python3', path: 'legacy_runtime/hook.py' })
    expect('python' in def.graph.hooks[0].config, `扁平导出 hook config 不应残留 python：${JSON.stringify(def.graph.hooks[0].config)}`).toBe(false)

    const apply = await admin().post('/api/transfer/import/apply', { yaml: flatYaml })
    expect(apply.status, `flat apply：${describeResponse(apply)}`).toBe(201)
    expect(apply.body.code).toBe('legacy-flat-runtime-demo')
    expect(apply.body.draft.graph.nodes[0].config).toMatchObject({ runtime: 'python3' })
    expect('python' in apply.body.draft.graph.nodes[0].config).toBe(false)
    expect(apply.body.draft.graph.hooks[0].config).toMatchObject({ runtime: 'python3' })
    expect('python' in apply.body.draft.graph.hooks[0].config).toBe(false)
    expect(apply.body.enabled).toBe(false)

    const validate = await admin().post('/api/jobs/legacy-flat-runtime-demo/validate', {})
    expect(validate.status, describeResponse(validate)).toBe(200)
    expect(validate.body.ok, `扁平导入后校验应通过：${validate.text}`).toBe(true)
  })

  it('legacy 非法导入：未知节点类型 → preview ok=false 且 apply 不创建作业', async () => {
    const badYaml = [
      'schema_version: 1',
      'generator: EPScheduler',
      'jobs:',
      '- schema_version: 1',
      '  job:',
      '    code: legacy-bad-node-type',
      '    name: 非法节点类型',
      '    group_name: 合成迁移',
      '    tags: []',
      '    description: ""',
      '    enabled: false',
      '    retry_num: 0',
      '    run_timeout_seconds: 0',
      '    dependencies: []',
      '    schedule:',
      '      kind: manual',
      '      timezone: Asia/Shanghai',
      '    concurrency:',
      '      policy: skip',
      '      queue_limit: 5',
      '      max_parallel_nodes: -1',
      '    default_params: {}',
      '  graph:',
      '    nodes:',
      '    - node_key: n1',
      '      type_code: general.no_such_node',
      '      title: 未知',
      '      config: {}',
      '    edges: []',
      '    hooks: []',
      '',
    ].join('\n')
    const preview = await admin().post('/api/transfer/import/preview', { yaml: badYaml })
    expect(preview.status, `preview：${describeResponse(preview)}`).toBe(200)
    expect(preview.body.ok, `未知节点类型应校验失败：${preview.text}`).toBe(false)
    expect(preview.body.issues.some((i: any) => i.level === 'error')).toBe(true)

    const apply = await admin().post('/api/transfer/import/apply', { yaml: badYaml })
    expect([400, 422], `非法导入 apply：${describeResponse(apply)}`).toContain(apply.status)
    expect(errorShapeOk(apply.body), `apply 错误体：${apply.text}`).toBe(true)
    const detail = await admin().get('/api/jobs/legacy-bad-node-type')
    expect(detail.status, `非法导入不应创建作业：${describeResponse(detail)}`).toBe(404)
  })
})
