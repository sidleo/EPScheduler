import { isWindowsReservedName } from './codeAsset'

/** 作业级资源引用前缀；无前缀路径仍表示当前用户的个人共享资源（legacy 兼容）。 */
export const JOB_RESOURCE_PREFIX = 'job://'
export const MAX_JOB_RESOURCE_PATH_SEGMENTS = 12
export const JOB_RESOURCE_MAX_LABEL = '512 KB'

export function isJobResourceRef(path: string | null | undefined): boolean {
  return String(path ?? '').trim().startsWith(JOB_RESOURCE_PREFIX)
}

/** 去掉 job:// 前缀并规范化首尾/重复斜杠；仅用于展示/路径运算，不作为合法性校验。 */
export function jobResourceLogicalPath(path: string | null | undefined): string {
  const raw = String(path ?? '').trim()
  const body = raw.startsWith(JOB_RESOURCE_PREFIX) ? raw.slice(JOB_RESOURCE_PREFIX.length) : raw
  return body
    .split('/')
    .filter((segment) => segment.length > 0)
    .join('/')
}

/** 把逻辑路径转换为 job:// 引用；已是 job:// 的引用返回规范化后的引用。 */
export function toJobResourceRef(path: string | null | undefined): string {
  return `${JOB_RESOURCE_PREFIX}${jobResourceLogicalPath(path)}`
}

/** 无前缀引用属于个人共享文件（legacy），用于编辑器徽标与迁移入口。 */
export function isLegacyPersonalRef(path: string | null | undefined): boolean {
  const raw = String(path ?? '').trim()
  return raw.length > 0 && !isJobResourceRef(raw)
}

export type JobResourcePathValidation =
  | { ok: true; path: string }
  | { ok: false; code: 'invalid_asset_path'; message: string }

/**
 * 校验作业资源逻辑路径（可带 job:// 前缀；也接受不带前缀的相对路径给 PUT/迁移目标）：
 * 不允许绝对路径、..、反斜杠、控制字符、盘符/冒号、保留名，≤240 字符且最多 12 段。
 * 资源层允许任意扩展名（文本配置文件由 general.file_* 使用）；可执行节点扩展名校验仍由节点/编辑器负责。
 */
export function validateJobResourcePath(input: string): JobResourcePathValidation {
  let raw = String(input ?? '').trim()
  if (raw.startsWith(JOB_RESOURCE_PREFIX)) raw = raw.slice(JOB_RESOURCE_PREFIX.length)
  raw = raw.trim()
  if (!raw) {
    return { ok: false, code: 'invalid_asset_path', message: '请填写作业资源的相对路径，例如 jobs/example.py' }
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, code: 'invalid_asset_path', message: '路径中不能包含控制字符' }
  }
  if (raw.includes('\\')) {
    return { ok: false, code: 'invalid_asset_path', message: '路径请使用 / 分隔目录，不能使用反斜杠' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.startsWith('~')) {
    return { ok: false, code: 'invalid_asset_path', message: '只能填写作业资源目录内的相对路径，不能以 /、~ 或盘符开头' }
  }
  if (raw.includes(':')) {
    return { ok: false, code: 'invalid_asset_path', message: '路径中不能包含冒号（:）' }
  }
  if (raw.length > 240) {
    return { ok: false, code: 'invalid_asset_path', message: '路径不能超过 240 个字符' }
  }
  const segments = raw.split('/')
  if (segments.length > MAX_JOB_RESOURCE_PATH_SEGMENTS) {
    return { ok: false, code: 'invalid_asset_path', message: '作业资源路径最多 12 段' }
  }
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, code: 'invalid_asset_path', message: '路径不能包含 ..、. 或空目录名（如出现连续 // 或末尾 /）' }
  }
  if (segments.some((segment) => segment.endsWith('.') || segment.endsWith(' '))) {
    return { ok: false, code: 'invalid_asset_path', message: '目录名或文件名不能以点或空格结尾' }
  }
  if (segments.some((segment) => isWindowsReservedName(segment))) {
    return { ok: false, code: 'invalid_asset_path', message: '目录名或文件名不能使用系统保留名称（如 CON、PRN、AUX、NUL、COM1、LPT1）' }
  }
  return { ok: true, path: raw }
}

/** 编辑/展示用：保留完整引用（个人共享显示原路径，作业资源显示 job://...）。 */
export function displayResourcePath(path: string | null | undefined): string {
  const raw = String(path ?? '').trim()
  if (!raw) return ''
  return isJobResourceRef(raw) ? toJobResourceRef(raw) : raw
}

export function describeJobResourceError(err: unknown, operation: 'load' | 'save' = 'save'): {
  title: string
  description: string
  suggestion: string
  conflict?: boolean
} {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (code === 'job_resource_conflict' || code === 'asset_conflict') {
    return {
      title: '作业文件已被其他修改',
      description: '在你编辑期间，作业资源已被修改。为避免覆盖，本次保存没有生效。',
      suggestion: '请重新读取文件的最新内容，确认后再保存。',
      conflict: true,
    }
  }
  if (code === 'job_resource_not_found' || code === 'asset_not_found') {
    return {
      title: '作业文件不存在或已被移除',
      description: '没有找到这个作业资源文件，它可能被移动、改名或删除了。',
      suggestion: '请重新读取当前内容；如果文件确实不存在了，可以按新文件保存来创建它。',
    }
  }
  if (code === 'job_resource_too_large' || code === 'asset_too_large' || code === 'job_resource_quota_exceeded') {
    return {
      title: '作业文件过大',
      description: '作业资源不能超过 512 KB（或作业资源配额已用尽），本次保存没有生效。',
      suggestion: '请精简文件或清理不再使用的作业资源后重试。',
    }
  }
  if (code === 'job_resource_not_text' || code === 'asset_not_text') {
    return {
      title: '文件不是可编辑的文本内容',
      description: '作业资源 v1 只支持 UTF-8 文本文件，本次操作没有生效。',
      suggestion: '请选择文本代码文件。',
    }
  }
  if (code === 'invalid_asset_path') {
    return {
      title: '文件路径不可用',
      description: '作业资源路径必须是相对路径，不能包含 ..、反斜杠，且最多 12 段。',
      suggestion: '请使用类似 job://jobs/example.py 的路径。',
    }
  }
  return {
    title: operation === 'load' ? '读取作业文件失败' : '保存作业文件失败',
    description: raw || '出现了未预期的问题，本次操作没有完成。',
    suggestion: '请稍后重试；如果一直失败，请把技术信息发给管理员。',
  }
}
