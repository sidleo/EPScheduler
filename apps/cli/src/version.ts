import { createRequire } from 'node:module'

declare const __EPS_VERSION__: string | undefined

function packageVersion(): string {
  const require = createRequire(import.meta.url)
  try {
    const pkg = require('../../server/package.json') as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  } catch {
    /* bundled skill CLI: version is injected at build time */
  }
  try {
    const pkg = require('../package.json') as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version
  } catch {
    /* ignore */
  }
  return '1.0.0'
}

/** CLI/skill version; matches the EPScheduler server release that built the skill bundle. */
export const CLI_VERSION: string = typeof __EPS_VERSION__ === 'string' && __EPS_VERSION__ !== '' ? __EPS_VERSION__ : packageVersion()

export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string[] } => {
    const withoutBuild = (v.trim().replace(/^v/, '').split('+', 1)[0] ?? '').trim()
    const dash = withoutBuild.indexOf('-')
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
    const pre = dash === -1 ? '' : withoutBuild.slice(dash + 1)
    const nums = core.split('.').map((p) => Number.parseInt(p, 10) || 0)
    while (nums.length < 3) nums.push(0)
    return { nums, pre: pre === '' ? [] : pre.split('.') }
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i]! !== pb.nums[i]!) return pa.nums[i]! > pb.nums[i]! ? 1 : -1
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const dx = Number(x)
      const dy = Number(y)
      if (dx !== dy) return dx > dy ? 1 : -1
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x > y ? 1 : -1
    }
  }
  return 0
}
