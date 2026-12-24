import type { JobVariableDef, JobVariableType } from '@epscheduler/sdk'
import { AppError } from './errors.js'
import { isPlainObject } from './util.js'

export const JOB_VARIABLE_TYPES = ['string', 'number', 'boolean', 'json'] as const
export const JOB_VARIABLE_TYPE_SET: ReadonlySet<string> = new Set(JOB_VARIABLE_TYPES)
/** Variable keys allow letters, digits and underscore only (no dashes). */
export const VARIABLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Names reserved for built-in template namespaces / node keys. */
export const RESERVED_VARIABLE_NAMES: ReadonlySet<string> = new Set(['params', 'run', '_eps'])

export interface VariableValidationIssue {
  key: string
  reason: 'missing' | 'invalid_type'
}

/** True when `value` satisfies a job variable's declared type (no implicit string/number coercion). */
export function variableValueMatchesType(type: JobVariableType | string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'json':
      // Any JSON value is accepted, including null/objects/arrays/strings/numbers/booleans.
      return value !== undefined && typeof value !== 'function' && typeof value !== 'symbol' && typeof value !== 'bigint'
    default:
      return false
  }
}

/**
 * Validate merged run params against variableDefs. Required variables whose merged value is
 * absent/undefined are `missing`; present non-undefined values must match the declared type.
 */
export function validateVariableValues(defs: unknown, params: Record<string, unknown>): VariableValidationIssue[] {
  const issues: VariableValidationIssue[] = []
  if (!Array.isArray(defs)) return issues
  for (const raw of defs) {
    if (!isPlainObject(raw)) continue
    const key = raw.key
    const type = raw.type
    if (typeof key !== 'string' || key === '' || typeof type !== 'string' || !JOB_VARIABLE_TYPE_SET.has(type)) continue
    const value = Object.prototype.hasOwnProperty.call(params, key) ? params[key] : undefined
    if (value === undefined) {
      if (raw.required === true) issues.push({ key, reason: 'missing' })
      continue
    }
    if (!variableValueMatchesType(type, value)) issues.push({ key, reason: 'invalid_type' })
  }
  return issues
}

/** Throw the stable 422 variable validation error when merged params do not satisfy variableDefs. */
export function assertVariableValues(defs: unknown, params: Record<string, unknown>): void {
  const failures = validateVariableValues(defs, params)
  if (failures.length === 0) return
  const detail = failures.map((f) => `${f.key} (${f.reason})`).join(', ')
  throw new AppError(422, 'variable_validation_failed', `Variable validation failed: ${detail}`, { variables: failures })
}

/**
 * Copy params with every present secret variable value replaced by `'***'` (absent keys are
 * not added; non-secret keys are left untouched). The input object is never mutated.
 */
export function maskSecretParams(defs: unknown, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params }
  if (!Array.isArray(defs)) return out
  for (const raw of defs) {
    if (!isPlainObject(raw) || raw.secret !== true || typeof raw.key !== 'string') continue
    const key = raw.key
    if (!Object.prototype.hasOwnProperty.call(out, key) || out[key] === undefined) continue
    out[key] = '***'
  }
  return out
}

/** String/number secret values of this run that must be scrubbed from log lines (empty strings skipped). */
export function secretLogValues(defs: unknown, params: Record<string, unknown>): string[] {
  const values = new Set<string>()
  if (Array.isArray(defs)) {
    for (const raw of defs) {
      if (!isPlainObject(raw) || raw.secret !== true || typeof raw.key !== 'string') continue
      const key = raw.key
      if (!Object.prototype.hasOwnProperty.call(params, key)) continue
      const value = params[key]
      if (typeof value === 'string') {
        if (value !== '') values.add(value)
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        values.add(String(value))
      }
    }
  }
  // Replace longer values first so one secret being a substring of another does not leave fragments.
  return [...values].sort((a, b) => b.length - a.length)
}

/** Replace all occurrences of the given secret values in `text` with `***`. */
export function maskSecretsInText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret === '') continue
    if (out.includes(secret)) out = out.split(secret).join('***')
  }
  return out
}

export type { JobVariableDef }
