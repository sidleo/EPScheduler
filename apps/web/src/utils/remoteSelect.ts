/** 通用 remote-select 选项：由 x-options-url 返回的 {items:[{value,label}]} 规范化而来。 */
export interface RemoteSelectOption {
  value: string
  label: string
}

export interface RemoteSelectSelectOption extends RemoteSelectOption {
  disabled?: boolean
}

export const REMOTE_SELECT_UNKNOWN_NOTE =
  '当前选择的选项不在可选列表中（可能已被删除或暂不可用），已保留原值；请重新选择。'
export const REMOTE_SELECT_DEFAULT_EMPTY_TEXT = '暂无可选项'

/** 仅允许同源相对路径（以 / 开头且不是 //，也不含反斜杠），避免把凭据请求发往外部地址。 */
export function isSafeRemotePath(url: string | undefined | null): url is string {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\')
}

/** 规范化 {items:[{value,label}]}：只保留 value 为非空字符串且 label 为字符串的条目，按 value 去重。 */
export function normalizeRemoteOptions(input: unknown): RemoteSelectOption[] {
  const items =
    input && typeof input === 'object' && Array.isArray((input as { items?: unknown }).items)
      ? ((input as { items: unknown[] }).items)
      : []
  const options: RemoteSelectOption[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const record = item as { value?: unknown; label?: unknown }
    if (typeof record.value !== 'string' || record.value === '' || typeof record.label !== 'string') continue
    if (seen.has(record.value)) continue
    seen.add(record.value)
    options.push({ value: record.value, label: record.label })
  }
  return options
}

/**
 * 生成 remote-select 选项：
 * - 正常项来自远端 options（label/value）；
 * - 当前配置值不在选项中时，追加禁用的「选项不可用（<原值>）」并保留原值，绝不静默清空。
 */
export function buildRemoteSelectOptions(
  options: readonly RemoteSelectOption[],
  currentValue: unknown,
): { options: RemoteSelectSelectOption[]; hasUnknownValue: boolean } {
  const list: RemoteSelectSelectOption[] = options.map((option) => ({ ...option }))
  const raw = typeof currentValue === 'string' ? currentValue : ''
  if (raw !== '' && !options.some((option) => option.value === raw)) {
    list.push({ value: raw, label: `选项不可用（${raw}）`, disabled: true })
    return { options: list, hasUnknownValue: true }
  }
  return { options: list, hasUnknownValue: false }
}
