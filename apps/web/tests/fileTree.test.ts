import { describe, expect, it } from 'vitest'
import type { CodeAssetFile } from '../src/api/types'
import {
  MAX_FILE_TREE_DEPTH,
  buildFileBreadcrumbs,
  buildFileTree,
  formatDirectoryPath,
  listDirectory,
  listDirectoryFromTree,
  normalizeDirectoryPath,
  searchDirectoryListing,
} from '../src/utils/fileTree'

function file(path: string, modifiedAt = '2026-01-01T00:00:00.000Z', bytes = 128): CodeAssetFile {
  return { path, bytes, modifiedAt }
}

function sampleFiles(): CodeAssetFile[] {
  return [
    file('jobs/a.py', '2026-01-01T10:00:00.000Z'),
    file('jobs/sub/b.js', '2026-03-01T10:00:00.000Z'),
    file('jobs/sub/deep/c.ts', '2026-02-01T10:00:00.000Z'),
    file('scripts/c.ts', '2026-01-15T10:00:00.000Z'),
    file('files/x.py', '2026-02-15T10:00:00.000Z'),
    file('root.py', '2026-01-10T10:00:00.000Z'),
  ]
}

describe('文件目录树纯函数（utils/fileTree）', () => {
  it('根目录只显示顶层目录与无斜杠的根级文件（目录在前），不显示子目录里的文件', () => {
    expect(MAX_FILE_TREE_DEPTH).toBe(12)
    const root = buildFileTree(sampleFiles())
    const listing = listDirectoryFromTree(root, '')
    expect(listing.currentDir).toBe('')
    expect(listing.directories.map((d) => d.path)).toEqual(['files', 'jobs', 'scripts'])
    expect(listing.directories.map((d) => d.name)).toEqual(['files', 'jobs', 'scripts'])
    expect(listing.files.map((f) => f.path)).toEqual(['root.py'])
    // 深层文件不出现在根目录
    expect(listing.files.map((f) => f.path)).not.toContain('jobs/a.py')
    expect(listing.files.map((f) => f.path)).not.toContain('jobs/sub/b.js')
  })

  it('进入目录后只显示该目录的直接子目录与直接文件（不递归平铺），任意嵌套逐层展开', () => {
    const files = sampleFiles()
    const jobs = listDirectory(files, 'jobs')
    expect(jobs.currentDir).toBe('jobs')
    expect(jobs.directories.map((d) => d.path)).toEqual(['jobs/sub'])
    expect(jobs.files.map((f) => f.path)).toEqual(['jobs/a.py'])

    const sub = listDirectory(files, 'jobs/sub')
    expect(sub.directories.map((d) => d.path)).toEqual(['jobs/sub/deep'])
    expect(sub.files.map((f) => f.path)).toEqual(['jobs/sub/b.js'])
    expect(sub.files.map((f) => f.path)).not.toContain('jobs/a.py')
    expect(sub.files.map((f) => f.path)).not.toContain('jobs/sub/deep/c.ts')

    const deep = listDirectory(files, 'jobs/sub/deep')
    expect(deep.directories).toEqual([])
    expect(deep.files.map((f) => f.path)).toEqual(['jobs/sub/deep/c.ts'])

    // 规范化首尾/重复斜杠
    expect(normalizeDirectoryPath('jobs//sub/')).toBe('jobs/sub')
    expect(listDirectory(files, '/jobs/sub/').files.map((f) => f.path)).toEqual(['jobs/sub/b.js'])
    expect(formatDirectoryPath('jobs/sub')).toBe('jobs/sub/')
  })

  it('递归文件数与子树最近修改时间：父目录聚合后代，目录按名称升序、文件按文件名升序', () => {
    const files = [
      ...sampleFiles(),
      file('jobs/zeta.py', '2026-01-05T10:00:00.000Z'),
      file('jobs/alpha.py', '2026-01-02T10:00:00.000Z'),
      file('jobs/sub/aaa.ts', '2026-01-03T10:00:00.000Z'),
      file('zzz/a.py'),
      file('aaa/z.py'),
    ]
    const root = listDirectory(files, '')
    expect(root.directories.map((d) => d.name)).toEqual(['aaa', 'files', 'jobs', 'scripts', 'zzz'])
    const jobs = listDirectory(files, 'jobs')
    expect(jobs.directories.map((d) => d.name)).toEqual(['sub'])
    const jobsEntry = root.directories.find((d) => d.path === 'jobs')!
    expect(jobsEntry.fileCount).toBe(6)
    expect(jobsEntry.latestModifiedAt).toBe('2026-03-01T10:00:00.000Z')
    const sub = jobs.directories.find((d) => d.path === 'jobs/sub')!
    expect(sub.fileCount).toBe(3)
    expect(sub.latestModifiedAt).toBe('2026-03-01T10:00:00.000Z')
    const deep = listDirectory(files, 'jobs/sub/deep')
    expect(deep.directories).toEqual([])
    expect(deep.files.map((f) => f.path)).toEqual(['jobs/sub/deep/c.ts'])
    // jobs 直接文件按文件名升序（不是完整路径或 API 原始顺序）
    expect(jobs.files.map((f) => f.path)).toEqual([
      'jobs/a.py',
      'jobs/alpha.py',
      'jobs/zeta.py',
    ])
    // 目录总在文件前：即使目录名比文件名排序靠后
    const names = [...root.directories.map((d) => d.name), ...root.files.map((f) => f.path)]
    expect(names.indexOf('zzz')).toBeLessThan(names.indexOf('root.py'))
  })

  it('支持最多 12 段逻辑路径的任意深度嵌套', () => {
    const dirs = Array.from({ length: 11 }, (_, index) => `d${index + 1}`)
    const deepPath = `${dirs.join('/')}/leaf.py`
    expect(deepPath.split('/')).toHaveLength(12)
    const files = [file(deepPath, '2026-04-01T00:00:00.000Z')]
    expect(listDirectory(files, '').directories.map((d) => d.path)).toEqual(['d1'])
    for (let index = 0; index < dirs.length - 1; index += 1) {
      const current = dirs.slice(0, index + 1).join('/')
      const listing = listDirectory(files, current)
      expect(listing.files).toEqual([])
      expect(listing.directories.map((d) => d.name)).toEqual([dirs[index + 1]])
      expect(listing.directories[0]?.fileCount).toBe(1)
    }
    const leafDir = dirs.join('/')
    const leafListing = listDirectory(files, leafDir)
    expect(leafListing.directories).toEqual([])
    expect(leafListing.files.map((f) => f.path)).toEqual([deepPath])
    expect(leafListing.files[0]?.modifiedAt).toBe('2026-04-01T00:00:00.000Z')
    // 根节点的递归计数包含最深文件
    expect(listDirectoryFromTree(buildFileTree(files), '').directories[0]?.fileCount).toBe(1)
  })

  it('搜索仅过滤当前目录直接子目录与直接文件（名称/路径包含，大小写不敏感），不命中深层文件', () => {
    const rootListing = listDirectory(sampleFiles(), '')
    // 根目录搜索深层文件名不得显示子目录文件，也不得匹配到任何根级条目
    const deepSearch = searchDirectoryListing(rootListing, 'b.js')
    expect(deepSearch.directories).toEqual([])
    expect(deepSearch.files).toEqual([])
    expect(searchDirectoryListing(rootListing, 'deep').directories).toEqual([])
    // 根目录搜索可直接命中目录名称/路径
    expect(searchDirectoryListing(rootListing, 'jobs').directories.map((d) => d.path)).toEqual(['jobs'])
    expect(searchDirectoryListing(rootListing, 'JOBS/').directories.map((d) => d.path)).toEqual(['jobs']) // 目录展示路径 jobs/
    // 进入 jobs 目录后可命中直接子目录 sub，但不显示深层 b.js/c.ts
    const jobsListing = listDirectory(sampleFiles(), 'jobs')
    expect(searchDirectoryListing(jobsListing, 'sub').directories.map((d) => d.path)).toEqual(['jobs/sub'])
    expect(searchDirectoryListing(jobsListing, 'b.js').files).toEqual([])
    expect(searchDirectoryListing(jobsListing, 'jobs/sub').directories.map((d) => d.path)).toEqual(['jobs/sub'])
    expect(searchDirectoryListing(jobsListing, 'a.py').files.map((f) => f.path)).toEqual(['jobs/a.py'])
    expect(searchDirectoryListing(jobsListing, 'JOBS/A').files.map((f) => f.path)).toEqual(['jobs/a.py'])
    // 进入 jobs/sub 后可命中直接文件 b.js，但深层 c.ts 仍不显示
    const subListing = listDirectory(sampleFiles(), 'jobs/sub')
    expect(searchDirectoryListing(subListing, 'B.JS').files.map((f) => f.path)).toEqual(['jobs/sub/b.js'])
    expect(searchDirectoryListing(subListing, 'c.ts').files).toEqual([])
    expect(searchDirectoryListing(subListing, 'deep').directories.map((d) => d.path)).toEqual(['jobs/sub/deep'])
    // 空/空白 query 返回原列表
    expect(searchDirectoryListing(subListing, '  ')).toBe(subListing)
    expect(searchDirectoryListing(subListing, '')).toBe(subListing)
  })

  it('面包屑：根 + 每级累积路径，根 testid 固定、其余按 codeAssetSlug(segPath)，当前段标记 isCurrent', () => {
    const root = buildFileBreadcrumbs('')
    expect(root).toEqual([
      {
        name: '根目录',
        path: '',
        slug: 'root',
        testId: 'files-breadcrumb-root',
        isRoot: true,
        isCurrent: true,
      },
    ])
    const items = buildFileBreadcrumbs('/jobs/sub/')
    expect(items.map((item) => ({ name: item.name, path: item.path, testId: item.testId, isCurrent: item.isCurrent }))).toEqual([
      { name: '根目录', path: '', testId: 'files-breadcrumb-root', isCurrent: false },
      { name: 'jobs', path: 'jobs', testId: 'files-breadcrumb-jobs', isCurrent: false },
      { name: 'sub', path: 'jobs/sub', testId: 'files-breadcrumb-jobs-sub', isCurrent: true },
    ])
    expect(items[0]?.isRoot).toBe(true)
    expect(items[1]?.isRoot).toBe(false)
    expect(items[2]?.slug).toBe('jobs-sub')
    // 特殊字符目录沿用 codeAssetSlug 规则（非 ASCII 段会被清洗，不影响累积路径）
    const encoded = buildFileBreadcrumbs('jobs/sub_dir')
    expect(encoded[2]?.testId).toBe('files-breadcrumb-jobs-sub-dir')
    expect(encoded[2]?.path).toBe('jobs/sub_dir')
    expect(encoded[2]?.isCurrent).toBe(true)
  })

  it('目录树可空：不存在的虚拟当前目录（删除最后一项后）返回空列表，面包屑仍可显示并返回', () => {
    const files = sampleFiles().filter((f) => f.path !== 'jobs/sub/deep/c.ts')
    const deepListing = listDirectory(files, 'jobs/sub/deep')
    expect(deepListing.currentDir).toBe('jobs/sub/deep')
    expect(deepListing.directories).toEqual([])
    expect(deepListing.files).toEqual([])
    // deep 已不在树中，但祖先仍是直接子目录
    expect(listDirectory(files, 'jobs/sub').directories).toEqual([])
    const crumbs = buildFileBreadcrumbs('jobs/sub/deep')
    expect(crumbs.map((c) => c.testId)).toEqual([
      'files-breadcrumb-root',
      'files-breadcrumb-jobs',
      'files-breadcrumb-jobs-sub',
      'files-breadcrumb-jobs-sub-deep',
    ])
    expect(crumbs.at(-1)?.isCurrent).toBe(true)
    // 删除 files 目录最后一个文件后，用户仍可停留在虚拟 files 目录并看到 dir-empty
    const onlyFilesDir = [file('files/only.py')]
    expect(listDirectory(onlyFilesDir, 'files').files).toHaveLength(1)
    expect(listDirectory([], 'files')).toEqual({ currentDir: 'files', directories: [], files: [] })
    expect(buildFileBreadcrumbs('files').map((c) => c.testId)).toEqual([
      'files-breadcrumb-root',
      'files-breadcrumb-files',
    ])
  })
})
