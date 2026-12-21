/**
 * 插件持久化与重启黑盒契约（docs/plugin-spec.md §4/§7）：
 * - 已安装/启用的插件重启后自动恢复激活，节点目录可用，钉住该插件的修订可继续 real 运行
 * - 激活失败的插件不影响宿主启动
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse } from '../helpers/client.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { createPublishedJob } from '../helpers/suite.ts'
import { getFreePort, startInstance, waitFor, type ServerInstance } from '../helpers/harness.ts'
import { buildRelease, echoNode } from '../helpers/plugin-fixtures.ts'

const dirs: string[] = []
let current: ServerInstance | null = null
afterAll(async () => {
  if (current) await current.stop()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('插件重启持久化', () => {
  it('SIGTERM 重启后：健康插件保持 active、节点可用、修订 real 运行成功；失败插件不阻止启动', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-plug-restart-'))
    dirs.push(dataDir)
    const port = await getFreePort()

    current = await startInstance({ dataDir, port })
    let admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')

    const PKG = '@fixture/eps-plugin-persist'
    const healthy = buildRelease(
      [{ name: PKG, version: '1.0.0', displayName: 'Persist 插件', nodes: [echoNode('fixture.persist.echo')] }],
      { release: 'persist', dir: join(dataDir, 'fixtures/healthy') },
    )
    const installed = await admin.post('/api/plugins/install-bundle', {
      path: healthy.dir,
      package: PKG,
      confirm: true,
      expected: { commit: healthy.index.commit, sha256: healthy.plugins[0]!.sha256 },
    })
    expect([200, 201], `安装 persist 插件：${describeResponse(installed)}`).toContain(installed.status)
    expect(installed.body.status).toBe('active')

    // 安装一个激活失败的插件（记录 failed 或返回错误均可，但不得阻止宿主）
    const broken = buildRelease(
      [
        {
          name: '@fixture/eps-plugin-persist-broken',
          version: '1.0.0',
          nodes: [echoNode('fixture.persist.broken')],
          entrySource: `export default { name: '@fixture/eps-plugin-persist-broken', inject: ['nodes'], apply() { throw new Error('broken on purpose') } }\n`,
        },
      ],
      { release: 'persist-broken', dir: join(dataDir, 'fixtures/broken') },
    )
    const brokenRes = await admin.post('/api/plugins/install-bundle', {
      path: broken.dir,
      package: '@fixture/eps-plugin-persist-broken',
      confirm: true,
      expected: { commit: broken.index.commit, sha256: broken.plugins[0]!.sha256 },
    })
    expect([200, 201, 400, 409, 422], `安装失败插件响应：${describeResponse(brokenRes)}`).toContain(brokenRes.status)

    // 建立一个使用健康插件的作业并发布
    const code = uniqueCode('plug-persist-job')
    const draft = makeDraft({
      graph: {
        nodes: [{ nodeKey: 'n1', typeCode: 'fixture.persist.echo', title: 'persist', config: { message: 'after-restart' } }],
        edges: [],
        hooks: [],
      },
    })
    const { revision } = await createPublishedJob(admin, code, draft)
    expect(revision.pluginPins[PKG]?.version).toBe('1.0.0')

    // 重启（SIGTERM → 同数据目录/端口）
    await current.stop()
    current = await startInstance({ dataDir, port })
    admin = new ApiClient(current.baseUrl)
    await admin.loginAdmin('cookie')

    const list = await admin.get('/api/plugins')
    expect(list.status, `重启后 plugins：${describeResponse(list)}`).toBe(200)
    const persist = list.body.items.find((p: any) => p.name === PKG)
    expect(persist, '重启后健康插件仍应在列表').toBeTruthy()
    expect(persist).toMatchObject({ activeVersion: '1.0.0', enabled: true, status: 'active', error: null })
    const brokenRecord = list.body.items.find((p: any) => p.name === '@fixture/eps-plugin-persist-broken')
    if (brokenRecord) expect(['failed', 'disabled']).toContain(brokenRecord.status)

    const nodetypes = await admin.get('/api/nodetypes')
    const node = nodetypes.body.items.find((i: any) => i.code === 'fixture.persist.echo')
    expect(node?.available, '重启后插件节点应自动重新注册可用').toBe(true)
    expect(node.plugin).toEqual({ name: PKG, version: '1.0.0' })
    expect(nodetypes.body.items.find((i: any) => i.code === 'fixture.persist.broken')?.available ?? false).toBe(false)

    // 钉住该插件的修订重启后仍可 real 运行
    const started = await admin.post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(started.status, `重启后 real 运行：${describeResponse(started)}`).toBe(201)
    const done = await waitFor(
      async () => {
        const run = await admin.get(`/api/runs/${code}/${started.body.runSeq}`)
        return ['success', 'failed', 'cancelled', 'interrupted'].includes(run.body.status) ? run.body : undefined
      },
      { timeoutMs: 12_000, intervalMs: 80, label: '重启后 real 运行终态' },
    )
    expect(done.status, `重启后 real 运行应成功：${JSON.stringify(done)}`).toBe('success')
    expect(done.nodes[0].status).toBe('success')

    // 清理：删作业、卸载插件
    expect((await admin.delete(`/api/jobs/${code}`)).status).toBe(204)
    expect((await admin.post('/api/plugins/remove', { name: PKG })).status).toBe(204)
  }, 60_000)
})
