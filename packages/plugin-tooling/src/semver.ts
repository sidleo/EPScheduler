/**
 * Small, dependency-free semver subset used for plugin `engines.epscheduler`
 * compatibility checks. Supports full versions, `||`, whitespace AND,
 * comparators (`>`, `>=`, `<`, `<=`, `=`, `^`, `~`), x-ranges / wildcards,
 * partial versions and hyphen ranges.
 */

export interface SemVer {
  major: number
  minor: number
  patch: number
  prerelease: Array<string | number>
  build: string[]
  raw: string
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

export function parseSemVer(input: string): SemVer | null {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  const match = SEMVER_RE.exec(raw)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
      ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
      : [],
    build: match[5] ? match[5].split('.') : [],
    raw,
  }
}

export function isValidVersion(input: string): boolean {
  return parseSemVer(input) !== null
}

function compareIdentifiers(a: string | number, b: string | number): number {
  const aNum = typeof a === 'number'
  const bNum = typeof b === 'number'
  if (aNum && bNum) return (a as number) - (b as number)
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareSemVer(a: string | SemVer, b: string | SemVer): number {
  const left = typeof a === 'string' ? parseSemVer(a) : a
  const right = typeof b === 'string' ? parseSemVer(b) : b
  if (!left || !right) throw new Error(`Invalid semver comparison: ${String(a)} vs ${String(b)}`)
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  const lPre = left.prerelease
  const rPre = right.prerelease
  if (lPre.length === 0 && rPre.length === 0) return 0
  if (lPre.length === 0) return 1
  if (rPre.length === 0) return -1
  const length = Math.max(lPre.length, rPre.length)
  for (let i = 0; i < length; i += 1) {
    if (i >= lPre.length) return -1
    if (i >= rPre.length) return 1
    const result = compareIdentifiers(lPre[i], rPre[i])
    if (result !== 0) return result
  }
  return 0
}

interface Comparator {
  op: '>' | '>=' | '<' | '<=' | '='
  version: SemVer
}

type PartialVersion = {
  major: number | null
  minor: number | null
  patch: number | null
  prerelease: Array<string | number>
}

const PARTIAL_RE = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9a-zA-Z.-]+))?(?:\+[0-9a-zA-Z.-]+)?$/

function parsePartial(input: string): PartialVersion | null {
  const text = input.trim()
  if (text === '' || text === '*' || text === 'x' || text === 'X') {
    return { major: null, minor: null, patch: null, prerelease: [] }
  }
  const match = PARTIAL_RE.exec(text)
  if (!match) return null
  const parsePart = (value: string | undefined, index: number): number | null | undefined => {
    if (value === undefined) return undefined
    if (index > 0 && (value === 'x' || value === 'X' || value === '*')) return null
    if (index > 0 && match[index] === undefined) return undefined
    if (/^(x|X|\*)$/.test(value)) return index === 0 ? null : null
    return Number(value)
  }
  const major = parsePart(match[1], 0)
  const minor = parsePart(match[2], 1)
  const patch = parsePart(match[3], 2)
  if (major === null || major === undefined) return { major: null, minor: null, patch: null, prerelease: [] }
  if (minor === null) return { major, minor: null, patch: null, prerelease: [] }
  if (minor === undefined) return { major, minor: null, patch: null, prerelease: [] }
  if (patch === null) return { major, minor, patch: null, prerelease: [] }
  if (patch === undefined) return { major, minor, patch: null, prerelease: [] }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major, minor, patch, prerelease }
}

function makeVersion(major: number, minor: number, patch: number, prerelease: Array<string | number> = []): SemVer {
  return { major, minor, patch, prerelease, build: [], raw: `${major}.${minor}.${patch}${prerelease.length ? `-${prerelease.join('.')}` : ''}` }
}

function fullVersion(partial: PartialVersion): SemVer {
  return makeVersion(partial.major ?? 0, partial.minor ?? 0, partial.patch ?? 0, partial.prerelease)
}

/** Expand one range token (a single comparator expression). */
function expandToken(token: string): Comparator[] | null {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(token.trim())
  if (!match) return null
  const op = match[1] ?? ''
  const operand = (match[2] ?? '').trim()
  if (operand === '') return null
  const partial = parsePartial(operand)
  if (!partial) return null
  const { major, minor, patch, prerelease } = partial

  if (major === null) {
    // Wildcard: matches everything (for >= / <= etc. treat as any).
    return op === '<' || op === '>' ? [] : []
  }

  if (op === '^') {
    const lower = fullVersion(partial)
    let upper: SemVer
    if (major > 0) upper = makeVersion(major + 1, 0, 0)
    else if (minor === null || minor === 0 && (patch === null || patch === 0)) {
      if (minor === null) upper = makeVersion(1, 0, 0)
      else if (patch === null) upper = makeVersion(0, 1, 0)
      else upper = makeVersion(0, 0, patch + 1)
    } else if (minor > 0) upper = makeVersion(0, minor + 1, 0)
    else upper = makeVersion(0, 0, (patch ?? 0) + 1)
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper },
    ]
  }

  if (op === '~') {
    const lower = fullVersion(partial)
    let upper: SemVer
    if (minor === null) upper = makeVersion(major + 1, 0, 0)
    else upper = makeVersion(major, minor + 1, 0)
    return [
      { op: '>=', version: lower },
      { op: '<', version: upper },
    ]
  }

  const xMinor = minor === null
  const xPatch = patch === null
  if (op === '' || op === '=') {
    if (xMinor) {
      return [
        { op: '>=', version: makeVersion(major, 0, 0) },
        { op: '<', version: makeVersion(major + 1, 0, 0) },
      ]
    }
    if (xPatch) {
      return [
        { op: '>=', version: makeVersion(major, minor, 0) },
        { op: '<', version: makeVersion(major, minor + 1, 0) },
      ]
    }
    return [{ op: '=', version: fullVersion(partial) }]
  }
  if (op === '>=') return [{ op: '>=', version: fullVersion(partial) }]
  if (op === '<') return [{ op: '<', version: makeVersion(major, minor ?? 0, patch ?? 0) }]
  if (op === '<=') {
    if (xMinor) return [{ op: '<', version: makeVersion(major + 1, 0, 0) }]
    if (xPatch) return [{ op: '<', version: makeVersion(major, minor + 1, 0) }]
    return [{ op: '<=', version: fullVersion(partial) }]
  }
  if (op === '>') {
    if (xMinor) return [{ op: '>=', version: makeVersion(major + 1, 0, 0) }]
    if (xPatch) return [{ op: '>=', version: makeVersion(major, minor + 1, 0) }]
    return [{ op: '>', version: fullVersion(partial) }]
  }
  return null
}

export interface SemVerRange {
  raw: string
  sets: Comparator[][]
}

export function parseRange(range: string): SemVerRange | null {
  if (typeof range !== 'string') return null
  const raw = range.trim()
  if (raw === '') return null
  const alternatives = raw.split('||')
  const sets: Comparator[][] = []
  for (const alternative of alternatives) {
    const text = alternative.trim()
    if (text === '') return null
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text)
    if (hyphen) {
      const lower = parsePartial(hyphen[1])
      const upper = parsePartial(hyphen[2])
      if (!lower || !upper) return null
      const comparators: Comparator[] = [{ op: '>=', version: fullVersion(lower) }]
      if (upper.major === null) {
        // no upper bound
      } else if (upper.minor === null) {
        comparators.push({ op: '<', version: makeVersion(upper.major + 1, 0, 0) })
      } else if (upper.patch === null) {
        comparators.push({ op: '<', version: makeVersion(upper.major, upper.minor + 1, 0) })
      } else {
        comparators.push({ op: '<=', version: fullVersion(upper) })
      }
      sets.push(comparators)
      continue
    }
    // Allow whitespace between an operator and its version: ">= 1.2.3".
    const normalized = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    const tokens = normalized.split(/\s+/).filter(Boolean)
    const comparators: Comparator[] = []
    for (const token of tokens) {
      const expanded = expandToken(token)
      if (!expanded) return null
      comparators.push(...expanded)
    }
    sets.push(comparators)
  }
  return { raw, sets }
}

export function isValidRange(range: string): boolean {
  return parseRange(range) !== null
}

function testComparator(version: SemVer, comparator: Comparator): boolean {
  const result = compareSemVer(version, comparator.version)
  switch (comparator.op) {
    case '>':
      return result > 0
    case '>=':
      return result >= 0
    case '<':
      return result < 0
    case '<=':
      return result <= 0
    case '=':
      return result === 0
  }
}

function testSet(version: SemVer, comparators: Comparator[]): boolean {
  if (comparators.length === 0) return true
  for (const comparator of comparators) {
    if (!testComparator(version, comparator)) return false
  }
  if (version.prerelease.length > 0) {
    // Standard semver prerelease rule: a prerelease version only satisfies a
    // set when some comparator explicitly opts into a prerelease of the same
    // major.minor.patch tuple.
    const allowed = comparators.some(
      (comparator) =>
        comparator.version.prerelease.length > 0 &&
        comparator.version.major === version.major &&
        comparator.version.minor === version.minor &&
        comparator.version.patch === version.patch,
    )
    if (!allowed) return false
  }
  return true
}

export function satisfies(version: string, range: string): boolean {
  const parsedVersion = parseSemVer(version)
  const parsedRange = parseRange(range)
  if (!parsedVersion || !parsedRange) return false
  return parsedRange.sets.some((set) => testSet(parsedVersion, set))
}
