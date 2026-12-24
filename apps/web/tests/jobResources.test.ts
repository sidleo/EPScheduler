import { describe, expect, it } from 'vitest'
import type { JobDraft } from '../src/api/types'
import {
  MockCodeAssetError,
  type MockCodeAssetStore,
} from '../src/api/mockCodeAssets'
import {
  jobResourceBundleEntries,
  mockDeleteJobResource,
  mockListJobResources,
  mockMigrateJobResources,
  mockReadJobResource,
  mockSaveJobResource,
  validateJobResourceBundleEntries,
} from '../src/api/mockJobResources'
import {
  displayResourcePath,
  isJobResourceRef,
  isLegacyPersonalRef,
  jobResourceLogicalPath,
  toJobResourceRef,
  validateJobResourcePath,
} from '../src/utils/jobResources'

const draft = (): JobDraft =>
  ({
    name: 'job',
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow' },
    graph: {
      nodes: [
        {
          nodeKey: 'n1',
          typeCode: 'general.code',
          config: { module_path: 'jobs/legacy.py', language: 'python' },
        },
        {
          nodeKey: 'n2',
          typeCode: 'general.script',
          config: { path: 'scripts/legacy.py', language: 'python' },
        },
        { nodeKey: 'n3', typeCode: 'general.noop', config: { note: 'jobs/legacy.py' } },
      ],
      edges: [],
      hooks: [],
    },
    relatedResources: [],
    variableDefs: [],
    defaultParams: {},
    tags: [],
  } as unknown as JobDraft)

describe('作业资源路径/引用纯函数（utils/jobResources）', () => {
  it('job:// 引用、逻辑路径与 legacy 个人共享引用判定', () => {
    expect(isJobResourceRef('job://jobs/a.py')).toBe(true)
    expect(isJobResourceRef('jobs/a.py')).toBe(false)
    expect(isLegacyPersonalRef('jobs/a.py')).toBe(true)
    expect(isLegacyPersonalRef('job://jobs/a.py')).toBe(false)
    expect(isLegacyPersonalRef('')).toBe(false)
    expect(jobResourceLogicalPath('job://jobs/sub/a.py')).toBe('jobs/sub/a.py')
    expect(toJobResourceRef('/jobs/a.py/')).toBe('job://jobs/a.py')
    expect(displayResourcePath('job://jobs/a.py')).toBe('job://jobs/a.py')
    expect(displayResourcePath('jobs/a.py')).toBe('jobs/a.py')
  })

  it('路径校验：允许任意扩展名文本配置文件，≤12 段，拒绝绝对路径/.. /反斜杠/保留名', () => {
    expect(validateJobResourcePath('job://files/config.json')).toEqual({ ok: true, path: 'files/config.json' })
    expect(validateJobResourcePath('jobs/deep/a.py')).toEqual({ ok: true, path: 'jobs/deep/a.py' })
    expect(validateJobResourcePath(Array.from({ length: 12 }, (_, i) => `d${i + 1}`).join('/') + '/a.py').ok).toBe(false) // 13 段
    expect(validateJobResourcePath(Array.from({ length: 11 }, (_, i) => `d${i + 1}`).join('/') + '/a.py').ok).toBe(true) // 12 段
    for (const bad of ['', 'jobs/../x.py', '/jobs/x.py', 'jobs\\x.py', 'jobs/a:b', 'jobs/CON.py', 'jobs/x.py/']) {
      expect(validateJobResourcePath(bad).ok, bad).toBe(false)
    }
  })
})

describe('mock 作业资源：增删改查/摘要/冲突/迁移/bundle', () => {
  it('保存/读取/列表摘要/覆盖冲突/删除与错误码', async () => {
    const store: MockCodeAssetStore = {}
    const empty = await mockListJobResources(store)
    expect(empty.items).toEqual([])
    expect(empty.resourcesDigest).toMatch(/^[0-9a-f]{64}$/)
    const saved = await mockSaveJobResource(store, 'job://jobs/a.py', 'print(1)\n', null)
    expect(saved).toMatchObject({ path: 'jobs/a.py', bytes: 9, created: true })
    expect(await mockReadJobResource(store, 'jobs/a.py')).toMatchObject({ path: 'jobs/a.py', content: 'print(1)\n', sha256: saved.sha256 })
    const listed = await mockListJobResources(store)
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({ path: 'jobs/a.py', bytes: 9, sha256: saved.sha256 })
    expect(listed.resourcesDigest).not.toBe(empty.resourcesDigest)
    await expect(mockSaveJobResource(store, 'jobs/a.py', 'print(2)\n', null)).rejects.toMatchObject({ status: 409, code: 'job_resource_conflict' })
    const updated = await mockSaveJobResource(store, 'jobs/a.py', 'print(2)\n', saved.sha256)
    expect(updated.created).toBe(false)
    expect((await mockListJobResources(store)).resourcesDigest).not.toBe(listed.resourcesDigest)
    await expect(mockSaveJobResource(store, 'jobs/a.py', 'x', null)).rejects.toBeInstanceOf(MockCodeAssetError)
    await expect(mockSaveJobResource(store, 'jobs/a.py', 'a\u0000b', saved.sha256)).rejects.toMatchObject({ code: 'job_resource_not_text' })
    await expect(mockSaveJobResource(store, 'files/config.json', 'x'.repeat(512 * 1024 + 1), null)).rejects.toMatchObject({ code: 'job_resource_too_large' })
    expect((await mockReadJobResource(store, 'files/config.json').catch((e) => e)).code).toBe('job_resource_not_found')
    await expect(mockDeleteJobResource(store, 'jobs/a.py')).resolves.toEqual({ path: 'jobs/a.py', deleted: true })
    await expect(mockDeleteJobResource(store, 'jobs/a.py')).rejects.toMatchObject({ code: 'job_resource_not_found' })
  })

  it('迁移：dryRun 不写入；apply 复制不删除源、rewriteConfig 只改写匹配引用', async () => {
    const jobStore: MockCodeAssetStore = {}
    const personal: MockCodeAssetStore = {
      'jobs/legacy.py': { content: 'legacy', sha256: 'sha-legacy', bytes: 6, updatedAt: 1 },
      'scripts/legacy.py': { content: 'script', sha256: 'sha-script', bytes: 6, updatedAt: 1 },
    }
    const preview = await mockMigrateJobResources(jobStore, personal, draft(), {
      items: [{ fromPath: 'jobs/legacy.py' }, { fromPath: 'scripts/legacy.py', toPath: 'scripts/renamed.py' }],
      rewriteConfig: true,
      dryRun: true,
    })
    expect(preview.dryRun).toBe(true)
    expect(preview.items.map((i) => i.status)).toEqual(['would_migrate', 'would_migrate'])
    expect(preview.items[1]?.toPath).toBe('job://scripts/renamed.py')
    expect(Object.keys(jobStore)).toEqual([])
    expect(preview.draft.graph.nodes[0]?.config?.module_path).toBe('jobs/legacy.py')
    const applied = await mockMigrateJobResources(jobStore, personal, draft(), {
      items: [{ fromPath: 'jobs/legacy.py' }, { fromPath: 'scripts/legacy.py' }],
      rewriteConfig: true,
      dryRun: false,
    })
    expect(applied.items.every((i) => i.ok)).toBe(true)
    expect(applied.draft.graph.nodes[0]?.config?.module_path).toBe('job://jobs/legacy.py')
    expect(applied.draft.graph.nodes[1]?.config?.path).toBe('job://scripts/legacy.py')
    // 未在 items 中的字符串/非引用字段不被改写；原个人文件不删除
    expect(applied.draft.graph.nodes[2]?.config?.note).toBe('job://jobs/legacy.py')
    expect(Object.keys(personal)).toHaveLength(2)
    // 已存在目标时冲突，不覆盖
    const conflict = await mockMigrateJobResources(jobStore, personal, draft(), {
      items: [{ fromPath: 'jobs/legacy.py' }],
      rewriteConfig: false,
      dryRun: false,
    })
    expect(conflict.items[0]?.status).toBe('conflict')
  })

  it('bundle 导出条目与校验：路径/重复/摘要/内容约束', async () => {
    const store: MockCodeAssetStore = {}
    await mockSaveJobResource(store, 'jobs/a.py', 'print(1)\n', null)
    const entries = jobResourceBundleEntries(store)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ path: 'jobs/a.py', content: 'print(1)\n' })
    const valid = await validateJobResourceBundleEntries(entries)
    expect(valid.issues).toEqual([])
    expect(valid.entries[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)
    const bad = await validateJobResourceBundleEntries([
      { path: '../escape.py', content: 'x' },
      { path: 'jobs/a.py', content: 'x' },
      { path: 'jobs/a.py', content: 'y' },
      { path: 'files/c.json', content: '{}', sha256: 'deadbeef' },
    ])
    expect(bad.issues.map((i) => i.code)).toEqual(['invalid_asset_path', 'job_resource_conflict', 'job_resource_digest_mismatch'])
    expect((await validateJobResourceBundleEntries('bad')).issues[0]?.code).toBe('invalid_request')
  })
})
