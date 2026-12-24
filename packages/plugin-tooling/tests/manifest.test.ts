import { describe, expect, it } from 'vitest'
import { PluginKitError, hasErrors } from '../src/errors.js'
import {
  FORBIDDEN_PLUGIN_SCRIPTS,
  assertValidManifest,
  checkCompatibility,
  readPluginManifest,
  resolveRootExportTarget,
  validateManifest,
  verifyRegisteredNodes,
} from '../src/manifest.js'
import { removeDir, validManifest, writeFiles, makeTempDir } from './helpers.js'

const errorCodes = (issues: ReturnType<typeof validateManifest>): string[] =>
  issues.filter((item) => item.level === 'error').map((item) => item.code)

describe('manifest validation', () => {
  it('accepts a valid manifest with no issues', () => {
    expect(validateManifest(validManifest())).toEqual([])
    expect(validateManifest(validManifest(), { engineVersion: '1.0.0' })).toEqual([])
    expect(validateManifest(validManifest(), { engineVersion: '1.9.9' })).toEqual([])
  })

  it('accepts unscoped names, string exports and condition exports', () => {
    expect(validateManifest(validManifest({ name: 'demo-plugin', exports: './dist/index.js' }))).toEqual([])
    expect(validateManifest(validManifest({ exports: { '.': { import: './dist/index.mjs', default: './dist/index.mjs' } } }))).toEqual([])
    expect(resolveRootExportTarget({ '.': { import: './a.js' } })).toBe('./a.js')
    expect(resolveRootExportTarget({ '.': './a.js' })).toBe('./a.js')
    expect(resolveRootExportTarget({ './x': './x.js' })).toBeNull()
  })

  it('rejects bad identity and module metadata', () => {
    expect(errorCodes(validateManifest(null))).toContain('invalid-manifest')
    expect(errorCodes(validateManifest(validManifest({ name: 'Bad Name' })))).toContain('invalid-name')
    expect(errorCodes(validateManifest(validManifest({ name: '@scope/UpperCase' })))).toContain('invalid-name')
    expect(errorCodes(validateManifest(validManifest({ version: '1.2' })))).toContain('invalid-version')
    expect(errorCodes(validateManifest(validManifest({ type: 'commonjs' })))).toContain('module-type-required')
  })

  it('rejects missing or unsafe exports', () => {
    expect(errorCodes(validateManifest(validManifest({ exports: undefined })))).toContain('invalid-exports')
    for (const target of ['../outside.js', '/abs/index.js', 'dist/index.js', './dist/index.ts', './dist/../index.js', './dist/index.cjs']) {
      expect(errorCodes(validateManifest(validManifest({ exports: { '.': target } })))).toContain('invalid-exports')
    }
  })

  it('requires and parses engines.epscheduler', () => {
    expect(errorCodes(validateManifest(validManifest({ engines: undefined })))).toContain('engines-missing')
    expect(errorCodes(validateManifest(validManifest({ engines: { epscheduler: 'not a range' } })))).toContain('engines-invalid')
    expect(errorCodes(validateManifest(validManifest({ engines: { epscheduler: '' } })))).toContain('engines-missing')
  })

  it('rejects bad epscheduler metadata', () => {
    const base = validManifest()
    const eps = base.epscheduler as Record<string, unknown>
    const withEps = (patch: Record<string, unknown>) => validManifest({ epscheduler: { ...eps, ...patch } })
    expect(errorCodes(validateManifest(validManifest({ epscheduler: undefined })))).toContain('invalid-epscheduler-section')
    expect(errorCodes(validateManifest(withEps({ apiVersion: 2 })))).toContain('unsupported-api-version')
    expect(errorCodes(validateManifest(withEps({ apiVersion: '1' })))).toContain('unsupported-api-version')
    expect(errorCodes(validateManifest(withEps({ displayName: '  ' })))).toContain('invalid-display-name')
    expect(errorCodes(validateManifest(withEps({ description: 42 })))).toContain('invalid-description')
    expect(errorCodes(validateManifest(withEps({ permissions: 'network' })))).toContain('invalid-permissions')
    expect(errorCodes(validateManifest(withEps({ permissions: ['ok', ''] })))).toContain('invalid-permissions')
    expect(errorCodes(validateManifest(withEps({ nodes: [] })))).not.toContain('invalid-nodes')
    expect(errorCodes(validateManifest(withEps({ nodes: undefined })))).not.toContain('invalid-nodes')
    expect(errorCodes(validateManifest(withEps({ nodes: {} })))).toContain('invalid-nodes')
    expect(errorCodes(validateManifest(withEps({ nodes: [{ code: 'bad code', displayName: 'x' }] })))).toContain('invalid-node-code')
    expect(errorCodes(validateManifest(withEps({ nodes: [{ code: 'demo.echo', displayName: '' }] })))).toContain('invalid-node-display-name')
    expect(
      errorCodes(
        validateManifest(
          withEps({
            nodes: [
              { code: 'demo.echo', displayName: 'A' },
              { code: 'demo.echo', displayName: 'B' },
            ],
          }),
        ),
      ),
    ).toContain('duplicate-node-code')
  })

  it('treats permissions as free-text disclosures (unique, no allowlist)', () => {
    const manifest = validManifest()
    const eps = manifest.epscheduler as Record<string, unknown>
    eps.permissions = ['任意自由文本', 'secrets:whatever', 'network']
    expect(validateManifest(manifest)).toEqual([])
    eps.permissions = ['dup', 'dup']
    const issues = validateManifest(manifest)
    expect(hasErrors(issues)).toBe(false)
    expect(issues.map((item) => item.code)).toContain('duplicate-permission')
  })

  it('forbids every install-time lifecycle script and allows build scripts', () => {
    for (const script of FORBIDDEN_PLUGIN_SCRIPTS) {
      expect(errorCodes(validateManifest(validManifest({ scripts: { [script]: 'echo build' } })))).toContain('lifecycle-script')
    }
    expect(validateManifest(validManifest({ scripts: { build: 'tsup', test: 'vitest run', prepublish: undefined } }))).toEqual([])
    expect(validateManifest(validManifest({ scripts: { postinstall: 'node x.js' } }), { checkLifecycleScripts: false })).toEqual([])
  })

  it('rejects declared runtime dependencies and warns on peer dependencies', () => {
    expect(errorCodes(validateManifest(validManifest({ dependencies: { tar: '^7.0.0' } })))).toContain('runtime-dependencies')
    expect(errorCodes(validateManifest(validManifest({ optionalDependencies: { fsevents: '^2' } })))).toContain('runtime-dependencies')
    expect(errorCodes(validateManifest(validManifest({ dependencies: {} })))).toEqual([])
    const peerIssues = validateManifest(validManifest({ peerDependencies: { '@epscheduler/sdk': '^1' } }))
    expect(hasErrors(peerIssues)).toBe(false)
    expect(peerIssues.map((item) => item.code)).toContain('peer-dependencies-declared')
    expect(validateManifest(validManifest({ dependencies: { tar: '^7' } }), { checkRuntimeDependencies: false })).toEqual([])
  })

  it('checks compatibility against the host engine and API version', () => {
    expect(checkCompatibility(validManifest(), { engineVersion: '1.0.0' })).toEqual([])
    expect(errorCodes(checkCompatibility(validManifest(), { engineVersion: '2.0.0' }))).toContain('incompatible-engine')
    expect(errorCodes(checkCompatibility(validManifest(), { engineVersion: '0.9.0' }))).toContain('incompatible-engine')
    expect(errorCodes(checkCompatibility(validManifest(), { engineVersion: 'not-semver' }))).toContain('invalid-engine-version')
    expect(errorCodes(checkCompatibility(validManifest(), { engineVersion: '1.0.0', apiVersion: 2 }))).toContain('incompatible-api-version')
    const combined = validateManifest(validManifest({
      engines: { epscheduler: '>=2.0.0' },
      epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), apiVersion: 2 },
    }), { engineVersion: '1.0.0' })
    expect(errorCodes(combined)).toEqual(expect.arrayContaining(['unsupported-api-version', 'incompatible-api-version', 'incompatible-engine']))
  })

  it('assertValidManifest throws PluginKitError with structured issues', () => {
    const manifest = assertValidManifest(validManifest(), { engineVersion: '1.0.0' })
    expect(manifest.epscheduler.nodes[0].code).toBe('demo.echo')
    try {
      assertValidManifest(validManifest({ engines: { epscheduler: '>=2.0.0' } }), { engineVersion: '1.0.0' })
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(PluginKitError)
      expect((error as PluginKitError).issues.map((item) => item.code)).toContain('incompatible-engine')
    }
  })

  it('reads package.json from a directory', () => {
    const dir = makeTempDir()
    try {
      writeFiles(dir, { 'package.json': JSON.stringify(validManifest()) })
      expect(readPluginManifest(dir).name).toBe('@example/eps-plugin-demo')
      expect(() => readPluginManifest(`${dir}/missing`)).toThrow()
    } finally {
      removeDir(dir)
    }
  })

  it('verifyRegisteredNodes compares catalog and runtime registrations exactly', () => {
    const manifest = validManifest()
    expect(verifyRegisteredNodes(manifest as never, [{ code: 'demo.echo', displayName: 'Echo' }])).toEqual([])
    expect(verifyRegisteredNodes(manifest as never, []).map((item) => item.code)).toContain('node-not-registered')
    expect(verifyRegisteredNodes(manifest as never, [{ code: 'demo.echo', displayName: 'Echo' }, { code: 'demo.other', displayName: 'Other' }]).map((item) => item.code)).toContain('node-not-in-manifest')
    expect(verifyRegisteredNodes(manifest as never, [{ code: 'demo.echo', displayName: 'Other name' }]).map((item) => item.code)).toContain('node-display-name-mismatch')
    const noDisplayName = validManifest({ epscheduler: { ...(validManifest().epscheduler as Record<string, unknown>), nodes: [{ code: 'demo.echo', displayName: 'Echo' }, { code: 'demo.echo', displayName: 'Dup' }] } })
    expect(verifyRegisteredNodes(noDisplayName as never, [{ code: 'demo.echo', displayName: 'Dup' }]).map((item) => item.code)).toEqual([])
  })
})
