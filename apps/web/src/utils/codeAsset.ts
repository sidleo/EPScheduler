import { isApiError } from '../api/client'
import type { CodeAssetFile } from '../api/types'

/** 在线代码文件：语言、路径建议、扩展名校验、字节计数、错误文案与 SHA-256 计算。 */
export const MAX_CODE_ASSET_BYTES = 512 * 1024
export const CODE_ASSET_MAX_LABEL = '512 KB'

export type CodeLanguage = 'python' | 'javascript' | 'typescript'

export const CODE_LANGUAGE_LABEL: Record<CodeLanguage, string> = {
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
}

export const CODE_LANGUAGE_EXTENSIONS: Record<CodeLanguage, readonly string[]> = {
  python: ['.py'],
  javascript: ['.js', '.mjs', '.cjs'],
  typescript: ['.ts', '.mts', '.cts'],
}

export const CODE_ASSET_EXTENSIONS = ['.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'] as const

const PRIMARY_EXTENSION: Record<CodeLanguage, string> = {
  python: 'py',
  javascript: 'js',
  typescript: 'ts',
}

export function normalizeCodeLanguage(language: unknown): CodeLanguage {
  return language === 'javascript' || language === 'typescript' ? language : 'python'
}

/** general.code 的代码文件位于 jobs/，general.script 的脚本位于 scripts/。 */
export function codeAssetDirectory(nodeTypeCode: string): 'jobs' | 'scripts' {
  return nodeTypeCode === 'general.script' ? 'scripts' : 'jobs'
}

/** 保存代码文件后回填到节点配置的字段：code → module_path，script → path。 */
export function codeAssetConfigKey(nodeTypeCode: string): 'module_path' | 'path' {
  return nodeTypeCode === 'general.script' ? 'path' : 'module_path'
}

export function codeAssetPathOf(
  nodeTypeCode: string,
  config: Record<string, unknown> | null | undefined,
): string {
  const value = config?.[codeAssetConfigKey(nodeTypeCode)]
  return typeof value === 'string' ? value.trim() : ''
}

/** 默认路径建议：jobs/<nodeKey>.<ext>（code）或 scripts/<nodeKey>.<ext>（script），扩展名按语言选择。 */
export function suggestCodeAssetPath(nodeTypeCode: string, nodeKey: string, language: unknown): string {
  const fallbackKey = nodeTypeCode === 'general.script' ? 'script' : 'code'
  const safeKey = (nodeKey || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_') || fallbackKey
  const lang = normalizeCodeLanguage(language)
  return `${codeAssetDirectory(nodeTypeCode)}/${safeKey}.${PRIMARY_EXTENSION[lang]}`
}

export type CodeAssetPathIssueCode = 'invalid_asset_path' | 'asset_unsupported_type'

export type CodeAssetPathValidation =
  | { ok: true; path: string }
  | { ok: false; code: CodeAssetPathIssueCode; message: string }

const WINDOWS_RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'])

/** Windows 保留名（不区分大小写，带扩展名也算，如 nul.py、CON.txt）。 */
export function isWindowsReservedName(segment: string): boolean {
  const base = segment.split('.')[0]?.toUpperCase() ?? ''
  return WINDOWS_RESERVED_NAMES.has(base)
}

/** 校验代码文件路径：必须是系统资源目录内的相对路径，且扩展名属于支持的代码类型。 */
export function validateCodeAssetPath(input: string): CodeAssetPathValidation {
  const raw = (input ?? '').trim()
  if (!raw) {
    return { ok: false, code: 'invalid_asset_path', message: '请填写代码文件的相对路径，例如 jobs/example.py' }
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, code: 'invalid_asset_path', message: '路径中不能包含控制字符' }
  }
  if (raw.includes('\\')) {
    return { ok: false, code: 'invalid_asset_path', message: '路径请使用 / 分隔目录，不能使用反斜杠' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '只能填写系统资源目录内的相对路径，不能以 /、~ 或盘符开头',
    }
  }
  if (raw.includes(':')) {
    return { ok: false, code: 'invalid_asset_path', message: '路径中不能包含冒号（:）' }
  }
  if (raw.length > 240) {
    return { ok: false, code: 'invalid_asset_path', message: '路径不能超过 240 个字符' }
  }
  const segments = raw.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '路径不能包含 ..、. 或空目录名（如出现连续 // 或末尾 /）',
    }
  }
  if (segments.some((segment) => segment.endsWith('.') || segment.endsWith(' '))) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '目录名或文件名不能以点或空格结尾',
    }
  }
  if (segments.some((segment) => isWindowsReservedName(segment))) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '目录名或文件名不能使用系统保留名称（如 CON、PRN、AUX、NUL、COM1、LPT1）',
    }
  }
  const lower = raw.toLowerCase()
  if (!CODE_ASSET_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    return {
      ok: false,
      code: 'asset_unsupported_type',
      message: '仅支持 .py、.js、.mjs、.cjs、.ts、.mts、.cts 代码文件',
    }
  }
  return { ok: true, path: raw }
}

/** 扩展名是否与当前节点语言匹配；匹配返回 null，否则返回面向用户的原因。 */
export function languageExtensionIssue(path: string, language: unknown): string | null {
  const check = validateCodeAssetPath(path)
  if (!check.ok) return check.message
  const lang = normalizeCodeLanguage(language)
  const lower = check.path.toLowerCase()
  if (CODE_LANGUAGE_EXTENSIONS[lang].some((ext) => lower.endsWith(ext))) return null
  const actual = CODE_ASSET_EXTENSIONS.find((ext) => lower.endsWith(ext)) ?? ''
  return `当前节点的语言是 ${CODE_LANGUAGE_LABEL[lang]}，代码文件应使用 ${CODE_LANGUAGE_EXTENSIONS[lang].join(' / ')} 扩展名${actual ? `（当前是 ${actual}）` : ''}`
}

export function codeAssetBytes(content: string): number {
  return new TextEncoder().encode(content).length
}

export function codeAssetTooLarge(content: string): boolean {
  return codeAssetBytes(content) > MAX_CODE_ASSET_BYTES
}

/** 字节计数展示（字节或 KB，保留 1 位小数）。 */
export function formatAssetByteCounter(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

export function isCodeAssetText(content: string): boolean {
  return !content.includes('\u0000')
}

export async function sha256HexOfText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

export interface CodeAssetUserError {
  title: string
  description: string
  suggestion: string
  code: string
  /** 原始错误信息，放入「技术信息（供管理员排查）」折叠区 */
  raw?: string
  /** 是否为保存冲突（提供重新读取入口） */
  conflict?: boolean
  /** 是否可以重新读取（冲突或文件被移除） */
  canReload?: boolean
}

export function describeCodeAssetError(err: unknown, operation: 'load' | 'save' = 'save'): CodeAssetUserError {
  const apiErr = isApiError(err)
  const code = apiErr ? String(err.code ?? '') : ''
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const base = { code: code || 'unknown', raw: raw && raw !== code ? raw : undefined }
  switch (code) {
    case 'asset_conflict':
      return {
        ...base,
        title: '文件已被其他修改',
        description:
          '在你编辑期间，其他人或其他程序修改了这个文件。为避免覆盖对方的修改，本次保存没有生效。',
        suggestion: '请重新读取文件的最新内容（会丢弃你尚未保存的修改），确认后再保存。',
        conflict: true,
        canReload: true,
      }
    case 'asset_not_found':
      return {
        ...base,
        title: '文件不存在或已被移除',
        description: '没有找到这个代码文件，它可能被移动、改名或删除了。',
        suggestion: '请重新读取当前内容；如果文件确实不存在了，可以按新文件保存来创建它。',
        canReload: true,
      }
    case 'asset_too_large':
      return {
        ...base,
        title: '代码文件过大',
        description: `代码文件不能超过 ${CODE_ASSET_MAX_LABEL}，本次保存没有生效。`,
        suggestion: '请精简代码，或把逻辑拆分到多个文件中后再保存。',
      }
    case 'invalid_asset_path':
      return {
        ...base,
        title: '文件路径不可用',
        description: '只能填写系统资源目录内的相对路径，且不能包含 ..、反斜杠或以 / 开头。',
        suggestion: '请使用类似 jobs/example.py 的路径，修改后重新读取 / 新建再保存。',
      }
    case 'asset_unsupported_type':
      return {
        ...base,
        title: '不支持这种文件类型',
        description: '在线编辑仅支持 .py、.js、.mjs、.cjs、.ts、.mts、.cts 代码文件。',
        suggestion: '请修改文件扩展名，或调整节点语言后再试。',
      }
    case 'asset_not_text':
      return {
        ...base,
        title: '文件不是可编辑的文本内容',
        description: '这个文件包含无法在编辑器中处理的二进制内容，本次操作没有生效。',
        suggestion: '请换一个代码文件路径，或联系管理员检查这个文件。',
      }
    case 'forbidden':
      return {
        ...base,
        title: '没有权限修改代码文件',
        description: '只有编辑者或管理员可以在线修改代码文件，本次操作没有生效。',
        suggestion: '请联系管理员获取权限。',
      }
    case 'network_error':
      return {
        ...base,
        title: operation === 'load' ? '无法读取代码文件' : '无法保存代码文件',
        description:
          operation === 'load'
            ? '网络请求没有到达服务，暂时读取不到这个代码文件。'
            : '网络请求没有到达服务，本次保存没有生效；你输入的内容仍保留在编辑器中。',
        suggestion: '请检查网络后重试。',
      }
    default:
      return {
        ...base,
        title: operation === 'load' ? '读取代码文件失败' : '保存代码文件失败',
        description: raw || '出现了未预期的问题，本次操作没有完成。',
        suggestion:
          operation === 'load'
            ? '请稍后重试；如果一直失败，请把技术信息发给管理员。'
            : '请稍后重试；如果一直失败，请把技术信息发给管理员。你输入的内容仍保留在编辑器中。',
      }
  }
}

/** 同步防重入守卫：在 React 状态尚未重渲染前拦住快速双击 / 连续快捷键造成的重复提交。 */
export function createSingleFlightGuard(): { enter: () => boolean; exit: () => void; readonly busy: boolean } {
  let busy = false
  return {
    enter: () => {
      if (busy) return false
      busy = true
      return true
    },
    exit: () => {
      busy = false
    },
    get busy() {
      return busy
    },
  }
}

/* --------------------------- 上传 / 选择已有文件（task-100） --------------------------- */

/** 从相对路径取文件名（主界面只展示文件名；完整服务端路径作为次要信息）。 */
export function codeAssetFileName(path: string): string {
  const value = (path ?? '').trim()
  if (!value) return ''
  const parts = value.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? value
}

/** 路径 → 稳定的 testid 片段（仅字母数字和连字符；精确路径放在 data-path 属性上）。 */
export function codeAssetSlug(path: string): string {
  return (path ?? '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'file'
}

/** 选择已有文件列表项的 testid：code-asset-option-<slug>。 */
export function codeAssetOptionTestId(path: string): string {
  return `code-asset-option-${codeAssetSlug(path)}`
}

/** 规范化 GET /api/assets/code/files 返回值：过滤缺字段的脏条目、按 path 码点升序排序。 */
export function normalizeCodeAssetFileList(input: unknown): CodeAssetFile[] {
  if (!Array.isArray(input)) return []
  const items: CodeAssetFile[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const path = typeof record.path === 'string' ? record.path.trim() : ''
    const bytes = typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes >= 0 ? record.bytes : null
    const modifiedAt = typeof record.modifiedAt === 'string' ? record.modifiedAt : ''
    if (!path || bytes === null || !modifiedAt) continue
    items.push({ path, bytes, modifiedAt })
  }
  return items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export type CodeAssetUploadValidation =
  | { ok: true; path: string; fileName: string }
  | { ok: false; message: string; code?: string }

/**
 * 上传本地文件前的校验（纯函数，便于单测）：
 * - 文件名：不能含 / \ : 等符号、不能以点开头或结尾、不能是系统保留名；扩展名必须受支持；
 * - 扩展名必须匹配当前节点语言（不自动转换语言）；
 * - 大小 ≤ 512 KiB；文本不得含 NUL。
 * 目标路径固定为 jobs/<文件名>（general.code）或 scripts/<文件名>（general.script）。
 */
export function validateCodeAssetUpload(input: {
  nodeTypeCode: string
  fileName: string
  language?: unknown
  sizeBytes?: number
  content?: string
}): CodeAssetUploadValidation {
  const name = String(input.fileName ?? '').trim()
  if (!name) return { ok: false, message: '请选择要上传的文件。' }
  const lower = name.toLowerCase()
  const ext = CODE_ASSET_EXTENSIONS.find((item) => lower.endsWith(item))
  if (!/^[A-Za-z0-9._ -]+$/.test(name) || /[\\/:]/.test(name) || name.startsWith('.') || name.endsWith('.') || name.endsWith(' ') || isWindowsReservedName(name)) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '文件名不能包含 / \\ : 等符号，也不能以点开头或结尾。',
    }
  }
  if (!ext) {
    return {
      ok: false,
      code: 'asset_unsupported_type',
      message: '只支持 .py、.js、.mjs、.cjs、.ts、.mts、.cts 代码文件。',
    }
  }
  const lang = normalizeCodeLanguage(input.language)
  if (!CODE_LANGUAGE_EXTENSIONS[lang].includes(ext)) {
    return {
      ok: false,
      code: 'asset_unsupported_type',
      message: `当前节点语言是 ${CODE_LANGUAGE_LABEL[lang]}，请选择 ${CODE_LANGUAGE_EXTENSIONS[lang].join('、')} 文件（你选的是 ${ext}）。`,
    }
  }
  if (typeof input.sizeBytes === 'number' && input.sizeBytes > MAX_CODE_ASSET_BYTES) {
    return {
      ok: false,
      code: 'asset_too_large',
      message: `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(input.sizeBytes)}）。`,
    }
  }
  if (typeof input.content === 'string') {
    if (input.content.includes('\u0000')) {
      return { ok: false, code: 'asset_not_text', message: '文件包含无法识别的二进制内容，请选择文本代码文件。' }
    }
    const bytes = codeAssetBytes(input.content)
    if (bytes > MAX_CODE_ASSET_BYTES) {
      return {
        ok: false,
        code: 'asset_too_large',
        message: `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(bytes)}）。`,
      }
    }
  }
  const path = `${codeAssetDirectory(input.nodeTypeCode)}/${name}`
  return { ok: true, path, fileName: name }
}

/** 浏览器读取本地文件为 ArrayBuffer 后的校验：大小上限 → 严格 UTF-8 解码（非法字节拒绝）→ 无 NUL。 */
export function decodeUploadedCodeAssetBuffer(
  buffer: ArrayBuffer,
): { ok: true; content: string } | { ok: false; message: string; code?: string } {
  if (buffer.byteLength > MAX_CODE_ASSET_BYTES) {
    return {
      ok: false,
      code: 'asset_too_large',
      message: `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(buffer.byteLength)}）。`,
    }
  }
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return { ok: false, code: 'asset_not_text', message: '文件不是 UTF-8 编码，请另存为 UTF-8 后重试。' }
  }
  if (content.includes('\u0000')) {
    return { ok: false, code: 'asset_not_text', message: '文件包含无法识别的二进制内容，请选择文本代码文件。' }
  }
  return { ok: true, content }
}

/** 上传/覆盖写入失败时的人类可读提示（不泄漏底层堆栈；403/404 组件停用等给下一步）。 */
export function describeCodeAssetUploadError(err: unknown): string {
  if (isApiError(err)) {
    const code = String(err.code ?? '')
    if (code === 'forbidden' || err.status === 403) return '当前角色没有上传代码文件的权限。'
    if (code === 'not_found' || (err.status === 404 && code !== 'asset_not_found')) {
      return '文件上传功能当前不可用（代码资源组件可能未启用）。请稍后重试或联系管理员。'
    }
    if (code === 'asset_conflict') return '同名文件刚刚被其他人修改或创建。请重新上传并确认覆盖。'
    if (code === 'asset_too_large') return `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传。`
    if (code === 'asset_not_text') return '文件包含无法识别的二进制内容，请选择文本代码文件。'
  }
  const info = describeCodeAssetError(err, 'save')
  return `${info.title}：${info.description} ${info.suggestion}`.trim()
}

/* --------------------------- 个人文件管理（task-106） --------------------------- */

/** 根据扩展名推断代码语言；不支持的扩展名返回 null。 */
export function codeLanguageFromPath(path: string): CodeLanguage | null {
  const lower = (path ?? '').trim().toLowerCase()
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript'
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'typescript'
  return null
}

/** 行内语言标签（Python/JavaScript/TypeScript），未知返回「未知类型」。 */
export function codeAssetLanguageLabel(path: string): string {
  const lang = codeLanguageFromPath(path)
  return lang ? CODE_LANGUAGE_LABEL[lang] : '未知类型'
}

/** 从文件名/路径取小写扩展名（含点），如 .py；无扩展名返回 ''。 */
export function codeAssetExtension(fileNameOrPath: string): string {
  const name = codeAssetFileName(fileNameOrPath).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot) : ''
}

function validateUploadFileName(fileNameInput: string): { ok: true; name: string; ext: string } | { ok: false; message: string; code?: string } {
  const name = String(fileNameInput ?? '').trim()
  if (!name) return { ok: false, message: '请选择要上传的文件。' }
  const lower = name.toLowerCase()
  const ext = CODE_ASSET_EXTENSIONS.find((item) => lower.endsWith(item))
  if (!/^[A-Za-z0-9._ -]+$/.test(name) || /[\\/:]/.test(name) || name.startsWith('.') || name.endsWith('.') || name.endsWith(' ') || isWindowsReservedName(name)) {
    return {
      ok: false,
      code: 'invalid_asset_path',
      message: '文件名不能包含 / \\ : 等符号，也不能以点开头或结尾。',
    }
  }
  if (!ext) {
    return {
      ok: false,
      code: 'asset_unsupported_type',
      message: '只支持 .py、.js、.mjs、.cjs、.ts、.mts、.cts 代码文件。',
    }
  }
  return { ok: true, name, ext }
}

function validateUploadSizeAndContent(input: { sizeBytes?: number; content?: string }):
  | { ok: true }
  | { ok: false; message: string; code?: string } {
  if (typeof input.sizeBytes === 'number' && input.sizeBytes > MAX_CODE_ASSET_BYTES) {
    return {
      ok: false,
      code: 'asset_too_large',
      message: `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(input.sizeBytes)}）。`,
    }
  }
  if (typeof input.content === 'string') {
    if (input.content.includes('\u0000')) {
      return { ok: false, code: 'asset_not_text', message: '文件包含无法识别的二进制内容，请选择文本代码文件。' }
    }
    const bytes = codeAssetBytes(input.content)
    if (bytes > MAX_CODE_ASSET_BYTES) {
      return {
        ok: false,
        code: 'asset_too_large',
        message: `文件超过 ${CODE_ASSET_MAX_LABEL}，无法上传（当前 ${formatAssetByteCounter(bytes)}）。`,
      }
    }
  }
  return { ok: true }
}

/**
 * 文件管理页上传校验：没有节点语言约束，接受所有受支持扩展名，目标固定为个人存储的 `files/<文件名>`。
 * 文件名/大小/UTF-8/NUL 规则与节点上传一致。
 */
export function validateCodeAssetFileUpload(input: {
  fileName: string
  sizeBytes?: number
  content?: string
}): { ok: true; path: string; fileName: string } | { ok: false; message: string; code?: string } {
  const name = validateUploadFileName(input.fileName)
  if (!name.ok) return name
  const body = validateUploadSizeAndContent(input)
  if (!body.ok) return body
  return { ok: true, path: `files/${name.name}`, fileName: name.name }
}

/** 文件管理页删除失败的 human 提示（区别于上传/保存）。 */
export function describeCodeAssetDeleteError(err: unknown): string {
  if (isApiError(err)) {
    const code = String(err.code ?? '')
    if (code === 'forbidden' || err.status === 403) return '当前账号无权删除这个文件。'
    if (code === 'asset_not_found' || err.status === 404) return '文件不存在或已被删除，请刷新列表后重试。'
  }
  const info = describeCodeAssetError(err, 'save')
  return `${info.title}：${info.description} ${info.suggestion}`.trim()
}
