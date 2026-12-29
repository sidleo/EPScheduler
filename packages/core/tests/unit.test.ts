import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
  Audit,
  Auth,
  Db,
  Graph,
  NodeRegistry,
  Assets,
  builtinDateVars,
  compareVersionStrings,
  evaluateEdgeCondition,
  isValidTimezone,
  normalizeDraftStrict,
  parsePagination,
  parseScheduleDate,
  parseTemplate,
  redactString,
  runMigrations,
  redactValue,
  resolveTemplateString,
  sanitizeDraft,
  semverSatisfies,
  stableStringify,
  validateJsonSchema,
  zonedTimeToUtc,
  type NodeDefinition,
} from '../src/index.js'
import { evaluateEdgeCondition as evalEdge } from '../src/variables.js'
import { AppError } from '../src/errors.js'

function makeDraft(overrides: Record<string, any> = {}): any {
  return {
    name: 'unit job',
    description: '',
    group: '',
    tags: [],
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 },
    defaultParams: { region: 'east', nested: { code: 'R1' }, flag: true },
    retryNum: 0,
    nodeTimeoutSeconds: 0,
    runTimeoutSeconds: 0,
    graph: {
      nodes: [
        { nodeKey: 'a', typeCode: 't.pure', config: { msg: 'hello' } },
        { nodeKey: 'b', typeCode: 't.pure', config: { msg: 'world' } },
      ],
      edges: [{ fromNodeKey: 'a', toNodeKey: 'b' }],
      hooks: [],
    },
    ...overrides,
  }
}

function makeRegistry(): NodeRegistry {
  const nodes = new NodeRegistry()
  const defs: NodeDefinition[] = [
    {
      code: 't.pure',
      category: 'unit',
      displayName: 'Pure',
      configSchema: { type: 'object', properties: { msg: { type: 'string' } }, additionalProperties: false },
      outputs: ['value'],
      sideEffects: false,
      execute: (input: any) => ({ value: input.config.msg }),
    },
    {
      code: 't.branch',
      category: 'unit',
      displayName: 'Branch',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: () => ({ branch: 'yes', value: 1, data: { k: 2 } }),
    },
    {
      code: 't.hook',
      category: 'unit',
      displayName: 'Hook',
      configSchema: { type: 'object' },
      sideEffects: true,
      execute: () => ({ ok: true }),
    },
    {
      code: 't.strict',
      category: 'unit',
      displayName: 'Strict',
      configSchema: { type: 'object' },
      sideEffects: false,
      execute: () => ({ ok: true }),
      validate: async (config: any) => (config.bad ? [{ level: 'error', code: 'bad_config', message: 'bad is not allowed' }] : []),
    },
  ]
  for (const d of defs) nodes.register(d, { plugin: { name: '@unit/provider', version: '1.2.3' } })
  return nodes
}

describe('json schema subset', () => {
  it('validates types, required, additionalProperties, enum, pattern and combinators', () => {
    const schema = {
      type: 'object',
      required: ['name'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', minLength: 2, pattern: '^[a-z]+$' },
        count: { type: 'integer', minimum: 1, maximum: 10 },
        kind: { enum: ['a', 'b'] },
        list: { type: 'array', items: { type: 'number' }, minItems: 1 },
        maybe: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    }
    expect(validateJsonSchema(schema, { name: 'abc', count: 3, kind: 'a', list: [1], maybe: null })).toEqual([])
    const errors = validateJsonSchema(schema, { name: 'A', count: 0, kind: 'c', list: [], ext: true })
    const paths = errors.map((e) => e.path).sort()
    expect(paths).toContain('name')
    expect(paths).toContain('count')
    expect(paths).toContain('kind')
    expect(paths).toContain('list')
    expect(paths).toContain('ext')
    expect(validateJsonSchema(schema, {}).some((e) => e.path === 'name')).toBe(true)
    expect(validateJsonSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, true).length).toBe(1)
    expect(validateJsonSchema(false, 1).length).toBe(1)
  })
})

describe('templates & variables', () => {
  const builtins = { date: '20260101', now: '2026-01-01T00:00:00.000Z', run: { jobCode: 'j', runSeq: 1 }, job_code: 'j', run_seq: 1 }
  const params = { region: 'east', nested: { code: 'R1' }, flag: true }
  const nodes = { a: { value: 'v1', data: { k: 5, nested: { n: 7 } }, branch: 'yes', _result: [1, 2], rows_affected: 3 } }
  const scope = { params, builtins, nodes, nodeKeys: new Set(['a', 'b']) }

  it('parses templates and preserves whole-string types', () => {
    expect(parseTemplate('x-${a.value}-y').refs).toEqual(['a.value'])
    expect(parseTemplate('${unclosed').error).toContain('unterminated')
    expect(parseTemplate('${bad ref!}').error).toContain('invalid variable reference')
    const parsed = parseTemplate('${params.flag}')
    expect(parsed.refs).toEqual(['params.flag'])
  })

  it('resolves params, default params, builtins, node namespaces and legacy aliases', () => {
    expect(resolveTemplateString('${params.region}', scope)).toBe('east')
    expect(resolveTemplateString('${region}', scope)).toBe('east')
    expect(resolveTemplateString('${params.nested.code}', scope)).toBe('R1')
    expect(resolveTemplateString('${params.flag}', scope)).toBe(true)
    expect(resolveTemplateString('${date}', scope)).toBe('20260101')
    expect(resolveTemplateString('${run.jobCode}', scope)).toBe('j')
    expect(resolveTemplateString('${a.value}', scope)).toBe('v1')
    expect(resolveTemplateString('${a._result}', scope)).toEqual([1, 2])
    expect(resolveTemplateString('${a.data.k}', scope)).toBe(5)
    expect(resolveTemplateString('${a.data.nested.n}', scope)).toBe(7)
    expect(resolveTemplateString('${a.data}', scope)).toEqual(nodes.a.data)
    expect(resolveTemplateString('${a.data}', { ...scope, nodes: { a: { k: 1 } } })).toEqual({ k: 1 })
    expect(resolveTemplateString('${a}', scope)).toEqual(nodes.a)
    expect(resolveTemplateString('p=${params.region}|k=${a.data.k}|w=${a}', scope)).toBe(
      'p=east|k=5|w={"value":"v1","data":{"k":5,"nested":{"n":7}},"branch":"yes","_result":[1,2],"rows_affected":3}',
    )
    expect(resolveTemplateString('escaped \\${a.value}', scope)).toBe('escaped ${a.value}')
    expect(() => resolveTemplateString('${missing}', scope)).toThrow(/unresolved variable/)
  })

  it('params override builtins; legacy _value/_branch fallbacks work', () => {
    const s = { ...scope, params: { ...params, date: 'override' }, nodes: { a: { _value: 'legacy', _branch: 'send' } } }
    expect(resolveTemplateString('${date}', s)).toBe('override')
    expect(resolveTemplateString('${a.value}', s)).toBe('legacy')
    expect(resolveTemplateString('${a.branch}', s)).toBe('send')
    expect(evalEdge('send', { ...s, sourceOutput: s.nodes.a }).ok).toBe(true)
  })

  it('evaluates comparison/logic expressions and legacy branch labels', () => {
    expect(evalEdge('"yes"', { ...scope, sourceOutput: nodes.a }).ok).toBe(true)
    expect(evalEdge('"no"', { ...scope, sourceOutput: nodes.a }).ok).toBe(false)
    expect(evalEdge('yes', { ...scope, sourceOutput: nodes.a }).ok).toBe(true)
    expect(evalEdge('${a.branch} == "yes"', scope).ok).toBe(true)
    expect(evalEdge('${a.branch} != "yes"', scope).ok).toBe(false)
    expect(evalEdge('${a.branch} == "yes" && ${flag} == true', scope).ok).toBe(true)
    expect(evalEdge('${a.branch} == "no" || (${params.region} == "east" && !false)', scope).ok).toBe(true)
    expect(evalEdge('${a.data.k} > 3', scope).ok).toBe(true)
    expect(evalEdge('', scope).ok).toBe(true)
    expect(evalEdge(null, scope).ok).toBe(true)
    expect(evalEdge('${a.branch} ==', scope).ok).toBe(false)
  })
})

describe('time helpers', () => {
  it('computes built-in date variables in the schedule timezone', () => {
    const now = new Date('2026-01-31T18:30:00.000Z') // 2026-02-01 02:30 Asia/Shanghai
    expect(builtinDateVars(now, 'Asia/Shanghai')).toEqual({
      date: '20260201',
      sdate: '20260201',
      yesterday: '20260131',
      edate: '20260228',
      today_dash: '2026-02-01',
      yyyymm: '202602',
      yyyy: '2026',
      mm: '02',
      dd: '01',
    })
    expect(builtinDateVars(now, 'UTC')).toMatchObject({ date: '20260131', yesterday: '20260130', sdate: '20260101', edate: '20260131', today_dash: '2026-01-31' })
  })

  it('parses run dates in the job timezone and rejects bad timezones', () => {
    expect(parseScheduleDate('2026-01-01', 'Asia/Shanghai')!.toISOString()).toBe('2025-12-31T16:00:00.000Z')
    expect(parseScheduleDate('2026-01-01T09:00:00', 'Asia/Shanghai')!.toISOString()).toBe('2026-01-01T01:00:00.000Z')
    expect(parseScheduleDate('2026-01-01T00:00:00Z', 'Asia/Shanghai')!.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(parseScheduleDate('not-a-date', 'UTC')).toBeNull()
    expect(zonedTimeToUtc('America/New_York', 2026, 3, 8, 3, 30).toISOString()).toBe('2026-03-08T07:30:00.000Z')
    expect(isValidTimezone('Pacific/Kiritimati')).toBe(true)
    expect(isValidTimezone('Mars/Olympus')).toBe(false)
  })
})

describe('semver & pagination', () => {
  it('evaluates engine ranges', () => {
    expect(semverSatisfies('1.0.0', '>=1.0.0 <2')).toBe(true)
    expect(semverSatisfies('1.9.9', '>=1.0.0 <2')).toBe(true)
    expect(semverSatisfies('2.0.0', '>=1.0.0 <2')).toBe(false)
    expect(semverSatisfies('1.2.5', '^1.2.0')).toBe(true)
    expect(semverSatisfies('2.0.0', '^1.2.0')).toBe(false)
    expect(semverSatisfies('1.2.9', '~1.2.3')).toBe(true)
    expect(semverSatisfies('1.3.0', '~1.2.3')).toBe(false)
    expect(semverSatisfies('1.5.0', '1.0.0 - 2.0.0')).toBe(true)
    expect(semverSatisfies('3.0.0', '^1.0.0 || ^3.0.0')).toBe(true)
    expect(semverSatisfies('1.0.0-rc.1', '>=1.0.0')).toBe(false)
    expect(compareVersionStrings('1.10.0', '1.9.0')).toBeGreaterThan(0)
  })
  it('parses pagination safely', () => {
    expect(parsePagination(undefined)).toEqual({ page: 1, size: 20 })
    expect(parsePagination({ page: '2', size: '50' })).toEqual({ page: 2, size: 50 })
    expect(() => parsePagination({ size: '201' })).toThrow(AppError)
    expect(() => parsePagination({ page: '0' })).toThrow(AppError)
    expect(() => parsePagination({ page: 'abc' })).toThrow(AppError)
  })
})

describe('draft normalization & dirty comparison', () => {
  it('fills defaults, drops unknown fields and is stable for missing optional fields', () => {
    const draft = normalizeDraftStrict({ name: 'n', graph: { nodes: [{ nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' }, resource: {} }] } })
    expect(draft.description).toBe('')
    expect(draft.group).toBe('')
    expect('owner' in draft).toBe(false)
    expect(draft.schedule).toEqual({ kind: 'manual', timezone: 'Asia/Shanghai' })
    expect(draft.concurrency).toEqual({ policy: 'allow', queueLimit: 0, maxParallelNodes: 4 })
    expect(draft.retryNum).toBe(0)
    expect(draft.nodeTimeoutSeconds).toBe(300)
    expect(draft.runTimeoutSeconds).toBe(3600)
    expect(draft.graph.nodes[0]).toEqual({
      nodeKey: 'a',
      typeCode: 't.pure',
      config: { msg: 'x' },
      retryOverride: null,
      retryIntervalSeconds: null,
      timeoutOverride: null,
    })
    // A stored revision written before an optional field existed compares equal after normalization.
    const oldStored = { name: 'n', description: '', group: '', tags: [], owner: 'legacy-owner', schedule: { kind: 'manual', timezone: 'Asia/Shanghai' }, concurrency: { policy: 'allow', queueLimit: 0, maxParallelNodes: 4 }, defaultParams: {}, retryNum: 0, nodeTimeoutSeconds: 300, runTimeoutSeconds: 3600, graph: { nodes: [{ nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' } }], edges: [], hooks: [] } }
    expect(stableStringify(sanitizeDraft(oldStored).draft)).toBe(stableStringify(draft))
  })

  it('reports structural errors for malformed drafts', () => {
    const { errors } = sanitizeDraft({ name: '', tags: 'x', schedule: { kind: 'bogus' }, concurrency: { policy: 'nope' }, graph: { nodes: 'x' } })
    const fields = errors.map((e) => e.field)
    expect(fields).toEqual(expect.arrayContaining(['name', 'tags', 'schedule.kind', 'concurrency.policy', 'graph.nodes']))
    expect(() => normalizeDraftStrict({ name: 'x', schedule: { kind: 'cron' } })).toThrow(/Invalid JobDraft/)
  })

  it('normalizes multiple schedules, shares defaultParams and keeps the legacy schedule alias', () => {
    const draft = normalizeDraftStrict({
      name: 'multi',
      defaultParams: { dry_run: false },
      schedules: [
        {
          kind: 'cron',
          cron: '10 10 1 * *',
          timezone: 'Asia/Shanghai',
          misfireGraceSeconds: 300,
          coalesce: true,
          params: { dry_run: true },
        },
        { kind: 'cron', cron: '10 10 * * 1', timezone: 'Asia/Shanghai' },
      ],
      graph: { nodes: [{ nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' } }], edges: [], hooks: [] },
    })
    expect(draft.schedules).toHaveLength(2)
    expect(draft.schedule).toEqual(draft.schedules[0])
    expect(draft.schedules[0]).toEqual({
      kind: 'cron',
      cron: '10 10 1 * *',
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 300,
      coalesce: true,
    })
    // Per-schedule params are not part of the contract and are dropped; defaultParams stay shared.
    expect('params' in draft.schedules[0]!).toBe(false)
    expect(draft.defaultParams).toEqual({ dry_run: false })
    expect(draft.schedules[1]).toEqual({
      kind: 'cron',
      cron: '10 10 * * 1',
      timezone: 'Asia/Shanghai',
      misfireGraceSeconds: 86340,
      coalesce: true,
    })
    // Legacy single-schedule input normalizes to the same canonical shape.
    const legacy = normalizeDraftStrict({
      name: 'legacy',
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
      graph: { nodes: [{ nodeKey: 'a', typeCode: 't.pure', config: {} }], edges: [], hooks: [] },
    })
    expect(legacy.schedules).toEqual([{ kind: 'manual', timezone: 'Asia/Shanghai' }])
    expect(legacy.schedule).toEqual(legacy.schedules[0])
    expect(() => normalizeDraftStrict({ name: 'x', schedules: [] })).toThrow(/Invalid JobDraft/)
  })
})

describe('audit redaction', () => {
  it('redacts sensitive keys recursively and token patterns in strings', () => {
    const input = {
      password: 'p',
      nested: { token: 't', apiKey: 'k', authorization: 'Bearer abcdefghijklmnop', keep: 'ok', deep: [{ secret: 's', cookie: 'c' }] },
      url: 'https://user:pass@example.com/path',
      note: 'token ghp_abcdefgh12345678 and tok_live_xyz',
    }
    const out = redactValue(input) as any
    expect(out.password).toBe('[REDACTED]')
    expect(out.nested.token).toBe('[REDACTED]')
    expect(out.nested.apiKey).toBe('[REDACTED]')
    expect(out.nested.authorization).toBe('[REDACTED]')
    expect(out.nested.keep).toBe('ok')
    expect(out.nested.deep[0].secret).toBe('[REDACTED]')
    expect(out.nested.deep[0].cookie).toBe('[REDACTED]')
    expect(out.url).toBe('https://[REDACTED]@example.com/path')
    expect(out.note).not.toContain('ghp_abcdefgh12345678')
    expect(out.note).not.toContain('tok_live_xyz')
    expect(redactString('Bearer abcdefghijklmnop')).toBe('Bearer [REDACTED]')
    expect(redactString('agent token eps_ai_abcdefgh12345678 end')).toBe('agent token eps_ai_[REDACTED] end')
    // original is untouched
    expect(input.password).toBe('p')
  })
})

describe('sqlite migrations, audit & auth', () => {
  it('migrates idempotently, supports nested transactions and audit pagination', () => {
    const db = new Db(':memory:')
    expect(db.get<{ c: number }>('SELECT COUNT(*) AS c FROM schema_migrations')!.c).toBe(5)
    expect(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='user_accounts'")).toBeUndefined()
    expect(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='builtin_plugin_state'")).toBeTruthy()
    expect(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_component_state'")).toBeTruthy()
    // re-opening/migrating is idempotent
    const audit = new Audit(db)
    audit.record({ actor: 'admin', action: 'test.one', details: { password: 'secret1', keep: 1 } })
    audit.record({ actor: 'admin', action: 'test.two', details: null })
    const page = audit.list({ page: 1, size: 1 })
    expect(page.total).toBe(2)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]!.action).toBe('test.two')
    const all = audit.list({ page: 1, size: 10 })
    const first = all.items.find((i) => i.action === 'test.one')!
    expect(first.details).toEqual({ password: '[REDACTED]', keep: 1 })
    expect(all.items.some((i) => JSON.stringify(i).includes('secret1'))).toBe(false)
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO audits (at, actor, action) VALUES (?, ?, ?)', ['now', 'x', 'outer'])
        db.transaction(() => {
          db.run('INSERT INTO audits (at, actor, action) VALUES (?, ?, ?)', ['now', 'x', 'inner'])
          throw new Error('boom')
        })
      }),
    ).toThrow('boom')
    expect(db.get<{ c: number }>('SELECT COUNT(*) AS c FROM audits WHERE action = ?', ['outer'])!.c).toBe(0)
    db.close()
  })

  it('hashes passwords with scrypt, enforces RBAC and protects the last admin', () => {
    const db = new Db(':memory:')
    const auth = new Auth(db)
    const hash = auth.hashPassword('S3cret-Pass!')
    expect(hash.startsWith('scrypt$')).toBe(true)
    expect(auth.verifyPassword('S3cret-Pass!', hash)).toBe(true)
    expect(auth.verifyPassword('wrong', hash)).toBe(false)
    expect(auth.seedAdmin('admin', 'admin123')).toBe(true)
    expect(auth.seedAdmin('other', 'admin123')).toBe(false)
    expect(auth.can('viewer', 'read')).toBe(true)
    expect(auth.can('viewer', 'run')).toBe(false)
    expect(auth.can('operator', 'run')).toBe(true)
    expect(auth.can('operator', 'edit')).toBe(false)
    expect(auth.can('editor', 'edit')).toBe(true)
    expect(auth.can('editor', 'admin')).toBe(false)
    expect(auth.can('admin', 'admin')).toBe(true)
    const login = auth.login('admin', 'admin123')!
    expect(login.user.role).toBe('admin')
    expect(auth.authenticate(login.sessionToken)?.user.username).toBe('admin')
    expect(auth.login('admin', 'wrong')).toBeNull()
    expect(auth.login('nobody', 'admin123')).toBeNull()
    const viewer = auth.createUser({ username: 'viewer1', displayName: 'Viewer', password: 'viewer-pass', role: 'viewer' })
    expect(viewer.active).toBe(true)
    expect(() => auth.createUser({ username: 'viewer1', displayName: 'dup', password: 'viewer-pass', role: 'viewer' })).toThrow(/already exists/)
    expect(() => auth.deleteUser(login.user.id, login.user.id)).toThrow(/own account/)
    expect(() => auth.updateUser(login.user.id, { active: false })).toThrow(/last active administrator/)
    auth.updateUser(login.user.id, { password: 'NewAdmin-Pass!' })
    expect(auth.authenticate(login.sessionToken)).toBeNull()
    expect(auth.login('admin', 'admin123')).toBeNull()
    expect(auth.login('admin', 'NewAdmin-Pass!')).not.toBeNull()
    auth.logoutByToken(auth.login('admin', 'NewAdmin-Pass!')!.sessionToken)

    // 密码策略：仅要求长度至少 6，不限制字符组成或上限。
    expect(() =>
      auth.createUser({ username: 'shortpw', displayName: 'Short', password: '12345', role: 'viewer' }),
    ).toThrow(/at least 6/)
    const six = auth.createUser({ username: 'sixpw', displayName: 'Six', password: '123456', role: 'viewer' })
    expect(auth.login('sixpw', '123456')).not.toBeNull()
    const spaced = '      '
    auth.createUser({ username: 'spacepw', displayName: 'Space', password: spaced, role: 'viewer' })
    expect(auth.login('spacepw', spaced)).not.toBeNull()
    const longPassword = 'x'.repeat(201)
    auth.createUser({ username: 'longpw', displayName: 'Long', password: longPassword, role: 'viewer' })
    expect(auth.login('longpw', longPassword)).not.toBeNull()
    const reset = auth.updateUser(six.id, { password: '***123' })
    expect(reset.id).toBe(six.id)
    expect(auth.login('sixpw', '***123')).not.toBeNull()
    expect(() => auth.updateUser(six.id, { password: '*****' })).toThrow(/at least 6/)
    const freshDb = new Db(':memory:')
    const freshAuth = new Auth(freshDb)
    expect(() => freshAuth.seedAdmin('root', '12345')).toThrow(/at least 6/)
    freshDb.close()
    db.close()
  })

  it('changes own password after verifying current password, keeps the current session and revokes others', () => {
    const db = new Db(':memory:')
    const auth = new Auth(db)
    auth.seedAdmin('admin', 'admin123')
    const first = auth.login('admin', 'admin123')!
    const second = auth.login('admin', 'admin123')!
    const userId = first.user.id
    const firstTokenHash = auth.authenticate(first.sessionToken)!.tokenHash
    expect(() => auth.changePassword(userId, 'wrong-password', 'NewPass-1', firstTokenHash)).toThrow(
      /Current password is incorrect/,
    )
    expect(() => auth.changePassword(userId, 'admin123', '12345', firstTokenHash)).toThrow(/at least 6/)
    expect(auth.authenticate(second.sessionToken)).not.toBeNull()
    // 6 个字符含空格即可，不限制组成或裁剪；保留当前会话，其他会话失效。
    auth.changePassword(userId, 'admin123', 'abc 12', firstTokenHash)
    expect(auth.authenticate(first.sessionToken)?.user.username).toBe('admin')
    expect(auth.authenticate(second.sessionToken)).toBeNull()
    expect(auth.login('admin', 'admin123')).toBeNull()
    expect(auth.login('admin', 'abc 12')).not.toBeNull()
    // 不指定保留会话时撤销该用户全部会话；新旧密码相同也允许。
    const third = auth.login('admin', 'abc 12')!
    auth.changePassword(userId, 'abc 12', 'abc 12')
    expect(auth.authenticate(third.sessionToken)).toBeNull()
    expect(auth.login('admin', 'abc 12')).not.toBeNull()
    db.close()
  })
})

describe('assets path safety', () => {
  it('resolves only regular files inside the root and rejects traversal/symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'eps-assets-unit-'))
    const outside = mkdtempSync(join(tmpdir(), 'eps-assets-out-'))
    try {
      const assets = new Assets(root)
      writeFileSync(join(root, 'hello.sql'), 'select 1')
      mkdirSync(join(root, 'sub'))
      writeFileSync(join(root, 'sub', 'q.py'), 'print(1)')
      writeFileSync(join(outside, 'secret.txt'), 'nope')
      symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'))
      expect(assets.resolve('hello.sql')).toBe(join(assets.root, 'hello.sql'))
      expect(assets.resolve('sub/q.py')).toBe(join(assets.root, 'sub', 'q.py'))
      expect(() => assets.resolve('../outside.txt')).toThrow(AppError)
      expect(() => assets.resolve('/etc/passwd')).toThrow(AppError)
      expect(() => assets.resolve('sub\\q.py')).toThrow(AppError)
      expect(() => assets.resolve('missing.sql')).toThrow(/not found/)
      expect(() => assets.resolve('sub')).toThrow(/not a regular file/)
      expect(() => assets.resolve('escape.txt')).toThrow(/outside/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('graph validation', () => {
  it('enforces flow/hook placement scopes and exposes normalized scope metadata', async () => {
    const nodes = makeRegistry()
    const info = nodes.getInfo('t.pure')!
    expect(info.scopes).toEqual(['flow', 'hook'])
    expect(info.runInTestMode).toBe(false)

    nodes.register({
      code: 't.flowOnly',
      category: 'unit',
      displayName: 'Flow only',
      configSchema: { type: 'object' },
      sideEffects: false,
      scopes: ['flow'],
      execute: () => ({ ok: true }),
    })
    nodes.register({
      code: 't.hookOnly',
      category: 'unit',
      displayName: 'Hook only',
      configSchema: { type: 'object' },
      sideEffects: true,
      scopes: ['hook'],
      runInTestMode: false,
      execute: () => ({ ok: true }),
    })
    expect(() =>
      nodes.register({
        code: 't.badScope',
        category: 'unit',
        displayName: 'Bad scope',
        configSchema: { type: 'object' },
        sideEffects: false,
        scopes: ['other' as never],
        execute: () => ({ ok: true }),
      }),
    ).toThrow(/invalid scope/i)

    const graph = new Graph(nodes)
    const wrong = await graph.validate(
      normalizeDraftStrict({
        name: 'scope-wrong',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        graph: {
          nodes: [
            { nodeKey: 'flow', typeCode: 't.flowOnly', config: {} },
            { nodeKey: 'hook-only-in-flow', typeCode: 't.hookOnly', config: {} },
          ],
          edges: [],
          hooks: [{ event: 'on_failure', typeCode: 't.flowOnly', config: {} }],
        },
      }),
    )
    expect(wrong.ok).toBe(false)
    expect(wrong.issues.some((i) => i.code === 'node_scope_invalid' && i.nodeKey === 'hook-only-in-flow')).toBe(true)
    expect(wrong.issues.some((i) => i.code === 'hook_scope_invalid' && i.scope === 'hook')).toBe(true)

    const right = await graph.validate(
      normalizeDraftStrict({
        name: 'scope-right',
        schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
        graph: {
          nodes: [{ nodeKey: 'flow', typeCode: 't.flowOnly', config: {} }],
          edges: [],
          hooks: [{ event: 'on_failure', typeCode: 't.hookOnly', config: {} }],
        },
      }),
    )
    expect(right.ok).toBe(true)
  })

  it('accepts a valid DAG and detects structural and semantic errors', async () => {
    const nodes = makeRegistry()
    const graph = new Graph(nodes)
    const valid = await graph.validate(sanitizeDraft(makeDraft()).draft)
    expect(valid.ok).toBe(true)
    expect(valid.issues.filter((i) => i.level === 'error')).toEqual([])

    // empty graph
    const empty = await graph.validate(normalizeDraftStrict({ name: 'empty', graph: { nodes: [], edges: [], hooks: [] } }))
    expect(empty.ok).toBe(false)
    expect(empty.issues.some((i) => i.code === 'empty_graph')).toBe(true)

    // unknown node type + bad config + duplicate key + dangling edge + cycle
    const broken = normalizeDraftStrict({
      name: 'broken',
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 't.unknown', config: {} },
          { nodeKey: 'b', typeCode: 't.pure', config: { msg: 123 } },
          { nodeKey: 'b', typeCode: 't.pure', config: {} },
          { nodeKey: 'c', typeCode: 't.strict', config: { bad: true } },
          { nodeKey: 'd', typeCode: 't.pure', config: {} },
        ],
        edges: [
          { fromNodeKey: 'b', toNodeKey: 'c' },
          { fromNodeKey: 'c', toNodeKey: 'b' },
          { fromNodeKey: 'd', toNodeKey: 'nope' },
        ],
        hooks: [],
      },
    })
    const bad = await graph.validate(broken)
    expect(bad.ok).toBe(false)
    const codes = bad.issues.map((i) => i.code)
    expect(codes).toEqual(expect.arrayContaining(['node_type_unknown', 'config_invalid', 'duplicate_node_key', 'cycle_detected', 'edge_node_missing', 'bad_config']))
    for (const issue of bad.issues) {
      expect(typeof issue.code).toBe('string')
      expect(typeof issue.message).toBe('string')
      if (issue.scope) expect(['graph', 'node', 'edge', 'schedule', 'hook']).toContain(issue.scope)
    }
  })

  it('validates variable sources: ancestors only, default params, builtins, conditions and hooks', async () => {
    const nodes = makeRegistry()
    const graph = new Graph(nodes)
    const base = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' } },
          { nodeKey: 'b', typeCode: 't.pure', config: { msg: '${a.value}-${region}-${params.region}-${date}-${run.jobCode}' } },
          { nodeKey: 'c', typeCode: 't.branch', config: {} },
        ],
        edges: [
          { fromNodeKey: 'a', toNodeKey: 'b' },
          { fromNodeKey: 'a', toNodeKey: 'c', condition: '${a.value} == "x"' },
        ],
        hooks: [{ event: 'on_success', typeCode: 't.hook', config: { msg: '${b.value}' } }],
      },
    })
    expect((await graph.validate(normalizeDraftStrict(base))).ok).toBe(true)

    // sibling reference without an explicit upstream edge
    const sibling = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' } },
          { nodeKey: 'b', typeCode: 't.pure', config: { msg: '${a.value}' } },
        ],
        edges: [],
        hooks: [],
      },
    })
    const sib = await graph.validate(normalizeDraftStrict(sibling))
    expect(sib.ok).toBe(false)
    expect(sib.issues.some((i) => i.code === 'variable_not_upstream')).toBe(true)
    expect(sib.issues.some((i) => i.level === 'warning' && i.code === 'isolated_node')).toBe(true)

    // unknown variable & self reference & unknown parameter
    const unknown = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 't.pure', config: { msg: '${nope}' } },
          { nodeKey: 'b', typeCode: 't.pure', config: { msg: '${b.value}' } },
        ],
        edges: [],
        hooks: [],
      },
    })
    const unk = await graph.validate(normalizeDraftStrict(unknown))
    const unkCodes = unk.issues.map((i) => i.code)
    expect(unkCodes).toContain('unknown_variable')
    expect(unkCodes).toContain('self_reference')
    expect(unk.issues.find((i) => i.code === 'unknown_variable')!.message).toContain('nope')

    // condition referencing a non-upstream node / bad expression
    const badCond = makeDraft({
      graph: {
        nodes: [
          { nodeKey: 'a', typeCode: 't.branch', config: {} },
          { nodeKey: 'b', typeCode: 't.pure', config: { msg: 'x' } },
          { nodeKey: 'c', typeCode: 't.pure', config: { msg: 'y' } },
        ],
        edges: [
          { fromNodeKey: 'a', toNodeKey: 'b', condition: '${c.branch} == "yes"' },
          { fromNodeKey: 'b', toNodeKey: 'c', condition: '${a.branch} ==' },
        ],
        hooks: [],
      },
    })
    const cond = await graph.validate(normalizeDraftStrict(badCond))
    expect(cond.ok).toBe(false)
    expect(cond.issues.some((i) => i.code === 'condition_variable_unavailable')).toBe(true)
    expect(cond.issues.some((i) => i.code === 'edge_condition_invalid')).toBe(true)

    // hooks: unknown type and reference to unknown variable
    const badHook = makeDraft({
      graph: {
        nodes: [{ nodeKey: 'a', typeCode: 't.pure', config: { msg: 'x' } }],
        edges: [],
        hooks: [
          { event: 'on_success', typeCode: 't.missing', config: {} },
          { event: 'on_failure', typeCode: 't.hook', config: { msg: '${missing_var}' } },
        ],
      },
    })
    const hk = await graph.validate(normalizeDraftStrict(badHook))
    expect(hk.ok).toBe(false)
    expect(hk.issues.some((i) => i.code === 'hook_type_unknown')).toBe(true)
    expect(hk.issues.some((i) => i.scope === 'hook' && i.code === 'unknown_variable')).toBe(true)
  })

  it('validates schedules: cron syntax, interval, timezone, runDate', () => {
    const graph = new Graph(makeRegistry())
    expect(graph.validateSchedule({ kind: 'manual', timezone: 'Asia/Shanghai' })).toEqual([])
    expect(graph.validateSchedule({ kind: 'cron', cron: '*/5 * * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false })).toEqual([])
    // Standard 5-field expressions (with names/ranges) are accepted; croner also accepts an optional 6th
    // seconds field, while a 7-field expression / malformed 5-field values are rejected as invalid_cron.
    expect(graph.validateSchedule({ kind: 'cron', cron: '0 9 * * 1-5', timezone: 'Asia/Shanghai', misfireGraceSeconds: 0, coalesce: false })).toEqual([])
    expect(graph.validateSchedule({ kind: 'cron', cron: '*/5 * * * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false })).toEqual([])
    expect(graph.validateSchedule({ kind: 'cron', cron: '0 0 0 9 * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false }).some((i) => i.code === 'invalid_cron')).toBe(true)
    expect(graph.validateSchedule({ kind: 'cron', cron: '99 99 * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false }).some((i) => i.code === 'invalid_cron')).toBe(true)
    expect(graph.validateSchedule({ kind: 'cron', cron: 'not a cron', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false }).some((i) => i.code === 'invalid_cron')).toBe(true)
    expect(graph.validateSchedule({ kind: 'cron', cron: '0 9 * * *', timezone: 'Bad/Zone', misfireGraceSeconds: 0, coalesce: false }).some((i) => i.code === 'invalid_timezone')).toBe(true)
    expect(graph.validateSchedule({ kind: 'interval', intervalSeconds: 0, timezone: 'UTC', misfireGraceSeconds: 0, coalesce: false }).some((i) => i.code === 'invalid_interval')).toBe(true)
    expect(graph.validateSchedule({ kind: 'date', runDate: 'garbage', timezone: 'UTC' }).some((i) => i.code === 'invalid_run_date')).toBe(true)
    expect(graph.validateSchedule({ kind: 'date', runDate: '2026-05-01', timezone: 'Asia/Shanghai' })).toEqual([])
    const validCron = { kind: 'cron' as const, cron: '0 9 * * *', timezone: 'UTC', misfireGraceSeconds: 0, coalesce: true }
    expect(graph.validateSchedules([validCron, { ...validCron, cron: '30 9 * * 1' }])).toEqual([])
    expect(graph.validateSchedules([]).some((i) => i.code === 'invalid_schedule')).toBe(true)
    expect(
      graph.validateSchedules([{ kind: 'manual', timezone: 'UTC' }, validCron]).some(
        (i) => i.code === 'manual_schedule_combination',
      ),
    ).toBe(true)
    expect(
      graph.validateSchedules([validCron, { ...validCron, timezone: 'Asia/Shanghai' }]).some(
        (i) => i.code === 'schedule_timezone_mismatch',
      ),
    ).toBe(true)
    expect(graph.validateSchedules([validCron, { ...validCron, cron: 'bad' }]).some((i) => i.code === 'invalid_cron')).toBe(true)
    // reserved & invalid node keys
    const badKeys = normalizeDraftStrict({
      name: 'keys',
      graph: { nodes: [{ nodeKey: 'params', typeCode: 't.pure', config: {} }, { nodeKey: 'bad key', typeCode: 't.pure', config: {} }], edges: [], hooks: [] },
    })
    return graph.validate(badKeys).then((r) => {
      expect(r.issues.some((i) => i.code === 'reserved_node_key')).toBe(true)
      expect(r.issues.some((i) => i.code === 'invalid_node_key')).toBe(true)
    })
  })
})

// keep helper imports used
void evaluateEdgeCondition


describe('migration v2 compatibility with legacy removed v2 rows', () => {
  it('creates builtin_plugin_state even when a legacy v2 row has another name, preserving old tables', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial schema', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'user accounts', '2026-01-01T00:00:00.000Z')")
      raw.exec('CREATE TABLE user_accounts (id INTEGER PRIMARY KEY)')
      runMigrations(raw)
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='builtin_plugin_state'").get()).toBeTruthy()
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_accounts'").get()).toBeTruthy()
      expect(raw.prepare('SELECT name FROM schema_migrations WHERE version = 2').get()).toEqual({ name: 'builtin plugin state' })
      // Idempotent second run.
      runMigrations(raw)
      expect(raw.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get()).toEqual({ c: 5 })
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_component_state'").get()).toBeTruthy()
    } finally {
      raw.close()
    }
  })
})


describe('migration v3 compatibility with legacy account-provider rows', () => {
  it('creates plugin_component_state when a legacy v3 row has another name, preserving old tables/data', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial schema', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'builtin plugin state', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'account providers', '2026-01-01T00:00:00.000Z')")
      raw.exec('CREATE TABLE user_accounts (id INTEGER PRIMARY KEY, name TEXT)')
      raw.exec("INSERT INTO user_accounts (name) VALUES ('legacy-row')")
      runMigrations(raw)
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_component_state'").get()).toBeTruthy()
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_accounts'").get()).toBeTruthy()
      expect(raw.prepare('SELECT name FROM user_accounts').all()).toEqual([{ name: 'legacy-row' }])
      expect(raw.prepare('SELECT name FROM schema_migrations WHERE version = 3').get()).toEqual({ name: 'plugin component state' })
      // Idempotent second run.
      runMigrations(raw)
      expect(raw.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get()).toEqual({ c: 5 })
    } finally {
      raw.close()
    }
  })
})

describe('run parent provenance schema ensure', () => {
  it('adds nullable parent columns to an existing runs table without touching legacy rows or migration rows', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial schema', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'builtin plugin state', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'plugin component state', '2026-01-01T00:00:00.000Z')")
      raw.exec('CREATE TABLE runs (job_code TEXT NOT NULL, run_seq INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (job_code, run_seq))')
      raw.exec("INSERT INTO runs (job_code, run_seq, status) VALUES ('legacy-job', 7, 'success')")
      runMigrations(raw)
      const columns = (raw.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => c.name)
      expect(columns).toEqual(expect.arrayContaining(['parent_job_code', 'parent_run_seq', 'parent_node_key']))
      expect(raw.prepare('SELECT job_code, run_seq, status, parent_job_code, parent_run_seq, parent_node_key FROM runs').all()).toEqual([
        { job_code: 'legacy-job', run_seq: 7, status: 'success', parent_job_code: null, parent_run_seq: null, parent_node_key: null },
      ])
      // The idempotent ALTER is not a versioned migration: existing migration rows stay unchanged.
      expect(raw.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get()).toEqual({ c: 5 })
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_runs_parent'").get()).toBeTruthy()
      // Second run is a no-op (no duplicate-column errors, same row count).
      runMigrations(raw)
      expect(raw.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get()).toEqual({ c: 5 })
      expect(raw.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 1 })
    } finally {
      raw.close()
    }
  })

  it('fills in only the missing columns on a partially migrated runs table and preserves parent values', () => {
    const raw = new DatabaseSync(':memory:')
    try {
      raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial schema', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, 'builtin plugin state', '2026-01-01T00:00:00.000Z')")
      raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, 'plugin component state', '2026-01-01T00:00:00.000Z')")
      raw.exec("CREATE TABLE runs (job_code TEXT NOT NULL, run_seq INTEGER NOT NULL, parent_job_code TEXT, PRIMARY KEY (job_code, run_seq))")
      raw.exec("INSERT INTO runs (job_code, run_seq, parent_job_code) VALUES ('child', 1, 'parent')")
      runMigrations(raw)
      const columns = (raw.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>).map((c) => c.name)
      expect(columns.filter((c) => c.startsWith('parent_')).sort()).toEqual(['parent_job_code', 'parent_node_key', 'parent_run_seq'])
      expect(raw.prepare('SELECT parent_job_code, parent_run_seq, parent_node_key FROM runs').get()).toEqual({
        parent_job_code: 'parent',
        parent_run_seq: null,
        parent_node_key: null,
      })
      // Re-running stays idempotent.
      runMigrations(raw)
      expect(raw.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 1 })
    } finally {
      raw.close()
    }
  })
})
