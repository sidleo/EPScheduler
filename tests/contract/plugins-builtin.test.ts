/**
 * 内置插件契约（12 内置，含 general、backfill、alerts、settings）：
 * - 列表顺序：general → nodes → assets → jobs → runs → backfill → alerts → scheduler → catalog → plugins → settings → admin → 外部 DB 插件按 name ASC
 * - 全部内置：builtin:true、version/activeVersion 与 installedVersions 对应各自版本（general 1.2.2，其余内核内置 1.0.0）、enabled:true/status active、source/error null、installedAt ISO、
 *   requires 暴露（默认声明数组；nodes/general/plugins 等按目录），permissions/nodes（general 除外为 []）
 * - general/nodes/plugins/settings canDisable:false 只读；assets/jobs/runs/backfill/alerts/scheduler/catalog/admin canDisable:true
 * - general 只读：enable/disable/rollback/remove 409 plugin.builtin_readonly；同名安装 409 plugin.builtin_name_reserved
 * - 外部插件 builtin:false/canDisable:true/requires []；system/info.plugins 与 active 条目数一致
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { buildRelease, echoNode } from '../helpers/plugin-fixtures.ts'
import {
  BUILTIN_COUNT,
  BUILTIN_NAMES,
  BUILTIN_SPECS,
  PLUGIN_INFO_KEYS,
} from '../helpers/builtin-plugins.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const BUILTIN = '@epscheduler/plugin-general'
const ADMIN = '@epscheduler/plugin-admin'
const BUILTIN_VERSION = '1.0.0'
const GENERAL_VERSION = '1.2.2'
const GENERAL_NODES: [string, string][] = [
  ['general.code', '代码'],
  ['general.command', '命令'],
  ['general.condition', '条件判断'],
  ['general.file_list', '列出文件'],
  ['general.file_read', '读取文件'],
  ['general.file_write', '写入文件'],
  ['general.foreach', '遍历调用作业'],
  ['general.glue', '字段映射'],
  ['general.http_request', 'HTTP 请求'],
  ['general.job_call', '调用作业'],
  ['general.noop', '空操作'],
  ['general.rows_transform', '表格行变换'],
  ['general.script', '脚本'],
]
const GENERAL_DESCRIPTION =
  '提供空操作、条件判断、字段映射、HTTP 请求、多语言代码与脚本（Python/JavaScript/TypeScript）、命令、文件读写、表格行变换及子作业调用等通用工作流节点'
const ADMIN_DESCRIPTION = '用户管理与审计查询'
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

async function listPlugins(): Promise<any[]> {
  const res = await admin().get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  expect(Array.isArray(res.body.items), `GET /api/plugins items：${res.text}`).toBe(true)
  return res.body.items
}

async function builtinEntry(): Promise<any> {
  const items = await listPlugins()
  const entry = items.find((p: any) => p.name === BUILTIN)
  expect(entry, `插件列表应包含内置 ${BUILTIN}：${JSON.stringify(items.map((p: any) => p.name))}`).toBeTruthy()
  return entry
}

async function activeInfoCount(): Promise<{ apiActive: number; infoPlugins: number }> {
  const items = await listPlugins()
  const info = await admin().get('/api/system/info')
  expect(info.status, describeResponse(info)).toBe(200)
  return { apiActive: items.filter((p: any) => p.status === 'active').length, infoPlugins: info.body.plugins }
}

async function generalNodeCatalog(): Promise<any[]> {
  const res = await admin().get('/api/nodetypes')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.filter((i: any) => String(i.code).startsWith('general.')).sort((a: any, b: any) => a.code.localeCompare(b.code))
}

describe('内置插件（12 个）：general 只读与完整内置目录', () => {
  it('/api/plugins 内置目录顺序/字段：12 个内置 general→nodes→assets→jobs→runs→backfill→alerts→scheduler→catalog→plugins→settings→admin（无 workspace/metadata 占位），requires/canDisable/字段准确', async () => {
    const items = await listPlugins()
    expect(items.length, '全新隔离实例应含 12 个内置').toBeGreaterThanOrEqual(BUILTIN_COUNT)
    expect(items.map((p: any) => p.name).slice(0, BUILTIN_COUNT), '内置顺序').toEqual(BUILTIN_NAMES)
    expect(items.find((p: any) => p.name === '@epscheduler/plugin-workspace'), '旧 workspace 内置应已移除').toBeFalsy()
    expect(items.filter((p: any) => p.builtin)).toHaveLength(BUILTIN_COUNT)

    // general 精确字段（保留原有节点/权限/描述）
    const general = items[0]
    expect(Object.keys(general).sort()).toEqual(PLUGIN_INFO_KEYS)
    expect(general).toMatchObject({
      name: BUILTIN,
      version: GENERAL_VERSION,
      activeVersion: GENERAL_VERSION,
      installedVersions: [GENERAL_VERSION],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '通用节点',
      description: GENERAL_DESCRIPTION,
      source: null,
      permissions: ['subprocess', 'network'],
      builtin: true,
      canDisable: false,
      requires: [],
    })
    expect(general.installedAt).toMatch(ISO)
    expect(general.installedAt).toBe(new Date(general.installedAt).toISOString())
    const expectedNodes = GENERAL_NODES.map(([code, displayName]) => ({ code, displayName })).sort((a, b) => a.code.localeCompare(b.code))
    expect([...general.nodes].sort((a: any, b: any) => a.code.localeCompare(b.code))).toEqual(expectedNodes)
    expect(general.nodes).toHaveLength(13)

    // admin 精确字段（description 保持）
    const adminEntry = items.find((p: any) => p.name === ADMIN)
    expect(adminEntry, '插件列表应含内置 admin').toBeTruthy()
    expect(Object.keys(adminEntry).sort()).toEqual(PLUGIN_INFO_KEYS)
    expect(adminEntry).toMatchObject({
      name: ADMIN,
      version: BUILTIN_VERSION,
      activeVersion: BUILTIN_VERSION,
      installedVersions: [BUILTIN_VERSION],
      enabled: true,
      status: 'active',
      error: null,
      displayName: '系统管理',
      description: ADMIN_DESCRIPTION,
      source: null,
      permissions: [],
      nodes: [],
      builtin: true,
      canDisable: true,
      requires: [],
    })
    expect(adminEntry.installedAt).toMatch(ISO)

    // 其余 7 个内置：字段/名称/canDisable/requires 按契约（permissions 空；alerts 额外提供 alerts.notify；source/error null；v1.0.0）
    for (const spec of BUILTIN_SPECS) {
      if (spec.name === BUILTIN || spec.name === ADMIN) continue
      const entry = items.find((p: any) => p.name === spec.name)
      expect(entry, `插件列表应含内置 ${spec.name}`).toBeTruthy()
      expect(Object.keys(entry).sort()).toEqual(PLUGIN_INFO_KEYS)
      expect(entry).toMatchObject({
        name: spec.name,
        version: BUILTIN_VERSION,
        activeVersion: BUILTIN_VERSION,
        installedVersions: [BUILTIN_VERSION],
        enabled: true,
        status: 'active',
        error: null,
        displayName: spec.displayName,
        source: null,
        permissions: [],
        nodes: spec.nodes ?? [],
        builtin: true,
        canDisable: spec.canDisable,
        requires: spec.requires,
      })
      expect(typeof entry.description, `${spec.name} description`).toBe('string')
      expect(entry.installedAt).toMatch(ISO)
    }

    // 只出现一条 general；返回副本（修改一个响应对象不影响下一次读取）
    expect(items.filter((p: any) => p.name === BUILTIN)).toHaveLength(1)
    general.nodes[0].displayName = 'mutated'
    general.permissions.push('mutated')
    general.requires.push('mutated')
    const again = await builtinEntry()
    expect(again.nodes[0].displayName).not.toBe('mutated')
    expect(again.permissions).toEqual(['subprocess', 'network'])
    expect(again.requires).toEqual([])

    // 节点目录与 general 一致
    const generalNodes = await generalNodeCatalog()
    expect(generalNodes.map((n: any) => n.code)).toEqual(GENERAL_NODES.map(([code]) => code))
    for (const node of generalNodes) {
      expect(node.available, `${node.code} 应可用`).toBe(true)
      expect(node.plugin).toEqual({ name: BUILTIN, version: GENERAL_VERSION })
    }
  })

  it('general（canDisable:false）enable/disable/rollback/remove → 409 plugin.builtin_readonly；条目/节点目录/启用状态不变', async () => {
    const before = await builtinEntry()
    const beforeCatalog = await generalNodeCatalog()
    for (const [path, body] of [
      ['/api/plugins/disable', { name: BUILTIN }],
      ['/api/plugins/enable', { name: BUILTIN }],
      ['/api/plugins/rollback', { name: BUILTIN, version: GENERAL_VERSION }],
      ['/api/plugins/remove', { name: BUILTIN }],
    ] as const) {
      const res = await admin().post(path, body)
      expectErr(res, 409, 'plugin.builtin_readonly', `POST ${path} 内置插件`)
      expect(res.body.error.message, `${path} message`).toBe('内置插件不能启用、停用、切换版本或卸载')
    }
    const after = await builtinEntry()
    expect(after).toEqual(before)
    expect(after.enabled).toBe(true)
    expect(after.status).toBe('active')
    const afterCatalog = await generalNodeCatalog()
    expect(afterCatalog.map((n: any) => ({ code: n.code, available: n.available, plugin: n.plugin }))).toEqual(
      beforeCatalog.map((n: any) => ({ code: n.code, available: n.available, plugin: n.plugin })),
    )
    const info = await admin().get('/api/system/info')
    expect(info.body.plugins).toBeGreaterThanOrEqual(BUILTIN_COUNT)
  })

  it('安装同名 general 包被拒（409 plugin.builtin_name_reserved）且不覆盖/不新增同项、节点目录不变', async () => {
    const shadow = buildRelease(
      [
        {
          name: BUILTIN,
          version: '9.9.9',
          displayName: '伪造的内置通用节点',
          description: 'should never be installed',
          nodes: [echoNode('fixture.shadow.general', 'Shadow General')],
        },
      ],
      { release: 'shadow.9.9.9' },
    )
    try {
      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: shadow.dir })
      expect(resolved.status, `resolve 同名内置包：${describeResponse(resolved)}`).toBe(200)
      const cand = resolved.body.plugins.find((p: any) => p.name === BUILTIN)
      expect(cand).toBeTruthy()
      const install = await admin().post('/api/plugins/install-bundle', {
        path: shadow.dir,
        package: BUILTIN,
        confirm: true,
        expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
      })
      expectErr(install, 409, 'plugin.builtin_name_reserved', '安装同名内置包')
      expect(install.body.error.message).toContain('built-in plugin')

      const entry = await builtinEntry()
      expect(entry.version).toBe(GENERAL_VERSION)
      expect(entry.builtin).toBe(true)
      expect(entry.canDisable).toBe(false)
      expect(entry.nodes).toHaveLength(13)
      expect(entry.nodes.some((n: any) => n.code === 'fixture.shadow.general')).toBe(false)
      const items = await listPlugins()
      expect(items.filter((p: any) => p.name === BUILTIN)).toHaveLength(1)

      const nodes = await admin().get('/api/nodetypes')
      expect(nodes.body.items.some((i: any) => i.code === 'fixture.shadow.general')).toBe(false)
      const generalNodes = await generalNodeCatalog()
      expect(generalNodes).toHaveLength(13)
      for (const n of generalNodes) expect(n.plugin).toEqual({ name: BUILTIN, version: GENERAL_VERSION })

      const versions = await admin().get('/api/plugins')
      const builtin = versions.body.items.find((p: any) => p.name === BUILTIN)
      expect(builtin.installedVersions).toEqual([GENERAL_VERSION])
    } finally {
      rmSync(shadow.dir, { recursive: true, force: true })
    }
  })

  it('外部插件条目 builtin:false/canDisable:true/requires []；安装/停用/启用/卸载外部不影响内置；system/info.plugins 与 active 条目数一致', async () => {
    const extName = '@fixture/eps-plugin-builtin-ext'
    const extVersion = '1.0.0'
    const fixture = buildRelease(
      [{ name: extName, version: extVersion, displayName: '外部夹具插件', nodes: [echoNode('fixture.builtin.ext.echo', 'Builtin Ext Echo')] }],
      { release: 'fixture.builtin.ext.1' },
    )
    try {
      const beforeItems = await listPlugins()
      expect(beforeItems.map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      const beforeBuiltin = beforeItems[0]
      let counts = await activeInfoCount()
      expect(counts.apiActive, '初始 12 个内置 active').toBe(BUILTIN_COUNT)
      expect(counts.infoPlugins, 'system/info.plugins 应包含内置 active 计数').toBe(counts.apiActive)

      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: fixture.dir })
      expect(resolved.status, describeResponse(resolved)).toBe(200)
      const cand = resolved.body.plugins.find((p: any) => p.name === extName)
      expect(cand).toBeTruthy()
      const installed = await admin().post('/api/plugins/install-bundle', {
        path: fixture.dir, package: extName, confirm: true,
        expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
      })
      expect([200, 201], `安装外部夹具：${describeResponse(installed)}`).toContain(installed.status)
      const afterInstall = await listPlugins()
      expect(afterInstall.map((p: any) => p.name)).toEqual([...BUILTIN_NAMES, extName])
      const ext = afterInstall.find((p: any) => p.name === extName)
      expect(ext, '外部插件条目').toBeTruthy()
      expect(Object.keys(ext).sort()).toEqual(PLUGIN_INFO_KEYS)
      expect(ext).toMatchObject({
        name: extName,
        version: extVersion,
        activeVersion: extVersion,
        installedVersions: [extVersion],
        enabled: true,
        status: 'active',
        builtin: false,
        canDisable: true,
        requires: [],
      })
      expect(ext.source, '外部插件应有来源（非 null）').not.toBeNull()
      expect(Array.isArray(ext.nodes)).toBe(true)
      expect(afterInstall[0], '内置条目不受外部安装影响').toEqual(beforeBuiltin)
      counts = await activeInfoCount()
      expect(counts.apiActive, '12 内置 + 外部 active').toBe(BUILTIN_COUNT + 1)
      expect(counts.infoPlugins).toBe(counts.apiActive)

      // 停用外部 → 仅外部 disabled；内置保持 active，system/info 回到 12
      const dis = await admin().post('/api/plugins/disable', { name: extName })
      expect(dis.status, `停用外部插件：${describeResponse(dis)}`).toBe(200)
      const afterDisable = await listPlugins()
      expect(afterDisable[0]).toEqual(beforeBuiltin)
      expect(afterDisable.find((p: any) => p.name === extName)).toMatchObject({ enabled: false, status: 'disabled', builtin: false, canDisable: true })
      counts = await activeInfoCount()
      expect(counts.apiActive).toBe(BUILTIN_COUNT)
      expect(counts.infoPlugins).toBe(BUILTIN_COUNT)
      expectErr(await admin().post('/api/plugins/disable', { name: BUILTIN }), 409, 'plugin.builtin_readonly', '外部停用后 general 仍只读')

      // 启用外部 → active 13；卸载外部 → 回到仅 12 内置
      const en = await admin().post('/api/plugins/enable', { name: extName })
      expect(en.status, describeResponse(en)).toBe(200)
      counts = await activeInfoCount()
      expect(counts.apiActive).toBe(BUILTIN_COUNT + 1)
      expect(counts.infoPlugins).toBe(BUILTIN_COUNT + 1)

      const rm = await admin().post('/api/plugins/remove', { name: extName })
      expect(rm.status, `卸载外部插件：${describeResponse(rm)}`).toBe(204)
      const afterRemove = await listPlugins()
      expect(afterRemove.map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect(afterRemove[0]).toEqual(beforeBuiltin)
      counts = await activeInfoCount()
      expect(counts.apiActive).toBe(BUILTIN_COUNT)
      expect(counts.infoPlugins).toBe(BUILTIN_COUNT)
    } finally {
      try {
        await admin().post('/api/plugins/disable', { name: extName })
      } catch {
        /* ignore */
      }
      try {
        await admin().post('/api/plugins/remove', { name: extName })
      } catch {
        /* ignore */
      }
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  })
})
