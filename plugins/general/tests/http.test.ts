import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeHost } from './helpers.js'
import { definitionOf } from './helpers.js'

interface RecordedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

let server: Server
let baseUrl = ''
let hits = 0
const recorded: RecordedRequest[] = []

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const body = await readBody(request)
      hits += 1
      recorded.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body })
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/json') {
        response.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-123', 'x-log-id': 'log-456' })
        response.end(JSON.stringify({ ok: true, request_id: 'body-req', log_id: 'body-log' }))
        return
      }
      if (url.pathname === '/json-body-ids') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ request_id: 'body-req', log_id: 'body-log' }))
        return
      }
      if (url.pathname === '/echo') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ method: request.method, headers: request.headers, body, query: Object.fromEntries(url.searchParams) }))
        return
      }
      if (url.pathname === '/text') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('plain text')
        return
      }
      if (url.pathname === '/status/404') {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: 'not found' }))
        return
      }
      if (url.pathname === '/status/201') {
        response.writeHead(201, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ created: true }))
        return
      }
      if (url.pathname === '/slow') {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ slow: true }))
        }, 200)
        return
      }
      if (url.pathname === '/redirect') {
        const target = url.searchParams.get('to') ?? '/echo'
        response.writeHead(302, { location: target })
        response.end()
        return
      }
      if (url.pathname === '/target') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ url: request.url, headers: request.headers }))
        return
      }
      if (url.pathname === '/large') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('x'.repeat(4096))
        return
      }
      if (url.pathname === '/large-chunked') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        for (let i = 0; i < 4; i += 1) response.write('x'.repeat(1024))
        response.end()
        return
      }
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ message: 'unexpected' }))
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('general.http_request', () => {
  it('previews without network by default (test_method=SKIP) and redacts sensitive headers', async () => {
    const host = await makeHost()
    const before = hits
    const result = await host.runNode('general.http_request', {
      method: 'POST',
      url: `${baseUrl}/echo`,
      headers: { Authorization: 'Bearer secret-token', Cookie: 'a=b', 'X-Custom': 'visible', 'X-Api-Key': 'key' },
      query: { a: '1', tags: ['x', 'y'], nested: { k: 1 } },
      body: { hello: 'world' },
    })
    expect(result.status).toBe('success')
    expect(hits).toBe(before)
    const preview = result.output as Record<string, any>
    expect(preview).toMatchObject({
      dryRun: true,
      method: 'POST',
      bodyType: 'json',
      hasBody: true,
      test_method: 'SKIP',
    })
    expect(preview.url).toContain('/echo?')
    expect(preview.url).toContain('a=1')
    expect(preview.url).toContain('tags=x')
    expect(preview.url).toContain('tags=y')
    expect(preview.headers).toEqual({ Authorization: '***', Cookie: '***', 'X-Custom': 'visible', 'X-Api-Key': '***' })
    expect(preview.query).toEqual({ a: '1', tags: ['x', 'y'], nested: { k: 1 } })
    await host.dispose()
  })

  it('test_method GET/HEAD performs a real safe probe in the test channel', async () => {
    const host = await makeHost()
    const before = hits
    const probe = await host.runNode('general.http_request', {
      method: 'POST',
      url: `${baseUrl}/json`,
      headers: { Authorization: 'Bearer secret' },
      body: { ignored: true },
      test_method: 'GET',
    })
    expect(probe.status).toBe('success')
    expect(hits).toBe(before + 1)
    const output = probe.output as Record<string, unknown>
    expect(output).toMatchObject({
      status: 200,
      json: { ok: true, request_id: 'body-req', log_id: 'body-log' },
      request_id: 'req-123',
      log_id: 'log-456',
    })
    expect(typeof output.body).toBe('string')
    expect(typeof output.url).toBe('string')
    expect(typeof output.elapsed_ms).toBe('number')
    expect(recorded[recorded.length - 1]).toMatchObject({ method: 'GET', url: '/json' })
    expect(recorded[recorded.length - 1]!.body).toBe('')

    const head = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, test_method: 'head' })
    expect(head.status).toBe('success')
    expect((head.output as Record<string, unknown>).status).toBe(200)
    expect(recorded[recorded.length - 1]!.method).toBe('HEAD')
    await host.dispose()
  })

  it('test_mode GET probe returns ok:false on network failure or invalid config', async () => {
    const host = await makeHost()
    const badUrl = await host.runNode('general.http_request', { method: 'GET', url: 'ftp://example.test/x', test_method: 'GET' })
    expect(badUrl.status).toBe('failed')
    expect(badUrl.dryRun?.ok).toBe(false)
    const unreachable = await host.runNode('general.http_request', { method: 'GET', url: 'http://127.0.0.1:1/nope', test_method: 'GET' })
    expect(unreachable.status).toBe('failed')
    expect(unreachable.dryRun?.ok).toBe(false)
    const unsupported = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, test_method: 'POST' })
    expect(unsupported.map((item) => item.code)).toContain('invalid-http-config')
    expect(unsupported[0].message).toContain('test_method')
    await host.dispose()
  })

  it('executes real POST requests with JSON body, query and trace headers', async () => {
    const host = await makeHost()
    const result = await host.runNode(
      'general.http_request',
      {
        method: 'POST',
        url: `${baseUrl}/json`,
        headers: { 'X-Custom': 'yes' },
        query: { q: 'search', tag: ['a', 'b'], obj: { k: 1 } },
        body: { hello: 'world' },
      },
      { mode: 'real' },
    )
    expect(result.status).toBe('success')
    const output = result.output as Record<string, unknown>
    expect(Object.keys(output).sort()).toEqual(['body', 'elapsed_ms', 'json', 'log_id', 'request_id', 'status', 'url'])
    expect(output).toMatchObject({
      status: 200,
      json: { ok: true, request_id: 'body-req', log_id: 'body-log' },
      request_id: 'req-123',
      log_id: 'log-456',
      url: `${baseUrl}/json?q=search&tag=a&tag=b&obj=%7B%22k%22%3A1%7D`,
    })
    // Real POST went to /echo in the next call.
    const echo = await host.runNode(
      'general.http_request',
      {
        method: 'POST',
        url: `${baseUrl}/echo`,
        headers: { 'X-Custom': 'yes' },
        query: { q: '1' },
        body: { hello: 'world' },
      },
      { mode: 'real' },
    )
    expect(echo.status).toBe('success')
    const echoJson = (echo.output as Record<string, any>).json
    expect(echoJson.method).toBe('POST')
    expect(echoJson.query).toEqual({ q: '1' })
    expect(echoJson.headers['content-type']).toBe('application/json')
    expect(echoJson.headers['x-custom']).toBe('yes')
    expect(JSON.parse(echoJson.body)).toEqual({ hello: 'world' })
    expect((echo.output as Record<string, unknown>).request_id).toBe('')
    expect((echo.output as Record<string, unknown>).log_id).toBe('')
    // Trace ids fall back to response JSON fields when headers are absent.
    const bodyIds = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/json-body-ids` }, { mode: 'real' })
    expect(bodyIds.output).toMatchObject({ request_id: 'body-req', log_id: 'body-log' })
    await host.dispose()
  })

  it('sends string bodies raw and object bodies as JSON; supports raw_body override', async () => {
    const host = await makeHost()
    const raw = await host.runNode(
      'general.http_request',
      { method: 'POST', url: `${baseUrl}/echo`, body: 'raw string body' },
      { mode: 'real' },
    )
    const rawJson = (raw.output as Record<string, any>).json
    expect(rawJson.body).toBe('raw string body')
    expect(rawJson.headers['content-type']).not.toBe('application/json')

    const flagged = await host.runNode(
      'general.http_request',
      { method: 'POST', url: `${baseUrl}/echo`, body: '{"raw":true}', raw_body: true },
      { mode: 'real' },
    )
    expect((flagged.output as Record<string, any>).json.body).toBe('{"raw":true}')
    expect((flagged.output as Record<string, any>).json.headers['content-type']).not.toBe('application/json')

    const rawOverride = await host.runNode(
      'general.http_request',
      { method: 'PUT', url: `${baseUrl}/echo`, raw_body: 'override-body' },
      { mode: 'real' },
    )
    expect((rawOverride.output as Record<string, any>).json.body).toBe('override-body')
    expect((rawOverride.output as Record<string, any>).json.method).toBe('PUT')
    await host.dispose()
  })

  it('does not reject non-2xx by default; enforces expect_status only when configured', async () => {
    const host = await makeHost()
    const notFound = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/status/404` }, { mode: 'real' })
    expect(notFound.status).toBe('success')
    expect(notFound.output).toMatchObject({ status: 404, json: { message: 'not found' } })

    const rejected = await host.runNode(
      'general.http_request',
      { method: 'GET', url: `${baseUrl}/status/404`, expect_status: 200 },
      { mode: 'real' },
    )
    expect(rejected.status).toBe('failed')
    expect(rejected.error).toContain('expect_status')
    expect(rejected.error).toContain('404')

    for (const expectStatus of [404 as const, [200, 404], '404', '400-499', '4xx', '200,404']) {
      const result = await host.runNode(
        'general.http_request',
        { method: 'GET', url: `${baseUrl}/status/404`, expect_status: expectStatus },
        { mode: 'real' },
      )
      expect(result.status, JSON.stringify(expectStatus)).toBe('success')
    }
    const created = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/status/201`, expect_status: [200] }, { mode: 'real' })
    expect(created.status).toBe('failed')
    const createdOk = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/status/201`, expect_status: 201 }, { mode: 'real' })
    expect(createdOk.status).toBe('success')
    const badSpec = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/status/201`, expect_status: 'abc' })
    expect(badSpec[0]?.message).toContain('expect_status')
    await host.dispose()
  })

  it('parses JSON responses and keeps body text when parsing fails or is disabled', async () => {
    const host = await makeHost()
    const text = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/text` }, { mode: 'real' })
    expect(text.output).toMatchObject({ status: 200, body: 'plain text', json: null })
    const disabled = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, parse_json: false }, { mode: 'real' })
    expect((disabled.output as Record<string, any>).json).toBeNull()
    expect(typeof (disabled.output as Record<string, any>).body).toBe('string')
    const parsedDisabledText = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/text`, parse_json: true }, { mode: 'real' })
    expect((parsedDisabledText.output as Record<string, any>).json).toBeNull()
    expect((parsedDisabledText.output as Record<string, any>).body).toBe('plain text')
    await host.dispose()
  })

  it('reports timeout, abort and network errors as failures', async () => {
    const host = await makeHost()
    const timeout = await host.runNode(
      'general.http_request',
      { method: 'GET', url: `${baseUrl}/slow`, timeout_seconds: 0.05 },
      { mode: 'real' },
    )
    expect(timeout.status).toBe('failed')
    expect(timeout.error).toContain('超时')
    const controller = new AbortController()
    const pending = host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/slow` }, { mode: 'real', signal: controller.signal })
    setTimeout(() => controller.abort(), 15)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    const network = await host.runNode('general.http_request', { method: 'GET', url: 'http://127.0.0.1:1/nope' }, { mode: 'real' })
    expect(network.status).toBe('failed')
    expect(network.error).toContain('HTTP 请求失败')
    await host.dispose()
  })

  it('validates method/url/body/protocol and rejects unknown config fields', async () => {
    const host = await makeHost()
    expect(await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/json` })).toEqual([])
    const badProtocol = await host.validateNode('general.http_request', { method: 'GET', url: 'ftp://x' })
    expect(badProtocol[0]?.message).toContain('http/https')
    const getBody = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, body: { a: 1 } })
    expect(getBody[0]?.message).toContain('GET')
    const badMethod = await host.validateNode('general.http_request', { method: 'BAD METHOD', url: `${baseUrl}/json` })
    expect(badMethod[0]?.message).toContain('HTTP 方法')
    const unknown = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, removedLegacyField: true })
    expect(unknown.status).toBe('failed')
    expect(unknown.error).toContain('not an allowed property')
    const missing = await host.runNode('general.http_request', { method: 'GET' })
    expect(missing.status).toBe('failed')
    expect(definitionOf('general.http_request').sideEffects).toBe(true)
    await host.dispose()
  })
  it('applies auth from secrets (bearer/basic/header/query), masks previews and fails on missing secrets', async () => {
    const host = await makeHost({ secrets: { api_token: 'tok-123', user_name: 'alice', user_pass: 's3cret', header_key: 'hk-9', query_key: 'qk-7' } })
    const call = async (auth: Record<string, unknown>) => {
      const result = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/echo`, auth }, { mode: 'real' })
      expect(result.status).toBe('success')
      return (result.output as Record<string, any>).json
    }
    expect((await call({ type: 'bearer', secret: 'api_token' })).headers.authorization).toBe('Bearer tok-123')
    expect((await call({ type: 'basic', username_secret: 'user_name', password_secret: 'user_pass' })).headers.authorization).toBe(`Basic ${Buffer.from('alice:s3cret').toString('base64')}`)
    expect((await call({ type: 'header', secret: 'header_key', header_name: 'X-Api-Key', prefix: 'k_' })).headers['x-api-key']).toBe('k_hk-9')
    expect((await call({ type: 'query', secret: 'query_key', query_name: 'key', prefix: 'p_' })).query).toEqual({ key: 'p_qk-7' })
    const preview = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/echo`, auth: { type: 'bearer', secret: 'api_token' } })
    expect(preview.status).toBe('success')
    expect((preview.output as Record<string, any>).auth.type).toBe('bearer')
    expect(JSON.stringify(preview.output)).not.toContain('tok-123')
    const missing = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/echo`, auth: { type: 'bearer', secret: 'no_such_secret' } }, { mode: 'real' })
    expect(missing.status).toBe('failed')
    expect(missing.error).toContain('no_such_secret')
    const invalid = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/echo`, auth: { type: 'basic' } })
    expect(invalid.some((issue) => issue.message.includes('auth.username_secret'))).toBe(true)
    await host.dispose()
  })

  it('redacts query auth/userinfo from logs, previews and output.url, and strips auth headers on cross-origin redirects', async () => {
    const targetRecorded: Array<{ url: string; headers: IncomingMessage['headers'] }> = []
    const target = createServer((request: IncomingMessage, response: ServerResponse) => {
      targetRecorded.push({ url: request.url ?? '', headers: request.headers })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
    const targetPort = (target.address() as AddressInfo).port
    try {
      const host = await makeHost({ secrets: { query_key: 'qk-secret-123', header_key: 'hk-secret-456' } })
      const real = await host.runNode('general.http_request', {
        method: 'POST',
        url: `${baseUrl}/echo?keep=1`,
        auth: { type: 'query', secret: 'query_key', query_name: 'custom_token' },
        body: { a: 1 },
      }, { mode: 'real' })
      expect(real.status).toBe('success')
      expect(real.logs.join('\n')).not.toContain('qk-secret-123')
      expect((real.output as Record<string, any>).url).toContain('custom_token=')
      expect((real.output as Record<string, any>).url).not.toContain('qk-secret-123')
      expect((real.output as Record<string, any>).json.query).toMatchObject({ keep: '1', custom_token: 'qk-secret-123' })

      const preview = await host.runNode('general.http_request', {
        method: 'GET',
        url: `${baseUrl}/echo`,
        auth: { type: 'query', secret: 'query_key', query_name: 'custom_token' },
        test_method: 'GET',
      })
      expect(preview.status).toBe('success')
      expect((preview.output as Record<string, any>).url).not.toContain('qk-secret-123')
      expect(preview.logs.join('\n')).not.toContain('qk-secret-123')

      const skip = await host.runNode('general.http_request', {
        method: 'GET',
        url: `http://alice:super-pass@127.0.0.1:${new URL(baseUrl).port}/echo`,
        test_method: 'SKIP',
      })
      expect(skip.status).toBe('success')
      expect(JSON.stringify(skip.output)).not.toContain('alice')
      expect(JSON.stringify(skip.output)).not.toContain('super-pass')

      const targetUrl = `http://127.0.0.1:${targetPort}/steal?keep=1&token=query-secret`
      const redirect = await host.runNode('general.http_request', {
        method: 'GET',
        url: `${baseUrl}/redirect?to=${encodeURIComponent(targetUrl)}`,
        headers: { Authorization: 'Bearer user-token', Cookie: 'session=abc', 'X-Api-Key': 'user-key', 'X-Custom': 'visible' },
        auth: { type: 'header', secret: 'header_key', header_name: 'X-Auth-Key' },
      }, { mode: 'real' })
      expect(redirect.status).toBe('success')
      expect(targetRecorded).toHaveLength(1)
      const received = targetRecorded[0]!
      expect(received.headers.authorization).toBeUndefined()
      expect(received.headers.cookie).toBeUndefined()
      expect(received.headers['x-api-key']).toBeUndefined()
      expect(received.headers['x-auth-key']).toBeUndefined()
      expect(received.headers['x-custom']).toBe('visible')
      expect(received.url).not.toContain('token=')
      expect(received.url).toContain('keep=1')
      await host.dispose()
    } finally {
      await new Promise<void>((resolve) => target.close(() => resolve()))
    }
  })

  it('enforces max_response_bytes for content-length and streamed bodies without leaking query secrets', async () => {
    const host = await makeHost({ secrets: { query_key: 'qk-size-secret' } })
    const baseConfig = { method: 'GET', auth: { type: 'query', secret: 'query_key', query_name: 'custom_token' } }
    const allowed = await host.runNode('general.http_request', { ...baseConfig, url: `${baseUrl}/large`, max_response_bytes: 8192 }, { mode: 'real' })
    expect(allowed.status).toBe('success')
    expect(((allowed.output as Record<string, any>).body as string).length).toBe(4096)
    for (const path of ['/large', '/large-chunked']) {
      const limited = await host.runNode('general.http_request', { ...baseConfig, url: `${baseUrl}${path}`, max_response_bytes: 1500 }, { mode: 'real' })
      expect(limited.status).toBe('failed')
      expect(limited.error).toContain('max_response_bytes')
      expect(limited.error).not.toContain('qk-size-secret')
      expect(limited.logs.join('\n')).not.toContain('qk-size-secret')
    }
    const preview = await host.runNode('general.http_request', { method: 'GET', url: `${baseUrl}/json` })
    expect(preview.status).toBe('success')
    expect((preview.output as Record<string, any>).max_response_bytes).toBe(10_000_000)
    const invalid = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, max_response_bytes: 0 })
    expect(invalid.some((issue) => issue.message.includes('max_response_bytes'))).toBe(true)
    const invalidFraction = await host.validateNode('general.http_request', { method: 'GET', url: `${baseUrl}/json`, max_response_bytes: 1.5 })
    expect(invalidFraction.some((issue) => issue.message.includes('max_response_bytes'))).toBe(true)
    await host.dispose()
  })

})
