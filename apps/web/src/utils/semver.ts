/** 轻量 semver 判定：用于插件安装确认页的引擎兼容性结论（最终以服务端校验为准）。 */

type Triple = [number, number, number]

export function parseSemver(version: string): Triple | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

export function compareSemver(a: Triple, b: Triple): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}

function isWildcard(part: string | undefined): boolean {
  return part === undefined || part === '' || part === 'x' || part === 'X' || part === '*'
}

function testComparator(version: Triple, token: string): boolean | null {
  const trimmed = token.trim()
  if (!trimmed) return true
  if (trimmed === '*' || trimmed === 'x' || trimmed === 'X' || trimmed.toLowerCase() === 'latest') return true
  const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(trimmed)
  if (!match) return null
  const op = match[1] ?? '='
  const parts = [match[2], match[3], match[4]]
  if (isWildcard(parts[0])) return true
  const nums: Triple = [
    Number(parts[0]),
    isWildcard(parts[1]) ? 0 : Number(parts[1]),
    isWildcard(parts[2]) ? 0 : Number(parts[2]),
  ]
  const wildcardMinor = isWildcard(parts[1])
  const wildcardPatch = isWildcard(parts[2])
  switch (op) {
    case '>=':
      return compareSemver(version, nums) >= 0
    case '<=':
      return compareSemver(version, nums) <= 0
    case '>':
      return compareSemver(version, nums) > 0
    case '<':
      return compareSemver(version, nums) < 0
    case '=': {
      if (wildcardMinor) return version[0] === nums[0]
      if (wildcardPatch) return version[0] === nums[0] && version[1] === nums[1]
      return compareSemver(version, nums) === 0
    }
    case '^': {
      const upper: Triple =
        nums[0] > 0 ? [nums[0] + 1, 0, 0] : nums[1] > 0 ? [0, nums[1] + 1, 0] : [0, 0, nums[2] + 1]
      return compareSemver(version, nums) >= 0 && compareSemver(version, upper) < 0
    }
    case '~': {
      const upper: Triple = [nums[0], nums[1] + 1, 0]
      return compareSemver(version, nums) >= 0 && compareSemver(version, upper) < 0
    }
    default:
      return null
  }
}

/** 支持 `||` 分隔的多个区间、空格分隔的 AND 比较符、^ / ~；无法解析时返回 false（保守处理）。 */
export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  if (!range || !range.trim()) return false
  const alternatives = range.split('||')
  for (const alternative of alternatives) {
    const tokens = alternative
      .trim()
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean)
    if (tokens.length === 0) continue
    let allOk = true
    for (const token of tokens) {
      const ok = testComparator(parsed, token)
      if (ok !== true) {
        allOk = false
        break
      }
    }
    if (allOk) return true
  }
  return false
}

export const SUPPORTED_PLUGIN_API_VERSION = 1
