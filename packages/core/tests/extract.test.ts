import { describe, expect, it } from 'vitest'
import { gzipSync } from 'node:zlib'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { safeExtractTarball } from '../src/plugins.js'
import { AppError } from '../src/errors.js'

interface TarEntry {
  name: string
  type?: string
  content?: string | Buffer
  linkname?: string
  sizeOverride?: number
}

/** Minimal ustar writer so tests can forge hostile archives (symlinks, hardlinks, traversal, duplicates, …). */
function header(entry: TarEntry): Buffer {
  const buf = Buffer.alloc(512, 0)
  const contentLength = entry.content === undefined ? 0 : Buffer.byteLength(entry.content)
  const size = entry.sizeOverride ?? contentLength
  // ustar splits long names into prefix (155 bytes) + name (100 bytes) at a slash boundary.
  let namePart = entry.name
  let prefixPart = ''
  if (Buffer.byteLength(entry.name, 'utf8') > 100) {
    const cut = entry.name.lastIndexOf('/')
    if (cut <= 0) throw new Error('test archive entry name is too long')
    prefixPart = entry.name.slice(0, cut)
    namePart = entry.name.slice(cut + 1)
  }
  buf.write(namePart, 0, 100, 'utf8')
  if (prefixPart) buf.write(prefixPart, 345, 155, 'utf8')
  buf.write('0000644\0', 100, 8, 'ascii')
  buf.write('0000000\0', 108, 8, 'ascii')
  buf.write('0000000\0', 116, 8, 'ascii')
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  buf.write('00000000000\0', 136, 12, 'ascii')
  buf.fill(0x20, 148, 156)
  buf.write(entry.type ?? '0', 156, 1, 'ascii')
  if (entry.linkname) buf.write(entry.linkname, 157, 100, 'utf8')
  buf.write('ustar\0', 257, 6, 'ascii')
  buf.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const b of buf) sum += b
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return buf
}

function buildTarGz(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    blocks.push(header(entry))
    if (entry.content !== undefined) {
      const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content)
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0)
      content.copy(padded)
      blocks.push(padded)
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

const LIMITS = { maxFiles: 512, maxPathBytes: 240, maxFileBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 }

function withArchive(entries: TarEntry[], fn: (file: string, dest: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'eps-extract-test-'))
  const file = join(root, 'archive.tgz')
  const dest = join(root, 'out')
  writeFileSync(file, buildTarGz(entries))
  return fn(file, dest).finally(() => rmSync(root, { recursive: true, force: true }))
}

async function expectRejected(entries: TarEntry[], pattern: RegExp, check?: (dest: string) => void, limits = LIMITS): Promise<void> {
  await withArchive(entries, async (file, dest) => {
    let caught: unknown
    try {
      await safeExtractTarball(file, dest, limits, 'test archive')
    } catch (err) {
      caught = err
    }
    expect(caught, 'archive should have been rejected').toBeInstanceOf(AppError)
    expect((caught as AppError).code).toBe('plugin.invalid_package')
    expect((caught as AppError).message).toMatch(pattern)
    check?.(dest)
  })
}

describe('safeExtractTarball: hostile archives are rejected without throwing outside the promise', () => {
  it('extracts a normal npm-style archive and returns its files', async () => {
    await withArchive(
      [
        { name: 'package/', type: '5' },
        { name: 'package/package.json', content: '{"name":"x"}' },
        { name: 'package/dist/index.js', content: 'export default {}' },
      ],
      async (file, dest) => {
        const files = await safeExtractTarball(file, dest, LIMITS, 'test archive')
        expect(files.sort()).toEqual(['package/dist/index.js', 'package/package.json'])
        expect(readFileSync(join(dest, 'package/package.json'), 'utf8')).toBe('{"name":"x"}')
      },
    )
  })

  it('rejects symlink entries and never creates links', async () => {
    await expectRejected(
      [
        { name: 'package/package.json', content: '{}' },
        { name: 'package/link', type: '2', linkname: '/etc/passwd' },
      ],
      /unsupported type "SymbolicLink"/,
      (dest) => {
        expect(readdirSync(join(dest, 'package')).sort()).toEqual(['package.json'])
      },
    )
  })

  it('rejects hardlink entries', async () => {
    await expectRejected(
      [
        { name: 'package/a.txt', content: 'a' },
        { name: 'package/hard', type: '1', linkname: 'package/a.txt' },
      ],
      /unsupported type "Link"/,
    )
  })

  it('rejects traversal segments, absolute paths and backslashes', async () => {
    await expectRejected([{ name: 'package/../escape.txt', content: 'escape' }], /traversal segments/)
    await expectRejected([{ name: '/etc/passwd', content: 'x' }], /absolute entry paths/)
    await expectRejected([{ name: 'package\\evil.txt', content: 'x' }], /backslashes are not allowed/)
  })

  it('rejects duplicate entry paths', async () => {
    await expectRejected(
      [
        { name: 'package/dup.txt', content: 'first' },
        { name: 'package/dup.txt', content: 'second' },
      ],
      /duplicate entry "package\/dup\.txt"/,
    )
  })

  it('rejects archives with more than 512 files', async () => {
    const entries: TarEntry[] = [{ name: 'package/package.json', content: '{}' }]
    for (let i = 0; i < 512; i++) entries.push({ name: `package/f${i}.txt`, content: 'x' })
    await expectRejected(entries, /more than 512 files/)
  })

  it('rejects oversized single files and oversized totals based on tar headers', async () => {
    // Default limits: a header declaring >32 MiB is rejected before its content is read.
    await expectRejected([{ name: 'package/big.bin', sizeOverride: 32 * 1024 * 1024 + 1 }], /exceeds 33554432 bytes/)
    // Scaled-down limits exercise the cumulative uncompressed-size ceiling with real content.
    const small = { maxFiles: 512, maxPathBytes: 240, maxFileBytes: 1024, maxTotalBytes: 1500 }
    await expectRejected(
      [
        { name: 'package/a.bin', content: 'a'.repeat(1000) },
        { name: 'package/b.bin', content: 'b'.repeat(1000) },
      ],
      /total uncompressed size exceeds 1500 bytes/,
      undefined,
      small,
    )
  })

  it('rejects reserved Windows device names and overlong paths', async () => {
    await expectRejected([{ name: 'package/CON.txt', content: 'x' }], /reserved Windows name/)
    await expectRejected([{ name: `package/${'p'.repeat(140)}/${'n'.repeat(90)}.txt`, content: 'x' }], /exceeds 240 bytes/)
  })
})
