/**
 * 私有迁移演练（默认跳过；不在公开仓库放真实导出）：
 *   EPS_MIGRATION_EXPORT_DIR=<私有的旧版导出 YAML 目录或单文件>
 *   EPS_PRIVATE_PLUGIN_BUNDLE=<私有插件离线 bundle 目录/.tgz，可选；安装后导入才能校验私有节点>
 *   EPS_PRIVATE_PLUGIN_PACKAGE=<私有插件包名，可选；省略时从 resolve-bundle 取唯一/全部候选>
 *   EPS_PRIVATE_PLUGIN_SHA256=<可选：所选包在索引里的 sha256；省略时由 resolve-bundle 推导>
 *   EPS_MIGRATION_EXPECT_COUNT=<可选：期望迁移的作业数，例如 21>
 * 流程：安装私有插件 → 对每个旧导出 preview（ok=true）→ apply → 逐作业与 legacy 定义字段对拍
 *      → v1 export 往返 preview 一致。结果写 reports/tests/private-migration-rehearsal.json。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { describeResponse } from '../helpers/client.ts'
import { REPO_ROOT } from '../helpers/harness.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'

const EXPORT_DIR = process.env.EPS_MIGRATION_EXPORT_DIR
const PRIVATE_BUNDLE = process.env.EPS_PRIVATE_PLUGIN_BUNDLE
const PRIVATE_PACKAGE = process.env.EPS_PRIVATE_PLUGIN_PACKAGE
const PRIVATE_SHA = process.env.EPS_PRIVATE_PLUGIN_SHA256
const EXPECT_COUNT = process.env.EPS_MIGRATION_EXPECT_COUNT ? Number(process.env.EPS_MIGRATION_EXPECT_COUNT) : undefined

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const reportsDir = join(REPO_ROOT, 'reports/tests')
const reportFile = join(reportsDir, 'private-migration-rehearsal.json')

type Diff = { path: string; expected: unknown; actual: unknown }

function camelizeKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase())
}

function mapSchedule(s: any): any {
  if (!s) return { kind: 'manual', timezone: 'Asia/Shanghai' }
  if (s.kind === 'cron') {
    return {
      kind: 'cron',
      cron: s.cron,
      timezone: s.timezone ?? 'Asia/Shanghai',
      misfireGraceSeconds: s.misfireGraceSeconds ?? s.misfire_grace_seconds ?? 86340,
      coalesce: s.coalesce ?? true,
    }
  }
  if (s.kind === 'interval') {
    return {
      kind: 'interval',
      intervalSeconds: s.intervalSeconds ?? s.interval_seconds,
      timezone: s.timezone ?? 'Asia/Shanghai',
      misfireGraceSeconds: s.misfireGraceSeconds ?? s.misfire_grace_seconds ?? 86340,
      coalesce: s.coalesce ?? true,
    }
  }
  if (s.kind === 'date') return { kind: 'date', runDate: s.runDate ?? s.run_date, timezone: s.timezone ?? 'Asia/Shanghai' }
  return { kind: 'manual', timezone: s.timezone ?? 'Asia/Shanghai' }
}

/**
 * 旧 general.script config 的 `python` 字段在导入时归一为 `runtime`（已有 runtime 优先，python 丢弃）；
 * language 不主动写入（缺省 python）。general.code 不变。仅用于旧 YAML/带残留旧字段的 v1 导出对拍。
 */
function normalizeLegacyScriptConfig(typeCode: unknown, config: any): any {
  if (typeCode !== 'general.script' || config === null || typeof config !== 'object' || Array.isArray(config)) return config
  if (!Object.prototype.hasOwnProperty.call(config, 'python')) return config
  const out: Record<string, unknown> = { ...config }
  if (!Object.prototype.hasOwnProperty.call(out, 'runtime') && out.python !== undefined) out.runtime = out.python
  delete out.python
  return out
}

function mapLegacyNode(n: any): any {
  const typeCode = n.typeCode ?? n.type_code
  const node: any = {
    nodeKey: n.nodeKey ?? n.node_key,
    typeCode,
    title: n.title ?? '',
    config: normalizeLegacyScriptConfig(typeCode, n.config ?? {}),
    retryOverride: n.retryOverride ?? n.retry_override ?? null,
    retryIntervalSeconds: n.retryIntervalSeconds ?? n.retry_interval_s ?? null,
    timeoutOverride: n.timeoutOverride ?? n.timeout_override ?? null,
  }
  const res = n.resource
  if (res && typeof res === 'object') {
    // 空值等价于未声明（旧导出会把未设置的资源键写成空字符串），v1 导入归一化后省略
    const entries = Object.entries(res).filter(([, v]) => v !== '' && v !== null && v !== undefined)
    if (entries.length > 0) {
      node.resource = Object.fromEntries(entries.map(([k, v]) => [camelizeKey(k), v]))
    }
  }
  if (n.pos) node.pos = { x: n.pos.x ?? 0, y: n.pos.y ?? 0 }
  return node
}

function mapLegacyJob(item: any): any {
  const job = item.job ?? {}
  const graph = item.graph ?? {}
  const draft: any = {
    name: job.name ?? job.code,
    description: job.description ?? '',
    group: job.group_name ?? job.group ?? '',
    tags: job.tags ?? [],
    schedule: mapSchedule(job.schedule),
    concurrency: {
      policy: job.concurrency?.policy ?? 'skip',
      queueLimit: job.concurrency?.queue_limit ?? job.concurrency?.queueLimit ?? 5,
      maxParallelNodes: job.concurrency?.max_parallel_nodes ?? job.concurrency?.maxParallelNodes ?? -1,
    },
    defaultParams: job.default_params ?? job.defaultParams ?? {},
    retryNum: job.retry_num ?? job.retryNum ?? 0,
    nodeTimeoutSeconds: job.node_timeout_seconds ?? job.nodeTimeoutSeconds ?? 0,
    runTimeoutSeconds: job.run_timeout_seconds ?? job.runTimeoutSeconds ?? 0,
    graph: {
      nodes: (graph.nodes ?? []).map(mapLegacyNode),
      edges: (graph.edges ?? []).map((e: any) => ({
        fromNodeKey: e.fromNodeKey ?? e.from_node_key,
        toNodeKey: e.toNodeKey ?? e.to_node_key,
        condition: e.condition ?? null,
      })),
      hooks: (graph.hooks ?? []).map((h: any) => {
        const hookTypeCode = h.typeCode ?? h.type_code ?? h.action?.type_code ?? h.action?.typeCode
        const hook: any = {
          event: h.event,
          typeCode: hookTypeCode,
          config: normalizeLegacyScriptConfig(hookTypeCode, h.config ?? h.action?.config ?? {}),
        }
        const title = h.title ?? h.action?.title
        if (title !== undefined) hook.title = title
        return hook
      }),
    },
  }
  return draft
}

/** 递归子集比较：expected 的每个键都必须与 actual 一致（actual 可有服务端补全的默认字段）。 */
function collectDiffs(expected: any, actual: any, path: string, out: Diff[]): void {
  if (expected === null || typeof expected !== 'object') {
    if (actual !== expected) out.push({ path, expected, actual })
    return
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      out.push({ path, expected: `array(len=${expected.length})`, actual })
      return
    }
    expected.forEach((v, i) => collectDiffs(v, actual[i], `${path}[${i}]`, out))
    return
  }
  if (actual === null || typeof actual !== 'object') {
    out.push({ path, expected, actual })
    return
  }
  for (const [k, v] of Object.entries(expected)) {
    if (!(k in actual)) {
      out.push({ path: `${path}.${k}`, expected: v, actual: '<missing>' })
      continue
    }
    collectDiffs(v, actual[k], `${path}.${k}`, out)
  }
}

function listYamlFiles(path: string): string[] {
  if (!existsSync(path)) return []
  if (statSync(path).isFile()) return [path]
  return readdirSync(path)
    .filter((f) => /\.(ya?ml)$/i.test(f))
    .sort()
    .map((f) => join(path, f))
}

describe.skipIf(!EXPORT_DIR)('私有迁移演练（旧导出 → v1 导入 → 导出往返）', () => {
  it('安装私有插件（如提供）、逐一 preview/apply 旧导出并逐作业对拍定义', async () => {
    const exportPath = resolve(EXPORT_DIR!)
    const files = listYamlFiles(exportPath)
    expect(files.length, `导出目录缺少 YAML：${exportPath}`).toBeGreaterThan(0)

    // 0) 私有插件 bundle（可选）
    const steps: string[] = []
    if (PRIVATE_BUNDLE) {
      const bundlePath = resolve(PRIVATE_BUNDLE)
      expect(existsSync(bundlePath), `私有插件 bundle 不存在：${bundlePath}`).toBe(true)
      let packages: string[] = PRIVATE_PACKAGE ? [PRIVATE_PACKAGE] : []
      let sha = PRIVATE_SHA
      const resolved = await admin().post('/api/plugins/resolve-bundle', { path: bundlePath })
      expect(resolved.status, `resolve-bundle 私有插件：${describeResponse(resolved)}`).toBe(200)
      if (packages.length === 0) packages = resolved.body.plugins.map((p: any) => p.name)
      for (const pkg of packages) {
        const cand = resolved.body.plugins.find((p: any) => p.name === pkg)
        expect(cand, `bundle 中找不到包 ${pkg}`).toBeTruthy()
        const expectedSha = sha && packages.length === 1 ? sha : cand.sha256
        const installed = await admin().post('/api/plugins/install-bundle', {
          path: bundlePath,
          package: pkg,
          confirm: true,
          expected: { commit: resolved.body.release.commit, sha256: expectedSha },
        })
        expect([200, 201], `安装私有插件 ${pkg}：${describeResponse(installed)}`).toContain(installed.status)
        steps.push(`installed ${pkg}@${cand.version}`)
      }
    }

    // 1) 解析所有旧导出，按 code 去重
    const legacyByCode = new Map<string, { file: string; item: any }>()
    const docs: { file: string; yaml: string; codes: string[] }[] = []
    let totalEntries = 0
    for (const file of files) {
      const yaml = readFileSync(file, 'utf8')
      const doc = parseYaml(yaml) as any
      const jobs = Array.isArray(doc?.jobs) ? doc.jobs : []
      const codes: string[] = []
      for (const item of jobs) {
        totalEntries += 1
        const code = String(item?.job?.code ?? item?.job?.Code ?? '')
        if (!code) continue
        codes.push(code)
        if (!legacyByCode.has(code)) legacyByCode.set(code, { file, item })
      }
      docs.push({ file, yaml, codes })
    }
    expect(legacyByCode.size, '未能从旧导出中解析出任何作业 code').toBeGreaterThan(0)
    if (EXPECT_COUNT !== undefined) {
      expect(legacyByCode.size, `旧导出作业数应为 ${EXPECT_COUNT}`).toBe(EXPECT_COUNT)
    }

    // 2) 逐个文档 preview + apply
    const applied = new Set<string>()
    for (const d of docs) {
      const preview = await admin().post('/api/transfer/import/preview', { yaml: d.yaml })
      expect(preview.status, `preview ${d.file}：${describeResponse(preview)}`).toBe(200)
      expect(preview.body.ok, `preview 校验未通过 ${d.file}：${JSON.stringify(preview.body.issues?.filter((i: any) => i.level === 'error'))}`).toBe(true)
      const apply = await admin().post('/api/transfer/import/apply', { yaml: d.yaml })
      expect([200, 201], `apply ${d.file}：${describeResponse(apply)}`).toContain(apply.status)
      for (const c of d.codes) applied.add(c)
      steps.push(`applied ${d.codes.length} jobs from ${d.file.split('/').pop()}`)
    }
    expect(applied.size).toBe(legacyByCode.size)

    // 3) 逐作业对拍 legacy 定义 vs 导入后 JobDetail
    const diffs: { code: string; diffs: Diff[] }[] = []
    const roundtripDiffs: { code: string; diffs: Diff[]; previewOk: boolean; issues?: any[] }[] = []
    for (const [code, { item }] of legacyByCode) {
      const res = await admin().get(`/api/jobs/${code}`)
      expect(res.status, `读取导入后的作业 ${code}：${describeResponse(res)}`).toBe(200)
      const detail = res.body
      const expected = mapLegacyJob(item)
      const jobDiffs: Diff[] = []
      collectDiffs(expected, detail.draft, 'draft', jobDiffs)
      // docs/migration.md：导入后一律停用（legacy enabled 仅作运维元数据），启用必须显式调用
      if (detail.enabled !== false) {
        jobDiffs.push({ path: 'enabled', expected: false, actual: detail.enabled })
      }
      if (detail.nextRunAt !== null) {
        jobDiffs.push({ path: 'nextRunAt', expected: null, actual: detail.nextRunAt })
      }
      if (detail.revisionNo === null || detail.revisionNo === undefined) {
        jobDiffs.push({ path: 'revisionNo', expected: '>=1 (导入生成 rev1)', actual: detail.revisionNo })
      }
      if (jobDiffs.length > 0) diffs.push({ code, diffs: jobDiffs })

      // v1 export 往返：definition 与当前草稿一致，preview 通过
      const exp = await admin().get(`/api/jobs/${code}/export`)
      expect(exp.status, `export ${code}：${describeResponse(exp)}`).toBe(200)
      const expDiffs: Diff[] = []
      collectDiffs(exp.body.definition, detail.draft, 'definition', expDiffs)
      const rp = await admin().post('/api/transfer/import/preview', { yaml: exp.body.yaml })
      const rpOk = rp.status === 200 && rp.body.ok === true
      if (expDiffs.length > 0 || !rpOk) {
        roundtripDiffs.push({ code, diffs: expDiffs, previewOk: rpOk, issues: rp.body?.issues })
      }
    }

    mkdirSync(dirname(reportFile), { recursive: true })
    const report = {
      at: new Date().toISOString(),
      exportPath,
      files: files.length,
      legacyEntries: totalEntries,
      uniqueCodes: legacyByCode.size,
      expectCount: EXPECT_COUNT ?? null,
      applied: applied.size,
      definitionDiffCount: diffs.length,
      definitionDiffs: diffs,
      roundtripDiffCount: roundtripDiffs.length,
      roundtripDiffs,
      steps,
    }
    writeFileSync(reportFile, JSON.stringify(report, null, 2))

    expect(diffs, `导入后的定义与旧导出不一致（详见 ${reportFile}）：\n${JSON.stringify(diffs.slice(0, 8), null, 2)}`).toEqual([])
    expect(roundtripDiffs, `v1 导出往返不一致（详见 ${reportFile}）`).toEqual([])
  }, 180_000)
})
