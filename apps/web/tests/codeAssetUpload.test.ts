import { describe, expect, it } from 'vitest'
import {
  CODE_ASSET_MAX_LABEL,
  MAX_CODE_ASSET_BYTES,
  codeAssetFileName,
  codeAssetOptionTestId,
  decodeUploadedCodeAssetBuffer,
  normalizeCodeAssetFileList,
  validateCodeAssetUpload,
} from '../src/utils/codeAsset'
import { mockListCodeAssets, mockSaveCodeAsset, type MockCodeAssetStore } from '../src/api/mockCodeAssets'

const encode = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer

describe('上传文件校验（语言扩展名 / 文件名 / 大小 / UTF-8 / NUL）', () => {
  it('按节点类型落到 jobs/ 或 scripts/，接受当前语言的扩展名', () => {
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'transform.py', language: 'python' })).toEqual({
      ok: true,
      path: 'jobs/transform.py',
      fileName: 'transform.py',
    })
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.script', fileName: 'run.py', language: 'python' })).toEqual({
      ok: true,
      path: 'scripts/run.py',
      fileName: 'run.py',
    })
    for (const name of ['a.js', 'a.mjs', 'a.cjs']) {
      expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: name, language: 'javascript' })).toMatchObject({
        ok: true,
        path: `jobs/${name}`,
      })
    }
    for (const name of ['a.ts', 'a.mts', 'a.cts']) {
      expect(validateCodeAssetUpload({ nodeTypeCode: 'general.script', fileName: name, language: 'typescript' })).toMatchObject({
        ok: true,
        path: `scripts/${name}`,
      })
    }
    // 语言缺省按 Python
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'x.py' })).toMatchObject({ ok: true })
  })

  it('扩展名与当前语言不匹配时给出可行动错误（不自动转换语言）', () => {
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'a.py', language: 'javascript' })).toEqual({
      ok: false,
      code: 'asset_unsupported_type',
      message: '当前节点语言是 JavaScript，请选择 .js、.mjs、.cjs 文件（你选的是 .py）。',
    })
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'a.js', language: 'python' })).toEqual({
      ok: false,
      code: 'asset_unsupported_type',
      message: '当前节点语言是 Python，请选择 .py 文件（你选的是 .js）。',
    })
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'a.jsx', language: 'javascript' })).toEqual({
      ok: false,
      code: 'asset_unsupported_type',
      message: '只支持 .py、.js、.mjs、.cjs、.ts、.mts、.cts 代码文件。',
    })
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.script', fileName: 'notes.txt', language: 'python' })).toMatchObject({
      ok: false,
      code: 'asset_unsupported_type',
    })
  })

  it('非法文件名给出人话错误；Windows 保留名/点开头/路径分隔符都拒绝', () => {
    const badNames = ['.hidden.py', 'trailing.py.', 'a/b.py', 'a\\\\b.py', 'a:b.py', 'CON.py', 'NUL.txt']
    for (const name of badNames) {
      const result = validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: name, language: 'python' })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toBe('文件名不能包含 / \\ : 等符号，也不能以点开头或结尾。')
      }
    }
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: '', language: 'python' })).toEqual({
      ok: false,
      message: '请选择要上传的文件。',
    })
    expect(validateCodeAssetUpload({ nodeTypeCode: 'general.code', fileName: 'my file.py', language: 'python' })).toMatchObject({
      ok: true,
      path: 'jobs/my file.py',
    })
  })

  it('大小超过 512 KiB 拒绝；内容含 NUL 按二进制拒绝', () => {
    const tooBig = validateCodeAssetUpload({
      nodeTypeCode: 'general.code',
      fileName: 'big.py',
      language: 'python',
      sizeBytes: MAX_CODE_ASSET_BYTES + 1,
    })
    expect(tooBig.ok).toBe(false)
    if (!tooBig.ok) {
      expect(tooBig.code).toBe('asset_too_large')
      expect(tooBig.message).toBe(`文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 512.0 KB）。`)
      expect(tooBig.message).toContain('512 KB')
    }
    const nul = validateCodeAssetUpload({
      nodeTypeCode: 'general.code',
      fileName: 'binary.py',
      language: 'python',
      content: 'print(1)\u0000',
    })
    expect(nul).toEqual({
      ok: false,
      code: 'asset_not_text',
      message: '文件包含无法识别的二进制内容，请选择文本代码文件。',
    })
    const contentTooBig = validateCodeAssetUpload({
      nodeTypeCode: 'general.code',
      fileName: 'big.py',
      language: 'python',
      content: 'a'.repeat(MAX_CODE_ASSET_BYTES + 1),
    })
    expect(contentTooBig.ok).toBe(false)
    if (!contentTooBig.ok) expect(contentTooBig.code).toBe('asset_too_large')
  })

  it('decodeUploadedCodeAssetBuffer：严格 UTF-8（非法字节拒绝）、NUL 拒绝、正常文本解析', () => {
    expect(decodeUploadedCodeAssetBuffer(encode('print("你好")\n'))).toEqual({ ok: true, content: 'print("你好")\n' })
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x00, 0x41]).buffer
    expect(decodeUploadedCodeAssetBuffer(invalidUtf8)).toEqual({
      ok: false,
      code: 'asset_not_text',
      message: '文件不是 UTF-8 编码，请另存为 UTF-8 后重试。',
    })
    expect(decodeUploadedCodeAssetBuffer(encode('print(1)\u0000'))).toEqual({
      ok: false,
      code: 'asset_not_text',
      message: '文件包含无法识别的二进制内容，请选择文本代码文件。',
    })
    const oversized = new Uint8Array(MAX_CODE_ASSET_BYTES + 1).buffer
    const result = decodeUploadedCodeAssetBuffer(oversized)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('asset_too_large')
      expect(result.message).toContain('文件超过 512 KB，无法上传')
    }
  })
})

describe('选择已有文件（列表规范化 / 文件名 / testid / 排序）', () => {
  it('codeAssetFileName 只取文件名；codeAssetOptionTestId 生成稳定安全 testid', () => {
    expect(codeAssetFileName('jobs/example/transform.py')).toBe('transform.py')
    expect(codeAssetFileName('jobs/foo.py')).toBe('foo.py')
    expect(codeAssetFileName('scripts/run.js')).toBe('run.js')
    expect(codeAssetFileName('')).toBe('')
    expect(codeAssetOptionTestId('jobs/foo.py')).toBe('code-asset-option-jobs-foo-py')
    expect(codeAssetOptionTestId('jobs/sub dir/中文.js')).toBe('code-asset-option-jobs-sub-dir-js')
    expect(codeAssetOptionTestId('!!!')).toBe('code-asset-option-file')
  })

  it('normalizeCodeAssetFileList 过滤脏条目、保留字段并按 path 码点升序', () => {
    const files = normalizeCodeAssetFileList([
      { path: 'scripts/b.py', bytes: 12, modifiedAt: '2026-12-23T00:00:00.000Z' },
      { path: 'jobs/a.py', bytes: 3, modifiedAt: '2026-12-23T00:00:01.000Z', extra: 'ignored' },
      { path: '', bytes: 1, modifiedAt: 'x' },
      { path: 'jobs/bad.py', bytes: -1, modifiedAt: 'x' },
      { path: 'jobs/no-time.py', bytes: 1 },
      null,
      'nope',
    ])
    expect(files.map((f) => f.path)).toEqual(['jobs/a.py', 'scripts/b.py'])
    expect(files[0]).toEqual({ path: 'jobs/a.py', bytes: 3, modifiedAt: '2026-12-23T00:00:01.000Z' })
    expect(normalizeCodeAssetFileList({ items: [] })).toEqual([])
    expect(normalizeCodeAssetFileList(undefined)).toEqual([])
  })

  it('mockListCodeAssets：只返回已保存文件的元数据（无 content/sha）、按 path 排序、覆盖后更新 bytes/modifiedAt', async () => {
    const store: MockCodeAssetStore = {}
    const created = await mockSaveCodeAsset(store, 'jobs/b.py', 'print(2)\n', null)
    await mockSaveCodeAsset(store, 'scripts/a.py', 'print(1)\n', null)
    const listed = mockListCodeAssets(store)
    expect(listed.map((f) => f.path)).toEqual(['jobs/b.py', 'scripts/a.py'])
    expect(listed[0]).toEqual({ path: 'jobs/b.py', bytes: created.bytes, modifiedAt: expect.any(String) })
    expect(Object.keys(listed[0]).sort()).toEqual(['bytes', 'modifiedAt', 'path'])
    expect(listed[0]).not.toHaveProperty('content')
    expect(listed[0]).not.toHaveProperty('sha256')
    // 覆盖已有文件后列表反映新的大小/时间，且仍只有一个同名条目
    await new Promise((resolve) => setTimeout(resolve, 5))
    const updated = await mockSaveCodeAsset(store, 'jobs/b.py', 'print("updated")\n', created.sha256)
    const listedAgain = mockListCodeAssets(store)
    expect(listedAgain.find((f) => f.path === 'jobs/b.py')).toEqual({
      path: 'jobs/b.py',
      bytes: updated.bytes,
      modifiedAt: expect.any(String),
    })
    expect(listedAgain.filter((f) => f.path === 'jobs/b.py')).toHaveLength(1)
  })
})
