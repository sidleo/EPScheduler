import type {
  JobDraft,
  JobResourceFileListResponse,
  JobResourceMigrateItemResult,
  JobResourceMigrateRequest,
  JobResourceMigrateResponse,
  JobResourceResponse,
  JobResourceSaveResult,
  JobResourceBundleEntry,
} from './types'
import { MockCodeAssetError, type MockCodeAssetStore } from './mockCodeAssets'
import { codeAssetBytes, isCodeAssetText, sha256HexOfText } from '../utils/codeAsset'
import {
  JOB_RESOURCE_MAX_LABEL,
  jobResourceLogicalPath,
  toJobResourceRef,
  validateJobResourcePath,
} from '../utils/jobResources'

function normalizeResourcePathOrThrow(input: unknown): string {
  const check = validateJobResourcePath(typeof input === 'string' ? input : '')
  if (!check.ok) throw new MockCodeAssetError(400, check.code, check.message)
  return check.path
}

/** 列出作业草稿资源（扁平路径，按 path 码点升序）；resourcesDigest 覆盖 <path>\0<sha256>\n 排序行。 */
export async function mockListJobResources(store: MockCodeAssetStore): Promise<JobResourceFileListResponse> {
  const entries = Object.entries(store).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const items = entries.map(([path, record]) => ({
    path,
    bytes: record.bytes,
    sha256: record.sha256,
    modifiedAt: new Date(record.updatedAt).toISOString(),
  }))
  const resourcesDigest = await sha256HexOfText(entries.map(([path, record]) => `${path}\u0000${record.sha256}\n`).join(''))
  return { items, resourcesDigest }
}

export async function mockReadJobResource(store: MockCodeAssetStore, pathInput: unknown): Promise<JobResourceResponse> {
  const path = normalizeResourcePathOrThrow(pathInput)
  const record = store[path]
  if (!record) throw new MockCodeAssetError(404, 'job_resource_not_found', '没有找到这个作业资源文件')
  return {
    path,
    content: record.content,
    sha256: record.sha256,
    bytes: record.bytes,
    modifiedAt: new Date(record.updatedAt).toISOString(),
  }
}

export async function mockSaveJobResource(
  store: MockCodeAssetStore,
  pathInput: unknown,
  content: unknown,
  expectedSha256: unknown,
): Promise<JobResourceSaveResult> {
  const path = normalizeResourcePathOrThrow(pathInput)
  if (typeof content !== 'string') throw new MockCodeAssetError(400, 'invalid_request', '保存请求需要包含文件内容')
  const bytes = codeAssetBytes(content)
  if (bytes > 512 * 1024) throw new MockCodeAssetError(413, 'job_resource_too_large', `作业资源文件不能超过 ${JOB_RESOURCE_MAX_LABEL}`)
  if (!isCodeAssetText(content)) throw new MockCodeAssetError(422, 'job_resource_not_text', '作业资源文件包含二进制内容，只能保存 UTF-8 文本')
  if (expectedSha256 === undefined) throw new MockCodeAssetError(400, 'invalid_request', '保存请求需要包含 expectedSha256（新文件为 null）')
  if (expectedSha256 !== null && typeof expectedSha256 !== 'string') {
    throw new MockCodeAssetError(400, 'invalid_request', 'expectedSha256 必须是字符串或 null')
  }
  const current = store[path]
  if (expectedSha256 === null) {
    if (current) throw new MockCodeAssetError(409, 'job_resource_conflict', '作业资源文件已存在，请重新读取后再保存')
  } else if (!current || current.sha256 !== expectedSha256) {
    throw new MockCodeAssetError(409, 'job_resource_conflict', '作业资源文件已被修改，请重新读取后再保存')
  }
  const sha256 = await sha256HexOfText(content)
  const created = !current
  store[path] = { content, sha256, bytes, updatedAt: Date.now() }
  return { path, sha256, bytes, created }
}

export async function mockDeleteJobResource(store: MockCodeAssetStore, pathInput: unknown): Promise<{ path: string; deleted: true }> {
  const path = normalizeResourcePathOrThrow(pathInput)
  if (!store[path]) throw new MockCodeAssetError(404, 'job_resource_not_found', '没有找到这个作业资源文件')
  delete store[path]
  return { path, deleted: true }
}

function rewriteConfigRefs(value: unknown, fromPath: string, toRef: string): unknown {
  if (typeof value === 'string') return value === fromPath ? toRef : value
  if (Array.isArray(value)) return value.map((item) => rewriteConfigRefs(item, fromPath, toRef))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, rewriteConfigRefs(item, fromPath, toRef)]),
    )
  }
  return value
}

/** 迁移选中的个人共享文件到作业草稿（复制不删除原件）；支持 dryRun 与 rewriteConfig。 */
export async function mockMigrateJobResources(
  jobStore: MockCodeAssetStore,
  personalStore: MockCodeAssetStore,
  draft: JobDraft,
  request: JobResourceMigrateRequest,
): Promise<JobResourceMigrateResponse & { draft: JobDraft }> {
  if (!request || !Array.isArray(request.items)) {
    throw new MockCodeAssetError(400, 'invalid_request', 'items 必须是数组')
  }
  const dryRun = request.dryRun === true
  const rewriteConfig = request.rewriteConfig === true
  const items: JobResourceMigrateItemResult[] = []
  let nextDraft: JobDraft = JSON.parse(JSON.stringify(draft)) as JobDraft
  const rewrittenPaths: string[] = []
  for (const rawItem of request.items) {
    const fromPath = String(rawItem?.fromPath ?? '').trim()
    if (!fromPath) {
      items.push({ fromPath, ok: false, status: 'invalid', reason: '缺少 fromPath' })
      continue
    }
    const targetLogical = jobResourceLogicalPath(rawItem?.toPath || fromPath)
    const pathCheck = validateJobResourcePath(targetLogical)
    if (!pathCheck.ok) {
      items.push({ fromPath, toPath: targetLogical, ok: false, status: 'invalid', reason: pathCheck.message })
      continue
    }
    const toRef = toJobResourceRef(pathCheck.path)
    const source = personalStore[fromPath]
    if (!source) {
      items.push({ fromPath, toPath: toRef, ok: false, status: 'missing', reason: '个人共享源文件不存在' })
      continue
    }
    if (jobStore[pathCheck.path]) {
      items.push({ fromPath, toPath: toRef, ok: false, status: 'conflict', reason: '作业资源中已存在同名文件' })
      continue
    }
    if (dryRun) {
      items.push({ fromPath, toPath: toRef, ok: true, status: 'would_migrate', action: 'migrate' })
      if (rewriteConfig) rewrittenPaths.push(fromPath)
      continue
    }
    const record = { ...source, updatedAt: Date.now() }
    jobStore[pathCheck.path] = record
    items.push({ fromPath, toPath: toRef, ok: true, status: 'migrated', action: 'migrate' })
    if (rewriteConfig) {
      nextDraft = rewriteConfigRefs(nextDraft, fromPath, toRef) as JobDraft
      rewrittenPaths.push(fromPath)
    }
  }
  const listing = await mockListJobResources(jobStore)
  return {
    items,
    dryRun,
    resourcesDigest: listing.resourcesDigest,
    definition: nextDraft,
    draft: nextDraft,
    rewritten: rewrittenPaths.length,
    rewrittenPaths,
  }
}

export function jobResourceBundleEntries(store: MockCodeAssetStore): JobResourceBundleEntry[] {
  return Object.entries(store)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, record]) => ({ path, sha256: record.sha256, bytes: record.bytes, content: record.content }))
}

/** 检查 bundle resources：路径合法、不重复、内容/摘要一致。 */
export async function validateJobResourceBundleEntries(raw: unknown): Promise<{ issues: Array<{ path?: string; code: string; message: string }>; entries: JobResourceBundleEntry[] }> {
  const issues: Array<{ path?: string; code: string; message: string }> = []
  const entries: JobResourceBundleEntry[] = []
  if (raw === undefined) return { issues, entries }
  if (!Array.isArray(raw)) {
    issues.push({ code: 'invalid_request', message: 'resources 必须是数组' })
    return { issues, entries }
  }
  const seen = new Set<string>()
  for (const item of raw) {
    const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const pathCheck = validateJobResourcePath(typeof record.path === 'string' ? record.path : '')
    if (!pathCheck.ok) {
      issues.push({ path: typeof record.path === 'string' ? record.path : undefined, code: 'invalid_asset_path', message: pathCheck.message })
      continue
    }
    if (seen.has(pathCheck.path)) {
      issues.push({ path: pathCheck.path, code: 'job_resource_conflict', message: 'bundle 中 resources 路径重复' })
      continue
    }
    seen.add(pathCheck.path)
    if (typeof record.content !== 'string' || !isCodeAssetText(record.content) || codeAssetBytes(record.content) > 512 * 1024) {
      issues.push({ path: pathCheck.path, code: 'job_resource_not_text', message: '资源内容必须是 ≤512 KB 的 UTF-8 文本' })
      continue
    }
    const sha = await sha256HexOfText(record.content)
    if (typeof record.sha256 === 'string' && record.sha256 !== sha) {
      issues.push({ path: pathCheck.path, code: 'job_resource_digest_mismatch', message: '资源 sha256 与内容不一致' })
      continue
    }
    entries.push({ path: pathCheck.path, sha256: sha, bytes: codeAssetBytes(record.content), content: record.content })
  }
  return { issues, entries }
}
