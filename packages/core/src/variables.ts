/**
 * Template variables and edge-condition expressions.
 *
 * Variables:
 *  - `${params.x}` (whole params object: `${params}`), bare default/run params `${x}` / `${x.y}`
 *  - built-ins: date, sdate, yesterday, edate, today_dash, yyyymm, yyyy, mm, dd, now, ts,
 *    job_code, run_seq, trigger_type and `run.{jobCode,runSeq,mode,triggerType}`
 *  - ancestors: `${nodeKey}` (whole output), `${nodeKey.data}`, `${nodeKey.data.k...}`,
 *    `${nodeKey.value}`, `${nodeKey.branch}`
 *  Precedence: node namespace > params (run params over defaults) > built-ins.
 */

export const BUILTIN_VARIABLE_NAMES = [
  'date',
  'sdate',
  'yesterday',
  'edate',
  'today_dash',
  'yyyymm',
  'yyyy',
  'mm',
  'dd',
  'now',
  'ts',
  'job_code',
  'run_seq',
  'trigger_type',
] as const

export const BUILTIN_NAMES_SET: ReadonlySet<string> = new Set(BUILTIN_VARIABLE_NAMES)

const REF_RE = /^[A-Za-z_][A-Za-z0-9_$-]*(?:\.[A-Za-z0-9_$-]+)*$/

export function isValidRef(ref: string): boolean {
  return REF_RE.test(ref)
}

export interface VariableScope {
  params: Record<string, unknown>
  builtins: Record<string, unknown>
  /** Ancestor node outputs keyed by node key (may be empty; missing = not executed/not an ancestor). */
  nodes: Record<string, unknown>
  /** All node keys in the graph, used to classify references. */
  nodeKeys?: ReadonlySet<string>
  /** Whether runtime should fall back to builtins/params not declared statically (always true at runtime). */
  runtime?: boolean
}

export function lookupPath(root: unknown, segments: string[]): { found: boolean; value?: unknown } {
  let cur: unknown = root
  for (const seg of segments) {
    if (cur === null || cur === undefined) return { found: false }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return { found: false }
      const idx = Number(seg)
      if (idx >= cur.length) return { found: false }
      cur = cur[idx]
      continue
    }
    if (typeof cur === 'object') {
      const obj = cur as Record<string, unknown>
      if (!(seg in obj)) return { found: false }
      cur = obj[seg]
      continue
    }
    return { found: false }
  }
  return { found: true, value: cur }
}

/** Resolve a dotted variable path against a runtime scope. */
export function getVariable(scope: VariableScope, ref: string): { found: boolean; value?: unknown } {
  const segments = ref.split('.')
  const first = segments[0]!
  const rest = segments.slice(1)
  const nodes = scope.nodes ?? {}

  if (first === 'params') {
    if (rest.length === 0) return { found: true, value: scope.params }
    return lookupPath(scope.params, rest)
  }
  if (first === 'run') {
    if (rest.length === 0) return { found: true, value: scope.builtins.run ?? {} }
    const r = lookupPath(scope.builtins.run, rest)
    if (r.found) return r
    // fall through to params/builtins in case a param is named run
  }
  if (Object.prototype.hasOwnProperty.call(nodes, first)) {
    return resolveNodeOutputPath(nodes[first], rest)
  }
  if (scope.nodeKeys?.has(first) && !Object.prototype.hasOwnProperty.call(scope.nodes, first)) {
    // Known node but not an executed ancestor: unresolved at runtime.
    return { found: false }
  }
  if (Object.prototype.hasOwnProperty.call(scope.params, first)) {
    if (rest.length === 0) return { found: true, value: scope.params[first] }
    return lookupPath(scope.params[first], rest)
  }
  if (Object.prototype.hasOwnProperty.call(scope.builtins, first)) {
    if (rest.length === 0) return { found: true, value: scope.builtins[first] }
    return lookupPath(scope.builtins[first], rest)
  }
  return { found: false }
}

/** Does a plain object own `key`? */
function owns(value: unknown, key: string): boolean {
  return Boolean(value) && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * Resolve a path beneath an ancestor node output.
 *  - `${A}` -> whole output; `${A.rows_affected}` / `${A._result}` -> direct fields
 *  - `${A.data}` / `${A.data.k}` -> output.data if present, otherwise the whole output (legacy nodes return bare objects)
 *  - `${A.value}` falls back to `_value`; `${A.branch}` falls back to `_branch`
 */
export function resolveNodeOutputPath(output: unknown, segments: string[]): { found: boolean; value?: unknown } {
  if (segments.length === 0) return { found: true, value: output }
  const first = segments[0]!
  if (first === 'data' && !owns(output, 'data')) {
    if (segments.length === 1) return { found: true, value: output }
    return lookupPath(output, segments.slice(1))
  }
  if (first === 'value' && !owns(output, 'value') && owns(output, '_value')) {
    return lookupPath((output as Record<string, unknown>)._value, segments.slice(1))
  }
  if (first === 'branch' && !owns(output, 'branch') && owns(output, '_branch')) {
    return lookupPath((output as Record<string, unknown>)._branch, segments.slice(1))
  }
  return lookupPath(output, segments)
}

// ---------------------------------------------------------------------------
// Template parsing / resolution
// ---------------------------------------------------------------------------

export type TemplatePart = { type: 'text'; value: string } | { type: 'ref'; ref: string }

export interface ParsedTemplate {
  parts: TemplatePart[]
  refs: string[]
  error: string | null
}

export function parseTemplate(template: string): ParsedTemplate {
  const parts: TemplatePart[] = []
  const refs: string[] = []
  let text = ''
  let i = 0
  const flush = () => {
    if (text) {
      parts.push({ type: 'text', value: text })
      text = ''
    }
  }
  while (i < template.length) {
    if (template[i] === '\\' && template[i + 1] === '$' && template[i + 2] === '{') {
      text += '${'
      i += 3
      continue
    }
    if (template[i] === '$' && template[i + 1] === '{') {
      const end = template.indexOf('}', i + 2)
      if (end === -1) return { parts, refs, error: 'unterminated variable reference' }
      const ref = template.slice(i + 2, end).trim()
      if (!isValidRef(ref)) return { parts, refs, error: `invalid variable reference "\${${ref}}"` }
      flush()
      parts.push({ type: 'ref', ref })
      refs.push(ref)
      i = end + 1
      continue
    }
    text += template[i]
    i++
  }
  flush()
  return { parts, refs, error: null }
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TemplateError'
  }
}

export function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/** Resolve a template string. A string that is exactly one `${ref}` keeps the referenced value's type. */
export function resolveTemplateString(template: string, scope: VariableScope): unknown {
  const parsed = parseTemplate(template)
  if (parsed.error) throw new TemplateError(parsed.error)
  if (parsed.parts.length === 1 && parsed.parts[0]!.type === 'ref') {
    const ref = (parsed.parts[0] as { type: 'ref'; ref: string }).ref
    const r = getVariable(scope, ref)
    if (!r.found) throw new TemplateError(`unresolved variable "\${${ref}}"`)
    return r.value
  }
  let out = ''
  for (const part of parsed.parts) {
    if (part.type === 'text') out += part.value
    else {
      const r = getVariable(scope, part.ref)
      if (!r.found) throw new TemplateError(`unresolved variable "\${${part.ref}}"`)
      out += stringifyValue(r.value)
    }
  }
  return out
}

/** Recursively resolve `${...}` templates inside config objects/arrays/strings. */
export function resolveTemplates<T>(value: T, scope: VariableScope): T {
  if (typeof value === 'string') {
    if (!value.includes('${')) return value
    return resolveTemplateString(value, scope) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((v) => resolveTemplates(v, scope)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveTemplates(v, scope)
    }
    return out as T
  }
  return value
}

export function scanTemplates(value: unknown): { refs: string[]; errors: string[] } {
  const refs: string[] = []
  const errors: string[] = []
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (!v.includes('${')) return
      const parsed = parseTemplate(v)
      if (parsed.error) errors.push(parsed.error)
      for (const r of parsed.refs) refs.push(r)
      return
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
      return
    }
    if (v && typeof v === 'object') {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item)
    }
  }
  walk(value)
  return { refs: [...new Set(refs)], errors: [...new Set(errors)] }
}

// ---------------------------------------------------------------------------
// Static reference validation
// ---------------------------------------------------------------------------

export interface ReferenceCheckOptions {
  allNodeKeys: ReadonlySet<string>
  /** Nodes that may be referenced; `null` means any node in the graph (hooks). */
  allowedNodes: ReadonlySet<string> | null
  selfKey?: string | null
  defaultParams: Record<string, unknown>
  /** Variable keys declared in `variableDefs` (a key without a defaultParams entry is still defined). */
  declaredParams?: ReadonlySet<string> | readonly string[]
}

export type ReferenceProblem = 'unknown' | 'self' | 'not_upstream'

export interface ReferenceCheckResult {
  ok: boolean
  problem?: ReferenceProblem
  root: string
  message?: string
}

export function checkReference(ref: string, opts: ReferenceCheckOptions): ReferenceCheckResult {
  const segments = ref.split('.')
  const first = segments[0]!
  const rest = segments.slice(1)
  const isDeclared = (key: string): boolean => {
    const declared = opts.declaredParams
    if (!declared) return false
    if (typeof (declared as ReadonlySet<string>).has === 'function') return (declared as ReadonlySet<string>).has(key)
    return (declared as readonly string[]).includes(key)
  }

  if (first === 'params') {
    if (rest.length === 0) return { ok: true, root: first }
    const r = lookupPath(opts.defaultParams, rest)
    if (!r.found) {
      const rootKey = rest[0]
      if (rootKey !== undefined && !Object.prototype.hasOwnProperty.call(opts.defaultParams, rootKey) && isDeclared(rootKey)) {
        return { ok: true, root: first }
      }
      return { ok: false, problem: 'unknown', root: first, message: `parameter "params.${rest.join('.')}" is not declared in defaultParams` }
    }
    return { ok: true, root: first }
  }
  if (first === 'run') return { ok: true, root: first }
  if (BUILTIN_NAMES_SET.has(first)) return { ok: true, root: first }

  if (opts.allNodeKeys.has(first)) {
    if (opts.selfKey && first === opts.selfKey) {
      return { ok: false, problem: 'self', root: first, message: `node "${first}" cannot reference its own output` }
    }
    if (opts.allowedNodes && !opts.allowedNodes.has(first)) {
      return {
        ok: false,
        problem: 'not_upstream',
        root: first,
        message: `references node "${first}" which is not an upstream ancestor; add a directed edge from "${first}" to this node`,
      }
    }
    return { ok: true, root: first }
  }

  if (Object.prototype.hasOwnProperty.call(opts.defaultParams, first)) {
    const r = lookupPath(opts.defaultParams[first], rest)
    if (!r.found) {
      return { ok: false, problem: 'unknown', root: first, message: `parameter "${ref}" is not declared in defaultParams` }
    }
    return { ok: true, root: first }
  }

  if (isDeclared(first)) return { ok: true, root: first }

  return {
    ok: false,
    problem: 'unknown',
    root: first,
    message: `variable "${ref}" is not defined (expected a built-in, defaultParams entry, or upstream node output)`,
  }
}

// ---------------------------------------------------------------------------
// Edge condition expressions
// ---------------------------------------------------------------------------

type Token =
  | { type: 'ref'; ref: string }
  | { type: 'ident'; name: string }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'boolean'; value: boolean }
  | { type: 'null'; value: null }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }

const OPS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||', '>', '<', '!']

function tokenizeCondition(input: string): { tokens: Token[]; error: string | null } {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '$' && input[i + 1] === '{') {
      const end = input.indexOf('}', i + 2)
      if (end === -1) return { tokens, error: 'unterminated variable reference' }
      const ref = input.slice(i + 2, end).trim()
      if (!isValidRef(ref)) return { tokens, error: `invalid variable reference "\${${ref}}"` }
      tokens.push({ type: 'ref', ref })
      i = end + 1
      continue
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      let value = ''
      let closed = false
      while (j < input.length) {
        const c = input[j]!
        if (c === '\\' && j + 1 < input.length) {
          value += input[j + 1]!
          j += 2
          continue
        }
        if (c === ch) {
          closed = true
          break
        }
        value += c
        j++
      }
      if (!closed) return { tokens, error: 'unterminated string literal' }
      tokens.push({ type: 'string', value })
      i = j + 1
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const m = /^-?\d+(?:\.\d+)?/.exec(input.slice(i))!
      tokens.push({ type: 'number', value: Number(m[0]) })
      i += m[0].length
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' })
      i++
      continue
    }
    const op = OPS.find((o) => input.startsWith(o, i))
    if (op) {
      tokens.push({ type: 'op', value: op })
      i += op.length
      continue
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_$.-]*/.exec(input.slice(i))
    if (identMatch) {
      const name = identMatch[0]
      i += name.length
      if (name === 'true') tokens.push({ type: 'boolean', value: true })
      else if (name === 'false') tokens.push({ type: 'boolean', value: false })
      else if (name === 'null' || name === 'undefined') tokens.push({ type: 'null', value: null })
      else tokens.push({ type: 'ident', name })
      continue
    }
    return { tokens, error: `unexpected character "${ch}"` }
  }
  return { tokens, error: null }
}

type Expr =
  | { kind: 'literal'; value: unknown }
  | { kind: 'ref'; ref: string }
  | { kind: 'ident'; name: string }
  | { kind: 'unary'; op: string; arg: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }

interface ParseResult {
  expr: Expr | null
  error: string | null
  refs: string[]
  bareIdents: string[]
}

class ConditionParser {
  private pos = 0
  readonly refs: string[] = []
  readonly bareIdents: string[] = []
  error: string | null = null

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private isOp(value: string): boolean {
    const t = this.peek()
    return t?.type === 'op' && t.value === value
  }

  parse(): ParseResult {
    if (this.tokens.length === 0) return { expr: null, error: 'empty condition', refs: [], bareIdents: [] }
    const expr = this.parseOr()
    if (!this.error && this.pos < this.tokens.length) this.error = 'unexpected trailing input in condition'
    return { expr: this.error ? null : expr, error: this.error, refs: this.refs, bareIdents: this.bareIdents }
  }

  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.isOp('||')) {
      this.pos++
      const right = this.parseAnd()
      left = { kind: 'binary', op: '||', left, right }
    }
    return left
  }

  private parseAnd(): Expr {
    let left = this.parseCompare()
    while (this.isOp('&&')) {
      this.pos++
      const right = this.parseCompare()
      left = { kind: 'binary', op: '&&', left, right }
    }
    return left
  }

  private parseCompare(): Expr {
    const left = this.parseUnary()
    const t = this.peek()
    const cmpOps = ['===', '!==', '==', '!=', '>=', '<=', '>', '<']
    if (t?.type === 'op' && cmpOps.includes(t.value)) {
      this.pos++
      const right = this.parseUnary()
      return { kind: 'binary', op: t.value, left, right }
    }
    return left
  }

  private parseUnary(): Expr {
    if (this.isOp('!')) {
      this.pos++
      return { kind: 'unary', op: '!', arg: this.parseUnary() }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): Expr {
    const t = this.peek()
    if (!t) {
      this.error ??= 'unexpected end of condition'
      return { kind: 'literal', value: null }
    }
    if (t.type === 'lparen') {
      this.pos++
      const e = this.parseOr()
      const close = this.peek()
      if (close?.type !== 'rparen') {
        this.error ??= 'missing closing parenthesis'
        return e
      }
      this.pos++
      return e
    }
    if (t.type === 'op') {
      this.error ??= `unexpected operator "${t.value}"`
      this.pos++
      return { kind: 'literal', value: null }
    }
    this.pos++
    switch (t.type) {
      case 'ref':
        this.refs.push(t.ref)
        return { kind: 'ref', ref: t.ref }
      case 'ident':
        if (t.name.includes('.')) this.refs.push(t.name)
        else this.bareIdents.push(t.name)
        return { kind: 'ident', name: t.name }
      case 'string':
      case 'number':
      case 'boolean':
      case 'null':
        return { kind: 'literal', value: t.value }
      default:
        return { kind: 'literal', value: null }
    }
  }
}

export interface ConditionInfo {
  valid: boolean
  error: string | null
  refs: string[]
  bareIdents: string[]
}

export function parseCondition(condition: string): ConditionInfo {
  const tk = tokenizeCondition(condition)
  if (tk.error) return { valid: false, error: tk.error, refs: [], bareIdents: [] }
  const parser = new ConditionParser(tk.tokens)
  const r = parser.parse()
  return { valid: r.error === null, error: r.error, refs: [...new Set(r.refs)].filter((x) => !BUILTIN_NAMES_SET.has(x) || x.includes('.')), bareIdents: r.bareIdents }
}

class Label {
  constructor(readonly name: string) {}
}

export interface ConditionScope extends VariableScope {
  /** Source node output of this edge (used for legacy bare branch-name conditions). */
  sourceOutput?: unknown
}

function evalExpr(expr: Expr, scope: ConditionScope): unknown {
  switch (expr.kind) {
    case 'literal':
      return expr.value
    case 'ref': {
      const r = getVariable(scope, expr.ref)
      if (!r.found) throw new TemplateError(`unresolved variable "\${${expr.ref}}"`)
      return r.value
    }
    case 'ident': {
      const r = getVariable(scope, expr.name)
      if (r.found) return r.value
      if (expr.name.includes('.')) throw new TemplateError(`unresolved variable "${expr.name}"`)
      return new Label(expr.name)
    }
    case 'unary':
      return !isTruthy(evalExpr(expr.arg, scope))
    case 'binary': {
      const op = expr.op
      if (op === '&&') {
        const l = evalExpr(expr.left, scope)
        return isTruthy(l) ? evalExpr(expr.right, scope) : l
      }
      if (op === '||') {
        const l = evalExpr(expr.left, scope)
        return isTruthy(l) ? l : evalExpr(expr.right, scope)
      }
      let l = evalExpr(expr.left, scope)
      let r = evalExpr(expr.right, scope)
      const lu = l instanceof Label ? l.name : l
      const ru = r instanceof Label ? r.name : r
      switch (op) {
        case '===':
          return lu === ru
        case '!==':
          return lu !== ru
        case '==':
          return looseEqual(lu, ru)
        case '!=':
          return !looseEqual(lu, ru)
        case '>':
          return (lu as never) > (ru as never)
        case '<':
          return (lu as never) < (ru as never)
        case '>=':
          return (lu as never) >= (ru as never)
        case '<=':
          return (lu as never) <= (ru as never)
        default:
          return false
      }
    }
  }
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null)
  if (typeof a === typeof b) return a === b
  return String(a) === String(b)
}

/** JS-like truthiness with legacy-friendly string handling ("false", "0", "no", "" are falsy). */
export function isTruthy(value: unknown): boolean {
  if (value instanceof Label) return false
  if (value === null || value === undefined) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    return !['', 'false', '0', 'no', 'null', 'undefined'].includes(s)
  }
  return true
}

function branchStringOf(output: unknown): string | null {
  if (output && typeof output === 'object') {
    const obj = output as Record<string, unknown>
    const b = 'branch' in obj ? obj.branch : '_branch' in obj ? obj._branch : undefined
    if (b === undefined || b === null) return null
    return typeof b === 'string' ? b : String(b)
  }
  return null
}

export interface ConditionEvaluation {
  ok: boolean
  error?: string
}

/**
 * Evaluate an edge condition.
 *  - empty / null → active
 *  - `${...}` template + comparison/logic expression
 *  - bare identifier that is not a known variable is treated as a branch label and compared
 *    to `String(sourceOutput.branch)` (legacy `condition: "send"`).
 */
export function evaluateEdgeCondition(condition: string | null | undefined, scope: ConditionScope): ConditionEvaluation {
  if (condition === null || condition === undefined) return { ok: true }
  const src = condition.trim()
  if (src === '') return { ok: true }
  const tk = tokenizeCondition(src)
  if (tk.error) return { ok: false, error: tk.error }
  const parser = new ConditionParser(tk.tokens)
  const parsed = parser.parse()
  if (parsed.error || !parsed.expr) return { ok: false, error: parsed.error ?? 'invalid condition' }
  try {
    // Fast path for a lone bare identifier: compare with the source node's branch label.
    if (parsed.expr.kind === 'ident' && !parsed.expr.name.includes('.')) {
      const r = getVariable(scope, parsed.expr.name)
      if (!r.found) {
        const branch = branchStringOf(scope.sourceOutput)
        return { ok: branch !== null && branch === parsed.expr.name }
      }
      return { ok: isTruthy(r.value) }
    }
    const value = evalExpr(parsed.expr, scope)
    if (value instanceof Label) {
      const branch = branchStringOf(scope.sourceOutput)
      return { ok: branch !== null && branch === value.name }
    }
    return { ok: isTruthy(value) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Evaluate `condition` for validation: checks syntax and returns all references that must be checked. */
export function conditionReferences(condition: string | null | undefined): ConditionInfo {
  if (condition === null || condition === undefined || condition.trim() === '') {
    return { valid: true, error: null, refs: [], bareIdents: [] }
  }
  return parseCondition(condition.trim())
}
