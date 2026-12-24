// Build one release train for both packages: dist-release/eps-plugins.json plus
// two tarballs. Requires `packages/plugin-tooling` to be built first.
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cli = resolve(root, '../../packages/plugin-tooling/dist/cli.js')
const outDir = join(root, 'dist-release')
const release = process.env.EPS_RELEASE ?? '2026.12.0'
// No --package flags: the CLI discovers packages/* packages that declare `epscheduler`.
execFileSync(
  process.execPath,
  [cli, 'pack', '--repo', root, '--out', outDir, '--release', release, '--clean'],
  { stdio: 'inherit', env: process.env },
)
