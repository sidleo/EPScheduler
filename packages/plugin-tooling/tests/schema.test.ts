import { describe, expect, it } from 'vitest'
import { validateConfig, validateJsonSchema, validateNodeConfigSchema } from '../src/schema.js'

describe('json schema subset validator', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['url'],
    properties: {
      url: { type: 'string', minLength: 1, pattern: '^https?://' },
      method: { type: 'string', enum: ['GET', 'POST'] },
      retries: { type: 'integer', minimum: 0, maximum: 5 },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true, maxItems: 3 },
      payload: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
    },
  }

  it('accepts valid configs', () => {
    expect(validateJsonSchema(schema, { url: 'https://example.test', method: 'GET', retries: 2, headers: { a: 'b' }, tags: ['x'], payload: 1 })).toEqual([])
  })

  it('reports missing required fields and unknown properties', () => {
    const errors = validateJsonSchema(schema, { method: 'GET', extra: true })
    expect(errors.map((item) => `${item.path}:${item.message}`)).toEqual(
      expect.arrayContaining([
        'url:is required',
        'extra:is not an allowed property',
      ]),
    )
  })

  it('validates nested values, enums and numeric constraints', () => {
    const errors = validateJsonSchema(schema, {
      url: 'ftp://x',
      method: 'DELETE',
      retries: 9,
      headers: { a: 1 },
      tags: ['x', 'x', 'y', 'z'],
      payload: { nested: true },
    })
    const messages = errors.map((item) => `${item.path}:${item.message}`)
    expect(messages).toEqual(
      expect.arrayContaining([
        'url:must match pattern ^https?://',
        'method:must be one of: "GET", "POST"',
        'retries:must be <= 5',
        'headers.a:must be of type string',
        'tags:must not contain duplicate items',
        'tags:must contain at most 3 items',
        'payload:must match at least one allowed schema',
      ]),
    )
  })

  it('supports allOf / oneOf / not / const / additionalProperties:false', () => {
    expect(validateJsonSchema({ allOf: [{ type: 'number', minimum: 1 }, { type: 'number', maximum: 3 }] }, 2)).toEqual([])
    expect(validateJsonSchema({ allOf: [{ type: 'number', minimum: 1 }, { type: 'number', maximum: 3 }] }, 5)).not.toEqual([])
    expect(validateJsonSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, 'x')).toEqual([])
    expect(validateJsonSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, true)).not.toEqual([])
    expect(validateJsonSchema({ type: 'string', not: { const: 'secret' } }, 'secret')).not.toEqual([])
    expect(validateJsonSchema({ const: 7 }, 7)).toEqual([])
    expect(validateJsonSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } }, { a: 'x', b: 1 })).not.toEqual([])
  })

  it('requires node config schemas to be strict top-level objects', () => {
    expect(
      validateNodeConfigSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a'] }),
    ).toEqual([])
    const issues = validateNodeConfigSchema({
      type: 'array',
      additionalProperties: true,
      properties: { a: true },
      required: ['missing'],
    })
    expect(issues.map((item) => item.code)).toEqual(
      expect.arrayContaining(['config-schema-invalid', 'config-schema-invalid', 'config-schema-invalid', 'config-schema-invalid']),
    )
    expect(issues.filter((item) => item.level === 'error').length).toBeGreaterThanOrEqual(4)
  })

  it('validateConfig returns path-labelled issues', () => {
    const issues = validateConfig(schema, { url: 3 })
    expect(issues[0]).toMatchObject({ level: 'error', code: 'config-invalid', path: 'url' })
  })
})
