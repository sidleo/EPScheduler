/**
 * 细粒度内置插件拆分契约（task-66 / task-69）：
 * - 内置 12：general→nodes→assets→jobs→runs→backfill→alerts→scheduler→catalog→plugins→settings→admin → 外部按 name
 * - PluginInfo 含 requires（16 字段）；GET /api/plugins read（匿名 401、四角色 200）、写 admin-only
 * - 依赖启停：缺依赖 enable → 409 plugin.dependency_unavailable {name,requires,missing}；
 *   被依赖 disable → 409 plugin.required_by {name,id,dependents}（不级联）
 * - 内置启停持久化（migration v2 builtin_plugin_state）：重启恢复；不写 plugins/plugin_versions；旧 v2 'user accounts' 兼容保留旧表
 * - 同 id 外部替换：内置停用释放 id → 外部不同包名同派生 id 安装 active；重启保持；内置启用冲突 409 plugin.extension_id_conflict；
 *   外部停用/卸载后恢复内置；同名内置包仍 409 plugin.builtin_name_reserved
 * - 路由分组：assets/jobs/runs/catalog 各自宿主路由停用后全 404 not_found、恢复后正常；内核壳始终可用
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { createAccount, type TestAccount } from '../helpers/accounts.ts'
import { buildRelease, echoNode } from '../helpers/plugin-fixtures.ts'
import { buildExtensionFixture, installExtensionFixture, type ExtensionFixture } from '../helpers/extension-fixtures.ts'
import {
  BUILTIN_BY_NAME,
  BUILTIN_COUNT,
  BUILTIN_NAMES,
  BUILTIN_SPECS,
  PLUGIN_INFO_KEYS,
} from '../helpers/builtin-plugins.ts'
import { singleNoopDraft, uniqueCode } from '../helpers/fixtures.ts'
import { REPO_ROOT, startInstance, type ServerInstance } from '../helpers/harness.ts'
import { adminOf, serverOf, useIsolatedServer } from '../helpers/suite.ts'
import { createPublishedJob } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const NODES = '@epscheduler/plugin-nodes'
const ASSETS = '@epscheduler/plugin-assets'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const BACKFILL = '@epscheduler/plugin-backfill'
const ALERTS = '@epscheduler/plugin-alerts'
const SETTINGS = '@epscheduler/plugin-settings'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const CATALOG = '@epscheduler/plugin-catalog'
const PLUGINS = '@epscheduler/plugin-plugins'
const ADMIN = '@epscheduler/plugin-admin'
const GENERAL = '@epscheduler/plugin-general'
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

async function listPlugins(client: ApiClient = admin()): Promise<any[]> {
  const res = await client.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items
}

async function pluginByName(name: string, client: ApiClient = admin()): Promise<any> {
  return (await listPlugins(client)).find((p: any) => p.name === name)
}

async function setEnabled(client: ApiClient, name: string, enabled: boolean): Promise<ApiResponse> {
  return client.post(`/api/plugins/${enabled ? 'enable' : 'disable'}`, { name })
}

async function restoreBuiltins(client: ApiClient): Promise<void> {
  for (const name of [NODES, ASSETS, JOBS, RUNS, BACKFILL, ALERTS, SCHEDULER, CATALOG, PLUGINS, SETTINGS, ADMIN]) {
    try {
      const entry = await pluginByName(name, client)
      if (entry && entry.canDisable && !entry.enabled) await setEnabled(client, name, true)
    } catch {
      /* best effort */
    }
  }
}

describe('细粒度内置插件（12 个）与依赖启停/持久化/替换', () => {
  it('目录/字段/requires：12 内置顺序 general→nodes→assets→jobs→runs→backfill→alerts→scheduler→catalog→plugins→settings→admin，无 workspace；GET /api/plugins 四角色 read+匿名 401+写 admin；canDisable/rollback/remove/同名拒绝', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const operator = await createAccount(admin(), 'operator')
    const editor = await createAccount(admin(), 'editor')
    const anon = admin().anonymous()

    expectErr(await anon.get('/api/plugins'), 401, 'unauthenticated', '匿名 GET /api/plugins')
    for (const [label, client] of [['admin', admin()], ['viewer', viewer.client], ['operator', operator.client], ['editor', editor.client]] as const) {
      const res = await client.get('/api/plugins')
      expect(res.status, `${label} GET /api/plugins：${describeResponse(res)}`).toBe(200)
      expect(res.body.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name), `${label} 12 内置顺序`).toEqual(BUILTIN_NAMES)
      expect(res.body.items.find((p: any) => p.name === '@epscheduler/plugin-workspace'), 'workspace 已移除').toBeFalsy()
      for (const spec of BUILTIN_SPECS) {
        const entry = res.body.items.find((p: any) => p.name === spec.name)
        expect(entry, `${label} 看到 ${spec.name}`).toBeTruthy()
        expect(Object.keys(entry).sort(), `${spec.name} 16 字段含 requires`).toEqual(PLUGIN_INFO_KEYS)
        expect(entry).toMatchObject({
          name: spec.name,
          version: spec.version ?? '1.0.0',
          activeVersion: spec.version ?? '1.0.0',
          installedVersions: [spec.version ?? '1.0.0'],
          enabled: true,
          status: 'active',
          error: null,
          displayName: spec.displayName,
          source: null,
          builtin: true,
          canDisable: spec.canDisable,
          requires: spec.requires,
        })
        expect(entry.installedAt).toMatch(ISO)
        if (spec.name === GENERAL) {
          expect(entry.permissions).toEqual(['subprocess', 'network'])
          expect(entry.nodes).toHaveLength(13)
          expect(typeof entry.description).toBe('string')
        } else {
          expect(entry.permissions).toEqual([])
          expect(entry.nodes).toEqual(spec.nodes ?? [])
          expect(typeof entry.description).toBe('string')
        }
      }
      expect(res.body.items.filter((p: any) => p.builtin)).toHaveLength(BUILTIN_COUNT)
    }

    // 系统计数：info.plugins 含 12 个 active 内置；stats.plugins 仅外部 DB 行（0）
    expect((await admin().get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
    expect((await admin().get('/api/system/stats')).body.plugins).toBe(0)

    // 非 admin 写操作全部 403 forbidden；匿名 401
    for (const [path, body] of [
      ['/api/plugins/disable', { name: JOBS }],
      ['/api/plugins/enable', { name: JOBS }],
      ['/api/plugins/rollback', { name: JOBS, version: '1.0.0' }],
      ['/api/plugins/remove', { name: JOBS }],
    ] as const) {
      expectErr(await anon.post(path, body), 401, 'unauthenticated', `匿名 POST ${path}`)
      for (const [role, account] of [['viewer', viewer], ['operator', operator], ['editor', editor]] as const) {
        expectErr(await account.client.post(path, body), 403, 'forbidden', `${role} POST ${path}`)
      }
    }

    // canDisable:false 只读内置（general/nodes/plugins/settings）：enable/disable/rollback/remove 均 409 builtin_readonly
    for (const name of [GENERAL, NODES, PLUGINS, SETTINGS]) {
      for (const [path, body] of [
        ['/api/plugins/enable', { name }],
        ['/api/plugins/disable', { name }],
        ['/api/plugins/rollback', { name, version: '1.0.0' }],
        ['/api/plugins/remove', { name }],
      ] as const) {
        const res = await admin().post(path, body)
        expectErr(res, 409, 'plugin.builtin_readonly', `只读内置 ${name} ${path}`)
        expect(res.body.error.message).toBe('内置插件不能启用、停用、切换版本或卸载')
      }
    }
    // 可停用内置的 rollback/remove 仍 409 builtin_readonly（不改变启用状态）
    for (const name of [ADMIN, ASSETS, JOBS, RUNS, BACKFILL, ALERTS, SCHEDULER, CATALOG]) {
      for (const [path, body] of [
        ['/api/plugins/rollback', { name, version: '1.0.0' }],
        ['/api/plugins/remove', { name }],
      ] as const) {
        expectErr(await admin().post(path, body), 409, 'plugin.builtin_readonly', `可停用内置 ${name} ${path}`)
      }
      expect((await pluginByName(name)).enabled, `rollback/remove 失败不改 ${name} 状态`).toBe(true)
    }

    // 同名内置包安装（jobs 9.9.9 伪造包）→ 409 plugin.builtin_name_reserved，不覆盖、不写 DB
    const shadow = buildRelease(
      [{ name: JOBS, version: '9.9.9', displayName: '伪造作业管理', description: 'x', nodes: [echoNode('fixture.shadow.jobs', 'Shadow Jobs')] }],
      { release: 'shadow.jobs.9.9.9' },
    )
    try {
      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: shadow.dir })
      expect(resolved.status, describeResponse(resolved)).toBe(200)
      const cand = resolved.body.plugins.find((p: any) => p.name === JOBS)
      expect(cand).toBeTruthy()
      const install = await admin().post('/api/plugins/install-bundle', {
        path: shadow.dir, package: JOBS, confirm: true,
        expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
      })
      expectErr(install, 409, 'plugin.builtin_name_reserved', '安装同名 jobs 9.9.9')
      expect((await pluginByName(JOBS)).version).toBe('1.0.0')
      expect((await listPlugins()).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect((await admin().get('/api/system/stats')).body.plugins).toBe(0)
      expect((await admin().get('/api/nodetypes')).body.items.some((i: any) => i.code === 'fixture.shadow.jobs')).toBe(false)
    } finally {
      rmSync(shadow.dir, { recursive: true, force: true })
    }
  })

  it('依赖启停与路由分组：被依赖 disable → 409 plugin.required_by(details.dependents) 不级联；按序 scheduler→runs→jobs→assets 成功；缺依赖 enable → 409 plugin.dependency_unavailable(details.missing)；各组路由 404/恢复，内核壳保持', async () => {
    const viewer = await createAccount(admin(), 'viewer')
    const anon = admin().anonymous()
    let changed = false
    try {
      // 被依赖时拦截（不级联，所有仍 active）
      const disJobsBlocked = await setEnabled(admin(), JOBS, false)
      expectErr(disJobsBlocked, 409, 'plugin.required_by', 'jobs 被 runs/scheduler 依赖时停用')
      expect(disJobsBlocked.body.error.details).toMatchObject({ name: JOBS, id: 'jobs' })
      expect(Array.isArray(disJobsBlocked.body.error.details.dependents)).toBe(true)
      expect(JSON.stringify(disJobsBlocked.body.error.details.dependents)).toMatch(/runs/)
      expect(JSON.stringify(disJobsBlocked.body.error.details.dependents)).toMatch(/scheduler/)
      const disRunsBlocked = await setEnabled(admin(), RUNS, false)
      expectErr(disRunsBlocked, 409, 'plugin.required_by', 'runs 被 scheduler 依赖时停用')
      expect(disRunsBlocked.body.error.details.id).toBe('runs')
      expect(JSON.stringify(disRunsBlocked.body.error.details.dependents)).toMatch(/scheduler/)
      const disAssetsBlocked = await setEnabled(admin(), ASSETS, false)
      expectErr(disAssetsBlocked, 409, 'plugin.required_by', 'assets 被 jobs/runs 依赖时停用')
      expect(disAssetsBlocked.body.error.details.id).toBe('assets')
      expect(JSON.stringify(disAssetsBlocked.body.error.details.dependents)).toMatch(/jobs/)
      expect((await pluginByName(JOBS)).enabled).toBe(true)
      expect((await pluginByName(RUNS)).enabled).toBe(true)
      expect((await pluginByName(ASSETS)).enabled).toBe(true)
      expect((await pluginByName(SCHEDULER)).enabled).toBe(true)

      // 按依赖链停用：scheduler → backfill → runs → jobs → assets
      expect((await setEnabled(admin(), SCHEDULER, false)).status).toBe(200)
      changed = true
      expect((await setEnabled(admin(), BACKFILL, false)).status).toBe(200)
      expect((await setEnabled(admin(), RUNS, false)).status).toBe(200)
      expect((await setEnabled(admin(), JOBS, false)).status).toBe(200)
      expect((await pluginByName(JOBS)).status).toBe('disabled')
      expect((await pluginByName(JOBS)).enabled).toBe(false)
      expect((await admin().get('/api/system/info')).body.plugins).toBe(8)
      // 业务路由：jobs/runs 组 404；assets/catalog/nodes 仍可用
      for (const [method, path, body] of [
        ['GET', '/api/jobs', undefined],
        ['POST', '/api/jobs', { code: uniqueCode('nope'), name: 'nope' }],
        ['POST', `/api/jobs/whatever/validate`, {}],
        ['POST', `/api/transfer/import/preview`, { yaml: '' }],
        ['POST', '/webhook/any-token', {}],
        ['POST', '/api/webhooks/any-token', {}],
        ['GET', '/api/runs', undefined],
        ['GET', '/api/runs/x/1', undefined],
      ] as const) {
        expectErr(await admin().request(method as any, path, { body }), 404, 'not_found', `jobs/runs 停用后 admin ${method} ${path}`)
      }
      expectErr(await viewer.client.get('/api/jobs'), 404, 'not_found', 'jobs 停用后 viewer GET jobs')
      expectErr(await anon.get('/api/jobs'), 404, 'not_found', 'jobs 停用后匿名 GET jobs')
      // assets/catalog 仍启用：assets/code 可访问（task-104：cap read，viewer 可访问自己个人目录；不存在的文件 404 asset_not_found；缺 path 400 非 404）；nodetypes 200
      expectErr(await viewer.client.get('/api/assets/code?path=jobs/x.py'), 404, 'asset_not_found', 'assets 仍启用时 viewer 读自己个人目录不存在文件')
      expect((await admin().get('/api/assets/code')).status, 'assets/code 路由存在（缺 path 400 而非 404）').toBe(400)
      expect((await viewer.client.get('/api/nodetypes')).status).toBe(200)
      expect((await viewer.client.get('/api/nodetypes/general.noop')).status).toBe(200)
      expect((await viewer.client.get('/api/runtime-environments')).status).toBe(200)

      // 停用 assets → assets/code 404；catalog 仍 200
      expect((await setEnabled(admin(), ASSETS, false)).status).toBe(200)
      expectErr(await admin().get('/api/assets/code?path=jobs/x.py'), 404, 'not_found', 'assets 停用后 admin GET assets/code')
      expectErr(await admin().put('/api/assets/code', { path: 'jobs/x.py', content: 'x', expectedSha256: null }), 404, 'not_found', 'assets 停用后 admin PUT assets/code')
      expect((await viewer.client.get('/api/nodetypes')).status).toBe(200)

      // 停用 catalog → nodetypes*/runtime-environments 404；nodes/general/plugins/admin 仍启用
      expect((await setEnabled(admin(), CATALOG, false)).status).toBe(200)
      expectErr(await viewer.client.get('/api/nodetypes'), 404, 'not_found', 'catalog 停用后 GET nodetypes')
      expectErr(await admin().get('/api/nodetypes/general.noop'), 404, 'not_found', 'catalog 停用后 GET nodetypes/:code')
      expectErr(await viewer.client.get('/api/runtime-environments'), 404, 'not_found', 'catalog 停用后 GET runtime-environments')

      // 缺依赖 enable 错误：jobs 缺少 assets（missing 仅 assets）；runs 缺 assets/jobs；scheduler 缺 jobs/runs
      const enJobsMissing = await setEnabled(admin(), JOBS, true)
      expectErr(enJobsMissing, 409, 'plugin.dependency_unavailable', '缺 assets 启用 jobs')
      expect(enJobsMissing.body.error.details).toMatchObject({ name: JOBS, requires: ['nodes', 'assets'] })
      expect(enJobsMissing.body.error.details.missing).toEqual(['assets'])
      const enRunsMissing = await setEnabled(admin(), RUNS, true)
      expectErr(enRunsMissing, 409, 'plugin.dependency_unavailable', '缺 assets/jobs 启用 runs')
      expect(enRunsMissing.body.error.details.missing).toEqual(expect.arrayContaining(['assets', 'jobs']))
      const enSchedMissing = await setEnabled(admin(), SCHEDULER, true)
      expectErr(enSchedMissing, 409, 'plugin.dependency_unavailable', '缺 jobs/runs 启用 scheduler')
      expect(enSchedMissing.body.error.details.missing).toEqual(expect.arrayContaining(['jobs', 'runs']))
      expect((await pluginByName(JOBS)).enabled).toBe(false)
      expect((await pluginByName(RUNS)).enabled).toBe(false)
      expect((await pluginByName(SCHEDULER)).enabled).toBe(false)

      // 内核壳与只读控制面在下游全部停用时正常：health/auth/plugins/ext/system info|stats、admin users/audits
      expect((await anon.get('/api/health')).status).toBe(200)
      expect((await admin().get('/api/auth/me')).status).toBe(200)
      expect((await admin().get('/api/plugins')).status).toBe(200)
      expect((await viewer.client.get('/api/ext/ui')).status).toBe(200)
      const info = await admin().get('/api/system/info')
      expect(info.status, describeResponse(info)).toBe(200)
      expect(info.body.plugins, '12 - scheduler/backfill/runs/jobs/assets/catalog = 6（general/nodes/alerts/plugins/settings/admin）').toBe(6)
      expect((await admin().get('/api/system/stats')).body.plugins).toBe(0)
      expect((await admin().get('/api/users')).status).toBe(200)
      expect((await admin().get('/api/system/audits')).status).toBe(200)

      // 按依赖顺序恢复：catalog(仅 requires nodes) → assets → jobs → runs → scheduler
      expect((await setEnabled(admin(), CATALOG, true)).status).toBe(200)
      expect((await viewer.client.get('/api/nodetypes')).status).toBe(200)
      expect((await setEnabled(admin(), ASSETS, true)).status).toBe(200)
      expect((await admin().get('/api/assets/code')).status).not.toBe(404)
      expect((await setEnabled(admin(), JOBS, true)).status).toBe(200)
      expect((await viewer.client.get('/api/jobs')).status).toBe(200)
      expect((await setEnabled(admin(), RUNS, true)).status).toBe(200)
      expect((await viewer.client.get('/api/runs')).status).toBe(200)
      expect((await setEnabled(admin(), BACKFILL, true)).status).toBe(200)
      expect((await setEnabled(admin(), SCHEDULER, true)).status).toBe(200)
      changed = false
      expect((await admin().get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
      // catalog 插件停用被 jobs 的 web:job-editor（组件 requires api:catalog）阻止；先关闭该组件后可停用/启用，再恢复组件
      const disCatalogBlocked = await setEnabled(admin(), CATALOG, false)
      expectErr(disCatalogBlocked, 409, 'plugin.required_by', 'jobs web:job-editor 启用时 catalog 被组件依赖阻止')
      expect(disCatalogBlocked.body.error.details.componentDependents).toEqual(expect.arrayContaining([{ plugin: JOBS, component: 'web:job-editor' }]))
      const disEditor = await admin().post('/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })
      expect(disEditor.status, `关闭 jobs web:job-editor：${describeResponse(disEditor)}`).toBe(200)
      expect((await setEnabled(admin(), CATALOG, false)).status).toBe(200)
      expect((await setEnabled(admin(), CATALOG, true)).status).toBe(200)
      expect((await admin().post('/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
    } finally {
      await restoreBuiltins(admin())
    }
  })

  it('启停持久化 + migration v2：builtin_plugin_state 记录状态、重启恢复（含依赖链）；无内置 rows 于 plugins/plugin_versions；旧 v2 user accounts 行兼容并保留旧表', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-fine-grained-'))
    let inst: ServerInstance | undefined
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      // 默认全部 active 12
      expect((await ac.get('/api/plugins')).body.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      // 停用链 scheduler→backfill→runs→jobs→assets + catalog + admin（保留 general/nodes/alerts/plugins/settings）
      for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS, ASSETS, CATALOG, ADMIN]) {
        const res = await setEnabled(ac, name, false)
        expect(res.status, `停用 ${name}：${describeResponse(res)}`).toBe(200)
      }
      expect((await ac.get('/api/system/info')).body.plugins).toBe(5)
      expect((await ac.get('/api/system/stats')).body.plugins).toBe(0)
      await inst.stop()
      inst = undefined

      // 检查 DB：migration v2、builtin_plugin_state 行、无内置写 plugins/plugin_versions
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const migrations = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as any[]
          expect(migrations.map((m: any) => Number(m.version))).toEqual([1, 2, 3, 4, 5])
          expect(String(migrations[1].name)).toContain('builtin plugin state')
          const cols = (db.prepare("PRAGMA table_info('builtin_plugin_state')").all() as any[]).map((c: any) => String(c.name))
          expect(cols.sort()).toEqual(['enabled', 'name', 'updated_at'])
          const rows = db.prepare('SELECT name, enabled FROM builtin_plugin_state').all() as any[]
          const stateMap = new Map(rows.map((r: any) => [String(r.name), Number(r.enabled)]))
          for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS, ASSETS, CATALOG, ADMIN]) {
            expect(stateMap.get(name), `builtin_plugin_state ${name}=0`).toBe(0)
          }
          // 不写内置行到 plugins/plugin_versions
          const pluginNames = (db.prepare('SELECT name FROM plugins').all() as any[]).map((r: any) => String(r.name))
          expect(pluginNames.filter((n) => n.startsWith('@epscheduler/'))).toEqual([])
          const versionNames = (db.prepare('SELECT name FROM plugin_versions').all() as any[]).map((r: any) => String(r.name))
          expect(versionNames.filter((n) => n.startsWith('@epscheduler/'))).toEqual([])
        } finally {
          db.close()
        }
      }

      // 重启同 dataDir：持久化状态恢复
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const items = (await ac.get('/api/plugins')).body.items
      for (const name of BUILTIN_NAMES) {
        const expectedEnabled = !( [SCHEDULER, BACKFILL, RUNS, JOBS, ASSETS, CATALOG, ADMIN] as string[]).includes(name)
        expect(items.find((p: any) => p.name === name), `${name} 重启后状态`).toMatchObject({ enabled: expectedEnabled, status: expectedEnabled ? 'active' : 'disabled' })
      }
      expect((await ac.get('/api/system/info')).body.plugins).toBe(5)
      expect((await ac.get('/api/jobs')).status).toBe(404)
      expect((await ac.get('/api/runs')).status).toBe(404)
      expect((await ac.get('/api/nodetypes')).status).toBe(404)
      expect((await ac.get('/api/users')).status).toBe(404)
      expect((await ac.get('/api/auth/me')).status).toBe(200)
      expect((await ac.get('/api/plugins')).status).toBe(200)
      expect((await ac.get('/api/ext/ui')).status).toBe(200)
      expect((await ac.get('/api/system/info')).status).toBe(200)
      expect((await ac.get('/api/health')).status).toBe(200)
      // 缺依赖启用错误在重启后同样生效
      expectErr(await setEnabled(ac, JOBS, true), 409, 'plugin.dependency_unavailable', '重启后缺 assets 启用 jobs')
      // 按序重新启用并确认状态落库
      // jobs 的 web:job-editor 启用组件 requires api:catalog，因此先启用 catalog 再启用 jobs
      for (const name of [ASSETS, CATALOG, JOBS, RUNS, BACKFILL, SCHEDULER, ADMIN]) {
        expect((await setEnabled(ac, name, true)).status, `启用 ${name}`).toBe(200)
      }
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await ac.get('/api/users')).status).toBe(200)
      await inst.stop()
      inst = undefined

      // 模拟旧库：schema_migrations 有旧 v2 'user accounts' 行 + user_accounts 表（无 builtin_plugin_state）；重启迁移应补齐新表/改标签并保留旧表与数据
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          db.exec('DROP TABLE builtin_plugin_state')
          db.exec("UPDATE schema_migrations SET name = 'user accounts' WHERE version = 2")
          db.exec('CREATE TABLE user_accounts (id TEXT PRIMARY KEY, user_id INTEGER, name TEXT)')
          db.exec("INSERT INTO user_accounts (id, user_id, name) VALUES ('acct_legacy_0000000000000000', 1, 'legacy')")
        } finally {
          db.close()
        }
      }
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      // 旧 v2 名称不抑制当前 v2 DDL：builtin_plugin_state 重建 + schema_migrations[2] 重命名，旧 user_accounts 保留
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const migrations = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as any[]
          expect(migrations.map((m: any) => Number(m.version))).toEqual([1, 2, 3, 4, 5])
          expect(String(migrations[1].name)).toBe('builtin plugin state')
          const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as any[]).map((r: any) => String(r.name))
          expect(tables).toContain('builtin_plugin_state')
          expect(tables).toContain('user_accounts')
          const legacy = db.prepare('SELECT id FROM user_accounts').all() as any[]
          expect(legacy.map((r: any) => String(r.id))).toEqual(['acct_legacy_0000000000000000'])
        } finally {
          db.close()
        }
      }
      // 旧库无 builtin 状态 → 默认全部启用；数据保留、登录/路由正常
      expect((await ac.get('/api/plugins')).body.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect((await ac.get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
      expect((await ac.get('/api/users')).status).toBe(200)
      expect((await ac.get('/api/auth/me')).status).toBe(200)
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await ac.get('/api/nodetypes')).status).toBe(200)
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('同 id 替换：启用中安装同 id 外部被拒 plugin.extension_id_conflict；停用依赖链后外部 @fixture/plugin-jobs (id jobs) 激活接管；重启保持；内置启用冲突；停外部后按序恢复内置', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-replace-jobs-'))
    const fixture: ExtensionFixture = buildExtensionFixture({
      packageName: '@fixture/plugin-jobs',
      displayName: '外部替换 jobs 插件',
      release: 'fixture.replace.jobs.1',
    })
    let inst: ServerInstance | undefined
    let externalInstalled = false
    let externalEnabled = false
    try {
      expect(fixture.pluginId).toBe('jobs')
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')

      // 内置 jobs 启用时安装同派生 id 外部 → 409 plugin.extension_id_conflict（不再包成 activation_failed）
      let rejected = await installExtensionFixture(ac, fixture)
      expect(rejected.status, `内置启用时同 id 外部安装被拒：${describeResponse(rejected)}`).toBe(409)
      expect(rejected.body.error.code).toBe('plugin.extension_id_conflict')
      expect((await pluginByName(JOBS, ac)).enabled).toBe(true)
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await ac.get('/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'jobs')).toBe(false)
      // 宿主保留激活失败的记录（failed/未启用）用于诊断；不产生扩展页面/API；移除失败记录后才能重新安装
      const failedEntry = await pluginByName(fixture.pluginName, ac)
      expect(failedEntry, '激活冲突后外部记录应保留为 failed/disabled').toBeTruthy()
      expect(failedEntry.status).not.toBe('active')
      expect(failedEntry.enabled).toBe(false)
      const rmFailed = await ac.post('/api/plugins/remove', { name: fixture.pluginName })
      expect(rmFailed.status, `移除失败的替换插件记录：${describeResponse(rmFailed)}`).toBe(204)
      expect((await listPlugins(ac)).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)

      // 停用依赖链 scheduler→backfill→runs→jobs，内置 jobs 释放 id
      for (const name of [SCHEDULER, BACKFILL, RUNS, JOBS]) {
        expect((await setEnabled(ac, name, false)).status, `停用 ${name}`).toBe(200)
      }
      expect((await ac.get('/api/jobs')).status).toBe(404)

      // 安装外部 @fixture/plugin-jobs → active，接管 jobs id 的扩展页面/API/CLI
      const installed = await installExtensionFixture(ac, fixture)
      expect([200, 201], `安装外部 jobs 替换插件：${describeResponse(installed)}`).toContain(installed.status)
      expect(installed.body.status).toBe('active')
      externalInstalled = true
      externalEnabled = true
      const items = await listPlugins(ac)
      const builtinJobs = items.find((p: any) => p.name === JOBS)
      const externalJobs = items.find((p: any) => p.name === fixture.pluginName)
      expect(builtinJobs).toMatchObject({ enabled: false, status: 'disabled', builtin: true, canDisable: true })
      expect(externalJobs).toMatchObject({ enabled: true, status: 'active', builtin: false, canDisable: true, requires: [] })
      expect(items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect(items[BUILTIN_COUNT].name).toBe(fixture.pluginName)
      const extUi = await ac.get('/api/ext/ui')
      expect(extUi.status, describeResponse(extUi)).toBe(200)
      expect(extUi.body.items.map((p: any) => `${p.pluginId}:${p.id}`).sort()).toEqual(['jobs:home', 'jobs:second'])
      expect((await ac.get('/api/ext/api/jobs/ping')).status).toBe(200)
      expect((await ac.get('/api/ext/commands')).body.items.some((c: any) => c.pluginId === 'jobs' && c.name === 'echo')).toBe(true)
      // 外部替换不提供宿主业务路由：内置 jobs 仍停用 → /api/jobs 404
      expect((await ac.get('/api/jobs')).status).toBe(404)

      // 外部 active 时启用内置 jobs → 409 plugin.extension_id_conflict
      const enBuiltinConflict = await setEnabled(ac, JOBS, true)
      expectErr(enBuiltinConflict, 409, 'plugin.extension_id_conflict', '外部 active 时启用内置 jobs')
      expect((await pluginByName(JOBS, ac)).enabled).toBe(false)
      expect((await pluginByName(fixture.pluginName, ac)).enabled).toBe(true)

      // 重启同 dataDir：内置 jobs disabled + 外部 active 保持；扩展页面/API 可用；依赖链状态保持
      await inst.stop()
      inst = undefined
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const itemsAfterRestart = await listPlugins(ac)
      expect(itemsAfterRestart.find((p: any) => p.name === JOBS)).toMatchObject({ enabled: false, status: 'disabled' })
      expect(itemsAfterRestart.find((p: any) => p.name === fixture.pluginName)).toMatchObject({ enabled: true, status: 'active' })
      expect((await pluginByName(SCHEDULER, ac)).enabled).toBe(false)
      expect((await pluginByName(RUNS, ac)).enabled).toBe(false)
      expect((await pluginByName(BACKFILL, ac)).enabled).toBe(false)
      expect((await pluginByName(ASSETS, ac)).enabled).toBe(true)
      expect((await ac.get('/api/ext/ui')).body.items.map((p: any) => `${p.pluginId}:${p.id}`).sort()).toEqual(['jobs:home', 'jobs:second'])
      expect((await ac.get('/api/ext/api/jobs/ping')).status).toBe(200)
      expect((await ac.get('/api/jobs')).status).toBe(404)

      // 停用外部 → 释放 id；可启用内置 jobs/runs/scheduler 恢复；卸载外部 → 列表回到 12 内置
      const disExt = await setEnabled(ac, fixture.pluginName, false)
      expect(disExt.status, describeResponse(disExt)).toBe(200)
      externalEnabled = false
      expect((await ac.get('/api/ext/ui')).body.items.some((p: any) => p.pluginId === 'jobs')).toBe(false)
      expect((await ac.get('/api/ext/api/jobs/ping')).status).toBe(404)
      expect((await setEnabled(ac, JOBS, true)).status, '外部停用后启用内置 jobs').toBe(200)
      expect((await ac.get('/api/jobs')).status).toBe(200)
      expect((await setEnabled(ac, RUNS, true)).status).toBe(200)
      expect((await ac.get('/api/runs')).status).toBe(200)
      expect((await setEnabled(ac, BACKFILL, true)).status).toBe(200)
      expect((await setEnabled(ac, SCHEDULER, true)).status).toBe(200)
      const rm = await ac.post('/api/plugins/remove', { name: fixture.pluginName })
      expect(rm.status, `卸载外部替换插件：${describeResponse(rm)}`).toBe(204)
      externalInstalled = false
      expect((await listPlugins(ac)).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
      expect((await ac.get('/api/system/info')).body.plugins).toBe(BUILTIN_COUNT)
    } finally {
      if (inst) {
        try {
          const ac = new ApiClient(inst.baseUrl)
          await ac.loginAdmin('cookie')
          if (externalInstalled) {
            if (externalEnabled) await setEnabled(ac, fixture.pluginName, false).catch(() => {})
            await ac.post('/api/plugins/remove', { name: fixture.pluginName }).catch(() => {})
          }
          await restoreBuiltins(ac)
        } catch {
          /* ignore */
        }
        await inst.stop()
        inst.cleanup()
      }
      fixture.cleanup()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 80_000)

  it('真实 CLI 内置模块 jobs/runs/catalog/plugins 在拆分后端可用：job list / run list / nodetypes / plugin list 语义不变', async () => {
    const token = (await admin().loginAdmin('bearer')).accessToken
    const configDir = mkdtempSync(join(tmpdir(), 'eps-cli-fine-'))
    const runCli = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
      execFile(
        process.execPath,
        [join(REPO_ROOT, 'apps/cli/bin/eps.js'), '--server', serverOf(ctx).baseUrl, '--token', token, ...args],
        { env: { ...process.env, EPS_CONFIG_DIR: configDir, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
        (err: any, stdout, stderr) => resolvePromise({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }),
      )
    })
    try {
      const help = await runCli(['--help'])
      expect(help.code, help.stderr).toBe(0)
      expect(help.stdout).toContain('jobs (job); runs (run); catalog (nodetypes); plugins (plugin)')

      const jobs = await runCli(['job', 'list'])
      expect(jobs.code, `job list stderr: ${jobs.stderr}`).toBe(0)
      expect(Array.isArray(JSON.parse(jobs.stdout).items)).toBe(true)

      const runs = await runCli(['run', 'list'])
      expect(runs.code, `run list stderr: ${runs.stderr}`).toBe(0)
      expect(Array.isArray(JSON.parse(runs.stdout).items)).toBe(true)

      const types = await runCli(['nodetypes'])
      expect(types.code, `nodetypes stderr: ${types.stderr}`).toBe(0)
      const typeBody = JSON.parse(types.stdout)
      expect(typeBody.items.some((i: any) => i.code === 'general.noop' && i.available)).toBe(true)

      const plugins = await runCli(['plugin', 'list'])
      expect(plugins.code, `plugin list stderr: ${plugins.stderr}`).toBe(0)
      const pluginBody = JSON.parse(plugins.stdout)
      expect(pluginBody.items.slice(0, BUILTIN_COUNT).map((p: any) => p.name)).toEqual(BUILTIN_NAMES)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  }, 60_000)

})
