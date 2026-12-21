import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { main } from '../src/cli.js'
import { buildRelease } from '../src/release.js'
import { createPackageDir, makeTempDir, removeDir, validManifest } from './helpers.js'

function capture(argv: string[], invokedAs: string): { code: number; stdout: string; stderr: string } {
  let stdout = ''
  let stderr = ''
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as never)
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as never)
  try {
    const code = main(argv, invokedAs)
    return { code, stdout, stderr }
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
}

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeDir(dir)
})

function makeRelease() {
  const root = makeTempDir('eps-cli-')
  tempDirs.push(root)
  const packageDir = createPackageDir(validManifest(), { 'dist/index.js': 'export default {}\n' })
  tempDirs.push(packageDir)
  const outDir = join(root, 'release')
  const built = buildRelease({ packageDirs: [packageDir], outDir, release: '2026.12.0', commit: COMMIT, clean: true })
  return { root, outDir, built }
}

describe('eps-plugin CLI', () => {
  it('checks a package manifest (default and explicit subcommand)', () => {
    const dir = createPackageDir(validManifest(), { 'dist/index.js': 'export default {}\n' })
    tempDirs.push(dir)
    const plain = capture([dir, '--engine', '1.0.0'], 'eps-plugin-check')
    expect(plain.code).toBe(0)
    expect(plain.stdout).toContain('OK')
    const explicit = capture(['manifest', dir, '--engine', '1.0.0'], 'eps-plugin-check')
    expect(explicit.code).toBe(0)
    const checkSub = capture(['check', 'manifest', dir, '--engine', '1.0.0'], 'eps-plugin-check')
    expect(checkSub.code).toBe(0)
    const incompatible = capture([dir, '--engine', '2.0.0'], 'eps-plugin-check')
    expect(incompatible.code).toBe(1)
    expect(incompatible.stdout).toContain('incompatible-engine')
    const json = capture([dir, '--engine', '2.0.0', '--json'], 'eps-plugin-check')
    expect(JSON.parse(json.stdout).ok).toBe(false)
  })

  it('validates a tarball including digest', () => {
    const { built } = makeRelease()
    const tarball = built.tarballs[0].filePath
    const ok = capture(['tarball', tarball, '--sha256', built.tarballs[0].sha256], 'eps-plugin-check')
    expect(ok.code).toBe(0)
    expect(ok.stdout).toContain('OK')
    const bad = capture(['tarball', tarball, '--sha256', '0'.repeat(64)], 'eps-plugin-check')
    expect(bad.code).toBe(1)
    expect(bad.stdout).toContain('digest-mismatch')
    const missing = capture(['tarball', join('/nonexistent', 'x.tgz')], 'eps-plugin-check')
    expect(missing.code).toBe(1)
  })

  it('checks a release index directory and direct index path (regression: index was treated as manifest)', () => {
    const { outDir, root } = makeRelease()
    const byDir = capture(['index', outDir, '--engine', '1.0.0'], 'eps-plugin-check')
    expect(byDir.code).toBe(0)
    expect(byDir.stdout).toContain('OK')
    const byFile = capture(['index', join(outDir, 'eps-plugins.json'), '--engine', '1.0.0', '--json'], 'eps-plugin-check')
    expect(byFile.code).toBe(0)
    expect(JSON.parse(byFile.stdout).ok).toBe(true)
    const checkSub = capture(['check', 'index', outDir], 'eps-plugin-check')
    expect(checkSub.code).toBe(0)
    // Tamper with the digest in the index: must fail as index verification, not as a manifest check.
    const indexFile = join(outDir, 'eps-plugins.json')
    const parsed = JSON.parse(readFileSync(indexFile, 'utf8'))
    parsed.plugins[0].sha256 = 'f'.repeat(64)
    writeFileSync(indexFile, JSON.stringify(parsed))
    const tampered = capture(['index', outDir], 'eps-plugin-check')
    expect(tampered.code).toBe(1)
    expect(tampered.stdout).toContain('digest-mismatch')
    expect(tampered.stdout).not.toContain('ENOENT')
    // A tampered index inside a nested directory must not trigger manifest fallback.
    mkdirSync(join(root, 'empty'), { recursive: true })
    const empty = capture(['index', join(root, 'empty')], 'eps-plugin-check')
    expect(empty.code).toBe(1)
    expect(empty.stdout).toContain('invalid-index')
  })

  it('packs a repository into tarballs plus eps-plugins.json', () => {
    const root = makeTempDir('eps-cli-pack-')
    tempDirs.push(root)
    const packageDir = createPackageDir(validManifest({ files: ['dist'] }), { 'dist/index.js': 'export default {}\n' })
    tempDirs.push(packageDir)
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'package.json'), readFileSync(join(packageDir, 'package.json')))
    writeFileSync(join(repo, 'index.js'), 'export default {}\n')
    // Rebuild the repo as a self-contained package directory with dist output.
    mkdirSync(join(repo, 'dist'), { recursive: true })
    writeFileSync(join(repo, 'dist', 'index.js'), 'export default {}\n')
    const outDir = join(root, 'out')
    const packed = capture(['--repo', repo, '--out', outDir, '--release', '2026.12.0', '--commit', COMMIT, '--engine', '1.0.0'], 'eps-plugin-pack')
    expect(packed.code).toBe(0)
    expect(packed.stdout).toContain('example-eps-plugin-demo-1.2.0.tgz')
    const index = JSON.parse(readFileSync(join(outDir, 'eps-plugins.json'), 'utf8'))
    expect(index.format).toBe(1)
    expect(index.commit).toBe(COMMIT)
    expect(index.release).toBe('2026.12.0')
    expect(index.plugins).toHaveLength(1)
    const checked = capture(['index', outDir], 'eps-plugin-check')
    expect(checked.code).toBe(0)
    const packSub = capture(['pack', '--repo', repo, '--out', join(root, 'out2'), '--release', 'r2', '--commit', COMMIT], 'eps-plugin-check')
    expect(packSub.code).toBe(0)
    // Direct `node dist/cli.js` invocation has no pack bin name: pack-only flags select pack mode.
    const direct = capture(['--repo', repo, '--out', join(root, 'out3'), '--release', 'r3', '--commit', COMMIT], 'cli.js')
    expect(direct.code).toBe(0)
    expect(JSON.parse(readFileSync(join(root, 'out3', 'eps-plugins.json'), 'utf8')).release).toBe('r3')
    const missingRelease = capture(['--repo', repo, '--out', outDir, '--commit', COMMIT], 'eps-plugin-pack')
    expect(missingRelease.code).toBe(1)
    expect(missingRelease.stderr).toContain('--release')
  })
})
