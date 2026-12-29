import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { definitionOf, makeAssets } from './helpers.js'

const dirs: string[] = []
function assets(files: Record<string, string | Buffer> = {}) {
  const created = makeAssets(files); dirs.push(created.root); return created
}
function ctx(assetsService: unknown, legacyAssets?: unknown) {
  return { jobCode: 'job-1', runSeq: 1, nodeKey: 'n1', attempt: 1, mode: 'real', signal: new AbortController().signal, logger: { info() {}, warn() {} }, secrets: {}, process: {}, params: {}, variables: {}, upstream: {}, assets: legacyAssets ?? assetsService, userAssets: assetsService }
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

describe('general file nodes', () => {
  it('writes and reads text/json/csv/jsonl and lists files under personal assets', async () => {
    const a = assets()
    const write = definitionOf('general.file_write') as any
    const read = definitionOf('general.file_read') as any
    const list = definitionOf('general.file_list') as any
    const runCtx = ctx(a)
    expect((await write.execute({ config: { path: 'reports/hello.txt', content: '你好\n', format: 'text' }, params: {}, variables: {} }, runCtx)).bytes_written).toBeGreaterThan(0)
    expect(readFileSync(join(a.root, 'reports/hello.txt'), 'utf8')).toBe('你好\n')
    expect((await read.execute({ config: { path: 'reports/hello.txt', format: 'text' }, params: {}, variables: {} }, runCtx)).content).toBe('你好\n')
    await write.execute({ config: { path: 'reports/out.json', content: { a: 1, rows: [1, 2] }, format: 'json' }, params: {}, variables: {} }, runCtx)
    expect((await read.execute({ config: { path: 'reports/out.json', format: 'json' }, params: {}, variables: {} }, runCtx)).json).toEqual({ a: 1, rows: [1, 2] })
    await write.execute({ config: { path: 'reports/out.csv', content: [{ 名称: 'A,B', 数量: 2 }], format: 'csv' }, params: {}, variables: {} }, runCtx)
    const csv = await read.execute({ config: { path: 'reports/out.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)
    expect(csv).toMatchObject({ rows: [{ 名称: 'A,B', 数量: '2' }], columns: ['名称', '数量'], rowcount: 1 })
    await write.execute({ config: { path: 'reports/out.jsonl', content: [{ a: 1 }, { a: 2 }], format: 'jsonl' }, params: {}, variables: {} }, runCtx)
    const jsonl = await read.execute({ config: { path: 'reports/out.jsonl', format: 'jsonl' }, params: {}, variables: {} }, runCtx)
    expect(jsonl).toMatchObject({ rows: [{ a: 1 }, { a: 2 }], rowcount: 2 })
    const listed = await list.execute({ config: { dir: 'reports', recursive: true }, params: {}, variables: {} }, runCtx)
    expect(listed.files.map((f: any) => f.path)).toContain('reports/out.jsonl')
    expect(listed.count).toBeGreaterThanOrEqual(4)
  })

  it('supports append, overwrite guard and previews without writing in test mode', async () => {
    const a = assets({ 'logs/a.txt': 'one\n' })
    const write = definitionOf('general.file_write') as any
    const runCtx = ctx(a)
    await write.execute({ config: { path: 'logs/a.txt', content: 'two\n', format: 'text', append: true }, params: {}, variables: {} }, runCtx)
    expect(readFileSync(join(a.root, 'logs/a.txt'), 'utf8')).toBe('one\ntwo\n')
    await expect(write.execute({ config: { path: 'logs/a.txt', content: 'x', format: 'text', overwrite: false }, params: {}, variables: {} }, runCtx)).rejects.toThrow('overwrite=false')
    const preview = await write.dryRun({ path: 'logs/new.txt', content: 'x', format: 'text' }, ctx(a))
    expect(preview.ok).toBe(true)
    expect(preview.preview).toMatchObject({ skipped: true, path: 'logs/new.txt' })
    expect(() => readFileSync(join(a.root, 'logs/new.txt'))).toThrow()
    expect((await write.validate({ path: '../escape.txt', content: 'x' }, { nodeKey: 'n1', typeCode: 'general.file_write', params: {} })).some((i) => i.field === 'path')).toBe(true)
  })

  it('prefers userAssets and rejects path traversal/symlink escape', async () => {
    const legacy = assets({ 'secret.txt': 'legacy' })
    const user = assets({ 'secret.txt': 'user' })
    const read = definitionOf('general.file_read') as any
    const out = await read.execute({ config: { path: 'secret.txt', format: 'text' }, params: {}, variables: {} }, ctx(user, legacy))
    expect(out.content).toBe('user')
    await expect(read.execute({ config: { path: '../legacy/secret.txt', format: 'text' }, params: {}, variables: {} }, ctx(user, legacy))).rejects.toThrow('安全相对路径')
    const outside = mkdtempSync(join(tmpdir(), 'eps-outside-')); dirs.push(outside); writeFileSync(join(outside, 'x.txt'), 'outside')
    // A junction (directory symlink) works on Windows without extra privileges; file symlinks can fail there.
    const link = join(user.root, 'linkdir')
    try { symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); await expect(read.execute({ config: { path: 'linkdir/x.txt', format: 'text' }, params: {}, variables: {} }, ctx(user))).rejects.toThrow('个人资源目录之外') } catch (error: any) { if (error?.code !== 'EPERM') throw error }
  })

  it('appends CSV without repeating headers, validates existing schema/JSONL and inserts missing newlines', async () => {
    const a = assets()
    const write = definitionOf('general.file_write') as any
    const read = definitionOf('general.file_read') as any
    const runCtx = ctx(a)
    await write.execute({ config: { path: 'data/out.csv', content: [{ a: 1, b: 'x' }], format: 'csv' }, params: {}, variables: {} }, runCtx)
    const appended = await write.execute({ config: { path: 'data/out.csv', content: [{ a: 2, b: 'y,z' }], format: 'csv', columns: ['a', 'b'], append: true }, params: {}, variables: {} }, runCtx)
    expect(appended.bytes_written).toBe(Buffer.byteLength('2,"y,z"\n'))
    expect(readFileSync(join(a.root, 'data/out.csv'), 'utf8')).toBe('a,b\n1,x\n2,"y,z"\n')
    expect((await read.execute({ config: { path: 'data/out.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)).rows).toEqual([
      { a: '1', b: 'x' },
      { a: '2', b: 'y,z' },
    ])
    await expect(write.execute({ config: { path: 'data/out.csv', content: [{ a: 3, c: 'z' }], format: 'csv', columns: ['a', 'c'], append: true }, params: {}, variables: {} }, runCtx)).rejects.toThrow('表头不一致')
    writeFileSync(join(a.root, 'data/out.csv'), 'a,b\n1,x')
    await write.execute({ config: { path: 'data/out.csv', content: [{ a: 3, b: 'z' }], format: 'csv', columns: ['a', 'b'], append: true }, params: {}, variables: {} }, runCtx)
    expect(readFileSync(join(a.root, 'data/out.csv'), 'utf8')).toBe('a,b\n1,x\n3,z\n')

    await write.execute({ config: { path: 'logs/out.jsonl', content: [{ a: 1 }], format: 'jsonl' }, params: {}, variables: {} }, runCtx)
    writeFileSync(join(a.root, 'logs/out.jsonl'), JSON.stringify({ a: 1 }))
    const jsonlWrite = await write.execute({ config: { path: 'logs/out.jsonl', content: [{ a: 2 }], format: 'jsonl', append: true }, params: {}, variables: {} }, runCtx)
    expect(jsonlWrite.bytes_written).toBe(Buffer.byteLength('\n{"a":2}\n'))
    expect(readFileSync(join(a.root, 'logs/out.jsonl'), 'utf8')).toBe('{"a":1}\n{"a":2}\n')
    expect((await read.execute({ config: { path: 'logs/out.jsonl', format: 'jsonl' }, params: {}, variables: {} }, runCtx)).rows).toEqual([{ a: 1 }, { a: 2 }])
    writeFileSync(join(a.root, 'logs/bad.jsonl'), 'not-json\n')
    await expect(write.execute({ config: { path: 'logs/bad.jsonl', content: [{ a: 1 }], format: 'jsonl', append: true }, params: {}, variables: {} }, runCtx)).rejects.toThrow('已有 JSONL 第 1 行')
  })

  it('validates write config at runtime and rejects symlinked parents before creating any directory', async () => {
    const a = assets()
    const outside = mkdtempSync(join(tmpdir(), 'eps-outside-write-'))
    dirs.push(outside)
    writeFileSync(join(outside, 'target.txt'), 'outside')
    const write = definitionOf('general.file_write') as any
    const runCtx = ctx(a)
    await expect(write.execute({ config: { path: 'x.json', format: 'json', content: undefined }, params: {}, variables: {} }, runCtx)).rejects.toThrow('content 不能为空')
    await expect(write.execute({ config: { path: 'x.csv', format: 'csv', content: [{ a: 1 }], csv_delimiter: '::' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('csv_delimiter')
    await expect(write.execute({ config: { path: 'x.csv', format: 'csv', content: [{ a: 1 }], csv_delimiter: '"' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('csv_delimiter')
    await expect(write.execute({ config: { path: 'x.csv', format: 'csv', content: [{ a: 1 }], columns: ['a', 'a'] }, params: {}, variables: {} }, runCtx)).rejects.toThrow('重复')
    expect((await write.dryRun({ path: 'x.csv', format: 'csv', content: [{ a: 1 }], csv_delimiter: '::' }, runCtx)).ok).toBe(false)
    expect((await write.dryRun({ path: 'x.json', format: 'json' }, runCtx)).ok).toBe(false)
    expect(existsSync(join(a.root, 'x.json'))).toBe(false)

    symlinkSync(outside, join(a.root, 'linkdir'))
    await expect(write.execute({ config: { path: 'linkdir/newdir/file.txt', content: 'x' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('符号链接')
    expect(existsSync(join(outside, 'newdir'))).toBe(false)
    symlinkSync(join(outside, 'target.txt'), join(a.root, 'link.txt'))
    await expect(write.execute({ config: { path: 'link.txt', content: 'x' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('符号链接')
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('outside')

    await write.execute({ config: { path: 'ok/file.txt', content: 'hello' }, params: {}, variables: {} }, runCtx)
    expect(readdirSync(join(a.root, 'ok')).filter((name) => name.includes('.tmp-'))).toEqual([])
    expect((await write.dryRun({ path: 'ok/file.txt', content: 'x' }, runCtx)).ok).toBe(true)
  })

  it('validates file_list execute args, sorts paths, strips BOM and reports physical JSONL lines', async () => {
    const a = assets({ 'a/z': '1', 'a.txt': '1' })
    const list = definitionOf('general.file_list') as any
    const read = definitionOf('general.file_read') as any
    const runCtx = ctx(a)
    await expect(list.execute({ config: { dir: 'a/..' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('安全相对路径')
    await expect(list.execute({ config: { dir: '../escape' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('安全相对路径')
    await expect(list.execute({ config: { max_entries: 0 }, params: {}, variables: {} }, runCtx)).rejects.toThrow('max_entries')
    const listed = await list.execute({ config: { recursive: true }, params: {}, variables: {} }, runCtx)
    expect(listed.files.map((file: any) => file.path)).toEqual(['a', 'a.txt', 'a/z'].sort((x, y) => x.localeCompare(y)))
    const emptyCtx = ctx({ root: '', resolve: () => { throw new Error('asset_owner_unavailable') } })
    await expect(list.execute({ config: {}, params: {}, variables: {} }, emptyCtx)).rejects.toThrow('asset_owner_unavailable')

    writeFileSync(join(a.root, 'bom.json'), '\ufeff{"a":1}')
    expect((await read.execute({ config: { path: 'bom.json', format: 'json' }, params: {}, variables: {} }, runCtx)).json).toEqual({ a: 1 })
    writeFileSync(join(a.root, 'bom.jsonl'), `\ufeff{"a":1}\n{"b":2}\n`)
    expect((await read.execute({ config: { path: 'bom.jsonl', format: 'jsonl' }, params: {}, variables: {} }, runCtx)).rows).toEqual([{ a: 1 }, { b: 2 }])
    writeFileSync(join(a.root, 'bad.jsonl'), '\n\nnot-json\n')
    await expect(read.execute({ config: { path: 'bad.jsonl', format: 'jsonl' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('第 3 行')
    writeFileSync(join(a.root, 'one.csv'), 'name\n""\n"a"\n')
    expect((await read.execute({ config: { path: 'one.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)).rows).toEqual([{ name: '' }, { name: 'a' }])
    await expect(read.execute({ config: { path: 'one.csv', format: 'csv', csv_delimiter: '"' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('csv_delimiter')
  })

  it('rejects binary NUL and invalid UTF-8 and enforces strict CSV quote/empty boundaries', async () => {
    const a = assets()
    const read = definitionOf('general.file_read') as any
    const runCtx = ctx(a)
    writeFileSync(join(a.root, 'nul.bin'), Buffer.from('abc\u0000def'))
    await expect(read.execute({ config: { path: 'nul.bin', format: 'text' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('NUL')
    writeFileSync(join(a.root, 'invalid.bin'), Buffer.from([0xff, 0xfe, 0xfd]))
    await expect(read.execute({ config: { path: 'invalid.bin', format: 'text' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('UTF-8')
    writeFileSync(join(a.root, 'zh.txt'), '中文内容')
    expect((await read.execute({ config: { path: 'zh.txt', format: 'text' }, params: {}, variables: {} }, runCtx)).content).toBe('中文内容')

    writeFileSync(join(a.root, 'bad-quote.csv'), 'a,b\n1,2"3\n')
    await expect(read.execute({ config: { path: 'bad-quote.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('未引号字段中出现引号')
    writeFileSync(join(a.root, 'bad-header.csv'), 'a"b,c\n1,2\n')
    await expect(read.execute({ config: { path: 'bad-header.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('未引号字段中出现引号')
    writeFileSync(join(a.root, 'single.csv'), 'name\n\n""\n" "\n"a"')
    const single = await read.execute({ config: { path: 'single.csv', format: 'csv' }, params: {}, variables: {} }, runCtx)
    expect(single.rows).toEqual([{ name: '' }, { name: ' ' }, { name: 'a' }])
    expect(single.rowcount).toBe(3)
  })
})

describe('general.rows_transform', () => {
  it('filters, selects, renames, casts, sorts, dedupes and limits deterministically', async () => {
    const node = definitionOf('general.rows_transform') as any
    const rows = [
      { name: 'A', group: 'x', amount: '10', day: '2026-01-01', keep: 'yes' },
      { name: 'B', group: 'y', amount: '2', day: '2026-01-02', keep: 'no' },
      { name: 'A', group: 'x', amount: '10', day: '2026-01-01', keep: 'yes' },
      { name: 'C', group: 'x', amount: '3.5', day: '2026-01-03', keep: 'yes' },
    ]
    const config = {
      rows,
      filter: [{ column: 'keep', op: 'eq', value: 'yes' }],
      select: ['name', 'amount', 'day'],
      rename: { name: '门店', amount: '金额' },
      cast: { 金额: 'number', day: 'date' },
      dedupe_by: ['门店', '金额'],
      sort: [{ column: '金额', desc: true }],
      limit: 2,
    }
    const result = await node.execute({ config, params: {}, variables: {} }, ctx(assets()))
    expect(result.columns).toEqual(['门店', '金额', 'day'])
    expect(result.rowcount).toBe(2)
    expect(result.rows.map((r: any) => r.门店)).toEqual(['A', 'C'])
    expect(result.rows[0].金额).toBe(10)
    expect(result.rows[0].day).toBe(Date.UTC(2025, 11, 31, 16, 0, 0))
    const preview = await node.dryRun({ ...config, preview_limit: 1 }, ctx(assets()))
    expect(preview.ok).toBe(true)
    expect(preview.preview.sample).toHaveLength(1)
    expect((await node.validate({ rows: 'x', cast: { a: 'nope' }, filter: [{ column: 'a', op: 'bad' }] }, { nodeKey: 'n1', typeCode: 'general.rows_transform', params: {} })).length).toBeGreaterThan(0)
    await expect(node.execute({ config: { rows, select: ['missing'] }, params: {}, variables: {} }, ctx(assets()))).rejects.toThrow('不存在的列')
  })

  it('validates filter columns/shapes, preserves columns on empty results and parses dates strictly', async () => {
    const node = definitionOf('general.rows_transform') as any
    const runCtx = ctx(assets())
    const rows = [{ a: '1', day: '2024-01-01', at: '2024-01-01 12:00:00.123', iso: '2024-01-01T12:00:00.123+08:00' }]
    await expect(node.execute({ config: { rows, filter: [{ column: 'missing', op: 'eq', value: 'x' }] }, params: {}, variables: {} }, runCtx)).rejects.toThrow('不存在的列')
    await expect(node.execute({ config: { rows, filter: [{ column: 'a', op: 'in', value: '1' }] }, params: {}, variables: {} }, runCtx)).rejects.toThrow('数组')
    await expect(node.execute({ config: { rows, filter: [{ column: 'a', op: 'bad' }] }, params: {}, variables: {} }, runCtx)).rejects.toThrow('不支持的 filter.op')
    expect((await node.dryRun({ rows, filter: [{ column: 'missing', op: 'eq', value: 'x' }] }, runCtx)).ok).toBe(false)

    await expect(node.execute({ config: { rows: [{ day: '2024-02-30' }], cast: { day: 'date' } }, params: {}, variables: {} }, runCtx)).rejects.toThrow('日期无效')
    await expect(node.execute({ config: { rows: [{ day: '2023-02-29' }], cast: { day: 'date' } }, params: {}, variables: {} }, runCtx)).rejects.toThrow('日期无效')
    await expect(node.execute({ config: { rows: [{ day: '2024-03-10 02:30:00' }], cast: { day: 'date' }, timezone: 'America/New_York' }, params: {}, variables: {} }, runCtx)).rejects.toThrow('日期时间无效')
    const dated = await node.execute({ config: { rows, cast: { day: 'date', at: 'date', iso: 'date' }, timezone: 'America/New_York' }, params: {}, variables: {} }, runCtx)
    expect(dated.rows[0].day).toBe(Date.UTC(2024, 0, 1, 5, 0, 0))
    expect(dated.rows[0].at).toBe(Date.UTC(2024, 0, 1, 17, 0, 0, 123))
    expect(dated.rows[0].iso).toBe(Date.UTC(2024, 0, 1, 4, 0, 0, 123))
    const zulu = await node.execute({ config: { rows: [{ z: '2024-01-01T00:00:00.5Z' }], cast: { z: 'date' } }, params: {}, variables: {} }, runCtx)
    expect(zulu.rows[0].z).toBe(Date.UTC(2024, 0, 1, 0, 0, 0, 500))
    const numeric = await node.execute({ config: { rows: [{ s: 946684800, ms: 1704067200000 }], cast: { s: 'date', ms: 'date' } }, params: {}, variables: {} }, runCtx)
    expect(numeric.rows[0].s).toBe(946684800000)
    expect(numeric.rows[0].ms).toBe(1704067200000)
    await expect(node.execute({ config: { rows: [{ x: 946684800000 }], cast: { x: 'date' } }, params: {}, variables: {} }, runCtx)).rejects.toThrow('超出支持范围')
    await expect(node.execute({ config: { rows: [{ x: 123 }], cast: { x: 'date' } }, params: {}, variables: {} }, runCtx)).rejects.toThrow('过小')

    const empty = await node.execute({ config: { rows, filter: [{ column: 'a', op: 'eq', value: 'nope' }] }, params: {}, variables: {} }, runCtx)
    expect(empty).toEqual({ rows: [], columns: ['a', 'day', 'at', 'iso'], rowcount: 0 })
    const zero = await node.execute({ config: { rows, select: ['a'], rename: { a: 'A' }, limit: 0 }, params: {}, variables: {} }, runCtx)
    expect(zero).toEqual({ rows: [], columns: ['A'], rowcount: 0 })
  })
})
