import { issue, type ValidationIssue } from './errors.js'

export interface SchemaIssue {
  path: string
  message: string
}

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) => hasOwn(b, key) && deepEqual(a[key], b[key]))
  }
  return false
}

function typeMatches(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

function validateNode(schema: unknown, value: unknown, path: string, errors: SchemaIssue[]): void {
  if (schema === true || schema === undefined) return
  if (schema === false) {
    errors.push({ path, message: 'is not allowed' })
    return
  }
  if (!isPlainObject(schema)) {
    errors.push({ path, message: 'schema node must be an object or boolean' })
    return
  }

  const record = schema

  if (hasOwn(record, 'type')) {
    const types = Array.isArray(record.type) ? record.type : [record.type]
    if (!types.some((type) => typeof type === 'string' && typeMatches(type, value))) {
      errors.push({ path, message: `must be of type ${types.join(' | ')}` })
      return
    }
  }

  if (hasOwn(record, 'const') && !deepEqual(record.const, value)) {
    errors.push({ path, message: 'must equal the allowed constant' })
  }
  if (Array.isArray(record.enum) && !record.enum.some((item) => deepEqual(item, value))) {
    errors.push({ path, message: `must be one of: ${record.enum.map((item) => JSON.stringify(item)).join(', ')}` })
  }

  if (typeof value === 'string') {
    const length = [...value].length
    if (typeof record.minLength === 'number' && length < record.minLength) {
      errors.push({ path, message: `must be at least ${record.minLength} characters` })
    }
    if (typeof record.maxLength === 'number' && length > record.maxLength) {
      errors.push({ path, message: `must be at most ${record.maxLength} characters` })
    }
    if (typeof record.pattern === 'string') {
      try {
        if (!new RegExp(record.pattern).test(value)) {
          errors.push({ path, message: `must match pattern ${record.pattern}` })
        }
      } catch {
        errors.push({ path, message: `schema pattern is not a valid regular expression: ${record.pattern}` })
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof record.minimum === 'number' && value < record.minimum) {
      errors.push({ path, message: `must be >= ${record.minimum}` })
    }
    if (typeof record.maximum === 'number' && value > record.maximum) {
      errors.push({ path, message: `must be <= ${record.maximum}` })
    }
    if (typeof record.exclusiveMinimum === 'number' && value <= record.exclusiveMinimum) {
      errors.push({ path, message: `must be > ${record.exclusiveMinimum}` })
    }
    if (typeof record.exclusiveMaximum === 'number' && value >= record.exclusiveMaximum) {
      errors.push({ path, message: `must be < ${record.exclusiveMaximum}` })
    }
    if (typeof record.multipleOf === 'number' && record.multipleOf > 0) {
      const quotient = value / record.multipleOf
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push({ path, message: `must be a multiple of ${record.multipleOf}` })
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof record.minItems === 'number' && value.length < record.minItems) {
      errors.push({ path, message: `must contain at least ${record.minItems} items` })
    }
    if (typeof record.maxItems === 'number' && value.length > record.maxItems) {
      errors.push({ path, message: `must contain at most ${record.maxItems} items` })
    }
    if (record.uniqueItems === true) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepEqual(value[i], value[j])) {
            errors.push({ path, message: 'must not contain duplicate items' })
            i = value.length
            break
          }
        }
      }
    }
    if (Array.isArray(record.items)) {
      record.items.forEach((itemSchema, index) => {
        if (index < value.length) validateNode(itemSchema, value[index], `${path}[${index}]`, errors)
      })
      if (value.length > record.items.length) {
        if (record.additionalItems === false) {
          errors.push({ path, message: `must contain at most ${record.items.length} items` })
        } else if (isPlainObject(record.additionalItems)) {
          for (let index = record.items.length; index < value.length; index += 1) {
            validateNode(record.additionalItems, value[index], `${path}[${index}]`, errors)
          }
        }
      }
    } else if (hasOwn(record, 'items')) {
      value.forEach((item, index) => validateNode(record.items, item, `${path}[${index}]`, errors))
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const object = value as Record<string, unknown>
    const properties = isPlainObject(record.properties) ? record.properties : {}
    const required = Array.isArray(record.required) ? record.required.filter((key): key is string => typeof key === 'string') : []
    for (const key of required) {
      if (!hasOwn(object, key) || object[key] === undefined) {
        errors.push({ path: path ? `${path}.${key}` : key, message: 'is required' })
      }
    }
    for (const [key, propertyValue] of Object.entries(object)) {
      if (propertyValue === undefined && !hasOwn(properties, key)) continue
      if (hasOwn(properties, key)) {
        validateNode(properties[key], propertyValue, path ? `${path}.${key}` : key, errors)
        continue
      }
      if (record.additionalProperties === false) {
        errors.push({ path: path ? `${path}.${key}` : key, message: 'is not an allowed property' })
      } else if (isPlainObject(record.additionalProperties)) {
        validateNode(record.additionalProperties, propertyValue, path ? `${path}.${key}` : key, errors)
      } else if (record.additionalProperties === true) {
        continue
      }
      const patternProperties = isPlainObject(record.patternProperties) ? record.patternProperties : {}
      for (const [pattern, patternSchema] of Object.entries(patternProperties)) {
        try {
          if (new RegExp(pattern).test(key)) {
            validateNode(patternSchema, propertyValue, path ? `${path}.${key}` : key, errors)
          }
        } catch {
          errors.push({ path: path ? `${path}.${key}` : key, message: `schema pattern is not a valid regular expression: ${pattern}` })
        }
      }
    }
    if (typeof record.minProperties === 'number' && Object.keys(object).length < record.minProperties) {
      errors.push({ path, message: `must have at least ${record.minProperties} properties` })
    }
    if (typeof record.maxProperties === 'number' && Object.keys(object).length > record.maxProperties) {
      errors.push({ path, message: `must have at most ${record.maxProperties} properties` })
    }
  }

  if (Array.isArray(record.allOf)) {
    for (const subSchema of record.allOf) validateNode(subSchema, value, path, errors)
  }
  if (Array.isArray(record.anyOf)) {
    const matches = record.anyOf.filter((subSchema) => validateNodeCollect(subSchema, value, path).length === 0)
    if (record.anyOf.length > 0 && matches.length === 0) {
      errors.push({ path, message: 'must match at least one allowed schema' })
    }
  }
  if (Array.isArray(record.oneOf)) {
    const matches = record.oneOf.filter((subSchema) => validateNodeCollect(subSchema, value, path).length === 0)
    if (matches.length !== 1) {
      errors.push({ path, message: matches.length === 0 ? 'must match one of the allowed schemas' : 'must match exactly one allowed schema' })
    }
  }
  if (hasOwn(record, 'not') && validateNodeCollect(record.not, value, path).length === 0) {
    errors.push({ path, message: 'must not match the forbidden schema' })
  }
}

function validateNodeCollect(schema: unknown, value: unknown, path: string): SchemaIssue[] {
  const errors: SchemaIssue[] = []
  validateNode(schema, value, path, errors)
  return errors
}

/** Validate a JSON value against the JSON Schema subset used by node configs. */
export function validateJsonSchema(schema: unknown, value: unknown): SchemaIssue[] {
  return validateNodeCollect(schema, value, '')
}

/**
 * Structural checks every node `configSchema` must pass:
 * top-level `type: "object"`, `additionalProperties: false`, and a well-formed
 * `properties` / `required` declaration.
 */
export function validateNodeConfigSchema(schema: unknown, path = 'configSchema'): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (!isPlainObject(schema)) {
    issues.push(issue('error', 'config-schema-invalid', 'configSchema 必须是 JSON Schema 对象', path))
    return issues
  }
  if (schema.type !== 'object') {
    issues.push(issue('error', 'config-schema-invalid', 'configSchema 顶层 type 必须为 "object"', `${path}.type`))
  }
  if (schema.additionalProperties !== false) {
    issues.push(issue('error', 'config-schema-invalid', 'configSchema 顶层 additionalProperties 必须为 false', `${path}.additionalProperties`))
  }
  if (hasOwn(schema, 'properties')) {
    if (!isPlainObject(schema.properties)) {
      issues.push(issue('error', 'config-schema-invalid', 'configSchema.properties 必须是对象', `${path}.properties`))
    } else {
      for (const [key, propertySchema] of Object.entries(schema.properties)) {
        if (!isPlainObject(propertySchema)) {
          issues.push(issue('error', 'config-schema-invalid', `属性 "${key}" 的 schema 必须是对象`, `${path}.properties.${key}`))
        }
      }
      if (hasOwn(schema, 'required')) {
        if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
          issues.push(issue('error', 'config-schema-invalid', 'configSchema.required 必须是字符串数组', `${path}.required`))
        } else {
          const properties = schema.properties as Record<string, unknown>
          for (const key of schema.required as string[]) {
            if (!hasOwn(properties, key)) {
              issues.push(
                issue('error', 'config-schema-invalid', `required 字段 "${key}" 未在 properties 中声明（additionalProperties 为 false 时无法满足）`, `${path}.required`),
              )
            }
          }
        }
      }
    }
  } else if (Array.isArray(schema.required) && schema.required.length > 0) {
    issues.push(issue('error', 'config-schema-invalid', '声明了 required 但缺少 properties', `${path}.properties`))
  }
  return issues
}

/** Validate a config value against a node's configSchema; returns human-readable issues. */
export function validateConfig(schema: unknown, config: unknown): ValidationIssue[] {
  return validateJsonSchema(schema, config).map((item) =>
    issue('error', 'config-invalid', item.message, item.path || 'config'),
  )
}
