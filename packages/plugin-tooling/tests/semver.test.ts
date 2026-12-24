import { describe, expect, it } from 'vitest'
import { compareSemVer, isValidRange, isValidVersion, parseRange, parseSemVer, satisfies } from '../src/semver.js'

describe('semver', () => {
  it('parses and validates full versions', () => {
    expect(parseSemVer('1.2.3')).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: [] })
    expect(parseSemVer('1.2.3-beta.1+build.9')?.prerelease).toEqual(['beta', 1])
    expect(isValidVersion('1.2')).toBe(false)
    expect(isValidVersion('v1.2.3')).toBe(false)
    expect(isValidVersion('1.2.3')).toBe(true)
    expect(isValidVersion('01.2.3')).toBe(false)
  })

  it('orders versions including prereleases', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0']
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compareSemVer(ordered[i], ordered[i + 1])).toBeLessThan(0)
    }
    expect(compareSemVer('1.2.3', '1.2.3+build')).toBe(0)
    expect(compareSemVer('2.0.0', '1.9.9')).toBeGreaterThan(0)
  })

  it('evaluates the plugin engine range', () => {
    for (const version of ['1.0.0', '1.0.1', '1.5.9', '1.99.0']) {
      expect(satisfies(version, '>=1.0.0 <2')).toBe(true)
    }
    for (const version of ['0.9.9', '2.0.0', '2.0.0-alpha.1']) {
      expect(satisfies(version, '>=1.0.0 <2')).toBe(false)
    }
  })

  it('supports caret, tilde, comparators, OR, wildcards, partials and hyphen ranges', () => {
    expect(satisfies('1.2.3', '^1.2.3')).toBe(true)
    expect(satisfies('1.9.9', '^1.2.3')).toBe(true)
    expect(satisfies('2.0.0', '^1.2.3')).toBe(false)
    expect(satisfies('1.2.2', '^1.2.3')).toBe(false)
    expect(satisfies('0.2.5', '^0.2.3')).toBe(true)
    expect(satisfies('0.3.0', '^0.2.3')).toBe(false)
    expect(satisfies('0.0.3', '^0.0.3')).toBe(true)
    expect(satisfies('0.0.4', '^0.0.3')).toBe(false)
    expect(satisfies('1.2.9', '~1.2.3')).toBe(true)
    expect(satisfies('1.3.0', '~1.2.3')).toBe(false)
    expect(satisfies('1.2.3', '>=1.0.0 <2 || >=3.0.0')).toBe(true)
    expect(satisfies('2.5.0', '>=1.0.0 <2 || >=2.1.0 <3')).toBe(true)
    expect(satisfies('1.5.0', '1.x')).toBe(true)
    expect(satisfies('2.0.0', '1.x')).toBe(false)
    expect(satisfies('1.2.9', '1.2')).toBe(true)
    expect(satisfies('1.3.0', '1.2')).toBe(false)
    expect(satisfies('9.9.9', '*')).toBe(true)
    expect(satisfies('1.2.3', '>= 1.2.3')).toBe(true)
    expect(satisfies('1.5.0', '1.0.0 - 2.0.0')).toBe(true)
    expect(satisfies('2.0.1', '1.0.0 - 2.0.0')).toBe(false)
  })

  it('applies the prerelease rule', () => {
    expect(satisfies('1.2.3-beta.1', '>=1.0.0 <2')).toBe(false)
    expect(satisfies('1.2.3-beta.1', '>=1.2.3-beta.0 <2')).toBe(true)
    expect(satisfies('1.2.4-beta.1', '>=1.2.3-beta.0 <2')).toBe(false)
  })

  it('rejects invalid ranges', () => {
    expect(isValidRange('')).toBe(false)
    expect(isValidRange('>=1.0.0 <')).toBe(false)
    expect(isValidRange('not-a-range')).toBe(false)
    expect(isValidRange('>=1.0.0 <2')).toBe(true)
    expect(parseRange('1.0.0 - nonsense')).toBeNull()
    expect(satisfies('not-semver', '>=1.0.0')).toBe(false)
  })
})
