import type { CodeAssetFile } from '../api/types'
import { codeAssetFileName, codeAssetSlug } from './codeAsset'

/** 逻辑路径由 API 约束最多 12 段；目录树不限制固定层级，任意深度均可展开。 */
export const MAX_FILE_TREE_DEPTH = 12

export interface FileTreeNode {
  /** 目录段名称；根节点为空字符串 */
  name: string
  /** 无首尾斜杠的逻辑目录路径；根节点为空字符串 */
  path: string
  /** 直接子目录（按名称升序） */
  directories: FileTreeNode[]
  /** 当前目录直接文件（按文件名升序，同名按路径） */
  files: CodeAssetFile[]
  /** 含所有后代文件的递归文件数 */
  recursiveFileCount: number
  /** 含所有后代文件的最近修改时间（ISO 字符串），无文件时为 null */
  latestModifiedAt: string | null
}

export interface FileTreeDirectoryEntry {
  name: string
  path: string
  /** 递归文件数 */
  fileCount: number
  latestModifiedAt: string | null
}

export interface FileTreeDirectoryListing {
  /** 规范化后的当前目录（无首尾斜杠；根为 ''） */
  currentDir: string
  /** 当前目录的直接子目录（按名称升序） */
  directories: FileTreeDirectoryEntry[]
  /** 当前目录的直接文件（按文件名升序） */
  files: CodeAssetFile[]
}

export interface FileBreadcrumbItem {
  /** 面包屑显示文案；根为「根目录」 */
  name: string
  /** 累积目录路径；根为 ''，例如 jobs、jobs/sub */
  path: string
  /** 根为 root；其余为 codeAssetSlug(path) */
  slug: string
  testId: string
  isRoot: boolean
  isCurrent: boolean
}

/** 规范化目录路径：去除首尾/重复斜杠与空段（jobs//sub/ → jobs/sub）。 */
export function normalizeDirectoryPath(input: string | null | undefined): string {
  return String(input ?? '')
    .split('/')
    .filter((segment) => segment.length > 0)
    .join('/')
}

/** 目录行展示的完整目录路径（例如 jobs/sub/）。 */
export function formatDirectoryPath(input: string | null | undefined): string {
  const dir = normalizeDirectoryPath(input)
  return dir ? `${dir}/` : '/'
}

/** 文件或目录的逻辑父目录；根级条目返回 ''。 */
export function parentDirectoryPath(path: string): string {
  const segments = String(path ?? '')
    .split('/')
    .filter((segment) => segment.length > 0)
  segments.pop()
  return segments.join('/')
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortTreeFiles(files: CodeAssetFile[]): CodeAssetFile[] {
  return [...files].sort((a, b) => {
    const byName = compareText(codeAssetFileName(a.path), codeAssetFileName(b.path))
    return byName !== 0 ? byName : compareText(a.path, b.path)
  })
}

function laterModifiedAt(a: string | null, b: string | null): string | null {
  if (!a) return b || null
  if (!b) return a
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb > ta ? b : a
  return b > a ? b : a
}

function createTreeNode(name: string, path: string): FileTreeNode {
  return {
    name,
    path,
    directories: [],
    files: [],
    recursiveFileCount: 0,
    latestModifiedAt: null,
  }
}

function finalizeNode(node: FileTreeNode): void {
  node.directories.sort((a, b) => compareText(a.name, b.name))
  node.files = sortTreeFiles(node.files)
  let count = node.files.length
  let latest: string | null = null
  for (const file of node.files) latest = laterModifiedAt(latest, file.modifiedAt)
  for (const child of node.directories) {
    finalizeNode(child)
    count += child.recursiveFileCount
    latest = laterModifiedAt(latest, child.latestModifiedAt)
  }
  node.recursiveFileCount = count
  node.latestModifiedAt = latest
}

/**
 * 从当前用户的全部逻辑文件路径构建目录树：
 * - 仅由路径拆分推导目录（不依赖后端目录 API）；
 * - 只有叶子目录持有直接文件，父目录只持有子目录，因此不会把深层文件平铺到根；
 * - 目录按名称升序，文件按文件名升序（同名再按完整路径稳定排序）；
 * - 递归计算每个目录的文件数与子树最近修改时间。
 */
export function buildFileTree(files: readonly CodeAssetFile[]): FileTreeNode {
  const root = createTreeNode('', '')
  const seenPaths = new Set<string>()
  for (const file of files) {
    if (!file || typeof file.path !== 'string') continue
    if (seenPaths.has(file.path)) continue
    seenPaths.add(file.path)
    const segments = file.path.split('/').filter((segment) => segment.length > 0)
    if (segments.length === 0) continue
    let node = root
    let accumulated = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index]
      accumulated = accumulated ? `${accumulated}/${segment}` : segment
      let child = node.directories.find((entry) => entry.name === segment)
      if (!child) {
        child = createTreeNode(segment, accumulated)
        node.directories.push(child)
      }
      node = child
    }
    node.files.push(file)
  }
  finalizeNode(root)
  return root
}

function findTreeNode(root: FileTreeNode, dirPath: string): FileTreeNode | null {
  if (!dirPath) return root
  let node: FileTreeNode | null = root
  for (const segment of dirPath.split('/')) {
    node = node.directories.find((entry) => entry.name === segment) ?? null
    if (!node) return null
  }
  return node
}

/** 从已构建的目录树列出某目录的直接子目录与直接文件；不存在的目录（如删除最后一项后的虚拟当前目录）返回空列表。 */
export function listDirectoryFromTree(root: FileTreeNode, currentDir: string): FileTreeDirectoryListing {
  const dir = normalizeDirectoryPath(currentDir)
  const node = findTreeNode(root, dir)
  if (!node) return { currentDir: dir, directories: [], files: [] }
  return {
    currentDir: dir,
    directories: node.directories.map((child) => ({
      name: child.name,
      path: child.path,
      fileCount: child.recursiveFileCount,
      latestModifiedAt: child.latestModifiedAt,
    })),
    files: [...node.files],
  }
}

export function listDirectory(files: readonly CodeAssetFile[], currentDir: string): FileTreeDirectoryListing {
  return listDirectoryFromTree(buildFileTree(files), currentDir)
}

/** 仅按当前目录的直接子目录/直接文件过滤（名称或完整路径包含 query，大小写不敏感）；不递归深层文件。 */
export function searchDirectoryListing(
  listing: FileTreeDirectoryListing,
  query: string,
): FileTreeDirectoryListing {
  const needle = query.trim().toLowerCase()
  if (!needle) return listing
  return {
    currentDir: listing.currentDir,
    directories: listing.directories.filter(
      (dir) =>
        dir.name.toLowerCase().includes(needle) ||
        dir.path.toLowerCase().includes(needle) ||
        `${dir.path}/`.toLowerCase().includes(needle),
    ),
    files: listing.files.filter(
      (file) =>
        codeAssetFileName(file.path).toLowerCase().includes(needle) ||
        file.path.toLowerCase().includes(needle),
    ),
  }
}

/** 目录面包屑：根 + 每级累积路径（当前段 isCurrent=true）；当前目录可为不存在的虚拟目录（删除最后一项后仍可显示并返回）。 */
export function buildFileBreadcrumbs(currentDir: string): FileBreadcrumbItem[] {
  const dir = normalizeDirectoryPath(currentDir)
  const segments = dir ? dir.split('/') : []
  const items: FileBreadcrumbItem[] = [
    {
      name: '根目录',
      path: '',
      slug: 'root',
      testId: 'files-breadcrumb-root',
      isRoot: true,
      isCurrent: segments.length === 0,
    },
  ]
  let accumulated = ''
  segments.forEach((segment, index) => {
    accumulated = accumulated ? `${accumulated}/${segment}` : segment
    const slug = codeAssetSlug(accumulated)
    items.push({
      name: segment,
      path: accumulated,
      slug,
      testId: `files-breadcrumb-${slug}`,
      isRoot: false,
      isCurrent: index === segments.length - 1,
    })
  })
  return items
}
