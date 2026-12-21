import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { ERR } from './errors.js'

export function nowIso(): string {
  return new Date().toISOString()
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function safeEqualText(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export function safeJsonParse<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

/** JSON.stringify with recursively sorted object keys (stable comparison / hashing). */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = sortKeys(v)
    }
    return out
  }
  return value
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface PageParams {
  page: number
  size: number
}

/** Parse `page` (default 1) and `size` (default 20, max 200); invalid values raise 400 invalid_request. */
export function parsePagination(query: Record<string, unknown> | undefined): PageParams {
  const rawPage = query?.page
  const rawSize = query?.size
  let page = 1
  let size = 20
  if (rawPage !== undefined && rawPage !== '') {
    page = Number(rawPage)
    if (!Number.isInteger(page) || page < 1) throw ERR.invalidRequest('page must be a positive integer')
  }
  if (rawSize !== undefined && rawSize !== '') {
    size = Number(rawSize)
    if (!Number.isInteger(size) || size < 1 || size > 200) {
      throw ERR.invalidRequest('size must be an integer between 1 and 200')
    }
  }
  return { page, size }
}

export function paginate<T>(items: T[], { page, size }: PageParams): { items: T[]; total: number; page: number; size: number } {
  const total = items.length
  const start = (page - 1) * size
  return { items: items.slice(start, start + size), total, page, size }
}

// ---------------------------------------------------------------------------
// Minimal semver (enough for plugin engines.epscheduler ranges)
// ---------------------------------------------------------------------------

interface SemVer {
  major: number
  minor: number
  patch: number
  pre: string[]
}

export function parseSemver(input: string): SemVer | null {
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(input)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ? m[4].split('.') : [],
  }
}

function compareSemver(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function testComparator(version: SemVer, comparator: string): boolean {
  const m = /^(>=|<=|>|<|=|==|\^|~)?\s*(.+)$/.exec(comparator.trim())
  if (!m) return false
  const op = m[1] ?? '='
  const raw = m[2]!.trim()
  if (raw === '*' || raw === 'x' || raw === 'X') return true
  const target = parseSemver(raw)
  if (!target) return false
  const cmp = compareSemver(version, target)
  switch (op) {
    case '>=':
      return cmp >= 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    case '=':
    case '==':
      return cmp === 0
    case '^': {
      if (cmp < 0) return false
      if (target.major > 0) return version.major === target.major
      if (target.minor > 0) return version.major === 0 && version.minor === target.minor
      return version.major === 0 && version.minor === 0 && version.patch === target.patch
    }
    case '~': {
      if (cmp < 0) return false
      return version.major === target.major && version.minor === target.minor
    }
    default:
      return false
  }
}

/** Check whether `version` satisfies an npm-style range (`>=1.0.0 <2`, `^1.2.0`, `a || b`). Invalid ranges return false. */
export function semverSatisfies(version: string, range: string): boolean {
  const v = parseSemver(version)
  if (!v) return false
  if (!range || !range.trim()) return false
  const alternatives = range.split('||').map((part) => part.trim()).filter(Boolean)
  if (alternatives.length === 0) return false
  return alternatives.some((alt) => {
    // allow hyphen ranges "1.0.0 - 2.0.0" and comparator sequences
    const hyphen = /^(.+?)\s+-\s+(.+)$/.exec(alt)
    if (hyphen) {
      const lo = parseSemver(hyphen[1]!)
      const hi = parseSemver(hyphen[2]!)
      if (!lo || !hi) return false
      return compareSemver(v, lo) >= 0 && compareSemver(v, hi) <= 0
    }
    // normalize "> 1.0.0" spacing and ">=1.0.0 <2.0.0"
    const parts = alt
      .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
      .split(/\s+/)
      .filter(Boolean)
    if (parts.length === 0) return false
    return parts.every((p) => testComparator(v, p))
  })
}

export function compareVersionStrings(a: string, b: string): number {
  const va = parseSemver(a)
  const vb = parseSemver(b)
  if (va && vb) return compareSemver(va, vb)
  return a < b ? -1 : a > b ? 1 : 0
}

/** Ref'd timer delay. Do NOT unref: plugin activation waits happen before the HTTP server starts listening and must keep the event loop alive. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function nowMs(): number {
  return Date.now()
}
