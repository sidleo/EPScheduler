/**
 * 插件生命周期与修订钉住黑盒契约（docs/plugin-spec.md §7/§9、docs/api-contract.md）：
 * - 被已发布修订引用的插件不可 remove（409 plugin.referenced_by_revision）
 * - 有运行中/排队运行使用其节点时，disable / 切换版本 / remove 被拒（409 plugin.active_runs）
 * - 修订仅钉住实际使用的 provider 版本+sha256；版本不匹配 real 运行 409 plugin_version_mismatch
 * - 无关插件（未使用）不阻塞运行
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, createPublishedJob, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'
import {
  buildRelease,
  echoNode,
  slowNode,
  type BuiltRelease,
  type FixturePluginSpec,
} from '../helpers/plugin-fixtures.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const TERMINAL = ['success', 'failed', 'cancelled', 'interrupted']
const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})
function workDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `eps-plug-${tag}-`))
  tempDirs.push(d)
  return d
}

function buildOne(spec: FixturePluginSpec, tag: string): BuiltRelease {
  return buildRelease([spec], { release: `fixture.${tag}`, dir: join(workDir(tag), 'release') })
}

async function install(release: BuiltRelease, extra: Record<string, unknown> = {}): Promise<ApiResponse> {
  const entry = release.index.plugins[0]!
  return admin().post('/api/plugins/install-bundle', {
    path: release.dir,
    package: entry.name,
    confirm: true,
    expected: { commit: release.index.commit, sha256: entry.sha256 },
    ...extra,
  })
}

async function expectOkInstall(release: BuiltRelease): Promise<any> {
  const res = await install(release)
  expect([200, 201], `安装 ${release.index.plugins[0]!.name}@${release.index.plugins[0]!.version}：${describeResponse(res)}`).toContain(res.status)
  return res.body
}

async function pluginInfo(name: string): Promise<any> {
  const res = await admin().get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((p: any) => p.name === name)
}

async function nodeAvailable(code: string): Promise<boolean> {
  const res = await admin().get('/api/nodetypes')
  const info = res.body.items.find((i: any) => i.code === code)
  return Boolean(info && info.available)
}

function expectError(res: ApiResponse, codes: string[], label: string, status = 409) {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(codes, `${label} 错误码：${res.text}`).toContain(res.body.error.code)
}

async function getRun(code: string, runSeq: number): Promise<any> {
  const res = await admin().get(`/api/runs/${code}/${runSeq}`)
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body
}

async function waitTerminal(code: string, runSeq: number, timeoutMs = 15_000): Promise<any> {
  return waitFor(
    async () => {
      const run = await getRun(code, runSeq)
      return TERMINAL.includes(run.status) ? run : undefined
    },
    { timeoutMs, intervalMs: 80, label: `run ${code}/${runSeq}` },
  )
}

function singlePluginNodeDraft(typeCode: string, config: Record<string, unknown> = {}): any {
  return makeDraft({
    graph: {
      nodes: [{ nodeKey: 'n1', typeCode, title: typeCode, config }],
      edges: [],
      hooks: [],
    },
  })
}

describe('插件移除保护', () => {
  it('被已发布修订引用的插件 remove → 409 plugin.referenced_by_revision；删除作业后 remove → 204', async () => {
    const PKG = '@fixture/eps-plugin-ref'
    const release = buildOne(
      {
        name: PKG,
        version: '1.0.0',
        nodes: [echoNode('fixture.ref.echo', 'Ref Echo')],
      },
      'ref',
    )
    const installed = await expectOkInstall(release)
    expect(installed.activeVersion).toBe('1.0.0')

    const code = uniqueCode('plug-ref')
    const { revision } = await createPublishedJob(admin(), code, singlePluginNodeDraft('fixture.ref.echo', { message: 'hi' }))
    expect(revision.pluginPins[PKG], `修订应钉住 ${PKG}：${JSON.stringify(revision.pluginPins)}`).toEqual({
      version: '1.0.0',
      sha256: release.index.plugins[0]!.sha256,
    })

    const removeRef = await admin().post('/api/plugins/remove', { name: PKG })
    expectError(removeRef, ['plugin.referenced_by_revision'], '被修订引用时 remove')
    expect((await pluginInfo(PKG))?.activeVersion, '失败的 remove 不应卸载插件').toBe('1.0.0')

    // 插件节点在 test 运行中可执行
    const testRun = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(testRun.status, `test 运行：${describeResponse(testRun)}`).toBe(201)
    const finished = await waitTerminal(code, testRun.body.runSeq)
    expect(finished.status, `插件节点 test 运行应成功：${JSON.stringify(finished)}`).toBe('success')

    // 删除作业（禁用状态可直接删）→ 不再被修订引用 → remove 204
    const delJob = await admin().delete(`/api/jobs/${code}`)
    expect(delJob.status, `删除作业：${describeResponse(delJob)}`).toBe(204)
    const remove = await admin().post('/api/plugins/remove', { name: PKG })
    expect(remove.status, `删除作业后 remove：${describeResponse(remove)}`).toBe(204)
    expect(await pluginInfo(PKG), 'remove 后插件不应在列表').toBeFalsy()
    expect(await nodeAvailable('fixture.ref.echo'), 'remove 后节点应不可用').toBe(false)
  })
})

describe('运行中保护（active_runs）', () => {
  it('运行使用插件节点时 disable / rollback 切换 → 409 plugin.active_runs；结束运行后可操作', async () => {
    const PKG = '@fixture/eps-plugin-slow'
    const v1 = buildOne(
      { name: PKG, version: '1.0.0', nodes: [slowNode('fixture.slow.run', 'Slow v1')] },
      'slow1',
    )
    const v2 = buildOne(
      { name: PKG, version: '2.0.0', nodes: [slowNode('fixture.slow.run', 'Slow v2')] },
      'slow2',
    )
    expect((await expectOkInstall(v1)).activeVersion).toBe('1.0.0')
    const afterV2 = await expectOkInstall(v2)
    expect(afterV2.activeVersion, '安装 v2 不应静默切换 active').toBe('1.0.0')
    expect([...afterV2.installedVersions].sort()).toEqual(['1.0.0', '2.0.0'])

    const code = uniqueCode('plug-slow')
    await createPublishedJob(admin(), code, singlePluginNodeDraft('fixture.slow.run', { ms: 15000 }))
    const started = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(started.status, `real 运行：${describeResponse(started)}`).toBe(201)
    const runSeq = started.body.runSeq
    await waitFor(
      async () => {
        const run = await getRun(code, runSeq)
        return run.status === 'running' ? run : undefined
      },
      { timeoutMs: 6000, intervalMs: 80, label: 'real run running' },
    )

    const dis = await admin().post('/api/plugins/disable', { name: PKG })
    expectError(dis, ['plugin.active_runs'], '运行中 disable')
    const rb = await admin().post('/api/plugins/rollback', { name: PKG, version: '2.0.0' })
    expectError(rb, ['plugin.active_runs'], '运行中 rollback 切换')
    const rm = await admin().post('/api/plugins/remove', { name: PKG })
    expectError(rm, ['plugin.active_runs', 'plugin.referenced_by_revision'], '运行中 remove')

    // 停止运行 → 终态 cancelled，随后可 disable
    const stop = await admin().post(`/api/runs/${code}/${runSeq}/stop`, {})
    expect(stop.status, `stop：${describeResponse(stop)}`).toBe(200)
    const stopped = await waitTerminal(code, runSeq, 8000)
    expect(stopped.status, `停止后终态：${JSON.stringify(stopped)}`).toBe('cancelled')

    const disOk = await admin().post('/api/plugins/disable', { name: PKG })
    expect(disOk.status, `运行结束后 disable：${describeResponse(disOk)}`).toBe(200)
    expect(disOk.body.status).toBe('disabled')

    // enable → 激活 version 字段所示版本（disable 前 last active = 1.0.0）
    const enOk = await admin().post('/api/plugins/enable', { name: PKG })
    expect(enOk.status, describeResponse(enOk)).toBe(200)
    expect(enOk.body.activeVersion, 'disable 后 enable 应回到上次 active 版本').toBe('1.0.0')
    // rollback 显式切换到已安装的 2.0.0
    const rbOk = await admin().post('/api/plugins/rollback', { name: PKG, version: '2.0.0' })
    expect(rbOk.status, `运行结束后 rollback：${describeResponse(rbOk)}`).toBe(200)
    expect(rbOk.body.activeVersion).toBe('2.0.0')

    // 清理：删作业 → 卸载插件
    expect((await admin().delete(`/api/jobs/${code}`)).status).toBe(204)
    const rmOk = await admin().post('/api/plugins/remove', { name: PKG })
    expect(rmOk.status, `删除作业后 remove：${describeResponse(rmOk)}`).toBe(204)
  }, 40_000)
})

describe('修订钉住 provider 版本', () => {
  it('切换插件版本后 real 运行 409 plugin_version_mismatch；无关插件不阻塞；重发布/回滚后恢复', async () => {
    const PKG = '@fixture/eps-plugin-pin'
    const UNRELATED = '@fixture/eps-plugin-unrelated'
    const v1 = buildOne(
      { name: PKG, version: '1.0.0', nodes: [echoNode('fixture.pin.echo', 'Pin Echo v1')] },
      'pin1',
    )
    const v2 = buildOne(
      { name: PKG, version: '2.0.0', nodes: [echoNode('fixture.pin.echo', 'Pin Echo v2')] },
      'pin2',
    )
    expect((await expectOkInstall(v1)).activeVersion).toBe('1.0.0')
    expect((await expectOkInstall(v2)).activeVersion).toBe('1.0.0')

    const unrelated = buildOne(
      { name: UNRELATED, version: '1.0.0', nodes: [echoNode('fixture.unrelated.echo', 'Unrelated Echo')] },
      'unrelated',
    )
    expect((await expectOkInstall(unrelated)).activeVersion).toBe('1.0.0')

    const code = uniqueCode('plug-pin')
    const { revision } = await createPublishedJob(
      admin(),
      code,
      singlePluginNodeDraft('fixture.pin.echo', { message: 'pinned job' }),
    )
    expect(revision.pluginPins[PKG]).toEqual({ version: '1.0.0', sha256: v1.index.plugins[0]!.sha256 })
    expect(revision.pluginPins[UNRELATED], '未使用的插件不应进入 pluginPins').toBeUndefined()

    // active 1.0.0 + 无关插件已安装：real 运行成功
    const okRun = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(okRun.status, `钉住版本匹配时 real 运行：${describeResponse(okRun)}`).toBe(201)
    expect(okRun.body.revisionNo).toBe(1)
    expect((await waitTerminal(code, okRun.body.runSeq)).status).toBe('success')

    // 切换 active 到 2.0.0 → real 运行被拒 409 plugin_version_mismatch
    const switchV2 = await admin().post('/api/plugins/rollback', { name: PKG, version: '2.0.0' })
    expect(switchV2.status, `rollback v2：${describeResponse(switchV2)}`).toBe(200)
    expect(switchV2.body.activeVersion).toBe('2.0.0')
    const mismatch = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expectError(mismatch, ['plugin_version_mismatch'], '版本不匹配 real 运行')
    // 被拒的启动不产生运行记录
    const runsAfterReject = await admin().get(`/api/runs?jobCode=${code}&page=1&size=50`)
    expect(runsAfterReject.body.total, '409 拒绝不应创建运行记录').toBe(1)

    // test 模式跑当前 draft（当前 active v2 节点）仍允许
    const testRun = await admin().post(`/api/jobs/${code}/runs`, { mode: 'test', params: {} })
    expect(testRun.status, `test 模式不受版本钉住阻塞：${describeResponse(testRun)}`).toBe(201)
    expect((await waitTerminal(code, testRun.body.runSeq)).status).toBe('success')

    // 重新发布（当前 active v2）→ rev2 钉住 2.0.0 → real 运行恢复
    const repub = await admin().post(`/api/jobs/${code}/publish`, { message: 'repin to v2' })
    expect(repub.status, `republish：${describeResponse(repub)}`).toBe(200)
    expect(repub.body.revNo).toBe(2)
    expect(repub.body.pluginPins[PKG]).toEqual({ version: '2.0.0', sha256: v2.index.plugins[0]!.sha256 })
    const okRun2 = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(okRun2.status, `republish 后 real 运行：${describeResponse(okRun2)}`).toBe(201)
    expect(okRun2.body.revisionNo).toBe(2)
    expect((await waitTerminal(code, okRun2.body.runSeq)).status).toBe('success')

    // 回滚插件到 v1 → rev2（钉住 2.0.0）real 运行再次被拒
    const backV1 = await admin().post('/api/plugins/rollback', { name: PKG, version: '1.0.0' })
    expect(backV1.status, describeResponse(backV1)).toBe(200)
    const mismatch2 = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expectError(mismatch2, ['plugin_version_mismatch'], '回滚插件后 real 运行')

    // 恢复 active 2.0.0 → 可运行
    const againV2 = await admin().post('/api/plugins/rollback', { name: PKG, version: '2.0.0' })
    expect(againV2.status, describeResponse(againV2)).toBe(200)
    const okRun3 = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(okRun3.status, `恢复 active 版本后 real 运行：${describeResponse(okRun3)}`).toBe(201)
    expect((await waitTerminal(code, okRun3.body.runSeq)).status).toBe('success')

    // 停用插件 → real 运行被拒（plugin_unavailable / plugin_version_mismatch）
    const dis = await admin().post('/api/plugins/disable', { name: PKG })
    expect(dis.status, describeResponse(dis)).toBe(200)
    const unavailable = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expectError(unavailable, ['plugin_unavailable', 'plugin_version_mismatch'], '插件停用后 real 运行')
    const en = await admin().post('/api/plugins/enable', { name: PKG })
    expect(en.status, describeResponse(en)).toBe(200)
    expect(en.body.activeVersion).toBe('2.0.0')
    const okRun4 = await admin().post(`/api/jobs/${code}/runs`, { mode: 'real', params: {} })
    expect(okRun4.status, `重新启用后 real 运行：${describeResponse(okRun4)}`).toBe(201)
    expect((await waitTerminal(code, okRun4.body.runSeq)).status).toBe('success')

    // 清理
    expect((await admin().delete(`/api/jobs/${code}`)).status).toBe(204)
    expect((await admin().post('/api/plugins/remove', { name: PKG })).status).toBe(204)
    expect((await admin().post('/api/plugins/remove', { name: UNRELATED })).status).toBe(204)
  }, 60_000)
})
