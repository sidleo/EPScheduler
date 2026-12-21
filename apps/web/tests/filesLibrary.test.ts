import { describe, expect, it } from 'vitest'
import { ApiError } from '../src/api/client'
import {
  codeAssetExtension,
  codeAssetLanguageLabel,
  codeAssetSlug,
  codeLanguageFromPath,
  describeCodeAssetDeleteError,
  validateCodeAssetFileUpload,
} from '../src/utils/codeAsset'
import {
  MockCodeAssetError,
  mockDeleteCodeAsset,
  mockListCodeAssets,
  mockSaveCodeAsset,
  type MockCodeAssetStore,
} from '../src/api/mockCodeAssets'

describe('文件管理语言推断 / slug / 上传校验（task-106）', () => {
  it('按扩展名推断语言并显示中文名（大小写不敏感）', () => {
    expect(codeLanguageFromPath('jobs/foo.py')).toBe('python')
    expect(codeLanguageFromPath('scripts/a.js')).toBe('javascript')
    expect(codeLanguageFromPath('files/a.mjs')).toBe('javascript')
    expect(codeLanguageFromPath('files/a.cjs')).toBe('javascript')
    expect(codeLanguageFromPath('files/a.ts')).toBe('typescript')
    expect(codeLanguageFromPath('files/a.mts')).toBe('typescript')
    expect(codeLanguageFromPath('files/a.cts')).toBe('typescript')
    expect(codeLanguageFromPath('files/A.PY')).toBe('python')
    expect(codeLanguageFromPath('files/readme.md')).toBeNull()
    expect(codeAssetLanguageLabel('files/a.py')).toBe('Python')
    expect(codeAssetLanguageLabel('files/a.js')).toBe('JavaScript')
    expect(codeAssetLanguageLabel('files/a.ts')).toBe('TypeScript')
    expect(codeAssetLanguageLabel('files/a.md')).toBe('未知类型')
    expect(codeAssetExtension('files/a.PY')).toBe('.py')
    expect(codeAssetExtension('files/noext')).toBe('')
  })

  it('codeAssetSlug 稳定生成行/选项 testid 片段', () => {
    expect(codeAssetSlug('files/transform_orders.py')).toBe('files-transform-orders-py')
    expect(codeAssetSlug('jobs/sub dir/中文.js')).toBe('jobs-sub-dir-js')
    expect(codeAssetSlug('')).toBe('file')
  })

  it('文件管理上传：接受所有受支持扩展名（不按节点语言限制），目标固定 files/<basename>', () => {
    for (const name of ['a.py', 'a.js', 'a.mjs', 'a.cjs', 'a.ts', 'a.mts', 'a.cts']) {
      expect(validateCodeAssetFileUpload({ fileName: name })).toEqual({
        ok: true,
        path: `files/${name}`,
        fileName: name,
      })
    }
    expect(validateCodeAssetFileUpload({ fileName: 'note.txt' })).toMatchObject({ ok: false, code: 'asset_unsupported_type' })
    expect(validateCodeAssetFileUpload({ fileName: 'a/b.py' })).toMatchObject({
      ok: false,
      code: 'invalid_asset_path',
      message: '文件名不能包含 / \\ : 等符号，也不能以点开头或结尾。',
    })
    expect(validateCodeAssetFileUpload({ fileName: 'CON.py' })).toMatchObject({ ok: false, code: 'invalid_asset_path' })
    expect(validateCodeAssetFileUpload({ fileName: 'ok.py', sizeBytes: 512 * 1024 + 1 })).toMatchObject({
      ok: false,
      code: 'asset_too_large',
    })
    expect(validateCodeAssetFileUpload({ fileName: 'ok.py', content: 'x\u0000' })).toEqual({
      ok: false,
      code: 'asset_not_text',
      message: '文件包含无法识别的二进制内容，请选择文本代码文件。',
    })
  })

  it('删除错误文案：不存在/无权/其他 human 可读', () => {
    expect(describeCodeAssetDeleteError(new ApiError(404, 'asset_not_found', 'gone'))).toBe(
      '文件不存在或已被删除，请刷新列表后重试。',
    )
    expect(describeCodeAssetDeleteError(new ApiError(403, 'forbidden', 'no'))).toBe('当前账号无权删除这个文件。')
    expect(describeCodeAssetDeleteError(new ApiError(500, 'internal', 'boom'))).toContain('boom')
    expect(describeCodeAssetDeleteError(new Error('offline'))).toContain('offline')
  })
})

describe('mock 个人文件存储：删除与按用户隔离（task-106）', () => {
  it('同一路径可在不同用户 store 中独立存在；A 的删除不影响 B；删除后列表消失', async () => {
    const storeA: MockCodeAssetStore = {}
    const storeB: MockCodeAssetStore = {}
    const savedA = await mockSaveCodeAsset(storeA, 'files/report.py', 'print("A")\n', null)
    const savedB = await mockSaveCodeAsset(storeB, 'files/report.py', 'print("B")\n', null)
    expect(savedA.created).toBe(true)
    expect(savedB.created).toBe(true)
    expect(mockListCodeAssets(storeA).map((f) => f.path)).toEqual(['files/report.py'])
    expect(mockListCodeAssets(storeB).map((f) => f.path)).toEqual(['files/report.py'])
    // A 删除自己的文件
    await expect(mockDeleteCodeAsset(storeA, 'files/report.py')).resolves.toEqual({
      path: 'files/report.py',
      deleted: true,
    })
    expect(mockListCodeAssets(storeA)).toEqual([])
    // B 的同一路径文件仍在
    expect(mockListCodeAssets(storeB).map((f) => f.path)).toEqual(['files/report.py'])
    await expect(mockDeleteCodeAsset(storeA, 'files/report.py')).rejects.toMatchObject({
      status: 404,
      code: 'asset_not_found',
    })
    // B 删除成功后再删 404
    await mockDeleteCodeAsset(storeB, 'files/report.py')
    expect(mockListCodeAssets(storeB)).toEqual([])
  })

  it('删除只接受合法代码路径；路径穿越/非法路径拒绝；不存在 404；Node 的 jobs/scripts 文件也走同一删除 helper', async () => {
    const store: MockCodeAssetStore = {}
    await expect(mockDeleteCodeAsset(store, '../secret.py')).rejects.toMatchObject({ status: 400 })
    await expect(mockDeleteCodeAsset(store, 'jobs/a.txt')).rejects.toMatchObject({ status: 422, code: 'asset_unsupported_type' })
    await expect(mockDeleteCodeAsset(store, 'jobs/none.py')).rejects.toBeInstanceOf(MockCodeAssetError)
    await mockSaveCodeAsset(store, 'jobs/a.py', 'print(1)\n', null)
    await mockSaveCodeAsset(store, 'scripts/b.js', 'console.log(1)\n', null)
    await mockDeleteCodeAsset(store, 'jobs/a.py')
    expect(mockListCodeAssets(store).map((f) => f.path)).toEqual(['scripts/b.js'])
  })
})
