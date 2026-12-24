import type { JobVariableDef, JobVariableType, VariableValidationIssue, VariableValidationReason } from '@epscheduler/sdk'
import { AppError } from './errors.js'
import { isPlainObject } from './util.js'

export const JOB_VARIABLE_TYPES = ['string', 'number', 'boolean', 'json'] as const
export const JOB_VARIABLE_TYPE_SET: ReadonlySet<string> = new Set(JOB_VARIABLE_TYPES)
/** Variable keys allow letters, digits and underscore only (no dashes). */
export const VARIABLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Names reserved for built-in template namespaces / node keys. */
export const RESERVED_VARIABLE_NAMES: ReadonlySet<string> = new Set(['params', 'run', '_eps'])

/** A secretRef must be a non-empty string with no whitespace or control characters. */
export function isValidSecretRef(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/\s/.test(value) && !/[\x00-\x1f\x7f]/.test(value)
}

/** True when a variable definition is secret (explicit `secret: true` or carries `secretRef`). */
export function isSecretVariableDef(raw: unknown): boolean {
  return isPlainObject(raw) && (raw.secret === true || raw.secretRef !== undefined)
}

/** Marker persisted in run params_json instead of the resolved secret value. */
export function secretRefMarker(ref: string): string {
  return ref.startsWith('secret://') || ref.startsWith('secret:') ? ref : `secret://${ref}`
}

export type { VariableValidationIssue, VariableValidationReason }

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
 * Secret-ref resolution/override rules are handled by `prepareRunParams`.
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

/** Throw the stable 422 variable validation error for the given issues. */
export function throwVariableValidationError(issues: VariableValidationIssue[]): void {
  if (issues.length === 0) return
  const detail = issues.map((f) => `${f.key} (${f.reason})`).join(', ')
  throw new AppError(422, 'variable_validation_failed', `Variable validation failed: ${detail}`, { variables: issues })
}

/** Backward-compatible helper for non-secret definitions; throws the stable 422 error. */
export function assertVariableValues(defs: unknown, params: Record<string, unknown>): void {
  throwVariableValidationError(validateVariableValues(defs, params))
}

export interface SecretResolver {
  require(name: string): string
}

export interface PrepareRunParamsInput {
  defs: unknown
  defaultParams: Record<string, unknown>
  /** Persisted params from the prior run (retry/rerun); secretRef entries are ignored and re-resolved. */
  priorParams?: Record<string, unknown>
  /** User-supplied start/rerun params; any secretRef key here is rejected as override_not_allowed. */
  overrideParams?: Record<string, unknown>
  secrets: SecretResolver
}

export interface PreparedRunParams {
  issues: VariableValidationIssue[]
  /** Params safe to persist in runs.params_json: secretRef values are `secret://<ref>` markers only. */
  storedParams: Record<string, unknown>
  /** Params for node execution/hooks/templates with secretRef values resolved from ctx.secrets. */
  executionParams: Record<string, unknown>
}

/**
 * Merge default/prior/override params for a run:
 * - ordinary variables: defaultParams ← priorParams ← overrideParams (existing behavior);
 * - secretRef variables: plaintext defaults/overrides are rejected (`override_not_allowed`), prior
 *   persisted markers are ignored, and the value is resolved through ctx.secrets.require(ref)
 *   (`secret_unavailable` on failure). Only the `secret://<ref>` marker is persisted.
 */
export function prepareRunParams(input: PrepareRunParamsInput): PreparedRunParams {
  const { defs, secrets } = input
  const defaultParams = isPlainObject(input.defaultParams) ? input.defaultParams : {}
  const priorParams = isPlainObject(input.priorParams) ? input.priorParams : {}
  const overrideParams = isPlainObject(input.overrideParams) ? input.overrideParams : {}
  const secretKeys = new Map<string, string | null>() // key -> valid ref (or null when invalid)

  if (Array.isArray(defs)) {
    for (const raw of defs) {
      if (!isPlainObject(raw) || typeof raw.key !== 'string' || raw.key === '') continue
      if (raw.secretRef === undefined) continue
      secretKeys.set(raw.key, raw.type === 'string' && isValidSecretRef(raw.secretRef) ? raw.secretRef : null)
    }
  }

  const merged: Record<string, unknown> = { ...defaultParams }
  for (const [k, v] of Object.entries(priorParams)) {
    if (secretKeys.has(k)) continue
    merged[k] = v
  }
  for (const [k, v] of Object.entries(overrideParams)) {
    if (secretKeys.has(k)) continue
    merged[k] = v
  }
  for (const key of secretKeys.keys()) delete merged[key]

  const issues: VariableValidationIssue[] = []
  const resolvedSecrets: Record<string, unknown> = {}

  if (Array.isArray(defs)) {
    for (const raw of defs) {
      if (!isPlainObject(raw)) continue
      const key = raw.key
      const type = raw.type
      if (typeof key !== 'string' || key === '' || typeof type !== 'string' || !JOB_VARIABLE_TYPE_SET.has(type)) continue

      if (secretKeys.has(key)) {
        const ref = secretKeys.get(key) ?? null
        const overrideAttempt = Object.prototype.hasOwnProperty.call(overrideParams, key)
        const defaultAttempt = Object.prototype.hasOwnProperty.call(defaultParams, key)
        if (overrideAttempt || defaultAttempt) {
          issues.push({ key, reason: 'override_not_allowed' })
          continue
        }
        if (ref === null) {
          issues.push({ key, reason: 'secret_unavailable' })
          continue
        }
        try {
          const value = secrets.require(ref)
          if (typeof value !== 'string') throw new Error('secret did not resolve to a string')
          resolvedSecrets[key] = value
          merged[key] = secretRefMarker(ref)
        } catch {
          issues.push({ key, reason: 'secret_unavailable' })
        }
        continue
      }

      const value = merged[key]
      if (value === undefined) {
        if (raw.required === true) issues.push({ key, reason: 'missing' })
        continue
      }
      if (!variableValueMatchesType(type, value)) issues.push({ key, reason: 'invalid_type' })
    }
  }

  return {
    issues,
    storedParams: merged,
    executionParams: { ...merged, ...resolvedSecrets },
  }
}

export function assertPreparedRunParams(prepared: PreparedRunParams): void {
  throwVariableValidationError(prepared.issues)
}

/**
 * Resolve persisted secretRef markers to actual secret values for execution. The persisted
 * params_json only ever contains `secret://<ref>` markers; the resolved values are never stored.
 * Throws when a referenced secret is currently unavailable.
 */
export function resolveExecutionParams(
  defs: unknown,
  storedParams: Record<string, unknown>,
  secrets: SecretResolver,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...storedParams }
  if (!Array.isArray(defs)) return out
  for (const raw of defs) {
    if (!isPlainObject(raw) || typeof raw.key !== 'string' || raw.type !== 'string' || raw.secretRef === undefined) continue
    if (!isValidSecretRef(raw.secretRef)) continue
    const value = secrets.require(raw.secretRef)
    if (typeof value !== 'string') throw new Error(`Secret "${raw.secretRef}" did not resolve to a string`)
    out[raw.key] = value
  }
  return out
}

/**
 * Copy params with every present secret variable value replaced by `'***'` (absent keys are
 * not added; non-secret keys are left untouched). The input object is never mutated.
 */
export function maskSecretParams(defs: unknown, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params }
  if (!Array.isArray(defs)) return out
  for (const raw of defs) {
    if (!isSecretVariableDef(raw) || typeof raw.key !== 'string') continue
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
      if (!isSecretVariableDef(raw) || typeof raw.key !== 'string') continue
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
