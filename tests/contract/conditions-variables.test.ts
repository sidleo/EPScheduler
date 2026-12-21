/**
 * 条件分支与变量命名空间黑盒契约（core-dev 冻结语义）：
 * - 条件边：分支名精确匹配 或 `${...}` 表达式（比较/逻辑）
 * - 变量：`${params.x}` / 默认参数裸名 `${x}` / 内置 `${run.jobCode}` `${run.runSeq}` `${run.mode}` `${run.triggerType}` `${now}` `${date}`
 *   / 祖先节点 `${nodeKey}` `${nodeKey.value}` `${nodeKey.branch}` `${nodeKey.data.k}`
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { describeResponse } from '../helpers/client.ts'
import { makeDraft, singleNoopDraft, uniqueCode, type JobDraft } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'
import { buildRelease, rmSync, type BuiltRelease } from '../helpers/plugin-fixtures.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const PRODUCER = '@fixture/eps-plugin-producer'
const PRODUCER_NODE = 'fixture.producer'
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']

let release: BuiltRelease

beforeAll(async () => {
  release = buildRelease(
    [
      {
        name: PRODUCER,
        version: '1.0.0',
        displayName: 'Producer 夹具插件',
        description: 'synthetic output producer for variable namespace tests',
        nodes: [
          {
            code: PRODUCER_NODE,
            displayName: 'Producer',
            sideEffects: false,
            executeBody: `return { value: input?.config?.message ?? 'default', data: { echoed: input?.config?.message ?? 'default', nested: { n: 7 } } }`,
          },
        ],
      },
    ],
    { release: 'fixture.1' },
  )
  const install = await admin().post('/api/plugins/install-bundle', {
    path: release.dir,
    package: PRODUCER,
    confirm: true,
    expected: { commit: release.index.commit, sha256: release.plugins[0]!.sha256 },
  })
  expect([200, 201], `安装夹具插件失败：${describeResponse(install)}`).toContain(install.status)
})

async function runAndWait(code: string, params: Record<string, unknown> = {}): Promise<any> {
  const res = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test', params })
  expect(res.status, `触发运行：${describeResponse(res)}`).toBe(201)
  return waitFor(
    async () => {
      const cur = await admin().get(`/api/runs/${code}/${res.body.runSeq}`)
      if (cur.status !== 200) return undefined
      return TERMINAL.includes(cur.body.status) ? cur.body : undefined
    },
    { timeoutMs: 15_000, intervalMs: 80, label: `run ${code}/${res.body.runSeq}` },
  )
}

function branchDraft(edges: JobDraft['graph']['edges'], defaultParams: Record<string, unknown> = { env: 'prod' }): JobDraft {
  return makeDraft({
    name: '条件分支作业',
    defaultParams,
    graph: {
      nodes: [
        {
          nodeKey: 'route',
          typeCode: 'general.condition',
          title: '路由',
          config: {
            key: 'params.env',
            rules: [{ op: 'eq', value: 'prod', branch: 'prod-branch' }],
            default_branch: 'dev-branch',
          },
        },
        { nodeKey: 'prod', typeCode: 'general.noop', title: 'prod 分支', config: { message: 'prod' } },
        { nodeKey: 'dev', typeCode: 'general.noop', title: 'dev 分支', config: { message: 'dev' } },
      ],
      edges,
      hooks: [],
    },
  })
}

describe('条件分支', () => {
  it('分支名边：route 输出 branch，只执行命中分支，未命中分支 skipped', async () => {
    const code = uniqueCode('branch-name')
    const draft = branchDraft([
      { fromNodeKey: 'route', toNodeKey: 'prod', condition: 'prod-branch' },
      { fromNodeKey: 'route', toNodeKey: 'dev', condition: 'dev-branch' },
    ])
    await createPublishedJob(admin(), code, draft)
    // test 模式走 draft，可直接运行
    const runProd = await runAndWait(code, {})
    expect(runProd.status, `prod 分支运行应成功：${JSON.stringify(runProd)}`).toBe('success')
    const routeProd = runProd.nodes.find((n: any) => n.nodeKey === 'route')
    expect(routeProd.status).toBe('success')
    expect(routeProd.output?._branch, `condition 输出应含 _branch：${JSON.stringify(routeProd.output)}`).toBe('prod-branch')
    expect(runProd.nodes.find((n: any) => n.nodeKey === 'prod').status).toBe('success')
    expect(runProd.nodes.find((n: any) => n.nodeKey === 'dev').status, `未命中分支应为 skipped：${JSON.stringify(runProd.nodes)}`).toBe('skipped')

    // 运行参数覆盖默认参数 env=dev → 走 dev-branch
    const runDev = await runAndWait(code, { env: 'dev' })
    expect(runDev.status, `dev 分支运行应成功：${JSON.stringify(runDev)}`).toBe('success')
    expect(runDev.nodes.find((n: any) => n.nodeKey === 'route').output?._branch).toBe('dev-branch')
    expect(runDev.nodes.find((n: any) => n.nodeKey === 'dev').status).toBe('success')
    expect(runDev.nodes.find((n: any) => n.nodeKey === 'prod').status).toBe('skipped')
  })

  it('表达式边：`${route.branch} == "prod-branch"` 与 `!=` 正确路由', async () => {
    const code = uniqueCode('branch-expr')
    const draft = branchDraft([
      { fromNodeKey: 'route', toNodeKey: 'prod', condition: '${route.branch} == "prod-branch"' },
      { fromNodeKey: 'route', toNodeKey: 'dev', condition: '${route.branch} != "prod-branch"' },
    ])
    await createPublishedJob(admin(), code, draft)
    const runProd = await runAndWait(code, { env: 'prod' })
    expect(runProd.status, `表达式分支（prod）应成功：${JSON.stringify(runProd)}`).toBe('success')
    expect(runProd.nodes.find((n: any) => n.nodeKey === 'prod').status).toBe('success')
    expect(runProd.nodes.find((n: any) => n.nodeKey === 'dev').status).toBe('skipped')

    const runDev = await runAndWait(code, { env: 'dev' })
    expect(runDev.status, `表达式分支（dev）应成功：${JSON.stringify(runDev)}`).toBe('success')
    expect(runDev.nodes.find((n: any) => n.nodeKey === 'dev').status).toBe('success')
    expect(runDev.nodes.find((n: any) => n.nodeKey === 'prod').status).toBe('skipped')
  })
})

describe('变量命名空间与插值', () => {
  it('params/默认参数/内置变量/祖先命名空间按规则插值；运行参数覆盖默认参数', async () => {
    const code = uniqueCode('vars')
    const draft = makeDraft({
      name: '变量插值作业',
      defaultParams: { region: 'east', nested: { code: 'R1' } },
      graph: {
        nodes: [
          {
            nodeKey: 'producer',
            typeCode: PRODUCER_NODE,
            title: '产出节点',
            config: { message: 'from-producer' },
          },
          {
            nodeKey: 'consumer',
            typeCode: 'general.noop',
            title: '消费节点',
            config: {
              message:
                'p=${params.region}|d=${region}|c=${run.jobCode}|s=${run.runSeq}|m=${run.mode}|t=${run.triggerType}' +
                '|v=${producer.value}|e=${producer.data.echoed}|n=${producer.data.nested.n}|w=${producer}' +
                '|nc=${params.nested.code}|now=${now}|date=${date}',
            },
          },
        ],
        edges: [{ fromNodeKey: 'producer', toNodeKey: 'consumer' }],
        hooks: [],
      },
    })
    await createPublishedJob(admin(), code, draft)
    const run = await runAndWait(code, { region: 'west' })
    expect(run.status, `变量插值运行应成功：${JSON.stringify(run)}`).toBe('success')
    const consumer = run.nodes.find((n: any) => n.nodeKey === 'consumer')
    // general.noop 未配置 output 时输出 { value: message }
    const message = String(consumer?.output?.value ?? '')
    expect(message, `noop 输出 value 应含插值结果，实际：${JSON.stringify(consumer?.output)}`).toContain(
      `p=west|d=west|c=${code}|s=${run.runSeq}|m=test|t=manual_test|v=from-producer|e=from-producer|n=7|w=`,
    )
    expect(message, '${producer} 应序列化整个祖先输出（含 from-producer）').toContain('from-producer')
    expect(message).toContain('|nc=R1|')
    expect(message, '未解析的变量引用不应原样残留').not.toContain('${')
    const nowMatch = /\|now=([^|]+)\|date=([^|]+)$/.exec(message)
    expect(nowMatch, `now/date 应被替换为非空值：${message}`).toBeTruthy()
    expect(nowMatch![1]!.length).toBeGreaterThan(0)
    expect(nowMatch![2]!.length).toBeGreaterThan(0)
  })

  it('validate 能发现未定义变量引用（error 或 warning 提及变量名）', async () => {
    const code = uniqueCode('vars-unknown')
    await createPublishedJob(admin(), code, singleNoopDraft())
    const draft = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'n1', typeCode: 'general.noop', config: { message: 'value=${no_such_var_xyz}' } },
        ],
        edges: [],
        hooks: [],
      },
    })
    const res = await admin().post(`/api/jobs/${code}/validate`, draft)
    expect(res.status, describeResponse(res)).toBe(200)
    const issues: any[] = res.body.issues ?? []
    expect(
      res.body.ok === false || issues.length > 0,
      `未定义变量引用应被校验发现：${res.text}`,
    ).toBe(true)
    expect(
      issues.some((i) => JSON.stringify(i).includes('no_such_var_xyz')),
      `校验问题应指出未定义变量 no_such_var_xyz：${res.text}`,
    ).toBe(true)
  })
})
