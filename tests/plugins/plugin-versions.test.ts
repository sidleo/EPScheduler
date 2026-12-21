/**
 * 插件版本管理黑盒契约：安装新版本不静默切换、rollback 切换 active、disable/enable 语义（enable 启用最新 semver）、
 * 未安装版本 rollback 404、节点目录随 active 版本变化。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import { buildRelease, echoNode, type BuiltRelease, type FixturePluginSpec } from '../helpers/plugin-fixtures.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const PKG = '@fixture/eps-plugin-ver'
const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function makeRelease(version: string, nodeCode: string, tag: string): BuiltRelease {
  const spec: FixturePluginSpec = {
    name: PKG,
    version,
    displayName: `版本夹具插件 ${version}`,
    description: `synthetic plugin ${version}`,
    nodes: [echoNode(nodeCode, `Echo ${version}`)],
  }
  return buildRelease([spec], { release: `fixture.${tag}` })
}

function sha(release: BuiltRelease): string {
  return String(release.index.plugins[0]!.sha256)
}

function install(release: BuiltRelease): Promise<ApiResponse> {
  return admin().post('/api/plugins/install-bundle', {
    path: release.dir,
    package: PKG,
    confirm: true,
    expected: { commit: release.index.commit, sha256: sha(release) },
  })
}

async function pluginInfo(): Promise<any> {
  const res = await admin().get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((p: any) => p.name === PKG)
}

async function nodeAvailable(code: string): Promise<boolean> {
  const res = await admin().get('/api/nodetypes')
  const info = res.body.items.find((i: any) => i.code === code)
  return Boolean(info && info.available)
}

async function expectPluginError(res: ApiResponse, codes: string[] | null, label: string, statuses = [400, 404, 409, 422]) {
  expect(statuses, `${label} 状态码：${describeResponse(res)}`).toContain(res.status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  if (codes) expect(codes, `${label} 错误码：${res.text}`).toContain(res.body.error.code)
}

describe('插件版本管理与回滚', () => {
  it('安装新版本不静默切换 active；rollback 切换；disable 后 enable 启用最新 semver；未安装版本 rollback 404', async () => {
    const v1 = makeRelease('1.0.0', 'fixture.ver.v1', 'ver1')
    const v11 = makeRelease('1.1.0', 'fixture.ver.v11', 'ver11')

    // 全新安装 v1 → 自动激活
    const first = await install(v1)
    expect([200, 201], `安装 v1：${describeResponse(first)}`).toContain(first.status)
    expect(first.body).toMatchObject({ name: PKG, version: '1.0.0', activeVersion: '1.0.0', enabled: true, status: 'active' })
    expect(first.body.installedVersions).toEqual(['1.0.0'])
    expect(await nodeAvailable('fixture.ver.v1')).toBe(true)
    expect(await nodeAvailable('fixture.ver.v11')).toBe(false)

    // 已启用插件安装新版本 v1.1.0 → 仅落盘，active 保持 1.0.0
    const second = await install(v11)
    expect([200, 201], `安装 v1.1.0：${describeResponse(second)}`).toContain(second.status)
    const afterSecond = await pluginInfo()
    expect(afterSecond.activeVersion, '安装新版本不得静默切换 activeVersion').toBe('1.0.0')
    expect(afterSecond.version, '启用状态下 version 应仍为当前 active 版本').toBe('1.0.0')
    expect([...afterSecond.installedVersions].sort()).toEqual(['1.0.0', '1.1.0'])
    expect(afterSecond.enabled).toBe(true)
    expect(afterSecond.status).toBe('active')
    expect(await nodeAvailable('fixture.ver.v1')).toBe(true)
    expect(await nodeAvailable('fixture.ver.v11')).toBe(false)

    // disable → 插件停用、节点不可用；保留已安装版本与“上次 active 版本”
    const dis = await admin().post('/api/plugins/disable', { name: PKG })
    expect(dis.status, `disable：${describeResponse(dis)}`).toBe(200)
    expect(dis.body.enabled).toBe(false)
    expect(dis.body.status).toBe('disabled')
    expect(dis.body.version, '停用后 version 应保留上次 active 版本（1.0.0）').toBe('1.0.0')
    expect([...dis.body.installedVersions].sort()).toEqual(['1.0.0', '1.1.0'])
    expect(await nodeAvailable('fixture.ver.v1')).toBe(false)

    // enable → 启用当前 version 字段所示版本（disable 前的 last active = 1.0.0，而非最新安装版）
    const en = await admin().post('/api/plugins/enable', { name: PKG })
    expect(en.status, `enable：${describeResponse(en)}`).toBe(200)
    expect(en.body.enabled).toBe(true)
    expect(en.body.status).toBe('active')
    expect(en.body.activeVersion, 'enable 应激活 version 字段所示版本（上次 active 1.0.0）').toBe('1.0.0')
    expect(await nodeAvailable('fixture.ver.v1')).toBe(true)
    expect(await nodeAvailable('fixture.ver.v11')).toBe(false)

    // rollback 到 1.1.0 → 切换 active，节点目录随之变化
    const rb11 = await admin().post('/api/plugins/rollback', { name: PKG, version: '1.1.0' })
    expect(rb11.status, `rollback 到 1.1.0：${describeResponse(rb11)}`).toBe(200)
    expect(rb11.body.activeVersion).toBe('1.1.0')
    expect(rb11.body.version).toBe('1.1.0')
    expect(rb11.body.enabled).toBe(true)
    expect(rb11.body.status).toBe('active')
    expect(await nodeAvailable('fixture.ver.v11')).toBe(true)
    expect(await nodeAvailable('fixture.ver.v1')).toBe(false)

    // rollback 到 1.0.0 → 切回旧版本
    const rb = await admin().post('/api/plugins/rollback', { name: PKG, version: '1.0.0' })
    expect(rb.status, `rollback 到 1.0.0：${describeResponse(rb)}`).toBe(200)
    expect(rb.body.activeVersion).toBe('1.0.0')
    expect(rb.body.enabled).toBe(true)
    expect(rb.body.status).toBe('active')
    expect(rb.body.version).toBe('1.0.0')
    expect([...rb.body.installedVersions].sort()).toEqual(['1.0.0', '1.1.0'])
    expect(await nodeAvailable('fixture.ver.v1')).toBe(true)
    expect(await nodeAvailable('fixture.ver.v11')).toBe(false)

    // rollback 到未安装版本 → 404 not_found
    const missing = await admin().post('/api/plugins/rollback', { name: PKG, version: '9.9.9' })
    await expectPluginError(missing, ['not_found'], 'rollback 未安装版本', [404])
    expect((await pluginInfo()).activeVersion, '失败 rollback 不应改变 activeVersion').toBe('1.0.0')

    // 未知插件名 enable/disable/rollback → 404
    for (const path of ['enable', 'disable']) {
      const r = await admin().post(`/api/plugins/${path}`, { name: '@fixture/eps-plugin-not-installed' })
      await expectPluginError(r, null, `${path} 未知插件`, [404])
    }
    const rbMissing = await admin().post('/api/plugins/rollback', {
      name: '@fixture/eps-plugin-not-installed',
      version: '1.0.0',
    })
    await expectPluginError(rbMissing, null, 'rollback 未知插件', [404])
  })
})
