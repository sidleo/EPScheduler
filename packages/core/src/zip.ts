import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as yauzl from 'yauzl'
import { AppError, errorMessage } from './errors.js'

export interface ZipExtractLimits {
  maxFiles: number
  maxPathBytes: number
  maxFileBytes: number
  maxTotalBytes: number
}

const RESERVED_WINDOWS_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

interface ValidatedZipEntry {
  entry: yauzl.Entry
  target: string
  normalized: string
  isDir: boolean
}

function zipEntryPump(zip: yauzl.ZipFile): { next: () => Promise<yauzl.Entry | null> } {
  const queued: yauzl.Entry[] = []
  let waiter: { resolve: (entry: yauzl.Entry | null) => void; reject: (err: Error) => void } | null = null
  let ended = false
  let failed: Error | null = null
  // Always keep an error listener attached so an archive error can never surface as an uncaught EventEmitter error.
  zip.on('error', (err: Error) => {
    failed = err
    if (waiter) {
      const w = waiter
      waiter = null
      w.reject(err)
    }
  })
  zip.on('entry', (entry: yauzl.Entry) => {
    if (waiter) {
      const w = waiter
      waiter = null
      w.resolve(entry)
    } else {
      queued.push(entry)
    }
  })
  zip.on('end', () => {
    ended = true
    if (waiter) {
      const w = waiter
      waiter = null
      w.resolve(null)
    }
  })
  return {
    next: () => {
      if (failed) return Promise.reject(failed)
      const q = queued.shift()
      if (q) return Promise.resolve(q)
      if (ended) return Promise.resolve(null)
      return new Promise<yauzl.Entry | null>((resolvePromise, rejectPromise) => {
        waiter = { resolve: resolvePromise, reject: rejectPromise }
      })
    },
  }
}

async function openZip(file: string): Promise<yauzl.ZipFile> {
  try {
    return await yauzl.openPromise(file, {
      lazyEntries: true,
      decodeStrings: true,
      // Keep raw entry names: do not let yauzl convert backslashes, strip leading slashes or rewrite "..".
      strictFileNames: true,
      validateEntrySizes: true,
      autoClose: false,
    })
  } catch (err) {
    throw new AppError(422, 'plugin.invalid_package', `archive is not a valid ZIP file: ${errorMessage(err)}`)
  }
}

function validateZipEntries(
  zip: yauzl.ZipFile,
  limits: ZipExtractLimits,
  label: string,
  destAbs: string,
  entries: yauzl.Entry[],
): ValidatedZipEntry[] {
  const fail = (message: string): never => {
    throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: ${message}`)
  }
  if (zip.entryCount > limits.maxFiles) fail(`archive contains more than ${limits.maxFiles} entries`)
  const validated: ValidatedZipEntry[] = []
  const seen = new Set<string>()
  let fileCount = 0
  let totalBytes = 0
  for (const entry of entries) {
    const raw = entry.fileName
    if (!raw || raw.includes('\0')) fail('invalid entry path')
    if (raw.includes('\\')) fail('backslashes are not allowed in entry paths')
    if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) fail('absolute entry paths are not allowed')
    let normalized = raw
    while (normalized.startsWith('./')) normalized = normalized.slice(2)
    const dirHint = normalized.endsWith('/')
    if (dirHint) normalized = normalized.replace(/\/+$/, '')
    if (normalized === '') fail('empty entry path')
    const segments = normalized.split('/')
    if (segments.some((s) => s === '' || s === '.' || s === '..')) {
      fail(`"${raw}" contains invalid or traversal path segments`)
    }
    if (Buffer.byteLength(normalized, 'utf8') > limits.maxPathBytes) {
      fail(`entry path "${normalized}" exceeds ${limits.maxPathBytes} bytes`)
    }
    for (const segment of segments) {
      if (RESERVED_WINDOWS_NAMES.test(segment)) fail(`entry "${normalized}" uses a reserved Windows name`)
    }
    const target = resolve(destAbs, normalized)
    if (target === destAbs || !target.startsWith(destAbs + sep)) fail(`entry "${normalized}" escapes the extraction directory`)
    if (entry.isEncrypted() || (entry.generalPurposeBitFlag & 0x1) !== 0) fail(`entry "${normalized}" is encrypted`)
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
      fail(`entry "${normalized}" uses an unsupported compression method`)
    }
    const platform = entry.versionMadeBy >>> 8
    const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
    const unixType = platform === 3 || platform === 19 ? unixMode & 0o170000 : 0
    if (unixType === 0o120000) fail(`entry "${normalized}" is a symbolic link; links are not allowed`)
    if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
      fail(`entry "${normalized}" has an unsupported special file type`)
    }
    const dosDir = platform !== 3 && platform !== 19 && (entry.externalFileAttributes & 0x10) !== 0
    const isDir = dirHint || unixType === 0o040000 || dosDir
    if (isDir && entry.uncompressedSize !== 0) fail(`directory entry "${normalized}" has non-zero size`)
    if (seen.has(target)) fail(`duplicate entry "${normalized}"`)
    seen.add(target)
    if (!isDir) {
      fileCount++
      if (fileCount > limits.maxFiles) fail(`archive contains more than ${limits.maxFiles} files`)
      const size = Number(entry.uncompressedSize)
      if (!Number.isFinite(size) || size < 0) fail(`entry "${normalized}" has an invalid size`)
      if (size > limits.maxFileBytes) fail(`file "${normalized}" exceeds ${limits.maxFileBytes} bytes`)
      totalBytes += size
      if (totalBytes > limits.maxTotalBytes) fail(`total uncompressed size exceeds ${limits.maxTotalBytes} bytes`)
    }
    validated.push({ entry, target, normalized, isDir })
    if (validated.length > limits.maxFiles) fail(`archive contains more than ${limits.maxFiles} entries`)
  }
  return validated
}

async function listZipEntries(file: string, limits: ZipExtractLimits, label: string): Promise<yauzl.Entry[]> {
  let zip: yauzl.ZipFile | null = null
  try {
    zip = await openZip(file)
    if (zip.entryCount > limits.maxFiles) {
      throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: archive contains more than ${limits.maxFiles} entries`)
    }
    const pump = zipEntryPump(zip)
    const entries: yauzl.Entry[] = []
    zip.readEntry()
    for (;;) {
      const entry = await pump.next()
      if (!entry) break
      entries.push(entry)
      if (entries.length > limits.maxFiles) {
        throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: archive contains more than ${limits.maxFiles} entries`)
      }
      zip.readEntry()
    }
    return entries
  } catch (err) {
    if (err instanceof AppError) throw err
    throw new AppError(422, 'plugin.invalid_package', `${label} could not be read as a ZIP archive: ${errorMessage(err)}`)
  } finally {
    try {
      zip?.close()
    } catch {
      /* ignore close errors */
    }
  }
}

/**
 * Safely extract a ZIP archive into `dest`:
 *  1. preflight pass over the central directory (entry count, names, types, duplicates, declared sizes);
 *  2. extraction pass re-validating every entry and enforcing actual decompressed byte limits.
 * Links, special files, encrypted entries, duplicates, traversal and oversized archives are rejected
 * with AppError 422 `plugin.invalid_package`; no archive error escapes as an uncaught exception.
 */
export async function safeExtractZip(file: string, dest: string, limits: ZipExtractLimits, label = 'archive'): Promise<string[]> {
  mkdirSync(dest, { recursive: true })
  const destAbs = resolve(dest)
  const preflightEntries = await listZipEntries(file, limits, label)
  const preflight = validateZipEntries({ entryCount: preflightEntries.length } as yauzl.ZipFile, limits, label, destAbs, preflightEntries)

  let zip: yauzl.ZipFile | null = null
  const files: string[] = []
  try {
    zip = await openZip(file)
    const pump = zipEntryPump(zip)
    zip.readEntry()
    let index = 0
    let actualTotal = 0
    for (;;) {
      const entry = await pump.next()
      if (!entry) break
      const expected = preflight[index++]
      if (!expected) throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: archive entries changed during extraction`)
      // Independent re-validation of the entry being extracted (defence in depth against pass divergence).
      const [checked] = validateZipEntries({ entryCount: 1 } as yauzl.ZipFile, limits, label, destAbs, [entry])
      if (!checked || checked.target !== expected.target || checked.isDir !== expected.isDir) {
        throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: inconsistent archive entries`)
      }
      if (checked.isDir) {
        mkdirSync(checked.target, { recursive: true })
      } else {
        mkdirSync(dirname(checked.target), { recursive: true })
        const stream = await zip.openReadStreamPromise(entry)
        let written = 0
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            written += chunk.length
            actualTotal += chunk.length
            if (written > entry.uncompressedSize || written > limits.maxFileBytes) {
              callback(new Error(`file "${checked.normalized}" exceeds its declared size or the ${limits.maxFileBytes} byte limit`))
              return
            }
            if (actualTotal > limits.maxTotalBytes) {
              callback(new Error(`total uncompressed size exceeds ${limits.maxTotalBytes} bytes`))
              return
            }
            callback(null, chunk)
          },
        })
        await pipeline(stream, counter, createWriteStream(checked.target, { flags: 'wx', mode: 0o644 }))
        if (written !== entry.uncompressedSize) {
          throw new Error(`file "${checked.normalized}" size does not match its central-directory entry`)
        }
        files.push(checked.normalized)
      }
      zip.readEntry()
    }
    if (index !== preflight.length) {
      throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: archive entries changed during extraction`)
    }
    return files
  } catch (err) {
    if (err instanceof AppError) throw err
    throw new AppError(422, 'plugin.invalid_package', `${label} could not be extracted safely: ${errorMessage(err)}`)
  } finally {
    try {
      zip?.close()
    } catch {
      /* ignore close errors */
    }
  }
}
