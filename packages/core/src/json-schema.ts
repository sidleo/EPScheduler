/** Small JSON Schema (draft-07 subset) validator used for node config validation. No remote $ref, no custom keywords. */

export interface SchemaValidationError {
  path: string
  message: string
}

type Schema = Record<string, unknown> | boolean

function typeOfValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOfValue(value)
  if (type === 'number') return actual === 'number' || actual === 'integer'
  if (type === 'integer') return actual === 'integer'
  return actual === type
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a as Record<string, unknown>)
    const kb = Object.keys(b as Record<string, unknown>)
    if (ka.length !== kb.length) return false
    return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  }
  return false
}

export function validateJsonSchema(schema: unknown, value: unknown, path = ''): SchemaValidationError[] {
  const errors: SchemaValidationError[] = []
  validateInto(schema as Schema, value, path, errors, 0)
  return errors
}

function validateInto(schema: Schema, value: unknown, path: string, errors: SchemaValidationError[], depth: number): void {
  if (depth > 64) {
    errors.push({ path: path || '$', message: 'schema nesting too deep' })
    return
  }
  if (schema === true || schema === undefined || schema === null) return
  if (schema === false) {
    errors.push({ path: path || '$', message: 'is not allowed' })
    return
  }
  if (typeof schema !== 'object' || Array.isArray(schema)) return
  const p = path || '$'

  if (typeof schema.type === 'string') {
    if (!matchesType(value, schema.type)) {
      errors.push({ path: p, message: `must be ${schema.type}` })
      return
    }
  } else if (Array.isArray(schema.type)) {
    const ok = (schema.type as unknown[]).some((t) => typeof t === 'string' && matchesType(value, t))
    if (!ok) {
      errors.push({ path: p, message: `must be one of: ${(schema.type as unknown[]).join(', ')}` })
      return
    }
  }

  if (schema.enum !== undefined && Array.isArray(schema.enum)) {
    if (!(schema.enum as unknown[]).some((v) => deepEqual(v, value))) {
      errors.push({ path: p, message: `must be one of: ${(schema.enum as unknown[]).map((v) => JSON.stringify(v)).join(', ')}` })
    }
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push({ path: p, message: `must equal ${JSON.stringify(schema.const)}` })
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path: p, message: `must be at least ${schema.minLength} characters` })
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path: p, message: `must be at most ${schema.maxLength} characters` })
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push({ path: p, message: `must match pattern ${schema.pattern}` })
      } catch {
        /* invalid pattern in schema: ignore */
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path: p, message: `must be >= ${schema.minimum}` })
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path: p, message: `must be <= ${schema.maximum}` })
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push({ path: p, message: `must be > ${schema.exclusiveMinimum}` })
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push({ path: p, message: `must be < ${schema.exclusiveMaximum}` })
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf !== 0) {
      const q = value / schema.multipleOf
      if (Math.abs(q - Math.round(q)) > 1e-9) errors.push({ path: p, message: `must be a multiple of ${schema.multipleOf}` })
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: p, message: `must contain at least ${schema.minItems} items` })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: p, message: `must contain at most ${schema.maxItems} items` })
    }
    if (schema.uniqueItems === true) {
      const seen: unknown[] = []
      for (const item of value) {
        if (seen.some((s) => deepEqual(s, item))) {
          errors.push({ path: p, message: 'must contain unique items' })
          break
        }
        seen.push(item)
      }
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (let i = 0; i < schema.items.length && i < value.length; i++) {
          validateInto(schema.items[i] as Schema, value[i], `${path}[${i}]`, errors, depth + 1)
        }
      } else {
        value.forEach((item, i) => validateInto(schema.items as Schema, item, `${path}[${i}]`, errors, depth + 1))
      }
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props = (schema.properties ?? {}) as Record<string, Schema>
    if (Array.isArray(schema.required)) {
      for (const key of schema.required as unknown[]) {
        if (typeof key === 'string' && !(key in obj)) {
          errors.push({ path: path ? `${path}.${key}` : key, message: 'is required' })
        }
      }
    }
    for (const [key, v] of Object.entries(obj)) {
      if (key in props) {
        validateInto(props[key]!, v, path ? `${path}.${key}` : key, errors, depth + 1)
      } else if (schema.additionalProperties === false) {
        errors.push({ path: path ? `${path}.${key}` : key, message: 'is not allowed' })
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateInto(schema.additionalProperties as Schema, v, path ? `${path}.${key}` : key, errors, depth + 1)
      }
    }
    if (typeof schema.minProperties === 'number' && Object.keys(obj).length < schema.minProperties) {
      errors.push({ path: p, message: `must have at least ${schema.minProperties} properties` })
    }
    if (typeof schema.maxProperties === 'number' && Object.keys(obj).length > schema.maxProperties) {
      errors.push({ path: p, message: `must have at most ${schema.maxProperties} properties` })
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateInto(sub as Schema, value, path, errors, depth + 1)
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as unknown[]).some((sub) => validateJsonSchema(sub, value, path).length === 0)
    if (!ok) errors.push({ path: p, message: 'must match at least one allowed schema' })
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as unknown[]).filter((sub) => validateJsonSchema(sub, value, path).length === 0).length
    if (matches !== 1) errors.push({ path: p, message: 'must match exactly one allowed schema' })
  }
  if (schema.not !== undefined) {
    if (validateJsonSchema(schema.not, value, path).length === 0) errors.push({ path: p, message: 'must not match the disallowed schema' })
  }
}
