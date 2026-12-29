import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from '../src/app.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BASE_OPTIONS = {
  port: 0,
  host: '127.0.0.1',
  adminUsername: 'admin',
  adminPassword: 'Skill-Test-Pass-2026!',
  schedulerDisabled: true,
  onLog: () => undefined,
}

describe('Agent Skill archive validation', () => {
  it('returns 503 skill_unavailable from both endpoints when no archive is available', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-skill-none-'))
    const server = await startServer({ ...BASE_OPTIONS, dataDir, skillZipPath: null })
    try {
      for (const path of ['/api/agent/skill/manifest', '/api/agent/skill/download']) {
        const res = await fetch(`${server.url}${path}`)
        expect(res.status).toBe(503)
        expect(await res.json()).toMatchObject({ error: { code: 'skill_unavailable' } })
      }
    } finally {
      await server.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('fails startup for a missing explicit archive or a mismatched archive version', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'eps-skill-check-'))
    const missing = join(dataDir, 'missing-skill.zip')
    try {
      await expect(startServer({ ...BASE_OPTIONS, dataDir, skillZipPath: missing })).rejects.toThrow(
        /Agent Skill archive not found/,
      )
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }

    const buildDir = mkdtempSync(join(tmpdir(), 'eps-skill-version-'))
    const archive = join(buildDir, 'skill-9.9.9.zip')
    const dataDir2 = mkdtempSync(join(tmpdir(), 'eps-skill-mismatch-'))
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts/build-skill.mjs')], {
        cwd: ROOT,
        env: { ...process.env, EPS_VERSION: '9.9.9', EPS_SKILL_OUT: archive },
        stdio: 'pipe',
      })
      await expect(
        startServer({ ...BASE_OPTIONS, dataDir: dataDir2, version: '1.0.0', skillZipPath: archive }),
      ).rejects.toThrow(/Agent Skill archive version 9\.9\.9 does not match server version 1\.0\.0/)
    } finally {
      rmSync(buildDir, { recursive: true, force: true })
      rmSync(dataDir2, { recursive: true, force: true })
    }
  })
})
