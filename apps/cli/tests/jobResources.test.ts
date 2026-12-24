import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const BIN = join(ROOT, 'apps/cli/bin/eps.js')
const SHA1 = 'a'.repeat(64)
const SHA2 = 'b'.repeat(64)
const EXPORT_CONTENT = 'print("hello")\n'
const CONFIG_CONTENT = '{}'
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const EXPORT_BUNDLE = {
  format: 'eps-job-bundle',
  version: 1,
  definition: {
    code: 'cli-job',
    name: 'CLI Job',
    graph: { nodes: [], edges: [], hooks: [] },
  },
  resources: [
    { path: 'jobs/etl.py', sha256: sha256(EXPORT_CONTENT), bytes: Buffer.byteLength(EXPORT_CONTENT, 'utf8'), content: EXPORT_CONTENT },
    { path: 'files/config.json', sha256: sha256(CONFIG_CONTENT), bytes: Buffer.byteLength(CONFIG_CONTENT, 'utf8'), content: CONFIG_CONTENT },
  ],
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...process.env, ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (err: any, stdout, stderr) => {
        resolvePromise({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      },
    )
  })
}

interface FakeRequest {
  method: string
  path: string
  url: string
  authorization: string | null
  contentType: string | null
  body: string
}

interface FakeEps {
  url: string
  requests: FakeRequest[]
  close: () => Promise<void>
}

function startFakeEps(): Promise<FakeEps> {
  const requests: FakeRequest[] = []
  const sendJson = (res: ServerResponse, status: number, body?: unknown): void => {
    if (body === undefined) {
      res.writeHead(status)
      res.end()
      return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : null
      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : null
      requests.push({ method: req.method ?? 'GET', path: url.pathname, url: req.url ?? '/', authorization, contentType, body: raw })
      if (authorization !== 'Bearer test-token') {
        sendJson(res, 401, { error: { code: 'unauthenticated', message: 'Authentication required' } })
        return
      }
      const method = req.method ?? 'GET'
      const path = url.pathname
      let body: any = {}
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'Body must be JSON' } })
          return
        }
      }
      if (method === 'GET' && path === '/api/jobs/cli-job/resources/files') {
        sendJson(res, 200, {
          items: [
            { path: 'jobs/etl.py', bytes: 15, sha256: SHA1, modifiedAt: '2026-12-24T00:00:00Z' },
            { path: 'files/config.json', bytes: 2, sha256: SHA2, modifiedAt: '2026-12-24T00:00:00Z' },
          ],
          resourcesDigest: 'digest-1',
        })
        return
      }
      if (method === 'GET' && path === '/api/jobs/cli-job/export' && url.searchParams.get('include') === 'resources') {
        sendJson(res, 200, EXPORT_BUNDLE)
        return
      }
      if (method === 'GET' && path === '/api/jobs/cli-job/resources') {
        const requested = url.searchParams.get('path')
        if (requested === 'jobs/missing.py') {
          sendJson(res, 404, { error: { code: 'job_resource_not_found', message: 'Job resource not found' } })
          return
        }
        sendJson(res, 200, {
          path: requested,
          content: 'print("hello")\n',
          sha256: SHA1,
          bytes: 15,
          modifiedAt: '2026-12-24T00:00:00Z',
        })
        return
      }
      if (method === 'PUT' && path === '/api/jobs/cli-job/resources') {
        if (body.path === 'jobs/conflict.py') {
          sendJson(res, 409, { error: { code: 'job_resource_conflict', message: 'Resource changed on the server' } })
          return
        }
        sendJson(res, 200, {
          path: body.path,
          sha256: SHA2,
          bytes: Buffer.byteLength(String(body.content ?? ''), 'utf8'),
          created: body.expectedSha256 === null,
        })
        return
      }
      if (method === 'DELETE' && path === '/api/jobs/cli-job/resources') {
        if (url.searchParams.get('path') === 'jobs/missing.py') {
          sendJson(res, 404, { error: { code: 'job_resource_not_found', message: 'Job resource not found' } })
          return
        }
        sendJson(res, 204)
        return
      }
      if (method === 'POST' && path === '/api/jobs/cli-job/resources/migrate') {
        const item = body.items?.[0] ?? {}
        sendJson(res, 200, {
          ok: true,
          items: [
            {
              fromPath: item.fromPath,
              toPath: item.toPath ?? item.fromPath,
              status: body.dryRun ? 'planned' : 'copied',
              rewriteConfig: body.rewriteConfig,
              dryRun: body.dryRun,
            },
          ],
        })
        return
      }
      if (method === 'POST' && path === '/api/transfer/import/preview') {
        if (body.code === 'cli-preview-error') {
          sendJson(res, 422, { error: { code: 'job_resource_validation_failed', message: 'Invalid bundle resources' } })
          return
        }
        sendJson(res, 200, {
          ok: true,
          issues: [],
          definition: { ...body.bundle.definition, code: body.code },
        })
        return
      }
      if (method === 'POST' && path === '/api/transfer/import/apply') {
        if (body.code === 'cli-existing') {
          sendJson(res, 409, { error: { code: 'conflict', message: 'Jobs already exist: cli-existing' } })
          return
        }
        sendJson(res, 201, {
          code: body.code,
          name: body.bundle.definition.name,
          resources: body.bundle.resources.length,
          apply: body.apply,
        })
        return
      }
      if (method === 'GET' && path === '/api/jobs/resource-archives') {
        sendJson(res, 200, {
          items: [
            { id: 'arc-1', jobCode: 'cli-job', archivedAt: '2026-12-24T00:00:00Z' },
            { id: 'arc-2', jobCode: 'other-job', archivedAt: '2026-12-24T00:00:00Z' },
          ],
          total: 2,
        })
        return
      }
      if (method === 'POST' && path === '/api/jobs/resource-archives/arc-1/restore') {
        sendJson(res, 200, { restored: 'arc-1', jobCode: 'cli-job' })
        return
      }
      sendJson(res, 404, { error: { code: 'not_found', message: `No route for ${method} ${path}` } })
    })
  })
  return new Promise((resolvePromise, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('failed to bind fake server'))
        return
      }
      resolvePromise({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      })
    })
  })
}

describe('eps job resource commands', () => {
  let fake: FakeEps
  let configDir: string
  let env: Record<string, string>

  beforeAll(async () => {
    fake = await startFakeEps()
    configDir = mkdtempSync(join(tmpdir(), 'eps-cli-job-resources-'))
    env = { EPS_SERVER: fake.url, EPS_CONFIG_DIR: configDir, EPS_TOKEN: 'test-token' }
  })

  afterAll(async () => {
    await fake.close()
    rmSync(configDir, { recursive: true, force: true })
  })

  const json = async (args: string[]): Promise<any> => {
    const res = await cli(args, env)
    expect(res.code, `eps ${args.join(' ')} failed: ${res.stderr}`).toBe(0)
    return JSON.parse(res.stdout)
  }

  const help = async (args: string[]): Promise<string> => {
    const res = await cli(args, env)
    expect(res.code, `eps ${args.join(' ')} failed: ${res.stderr}`).toBe(0)
    return res.stdout.replace(/\s+/g, ' ')
  }

  it('documents resource commands, required options and sha256 behavior in help', async () => {
    const groupHelp = await help(['job', 'resource', '--help'])
    expect(groupHelp).toContain('Manage job-scoped resource files')
    expect(groupHelp).toContain('list')
    expect(groupHelp).toContain('get')
    expect(groupHelp).toContain('put')
    expect(groupHelp).toContain('delete')
    expect(groupHelp).toContain('migrate')
    expect(groupHelp).toContain('export')
    expect(groupHelp).toContain('import')
    expect(groupHelp).toContain('archive')

    const listHelp = await help(['job', 'resource', 'list', '--help'])
    expect(listHelp).toContain('List job resource files and the draft resourcesDigest')
    expect(listHelp).toContain('--job <code>')
    expect(listHelp).toContain('Job code')

    const putHelp = await help(['job', 'resource', 'put', '--help'])
    expect(putHelp).toContain('Read UTF-8 text content from a local file')
    expect(putHelp).toContain('Inline UTF-8 text content')
    expect(putHelp).toContain('expectedSha256: null; default')
    expect(putHelp).toContain('Expected current sha256 for an optimistic-concurrency update')

    const deleteHelp = await help(['job', 'resource', 'delete', '--help'])
    expect(deleteHelp).toContain('Confirm deleting the job resource file')

    const migrateHelp = await help(['job', 'resource', 'migrate', '--help'])
    expect(migrateHelp).toContain('Personal resource path to copy')
    expect(migrateHelp).toContain('Destination job-resource path')
    expect(migrateHelp).toContain('Rewrite matching module_path/path references')
    expect(migrateHelp).toContain('Validate and report the migration')

    const exportHelp = await help(['job', 'resource', 'export', '--help'])
    expect(exportHelp).toContain('--out <file>')
    expect(exportHelp).toContain('Write the bundle JSON to this file and print a summary')

    const importHelp = await help(['job', 'resource', 'import', '--help'])
    expect(importHelp).toContain('defaults to a preview; pass --apply to create the job')
    expect(importHelp).toContain('--file <bundle.json>')
    expect(importHelp).toContain('--code <new-code>')
    expect(importHelp).toContain('--preview')
    expect(importHelp).toContain('--apply')

    const archiveHelp = await help(['job', 'resource', 'archive', '--help'])
    expect(archiveHelp).toContain('List archived job resource bundles')
    expect(archiveHelp).toContain('Restore an archived job resource bundle')
    const restoreHelp = await help(['job', 'resource', 'archive', 'restore', '--help'])
    expect(restoreHelp).toContain('<id>')
    expect(restoreHelp).toContain('Archive id')
  })

  it('list and get call the job resource endpoints and print server JSON', async () => {
    const list = await json(['job', 'resource', 'list', '--job', 'cli-job'])
    expect(list).toEqual({
      items: [
        { path: 'jobs/etl.py', bytes: 15, sha256: SHA1, modifiedAt: '2026-12-24T00:00:00Z' },
        { path: 'files/config.json', bytes: 2, sha256: SHA2, modifiedAt: '2026-12-24T00:00:00Z' },
      ],
      resourcesDigest: 'digest-1',
    })
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('GET')
    expect(request.path).toBe('/api/jobs/cli-job/resources/files')
    expect(request.authorization).toBe('Bearer test-token')

    const got = await json(['job', 'resource', 'get', '--job', 'cli-job', '--path', 'jobs/etl.py'])
    expect(got).toMatchObject({ path: 'jobs/etl.py', content: 'print("hello")\n', sha256: SHA1 })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('GET')
    expect(request.path).toBe('/api/jobs/cli-job/resources')
    expect(new URL(request.url, 'http://localhost').searchParams.get('path')).toBe('jobs/etl.py')

    const missingJob = await cli(['job', 'resource', 'list'], env)
    expect(missingJob.code).not.toBe(0)
    expect(missingJob.stderr).toContain('--job')

    const missing = await cli(['job', 'resource', 'get', '--job', 'cli-job', '--path', 'jobs/missing.py'], env)
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain('Request failed (404) [job_resource_not_found]: Job resource not found')
    expect(missing.stderr).toContain('eps job resource list --job cli-job')
  })

  it('put sends expectedSha256 according to --create / --sha and supports --file or --content', async () => {
    const localFile = join(configDir, 'resource.py')
    writeFileSync(localFile, 'print("from file")\n')
    const fromFile = await json(['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/from-file.py', '--file', localFile])
    expect(fromFile).toMatchObject({ path: 'jobs/from-file.py', sha256: SHA2, created: true })
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('PUT')
    expect(request.path).toBe('/api/jobs/cli-job/resources')
    expect(request.contentType).toBe('application/json')
    expect(JSON.parse(request.body)).toEqual({
      path: 'jobs/from-file.py',
      content: 'print("from file")\n',
      expectedSha256: null,
    })

    await json(['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/new.py', '--content', 'print(1)', '--create'])
    request = fake.requests.at(-1)!
    expect(JSON.parse(request.body)).toEqual({ path: 'jobs/new.py', content: 'print(1)', expectedSha256: null })

    const updated = await json([
      'job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/etl.py', '--content', 'print(2)', '--sha', SHA1,
    ])
    expect(updated).toMatchObject({ path: 'jobs/etl.py', created: false })
    request = fake.requests.at(-1)!
    expect(JSON.parse(request.body)).toEqual({ path: 'jobs/etl.py', content: 'print(2)', expectedSha256: SHA1 })
  })

  it('put validates local options before calling the server', async () => {
    const before = fake.requests.length
    const missingContent = await cli(['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/a.py'], env)
    expect(missingContent.code).not.toBe(0)
    expect(missingContent.stderr).toContain('Provide exactly one of --file <path> or --content <text>.')

    const localFile = join(configDir, 'both.py')
    writeFileSync(localFile, 'print(1)')
    const bothContent = await cli(
      ['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/a.py', '--file', localFile, '--content', 'print(2)'],
      env,
    )
    expect(bothContent.code).not.toBe(0)
    expect(bothContent.stderr).toContain('Provide exactly one of --file <path> or --content <text>.')

    const missingFile = await cli(
      ['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/a.py', '--file', join(configDir, 'missing.py')],
      env,
    )
    expect(missingFile.code).not.toBe(0)
    expect(missingFile.stderr).toContain('Invalid --file: file not found')

    const bothSha = await cli(
      ['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/a.py', '--content', 'x', '--create', '--sha', SHA1],
      env,
    )
    expect(bothSha.code).not.toBe(0)
    expect(bothSha.stderr).toContain('Use only one of --create or --sha.')

    const badSha = await cli(
      ['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/a.py', '--content', 'x', '--sha', 'not-a-sha'],
      env,
    )
    expect(badSha.code).not.toBe(0)
    expect(badSha.stderr).toContain('Invalid --sha: expected a 64-character lowercase hex sha256')
    expect(fake.requests.length).toBe(before)
  })

  it('put conflict passes through status/code and adds a next-step hint without echoing content', async () => {
    const secretLikeContent = 'do-not-print-this-resource-content'
    const res = await cli(
      ['job', 'resource', 'put', '--job', 'cli-job', '--path', 'jobs/conflict.py', '--content', secretLikeContent, '--sha', SHA1],
      env,
    )
    expect(res.code).not.toBe(0)
    expect(res.stderr).toContain('Request failed (409) [job_resource_conflict]: Resource changed on the server')
    expect(res.stderr).toContain('eps job resource get --job cli-job --path jobs/conflict.py')
    expect(res.stderr).toContain('--sha <sha256>')
    expect(res.stderr).not.toContain(secretLikeContent)
  })

  it('delete requires --yes, sends the path query and returns deterministic JSON', async () => {
    const before = fake.requests.length
    const noConfirm = await cli(['job', 'resource', 'delete', '--job', 'cli-job', '--path', 'jobs/etl.py'], env)
    expect(noConfirm.code).not.toBe(0)
    expect(noConfirm.stderr).toContain('--yes')
    expect(fake.requests.length).toBe(before)

    const deleted = await json(['job', 'resource', 'delete', '--job', 'cli-job', '--path', 'jobs/etl.py', '--yes'])
    expect(deleted).toEqual({ job: 'cli-job', deleted: 'jobs/etl.py' })
    const request = fake.requests.at(-1)!
    expect(request.method).toBe('DELETE')
    expect(request.path).toBe('/api/jobs/cli-job/resources')
    expect(new URL(request.url, 'http://localhost').searchParams.get('path')).toBe('jobs/etl.py')

    const missing = await cli(['job', 'resource', 'delete', '--job', 'cli-job', '--path', 'jobs/missing.py', '--yes'], env)
    expect(missing.code).not.toBe(0)
    expect(missing.stderr).toContain('Request failed (404) [job_resource_not_found]: Job resource not found')
    expect(missing.stderr).toContain('eps job resource list --job cli-job')
  })

  it('migrate sends items and rewrite/dry-run flags', async () => {
    const planned = await json([
      'job', 'resource', 'migrate', '--job', 'cli-job', '--from', 'jobs/etl.py', '--to', 'files/etl.py',
      '--rewrite-config', '--dry-run',
    ])
    expect(planned.items[0]).toMatchObject({ fromPath: 'jobs/etl.py', toPath: 'files/etl.py', status: 'planned' })
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/jobs/cli-job/resources/migrate')
    expect(JSON.parse(request.body)).toEqual({
      items: [{ fromPath: 'jobs/etl.py', toPath: 'files/etl.py' }],
      rewriteConfig: true,
      dryRun: true,
    })

    const copied = await json(['job', 'resource', 'migrate', '--job', 'cli-job', '--from', 'jobs/etl.py'])
    expect(copied.items[0]).toMatchObject({ fromPath: 'jobs/etl.py', toPath: 'jobs/etl.py', status: 'copied' })
    request = fake.requests.at(-1)!
    expect(JSON.parse(request.body)).toEqual({
      items: [{ fromPath: 'jobs/etl.py' }],
      rewriteConfig: false,
      dryRun: false,
    })

    const missingFrom = await cli(['job', 'resource', 'migrate', '--job', 'cli-job'], env)
    expect(missingFrom.code).not.toBe(0)
    expect(missingFrom.stderr).toContain('--from')
  })

  it('export prints the bundle JSON or writes --out with a deterministic summary', async () => {
    const bundle = await json(['job', 'resource', 'export', '--job', 'cli-job'])
    expect(bundle).toEqual(EXPORT_BUNDLE)
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('GET')
    expect(request.path).toBe('/api/jobs/cli-job/export')
    expect(new URL(request.url, 'http://localhost').searchParams.get('include')).toBe('resources')
    expect(request.authorization).toBe('Bearer test-token')

    const outFile = join(configDir, 'cli-job.bundle.json')
    const summary = await json(['job', 'resource', 'export', '--job', 'cli-job', '--out', outFile])
    expect(summary).toEqual({
      job: 'cli-job',
      out: outFile,
      format: 'eps-job-bundle',
      version: 1,
      resources: 2,
    })
    expect(JSON.parse(readFileSync(outFile, 'utf8'))).toEqual(EXPORT_BUNDLE)
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/jobs/cli-job/export')

    const before = fake.requests.length
    const badOut = await cli(['job', 'resource', 'export', '--job', 'cli-job', '--out', configDir], env)
    expect(badOut.code).not.toBe(0)
    expect(badOut.stderr).toContain('Cannot write --out file')
    expect(fake.requests.length).toBe(before + 1)

    const invalidJob = await cli(['job', 'resource', 'export', '--job', 'bad code'], env)
    expect(invalidJob.code).not.toBe(0)
    expect(invalidJob.stderr).toContain('Invalid --job: expected 1-64 characters')
  })

  it('import defaults to preview and supports --preview / --apply bodies', async () => {
    const bundleFile = join(configDir, 'import.bundle.json')
    writeFileSync(bundleFile, JSON.stringify(EXPORT_BUNDLE))
    const preview = await json(['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-imported'])
    expect(preview).toMatchObject({ ok: true, issues: [], definition: { code: 'cli-imported' } })
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/transfer/import/preview')
    expect(JSON.parse(request.body)).toEqual({ bundle: EXPORT_BUNDLE, code: 'cli-imported' })

    await json(['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-imported', '--preview'])
    request = fake.requests.at(-1)!
    expect(request.path).toBe('/api/transfer/import/preview')
    expect(JSON.parse(request.body)).toEqual({ bundle: EXPORT_BUNDLE, code: 'cli-imported' })

    const applied = await json(['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-imported', '--apply'])
    expect(applied).toMatchObject({ code: 'cli-imported', resources: 2, apply: true })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/transfer/import/apply')
    expect(JSON.parse(request.body)).toEqual({ bundle: EXPORT_BUNDLE, code: 'cli-imported', apply: true })
  })

  it('import validates local files, bundle shape and mutually exclusive flags before calling the server', async () => {
    const bundleFile = join(configDir, 'valid.bundle.json')
    writeFileSync(bundleFile, JSON.stringify(EXPORT_BUNDLE))
    const before = fake.requests.length

    const bothFlags = await cli(
      ['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-imported', '--preview', '--apply'],
      env,
    )
    expect(bothFlags.code).not.toBe(0)
    expect(bothFlags.stderr).toContain('Use only one of --preview or --apply.')

    const badCode = await cli(['job', 'resource', 'import', '--file', bundleFile, '--code', 'bad code'], env)
    expect(badCode.code).not.toBe(0)
    expect(badCode.stderr).toContain('Invalid --code: expected 1-64 characters')

    const missingFile = await cli(
      ['job', 'resource', 'import', '--file', join(configDir, 'missing.json'), '--code', 'cli-imported'],
      env,
    )
    expect(missingFile.code).not.toBe(0)
    expect(missingFile.stderr).toContain('Invalid --file: file not found')

    const missingCode = await cli(['job', 'resource', 'import', '--file', bundleFile], env)
    expect(missingCode.code).not.toBe(0)
    expect(missingCode.stderr).toContain('--code')

    const marker = 'do-not-print-bundle-content'
    const invalidJson = join(configDir, 'invalid.json')
    writeFileSync(invalidJson, `not-json ${marker}`)
    const badJson = await cli(['job', 'resource', 'import', '--file', invalidJson, '--code', 'cli-imported'], env)
    expect(badJson.code).not.toBe(0)
    expect(badJson.stderr).toContain('Invalid --file: bundle is not valid JSON')
    expect(badJson.stderr).not.toContain(marker)

    const badShapes = [
      { value: [], message: 'expected an eps-job-bundle JSON object' },
      { value: { format: 'other', version: 1, definition: {}, resources: [] }, message: 'expected format "eps-job-bundle"' },
      { value: { format: 'eps-job-bundle', version: 2, definition: {}, resources: [] }, message: 'expected eps-job-bundle version 1' },
      { value: { format: 'eps-job-bundle', version: 1, definition: [], resources: [] }, message: 'bundle.definition must be an object' },
      { value: { format: 'eps-job-bundle', version: 1, definition: {}, resources: {} }, message: 'bundle.resources must be an array' },
      { value: { format: 'eps-job-bundle', version: 1, definition: {}, resources: ['bad'] }, message: 'bundle.resources[0] must be an object' },
    ]
    for (const [index, item] of badShapes.entries()) {
      const file = join(configDir, `bad-shape-${index}.json`)
      writeFileSync(file, JSON.stringify(item.value))
      const res = await cli(['job', 'resource', 'import', '--file', file, '--code', 'cli-imported'], env)
      expect(res.code, `bad shape ${index}`).not.toBe(0)
      expect(res.stderr).toContain(item.message)
    }
    expect(fake.requests.length).toBe(before)
  })

  it('import passes through server errors with status/code/hints without echoing bundle content', async () => {
    const marker = 'private-resource-content-marker'
    const bundle = {
      ...EXPORT_BUNDLE,
      resources: [{ ...EXPORT_BUNDLE.resources[0], content: marker }],
    }
    const bundleFile = join(configDir, 'error.bundle.json')
    writeFileSync(bundleFile, JSON.stringify(bundle))

    const previewError = await cli(
      ['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-preview-error'],
      env,
    )
    expect(previewError.code).not.toBe(0)
    expect(previewError.stderr).toContain('Request failed (422) [job_resource_validation_failed]: Invalid bundle resources')
    expect(previewError.stderr).not.toContain(marker)

    const applyError = await cli(
      ['job', 'resource', 'import', '--file', bundleFile, '--code', 'cli-existing', '--apply'],
      env,
    )
    expect(applyError.code).not.toBe(0)
    expect(applyError.stderr).toContain('Request failed (409) [conflict]: Jobs already exist: cli-existing')
    expect(applyError.stderr).toContain('Choose a different --code; job "cli-existing" already exists.')
    expect(applyError.stderr).not.toContain(marker)
  })

  it('archive list and restore use the global resource archive endpoints', async () => {
    const all = await json(['job', 'resource', 'archive', 'list'])
    expect(all).toMatchObject({ total: 2 })
    expect(all.items.map((item: any) => item.id)).toEqual(['arc-1', 'arc-2'])
    let request = fake.requests.at(-1)!
    expect(request.method).toBe('GET')
    expect(request.path).toBe('/api/jobs/resource-archives')

    const filtered = await json(['job', 'resource', 'archive', 'list', '--job', 'cli-job'])
    expect(filtered.items.map((item: any) => item.id)).toEqual(['arc-1'])
    expect(filtered.total).toBe(1)
    expect(fake.requests.at(-1)!.path).toBe('/api/jobs/resource-archives')

    const restored = await json(['job', 'resource', 'archive', 'restore', 'arc-1'])
    expect(restored).toEqual({ restored: 'arc-1', jobCode: 'cli-job' })
    request = fake.requests.at(-1)!
    expect(request.method).toBe('POST')
    expect(request.path).toBe('/api/jobs/resource-archives/arc-1/restore')
    expect(JSON.parse(request.body)).toEqual({})
  })
})
