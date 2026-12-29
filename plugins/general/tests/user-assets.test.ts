import { realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRealProcessService, definitionOf, makeAssets } from './helpers.js'

const realProcess = createRealProcessService()
const assetDirs: string[] = []

function assets(files: Record<string, string | Buffer>) {
  const created = makeAssets(files)
  assetDirs.push(created.root)
  return created
}

function tracked<T extends { resolve(relativePath: string): string }>(service: T): T & { resolves: string[] } {
  const resolves: string[] = []
  return Object.assign(Object.create(service), {
    resolves,
    resolve(relativePath: string): string {
      resolves.push(relativePath)
      return service.resolve(relativePath)
    },
  }) as T & { resolves: string[] }
}

function runCtx(
  legacyAssets: unknown,
  userAssets?: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jobCode: 'job-1',
    runSeq: 1,
    nodeKey: 'node-1',
    attempt: 1,
    mode: 'real',
    signal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    secrets: {},
    process: realProcess,
    params: {},
    variables: {},
    upstream: {},
    assets: legacyAssets,
    ...(userAssets !== undefined ? { userAssets } : {}),
    ...overrides,
  }
}

afterAll(() => {
  for (const dir of assetDirs) rmSync(dir, { recursive: true, force: true })
})

describe('general.code personal userAssets', () => {
  it('prefers ctx.userAssets for execute and dryRun check/execute without resolving legacy assets', async () => {
    const legacy = tracked(assets({ 'jobs/who.mjs': 'export function main() { return { source: "legacy" } }\n' }))
    const user = tracked(assets({ 'jobs/who.mjs': 'export function main() { return { source: "user" } }\n' }))
    const def = definitionOf('general.code')
    const config = { language: 'javascript', module_path: 'jobs/who.mjs', entry: 'main' }

    const executed = await def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))
    expect(executed.source).toBe('user')
    expect(user.resolves).toEqual(['jobs/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(true)
    expect(checked.output).toMatchObject({ checked: true, module_path: 'jobs/who.mjs', entry: 'main' })
    expect(user.resolves).toEqual(['jobs/who.mjs', 'jobs/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const dryExecuted = await def.dryRun({ ...config, test_mode: 'execute' }, runCtx(legacy, user, { mode: 'test' }))
    expect(dryExecuted.ok).toBe(true)
    expect(dryExecuted.output).toEqual({ source: 'user' })
    expect(legacy.resolves).toEqual([])
  })

  it('fails when the personal file is missing instead of falling back to the legacy global file', async () => {
    const legacy = tracked(assets({ 'jobs/who.mjs': 'export function main() { return { source: "legacy" } }\n' }))
    const user = tracked(assets({}))
    const def = definitionOf('general.code')
    const config = { language: 'javascript', module_path: 'jobs/who.mjs', entry: 'main' }

    await expect(def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))).rejects.toThrow()
    expect(user.resolves).toEqual(['jobs/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(false)
    expect(user.resolves).toEqual(['jobs/who.mjs', 'jobs/who.mjs'])
    expect(legacy.resolves).toEqual([])
  })

  it('propagates an unavailable userAssets service without falling back to legacy assets', async () => {
    const legacy = tracked(assets({ 'jobs/who.mjs': 'export function main() { return { source: "legacy" } }\n' }))
    const user = tracked(assets({}))
    user.resolve = () => {
      throw new Error('asset_owner_unavailable')
    }
    const def = definitionOf('general.code')
    const config = { language: 'javascript', module_path: 'jobs/who.mjs', entry: 'main' }

    await expect(def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))).rejects.toThrow('asset_owner_unavailable')
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(false)
    expect(checked.message).toContain('asset_owner_unavailable')
    expect(legacy.resolves).toEqual([])
  })
})

describe('general.script personal userAssets', () => {
  it('prefers ctx.userAssets for execute and dryRun run/syntax_check', async () => {
    const legacy = tracked(
      assets({ 'scripts/who.mjs': 'console.log(JSON.stringify({ source: "legacy" }))\n' }),
    )
    const user = tracked(assets({ 'scripts/who.mjs': 'console.log(JSON.stringify({ source: "user" }))\n' }))
    const def = definitionOf('general.script')
    const config = { language: 'javascript', path: 'scripts/who.mjs' }

    const executed = await def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))
    expect(executed.returncode).toBe(0)
    expect(executed.stdout).toContain('"source":"user"')
    expect(user.resolves).toEqual(['scripts/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'syntax_check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(true)
    expect(user.resolves).toEqual(['scripts/who.mjs', 'scripts/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const ran = await def.dryRun({ ...config, test_mode: 'run' }, runCtx(legacy, user, { mode: 'test' }))
    expect(ran.ok).toBe(true)
    expect(ran.output).toMatchObject({ returncode: 0 })
    expect(ran.output.stdout).toContain('"source":"user"')
    expect(legacy.resolves).toEqual([])
  })

  it('dryRun syntax_check uses the personal file, not a valid legacy file', async () => {
    const legacy = tracked(assets({ 'scripts/check.mjs': 'console.log("legacy valid")\n' }))
    const badUser = tracked(assets({ 'scripts/check.mjs': 'export const = ;\n' }))
    const def = definitionOf('general.script')
    const config = { language: 'javascript', path: 'scripts/check.mjs', test_mode: 'syntax_check' }

    const bad = await def.dryRun(config, runCtx(legacy, badUser, { mode: 'test' }))
    expect(bad.ok).toBe(false)
    expect(badUser.resolves).toEqual(['scripts/check.mjs'])
    expect(legacy.resolves).toEqual([])

    const goodUser = tracked(assets({ 'scripts/check.mjs': 'console.log("user valid")\n' }))
    const good = await def.dryRun(config, runCtx(legacy, goodUser, { mode: 'test' }))
    expect(good.ok).toBe(true)
    expect(goodUser.resolves).toEqual(['scripts/check.mjs'])
    expect(legacy.resolves).toEqual([])
  })

  it('fails when the personal file is missing instead of falling back to legacy assets', async () => {
    const legacy = tracked(assets({ 'scripts/who.mjs': 'console.log("legacy")\n' }))
    const user = tracked(assets({}))
    const def = definitionOf('general.script')
    const config = { language: 'javascript', path: 'scripts/who.mjs' }

    await expect(def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))).rejects.toThrow()
    expect(user.resolves).toEqual(['scripts/who.mjs'])
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'syntax_check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(false)
    expect(legacy.resolves).toEqual([])
  })

  it('propagates an unavailable userAssets service without falling back to legacy assets', async () => {
    const legacy = tracked(assets({ 'scripts/who.mjs': 'console.log("legacy")\n' }))
    const user = tracked(assets({}))
    user.resolve = () => {
      throw new Error('asset_owner_unavailable')
    }
    const def = definitionOf('general.script')
    const config = { language: 'javascript', path: 'scripts/who.mjs' }

    await expect(def.execute({ config, params: {}, variables: {} }, runCtx(legacy, user))).rejects.toThrow('asset_owner_unavailable')
    expect(legacy.resolves).toEqual([])

    const checked = await def.dryRun({ ...config, test_mode: 'syntax_check' }, runCtx(legacy, user, { mode: 'test' }))
    expect(checked.ok).toBe(false)
    expect(checked.message).toContain('asset_owner_unavailable')
    expect(legacy.resolves).toEqual([])
  })
})

describe('other general nodes keep legacy assets behavior', () => {
  it('general.command cwd still resolves through ctx.assets when userAssets is provided', async () => {
    const legacy = tracked(assets({ 'work/keep.txt': 'x' }))
    const user = tracked(assets({ 'work/keep.txt': 'y' }))
    const def = definitionOf('general.command')
    // `pwd` on Windows CI can resolve to Git's MSYS pwd and print a POSIX path, so ask Node directly.
    const node = process.execPath
    const result = await def.execute(
      { config: { command: [node, '-e', 'console.log(process.cwd())'], cwd: 'work' }, params: {}, variables: {} },
      runCtx(legacy, user),
    )
    expect(result.returncode).toBe(0)
    expect(result.stdout.trim()).toBe(realpathSync(join(legacy.root, 'work')))
    expect(user.resolves).toEqual([])
  })
})
