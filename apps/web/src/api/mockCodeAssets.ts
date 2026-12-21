import {
  MAX_CODE_ASSET_BYTES,
  codeAssetBytes,
  isCodeAssetText,
  sha256HexOfText,
  validateCodeAssetPath,
} from '../utils/codeAsset'

/** 演示模式下的内存代码文件表：键为规范化后的相对路径。 */
export interface MockCodeAssetRecord {
  content: string
  sha256: string
  bytes: number
  updatedAt: number
}

export type MockCodeAssetStore = Record<string, MockCodeAssetRecord>

/** mock 代码文件接口的错误（mock.ts 会转换成统一的 HTTP 错误响应）。 */
export class MockCodeAssetError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'MockCodeAssetError'
    this.status = status
    this.code = code
  }
}

export interface MockCodeAssetRead {
  path: string
  content: string
  sha256: string
  bytes: number
}

export interface MockCodeAssetSave {
  path: string
  sha256: string
  bytes: number
  created: boolean
}

function normalizePathOrThrow(pathInput: unknown): string {
  const check = validateCodeAssetPath(typeof pathInput === 'string' ? pathInput : '')
  if (!check.ok) {
    throw new MockCodeAssetError(check.code === 'asset_unsupported_type' ? 422 : 400, check.code, check.message)
  }
  return check.path
}

export async function mockReadCodeAsset(store: MockCodeAssetStore, pathInput: unknown): Promise<MockCodeAssetRead> {
  const path = normalizePathOrThrow(pathInput)
  const record = store[path]
  if (!record) {
    throw new MockCodeAssetError(404, 'asset_not_found', '没有找到这个代码文件，它可能已被移动或删除')
  }
  return { path, content: record.content, sha256: record.sha256, bytes: record.bytes }
}

/**
 * 新建或覆盖代码文件：
 * - expectedSha256 === null 只能新建；文件已存在时返回 409 asset_conflict。
 * - expectedSha256 非空必须与当前内容一致；文件不存在或 sha 不一致返回 409 asset_conflict。
 */
export async function mockSaveCodeAsset(
  store: MockCodeAssetStore,
  pathInput: unknown,
  content: unknown,
  expectedSha256: unknown,
): Promise<MockCodeAssetSave> {
  const path = normalizePathOrThrow(pathInput)
  if (typeof content !== 'string') {
    throw new MockCodeAssetError(400, 'invalid_request', '保存请求需要包含代码内容')
  }
  const bytes = codeAssetBytes(content)
  if (bytes > MAX_CODE_ASSET_BYTES) {
    throw new MockCodeAssetError(413, 'asset_too_large', '代码文件不能超过 512 KB')
  }
  if (!isCodeAssetText(content)) {
    throw new MockCodeAssetError(422, 'asset_not_text', '代码文件包含无法编辑的二进制内容')
  }
  if (expectedSha256 === undefined) {
    throw new MockCodeAssetError(400, 'invalid_request', '保存请求需要包含 expectedSha256（新文件为 null）')
  }
  if (expectedSha256 !== null && typeof expectedSha256 !== 'string') {
    throw new MockCodeAssetError(400, 'invalid_request', 'expectedSha256 必须是 64 位十六进制字符串或 null')
  }
  const current = store[path]
  if (expectedSha256 === null) {
    if (current) {
      throw new MockCodeAssetError(409, 'asset_conflict', '文件已存在（可能刚被其他人创建），请重新读取后再保存')
    }
  } else if (!current || current.sha256 !== expectedSha256) {
    throw new MockCodeAssetError(409, 'asset_conflict', '文件已被其他修改（可能被他人更新或删除），请重新读取后再保存')
  }
  const sha256 = await sha256HexOfText(content)
  const created = !current
  store[path] = { content, sha256, bytes, updatedAt: Date.now() }
  return { path, sha256, bytes, created }
}

export interface MockCodeAssetFile {
  path: string
  bytes: number
  modifiedAt: string
}

/** 列出当前 store 里的代码/脚本文件（只读元数据，按 path 码点升序；新保存/覆盖的文件会立即出现）。 */
export function mockListCodeAssets(store: MockCodeAssetStore): MockCodeAssetFile[] {
  return Object.entries(store)
    .map(([path, record]) => ({
      path,
      bytes: record.bytes,
      modifiedAt: new Date(record.updatedAt).toISOString(),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export interface MockCodeAssetDelete {
  path: string
  deleted: true
}

/** 删除代码/脚本文件；不存在时返回 404 asset_not_found（与真实 API 语义一致）。 */
export async function mockDeleteCodeAsset(store: MockCodeAssetStore, pathInput: unknown): Promise<MockCodeAssetDelete> {
  const path = normalizePathOrThrow(pathInput)
  if (!store[path]) {
    throw new MockCodeAssetError(404, 'asset_not_found', '没有找到这个代码文件，它可能已被移动或删除')
  }
  delete store[path]
  return { path, deleted: true }
}
