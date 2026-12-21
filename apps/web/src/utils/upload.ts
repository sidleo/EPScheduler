/** 本地离线插件安装包：支持的文件格式、大小上限与文案校验（前端预检查，最终以服务端校验为准）。 */
export const MAX_PLUGIN_UPLOAD_BYTES = 64 * 1024 * 1024
export const PLUGIN_UPLOAD_ACCEPT = '.zip,.tgz,.tar.gz'

export type UploadArchiveKind = 'zip' | 'gzip'

export function getUploadArchiveKind(filename: string): UploadArchiveKind | null {
  const lower = (filename || '').trim().toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) return 'gzip'
  return null
}

export function uploadArchiveContentType(filename: string): string {
  return getUploadArchiveKind(filename) === 'zip' ? 'application/zip' : 'application/gzip'
}

/** 返回面向用户的错误文案；校验通过返回 null。 */
export function validatePluginUploadFile(file: { name: string; size: number }): string | null {
  if (!getUploadArchiveKind(file.name)) {
    return '仅支持 .zip、.tgz 或 .tar.gz 格式的离线安装包，请重新选择文件。'
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return '安装包是空文件，请确认文件完整后重新选择。'
  }
  if (file.size > MAX_PLUGIN_UPLOAD_BYTES) {
    return '安装包不能超过 64 MB，请换一个更小的安装包。'
  }
  return null
}
