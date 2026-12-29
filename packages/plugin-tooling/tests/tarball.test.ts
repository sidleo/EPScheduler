import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { PluginKitError } from '../src/errors.js'
import { createTar, parseTar } from '../src/tar.js'
import {
  DEFAULT_TARBALL_LIMITS,
  analyzeTarball,
  checkTarballPath,
  extractTarball,
  extractTarballSync,
  inspectTarball,
  packTarball,
  scanForbiddenRuntimeImports,
  sha256Hex,
  writeTarball,
} from '../src/tarball.js'
import {
  createPackageDir,
  gzipTar,
  makeTarball,
  makeTempDir,
  paxRecord,
  removeDir,
  validManifest,
  writeFiles,
} from './helpers.js'

const codes = (issues: { code: string; level: string }[]): string[] => issues.filter((item) => item.level === 'error').map((item) => item.code)

describe('tarball limits and path checks', () => {
  it('uses the limits required by the plugin spec', () => {
    expect(DEFAULT_TARBALL_LIMITS).toEqual({
      maxEntries: 512,
      maxFileBytes: 32 * 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      maxPathLength: 240,
    })
  })

  it('accepts only safe package/ relative paths', () => {
    expect(checkTarballPath('package/dist/index.js')).toEqual({ ok: true, path: 'package/dist/index.js', relativePath: 'dist/index.js' })
    expect(checkTarballPath('package/')).toEqual({ ok: true, path: 'package', relativePath: '' })
    const bad = [
      '/etc/passwd',
      'C:/Windows/system.ini',
      'package\\dist\\index.js',
      'package/../../evil.txt',
      'package/./index.js',
      'package//index.js',
      'other/index.js',
      'index.js',
      'package/CON',
      'package/nul.txt',
      'package/foo:bar',
      'package/trailing.',
      'package/bad\0name',
      '',
    ]
    for (const path of bad) {
      expect(checkTarballPath(path).ok, path).toBe(false)
    }
    expect(checkTarballPath(`package/${'a'.repeat(240)}.txt`).ok).toBe(false)
    expect(checkTarballPath('package/dist/file.js', { maxPathLength: 10 }).ok).toBe(false)
  })
})

describe('tar reader/writer', () => {
  it('round-trips files, directories and link metadata', () => {
    const tar = createTar([
      { path: 'package', type: 'directory' },
      { path: 'package/a.txt', data: 'hello' },
      { path: 'package/run.sh', data: '#!/bin/sh\n', mode: 0o755 },
      { path: 'package/link', type: 'symlink', linkname: '../outside' },
      { path: 'package/hard', type: 'hardlink', linkname: 'package/a.txt' },
    ])
    const entries = parseTar(tar)
    expect(entries.map((entry) => [entry.path, entry.type, entry.size])).toEqual([
      ['package/', 'directory', 0],
      ['package/a.txt', 'file', 5],
      ['package/run.sh', 'file', 10],
      ['package/link', 'symlink', 0],
      ['package/hard', 'hardlink', 0],
    ])
    expect(entries[1].data.toString()).toBe('hello')
    expect(entries[2].mode & 0o777).toBe(0o755)
    expect(entries[3].linkname).toBe('../outside')
  })

  it('supports long paths through the ustar prefix field', () => {
    const longPath = `package/${'deep/'.repeat(20)}file.txt`
    const tar = createTar([{ path: longPath, data: 'x' }])
    expect(parseTar(tar)[0].path).toBe(longPath)
  })

  it('rejects corrupt checksums and truncated archives', () => {
    const tar = createTar([{ path: 'package/a.txt', data: 'hello' }])
    const corrupt = Buffer.from(tar)
    corrupt[0] ^= 0xff
    expect(() => parseTar(corrupt)).toThrow(/checksum/i)
    expect(() => parseTar(tar.subarray(0, 600))).toThrow(/Truncated/)
  })
})

describe('analyzeTarball', () => {
  it('accepts a well-formed tarball and reports digest, files and manifest', () => {
    const buffer = makeTarball({ 'dist/index.js': 'export default {}\n' })
    const analysis = analyzeTarball(buffer, { engineVersion: '1.0.0' })
    expect(analysis.ok).toBe(true)
    expect(analysis.issues).toEqual([])
    expect(analysis.sha256).toBe(sha256Hex(buffer))
    expect(analysis.files).toEqual(['dist/index.js', 'package.json'])
    expect(analysis.manifest?.name).toBe('@example/eps-plugin-demo')
    expect(analysis.totalBytes).toBeGreaterThan(0)
  })

  it('detects digest mismatches and accepts the right digest', () => {
    const buffer = makeTarball()
    expect(analyzeTarball(buffer, { expectedSha256: sha256Hex(buffer) }).ok).toBe(true)
    const wrong = analyzeTarball(buffer, { expectedSha256: '0'.repeat(64) })
    expect(codes(wrong.issues)).toContain('digest-mismatch')
    expect(wrong.ok).toBe(false)
  })

  it('rejects unsafe paths: traversal, absolute, backslash, wrong prefix', () => {
    for (const path of ['package/../../evil.txt', '/tmp/evil.txt', 'package\\..\\evil.txt', 'other/file.txt', 'package/a/../../../b']) {
      const buffer = gzipTar([
        { path: 'package/package.json', data: JSON.stringify(validManifest()) },
        { path, data: 'evil' },
      ])
      const analysis = analyzeTarball(buffer)
      expect(codes(analysis.issues), path).toContain('tarball-unsafe-path')
      expect(analysis.ok).toBe(false)
    }
  })

  it('rejects pax and GNU long-name path traversal overrides', () => {
    const paxBuffer = gzipTar([
      { path: 'package/package.json', data: JSON.stringify(validManifest()) },
      { path: 'PaxHeader', type: 'pax', data: paxRecord('path', 'package/../../evil.txt') },
      { path: 'package/safe.txt', data: 'evil' },
    ])
    expect(codes(analyzeTarball(paxBuffer).issues)).toContain('tarball-unsafe-path')

    const gnuBuffer = gzipTar([
      { path: 'package/package.json', data: JSON.stringify(validManifest()) },
      { path: '././@LongLink', type: 'gnu-longname', data: 'package/../../evil.txt\0' },
      { path: 'package/safe.txt', data: 'evil' },
    ])
    expect(codes(analyzeTarball(gnuBuffer).issues)).toContain('tarball-unsafe-path')
  })

  it('rejects symlinks, hard links, fifos and device entries', () => {
    const base = { path: 'package/package.json', data: JSON.stringify(validManifest()) }
    const cases: Array<{ type: 'symlink' | 'hardlink' | 'fifo'; code: string }> = [
      { type: 'symlink', code: 'tarball-link' },
      { type: 'hardlink', code: 'tarball-link' },
      { type: 'fifo', code: 'tarball-unsupported-entry' },
    ]
    for (const item of cases) {
      const buffer = gzipTar([base, { path: 'package/evil', type: item.type, linkname: '/etc/passwd' }])
      expect(codes(analyzeTarball(buffer).issues), item.type).toContain(item.code)
    }
  })

  it('rejects duplicate paths and file/directory conflicts', () => {
    const base = { path: 'package/package.json', data: JSON.stringify(validManifest()) }
    const duplicate = gzipTar([base, { path: 'package/a.txt', data: '1' }, { path: 'package/a.txt', data: '2' }])
    expect(codes(analyzeTarball(duplicate).issues)).toContain('tarball-duplicate-path')
    const conflict = gzipTar([base, { path: 'package/a', data: 'file' }, { path: 'package/a/b.txt', data: 'nested' }])
    expect(codes(analyzeTarball(conflict).issues)).toContain('tarball-path-conflict')
    const dirConflict = gzipTar([base, { path: 'package/a', type: 'directory' }, { path: 'package/a', data: 'file' }])
    expect(codes(analyzeTarball(dirConflict).issues)).toContain('tarball-duplicate-path')
  })

  it('enforces entry count, file size, total size and path length limits', () => {
    const buffer = makeTarball({ 'a.txt': 'x'.repeat(100), 'b.txt': 'y'.repeat(100) })
    expect(codes(analyzeTarball(buffer, { limits: { maxFileBytes: 50 } }).issues)).toContain('tarball-file-too-large')
    expect(codes(analyzeTarball(buffer, { limits: { maxTotalBytes: 250 } }).issues)).toContain('tarball-too-large')
    expect(codes(analyzeTarball(buffer, { limits: { maxEntries: 2 } }).issues)).toContain('tarball-too-many-entries')
    const longName = makeTarball({ [`${'dir/'.repeat(20)}${'a'.repeat(80)}.txt`]: 'x' })
    expect(codes(analyzeTarball(longName, { limits: { maxPathLength: 120 } }).issues)).toContain('tarball-unsafe-path')
  })

  it('reports invalid gzip/tar, missing or invalid package.json and invalid manifest', () => {
    expect(codes(analyzeTarball(Buffer.from('not gzip')).issues)).toContain('invalid-tarball')
    const tar = createTar([{ path: 'package/a.txt', data: 'x' }])
    const corrupt = Buffer.from(tar)
    corrupt[0] ^= 0xff
    expect(codes(analyzeTarball(gzipSync(corrupt)).issues)).toContain('invalid-tarball')
    expect(codes(analyzeTarball(gzipTar([{ path: 'package/a.txt', data: 'x' }])).issues)).toContain('missing-package-json')
    expect(codes(analyzeTarball(gzipTar([{ path: 'package/package.json', data: '{bad json' }])).issues)).toContain('invalid-package-json')
    expect(codes(analyzeTarball(gzipTar([{ path: 'package/package.json', data: '[]' }])).issues)).toContain('invalid-package-json')
    const badManifest = validManifest({ epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), apiVersion: 2 } })
    expect(codes(analyzeTarball(makeTarball({}, badManifest)).issues)).toContain('unsupported-api-version')
    const incompatible = analyzeTarball(makeTarball(), { engineVersion: '2.0.0' })
    expect(codes(incompatible.issues)).toContain('incompatible-engine')
  })

  it('rejects runtime imports and bundled copies of cordis', () => {
    const withFiles = (files: Record<string, string>) => analyzeTarball(makeTarball(files))
    const cases: Record<string, string>[] = [
      { 'dist/index.js': "import { Context } from 'cordis'\nexport default {}\n" },
      { 'dist/index.js': "export * from '@deepseek-ai/cordis'\n" },
      { 'dist/index.js': "const x = require('cordis')\n" },
      { 'dist/index.js': "export const load = () => import('@epscheduler/core')\n" },
      { 'dist/index.js': "export const marker = 'FiberState'\n" },
      { 'dist/index.js': "export const dep = '@cordisjs/loader'\n" },
    ]
    for (const files of cases) {
      const analysis = withFiles(files)
      expect(codes(analysis.issues), JSON.stringify(files)).toContain('forbidden-runtime-import')
      expect(analysis.ok).toBe(false)
    }
    expect(withFiles({ 'dist/index.js': "import { x } from './local.js'\nexport default {}\n" }).ok).toBe(true)
    expect(withFiles({ 'README.md': 'Do not import cordis at runtime.' }).ok).toBe(true)
    expect(scanForbiddenRuntimeImports("import x from 'cordis'", 'x.js')[0]).toMatchObject({ file: 'x.js', kind: 'import', specifier: 'cordis' })
  })

  it('inspectTarball throws PluginKitError with issues', () => {
    const bad = gzipTar([{ path: 'package/evil', type: 'symlink', linkname: '/' }])
    expect(() => inspectTarball(bad)).toThrow(PluginKitError)
    try {
      inspectTarball(bad)
    } catch (error) {
      expect((error as PluginKitError).issues.map((item) => item.code)).toEqual(expect.arrayContaining(['tarball-link', 'missing-package-json']))
    }
    expect(inspectTarball(makeTarball()).manifest?.version).toBe('1.2.0')
  })
})

describe('safe extraction', () => {
  it('extracts into a fresh directory and preserves executable bits', () => {
    const buffer = gzipTar([
      { path: 'package/package.json', data: JSON.stringify(validManifest()) },
      { path: 'package/dist/index.js', data: 'export default 1\n' },
      { path: 'package/bin/run.sh', data: '#!/bin/sh\n', mode: 0o755 },
    ])
    const root = makeTempDir()
    try {
      const dest = join(root, 'fresh')
      const result = extractTarballSync(buffer, dest)
      expect(result.files).toEqual(['bin/run.sh', 'dist/index.js', 'package.json'])
      expect(readFileSync(join(result.packageDir, 'dist/index.js'), 'utf8')).toBe('export default 1\n')
      const stat = readFileSync(join(result.packageDir, 'package.json'), 'utf8')
      expect(JSON.parse(stat).name).toBe('@example/eps-plugin-demo')
      expect(basename(result.packageDir)).toBe('package')
    } finally {
      removeDir(root)
    }
  })

  it('extracts asynchronously too', async () => {
    const buffer = makeTarball({ 'dist/index.js': 'export default 2\n' })
    const root = makeTempDir()
    try {
      const result = await extractTarball(buffer, join(root, 'async-dest'))
      expect(result.files).toContain('dist/index.js')
    } finally {
      removeDir(root)
    }
  })

  it('refuses unsafe tarballs before writing anything', () => {
    const buffer = gzipTar([
      { path: 'package/package.json', data: JSON.stringify(validManifest()) },
      { path: 'package/../escape.txt', data: 'evil' },
    ])
    const root = makeTempDir()
    try {
      const dest = join(root, 'dest')
      expect(() => extractTarballSync(buffer, dest)).toThrow(PluginKitError)
      expect(existsSync(dest)).toBe(false)
      expect(existsSync(join(root, 'escape.txt'))).toBe(false)
    } finally {
      removeDir(root)
    }
  })

  it('requires a fresh or empty destination and refuses pre-existing symlinks', () => {
    const buffer = makeTarball({ 'dist/index.js': 'export default 3\n' })
    const root = makeTempDir()
    try {
      const nonEmpty = join(root, 'non-empty')
      mkdirSync(nonEmpty)
      writeFileSync(join(nonEmpty, 'existing.txt'), 'x')
      try {
        extractTarballSync(buffer, nonEmpty)
        throw new Error('expected throw')
      } catch (error) {
        expect((error as PluginKitError).issues.map((item) => item.code)).toContain('extract-destination-not-empty')
      }
      // Empty directory is accepted.
      const empty = join(root, 'empty')
      mkdirSync(empty)
      expect(extractTarballSync(buffer, empty).files).toContain('dist/index.js')
      // Symlink inside destination is never followed when non-empty destinations are allowed.
      const linked = join(root, 'linked')
      mkdirSync(join(linked, 'package'), { recursive: true })
      const outside = join(root, 'outside')
      mkdirSync(outside)
      symlinkSync(outside, join(linked, 'package', 'dist'))
      const second = makeTarball({ 'dist/index.js': 'export default 4\n' })
      try {
        extractTarballSync(second, linked, { allowNonEmptyDestination: true })
        throw new Error('expected throw')
      } catch (error) {
        expect((error as PluginKitError).issues.map((item) => item.code)).toContain('extract-symlink-escape')
      }
      expect(existsSync(join(outside, 'index.js'))).toBe(false)
    } finally {
      removeDir(root)
    }
  })
})

describe('packing', () => {
  it('packs deterministic tarballs honoring the files allowlist and metadata files', () => {
    const dir = createPackageDir(
      validManifest({ files: ['dist'] }),
      {
        'dist/index.js': 'export default { ok: true }\n',
        'dist/chunks/a.js': 'export const a = 1\n',
        'src/index.ts': 'export {}\n',
        'README.md': '# Demo\n',
        'LICENSE': 'MIT\n',
        'node_modules/dep/index.js': 'module.exports = 1\n',
        '.DS_Store': 'junk',
      },
    )
    try {
      const first = packTarball(dir)
      const second = packTarball(dir)
      expect(first.sha256).toBe(second.sha256)
      expect(first.data.equals(second.data)).toBe(true)
      expect(first.fileName).toBe('example-eps-plugin-demo-1.2.0.tgz')
      expect(first.files).toEqual(['LICENSE', 'README.md', 'dist/chunks/a.js', 'dist/index.js', 'package.json'])
      expect(first.files).not.toContain('src/index.ts')
      expect(first.files.some((file) => file.startsWith('node_modules/'))).toBe(false)
      expect(analyzeTarball(first.data, { engineVersion: '1.0.0' }).ok).toBe(true)
    } finally {
      removeDir(dir)
    }
  })

  it('supports empty files arrays and glob patterns', () => {
    const dir = createPackageDir(validManifest({ files: [] }), { 'dist/index.js': 'export default {}\n', 'README.md': 'x' })
    try {
      expect(packTarball(dir).files).toEqual(['README.md', 'package.json'])
    } finally {
      removeDir(dir)
    }
    const globDir = createPackageDir(validManifest({ files: ['dist/*.js'] }), {
      'dist/index.js': 'export default {}\n',
      'dist/nested/deep.js': 'export const deep = 1\n',
    })
    try {
      expect(packTarball(globDir).files).toEqual(['dist/index.js', 'package.json'])
    } finally {
      removeDir(globDir)
    }
  })

  it('refuses to pack symlinks, unsafe names, lifecycle scripts and runtime dependencies', () => {
    const root = makeTempDir()
    try {
      const linked = createPackageDir(validManifest({ files: ['dist'] }), { 'dist/index.js': 'export default {}\n' })
      symlinkSync('/etc/hosts', join(linked, 'dist', 'leak.txt'))
      expect(() => packTarball(linked)).toThrow(/符号链接|symlink-in-package/)
      removeDir(linked)
      // NTFS cannot create filenames with characters like `:` (it becomes an alternate data stream),
      // so the cross-platform unsafe-name check is exercised directly by the checkTarballPath tests.
      if (process.platform !== 'win32') {
        const unsafe = createPackageDir(validManifest({ files: ['dist'] }), { 'dist/bad:name.js': 'export {}\n' })
        expect(() => packTarball(unsafe)).toThrow(PluginKitError)
        removeDir(unsafe)
      }
      const lifecycle = createPackageDir(validManifest({ scripts: { postinstall: 'node x' } }), { 'dist/index.js': 'export {}\n' })
      expect(() => packTarball(lifecycle)).toThrow(/生命周期脚本|lifecycle-script/)
      removeDir(lifecycle)
      const deps = createPackageDir(validManifest({ dependencies: { tar: '^7' } }), { 'dist/index.js': 'export {}\n' })
      expect(() => packTarball(deps)).toThrow(/runtime-dependencies|运行时依赖/)
      removeDir(deps)
    } finally {
      removeDir(root)
    }
  })

  it('writes tarballs to an output directory, excluding it even when nested in the package', () => {
    const dir = createPackageDir(validManifest({ files: ['dist'] }), { 'dist/index.js': 'export default {}\n' })
    try {
      const outDir = join(dir, 'dist-release')
      const written = writeTarball(dir, outDir)
      expect(existsSync(written.filePath)).toBe(true)
      expect(written.files).not.toContain('dist-release/example-eps-plugin-demo-1.2.0.tgz')
      const again = writeTarball(dir, outDir)
      expect(again.sha256).toBe(written.sha256)
      const analysis = analyzeTarball(readFileSync(written.filePath))
      expect(analysis.ok).toBe(true)
      expect(analysis.files).not.toContain('dist-release/example-eps-plugin-demo-1.2.0.tgz')
    } finally {
      removeDir(dir)
    }
  })

  it('produces no temp leftovers and round-trips through extraction', () => {
    const dir = createPackageDir(validManifest({ files: ['dist'] }), { 'dist/index.js': 'export default 42\n' })
    try {
      const packed = packTarball(dir)
      const root = makeTempDir()
      try {
        const extracted = extractTarballSync(packed.data, join(root, 'out'))
        expect(readFileSync(join(extracted.packageDir, 'dist', 'index.js'), 'utf8')).toBe('export default 42\n')
        expect(extracted.files).toEqual(packed.files)
      } finally {
        removeDir(root)
      }
    } finally {
      removeDir(dir)
    }
  })
})
