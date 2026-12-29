import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Build a version-stamped skill archive at an isolated path for tests. */
export function buildSkillArchive(version: string, outFile: string): string {
  execFileSync(process.execPath, [join(ROOT, 'scripts/build-skill.mjs')], {
    cwd: ROOT,
    env: { ...process.env, EPS_VERSION: version, EPS_SKILL_OUT: outFile },
    stdio: 'pipe',
  })
  return outFile
}
