import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Assets } from '../src/assets.js'

const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

function expectOwnerUnavailable(fn: () => unknown): void {
  let err: any
  try {
    fn()
  } catch (e) {
    err = e
  }
  expect(err, 'expected asset_owner_unavailable').toBeTruthy()
  expect(err.status).toBe(403)
  expect(err.code).toBe('asset_owner_unavailable')
}

describe('Assets.forUser personal scopes', () => {
  it('creates isolated users/<id> roots, keeps base/global behavior, and deletes only regular code files', () => {
    const root = tempDir('eps-assets-for-user-')
    const base = new Assets(root)
    base.writeCodeAsset('legacy.py', 'legacy global\n', null)
    // Undefined/invalid identities never point at the base/global root.
    for (const badId of [undefined, 0, -1, 1.5, Number.NaN] as const) {
      const unavailable = base.forUser(badId)
      expect(unavailable.root).toBe('')
      expect(unavailable.listCodeAssets()).toEqual({ items: [] })
      expectOwnerUnavailable(() => unavailable.resolve('legacy.py'))
      expectOwnerUnavailable(() => unavailable.readCodeAsset('legacy.py'))
      expectOwnerUnavailable(() => unavailable.writeCodeAsset('x.py', 'x', null))
      expectOwnerUnavailable(() => unavailable.deleteCodeAsset('x.py'))
    }

    const u5 = base.forUser(5)
    const u6 = base.forUser(6)
    expect(u5.root).toBe(join(base.root, 'users', '5'))
    expect(u6.root).toBe(join(base.root, 'users', '6'))
    u5.writeCodeAsset('jobs/a.py', 'five\n', null)
    u6.writeCodeAsset('jobs/a.py', 'six\n', null)
    expect(u5.readCodeAsset('jobs/a.py').content).toBe('five\n')
    expect(u6.readCodeAsset('jobs/a.py').content).toBe('six\n')
    // Personal scopes never see the legacy base root or each other.
    expect(() => u5.readCodeAsset('legacy.py')).toThrow(/not found/i)
    expect(() => u5.deleteCodeAsset('legacy.py')).toThrow(/not found/i)
    // Base direct behavior remains usable for unit tests / global service.
    expect(base.readCodeAsset('legacy.py').content).toBe('legacy global\n')
    expect(u5.listCodeAssets().items.map((i) => i.path)).toEqual(['jobs/a.py'])

    // Deleting a personal file removes only that user's file; other users and base are untouched.
    u5.deleteCodeAsset('jobs/a.py')
    expect(() => u5.readCodeAsset('jobs/a.py')).toThrow(/not found/i)
    expect(u6.readCodeAsset('jobs/a.py').content).toBe('six\n')
    expect(base.readCodeAsset('legacy.py').content).toBe('legacy global\n')
    // Traversal/symlink/extension deletion validation.
    writeFileSync(join(u6.root, 'notes.txt'), 'keep\n')
    expect(() => u6.deleteCodeAsset('notes.txt')).toThrow(/Code assets must use/)
    const outside = tempDir('eps-assets-for-user-outside-')
    writeFileSync(join(outside, 'secret.py'), 'secret\n')
    symlinkSync(outside, join(base.root, 'users', '7'))
    writeFileSync(join(u6.root, 'secret.py'), 'safe\n')
    const u7 = base.forUser(7)
    // A symlinked user directory resolving outside users/<id> is rejected as unavailable.
    expect(u7.root).toBe('')
    expect(u7.listCodeAssets()).toEqual({ items: [] })
    expectOwnerUnavailable(() => u7.readCodeAsset('secret.py'))
    expectOwnerUnavailable(() => u7.writeCodeAsset('new.py', 'x', null))
    expect(u6.readCodeAsset('secret.py').content).toBe('safe\n')
  })
})
