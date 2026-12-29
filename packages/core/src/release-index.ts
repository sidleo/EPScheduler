import type { ReleaseIndex } from '@epscheduler/sdk'

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX40_RE = /^[0-9a-f]{40}$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSemver(input: string): boolean {
  return /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.test(input)
}

export interface IndexValidation {
  index: ReleaseIndex | null
  issues: string[]
}

export function validateReleaseIndex(raw: unknown): IndexValidation {
  const issues: string[] = []
  if (!isPlainObject(raw)) return { index: null, issues: ['index must be a JSON object'] }
  if (raw.format !== 1) issues.push(`format must be 1 (got ${JSON.stringify(raw.format)})`)
  if (typeof raw.release !== 'string' || raw.release.trim() === '') issues.push('release must be a non-empty string')
  if (typeof raw.commit !== 'string' || !HEX40_RE.test(raw.commit.toLowerCase())) issues.push('commit must be a 40-character hex SHA')
  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) {
    issues.push('plugins must be a non-empty array')
    return { index: null, issues }
  }
  const names = new Set<string>()
  raw.plugins.forEach((p: unknown, i: number) => {
    const label = `plugins[${i}]`
    if (!isPlainObject(p)) {
      issues.push(`${label} must be an object`)
      return
    }
    if (typeof p.name !== 'string' || !PACKAGE_NAME_RE.test(p.name) || p.name.length > 214) {
      issues.push(`${label}.name must be a valid npm package name`)
    } else if (names.has(p.name)) {
      issues.push(`${label}.name duplicates package "${p.name}"`)
    } else {
      names.add(p.name)
    }
    if (typeof p.version !== 'string' || !isSemver(p.version)) issues.push(`${label}.version must be a semver version`)
    if (typeof p.tarball !== 'string' || p.tarball === '' || p.tarball.includes('/') || p.tarball.includes('\\') || p.tarball.includes('..')) {
      issues.push(`${label}.tarball must be a bare file name`)
    }
    if (typeof p.sha256 !== 'string' || !HEX64_RE.test(p.sha256.toLowerCase())) issues.push(`${label}.sha256 must be 64 hex characters`)
    const engines = p.engines
    if (!isPlainObject(engines) || typeof engines.epscheduler !== 'string' || engines.epscheduler.trim() === '') {
      issues.push(`${label}.engines.epscheduler must be a non-empty semver range`)
    }
    if (typeof p.apiVersion !== 'number' || !Number.isInteger(p.apiVersion)) issues.push(`${label}.apiVersion must be an integer`)
    if (p.permissions !== undefined) {
      if (!Array.isArray(p.permissions) || p.permissions.some((x: unknown) => typeof x !== 'string')) {
        issues.push(`${label}.permissions must be an array of strings`)
      }
    }
    if (p.displayName !== undefined && typeof p.displayName !== 'string') issues.push(`${label}.displayName must be a string`)
    if (p.description !== undefined && typeof p.description !== 'string') issues.push(`${label}.description must be a string`)
    if (p.nodes !== undefined) {
      if (!Array.isArray(p.nodes)) {
        issues.push(`${label}.nodes must be an array`)
      } else {
        const codes = new Set<string>()
        p.nodes.forEach((n: unknown, j: number) => {
          if (!isPlainObject(n) || typeof n.code !== 'string' || n.code.trim() === '' || typeof n.displayName !== 'string') {
            issues.push(`${label}.nodes[${j}] must be {code, displayName}`)
          } else if (codes.has(n.code)) {
            issues.push(`${label}.nodes[${j}].code duplicates "${n.code}"`)
          } else {
            codes.add(n.code)
          }
        })
      }
    }
  })
  if (issues.length > 0) return { index: null, issues }
  const index: ReleaseIndex = {
    format: 1,
    release: String(raw.release),
    commit: String(raw.commit).toLowerCase(),
    plugins: (raw.plugins as Record<string, unknown>[]).map((p) => ({
      name: String(p.name),
      version: String(p.version),
      displayName: typeof p.displayName === 'string' ? p.displayName : String(p.name),
      description: typeof p.description === 'string' ? p.description : '',
      tarball: String(p.tarball),
      sha256: String(p.sha256).toLowerCase(),
      engines: { epscheduler: String((p.engines as Record<string, unknown>).epscheduler) },
      apiVersion: Number(p.apiVersion),
      permissions: Array.isArray(p.permissions) ? (p.permissions as string[]) : [],
      nodes: Array.isArray(p.nodes) ? (p.nodes as { code: string; displayName: string }[]).map((n) => ({ code: n.code, displayName: n.displayName })) : [],
    })),
  }
  return { index, issues: [] }
}
