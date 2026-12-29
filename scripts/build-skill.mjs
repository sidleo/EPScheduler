#!/usr/bin/env node
/**
 * Build the downloadable agent skill archive:
 *   apps/server/dist/agent-skill/epscheduler-skill.zip
 *
 * The archive bundles SKILL.md, references/api.md and a single-file `eps` CLI (ESM, Node >= 24).
 * Its version is the EPScheduler server package version, so skill/CLI version follows the
 * server release. SKILL.md and the API reference are copied from skills/epscheduler/ with
 * `{{VERSION}}` replaced.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { build } from 'esbuild'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VERSION = process.env.EPS_VERSION && process.env.EPS_VERSION.trim() !== ''
  ? process.env.EPS_VERSION.trim()
  : JSON.parse(readFileSync(join(ROOT, 'apps/server/package.json'), 'utf8')).version
const OUT_FILE = process.env.EPS_SKILL_OUT && process.env.EPS_SKILL_OUT.trim() !== ''
  ? resolve(process.env.EPS_SKILL_OUT.trim())
  : join(ROOT, 'apps/server/dist/agent-skill/epscheduler-skill.zip')

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Minimal deterministic ZIP writer (deflate, fixed timestamps, no data descriptors). */
function createZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  const DOS_TIME = 0
  const DOS_DATE = 0x21 // 1980-01-01
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const raw = entry.data
    const compressed = deflateRawSync(raw)
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, compressed)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt16LE(DOS_TIME, 12)
    cd.writeUInt16LE(DOS_DATE, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += local.length + name.length + compressed.length
  }
  const centralBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, centralBuf, end])
}

async function main() {
  const skillSrc = join(ROOT, 'skills/epscheduler')
  const tmp = mkdtempSync(join(tmpdir(), 'eps-skill-'))
  try {
    assertFile(join(skillSrc, 'SKILL.md'))
    assertFile(join(skillSrc, 'references/api.md'))
    const cliOut = join(tmp, 'eps.mjs')
    await build({
      entryPoints: [join(ROOT, 'apps/cli/src/index.ts')],
      outfile: cliOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      logLevel: 'warning',
      banner: {
        js: "import { createRequire as __epsCreateRequire } from 'node:module'; const require = __epsCreateRequire(import.meta.url);",
      },
      define: {
        __EPS_VERSION__: JSON.stringify(VERSION),
        __EPS_SKILL__: 'true',
      },
    })
    // Normalize CRLF so the archive bytes (and its published sha256) are identical on every platform.
    const read = (rel) =>
      readFileSync(join(skillSrc, rel), 'utf8').replaceAll('\r\n', '\n').replaceAll('{{VERSION}}', VERSION)
    const entries = [
      { path: 'epscheduler/SKILL.md', data: Buffer.from(read('SKILL.md'), 'utf8') },
      { path: 'epscheduler/scripts/eps.mjs', data: readFileSync(cliOut) },
      { path: 'epscheduler/references/api.md', data: Buffer.from(read('references/api.md'), 'utf8') },
    ]
    const zip = createZip(entries)
    mkdirSync(dirname(OUT_FILE), { recursive: true })
    writeFileSync(OUT_FILE, zip)
    const sha = createHash('sha256').update(zip).digest('hex')
    console.log(`[skill] built ${OUT_FILE} (${zip.length} bytes, version ${VERSION}, sha256 ${sha})`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function assertFile(path) {
  if (!existsSync(path)) throw new Error(`Missing skill source file: ${path}`)
}

main().catch((err) => {
  console.error(`[skill] build failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  process.exitCode = 1
})
