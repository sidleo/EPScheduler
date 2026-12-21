import { describe, expect, it } from 'vitest'
import { ApiError } from '../src/api/client'
import {
  CODE_ASSET_MAX_LABEL,
  MAX_CODE_ASSET_BYTES,
  codeAssetBytes,
  codeAssetConfigKey,
  codeAssetDirectory,
  codeAssetPathOf,
  codeAssetTooLarge,
  createSingleFlightGuard,
  describeCodeAssetError,
  formatAssetByteCounter,
  isCodeAssetText,
  isWindowsReservedName,
  languageExtensionIssue,
  normalizeCodeLanguage,
  sha256HexOfText,
  suggestCodeAssetPath,
  validateCodeAssetPath,
} from '../src/utils/codeAsset'

describe('代码文件语言、默认路径与配置字段', () => {
  it('语言归一化：python / javascript / typescript，未指定按默认 python', () => {
    expect(normalizeCodeLanguage('python')).toBe('python')
    expect(normalizeCodeLanguage('javascript')).toBe('javascript')
    expect(normalizeCodeLanguage('typescript')).toBe('typescript')
    expect(normalizeCodeLanguage(undefined)).toBe('python')
    expect(normalizeCodeLanguage('go')).toBe('python')
  })

  it('默认路径建议：code → jobs/<nodeKey>.<ext>，script → scripts/<nodeKey>.<ext>，扩展名按语言', () => {
    expect(suggestCodeAssetPath('general.code', 'fetch_orders', 'python')).toBe('jobs/fetch_orders.py')
    expect(suggestCodeAssetPath('general.code', 'fetch_orders', 'javascript')).toBe('jobs/fetch_orders.js')
    expect(suggestCodeAssetPath('general.code', 'fetch_orders', 'typescript')).toBe('jobs/fetch_orders.ts')
    expect(suggestCodeAssetPath('general.code', 'fetch_orders', undefined)).toBe('jobs/fetch_orders.py')
    expect(suggestCodeAssetPath('general.script', 'cleanup', 'python')).toBe('scripts/cleanup.py')
    expect(suggestCodeAssetPath('general.script', 'cleanup', 'javascript')).toBe('scripts/cleanup.js')
    expect(suggestCodeAssetPath('general.script', 'cleanup', 'typescript')).toBe('scripts/cleanup.ts')
    // 不安全的节点代号会被清洗成安全文件名
    expect(suggestCodeAssetPath('general.code', 'my node/key', 'python')).toBe('jobs/my_node_key.py')
    expect(suggestCodeAssetPath('general.code', '', 'python')).toBe('jobs/code.py')
    expect(suggestCodeAssetPath('general.script', '', 'python')).toBe('scripts/script.py')
  })

  it('code 回填 module_path、script 回填 path；读取当前路径时 trim', () => {
    expect(codeAssetDirectory('general.code')).toBe('jobs')
    expect(codeAssetDirectory('general.script')).toBe('scripts')
    expect(codeAssetConfigKey('general.code')).toBe('module_path')
    expect(codeAssetConfigKey('general.script')).toBe('path')
    expect(codeAssetPathOf('general.code', { module_path: ' jobs/a.py ' })).toBe('jobs/a.py')
    expect(codeAssetPathOf('general.code', { path: 'jobs/a.py' })).toBe('')
    expect(codeAssetPathOf('general.script', { path: 'scripts/b.js' })).toBe('scripts/b.js')
    expect(codeAssetPathOf('general.script', { module_path: 'scripts/b.js' })).toBe('')
    expect(codeAssetPathOf('general.code', { module_path: 123 })).toBe('')
    expect(codeAssetPathOf('general.code', undefined)).toBe('')
  })
})

describe('代码文件路径与扩展名校验', () => {
  it('接受系统资源目录内的相对代码文件路径', () => {
    for (const path of ['jobs/etl.py', 'scripts/run.mjs', 'a/b/c.cjs', 'x/y/z.ts', 'deep/nested/file.mts', 'dir/file.cts', 'dir/My Script.py', 'UPPER.PY']) {
      expect(validateCodeAssetPath(path)).toEqual({ ok: true, path })
    }
    expect(validateCodeAssetPath('  jobs/etl.py  ')).toEqual({ ok: true, path: 'jobs/etl.py' })
  })

  it('拒绝空路径、绝对路径、穿越、反斜杠、盘符、冒号、尾点/尾空格与 Windows 保留名', () => {
    const invalid = [
      '',
      '   ',
      '/jobs/a.py',
      '~/a.py',
      '~user/a.py',
      'C:/jobs/a.py',
      'jobs\\a.py',
      '../a.py',
      'jobs/../a.py',
      './a.py',
      'jobs/./a.py',
      'jobs//a.py',
      'jobs/a.py/',
      'jobs./a.py',
      'jobs /a.py',
      'jobs/a: b.py',
      'console.py', // 合法：不是保留名
    ]
    for (const path of invalid.slice(0, -1)) {
      const res = validateCodeAssetPath(path)
      expect(res.ok, `expected invalid: ${path}`).toBe(false)
      if (!res.ok) expect(res.code).toBe('invalid_asset_path')
    }
    expect(validateCodeAssetPath('console.py').ok).toBe(true)
    for (const path of ['nul.py', 'CON.txt', 'aux/a.py', 'dir/Com1.ts', 'LPT9.js', 'prn']) {
      const res = validateCodeAssetPath(path)
      expect(res.ok, `expected reserved invalid: ${path}`).toBe(false)
      if (!res.ok) expect(res.code).toBe('invalid_asset_path')
    }
    expect(isWindowsReservedName('nul')).toBe(true)
    expect(isWindowsReservedName('nul.py')).toBe(true)
    expect(isWindowsReservedName('console.py')).toBe(false)
    expect(validateCodeAssetPath('bad\u0001name.py').ok).toBe(false)
  })

  it('仅允许 .py/.js/.mjs/.cjs/.ts/.mts/.cts 扩展名（大小写不敏感）', () => {
    for (const bad of ['jobs/readme.txt', 'jobs/app.pyw', 'jobs/app.json', 'jobs/noext', 'jobs/a.tsx']) {
      const res = validateCodeAssetPath(bad)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe('asset_unsupported_type')
    }
    expect(validateCodeAssetPath('jobs/app.MJS').ok).toBe(true)
  })

  it('扩展名必须与当前节点语言匹配', () => {
    expect(languageExtensionIssue('jobs/a.py', 'python')).toBeNull()
    expect(languageExtensionIssue('jobs/a.py', undefined)).toBeNull()
    const pyOnTs = languageExtensionIssue('jobs/a.ts', 'python')
    expect(pyOnTs).toContain('Python')
    expect(pyOnTs).toContain('.py')
    expect(languageExtensionIssue('jobs/a.js', 'javascript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.mjs', 'javascript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.cjs', 'javascript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.ts', 'javascript')).toContain('.js / .mjs / .cjs')
    expect(languageExtensionIssue('jobs/a.ts', 'typescript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.mts', 'typescript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.cts', 'typescript')).toBeNull()
    expect(languageExtensionIssue('jobs/a.js', 'typescript')).toContain('TypeScript')
    // 不合法路径返回路径校验原因
    expect(languageExtensionIssue('../a.py', 'python')).toContain('..')
    expect(languageExtensionIssue('jobs/a.txt', 'python')).toContain('.py')
  })
})

describe('字节计数、上限与 SHA-256', () => {
  it('按 UTF-8 字节计数，512 KiB 上限恰好允许、超过 1 字节即拒绝', () => {
    expect(codeAssetBytes('')).toBe(0)
    expect(codeAssetBytes('abc')).toBe(3)
    expect(codeAssetBytes('中文')).toBe(6)
    expect(codeAssetBytes('😀')).toBe(4)
    expect(formatAssetByteCounter(0)).toBe('0 B')
    expect(formatAssetByteCounter(1023)).toBe('1023 B')
    expect(formatAssetByteCounter(1024)).toBe('1.0 KB')
    expect(formatAssetByteCounter(MAX_CODE_ASSET_BYTES)).toBe('512.0 KB')
    expect(CODE_ASSET_MAX_LABEL).toBe('512 KB')
    expect(MAX_CODE_ASSET_BYTES).toBe(524288)
    expect(codeAssetTooLarge('a'.repeat(MAX_CODE_ASSET_BYTES))).toBe(false)
    expect(codeAssetTooLarge('a'.repeat(MAX_CODE_ASSET_BYTES + 1))).toBe(true)
    expect(codeAssetTooLarge('中'.repeat(174762))).toBe(false) // 524286 字节
    expect(codeAssetTooLarge('中'.repeat(174763))).toBe(true) // 524289 字节
  })

  it('二进制内容（含 NUL）不可作为文本编辑；空内容 SHA-256 为标准值', async () => {
    expect(isCodeAssetText('print("hi")\n')).toBe(true)
    expect(isCodeAssetText('a\u0000b')).toBe(false)
    expect(await sha256HexOfText('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(await sha256HexOfText('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  })
})

describe('代码文件错误映射为面向用户的说明', () => {
  it('保存冲突：给出人话、可重新读取并保留原始信息（不静默覆盖）', () => {
    const info = describeCodeAssetError(
      new ApiError(409, 'asset_conflict', '文件已被其他修改（可能被他人更新或删除），请重新读取后再保存'),
      'save',
    )
    expect(info.title).toBe('文件已被其他修改')
    expect(info.conflict).toBe(true)
    expect(info.canReload).toBe(true)
    expect(info.suggestion).toContain('重新读取')
    expect(info.raw).toContain('文件已被其他修改')
  })

  it('各错误码映射到对应的人话标题与建议', () => {
    const cases: Array<[ApiError, string]> = [
      [new ApiError(404, 'asset_not_found', 'not found'), '文件不存在或已被移除'],
      [new ApiError(413, 'asset_too_large', 'too large'), '代码文件过大'],
      [new ApiError(400, 'invalid_asset_path', 'bad path'), '文件路径不可用'],
      [new ApiError(422, 'asset_unsupported_type', 'bad type'), '不支持这种文件类型'],
      [new ApiError(422, 'asset_not_text', 'binary'), '文件不是可编辑的文本内容'],
      [new ApiError(403, 'forbidden', 'no'), '没有权限修改代码文件'],
      [new ApiError(0, 'network_error', '无法连接服务，请检查网络后重试'), '无法保存代码文件'],
      [new ApiError(500, 'internal_error', '服务出了点问题，请稍后重试'), '保存代码文件失败'],
    ]
    for (const [err, title] of cases) expect(describeCodeAssetError(err, 'save').title).toBe(title)
    expect(describeCodeAssetError(new ApiError(0, 'network_error', 'x'), 'load').title).toBe('无法读取代码文件')
    expect(describeCodeAssetError(new ApiError(404, 'asset_not_found', 'x')).canReload).toBe(true)
    expect(describeCodeAssetError(new ApiError(413, 'asset_too_large', 'x')).description).toContain('512 KB')
    expect(describeCodeAssetError(new ApiError(403, 'forbidden', 'x')).suggestion).toContain('管理员')
  })

  it('未知错误保留原因原文供排查，并提示输入仍保留在编辑器中', () => {
    const info = describeCodeAssetError(new Error('boom-detail'), 'save')
    expect(info.title).toBe('保存代码文件失败')
    expect(info.description).toBe('boom-detail')
    expect(info.raw).toBe('boom-detail')
    expect(info.suggestion).toContain('仍保留在编辑器中')
    expect(describeCodeAssetError(new Error('读取炸了'), 'load').title).toBe('读取代码文件失败')
  })
})

describe('保存防重入守卫（快速双击 / 连续快捷键只触发一次）', () => {
  it('进入后同步置忙：第二次触发被拒绝，结束后可再次进入', () => {
    const guard = createSingleFlightGuard()
    expect(guard.busy).toBe(false)
    expect(guard.enter()).toBe(true)
    expect(guard.busy).toBe(true)
    // 模拟同一事件循环内第二次点击 / 下一次 Cmd+S：状态还没重渲染也能拦住
    expect(guard.enter()).toBe(false)
    expect(guard.enter()).toBe(false)
    guard.exit()
    expect(guard.busy).toBe(false)
    expect(guard.enter()).toBe(true)
    guard.exit()
  })

  it('并发调用被包装的保存动作时只有一次真正执行（模拟快速双击/连按 Cmd+S）', async () => {
    const guard = createSingleFlightGuard()
    let puts = 0
    let release: () => void = () => {}
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const save = async (): Promise<void> => {
      if (!guard.enter()) return
      try {
        puts += 1
        await pending
      } finally {
        guard.exit()
      }
    }
    // 同一 tick 内连续触发 3 次（双击 + 快捷键）而状态尚未更新
    const first = save()
    const second = save()
    const third = save()
    await Promise.resolve()
    expect(puts).toBe(1)
    release()
    await Promise.all([first, second, third])
    expect(puts).toBe(1)
    expect(guard.busy).toBe(false)
    // 上一次保存完成后再次保存可以正常执行
    await save()
    expect(puts).toBe(2)
  })
})
