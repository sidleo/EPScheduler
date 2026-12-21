/**
 * Minimal ustar writer/reader used by the plugin tarball tooling. It is
 * intentionally dependency-free and defensive: every size, checksum and
 * payload boundary is validated before data is exposed.
 */

export type TarWriteType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'fifo' | 'pax' | 'gnu-longname' | 'gnu-longlink'
export type TarEntryType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'fifo' | 'character' | 'block' | 'other'

export interface TarWriteEntry {
  path: string
  type?: TarWriteType
  data?: Uint8Array | string
  linkname?: string
  mode?: number
  mtime?: number
  uid?: number
  gid?: number
}

export interface TarEntry {
  path: string
  type: TarEntryType
  linkname: string
  size: number
  mode: number
  mtime: number
  data: Buffer
}

export const TAR_BLOCK_SIZE = 512
/** 1985-10-26T08:15:00Z, the fixed timestamp npm uses for reproducible tarballs. */
export const DEFAULT_TAR_MTIME = 499162500

const TYPE_FLAGS: Record<TarWriteType, string> = {
  file: '0',
  directory: '5',
  symlink: '2',
  hardlink: '1',
  fifo: '6',
  pax: 'x',
  'gnu-longname': 'L',
  'gnu-longlink': 'K',
}

function readTypeFlag(flag: string): TarEntryType {
  switch (flag) {
    case '0':
    case '\0':
    case '7':
      return 'file'
    case '5':
      return 'directory'
    case '2':
      return 'symlink'
    case '1':
      return 'hardlink'
    case '6':
      return 'fifo'
    case '3':
      return 'character'
    case '4':
      return 'block'
    default:
      return 'other'
  }
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Tar field value must be a non-negative integer: ${value}`)
  }
  const octal = value.toString(8)
  if (octal.length > length - 1) {
    throw new Error(`Tar field overflow: ${value} does not fit in ${length} bytes`)
  }
  buffer.write(octal.padStart(length - 1, '0'), offset, length - 1, 'ascii')
  buffer[offset + length - 1] = 0
}

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) {
    throw new Error(`Tar field overflow: "${value}" does not fit in ${length} bytes`)
  }
  bytes.copy(buffer, offset)
}

function splitPath(path: string): { name: string; prefix: string } {
  const bytes = Buffer.byteLength(path, 'utf8')
  if (bytes <= 100) return { name: path, prefix: '' }
  for (let index = path.length - 1; index > 0; index -= 1) {
    if (path[index] !== '/') continue
    const prefix = path.slice(0, index)
    const name = path.slice(index + 1)
    if (name.length === 0) continue
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix }
    }
  }
  throw new Error(`Tar path is too long to encode in ustar: ${path}`)
}

function createHeader(entry: {
  path: string
  type: TarWriteType
  size: number
  linkname: string
  mode: number
  mtime: number
  uid: number
  gid: number
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE)
  const { name, prefix } = splitPath(entry.path)
  writeString(header, 0, 100, name)
  writeOctal(header, 100, 8, entry.mode)
  writeOctal(header, 108, 8, entry.uid)
  writeOctal(header, 116, 8, entry.gid)
  writeOctal(header, 124, 12, entry.size)
  writeOctal(header, 136, 12, entry.mtime)
  header.fill(0x20, 148, 156)
  header[156] = TYPE_FLAGS[entry.type].charCodeAt(0)
  writeString(header, 157, 100, entry.linkname)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  writeString(header, 345, 155, prefix)
  let checksum = 0
  for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) checksum += header[index]
  const digits = checksum.toString(8).padStart(6, '0')
  header.write(digits, 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20
  return header
}

function paddingFor(size: number): number {
  return (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE
}

/** Build an uncompressed tar archive. */
export function createTar(entries: TarWriteEntry[], options: { mtime?: number } = {}): Buffer {
  const chunks: Buffer[] = []
  const baseMtime = options.mtime ?? DEFAULT_TAR_MTIME
  for (const entry of entries) {
    const type = entry.type ?? 'file'
    const data =
      entry.data === undefined
        ? Buffer.alloc(0)
        : typeof entry.data === 'string'
          ? Buffer.from(entry.data, 'utf8')
          : Buffer.from(entry.data)
    const isDirectory = type === 'directory'
    const path = isDirectory && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path
    const hasPayload = type === 'file' || type === 'pax' || type === 'gnu-longname' || type === 'gnu-longlink'
    const payload = hasPayload ? data : Buffer.alloc(0)
    const mode = entry.mode ?? (isDirectory || type === 'symlink' ? 0o755 : 0o644)
    const header = createHeader({
      path,
      type,
      size: payload.length,
      linkname: entry.linkname ?? '',
      mode,
      mtime: entry.mtime ?? baseMtime,
      uid: entry.uid ?? 0,
      gid: entry.gid ?? 0,
    })
    chunks.push(header)
    if (payload.length > 0) {
      chunks.push(payload)
      const padding = paddingFor(payload.length)
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2))
  return Buffer.concat(chunks)
}

function readOctal(header: Buffer, offset: number, length: number): number {
  const raw = header.subarray(offset, offset + length)
  let text = ''
  for (const byte of raw) {
    if (byte === 0 || byte === 0x20) break
    text += String.fromCharCode(byte)
  }
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`Invalid octal field in tar header: ${JSON.stringify(text)}`)
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value)) throw new Error('Tar numeric field out of range')
  return value
}

function readString(header: Buffer, offset: number, length: number): string {
  const slice = header.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) throw new Error('Malformed pax header record: missing length separator')
    const lengthText = data.subarray(offset, space).toString('ascii')
    if (!/^\d+$/.test(lengthText)) throw new Error('Malformed pax header record: invalid length')
    const length = Number.parseInt(lengthText, 10)
    if (length <= space - offset + 1 || offset + length > data.length) {
      throw new Error('Malformed pax header record: invalid record length')
    }
    const record = data.subarray(space + 1, offset + length)
    if (record[record.length - 1] !== 0x0a) throw new Error('Malformed pax header record: missing newline')
    const text = record.subarray(0, record.length - 1).toString('utf8')
    const equals = text.indexOf('=')
    if (equals === -1) throw new Error('Malformed pax header record: missing "="')
    records[text.slice(0, equals)] = text.slice(equals + 1)
    offset += length
  }
  return records
}

/** Parse an uncompressed tar archive. Throws on truncated or corrupt data. */
export function parseTar(data: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  let pendingPath: string | undefined
  let pendingLinkpath: string | undefined
  let pendingSize: number | undefined

  while (offset + TAR_BLOCK_SIZE <= data.length) {
    const header = data.subarray(offset, offset + TAR_BLOCK_SIZE)
    let allZero = true
    for (const byte of header) {
      if (byte !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break
    offset += TAR_BLOCK_SIZE

    const expectedChecksum = readOctal(header, 148, 8)
    let checksum = 0
    for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) {
      checksum += index >= 148 && index < 156 ? 0x20 : header[index]
    }
    if (checksum !== expectedChecksum) {
      throw new Error(`Corrupt tar header: checksum mismatch (${checksum} != ${expectedChecksum})`)
    }

    const flag = String.fromCharCode(header[156])
    const headerSize = readOctal(header, 124, 12)
    const name = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const linkname = readString(header, 157, 100)
    const mode = readOctal(header, 100, 8)
    const mtime = readOctal(header, 136, 12)

    const isExtension = flag === 'x' || flag === 'g' || flag === 'L' || flag === 'K'
    const effectiveSize = !isExtension && pendingSize !== undefined ? pendingSize : headerSize
    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0) throw new Error('Invalid tar entry size')
    const paddedSize = effectiveSize + paddingFor(effectiveSize)
    if (offset + paddedSize > data.length) throw new Error('Truncated tar archive: entry data is incomplete')
    const payload = Buffer.from(data.subarray(offset, offset + effectiveSize))
    offset += paddedSize

    if (flag === 'x') {
      const records = parsePaxRecords(payload)
      if (records.path !== undefined) pendingPath = records.path
      if (records.linkpath !== undefined) pendingLinkpath = records.linkpath
      if (records.size !== undefined) {
        if (!/^\d+$/.test(records.size)) throw new Error('Invalid pax size override')
        pendingSize = Number.parseInt(records.size, 10)
        if (!Number.isSafeInteger(pendingSize)) throw new Error('Pax size override out of range')
      }
      continue
    }
    if (flag === 'g') continue
    if (flag === 'L') {
      pendingPath = payload.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (flag === 'K') {
      pendingLinkpath = payload.toString('utf8').replace(/\0+$/, '')
      continue
    }

    const rawPath = pendingPath ?? (prefix ? `${prefix}/${name}` : name)
    const rawLinkname = pendingLinkpath ?? linkname
    pendingPath = undefined
    pendingLinkpath = undefined
    pendingSize = undefined
    entries.push({
      path: rawPath,
      type: readTypeFlag(flag),
      linkname: rawLinkname,
      size: payload.length,
      mode,
      mtime,
      data: payload,
    })
  }
  return entries
}
