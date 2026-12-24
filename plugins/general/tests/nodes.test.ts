import { describe, expect, it } from 'vitest'
import { castValue, glueOutputsFromConfig, noopOutputsFromConfig } from '../src/index.js'
import { makeHost } from './helpers.js'
import { definitionOf } from './helpers.js'

describe('general.noop', () => {
  it('returns the configured output object directly (dynamic outputs) and logs the message', async () => {
    const host = await makeHost()
    const result = await host.runNode('general.noop', { message: 'hello', output: { a: 1, b: { c: true } } })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({ a: 1, b: { c: true } })
    expect(result.logs.join('\n')).toContain('hello')
    await host.dispose()
  })

  it('wraps scalar/array outputs as { value } and falls back to message/null', async () => {
    const host = await makeHost()
    expect((await host.runNode('general.noop', { output: [1, 2] })).output).toEqual({ value: [1, 2] })
    expect((await host.runNode('general.noop', { output: 'x' })).output).toEqual({ value: 'x' })
    expect((await host.runNode('general.noop', { output: 0 })).output).toEqual({ value: 0 })
    expect((await host.runNode('general.noop', { output: {} })).output).toEqual({ value: {} })
    expect((await host.runNode('general.noop', { message: 'only message' })).output).toEqual({ value: 'only message' })
    expect((await host.runNode('general.noop', {})).output).toEqual({ value: null })
    await host.dispose()
  })

  it('sleeps cooperatively and is cancellable via AbortSignal', async () => {
    const host = await makeHost()
    const started = Date.now()
    const result = await host.runNode('general.noop', { sleep_seconds: 0.02, output: { ok: true } })
    expect(result.status).toBe('success')
    expect(Date.now() - started).toBeGreaterThanOrEqual(15)
    const controller = new AbortController()
    const pending = host.runNode('general.noop', { sleep_seconds: 5 }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    const aborted = await pending
    expect(aborted.status).toBe('failed')
    expect(aborted.error).toContain('取消')
    // Already aborted signal fails immediately.
    const pre: AbortController = new AbortController()
    pre.abort()
    const immediate = await host.runNode('general.noop', { sleep_seconds: 5 }, { signal: pre.signal })
    expect(immediate.status).toBe('failed')
    expect(noopOutputsFromConfig({ output: { x: 1 } })).toEqual(['x'])
    await host.dispose()
  })
})

describe('general.condition', () => {
  it('matches rules by dot path and outputs only _branch/_value', async () => {
    const host = await makeHost({ params: { env: 'prod', items: [{ name: 'first' }, { name: 'second' }], count: 5 } })
    const rules = [
      { op: 'eq', value: 'dev', branch: 'dev' },
      { op: 'eq', value: 'prod', branch: 'prod' },
    ]
    const hit = await host.runNode('general.condition', { key: 'params.env', rules, default_branch: 'other' })
    expect(hit.status).toBe('success')
    expect(hit.output).toEqual({ _branch: 'prod', _value: 'prod' })
    expect(Object.keys(hit.output as object).sort()).toEqual(['_branch', '_value'])

    const fallback = await host.runNode('general.condition', { key: 'params.env', rules: [], default_branch: 'fallback' })
    expect(fallback.output).toEqual({ _branch: 'fallback', _value: 'prod' })
    const noDefault = await host.runNode('general.condition', { key: 'params.env', rules: [{ value: 'nope', branch: 'x' }] })
    expect(noDefault.output).toEqual({ _branch: null, _value: 'prod' })
    const arrayKey = await host.runNode('general.condition', { key: 'params.items.1.name', rules: [{ value: 'second', branch: 'second' }] })
    expect(arrayKey.output).toEqual({ _branch: 'second', _value: 'second' })
    const upstream = await host.runNode('general.condition', { key: 'A._result.status', rules: [{ value: 'ok', branch: 'good' }] }, { upstream: { A: { _result: { status: 'ok' } } } })
    expect(upstream.output).toEqual({ _branch: 'good', _value: 'ok' })
    const vars = await host.runNode('general.condition', { key: 'data.items.0.id', rules: [{ value: 7, branch: 'seven' }] }, { variables: { data: { items: [{ id: 7 }] } } })
    expect(vars.output).toEqual({ _branch: 'seven', _value: 7 })
    await host.dispose()
  })

  it('supports every legacy operator with documented semantics', async () => {
    const host = await makeHost({ params: { env: 'production', text: 'hello-world', list: [1, 'two', { k: 1 }], count: 10, empty: '' } })
    const check = async (key: string, rule: Record<string, unknown>): Promise<string | null> => {
      const result = await host.runNode('general.condition', { key, rules: [rule], default_branch: null })
      expect(result.status).toBe('success')
      return (result.output as { _branch: string | null })._branch
    }
    // eq is loose: number and numeric string match.
    expect(await check('params.count', { op: 'eq', value: '10', branch: 'yes' })).toBe('yes')
    expect(await check('params.count', { op: 'eq', value: 10, branch: 'yes' })).toBe('yes')
    expect(await check('params.count', { op: 'ne', value: '11', branch: 'yes' })).toBe('yes')
    expect(await check('params.env', { op: 'in', value: ['dev', 'production'], branch: 'yes' })).toBe('yes')
    expect(await check('params.env', { op: 'in', value: ['dev'], branch: 'yes' })).toBeNull()
    expect(await check('params.text', { op: 'contains', value: 'world', branch: 'yes' })).toBe('yes')
    expect(await check('params.text', { op: 'contains', value: 'nope', branch: 'yes' })).toBeNull()
    expect(await check('params.count', { op: 'gt', value: 9, branch: 'yes' })).toBe('yes')
    expect(await check('params.count', { op: 'gte', value: 10, branch: 'yes' })).toBe('yes')
    expect(await check('params.count', { op: 'lt', value: 10, branch: 'yes' })).toBeNull()
    expect(await check('params.count', { op: 'lte', value: 10, branch: 'yes' })).toBe('yes')
    expect(await check('params.text', { op: 'regex', value: 'lo-wor', branch: 'yes' })).toBe('yes')
    expect(await check('params.text', { op: 'regex', value: '^world', branch: 'yes' })).toBeNull()
    expect(await check('params.env', { op: 'truthy', branch: 'yes' })).toBe('yes')
    expect(await check('params.empty', { op: 'truthy', branch: 'yes' })).toBeNull()
    expect(await check('params.empty', { op: 'falsy', branch: 'yes' })).toBe('yes')
    // Default op is eq, missing branch value compares to undefined.
    expect(await check('params.env', { value: 'production', branch: 'yes' })).toBe('yes')
    // Array/object members are compared structurally.
    expect(await check('params.list', { op: 'contains', value: { k: 1 }, branch: 'yes' })).toBe('yes')
    // Multiple rules: first match wins; null/empty branches are preserved.
    const multi = await host.runNode('general.condition', {
      key: 'params.count',
      rules: [
        { op: 'gt', value: 100, branch: 'high' },
        { op: 'gte', value: 10, branch: '' },
        { op: 'eq', value: 10, branch: 'later' },
      ],
      default_branch: 'default',
    })
    expect(multi.output).toEqual({ _branch: '', _value: 10 })
    const nullRule = await host.runNode('general.condition', { key: 'params.count', rules: [{ value: 10, branch: null }], default_branch: 'fallback' })
    expect(nullRule.output).toEqual({ _branch: null, _value: 10 })
    await host.dispose()
  })

  it('validates rules: warnings for no branches, errors for duplicates and bad operands', async () => {
    const host = await makeHost()
    const warn = await host.validateNode('general.condition', { key: 'params.x', rules: [] })
    expect(warn.map((item) => item.code)).toContain('condition-no-branch')
    expect(warn.every((item) => item.level === 'warning')).toBe(true)
    const noDefault = await host.validateNode('general.condition', { key: 'params.x', rules: [] })
    expect(noDefault.some((item) => item.level === 'warning')).toBe(true)
    const okDefault = await host.validateNode('general.condition', { key: 'params.x', rules: [], default_branch: 'd' })
    expect(okDefault).toEqual([])
    const okRule = await host.validateNode('general.condition', {
      key: 'params.x',
      rules: [
        { op: 'eq', value: 1, branch: 'a' },
        { op: 'in', value: [1, 2], branch: 'b' },
        { op: 'gt', value: 3, branch: 'c' },
        { op: 'regex', value: '^x', branch: 'd' },
        { op: 'truthy', branch: 'e' },
        { branch: 'f' },
      ],
    })
    expect(okRule).toEqual([])
    const dup = await host.validateNode('general.condition', { key: 'params.x', rules: [{ value: 1, branch: 'a' }, { value: 2, branch: 'a' }] })
    expect(dup.map((item) => item.code)).toContain('invalid-condition-config')
    expect(dup[0].message).toContain('重复')
    const badIn = await host.validateNode('general.condition', { key: 'params.x', rules: [{ op: 'in', value: 'abc', branch: 'a' }] })
    expect(badIn[0].message).toContain('数组')
    const badGt = await host.validateNode('general.condition', { key: 'params.x', rules: [{ op: 'gt', value: '5', branch: 'a' }] })
    expect(badGt[0].message).toContain('数字')
    const badRegex = await host.validateNode('general.condition', { key: 'params.x', rules: [{ op: 'regex', value: '(', branch: 'a' }] })
    expect(badRegex[0].message).toContain('正则')
    const badOp = await host.validateNode('general.condition', { key: 'params.x', rules: [{ op: 'wat', value: 1, branch: 'a' }] })
    expect(badOp[0].message).toContain('不支持')
    // Schema-level checks: required fields and unknown fields.
    const missing = await host.runNode('general.condition', { rules: [] })
    expect(missing.status).toBe('failed')
    const unknown = await host.runNode('general.condition', { key: 'params.x', rules: [], extra: 1 })
    expect(unknown.status).toBe('failed')
    // Operator alias support for legacy configs.
    const alias = await host.runNode('general.condition', { key: 'params.x', rules: [{ op: '==', value: 'v', branch: 'alias' }] }, { params: { x: 'v' } })
    expect(alias.output).toEqual({ _branch: 'alias', _value: 'v' })
    expect(definitionOf('general.condition').sideEffects).toBe(false)
    await host.dispose()
  })

  it('accepts the selector/branches config shape and returns a top-level branch', async () => {
    const config = {
      selector: 'params.send_card',
      compare: 'eq',
      value: false,
      branches: [{ name: 'skip-send', selector: 'params.send_card', compare: 'eq', value: false, output: { decision: 'skip' } }],
      defaultBranch: 'send',
      defaultOutput: { decision: 'send' },
    }
    const host = await makeHost({ params: { send_card: false } })
    expect(await host.validateNode('general.condition', config)).toEqual([])
    const hit = await host.runNode('general.condition', config)
    expect(hit.status).toBe('success')
    expect(hit.output).toMatchObject({
      branch: 'skip-send',
      _branch: 'skip-send',
      decision: 'skip',
      data: { decision: 'skip' },
      value: { decision: 'skip' },
    })
    const fallback = await host.runNode('general.condition', config, { params: { send_card: true } })
    expect(fallback.output).toMatchObject({
      branch: 'send',
      _branch: 'send',
      decision: 'send',
      data: { decision: 'send' },
      value: { decision: 'send' },
    })
    const noDefault = await host.runNode(
      'general.condition',
      { selector: 'params.send_card', compare: 'eq', value: false, branches: [{ name: 'only-false', value: false, branch: 'fallback-name' }] },
      { params: { send_card: true } },
    )
    expect(noDefault.status).toBe('success')
    expect(noDefault.output).toMatchObject({ branch: null, _branch: null, data: null, value: null })
    // Branch name alias + per-branch value override + no output payload.
    const alias = await host.runNode(
      'general.condition',
      { selector: 'params.n', branches: [{ name: 'big', compare: 'gt', value: 5 }, { branch: 'small', compare: 'lte', value: 5 }] },
      { params: { n: 10 } },
    )
    expect((alias.output as Record<string, unknown>).branch).toBe('big')
    // Mixed shapes and malformed branches are rejected by validate().
    const mixed = await host.validateNode('general.condition', { ...config, key: 'params.x', rules: [] })
    expect(mixed[0]?.message).toContain('混用')
    const empty = await host.validateNode('general.condition', { selector: 'params.x', branches: [] })
    expect(empty.some((item) => item.level === 'warning')).toBe(true)
    const dup = await host.validateNode('general.condition', { selector: 'params.x', branches: [{ name: 'a', value: 1 }, { name: 'a', value: 2 }] })
    expect(dup.some((item) => item.message.includes('重复'))).toBe(true)
    const badIn = await host.validateNode('general.condition', { selector: 'params.x', branches: [{ name: 'a', compare: 'in', value: 'x' }] })
    expect(badIn.some((item) => item.message.includes('数组'))).toBe(true)
    // Unknown top-level keys are still rejected by the schema.
    const unknown = await host.runNode('general.condition', { ...config, extraField: 1 }, { params: { send_card: false } })
    expect(unknown.status).toBe('failed')
    await host.dispose()
  })
})

describe('general.glue', () => {
  const scope = {
    params: { env: 'prod', count: '3', flag: 'yes', payload: '{"x":1}' },
    upstream: { A: { _result: { rows: [1, 2], id: 7, status: 'ok' } }, B: { ok: true } },
  }

  it('applies rename → extract → cast → template → keep_only on the flat scope', async () => {
    const host = await makeHost(scope)
    const result = await host.runNode('general.glue', {
      rename: { renamed: 'env' },
      extract: { rows: 'A._result.rows', missing: 'A.no.such', env: 'params.env' },
      cast: { count: 'int', flag: 'bool', payload: 'json', rows: 'str' },
      template: { label: '${params.env}-${A._result.id}' },
      keep_only: ['renamed', 'rows', 'missing', 'env', 'count', 'flag', 'payload', 'label'],
    })
    expect(result.status).toBe('success')
    expect(result.output).toEqual({
      renamed: 'prod',
      rows: '[1,2]',
      missing: null,
      env: 'prod',
      count: 3,
      flag: true,
      payload: { x: 1 },
      label: 'prod-7',
    })
    await host.dispose()
  })

  it('returns the merged scope unchanged when no transform is configured', async () => {
    const host = await makeHost(scope)
    const result = await host.runNode('general.glue', {})
    expect(result.status).toBe('success')
    expect(result.output).toMatchObject({
      env: 'prod',
      count: '3',
      A: scope.upstream.A,
      B: scope.upstream.B,
    })
    await host.dispose()
  })

  it('extract lets the original scope win over same-named keys; missing paths become null', async () => {
    const host = await makeHost(scope)
    const result = await host.runNode('general.glue', {
      extract: { env: 'A._result.status', only: 'A._result.id' },
      keep_only: ['env', 'only'],
    })
    expect(result.output).toEqual({ env: 'prod', only: 7 })
    await host.dispose()
  })

  it('cast helpers cover int/float/str/bool/json edge cases and errors', () => {
    expect(castValue('int', '42')).toBe(42)
    expect(castValue('int', 3.9)).toBe(3)
    expect(castValue('float', '3.5')).toBe(3.5)
    expect(castValue('str', 12)).toBe('12')
    expect(castValue('str', { a: 1 })).toBe('{"a":1}')
    expect(castValue('bool', 'true')).toBe(true)
    expect(castValue('bool', 'YES')).toBe(true)
    expect(castValue('bool', '是')).toBe(true)
    expect(castValue('bool', '0')).toBe(false)
    expect(castValue('bool', 'false')).toBe(false)
    expect(castValue('bool', '')).toBe(false)
    expect(castValue('bool', ' TRUE ')).toBe(true)
    expect(() => castValue('bool', 'maybe')).toThrow('cast bool')
    expect(castValue('json', '{"a":1}')).toEqual({ a: 1 })
    expect(() => castValue('int', 'abc')).toThrow()
    expect(() => castValue('json', '{bad')).toThrow()
    expect(() => castValue('nope', 1)).toThrow()
    expect(glueOutputsFromConfig({ keep_only: ['a', 'b', 'a'] })).toEqual(['a', 'b'])
    expect(glueOutputsFromConfig({ extract: { x: 'params.x' }, rename: { y: 'env' }, template: { z: 't' }, cast: { w: 'int' } })).toEqual(['y', 'x', 'z', 'w'])
    expect(glueOutputsFromConfig({})).toEqual([])
  })

  it('validation reports malformed maps, cast types and keep_only', async () => {
    const host = await makeHost(scope)
    expect(await host.validateNode('general.glue', { rename: { a: 'env' }, extract: { x: 'A._result.id' }, cast: { x: 'int' }, template: { t: 'x' }, keep_only: ['a'] })).toEqual([])
    const bad = await host.validateNode('general.glue', { rename: 'x', extract: { a: 1 }, cast: { a: 'nope' }, keep_only: 'a' })
    const messages = bad.map((item) => item.message).join('\n')
    expect(messages).toContain('rename 必须是对象')
    expect(messages).toContain('extract.a')
    expect(messages).toContain('cast.a')
    expect(messages).toContain('keep_only')
    const failedCast = await host.runNode('general.glue', { cast: { count: 'int' } }, { params: { count: 'not-number' } })
    expect(failedCast.status).toBe('failed')
    expect(failedCast.error).toContain('cast int')
    expect(definitionOf('general.glue').sideEffects).toBe(false)
    await host.dispose()
  })
})
