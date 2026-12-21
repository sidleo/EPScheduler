/**
 * 组件安全安装/回滚/初始化恢复契约（task-75 reviewer F-1/F-2 修复）：
 * - 首次安装缺依赖（组件 componentRequires 或 manifest 插件 requires）→ 409 plugin.dependency_unavailable
 *   details {name,requires,missing,componentMissing}；保留 failed/disabled 记录（非 active、无 ext 页面）可 remove；
 * - rollback 到缺依赖版本 → 409，旧 active 版本保持 active；恢复后 rollback 正常；
 * - 升级/回滚到零扩展版本 → components []（无 ghost web:home）且 ext 页面消失，rollback 回来恢复；
 * - init 旧/不一致持久化状态（外部 enabled 但依赖的 api:jobs 被禁用/插件停用）→ 重启后外部 failed/enabled false，
 *   无 active 假象、无 ext 页面，可 remove。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { buildRelease, type BuiltRelease, type FixturePluginSpec } from '../helpers/plugin-fixtures.ts'
import { startInstance, type ServerInstance } from '../helpers/harness.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const PAGE_HTML = { 'web/index.html': '<html><body>safety-install-page</body></html>' }

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

function pageEntry(pkg: string, requires?: string[]): string {
  const req = requires && requires.length > 0 ? `, componentRequires: ${JSON.stringify(requires)}` : ''
  return [
    `export default {`,
    `  name: ${JSON.stringify(pkg)},`,
    `  inject: ['extensions'],`,
    `  apply(ctx, config) {`,
    `    const owner = config.epsPlugin`,
    `    ctx.effect(() => ctx.extensions.registerWebPage(owner, { id: 'home', label: '${requires ? '依赖页' : '普通页'}', entry: 'index.html'${req} }))`,
    `  },`,
    `}`,
    '',
  ].join('\n')
}

const EMPTY_ENTRY = `export default { name: 'empty-fixture', apply() {} }\n`

function buildOne(spec: FixturePluginSpec, release: string): BuiltRelease {
  return buildRelease([spec], { release })
}

async function installRelease(client: ApiClient, release: BuiltRelease, pkg: string): Promise<ApiResponse> {
  const resolved = await client.post('/api/plugins/resolve-bundle', { path: release.dir })
  expect(resolved.status, `resolve-bundle：${describeResponse(resolved)}`).toBe(200)
  const cand = resolved.body.plugins.find((p: any) => p.name === pkg)
  expect(cand, `resolve 应包含 ${pkg}`).toBeTruthy()
  return client.post('/api/plugins/install-bundle', {
    path: release.dir, package: pkg, confirm: true,
    expected: { commit: resolved.body.release.commit, sha256: cand.sha256 },
  })
}

async function pluginEntry(client: ApiClient, name: string): Promise<any> {
  const res = await client.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((p: any) => p.name === name)
}

async function extUiHas(client: ApiClient, pluginId: string): Promise<boolean> {
  const res = await client.get('/api/ext/ui')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.some((p: any) => p.pluginId === pluginId)
}

async function disableJobsApi(client: ApiClient): Promise<void> {
  expect((await client.post('/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
  expect((await client.post('/api/plugins/components/disable', { name: JOBS, component: 'web:jobs' })).status).toBe(200)
  expect((await client.post('/api/plugins/components/disable', { name: JOBS, component: 'api:jobs' })).status).toBe(200)
}

async function enableJobsApi(client: ApiClient): Promise<void> {
  expect((await client.post('/api/plugins/components/enable', { name: JOBS, component: 'api:jobs' })).status).toBe(200)
  expect((await client.post('/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
  expect((await client.post('/api/plugins/components/enable', { name: JOBS, component: 'web:jobs' })).status).toBe(200)
}

describe('组件安全安装/回滚/init 恢复（F-1/F-2）', () => {
  it('首次安装缺依赖：componentRequires 缺失（api:jobs 禁用）与 manifest requires 缺失均 409 plugin.dependency_unavailable（details 含 requires/missing/componentMissing）；保留 failed 记录非 active/无 ext 页面、可 remove；恢复依赖', async () => {
    const client = admin()
    const dirs: string[] = []
    const cleanupNames: string[] = []
    try {
      await disableJobsApi(client)
      // 1) componentRequires: ['api:jobs']，api:jobs 已被禁用
      const depPkg = '@fixture/plugin-dep-page'
      const depRelease = buildOne({ name: depPkg, version: '1.0.0', displayName: '依赖页插件', nodes: [], entrySource: pageEntry(depPkg, ['api:jobs']), extraFiles: PAGE_HTML }, 'safety.dep.page.1')
      dirs.push(depRelease.dir)
      cleanupNames.push(depPkg)
      const depInstall = await installRelease(client, depRelease, depPkg)
      expectErr(depInstall, 409, 'plugin.dependency_unavailable', '首次安装 componentRequires 缺 api:jobs')
      expect(depInstall.body.error.message).toContain('Cannot enable plugin')
      expect(depInstall.body.error.details).toMatchObject({ name: depPkg, requires: [], missing: ['api:jobs'] })
      expect(depInstall.body.error.details.componentMissing).toEqual([
        { component: 'web:home', requires: ['api:jobs'], missing: ['api:jobs'] },
      ])
      const depEntry = await pluginEntry(client, depPkg)
      expect(depEntry, '失败记录保留').toBeTruthy()
      expect(depEntry.enabled).toBe(false)
      expect(depEntry.status).not.toBe('active')
      expect(await extUiHas(client, 'dep-page')).toBe(false)
      expect((await client.post('/api/plugins/remove', { name: depPkg })).status, '失败记录可 remove').toBe(204)
      cleanupNames.pop()
      expect(await pluginEntry(client, depPkg)).toBeUndefined()

      // 2) manifest 插件级 requires 缺失
      const missingPkg = '@fixture/plugin-missing-requires'
      const manifest = {
        apiVersion: 1,
        displayName: '缺插件依赖',
        description: 'manifest requires missing fixture',
        permissions: [],
        nodes: [],
        requires: ['missing-plugin-id'],
      }
      const missingRelease = buildOne({
        name: missingPkg, version: '1.0.0', displayName: '缺插件依赖', nodes: [],
        entrySource: EMPTY_ENTRY,
        packageJsonOverrides: { epscheduler: manifest },
      }, 'safety.missing.requires.1')
      dirs.push(missingRelease.dir)
      cleanupNames.push(missingPkg)
      const missingInstall = await installRelease(client, missingRelease, missingPkg)
      expectErr(missingInstall, 409, 'plugin.dependency_unavailable', '首次安装 manifest requires 缺失')
      expect(missingInstall.body.error.details).toMatchObject({ name: missingPkg, requires: ['missing-plugin-id'], missing: ['missing-plugin-id'] })
      const missingEntry = await pluginEntry(client, missingPkg)
      expect(missingEntry, '失败记录保留').toBeTruthy()
      expect(missingEntry.enabled).toBe(false)
      expect(missingEntry.status).not.toBe('active')
      expect((await client.post('/api/plugins/remove', { name: missingPkg })).status).toBe(204)
      cleanupNames.pop()
    } finally {
      for (const name of cleanupNames) {
        try {
          await client.post('/api/plugins/disable', { name })
        } catch { /* ignore */ }
        try {
          await client.post('/api/plugins/remove', { name })
        } catch { /* ignore */ }
      }
      try {
        await enableJobsApi(client)
      } catch { /* ignore */ }
      for (const d of dirs) rmSync(d, { recursive: true, force: true })
    }
  }, 40_000)

  it('rollback 到缺依赖版本 → 409 且旧 active 版本保持；升级/回滚到零扩展版本 ghost cache 清空（components []、ext 页面消失），rollback 回有扩展版本恢复', async () => {
    const client = admin()
    const pkg = '@fixture/plugin-rollback'
    const pluginId = 'rollback'
    const dirs: string[] = []
    let installed = false
    try {
      const v1 = buildOne({ name: pkg, version: '1.0.0', displayName: '回滚插件 v1', nodes: [], entrySource: pageEntry(pkg, ['api:jobs']), extraFiles: PAGE_HTML }, 'safety.rollback.1')
      const v2 = buildOne({ name: pkg, version: '2.0.0', displayName: '回滚插件 v2', nodes: [], entrySource: pageEntry(pkg), extraFiles: PAGE_HTML }, 'safety.rollback.2')
      const v3 = buildOne({ name: pkg, version: '3.0.0', displayName: '回滚插件 v3（零扩展）', nodes: [], entrySource: EMPTY_ENTRY }, 'safety.rollback.3')
      dirs.push(v1.dir, v2.dir, v3.dir)

      // 安装 v1（web:home requires api:jobs）→ active
      const i1 = await installRelease(client, v1, pkg)
      expect([200, 201], describeResponse(i1)).toContain(i1.status)
      installed = true
      let entry = await pluginEntry(client, pkg)
      expect(entry).toMatchObject({ enabled: true, status: 'active', activeVersion: '1.0.0' })
      expect(entry.components).toHaveLength(1)
      expect(entry.components[0]).toMatchObject({ id: 'web:home', requires: ['api:jobs'] })
      expect(await extUiHas(client, pluginId)).toBe(true)

      // 安装 v2（普通页无 requires）并 rollback 激活 v2 → active，requires []
      const i2 = await installRelease(client, v2, pkg)
      expect([200, 201], describeResponse(i2)).toContain(i2.status)
      const switch2 = await client.post('/api/plugins/rollback', { name: pkg, version: '2.0.0' })
      expect(switch2.status, `切换到 v2：${describeResponse(switch2)}`).toBe(200)
      entry = await pluginEntry(client, pkg)
      expect(entry).toMatchObject({ enabled: true, status: 'active', activeVersion: '2.0.0' })
      expect(entry.components.find((c: any) => c.id === 'web:home').requires).toEqual([])

      // 禁用 api:jobs 后 rollback 到 v1（缺 api:jobs）→ 409，保持 v2 active
      await disableJobsApi(client)
      const rolled = await client.post('/api/plugins/rollback', { name: pkg, version: '1.0.0' })
      expectErr(rolled, 409, 'plugin.dependency_unavailable', 'rollback 到缺依赖版本')
      expect(rolled.body.error.details).toMatchObject({ name: pkg, requires: [], missing: ['api:jobs'] })
      expect(rolled.body.error.details.componentMissing).toEqual([
        { component: 'web:home', requires: ['api:jobs'], missing: ['api:jobs'] },
      ])
      entry = await pluginEntry(client, pkg)
      expect(entry, 'rollback 失败后旧 active 版本保持').toMatchObject({ enabled: true, status: 'active', activeVersion: '2.0.0' })
      expect(await extUiHas(client, pluginId), '旧 active 版本 ext 页面保持').toBe(true)
      await enableJobsApi(client)

      // 安装并 rollback 到 v3（零扩展）→ active，components []、无 ext 页面（ghost 清理）
      const i3 = await installRelease(client, v3, pkg)
      expect([200, 201], describeResponse(i3)).toContain(i3.status)
      const switch3 = await client.post('/api/plugins/rollback', { name: pkg, version: '3.0.0' })
      expect(switch3.status, `切换到零扩展 v3：${describeResponse(switch3)}`).toBe(200)
      entry = await pluginEntry(client, pkg)
      expect(entry).toMatchObject({ enabled: true, status: 'active', activeVersion: '3.0.0', components: [] })
      expect(await extUiHas(client, pluginId)).toBe(false)

      // rollback 回 v2（有扩展）→ components 恢复 web:home、ext 页面恢复
      const rb2 = await client.post('/api/plugins/rollback', { name: pkg, version: '2.0.0' })
      expect(rb2.status, `rollback 回 v2：${describeResponse(rb2)}`).toBe(200)
      entry = await pluginEntry(client, pkg)
      expect(entry.activeVersion).toBe('2.0.0')
      expect(entry.components.map((c: any) => ({ id: c.id, requires: c.requires }))).toEqual([{ id: 'web:home', requires: [] }])
      expect(await extUiHas(client, pluginId)).toBe(true)

      // rollback 到 v3（零扩展）→ ghost cache 清空（components []、ext 页面消失），再回 v1（requires api:jobs）恢复
      const rb3 = await client.post('/api/plugins/rollback', { name: pkg, version: '3.0.0' })
      expect(rb3.status, `rollback 到零扩展 v3：${describeResponse(rb3)}`).toBe(200)
      entry = await pluginEntry(client, pkg)
      expect(entry.activeVersion).toBe('3.0.0')
      expect(entry.components, '零扩展 active 版本不得残留 ghost web:home').toEqual([])
      expect(await extUiHas(client, pluginId)).toBe(false)
      const rb1 = await client.post('/api/plugins/rollback', { name: pkg, version: '1.0.0' })
      expect(rb1.status, `rollback 回 v1：${describeResponse(rb1)}`).toBe(200)
      entry = await pluginEntry(client, pkg)
      expect(entry.activeVersion).toBe('1.0.0')
      expect(entry.components.map((c: any) => ({ id: c.id, requires: c.requires }))).toEqual([{ id: 'web:home', requires: ['api:jobs'] }])
      expect(await extUiHas(client, pluginId)).toBe(true)
    } finally {
      if (installed) {
        try {
          await client.post('/api/plugins/disable', { name: pkg })
        } catch { /* ignore */ }
        try {
          await client.post('/api/plugins/remove', { name: pkg })
        } catch { /* ignore */ }
      }
      try {
        // 恢复被测试停用的 api:jobs/web 组件
        const list = await client.get('/api/plugins')
        const jobs = list.body.items.find((p: any) => p.name === JOBS)
        if (jobs) {
          for (const cid of ['api:jobs', 'web:job-editor', 'web:jobs']) {
            const c = jobs.components?.find((x: any) => x.id === cid)
            if (c && !c.enabled) await client.post('/api/plugins/components/enable', { name: JOBS, component: cid })
          }
        }
      } catch { /* ignore */ }
      for (const d of dirs) rmSync(d, { recursive: true, force: true })
    }
  }, 50_000)

  it('init 不一致持久化状态：外部插件 enabled 且组件依赖 api:jobs，但内置 jobs 被旧库状态停用 → 重启后外部 failed/enabled false、无 active 假象/无 ext 页面、可 remove；jobs 仍 disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-safety-init-'))
    let inst: ServerInstance | undefined
    const pkg = '@fixture/plugin-init-dep'
    const pluginId = 'init-dep'
    const release = buildOne({ name: pkg, version: '1.0.0', displayName: '初始化依赖插件', nodes: [], entrySource: pageEntry(pkg, ['api:jobs']), extraFiles: PAGE_HTML }, 'safety.init.dep.1')
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const installed = await installRelease(ac, release, pkg)
      expect([200, 201], describeResponse(installed)).toContain(installed.status)
      expect((await pluginEntry(ac, pkg)).status).toBe('active')
      expect(await extUiHas(ac, pluginId)).toBe(true)
      await inst.stop()
      inst = undefined
      // 模拟旧库/不一致持久化状态：jobs/runs/scheduler 被停用，但外部插件保持 enabled 且依赖 api:jobs
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const upsert = db.prepare("INSERT INTO builtin_plugin_state (name, enabled, updated_at) VALUES (?, 0, '2026-01-01T00:00:00.000Z') ON CONFLICT(name) DO UPDATE SET enabled = 0")
          for (const name of [JOBS, RUNS, SCHEDULER]) upsert.run(name)
        } finally {
          db.close()
        }
      }
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      const entry = await pluginEntry(ac, pkg)
      expect(entry, '启动后外部插件应 failed 而非 active').toMatchObject({ enabled: false, status: 'failed' })
      expect(String(entry.error)).toContain('api:jobs')
      expect((await ac.get('/api/jobs')).status).toBe(404)
      expect(await extUiHas(ac, pluginId), '无 ext 页面/active 假象').toBe(false)
      expect((await pluginEntry(ac, JOBS))).toMatchObject({ enabled: false, status: 'disabled' })
      expect((await ac.post('/api/plugins/remove', { name: pkg })).status).toBe(204)
      expect(await pluginEntry(ac, pkg)).toBeUndefined()
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
      rmSync(release.dir, { recursive: true, force: true })
    }
  }, 50_000)

  it('G-1 init 多级外部依赖重试：外部插件 c←b←a（manifest requires 链）反向 rowid 重启后多轮重试全部恢复 active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-safety-chain-'))
    let inst: ServerInstance | undefined
    const dirs: string[] = []
    const mk = (id: string, requires?: string[]) => {
      const pkg = `@chain/plugin-${id}`
      const manifest = {
        apiVersion: 1,
        displayName: `Chain ${id}`,
        description: 'dependency chain plugin',
        permissions: [],
        nodes: [],
        ...(requires ? { requires } : {}),
      }
      const release = buildOne({ name: pkg, version: '1.0.0', displayName: `Chain ${id}`, nodes: [], entrySource: EMPTY_ENTRY, packageJsonOverrides: { epscheduler: manifest } }, `chain.${id}`)
      dirs.push(release.dir)
      return { pkg, release }
    }
    try {
      const c = mk('c')
      const b = mk('b', ['c'])
      const a = mk('a', ['b'])
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      for (const item of [c, b, a]) {
        const res = await installRelease(ac, item.release, item.pkg)
        expect([200, 201], `安装 ${item.pkg}：${describeResponse(res)}`).toContain(res.status)
        expect((await pluginEntry(ac, item.pkg))).toMatchObject({ enabled: true, status: 'active' })
      }
      await inst.stop()
      inst = undefined
      // 反向启动行序（A,B,C 顺序依赖未满足）— 验证 init 多轮重试收敛
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          db.exec('UPDATE plugins SET rowid = -rowid')
        } finally {
          db.close()
        }
      }
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      for (const id of ['a', 'b', 'c']) {
        const entry = await pluginEntry(ac, `@chain/plugin-${id}`)
        expect(entry, `反向 rowid 重启后 chain ${id} 应恢复 active`).toMatchObject({ enabled: true, status: 'active' })
      }
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
      for (const d of dirs) rmSync(d, { recursive: true, force: true })
    }
  }, 40_000)

  it('G-2 init 内置组件一致性：旧状态 catalog 插件禁用而 jobs web:job-editor 仍 enabled → 重启自动禁用 web:job-editor 并写 state=0，jobs 保持 active、nodetypes 404；启用 catalog 后需显式 enable 组件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eps-safety-g2-'))
    let inst: ServerInstance | undefined
    try {
      inst = await startInstance({ dataDir: dir, env: {} })
      let ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      // 正常路径先关闭 web:job-editor 才允许停用 catalog；得到 catalog disabled + component 0 状态
      expect((await ac.post('/api/plugins/components/disable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      expect((await ac.post('/api/plugins/disable', { name: '@epscheduler/plugin-catalog' })).status).toBe(200)
      expect(await pluginEntry(ac, '@epscheduler/plugin-catalog')).toMatchObject({ enabled: false, status: 'disabled' })
      expect(await pluginEntry(ac, JOBS)).toMatchObject({ enabled: true, status: 'active' })
      await inst.stop()
      inst = undefined
      // 模拟旧库不一致：catalog 插件仍 disabled，但 jobs web:job-editor 状态行被移除（默认 enabled）
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          db.prepare('DELETE FROM plugin_component_state WHERE plugin_name = ? AND component_id = ?').run(JOBS, 'web:job-editor')
        } finally {
          db.close()
        }
      }
      inst = await startInstance({ dataDir: dir, env: {} })
      ac = new ApiClient(inst.baseUrl)
      await ac.loginAdmin('cookie')
      expect(await pluginEntry(ac, '@epscheduler/plugin-catalog')).toMatchObject({ enabled: false, status: 'disabled' })
      const jobs = await pluginEntry(ac, JOBS)
      expect(jobs, 'jobs 应保持 active').toMatchObject({ enabled: true, status: 'active' })
      expect(jobs.components.find((c: any) => c.id === 'web:job-editor').enabled, 'init 自动禁用缺依赖的内置组件').toBe(false)
      expect((await ac.get('/api/nodetypes')).status).toBe(404)
      {
        const db = new DatabaseSync(join(dir, 'eps.db'))
        try {
          const row = db.prepare('SELECT enabled FROM plugin_component_state WHERE plugin_name = ? AND component_id = ?').get(JOBS, 'web:job-editor') as any
          expect(row, '自动禁用应写状态行').toBeTruthy()
          expect(Number(row.enabled)).toBe(0)
        } finally {
          db.close()
        }
      }
      // 启用 catalog 插件后 web:job-editor 仍保持 disabled，需显式启用组件
      expect((await ac.post('/api/plugins/enable', { name: '@epscheduler/plugin-catalog' })).status).toBe(200)
      expect((await ac.get('/api/nodetypes')).status).toBe(200)
      const jobsAfterCatalog = await pluginEntry(ac, JOBS)
      expect(jobsAfterCatalog.components.find((c: any) => c.id === 'web:job-editor').enabled, '启用 catalog 不自动恢复组件').toBe(false)
      expect((await ac.post('/api/plugins/components/enable', { name: JOBS, component: 'web:job-editor' })).status).toBe(200)
      expect((await pluginEntry(ac, JOBS)).components.find((c: any) => c.id === 'web:job-editor').enabled).toBe(true)
    } finally {
      if (inst) {
        await inst.stop()
        inst.cleanup()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 50_000)
})
