/** Application error carrying the HTTP status, stable error code and optional details. */
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details: unknown = null) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError
}

export const ERR = {
  invalidRequest: (message = 'Invalid request', details: unknown = null) =>
    new AppError(400, 'invalid_request', message, details),
  unauthenticated: (message = 'Authentication required', details: unknown = null) =>
    new AppError(401, 'unauthenticated', message, details),
  forbidden: (message = 'Forbidden', details: unknown = null) => new AppError(403, 'forbidden', message, details),
  csrfFailed: (message = 'Missing or invalid CSRF token', details: unknown = null) =>
    new AppError(403, 'csrf_failed', message, details),
  notFound: (message = 'Not found', code = 'not_found', details: unknown = null) =>
    new AppError(404, code, message, details),
  conflict: (message = 'Conflict', code = 'conflict', details: unknown = null) =>
    new AppError(409, code, message, details),
  validation: (message = 'Validation failed', details: unknown = null) =>
    new AppError(422, 'validation_failed', message, details),
  internal: (message = 'Internal server error', details: unknown = null) =>
    new AppError(500, 'internal_error', message, details),
}

export function errorBody(err: AppError): { error: { code: string; message: string; details: unknown } } {
  return { error: { code: err.code, message: err.message, details: err.details ?? null } }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}
