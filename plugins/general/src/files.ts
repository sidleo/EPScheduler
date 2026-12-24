import { appendFile, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import { isJobAssetRef, JobAssetError, parseJobAssetRef } from '@epscheduler/sdk'
import type { AssetsService, DryRunResult, Issue, NodeDefinition, NodeExecutionContext } from '@epscheduler/sdk'
import { CATEGORY, NODE_VERSION, PLUGIN_META } from './meta.js'
import { errorMessage, isPlainObject, isSafeAssetRelativePath, isSafeResourcePath, rejectJobAssetWrite, resolveConfiguredDirectory } from './util.js'

type FileFormat = 'text' | 'json' | 'csv' | 'jsonl'

function assetScope(ctx: Pick<NodeExecutionContext<any>, 'userAssets' | 'assets'>): AssetsService {
  const assets = (ctx.userAssets ?? ctx.assets) as AssetsService | undefined
  if (!assets || typeof assets.root !== 'string' || assets.root.trim() === '' || typeof assets.resolve !== 'function') {
    throw new Error('当前运行上下文缺少可用的个人资源目录（asset_owner_unavailable）')
  }
  return assets
}

async function checkedRoot(assets: AssetsService): Promise<string> {
  return await realpath(assets.root)
}

function inside(root: string, absolute: string): boolean {
  return absolute === root || absolute.startsWith(`${root}${sep}`)
}

async function readFileChecked(assets: AssetsService, relPath: string, maxBytes: number): Promise<{ absolute: string; buffer: Buffer }> {
  if (!isSafeAssetRelativePath(relPath)) throw new Error(`path 必须是个人资源目录下的安全相对路径: ${String(relPath)}`)
  const root = await checkedRoot(assets)
  let real: string
  try {
    real = await realpath(join(root, relPath))
  } catch (error) {
    throw new Error(`文件不存在或不可访问: ${relPath} (${errorMessage(error)})`)
  }
  if (!inside(root, real)) throw new Error(`path 不能指向个人资源目录之外: ${relPath}`)
  const info = await stat(real)
  if (!info.isFile()) throw new Error(`path 不是普通文件: ${relPath}`)
  if (info.size > maxBytes) throw new Error(`文件过大: ${relPath} 大小 ${info.size} 字节，超过 max_bytes ${maxBytes}`)
  return { absolute: real, buffer: await readFile(real) }
}

async function readConfiguredFile(
  ctx: Pick<NodeExecutionContext<any>, 'userAssets' | 'assets' | 'jobAssets' | 'jobCode'>,
  relPath: string,
  maxBytes: number,
): Promise<{ absolute: string; buffer: Buffer }> {
  if (!isJobAssetRef(relPath)) return readFileChecked(assetScope(ctx), relPath, maxBytes)
  const rel = parseJobAssetRef(relPath)
  if (!ctx.jobAssets) throw new JobAssetError('job_asset_unavailable', `job:// resource requested but no job resource scope is available for this run`)
  const absolute = ctx.jobAssets.resolve(rel)
  try {
    const info = await stat(absolute)
    if (!info.isFile()) throw new JobAssetError('job_asset_not_found', `job asset "${rel}" is not a regular file`)
    if (info.size > maxBytes) throw new Error(`文件过大: ${relPath} 大小 ${info.size} 字节，超过 max_bytes ${maxBytes}`)
    return { absolute, buffer: await readFile(absolute) }
  } catch (error) {
    if (error instanceof JobAssetError) throw error
    throw new JobAssetError('job_asset_not_found', `job asset "${rel}" was not found`)
  }
}

function decodeUtf8Strict(buffer: Buffer, relPath: string): string {
  if (buffer.includes(0)) throw new Error(`文件包含 NUL 字节，疑似二进制文件，无法按 UTF-8 文本读取: ${relPath}`)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch {
    throw new Error(`文件不是合法的 UTF-8 文本（包含无效字节）: ${relPath}`)
  }
}

interface PreparedWrite {
  format: FileFormat
  append: boolean
  text: string
  columns?: string[]
  rows?: Array<Record<string, unknown>>
  delimiter?: string
}

function validateCsvDelimiter(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 1) throw new Error('csv_delimiter 必须是单个字符')
  if (value === '"' || value === '\r' || value === '\n' || value === '\0') throw new Error('csv_delimiter 不能是引号、换行或 NUL')
  return value
}

function isValidCsvDelimiter(value: unknown): boolean {
  return typeof value === 'string' && value.length === 1 && value !== '"' && value !== '\r' && value !== '\n' && value !== '\0'
}

async function prepareParentDirectory(root: string, relPath: string): Promise<{ parent: string; name: string }> {
  const segments = relPath.split('/').slice(0, -1)
  let current = root
  for (const segment of segments) {
    if (segment === '') continue
    const next = join(current, segment)
    let info
    try {
      info = await lstat(next)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        await mkdir(next)
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
      }
      info = await lstat(next)
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`path 的父目录必须是个人资源目录内的普通目录（不允许符号链接或文件）: ${relPath}`)
    }
    current = next
  }
  const name = relPath.split('/').pop()
  if (name === undefined || name === '') throw new Error('path 缺少文件名')
  return { parent: current, name }
}

function buildCsvAppendChunk(prepared: PreparedWrite, existingText: string): string {
  if (prepared.format !== 'csv' || prepared.columns === undefined || prepared.rows === undefined || prepared.delimiter === undefined) {
    throw new Error('CSV 追加写入缺少列信息')
  }
  if (existingText.trim() === '') return prepared.text
  const table = csvTable(existingText, prepared.delimiter)
  const columns = prepared.columns
  if (table.columns.length !== columns.length || table.columns.some((column, index) => column !== columns[index])) {
    throw new Error(`CSV 追加写入的列与已有表头不一致（已有: ${table.columns.join(prepared.delimiter)}；本次: ${columns.join(prepared.delimiter)}）`)
  }
  if (prepared.rows.length === 0) return ''
  const rowsText = rowsToCsv(prepared.rows, columns, prepared.delimiter, false)
  return `${existingText.endsWith('\n') ? '' : '\n'}${rowsText}`
}

function buildJsonlAppendChunk(prepared: PreparedWrite, existingText: string): string {
  if (prepared.format !== 'jsonl' || prepared.rows === undefined) throw new Error('JSONL 追加写入缺少行信息')
  if (existingText.trim() === '') return prepared.text
  const lines = existingText.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!
    if (index === 0 && line.startsWith('\uFEFF')) line = line.slice(1)
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (error) {
      throw new Error(`已有 JSONL 第 ${index + 1} 行不是合法 JSON: ${errorMessage(error)}`)
    }
    if (!isPlainObject(value)) throw new Error(`已有 JSONL 第 ${index + 1} 行必须是 JSON 对象`)
  }
  if (prepared.text === '') return ''
  return `${existingText.endsWith('\n') ? '' : '\n'}${prepared.text}`
}

async function writeFileChecked(assets: AssetsService, relPath: string, prepared: PreparedWrite, overwrite: boolean): Promise<{ path: string; bytesWritten: number }> {
  rejectJobAssetWrite(relPath)
  if (!isSafeAssetRelativePath(relPath)) throw new Error(`path 必须是个人资源目录下的安全相对路径: ${String(relPath)}`)
  const root = await checkedRoot(assets)
  const { parent, name } = await prepareParentDirectory(root, relPath)
  const parentReal = await realpath(parent)
  if (!inside(root, parentReal)) throw new Error(`path 的父目录不能在个人资源目录之外: ${relPath}`)
  const target = join(parentReal, name)
  let exists = false
  let existingText = ''
  try {
    const info = await lstat(target)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`目标不是普通文件（不允许覆盖符号链接/目录）: ${relPath}`)
    exists = true
    if (prepared.append && (prepared.format === 'csv' || prepared.format === 'jsonl')) existingText = await readFile(target, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (exists && !prepared.append && !overwrite) throw new Error(`文件已存在且 overwrite=false: ${relPath}`)
  if (prepared.append) {
    let chunk = prepared.text
    if (prepared.format === 'csv') chunk = buildCsvAppendChunk(prepared, existingText)
    else if (prepared.format === 'jsonl') chunk = buildJsonlAppendChunk(prepared, existingText)
    await appendFile(target, chunk, { encoding: 'utf8', flag: 'a' })
    return { path: join(parentReal, name), bytesWritten: Buffer.byteLength(chunk) }
  }
  const temp = join(parentReal, `.${name}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  try {
    await writeFile(temp, prepared.text, { encoding: 'utf8', flag: 'wx' })
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
  return { path: join(parentReal, name), bytesWritten: Buffer.byteLength(prepared.text) }
}

export function parseCsv(text: string, delimiter = ','): string[][] {
  validateCsvDelimiter(delimiter)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let rowQuoted = false
  let fieldStarted = false
  const pushRow = (): void => {
    if (!(row.length === 0 && !rowQuoted && field.trim() === '')) {
      row.push(field)
      rows.push(row)
    }
    row = []
    field = ''
    rowQuoted = false
    fieldStarted = false
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1 } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') {
      if (fieldStarted) throw new Error('CSV 格式错误：未引号字段中出现引号（引号只能出现在字段开头并成对闭合）')
      quoted = true
      rowQuoted = true
      fieldStarted = true
      continue
    }
    if (ch === delimiter) { row.push(field); field = ''; fieldStarted = false; continue }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      pushRow()
      continue
    }
    field += ch
    fieldStarted = true
  }
  if (quoted) throw new Error('CSV 引号未闭合')
  if (field !== '' || row.length > 0 || rowQuoted) { row.push(field); rows.push(row) }
  return rows
}

export function rowsToCsv(rows: Array<Record<string, unknown>>, columns: string[], delimiter = ',', includeHeader = true): string {
  const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
    return /["\r\n]/.test(text) || text.includes(delimiter) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [
    ...(includeHeader ? [columns.map(cell).join(delimiter)] : []),
    ...rows.map((row) => columns.map((col) => cell(row[col])).join(delimiter)),
  ]
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

export function rowColumns(rows: Array<Record<string, unknown>>): string[] {
  const columns: string[] = []
  const seen = new Set<string>()
  for (const row of rows) for (const key of Object.keys(row)) if (!seen.has(key)) { seen.add(key); columns.push(key) }
  return columns
}

function csvTable(text: string, delimiter: string): { rows: Array<Record<string, string>>; columns: string[] } {
  const matrix = parseCsv(text, delimiter)
  if (matrix.length === 0) return { rows: [], columns: [] }
  const columns = (matrix[0] ?? []).map((cell) => cell.trim())
  if (columns.length === 0 || columns.some((c) => c === '')) throw new Error('CSV 首行必须是非空表头，且列名不能为空')
  if (new Set(columns).size !== columns.length) throw new Error('CSV 首行表头列名不能重复')
  const rows = matrix.slice(1).map((cells, index) => {
    if (cells.slice(columns.length).some((cell) => cell !== '')) throw new Error(`CSV 第 ${index + 2} 行列数超过表头`)
    const item: Record<string, string> = {}
    columns.forEach((col, i) => { item[col] = cells[i] ?? '' })
    return item
  })
  return { rows, columns }
}

const FILE_LIST_CONFIG = {
  type: 'object', additionalProperties: false, title: '列出文件配置',
  properties: {
    dir: { type: 'string', default: '', title: '目录', description: '个人资源目录下的相对子目录；空字符串表示根目录', 'x-help': '个人资源目录内的相对子目录，留空表示根目录。' },
    recursive: { type: 'boolean', default: false, title: '递归', description: '是否递归列出子目录', 'x-help': '开启后递归列出所有子目录。' },
    max_entries: { type: 'integer', minimum: 1, maximum: 10000, default: 1000, title: '最多条目数', description: '最多返回的条目数（1–10000，默认 1000）', 'x-help': '最多返回的条目数，默认 1000。' },
  },
}

const FILE_READ_CONFIG = {
  type: 'object', additionalProperties: false, title: '读取文件配置', required: ['path'],
  properties: {
    path: { type: 'string', minLength: 1, title: '文件路径', description: '个人资源目录下的相对文件路径（禁止绝对路径、..、反斜杠）', 'x-help': '个人资源目录下的相对路径，如 reports/data.json。', placeholder: 'reports/data.json' },
    format: { type: 'string', enum: ['text', 'json', 'csv', 'jsonl'], default: 'text', title: '格式', description: 'text 返回 content（严格 UTF-8，拒绝 NUL 与无效字节）；json 返回解析后的 json；csv 返回 rows/columns/rowcount（拒绝未引号字段引号）；jsonl 每行一个对象返回 rows/rowcount', 'x-help': 'text / json / csv / jsonl；csv/jsonl 输出标准 rows。' },
    csv_delimiter: { type: 'string', default: ',', title: 'CSV 分隔符', description: 'format=csv 时的单字符分隔符，默认逗号', 'x-help': 'CSV 分隔符；默认逗号。' },
    max_bytes: { type: 'integer', minimum: 1, maximum: 50000000, default: 5000000, title: '最大字节数', description: '读取文件大小上限（字节，默认 5,000,000，最大 50,000,000）', 'x-help': '读取大小上限，默认 5MB，最大 50MB。' },
  },
}

const FILE_WRITE_CONFIG = {
  type: 'object', additionalProperties: false, title: '写入文件配置', required: ['path', 'content'],
  properties: {
    path: { type: 'string', minLength: 1, title: '文件路径', description: '个人资源目录下的相对文件路径（禁止绝对路径、..、反斜杠）', 'x-help': '个人资源目录下的相对路径，如 reports/out.json。', placeholder: 'reports/out.json' },
    content: { type: ['string', 'object', 'array'], format: 'textarea', title: '写入内容', description: 'text 需字符串；json 可为对象/数组/JSON 字符串；csv 为对象数组（或二维数组 + columns）；jsonl 为对象数组', 'x-help': '写入内容；json/csv/jsonl 接收对象或数组（可用 ${...} 模板）。' },
    format: { type: 'string', enum: ['text', 'json', 'csv', 'jsonl'], default: 'text', title: '格式', description: 'text 原样写入；json 美化 JSON；csv 按表头写对象数组，或二维数组配合 columns；jsonl 每行一个对象', 'x-help': 'text / json / csv / jsonl；默认 text。' },
    columns: { type: 'array', items: { type: 'string' }, default: [], title: 'CSV 列顺序', description: 'format=csv 时的列顺序；为空时按对象键首次出现顺序', 'x-help': 'CSV 列顺序；留空按对象键顺序。' },
    csv_delimiter: { type: 'string', default: ',', title: 'CSV 分隔符', description: 'format=csv 时的单字符分隔符，默认逗号', 'x-help': 'CSV 分隔符；默认逗号。' },
    append: { type: 'boolean', default: false, title: '追加写入', description: 'true 追加到文件末尾（json 格式不支持追加）；false 覆盖写', 'x-help': 'true 追加到末尾，false 覆盖；JSON 不支持追加。' },
    overwrite: { type: 'boolean', default: true, title: '允许覆盖', description: 'append=false 且 overwrite=false 时，目标文件已存在会报错', 'x-help': '覆盖写时是否允许覆盖已存在文件；默认允许。' },
  },
}

function rowsLikeList(value: unknown, label: string): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error(`${label} 需要是对象数组（请用模板引用上游结果集，例如 \${query.data.rows}）`)
  return value.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`${label}[${index}] 不是对象`)
    return item
  })
}

export const fileListNode: NodeDefinition<any, any> = {
  code: 'general.file_list', category: CATEGORY, displayName: '列出文件', description: '列出当前用户个人资源目录下的文件与子目录，输出 files 与 count；只读，不读取文件内容',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: false,
  outputs: ['files', 'count'], configSchema: FILE_LIST_CONFIG,
  docs: ['## 列出文件（general.file_list）', '', '- 路径限定在当前执行用户的个人资源目录内（`ctx.userAssets` 优先，不使用共享根目录）；不跟随符号链接。', '- 输出 `{ files: [{ path, name, type: "file" | "dir", size, mtime }], count }`，按路径排序；目录的 `size` 为 0。', '- `dir` 默认空字符串表示根目录；`recursive` 默认 false；`max_entries` 默认 1000，超过后截断并记录日志。', '- 纯读取节点（`sideEffects: false`）：测试通道同样执行读取。', '- 路径必须是安全相对路径，不能包含绝对路径、`..`、空段或反斜杠。'].join('\n'),
  validate(config: any) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-file-list-config', message, nodeKey: 'general.file_list', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    if (config.dir !== undefined && typeof config.dir !== 'string') push('dir 必须是字符串', 'dir')
    if (typeof config.dir === 'string' && config.dir.trim() !== '' && !isSafeResourcePath(config.dir.trim())) push('dir 必须是个人或 job:// 资源目录下的安全相对路径', 'dir')
    if (config.recursive !== undefined && typeof config.recursive !== 'boolean') push('recursive 必须是布尔值', 'recursive')
    if (config.max_entries !== undefined && (!Number.isInteger(config.max_entries) || config.max_entries < 1 || config.max_entries > 10000)) push('max_entries 必须是 1–10000 的整数', 'max_entries')
    return issues
  },
  async execute(input, ctx) {
    const config = input.config ?? {}
    if (config.dir !== undefined && typeof config.dir !== 'string') throw new Error('dir 必须是字符串')
    if (config.recursive !== undefined && typeof config.recursive !== 'boolean') throw new Error('recursive 必须是布尔值')
    if (config.max_entries !== undefined && (!Number.isInteger(config.max_entries) || config.max_entries < 1 || config.max_entries > 10000)) {
      throw new Error('max_entries 必须是 1–10000 的整数')
    }
    const dir = typeof config.dir === 'string' ? config.dir.trim() : ''
    const recursive = config.recursive === true
    const maxEntries = typeof config.max_entries === 'number' ? config.max_entries : 1000
    const jobDir = isJobAssetRef(dir)
    let root: string
    let dirReal: string
    let displayDir: string
    let prefixPath: string
    if (jobDir) {
      const target = resolveConfiguredDirectory(ctx, dir, false)
      root = await realpath(target.root)
      // Resolve the root too (macOS /var -> /private/var) so the containment check compares real paths.
      dirReal = await realpath(target.dir)
      displayDir = `job://${parseJobAssetRef(dir)}`
      prefixPath = parseJobAssetRef(dir)
    } else {
      if (dir !== '' && !isSafeAssetRelativePath(dir)) throw new Error('dir 必须是个人资源目录下的安全相对路径')
      const assets = assetScope(ctx)
      root = await checkedRoot(assets)
      displayDir = dir || '(根目录)'
      prefixPath = dir
      try { dirReal = await realpath(dir === '' ? root : join(root, dir)) } catch (error) { throw new Error(`目录不存在或不可访问: ${displayDir} (${errorMessage(error)})`) }
      if (!inside(root, dirReal)) throw new Error(`dir 不能指向个人资源目录之外: ${config.dir}`)
    }
    const info = await stat(dirReal)
    if (!info.isDirectory()) throw new Error(`dir 不是目录: ${config.dir}`)
    if (!inside(root, dirReal)) throw new Error(`dir 不能指向资源目录之外: ${config.dir}`)
    const files: Array<Record<string, unknown>> = []
    let truncated = false
    const walk = async (absolute: string, prefix: string): Promise<void> => {
      const entries = await readdir(absolute, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (files.length >= maxEntries) {
          truncated = true
          return
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = join(absolute, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          files.push({ path: rel, name: entry.name, type: 'dir', size: 0, mtime: (await stat(full)).mtime.toISOString() })
          if (recursive) await walk(full, rel)
        } else if (entry.isFile()) {
          const s = await stat(full)
          files.push({ path: rel, name: entry.name, type: 'file', size: s.size, mtime: s.mtime.toISOString() })
        }
      }
    }
    await walk(dirReal, jobDir ? prefixPath : dir === '' ? '' : relative(root, dirReal).split(sep).join('/'))
    files.sort((a, b) => String(a.path).localeCompare(String(b.path)))
    if (files.length > maxEntries) files.length = maxEntries
    ctx.logger.info(`列出${jobDir ? '作业' : '个人'}资源目录 ${displayDir}：${files.length} 个条目${truncated ? '（已达到 max_entries 上限，结果已截断）' : ''}`)
    return { files, count: files.length }
  },
}

export const fileReadNode: NodeDefinition<any, any> = {
  code: 'general.file_read', category: CATEGORY, displayName: '读取文件', description: '读取当前用户个人资源目录中的文本/JSON/CSV/JSONL 文件，输出 content/json/rows 等；只读，不执行文件内容',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: false,
  outputsFromConfig(config: any) {
    const format = config?.format ?? 'text'
    if (format === 'csv') return ['rows', 'columns', 'rowcount', 'size', 'path']
    if (format === 'jsonl') return ['rows', 'rowcount', 'size', 'path']
    if (format === 'json') return ['json', 'size', 'path']
    return ['content', 'size', 'path']
  },
  configSchema: FILE_READ_CONFIG,
  docs: ['## 读取文件（general.file_read）', '', '- 路径限定在当前执行用户的个人资源目录内（`ctx.userAssets` 优先）；读取前校验真实路径仍在根目录内，不跟随指向目录外的符号链接。', '- 文本按严格 UTF-8 解码：包含 NUL 字节的疑似二进制文件、或含无效 UTF-8 字节的文件都会直接报错并指出路径，不会静默替换为乱码。', '- `format=text`：输出 `{ content, size, path }`；`json`：输出 `{ json, size, path }`（需合法 JSON，UTF-8 BOM 会忽略）；`csv`：首行为表头，输出 `{ rows: 对象数组, columns, rowcount, size, path }`；`jsonl`：每个非空行一个 JSON 对象，输出 `{ rows, rowcount, size, path }`。', '- `format=csv` 的表头不能为空或重复，未引号字段中出现引号会报错；`jsonl` 每行必须是对象；解析失败的错误信息指出原始物理行号。', '- `max_bytes` 默认 5,000,000，超出前拒绝读取；`csv_delimiter` 必须是单个字符，不能是引号、换行或 NUL。', '- 纯读取节点（`sideEffects: false`）：测试通道同样执行读取。'].join('\n'),
  validate(config: any) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-file-read-config', message, nodeKey: 'general.file_read', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    if (!isSafeResourcePath(config.path)) push('path 必须是个人或 job:// 资源目录下的安全相对路径', 'path')
    if (!['text', 'json', 'csv', 'jsonl'].includes(config.format ?? 'text')) push('format 只支持 text、json、csv、jsonl', 'format')
    if (!isValidCsvDelimiter(config.csv_delimiter ?? ',')) push('csv_delimiter 必须是单个字符且不能是引号、换行或 NUL', 'csv_delimiter')
    if (config.max_bytes !== undefined && (!Number.isInteger(config.max_bytes) || config.max_bytes < 1 || config.max_bytes > 50000000)) push('max_bytes 必须是 1–50000000 的整数', 'max_bytes')
    return issues
  },
  async execute(input, ctx) {
    const config = input.config ?? {}
    const format = (config.format ?? 'text') as FileFormat
    if (!['text', 'json', 'csv', 'jsonl'].includes(format)) throw new Error(`不支持的文件格式: ${String(format)}`)
    const delimiter = validateCsvDelimiter(config.csv_delimiter ?? ',')
    if (config.max_bytes !== undefined && (!Number.isInteger(config.max_bytes) || config.max_bytes < 1 || config.max_bytes > 50000000)) {
      throw new Error('max_bytes 必须是 1–50000000 的整数')
    }
    const maxBytes = typeof config.max_bytes === 'number' ? config.max_bytes : 5_000_000
    const { buffer } = await readConfiguredFile(ctx, config.path, maxBytes)
    const rawText = decodeUtf8Strict(buffer, config.path)
    const text = rawText.replace(/^\uFEFF/, '')
    const size = buffer.length
    const base = { path: config.path, size }
    if (format === 'text') { ctx.logger.info(`读取文件 ${config.path}：${size} 字节`); return { ...base, content: rawText } }
    if (format === 'json') {
      let json: unknown
      try { json = JSON.parse(text) } catch (error) { throw new Error(`JSON 解析失败: ${errorMessage(error)}`) }
      ctx.logger.info(`读取 JSON 文件 ${config.path}：${size} 字节`)
      return { ...base, json }
    }
    if (format === 'csv') {
      const table = csvTable(text, delimiter)
      ctx.logger.info(`读取 CSV 文件 ${config.path}：${table.rows.length} 行`)
      return { ...base, ...table, rowcount: table.rows.length }
    }
    if (format === 'jsonl') {
      const rows: Array<Record<string, unknown>> = []
      const lines = text.split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!
        if (line.trim() === '') continue
        let value: unknown
        try { value = JSON.parse(line) } catch (error) { throw new Error(`JSONL 第 ${index + 1} 行解析失败: ${errorMessage(error)}`) }
        if (!isPlainObject(value)) throw new Error(`JSONL 第 ${index + 1} 行必须是 JSON 对象`)
        rows.push(value)
      }
      ctx.logger.info(`读取 JSONL 文件 ${config.path}：${rows.length} 行`)
      return { ...base, rows, rowcount: rows.length }
    }
    throw new Error(`不支持的文件格式: ${String(format)}`)
  },
}

export const fileWriteNode: NodeDefinition<any, any> = {
  code: 'general.file_write', category: CATEGORY, displayName: '写入文件', description: '把文本/JSON/CSV/JSONL 写入当前用户个人资源目录中的文件，支持覆盖、追加与原子替换；默认不覆盖限制可配',
  version: NODE_VERSION, plugin: PLUGIN_META, sideEffects: true,
  outputs: ['path', 'bytes_written', 'format', 'appended'], configSchema: FILE_WRITE_CONFIG,
  docs: ['## 写入文件（general.file_write）', '', '- 路径限定在当前执行用户的个人资源目录内（`ctx.userAssets` 优先）；父目录不存在时逐级创建，创建前拒绝任何符号链接父目录/文件父路径；不允许覆盖符号链接/目录。', '- `format=text`：`content` 需为字符串；`json`：对象/数组/JSON 字符串美化写入；`csv`：`content` 为对象数组（或二维数组 + `columns`）；`jsonl`：`content` 为对象数组；`csv_delimiter` 必须是单个字符且不能是引号、换行或 NUL；`columns` 不能重复。', '- `append=true` 追加写入：`format=json` 不允许追加；CSV 追加不重复写表头，并校验已有表头与本次列完全一致；JSONL 追加会校验已有内容为对象行并在缺少换行时补齐；`overwrite=false` 且目标文件已存在时报错（默认 overwrite=true）。', '- 覆盖写采用同目录临时文件 + rename 原子替换，失败时 unlink 清理临时文件；输出 `{ path, bytes_written, format, appended }`（path 为安全的相对路径，bytes_written 为本次实际写入字节数）。', '- `sideEffects=true`：测试通道只校验配置、格式、列与内容并返回预览，不读取/写入文件；需要真实写入请用正式运行。'].join('\n'),
  validate(config: any) {
    const issues: Issue[] = []
    const push = (message: string, field?: string): void => { issues.push({ level: 'error', code: 'invalid-file-write-config', message, nodeKey: 'general.file_write', scope: 'node', ...(field ? { field } : {}) } as Issue) }
    if (isJobAssetRef(config.path)) {
      issues.push({ level: 'error', code: 'job_resource_read_only', message: 'job_resource_read_only: job:// 作业资源只读，节点不能写入；请改用个人资源路径', nodeKey: 'general.file_write', scope: 'node', field: 'path' } as Issue)
    } else if (!isSafeAssetRelativePath(config.path)) push('path 必须是个人资源目录下的安全相对路径', 'path')
    if (!['text', 'json', 'csv', 'jsonl'].includes(config.format ?? 'text')) push('format 只支持 text、json、csv、jsonl', 'format')
    if (config.content === undefined || config.content === null) push('content 不能为空', 'content')
    if (config.append !== undefined && typeof config.append !== 'boolean') push('append 必须是布尔值', 'append')
    if (config.overwrite !== undefined && typeof config.overwrite !== 'boolean') push('overwrite 必须是布尔值', 'overwrite')
    if (config.columns !== undefined && (!Array.isArray(config.columns) || config.columns.some((c: unknown) => typeof c !== 'string' || c.trim() === '') || new Set(config.columns).size !== config.columns.length)) push('columns 必须是非空字符串数组且不能重复', 'columns')
    if (!isValidCsvDelimiter(config.csv_delimiter ?? ',')) push('csv_delimiter 必须是单个字符且不能是引号、换行或 NUL', 'csv_delimiter')
    if (config.append === true && (config.format ?? 'text') === 'json') push('JSON 格式不支持追加写入（append 与 format=json 冲突）', 'append')
    return issues
  },
  async dryRun(config): Promise<DryRunResult> {
    try {
      const prepared = prepareWrite(config)
      return { ok: true, preview: { dryRun: true, skipped: true, path: config.path, format: prepared.format, bytes: Buffer.byteLength(prepared.text), appended: prepared.append }, output: { dryRun: true, skipped: true, path: config.path, format: prepared.format, bytes: Buffer.byteLength(prepared.text), appended: prepared.append }, logs: [`[dryRun] 测试通道只预览，不写入文件: ${config.path}（${prepared.format}，${Buffer.byteLength(prepared.text)} 字节）`] }
    } catch (error) {
      return { ok: false, message: errorMessage(error) }
    }
  },
  async execute(input, ctx) {
    const config = input.config ?? {}
    const prepared = prepareWrite(config)
    const written = await writeFileChecked(assetScope(ctx), config.path, prepared, config.overwrite !== false)
    ctx.logger.info(`写入文件 ${config.path}：${written.bytesWritten} 字节（${prepared.format}${prepared.append ? '，追加' : ''}）`)
    return { path: config.path, bytes_written: written.bytesWritten, format: prepared.format, appended: prepared.append }
  },
}

function normalizeWriteColumns(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some((column) => typeof column !== 'string' || column.trim() === '')) {
    throw new Error('columns 必须是非空字符串数组')
  }
  const columns = raw as string[]
  if (new Set(columns).size !== columns.length) throw new Error('columns 不能包含重复列名')
  return columns
}

function prepareWrite(config: any): PreparedWrite {
  rejectJobAssetWrite(config.path)
  const format = (config.format ?? 'text') as FileFormat
  if (!['text', 'json', 'csv', 'jsonl'].includes(format)) throw new Error(`不支持的格式: ${String(format)}`)
  const append = config.append === true
  const columns = normalizeWriteColumns(config.columns)
  const delimiter = validateCsvDelimiter(config.csv_delimiter ?? ',')
  const content = config.content
  if (!isSafeAssetRelativePath(config.path)) throw new Error('path 必须是个人资源目录下的安全相对路径')
  if (append && format === 'json') throw new Error('JSON 格式不支持追加写入')
  if (content === undefined || content === null) throw new Error('content 不能为空')
  if (format === 'text') {
    if (typeof content !== 'string') throw new Error('format=text 时 content 必须是字符串')
    return { text: content, format, append }
  }
  if (format === 'json') {
    let value: unknown = content
    if (typeof content === 'string') {
      try { value = JSON.parse(content) } catch (error) { throw new Error(`content 不是合法 JSON: ${errorMessage(error)}`) }
    }
    return { text: JSON.stringify(value, null, 2) + '\n', format, append }
  }
  if (format === 'csv') {
    let rows: Array<Record<string, unknown>> = []
    let cols = columns
    if (Array.isArray(content) && content.length > 0 && Array.isArray(content[0])) {
      if (cols.length === 0) throw new Error('format=csv 使用二维数组时必须提供 columns')
      rows = (content as unknown[][]).map((cells, i) => {
        if (!Array.isArray(cells)) throw new Error(`CSV 第 ${i + 1} 行必须是数组`)
        if (cells.length > cols.length) throw new Error(`CSV 第 ${i + 1} 行列数超过 columns`)
        const item: Record<string, unknown> = {}
        cols.forEach((c: string, j: number) => { item[c] = cells[j] ?? '' })
        return item
      })
    } else rows = rowsLikeList(content === '' ? [] : content, 'format=csv 的 content')
    if (cols.length === 0) cols = rowColumns(rows)
    if (cols.length === 0 && rows.length === 0) throw new Error('format=csv 没有可写列（请提供对象数组或 columns）')
    if (new Set(cols).size !== cols.length) throw new Error('CSV 列名不能重复')
    return { text: rowsToCsv(rows, cols, delimiter), format, append, columns: cols, rows, delimiter }
  }
  if (format === 'jsonl') {
    const rows = rowsLikeList(content === '' ? [] : content, 'format=jsonl 的 content')
    return { text: rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''), format, append, rows }
  }
  throw new Error(`不支持的格式: ${String(format)}`)
}
