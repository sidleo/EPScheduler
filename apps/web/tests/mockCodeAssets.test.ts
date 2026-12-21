import { describe, expect, it } from 'vitest'
import {
  MockCodeAssetError,
  mockReadCodeAsset,
  mockSaveCodeAsset,
  type MockCodeAssetStore,
} from '../src/api/mockCodeAssets'
import { MAX_CODE_ASSET_BYTES, sha256HexOfText } from '../src/utils/codeAsset'

function freshStore(): MockCodeAssetStore {
  return {}
}

async function expectMockError(promise: Promise<unknown>, status: number, code: string): Promise<void> {
  try {
    await promise
    throw new Error('expected request to fail')
  } catch (err) {
    expect(err).toBeInstanceOf(MockCodeAssetError)
    const failure = err as MockCodeAssetError
    expect(failure.status).toBe(status)
    expect(failure.code).toBe(code)
  }
}

describe('mock 代码文件接口：读取、新建、覆盖', () => {
  it('读取不存在的文件返回 404 asset_not_found；非法路径与扩展名优先报错', async () => {
    const store = freshStore()
    await expectMockError(mockReadCodeAsset(store, 'jobs/missing.py'), 404, 'asset_not_found')
    await expectMockError(mockReadCodeAsset(store, ''), 400, 'invalid_asset_path')
    await expectMockError(mockReadCodeAsset(store, '../secret.py'), 400, 'invalid_asset_path')
    await expectMockError(mockReadCodeAsset(store, 'jobs/readme.txt'), 422, 'asset_unsupported_type')
    await expectMockError(mockReadCodeAsset(store, 'nul.py'), 400, 'invalid_asset_path')
  })

  it('新建（expectedSha256=null）→ 读取得到相同内容、UTF-8 字节数与 SHA-256', async () => {
    const store = freshStore()
    const code = 'def main(params):\n    return {"ok": True, "msg": "你好"}\n'
    const saved = await mockSaveCodeAsset(store, 'jobs/etl.py', code, null)
    expect(saved).toEqual({
      path: 'jobs/etl.py',
      sha256: await sha256HexOfText(code),
      bytes: new TextEncoder().encode(code).length,
      created: true,
    })
    const read = await mockReadCodeAsset(store, ' jobs/etl.py ')
    expect(read).toEqual({ path: 'jobs/etl.py', content: code, sha256: saved.sha256, bytes: saved.bytes })
    expect(store['jobs/etl.py']?.content).toBe(code)
  })

  it('允许空内容新建；默认读取空表；路径被 trim 归一化', async () => {
    const store = freshStore()
    expect(store).toEqual({})
    const saved = await mockSaveCodeAsset(store, ' scripts/empty.py ', '', null)
    expect(saved.created).toBe(true)
    expect(saved.bytes).toBe(0)
    expect(saved.sha256).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    const read = await mockReadCodeAsset(store, 'scripts/empty.py')
    expect(read.content).toBe('')
    expect(read.bytes).toBe(0)
  })

  it('覆盖已有文件必须携带当前 sha256；成功后 sha 更新，旧 sha 失效', async () => {
    const store = freshStore()
    const first = await mockSaveCodeAsset(store, 'jobs/app.js', 'export default () => 1\n', null)
    const secondContent = 'export default () => 2\n'
    const second = await mockSaveCodeAsset(store, 'jobs/app.js', secondContent, first.sha256)
    expect(second.created).toBe(false)
    expect(second.sha256).toBe(await sha256HexOfText(secondContent))
    expect(second.sha256).not.toBe(first.sha256)
    const read = await mockReadCodeAsset(store, 'jobs/app.js')
    expect(read.content).toBe(secondContent)
    expect(read.sha256).toBe(second.sha256)
    // 用已过期的 sha 再保存 → 冲突，不会覆盖
    await expectMockError(mockSaveCodeAsset(store, 'jobs/app.js', 'stale write', first.sha256), 409, 'asset_conflict')
    expect((await mockReadCodeAsset(store, 'jobs/app.js')).content).toBe(secondContent)
  })
})

describe('mock 代码文件接口：冲突与校验（不静默覆盖）', () => {
  it('expectedSha256=null 覆盖已存在文件 → 409 asset_conflict，原内容保持不变', async () => {
    const store = freshStore()
    await mockSaveCodeAsset(store, 'jobs/dup.py', 'print("first")\n', null)
    await expectMockError(mockSaveCodeAsset(store, 'jobs/dup.py', 'print("second")\n', null), 409, 'asset_conflict')
    expect((await mockReadCodeAsset(store, 'jobs/dup.py')).content).toBe('print("first")\n')
  })

  it('文件不存在或已被删除时用旧 sha 保存 → 409 asset_conflict；sha 类型错误 → 400', async () => {
    const store = freshStore()
    await expectMockError(mockSaveCodeAsset(store, 'jobs/gone.py', 'x', 'a'.repeat(64)), 409, 'asset_conflict')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/new.py', 'x', 123 as unknown as string), 400, 'invalid_request')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/new.py', 123 as unknown as string, null), 400, 'invalid_request')
    expect(store).toEqual({})
  })

  it('缺少 expectedSha256 字段时按真实 API 返回 400 invalid_request（不当作 null 新建）', async () => {
    const store = freshStore()
    await expectMockError(mockSaveCodeAsset(store, 'jobs/new.py', 'print(1)\n', undefined), 400, 'invalid_request')
    expect(store).toEqual({})
    // 已有文件同样不会因为缺字段被当作新建或覆盖
    await mockSaveCodeAsset(store, 'jobs/existing.py', 'print(1)\n', null)
    await expectMockError(mockSaveCodeAsset(store, 'jobs/existing.py', 'print(2)\n', undefined), 400, 'invalid_request')
    expect((await mockReadCodeAsset(store, 'jobs/existing.py')).content).toBe('print(1)\n')
  })

  it('路径与扩展名校验、过大文件、二进制内容均被拒绝且不落盘', async () => {
    const store = freshStore()
    await expectMockError(mockSaveCodeAsset(store, '../escape.py', 'x', null), 400, 'invalid_asset_path')
    await expectMockError(mockSaveCodeAsset(store, '/abs.py', 'x', null), 400, 'invalid_asset_path')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/a.py/', 'x', null), 400, 'invalid_asset_path')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/a.txt', 'x', null), 422, 'asset_unsupported_type')

    const tooLarge = 'a'.repeat(MAX_CODE_ASSET_BYTES + 1)
    await expectMockError(mockSaveCodeAsset(store, 'jobs/big.py', tooLarge, null), 413, 'asset_too_large')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/binary.py', 'abc\u0000def', null), 422, 'asset_not_text')
    await expectMockError(mockSaveCodeAsset(store, 'jobs/multibyte.py', '中'.repeat(174763), null), 413, 'asset_too_large')
    expect(store).toEqual({})

    // 边界：恰好 512 KiB 允许保存
    const atLimit = 'a'.repeat(MAX_CODE_ASSET_BYTES)
    const saved = await mockSaveCodeAsset(store, 'jobs/limit.py', atLimit, null)
    expect(saved.bytes).toBe(MAX_CODE_ASSET_BYTES)
    expect(saved.created).toBe(true)
  })

  it('支持所有允许的代码扩展名', async () => {
    const store = freshStore()
    for (const ext of ['py', 'js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) {
      const saved = await mockSaveCodeAsset(store, `jobs/file.${ext}`, `// ${ext}\n`, null)
      expect(saved.created).toBe(true)
    }
    expect(Object.keys(store).sort()).toEqual([
      'jobs/file.cjs',
      'jobs/file.cts',
      'jobs/file.js',
      'jobs/file.mjs',
      'jobs/file.mts',
      'jobs/file.py',
      'jobs/file.ts',
    ])
  })
})
