import { api } from '../api/client'
import type { RuntimeEnvOption, RuntimeEnvironments } from '../api/types'

/** 运行环境列表分组：Python 使用 python 列表；JavaScript / TypeScript 使用 node 列表。 */
export type RuntimeGroup = 'python' | 'node'

/** 未指定语言时按默认语言 Python 处理；只有 JavaScript / TypeScript 使用 Node.js 运行环境。 */
export function runtimeGroupForLanguage(language: unknown): RuntimeGroup {
  return language === 'javascript' || language === 'typescript' ? 'node' : 'python'
}

export function runtimeOptionLabel(option: RuntimeEnvOption): string {
  const label = (option.label || option.value || '运行环境').trim()
  const command = (option.command ?? '').trim()
  // The API default label may already include the command (e.g. 默认 Python（python3）).
  return command && !label.includes(command) ? `${label}（${command}）` : label
}

export interface RuntimeSelectOption {
  value: string
  label: string
}

/**
 * 为当前语言生成运行环境下拉选项：
 * - 默认项 value 为 ''，显示接口返回的标签（如「默认 Python（python3）」）；接口没有给默认项时补「默认环境」。
 * - 当前值不在该语言的可选列表里时，追加一项「当前值…需重新选择」，避免把旧值悄悄丢掉。
 */
export function runtimeOptionsForLanguage(
  envs: RuntimeEnvironments | null | undefined,
  language: unknown,
  current: unknown,
): RuntimeSelectOption[] {
  const group = runtimeGroupForLanguage(language)
  const list = envs?.[group] ?? []
  const rawCurrent = typeof current === 'string' ? current : ''
  const options: RuntimeSelectOption[] = []
  const seen = new Set<string>()
  for (const option of list) {
    const value = typeof option.value === 'string' ? option.value : ''
    if (seen.has(value)) continue
    seen.add(value)
    options.push({ value, label: runtimeOptionLabel(option) })
  }
  if (!options.some((option) => option.value === '')) {
    options.unshift({ value: '', label: '默认环境' })
  }
  if (rawCurrent !== '' && !options.some((option) => option.value === rawCurrent)) {
    options.push({ value: rawCurrent, label: `${rawCurrent}（当前值不在可选列表，请重新选择）` })
  }
  return options
}

/** 当前值是否在可选项中（'' 表示默认环境，始终可用）。 */
export function isRuntimeValueAvailable(
  envs: RuntimeEnvironments | null | undefined,
  language: unknown,
  current: unknown,
): boolean {
  const rawCurrent = typeof current === 'string' ? current : ''
  if (rawCurrent === '') return true
  const list = envs?.[runtimeGroupForLanguage(language)] ?? []
  return list.some((option) => option.value === rawCurrent)
}

/** 当前选择对应的执行命令（用于在表单中展示辅助说明）；找不到时返回 null。 */
export function runtimeCommandFor(
  envs: RuntimeEnvironments | null | undefined,
  language: unknown,
  current: unknown,
): string | null {
  const list = envs?.[runtimeGroupForLanguage(language)] ?? []
  const rawCurrent = typeof current === 'string' ? current : ''
  const hit =
    rawCurrent === ''
      ? list.find((option) => option.value === '' || option.isDefault)
      : list.find((option) => option.value === rawCurrent)
  return hit?.command?.trim() || null
}

let cachedRuntimeEnvs: RuntimeEnvironments | null = null
let inflight: Promise<RuntimeEnvironments> | null = null

export function getCachedRuntimeEnvironments(): RuntimeEnvironments | null {
  return cachedRuntimeEnvs
}

/** 重置缓存（仅测试使用）。 */
export function resetRuntimeEnvironmentsCache(): void {
  cachedRuntimeEnvs = null
  inflight = null
}

/**
 * 获取运行环境列表并缓存：同一页面生命周期内只请求一次；失败时清除进行中的请求，允许重试。
 */
export async function loadRuntimeEnvironments(): Promise<RuntimeEnvironments> {
  if (cachedRuntimeEnvs) return cachedRuntimeEnvs
  if (!inflight) {
    inflight = api
      .runtimeEnvironments()
      .then((res) => {
        const normalized: RuntimeEnvironments = {
          python: Array.isArray(res?.python) ? res.python : [],
          node: Array.isArray(res?.node) ? res.node : [],
        }
        cachedRuntimeEnvs = normalized
        return normalized
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}
