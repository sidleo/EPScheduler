import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PluginKitError } from '../src/errors.js'
import {
  buildRelease,
  discoverPluginPackages,
  isSafeTarballFileName,
  tarballFileName,
  validateReleaseIndex,
  verifyReleaseBundle,
  verifyReleaseDir,
} from '../src/release.js'
import { inspectTarball, sha256Hex } from '../src/tarball.js'
import { createPackageDir, makeTarball, makeTempDir, removeDir, validManifest } from './helpers.js'

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const codes = (issues: { code: string; level: string }[]): string[] => issues.filter((item) => item.level === 'error').map((item) => item.code)

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '@example/eps-plugin-demo',
    version: '1.2.0',
    displayName: 'Demo nodes',
    description: 'Demo nodes for plugin kit tests',
    tarball: 'example-eps-plugin-demo-1.2.0.tgz',
    sha256: 'a'.repeat(64),
    engines: { epscheduler: '>=1.0.0 <2' },
    apiVersion: 1,
    permissions: ['network'],
    nodes: [{ code: 'demo.echo', displayName: 'Echo' }],
    ...overrides,
  }
}

function index(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { format: 1, release: '2026.12.0', commit: COMMIT, plugins: [entry()], ...overrides }
}

function buildSingle(manifest = validManifest(), extraFiles: Record<string, string> = { 'dist/index.js': 'export default {}\n' }) {
  const root = makeTempDir('eps-release-')
  const packageDir = createPackageDir(manifest, extraFiles)
  const outDir = join(root, 'release')
  const built = buildRelease({ packageDirs: [packageDir], outDir, release: '2026.12.0', commit: COMMIT, clean: true })
  return { root, packageDir, outDir, built }
}

describe('release index validation', () => {
  it('accepts a valid index and checks naming/engine options', () => {
    expect(validateReleaseIndex(index())).toEqual([])
    expect(validateReleaseIndex(index(), { engineVersion: '1.9.0' })).toEqual([])
    expect(codes(validateReleaseIndex(index(), { engineVersion: '2.0.0' }))).toContain('incompatible-engine')
    expect(validateReleaseIndex(index({ plugins: [{ ...entry(), tarball: 'renamed-1.2.0.tgz' }] }), { checkTarballNaming: false })).toEqual([])
    expect(codes(validateReleaseIndex(index({ plugins: [{ ...entry(), tarball: 'renamed-1.2.0.tgz' }] })))).toContain('tarball-name-mismatch')
  })

  it('rejects bad index envelopes', () => {
    expect(codes(validateReleaseIndex(null))).toContain('invalid-index')
    expect(codes(validateReleaseIndex(index({ format: 2 })))).toContain('invalid-index-format')
    expect(codes(validateReleaseIndex(index({ release: '' })))).toContain('invalid-release')
    expect(codes(validateReleaseIndex(index({ commit: 'abc' })))).toContain('invalid-commit')
    expect(codes(validateReleaseIndex(index({ commit: COMMIT.toUpperCase() })))).toContain('invalid-commit')
    expect(codes(validateReleaseIndex(index({ plugins: [] })))).toContain('invalid-index-plugins')
    expect(codes(validateReleaseIndex(index({ plugins: 'x' })))).toContain('invalid-index-plugins')
  })

  it('rejects duplicate package names and duplicate tarball names', () => {
    const duplicatePackages = index({ plugins: [entry(), entry()] })
    expect(codes(validateReleaseIndex(duplicatePackages))).toContain('duplicate-package-name')
    const duplicateTarballs = index({
      plugins: [
        entry(),
        entry({ name: '@example/other', tarball: 'example-eps-plugin-demo-1.2.0.tgz' }),
      ],
    })
    expect(codes(validateReleaseIndex(duplicateTarballs))).toContain('duplicate-tarball-name')
  })

  it('rejects unsafe or mismatched tarball filenames and digests', () => {
    for (const tarball of ['../evil.tgz', 'dir/evil.tgz', 'C:\\evil.tgz', 'evil.tgz.exe', '/abs.tgz', 'a..b.tgz', '.hidden.tgz']) {
      expect(isSafeTarballFileName(tarball), tarball).toBe(false)
      expect(codes(validateReleaseIndex(index({ plugins: [entry({ tarball })] }))), tarball).toContain('invalid-tarball-name')
    }
    expect(isSafeTarballFileName('example-eps-plugin-demo-1.2.0.tgz')).toBe(true)
    expect(codes(validateReleaseIndex(index({ plugins: [entry({ sha256: 'not-hex' })] })))).toContain('invalid-sha256')
    expect(codes(validateReleaseIndex(index({ plugins: [entry({ sha256: 'A'.repeat(64) })] })))).toContain('invalid-sha256')
  })

  it('rejects bad identity, engines, API version, permissions and nodes', () => {
    const withEntry = (patch: Record<string, unknown>) => index({ plugins: [entry(patch)] })
    expect(codes(validateReleaseIndex(withEntry({ name: 'Bad Name' })))).toContain('invalid-name')
    expect(codes(validateReleaseIndex(withEntry({ version: '1.2' })))).toContain('invalid-version')
    expect(codes(validateReleaseIndex(withEntry({ engines: { epscheduler: 'garbage' } })))).toContain('invalid-engines')
    expect(codes(validateReleaseIndex(withEntry({ engines: undefined })))).toContain('invalid-engines')
    expect(codes(validateReleaseIndex(withEntry({ apiVersion: 2 })))).toContain('incompatible-api-version')
    expect(codes(validateReleaseIndex(withEntry({ permissions: 'network' })))).toContain('invalid-permissions')
    expect(codes(validateReleaseIndex(withEntry({ nodes: [] })))).not.toContain('invalid-nodes')
    expect(codes(validateReleaseIndex(withEntry({ nodes: undefined })))).not.toContain('invalid-nodes')
    expect(codes(validateReleaseIndex(withEntry({ nodes: {} })))).toContain('invalid-nodes')
    expect(codes(validateReleaseIndex(withEntry({ nodes: [{ code: 'bad code', displayName: 'X' }] })))).toContain('invalid-node-code')
    expect(
      codes(
        validateReleaseIndex(
          withEntry({
            nodes: [
              { code: 'demo.echo', displayName: 'A' },
              { code: 'demo.echo', displayName: 'B' },
            ],
          }),
        ),
      ),
    ).toContain('duplicate-node-code')
    expect(codes(validateReleaseIndex(withEntry({ displayName: '' })))).toContain('invalid-display-name')
    expect(codes(validateReleaseIndex(withEntry({ description: 5 })))).toContain('invalid-description')
  })

  it('warns when two packages declare the same node code', () => {
    const shared = index({
      plugins: [entry(), entry({ name: '@example/other', tarball: 'example-other-1.2.0.tgz' })],
    })
    const issues = validateReleaseIndex(shared)
    expect(codes(issues)).toEqual([])
    expect(issues.map((item) => item.code)).toContain('duplicate-node-code-across-plugins')
  })
})

describe('verifyReleaseBundle / verifyReleaseDir', () => {
  it('verifies a built release end to end and exposes verified manifests', () => {
    const { root, outDir, built } = buildSingle()
    try {
      expect(built.index.plugins[0]).toMatchObject({
        name: '@example/eps-plugin-demo',
        version: '1.2.0',
        displayName: 'Demo nodes',
        description: 'Demo nodes for plugin kit tests',
        tarball: 'example-eps-plugin-demo-1.2.0.tgz',
        engines: { epscheduler: '>=1.0.0 <2' },
        apiVersion: 1,
        permissions: ['network'],
        nodes: [{ code: 'demo.echo', displayName: 'Echo' }],
      })
      expect(built.tarballs[0].sha256).toMatch(/^[0-9a-f]{64}$/)
      const result = verifyReleaseDir(outDir, { engineVersion: '1.0.0' })
      expect(result.issues).toEqual([])
      expect(result.ok).toBe(true)
      expect(result.plugins[0].manifest?.epscheduler.nodes[0].code).toBe('demo.echo')
      expect(result.indexFile).toBe(join(outDir, 'eps-plugins.json'))
      const verification = verifyReleaseBundle(built.index, { 'example-eps-plugin-demo-1.2.0.tgz': readFileSync(built.tarballs[0].filePath) }, { engineVersion: '1.0.0' })
      expect(verification.ok).toBe(true)
    } finally {
      removeDir(root)
    }
  })

  it('detects digest mismatches, missing tarballs and invalid tarball content', () => {
    const { root, built } = buildSingle()
    try {
      const goodBytes = readFileSync(built.tarballs[0].filePath)
      const tampered = JSON.parse(JSON.stringify(built.index)) as Record<string, any>
      tampered.plugins[0].sha256 = 'b'.repeat(64)
      expect(codes(verifyReleaseBundle(tampered, { [built.tarballs[0].fileName]: goodBytes }).issues)).toContain('digest-mismatch')
      const missingTarball = verifyReleaseBundle(built.index, {})
      expect(codes(missingTarball.issues)).toContain('tarball-missing')
      const tamperedBytes = Buffer.from(goodBytes)
      tamperedBytes[tamperedBytes.length - 1] ^= 0xff
      const badBytes = verifyReleaseBundle(built.index, { [built.tarballs[0].fileName]: tamperedBytes })
      expect(codes(badBytes.issues).length).toBeGreaterThan(0)
    } finally {
      removeDir(root)
    }
  })

  it('rejects every index/manifest field mismatch', () => {
    const { root, built } = buildSingle()
    try {
      const bytes = readFileSync(built.tarballs[0].filePath)
      const fileName = built.tarballs[0].fileName
      const cases: Array<[string, Record<string, unknown>, string]> = [
        ['name', { name: '@example/other' }, 'manifest-mismatch'],
        ['version', { version: '1.3.0' }, 'manifest-mismatch'],
        ['engines', { engines: { epscheduler: '>=1.0.0 <3' } }, 'manifest-mismatch'],
        ['apiVersion', { apiVersion: 1 }, 'manifest-mismatch'],
        ['permissions', { permissions: ['subprocess'] }, 'manifest-mismatch'],
        ['nodes', { nodes: [{ code: 'demo.echo', displayName: 'Other' }] }, 'manifest-mismatch'],
        ['displayName', { displayName: 'Other' }, 'manifest-mismatch'],
        ['description', { description: 'Other' }, 'manifest-mismatch'],
      ]
      // apiVersion entry must differ from the manifest to be a mismatch, so run it separately.
      for (const [field, patch, expected] of cases) {
        if (field === 'apiVersion') continue
        const tampered = JSON.parse(JSON.stringify(built.index)) as Record<string, any>
        Object.assign(tampered.plugins[0], patch)
        const result = verifyReleaseBundle(tampered, { [fileName]: bytes }, { checkTarballNaming: false })
        expect(codes(result.issues), field).toContain(expected)
      }
      const tampered = JSON.parse(JSON.stringify(built.index)) as Record<string, any>
      tampered.plugins[0].apiVersion = 2
      expect(codes(verifyReleaseBundle(tampered, { [fileName]: bytes }, { checkTarballNaming: false }).issues)).toEqual(
        expect.arrayContaining(['incompatible-api-version', 'manifest-mismatch']),
      )
      // Tarball whose own manifest differs from the index (same sha as indexed digest).
      const otherTarball = makeTarball({}, validManifest({ version: '9.9.9' }))
      const replaced = JSON.parse(JSON.stringify(built.index)) as Record<string, any>
      replaced.plugins[0].sha256 = sha256Hex(otherTarball)
      const result = verifyReleaseBundle(replaced, { [fileName]: otherTarball }, { checkTarballNaming: false })
      expect(codes(result.issues)).toContain('manifest-mismatch')
    } finally {
      removeDir(root)
    }
  })

  it('reports missing/corrupt index files and unlisted tarballs from a directory', () => {
    const root = makeTempDir()
    try {
      const missing = verifyReleaseDir(join(root, 'nope'))
      expect(codes(missing.issues)).toContain('invalid-index')
      writeFileSync(join(root, 'eps-plugins.json'), '{bad')
      expect(codes(verifyReleaseDir(root).issues)).toContain('invalid-index')
      writeFileSync(join(root, 'eps-plugins.json'), JSON.stringify(index()))
      writeFileSync(join(root, 'stale-1.0.0.tgz'), 'old')
      const result = verifyReleaseDir(root)
      expect(codes(result.issues)).toContain('tarball-missing')
      expect(result.issues.map((item) => item.code)).toContain('unlisted-tarball')
    } finally {
      removeDir(root)
    }
  })
})

describe('buildRelease / discovery', () => {
  it('builds multi-package releases, cleans stale files and names artifacts by convention', () => {
    const root = makeTempDir('eps-multi-')
    try {
      const alpha = createPackageDir(
        validManifest({
          name: '@example/eps-plugin-alpha',
          version: '0.1.0',
          epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'alpha.one', displayName: 'Alpha One' }] },
        }),
        { 'dist/index.js': 'export default {}\n' },
      )
      const beta = createPackageDir(
        validManifest({
          name: '@example/eps-plugin-beta',
          version: '0.2.0',
          engines: { epscheduler: '>=1.0.0 <2' },
          epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'beta.two', displayName: 'Beta Two' }] },
        }),
        { 'dist/index.js': 'export default {}\n' },
      )
      const outDir = join(root, 'release')
      mkdirSync(outDir, { recursive: true })
      writeFileSync(join(outDir, 'old-0.0.1.tgz'), 'stale')
      writeFileSync(join(outDir, 'keep.txt'), 'keep')
      const built = buildRelease({ packageDirs: [alpha, beta], outDir, release: '2026.12.0', commit: COMMIT, clean: true, engineVersion: '1.0.0' })
      expect(built.index.plugins.map((plugin) => plugin.tarball)).toEqual([
        'example-eps-plugin-alpha-0.1.0.tgz',
        'example-eps-plugin-beta-0.2.0.tgz',
      ])
      expect(built.index.commit).toBe(COMMIT)
      expect(readFileSync(join(outDir, 'keep.txt'), 'utf8')).toBe('keep')
      expect(verifyReleaseDir(outDir, { engineVersion: '1.0.0' }).ok).toBe(true)
      const parsed = JSON.parse(readFileSync(join(outDir, 'eps-plugins.json'), 'utf8'))
      expect(parsed.format).toBe(1)
      // Extracted manifest matches index metadata.
      const extractedManifest = inspectTarball(readFileSync(built.tarballs[0].filePath), { engineVersion: '1.0.0' }).manifest
      expect(extractedManifest?.name).toBe('@example/eps-plugin-alpha')
      expect(tarballFileName('@scope/name', '1.0.0')).toBe('scope-name-1.0.0.tgz')
      expect(tarballFileName('name', '1.0.0')).toBe('name-1.0.0.tgz')
      removeDir(alpha)
      removeDir(beta)
    } finally {
      removeDir(root)
    }
  })

  it('refuses duplicate package names and missing commits', () => {
    const first = createPackageDir(validManifest(), { 'dist/index.js': 'export default {}\n' })
    const second = createPackageDir(validManifest(), { 'dist/index.js': 'export default {}\n' })
    const root = makeTempDir()
    try {
      expect(() => buildRelease({ packageDirs: [first, second], outDir: join(root, 'out'), release: 'r1', commit: COMMIT })).toThrow(PluginKitError)
      const noGit = join(root, 'not-a-repo')
      mkdirSync(noGit)
      expect(() => buildRelease({ packageDirs: [first], outDir: join(root, 'out2'), release: 'r1', repoDir: noGit })).toThrow(/commit/i)
      expect(() => buildRelease({ packageDirs: [], outDir: join(root, 'out'), release: 'r1', commit: COMMIT })).toThrow(PluginKitError)
      expect(() => buildRelease({ packageDirs: [first], outDir: join(root, 'out'), release: '', commit: COMMIT })).toThrow(PluginKitError)
      expect(() => buildRelease({ packageDirs: [first], outDir: join(root, 'out'), release: 'r1', commit: 'short' })).toThrow(PluginKitError)
    } finally {
      removeDir(first)
      removeDir(second)
      removeDir(root)
    }
  })

  it('discovers single-package roots and workspace-style plugin repositories', () => {
    const root = makeTempDir()
    try {
      const single = createPackageDir(validManifest(), { 'dist/index.js': 'export default {}\n' })
      expect(discoverPluginPackages(single)).toEqual([single])
      removeDir(single)
      const repo = join(root, 'repo')
      const alpha = createPackageDir(validManifest({ name: '@example/eps-plugin-alpha' }))
      const beta = createPackageDir(validManifest({ name: '@example/eps-plugin-beta' }))
      mkdirSync(join(repo, 'packages'), { recursive: true })
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'repo-root', private: true }))
      // Simulate checked-out packages by creating manifests only, in sorted directory order.
      for (const [name, dir] of [['alpha', alpha], ['beta', beta]] as const) {
        mkdirSync(join(repo, 'packages', name), { recursive: true })
        writeFileSync(join(repo, 'packages', name, 'package.json'), readFileSync(join(dir, 'package.json')))
        removeDir(dir)
      }
      expect(discoverPluginPackages(repo)).toEqual([join(repo, 'packages', 'alpha'), join(repo, 'packages', 'beta')])
      mkdirSync(join(repo, 'plugins', 'plain'), { recursive: true })
      writeFileSync(join(repo, 'plugins', 'plain', 'package.json'), JSON.stringify({ name: 'plain' }))
      expect(discoverPluginPackages(repo)).toHaveLength(2)
      // Canonical flat layout: plugin packages live directly under plugins/*; legacy packages/*
      // compatibility is still scanned after the canonical parent (sorted within each parent).
      mkdirSync(join(repo, 'plugins', 'gamma'), { recursive: true })
      mkdirSync(join(repo, 'plugins', 'delta'), { recursive: true })
      writeFileSync(join(repo, 'plugins', 'gamma', 'package.json'), JSON.stringify(validManifest({ name: '@example/eps-plugin-gamma' })))
      writeFileSync(join(repo, 'plugins', 'delta', 'package.json'), JSON.stringify(validManifest({ name: '@example/eps-plugin-delta' })))
      expect(discoverPluginPackages(repo)).toEqual([
        join(repo, 'plugins', 'delta'),
        join(repo, 'plugins', 'gamma'),
        join(repo, 'packages', 'alpha'),
        join(repo, 'packages', 'beta'),
      ])
      expect(discoverPluginPackages(root)).toEqual([])
    } finally {
      removeDir(root)
    }
  })
})
