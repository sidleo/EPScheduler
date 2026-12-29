import { inflateRawSync } from 'node:zlib'

export interface ZipEntry {
  name: string
  data: Buffer
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!
    for (let j = 0; j < 8; j += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Strict minimal ZIP reader for test archives: verifies EOCD, central directory,
 * local headers, sizes, names and CRC32 instead of trusting local headers alone.
 */
export function readZipEntries(buf: Buffer): ZipEntry[] {
  let eocd = -1
  const minOffset = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (
      buf.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + buf.readUInt16LE(i + 20) === buf.length
    ) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP end of central directory not found')

  const count = buf.readUInt16LE(eocd + 10)
  const total = buf.readUInt16LE(eocd + 8)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count !== total) throw new Error('ZIP central directory entry count mismatch')
  if (cdOffset + cdSize > eocd) throw new Error('ZIP central directory exceeds archive bounds')

  const entries: ZipEntry[] = []
  const names = new Set<string>()
  let offset = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > eocd || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`ZIP central directory entry ${i} is malformed`)
    }
    const method = buf.readUInt16LE(offset + 10)
    const expectedCrc = buf.readUInt32LE(offset + 16)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const recordEnd = offset + 46 + nameLen + extraLen + commentLen
    if (recordEnd > eocd) throw new Error('ZIP central directory entry overflows')
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    if (names.has(name)) throw new Error(`ZIP contains duplicate entry ${name}`)
    names.add(name)
    offset = recordEnd

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP local header for ${name} is malformed`)
    }
    const localMethod = buf.readUInt16LE(localOffset + 8)
    const localCrc = buf.readUInt32LE(localOffset + 14)
    const localCompressedSize = buf.readUInt32LE(localOffset + 18)
    const localUncompressedSize = buf.readUInt32LE(localOffset + 22)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const localName = buf
      .subarray(localOffset + 30, localOffset + 30 + localNameLen)
      .toString('utf8')
    if (
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize ||
      localName !== name
    ) {
      throw new Error(`ZIP local header does not match central directory for ${name}`)
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) throw new Error(`ZIP entry ${name} exceeds archive bounds`)
    const compressed = buf.subarray(dataStart, dataEnd)
    const data =
      method === 8
        ? inflateRawSync(compressed)
        : method === 0
          ? Buffer.from(compressed)
          : (() => {
              throw new Error(`Unsupported ZIP compression method ${method}`)
            })()
    if (data.length !== uncompressedSize) throw new Error(`ZIP entry ${name} has wrong uncompressed size`)
    if (crc32(data) !== expectedCrc) throw new Error(`ZIP entry ${name} failed CRC32`)
    entries.push({ name, data })
  }
  if (offset !== cdOffset + cdSize) throw new Error('ZIP central directory size mismatch')
  return entries
}
