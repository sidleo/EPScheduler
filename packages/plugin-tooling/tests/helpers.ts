import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createTar, type TarWriteEntry } from '../src/tar.js'

export function makeTempDir(prefix = 'eps-plugin-tooling-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

export function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

export function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '@example/eps-plugin-demo',
    version: '1.2.0',
    type: 'module',
    exports: { '.': './dist/index.js' },
    engines: { epscheduler: '>=1.0.0 <2' },
    epscheduler: {
      apiVersion: 1,
      displayName: 'Demo nodes',
      description: 'Demo nodes for plugin kit tests',
      permissions: ['network'],
      nodes: [{ code: 'demo.echo', displayName: 'Echo' }],
    },
    ...overrides,
  }
}

export function gzipTar(entries: TarWriteEntry[], options: { mtime?: number } = {}): Buffer {
  return gzipSync(createTar(entries, options))
}

/** Build a minimal valid tarball buffer from package files. */
export function makeTarball(
  files: Record<string, string | Buffer> = {},
  manifest: Record<string, unknown> = validManifest(),
): Buffer {
  const entries: TarWriteEntry[] = [
    { path: 'package/package.json', data: `${JSON.stringify(manifest, null, 2)}\n` },
  ]
  for (const [relativePath, content] of Object.entries(files)) {
    entries.push({ path: `package/${relativePath}`, data: content })
  }
  return gzipTar(entries)
}

/** Build one pax extended-header record (`<len> path=value\n`) with a correct length prefix. */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length += 1
  }
  return `${length}${body}`
}

export function createPackageDir(manifest: Record<string, unknown> = validManifest(), extra: Record<string, string | Buffer> = {}): string {
  const dir = makeTempDir('eps-plugin-pkg-')
  writeFiles(dir, {
    'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
    ...extra,
  })
  return dir
}
