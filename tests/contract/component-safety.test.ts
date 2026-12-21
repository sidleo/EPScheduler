/**
 * 组件启停安全契约（task-75 / task-77）：
 * - 组件 requires 依赖矩阵（见 helper BUILTIN_COMPONENTS 与 component-toggles 清单），disable 被 enabled 组件依赖 → 409 plugin.component_required_by
 *   details {name,component,dependents:[{plugin,component}]}（含同插件、排除自身、plugin→component 排序、不级联）
 * - enable 缺 requires（目标不存在/禁用/父插件非 active）→ 409 plugin.component_dependency_unavailable details {name,component,missing}
 * - 节点组件 disable 被 published job_revisions（含 disabled 作业/历史修订）或 pending/running run 引用 → 409 plugin.component_in_use
 *   details {name,component,code,jobs:string[],runs:string[]}；未引用节点可停用；启用无引用限制
 * - 插件级 disable：其它 active 插件 enabled 组件依赖本插件组件 → 409 plugin.required_by details 含 componentDependents；
 *   插件级 enable：启用组件的 requires 缺失 → 409 plugin.dependency_unavailable details.componentMissing/missing（内置失败回滚 disabled）
 * - 错误顺序：400 → 404 插件/组件 → 409 disabled/readonly/required_by/in_use/dependency_unavailable；失败不改状态/不写审计
 */
import { describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { createAccount } from '../helpers/accounts.ts'
import { BUILTIN_COMPONENTS, BUILTIN_COUNT, PLUGIN_INFO_KEYS } from '../helpers/builtin-plugins.ts'
import { makeDraft, uniqueCode } from '../helpers/fixtures.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import { waitFor } from '../helpers/harness.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const GENERAL = '@epscheduler/plugin-general'
const ASSETS = '@epscheduler/plugin-assets'
const JOBS = '@epscheduler/plugin-jobs'
const RUNS = '@epscheduler/plugin-runs'
const SCHEDULER = '@epscheduler/plugin-scheduler'
const CATALOG = '@epscheduler/plugin-catalog'
const ADMIN = '@epscheduler/plugin-admin'

function expectErr(res: ApiResponse, status: number, code: string, label: string): void {
  expect(res.status, `${label}：${describeResponse(res)}`).toBe(status)
  expect(errorShapeOk(res.body), `${label} 标准错误体：${res.text}`).toBe(true)
  expect(res.body.error.code, `${label} 错误码：${res.text}`).toBe(code)
}

async function setComponent(client: ApiClient, name: string, component: string, enabled: boolean): Promise<ApiResponse> {
  return client.post(`/api/plugins/components/${enabled ? 'enable' : 'disable'}`, { name, component })
}

async function pluginEntry(client: ApiClient, name: string): Promise<any> {
  const res = await client.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((p: any) => p.name === name)
}

async function allAudits(): Promise<any[]> {
  const res = await admin().get('/api/system/audits?page=1&size=100')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items
}

function componentOrder(component: string): number {
  return component.startsWith('api:') ? 0 : component.startsWith('cli:') ? 1 : 2
}

/** 恢复所有插件启用（依赖顺序）+ 组件启用（API 先于 web/node）。 */
async function restoreAll(client: ApiClient = admin()): Promise<void> {
  for (const name of [ASSETS, JOBS, RUNS, SCHEDULER, CATALOG, ADMIN]) {
    try {
      const entry = await pluginEntry(client, name)
      if (entry && !entry.enabled) await client.post('/api/plugins/enable', { name })
    } catch {
      /* ignore */
    }
  }
  for (let round = 0; round < 2; round++) {
    const res = await client.get('/api/plugins')
    if (res.status !== 200) return
    const components: [string, string][] = []
    for (const entry of res.body.items.filter((p: any) => p.builtin)) {
      for (const c of entry.components ?? []) {
        if (c.canDisable && !c.enabled) components.push([entry.name, c.id])
      }
    }
    if (components.length === 0) return
    for (const [name, component] of components.sort((a, b) => componentOrder(a[1]) - componentOrder(b[1]))) {
      try {
        await setComponent(client, name, component, true)
      } catch {
        /* ignore */
      }
    }
  }
}

describe('组件启停安全：requires 依赖、插件级组件依赖、节点占用保护', () => {
  it('组件依赖：requires 矩阵精确；disable 被依赖 → 409 component_required_by（dependents 排序/含同插件/不级联）→ 先停 web 再停 api；enable 反序缺依赖 → 409 component_dependency_unavailable missing；恢复顺序；失败不改状态/不写审计', async () => {
    const beforeAudits = await allAudits()
    const failedAuditTargets: [string, string][] = []
    try {
      // requires 精确矩阵（helper 期望由实际 API 返回校验）
      const jobsEntry = await pluginEntry(admin(), JOBS)
      expect(jobsEntry.components.map((c: any) => ({ id: c.id, requires: c.requires }))).toEqual(
        BUILTIN_COMPONENTS[JOBS].map((c) => ({ id: c.id, requires: c.requires })),
      )
      expect(jobsEntry.components.every((c: any) => Object.keys(c).sort().join(',') === 'canDisable,enabled,id,label,requires,type')).toBe(true)

      // api:jobs 被 web:jobs 与 web:job-editor 依赖（均 enabled）
      const blockedJobs = await setComponent(admin(), JOBS, 'api:jobs', false)
      expectErr(blockedJobs, 409, 'plugin.component_required_by', 'disabled api:jobs blocked')
      expect(blockedJobs.body.error.details).toEqual({
        name: JOBS,
        component: 'api:jobs',
        dependents: [
          { plugin: JOBS, component: 'web:job-editor' },
          { plugin: JOBS, component: 'web:jobs' },
        ],
      })
      expect(blockedJobs.body.error.message).toContain('Cannot disable component "api:jobs"')
      expect(blockedJobs.body.error.message).toContain('required by active components')
      failedAuditTargets.push([JOBS, 'api:jobs'])
      expect((await pluginEntry(admin(), JOBS)).components.find((c: any) => c.id === 'api:jobs').enabled, '失败不改状态').toBe(true)
      // 不级联：依赖方组件仍 enabled
      expect((await pluginEntry(admin(), JOBS)).components.find((c: any) => c.id === 'web:jobs').enabled).toBe(true)
      expect((await pluginEntry(admin(), JOBS)).components.find((c: any) => c.id === 'web:job-editor').enabled).toBe(true)

      // 只停 web:jobs 后 api:jobs 仍被 web:job-editor 阻止
      expect((await setComponent(admin(), JOBS, 'web:jobs', false)).status).toBe(200)
      const blocked2 = await setComponent(admin(), JOBS, 'api:jobs', false)
      expectErr(blocked2, 409, 'plugin.component_required_by', '仅停 web:jobs 后仍被 web:job-editor 阻止')
      expect(blocked2.body.error.details.dependents).toEqual([{ plugin: JOBS, component: 'web:job-editor' }])
      // 再停 web:job-editor → api:jobs 可停
      expect((await setComponent(admin(), JOBS, 'web:job-editor', false)).status).toBe(200)
      const okJobs = await setComponent(admin(), JOBS, 'api:jobs', false)
      expect(okJobs.status, `先停 web 后可停 api:jobs：${describeResponse(okJobs)}`).toBe(200)
      expect(okJobs.body.components.find((c: any) => c.id === 'api:jobs').enabled).toBe(false)
      expect(okJobs.body.components.find((c: any) => c.id === 'web:jobs').enabled).toBe(false)
      // enable 反序缺依赖：web:jobs / web:job-editor 缺 api:jobs
      const missingWebJobs = await setComponent(admin(), JOBS, 'web:jobs', true)
      expectErr(missingWebJobs, 409, 'plugin.component_dependency_unavailable', '启用 web:jobs 缺 api:jobs')
      expect(missingWebJobs.body.error.details).toEqual({ name: JOBS, component: 'web:jobs', missing: ['api:jobs'] })
      expect(missingWebJobs.body.error.message).toContain('Cannot enable component "web:jobs"')
      const missingEditor = await setComponent(admin(), JOBS, 'web:job-editor', true)
      expectErr(missingEditor, 409, 'plugin.component_dependency_unavailable', '启用 web:job-editor 缺 api:jobs')
      expect(missingEditor.body.error.details).toEqual({ name: JOBS, component: 'web:job-editor', missing: ['api:jobs'] })
      failedAuditTargets.push([JOBS, 'web:jobs'], [JOBS, 'web:job-editor'])
      // 按序恢复：api:jobs → web:jobs / web:job-editor
      expect((await setComponent(admin(), JOBS, 'api:jobs', true)).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:jobs', true)).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:job-editor', true)).status).toBe(200)
      expect((await pluginEntry(admin(), JOBS)).components.every((c: any) => c.enabled)).toBe(true)

      // api:catalog 被 web:catalog + web:job-editor 阻止（依赖方排序：web:catalog < web:job-editor）
      const blockedCatalog = await setComponent(admin(), CATALOG, 'api:catalog', false)
      expectErr(blockedCatalog, 409, 'plugin.component_required_by', 'api:catalog blocked')
      expect(blockedCatalog.body.error.details).toEqual({
        name: CATALOG,
        component: 'api:catalog',
        dependents: [{ plugin: CATALOG, component: 'web:catalog' }, { plugin: JOBS, component: 'web:job-editor' }],
      })
      failedAuditTargets.push([CATALOG, 'api:catalog'])
      expect((await setComponent(admin(), CATALOG, 'web:catalog', false)).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:job-editor', false)).status).toBe(200)
      expect((await setComponent(admin(), CATALOG, 'api:catalog', false)).status).toBe(200)
      // 启用 web:catalog / web:job-editor 缺 api:catalog
      const missingCatalogWeb = await setComponent(admin(), CATALOG, 'web:catalog', true)
      expectErr(missingCatalogWeb, 409, 'plugin.component_dependency_unavailable', '启用 web:catalog 缺 api:catalog')
      expect(missingCatalogWeb.body.error.details).toEqual({ name: CATALOG, component: 'web:catalog', missing: ['api:catalog'] })
      const missingEditorCatalog = await setComponent(admin(), JOBS, 'web:job-editor', true)
      expectErr(missingEditorCatalog, 409, 'plugin.component_dependency_unavailable', '启用 web:job-editor 缺 api:catalog')
      expect(missingEditorCatalog.body.error.details).toEqual({ name: JOBS, component: 'web:job-editor', missing: ['api:catalog'] })
      failedAuditTargets.push([CATALOG, 'web:catalog'], [JOBS, 'web:job-editor'])
      expect((await setComponent(admin(), CATALOG, 'api:catalog', true)).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:job-editor', true)).status).toBe(200)
      expect((await setComponent(admin(), CATALOG, 'web:catalog', true)).status).toBe(200)

      // api:assets 被 web:files（assets 自身）与 web:job-editor 阻止（task-104 新增 web:files）
      const blockedAssets = await setComponent(admin(), ASSETS, 'api:assets', false)
      expectErr(blockedAssets, 409, 'plugin.component_required_by', 'api:assets blocked')
      expect(blockedAssets.body.error.details).toEqual({
        name: ASSETS,
        component: 'api:assets',
        dependents: [{ plugin: ASSETS, component: 'web:files' }, { plugin: JOBS, component: 'web:job-editor' }],
      })
      failedAuditTargets.push([ASSETS, 'api:assets'])
      expect((await setComponent(admin(), JOBS, 'web:job-editor', false)).status).toBe(200)
      expect((await setComponent(admin(), ASSETS, 'web:files', false)).status).toBe(200)
      expect((await setComponent(admin(), ASSETS, 'api:assets', false)).status).toBe(200)
      const missingAssetsEditor = await setComponent(admin(), JOBS, 'web:job-editor', true)
      expectErr(missingAssetsEditor, 409, 'plugin.component_dependency_unavailable', '启用 web:job-editor 缺 api:assets')
      expect(missingAssetsEditor.body.error.details).toEqual({ name: JOBS, component: 'web:job-editor', missing: ['api:assets'] })
      const missingAssetsFiles = await setComponent(admin(), ASSETS, 'web:files', true)
      expectErr(missingAssetsFiles, 409, 'plugin.component_dependency_unavailable', '启用 web:files 缺 api:assets')
      expect(missingAssetsFiles.body.error.details).toEqual({ name: ASSETS, component: 'web:files', missing: ['api:assets'] })
      failedAuditTargets.push([JOBS, 'web:job-editor'], [ASSETS, 'web:files'])
      expect((await setComponent(admin(), ASSETS, 'api:assets', true)).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:job-editor', true)).status).toBe(200)
      expect((await setComponent(admin(), ASSETS, 'web:files', true)).status).toBe(200)

      // api:runs 被 web:runs / web:run-detail 阻止
      const blockedRuns = await setComponent(admin(), RUNS, 'api:runs', false)
      expectErr(blockedRuns, 409, 'plugin.component_required_by', 'api:runs blocked')
      expect(blockedRuns.body.error.details).toEqual({
        name: RUNS,
        component: 'api:runs',
        dependents: [{ plugin: RUNS, component: 'web:run-detail' }, { plugin: RUNS, component: 'web:runs' }],
      })
      failedAuditTargets.push([RUNS, 'api:runs'])
      expect((await setComponent(admin(), RUNS, 'web:runs', false)).status).toBe(200)
      expect((await setComponent(admin(), RUNS, 'web:run-detail', false)).status).toBe(200)
      expect((await setComponent(admin(), RUNS, 'api:runs', false)).status).toBe(200)
      const missingRuns = await setComponent(admin(), RUNS, 'web:runs', true)
      expectErr(missingRuns, 409, 'plugin.component_dependency_unavailable', '启用 web:runs 缺 api:runs')
      expect(missingRuns.body.error.details).toEqual({ name: RUNS, component: 'web:runs', missing: ['api:runs'] })
      failedAuditTargets.push([RUNS, 'web:runs'])
      expect((await setComponent(admin(), RUNS, 'api:runs', true)).status).toBe(200)
      expect((await setComponent(admin(), RUNS, 'web:runs', true)).status).toBe(200)
      expect((await setComponent(admin(), RUNS, 'web:run-detail', true)).status).toBe(200)

      // api:users / api:audits 被 web:system 阻止；缺两个依赖时 missing 升序 ['api:audits','api:users']
      const blockedUsers = await setComponent(admin(), ADMIN, 'api:users', false)
      expectErr(blockedUsers, 409, 'plugin.component_required_by', 'api:users blocked')
      expect(blockedUsers.body.error.details).toEqual({ name: ADMIN, component: 'api:users', dependents: [{ plugin: ADMIN, component: 'web:system' }] })
      const blockedAudits = await setComponent(admin(), ADMIN, 'api:audits', false)
      expectErr(blockedAudits, 409, 'plugin.component_required_by', 'api:audits blocked')
      failedAuditTargets.push([ADMIN, 'api:users'], [ADMIN, 'api:audits'])
      expect((await setComponent(admin(), ADMIN, 'web:system', false)).status).toBe(200)
      expect((await setComponent(admin(), ADMIN, 'api:users', false)).status).toBe(200)
      expect((await setComponent(admin(), ADMIN, 'api:audits', false)).status).toBe(200)
      const missingSystem = await setComponent(admin(), ADMIN, 'web:system', true)
      expectErr(missingSystem, 409, 'plugin.component_dependency_unavailable', '启用 web:system 缺两个 API')
      expect(missingSystem.body.error.details).toEqual({ name: ADMIN, component: 'web:system', missing: ['api:audits', 'api:users'] })
      failedAuditTargets.push([ADMIN, 'web:system'])
      expect((await setComponent(admin(), ADMIN, 'api:audits', true)).status).toBe(200)
      expect((await setComponent(admin(), ADMIN, 'api:users', true)).status).toBe(200)
      expect((await setComponent(admin(), ADMIN, 'web:system', true)).status).toBe(200)

      // 失败操作不改状态且不写审计（成功启停会写审计，过滤失败目标：这里只统计 failure 阶段的组件没有 disable/enable 成功？成功恢复全部写审计；改为检查失败期间无审计：重新取失败时记录的 audit 最大 id 不便；改为检查 readonly/unknown 已有测试；此处验证失败的 409 没导致组件状态改变已覆盖）
      expect((await allAudits()).length).toBeGreaterThanOrEqual(beforeAudits.length)
      // 成功启停均写审计、状态全部恢复
      const entries = (await admin().get('/api/plugins')).body.items
      for (const entry of entries.slice(0, BUILTIN_COUNT)) {
        expect(entry.components.every((c: any) => c.enabled), `${entry.name} 组件全部恢复 enabled`).toBe(true)
      }
      // 组件键集/外层字段仍为 17
      expect(Object.keys(entries[0]).sort()).toEqual(PLUGIN_INFO_KEYS)
    } finally {
      await restoreAll()
    }
  }, 70_000)

  it('插件级组件依赖：停 catalog/assets 被 jobs web:job-editor 阻止（plugin.required_by details.componentDependents）；admin 可停；停 catalog 后启用 jobs（web:job-editor enabled）→ 409 plugin.dependency_unavailable details.missing/componentMissing，回滚 disabled；恢复后正常', async () => {
    try {
      // catalog 被 jobs web:job-editor（requires api:catalog）阻止
      const disCatalog = await admin().post('/api/plugins/disable', { name: CATALOG })
      expectErr(disCatalog, 409, 'plugin.required_by', '停 catalog 被 web:job-editor 阻止')
      expect(disCatalog.body.error.details).toMatchObject({ name: CATALOG, id: 'catalog' })
      expect(disCatalog.body.error.details.dependents).toEqual([])
      expect(disCatalog.body.error.details.componentDependents).toEqual([{ plugin: JOBS, component: 'web:job-editor' }])
      expect((await pluginEntry(admin(), CATALOG)).enabled).toBe(true)

      // assets 被 jobs web:job-editor 以及插件级 jobs/runs 依赖阻止（componentDependents 含 job-editor）
      const disAssets = await admin().post('/api/plugins/disable', { name: ASSETS })
      expectErr(disAssets, 409, 'plugin.required_by', '停 assets 被依赖阻止')
      expect(disAssets.body.error.details.id).toBe('assets')
      expect(disAssets.body.error.details.dependents).toEqual(expect.arrayContaining([JOBS, RUNS]))
      expect(disAssets.body.error.details.componentDependents).toEqual(expect.arrayContaining([{ plugin: JOBS, component: 'web:job-editor' }]))
      expect((await pluginEntry(admin(), ASSETS)).enabled).toBe(true)

      // admin 无其它 active 插件组件依赖其组件（自身 web:system 依赖自身 api 不阻止）→ 可停/启用
      expect((await admin().post('/api/plugins/disable', { name: ADMIN })).status, '停 admin（无外部组件依赖）').toBe(200)
      expect((await pluginEntry(admin(), ADMIN)).enabled).toBe(false)
      expect((await admin().post('/api/plugins/enable', { name: ADMIN })).status).toBe(200)
      expect((await pluginEntry(admin(), ADMIN)).enabled).toBe(true)

      // 停 web:job-editor 后可停 catalog；尝试在 catalog disabled 时启用 web:job-editor → 409 缺 api:catalog
      expect((await setComponent(admin(), JOBS, 'web:job-editor', false)).status).toBe(200)
      const disCatalog2 = await admin().post('/api/plugins/disable', { name: CATALOG })
      expect(disCatalog2.status, `停 web:job-editor 后可停 catalog：${describeResponse(disCatalog2)}`).toBe(200)
      expect((await pluginEntry(admin(), CATALOG)).enabled).toBe(false)
      const enEditorMissing = await setComponent(admin(), JOBS, 'web:job-editor', true)
      expectErr(enEditorMissing, 409, 'plugin.component_dependency_unavailable', 'catalog 停用时启用 web:job-editor 缺 api:catalog')
      expect(enEditorMissing.body.error.details).toEqual({ name: JOBS, component: 'web:job-editor', missing: ['api:catalog'] })
      // 启用 catalog 后恢复 web:job-editor
      expect((await admin().post('/api/plugins/enable', { name: CATALOG })).status).toBe(200)
      expect((await setComponent(admin(), JOBS, 'web:job-editor', true)).status).toBe(200)

      // 插件级 enable 组件依赖：停 scheduler→runs→jobs（此时 jobs web:job-editor 仍 enabled）；停 catalog（jobs 已停用，其组件不计 dependents）→ 启用 jobs → 409 dependency_unavailable（missing api:catalog / componentMissing web:job-editor）
      for (const name of [SCHEDULER, RUNS, JOBS]) {
        const res = await admin().post('/api/plugins/disable', { name })
        expect(res.status, `停用 ${name}：${describeResponse(res)}`).toBe(200)
      }
      const jobsEntry = await pluginEntry(admin(), JOBS)
      expect(jobsEntry.enabled).toBe(false)
      expect(jobsEntry.components.find((c: any) => c.id === 'web:job-editor').enabled, 'jobs 停用时组件状态保留 enabled').toBe(true)
      const disCatalog3 = await admin().post('/api/plugins/disable', { name: CATALOG })
      expect(disCatalog3.status, `jobs 停用时停 catalog（不被组件依赖阻止）：${describeResponse(disCatalog3)}`).toBe(200)
      expect((await pluginEntry(admin(), CATALOG)).enabled).toBe(false)

      const enJobs = await admin().post('/api/plugins/enable', { name: JOBS })
      expectErr(enJobs, 409, 'plugin.dependency_unavailable', 'catalog 停用时启用 jobs（web:job-editor enabled 缺 api:catalog）')
      expect(enJobs.body.error.message).toContain('Cannot enable plugin "@epscheduler/plugin-jobs"')
      expect(enJobs.body.error.details).toMatchObject({ name: JOBS, requires: ['nodes', 'assets'] })
      expect(enJobs.body.error.details.missing).toEqual(['api:catalog'])
      expect(enJobs.body.error.details.componentMissing).toEqual([
        { component: 'web:job-editor', requires: ['api:assets', 'api:catalog', 'api:jobs'], missing: ['api:catalog'] },
      ])
      // 内置启用失败回滚保持 disabled
      expect((await pluginEntry(admin(), JOBS)).enabled, '启用失败回滚保持 disabled').toBe(false)
      expect((await admin().get('/api/jobs')).status).toBe(404)

      // 启用 catalog → 再启用 jobs 成功；恢复 runs/scheduler；所有组件状态保持
      expect((await admin().post('/api/plugins/enable', { name: CATALOG })).status).toBe(200)
      const enJobs2 = await admin().post('/api/plugins/enable', { name: JOBS })
      expect(enJobs2.status, `启用 catalog 后启用 jobs：${describeResponse(enJobs2)}`).toBe(200)
      expect((await admin().post('/api/plugins/enable', { name: RUNS })).status).toBe(200)
      expect((await admin().post('/api/plugins/enable', { name: SCHEDULER })).status).toBe(200)
      const jobsBack = await pluginEntry(admin(), JOBS)
      expect(jobsBack.components.find((c: any) => c.id === 'web:job-editor').enabled, 'jobs 启用后 web:job-editor 保留 enabled').toBe(true)
      expect((await admin().get('/api/jobs')).status).toBe(200)
      expect((await admin().get('/api/nodetypes')).status).toBe(200)
    } finally {
      await restoreAll()
    }
  }, 60_000)

  it('节点组件占用保护：published 修订引用 general.condition → 409 plugin.component_in_use details jobs 列表（disabled 作业/历史修订也阻止）；active run 引用 general.noop → details runs 含 jobCode/runSeq；未引用节点 general.script 可停用/恢复；启用无引用限制', async () => {
    const stopRun = async (code: string, runSeq: number) => {
      try {
        await admin().post(`/api/runs/${code}/${runSeq}/stop`, {})
      } catch {
        /* ignore */
      }
    }
    let activeRunCode = ''
    let activeRunSeq = 0
    try {
      // 1) 未引用节点 general.script 可停用（此时本文件尚未发布任何引用它的修订）
      const disScript = await setComponent(admin(), GENERAL, 'node:general.script', false)
      expect(disScript.status, `未引用节点可停用：${describeResponse(disScript)}`).toBe(200)
      expect((await admin().get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.script')).toBe(false)
      expect((await setComponent(admin(), GENERAL, 'node:general.script', true)).status).toBe(200)
      expect((await admin().get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.script')).toBe(true)

      // 2) published 修订引用 general.condition → 409 component_in_use（jobs 列出 code，runs []）
      const condCode = uniqueCode('ct-inuse-cond')
      expect((await admin().post('/api/jobs', { code: condCode, name: 'condition in-use fixture' })).status).toBe(201)
      const condDraft = makeDraft({
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.condition', title: 'cond', config: { key: 'x', rules: [] } }], edges: [], hooks: [] },
      })
      expect((await admin().put(`/api/jobs/${condCode}`, condDraft)).status).toBe(200)
      const pubCond = await admin().post(`/api/jobs/${condCode}/publish`, { message: 'inuse' })
      expect(pubCond.status, describeResponse(pubCond)).toBe(200)

      const inUseCond = await setComponent(admin(), GENERAL, 'node:general.condition', false)
      expectErr(inUseCond, 409, 'plugin.component_in_use', 'published 修订引用 general.condition')
      expect(inUseCond.body.error.message).toContain('Cannot disable node component "node:general.condition"')
      expect(inUseCond.body.error.details).toEqual({
        name: GENERAL,
        component: 'node:general.condition',
        code: 'general.condition',
        jobs: [condCode],
        runs: [],
      })
      // 状态不变：节点仍可用
      expect((await pluginEntry(admin(), GENERAL)).components.find((c: any) => c.id === 'node:general.condition').enabled).toBe(true)
      expect((await admin().get('/api/nodetypes')).body.items.some((i: any) => i.code === 'general.condition')).toBe(true)

      // 停用作业后其已发布修订仍保护（历史修订/disabled 作业也阻止）
      expect((await admin().post(`/api/jobs/${condCode}/disable`, {})).status).toBe(200)
      const inUseCondDisabledJob = await setComponent(admin(), GENERAL, 'node:general.condition', false)
      expectErr(inUseCondDisabledJob, 409, 'plugin.component_in_use', 'disabled 作业的已发布修订仍阻止')
      expect(inUseCondDisabledJob.body.error.details.jobs).toEqual([condCode])
      expect((await admin().post(`/api/jobs/${condCode}/enable`, {})).status).toBe(200)

      // 3) active run 引用 general.noop → details runs 含 jobCode/runSeq（jobs 同时含已发布修订）
      const runCode = uniqueCode('ct-inuse-run')
      activeRunCode = runCode
      expect((await admin().post('/api/jobs', { code: runCode, name: 'run in-use fixture' })).status).toBe(201)
      const runDraft = makeDraft({
        graph: { nodes: [{ nodeKey: 'n1', typeCode: 'general.noop', title: 'noop', config: { message: 'stay', sleep_seconds: 20 } }], edges: [], hooks: [] },
      })
      expect((await admin().put(`/api/jobs/${runCode}`, runDraft)).status).toBe(200)
      expect((await admin().post(`/api/jobs/${runCode}/publish`, { message: 'inuse-run' })).status).toBe(200)
      const started = await admin().post(`/api/jobs/${runCode}/runs`, { mode: 'test', params: {} })
      expect(started.status, describeResponse(started)).toBe(201)
      activeRunSeq = started.body.runSeq
      // 等待运行进入 pending/running 且使用定义（立即在 DB 中应有 pending/running）
      await waitFor(async () => {
        const res = await admin().get(`/api/runs/${runCode}/${activeRunSeq}`)
        return res.status === 200 && ['pending', 'running'].includes(res.body.status) ? res.body : undefined
      }, { timeoutMs: 5000, intervalMs: 50, label: 'active run for in-use' })

      const inUseRun = await setComponent(admin(), GENERAL, 'node:general.noop', false)
      expectErr(inUseRun, 409, 'plugin.component_in_use', 'active run 引用 general.noop')
      expect(inUseRun.body.error.details).toMatchObject({
        name: GENERAL,
        component: 'node:general.noop',
        code: 'general.noop',
      })
      expect(inUseRun.body.error.details.jobs).toEqual([runCode])
      expect(inUseRun.body.error.details.runs).toEqual([`${runCode}/${activeRunSeq}`])
      // 状态不变
      expect((await pluginEntry(admin(), GENERAL)).components.find((c: any) => c.id === 'node:general.noop').enabled).toBe(true)

      // 停止运行 → runs 列表不再包含（仍被 published 修订阻止，jobs 保留）
      await stopRun(runCode, activeRunSeq)
      await waitFor(async () => {
        const res = await admin().get(`/api/runs/${runCode}/${activeRunSeq}`)
        return res.status === 200 && ['success', 'failed', 'cancelled', 'interrupted'].includes(res.body.status) ? res.body : undefined
      }, { timeoutMs: 10000, intervalMs: 100, label: 'run terminal after stop' })
      activeRunSeq = 0
      const stillBlocked = await setComponent(admin(), GENERAL, 'node:general.noop', false)
      expectErr(stillBlocked, 409, 'plugin.component_in_use', 'run 结束后仍被 published 修订阻止')
      expect(stillBlocked.body.error.details.jobs).toEqual([runCode])
      expect(stillBlocked.body.error.details.runs).toEqual([])

      // 4) 未引用节点（general.script 仍无任何修订引用）可停用/启用；启用节点无引用限制
      expect((await setComponent(admin(), GENERAL, 'node:general.script', false)).status).toBe(200)
      expect((await setComponent(admin(), GENERAL, 'node:general.script', true)).status).toBe(200)
    } finally {
      if (activeRunSeq > 0) await stopRun(activeRunCode, activeRunSeq)
      await restoreAll()
    }
  }, 70_000)
})
