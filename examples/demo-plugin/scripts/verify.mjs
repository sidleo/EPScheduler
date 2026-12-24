// Contract + release self-check for the example plugin.
// Run after `build:release`; requires plugin-tooling to be built first.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPluginTestHost, verifyReleaseDir } from '../../../packages/plugin-tooling/dist/index.js'
import plugin from '../index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const host = await createPluginTestHost(plugin, { manifest, engineVersion: '1.0.0' })
if (!host.ok) throw new Error(`contract issues:\n${host.formatIssues()}`)
const run = await host.runNode('demo.echo', {}, { params: { name: 'EPScheduler' } })
if (run.status !== 'success' || run.output?.value !== 'hello, EPScheduler!') {
  throw new Error(`unexpected demo.echo result: ${JSON.stringify(run)}`)
}
await host.dispose()
if (!host.ok) throw new Error(`dispose issues:\n${host.formatIssues()}`)

const release = verifyReleaseDir(join(root, 'dist-release'), { engineVersion: '1.0.0' })
if (!release.ok) throw new Error(`release verification failed:\n${release.issues.map((item) => `${item.level} ${item.code}: ${item.message}`).join('\n')}`)
console.log(`demo-plugin OK: ${release.plugins.map((item) => `${item.name}@${item.version}`).join(', ')}`)
