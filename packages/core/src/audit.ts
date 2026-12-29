import type { Component, Context } from 'cordis'
import type { AuditInput, AuditRecord, AuditService, DbService, Paginated } from '@epscheduler/sdk'
import { parsePagination, safeJsonParse } from './util.js'

const SENSITIVE_KEY_RE = /^(?:pass(?:word|wd)?|pwd|secret|secrets|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|authorization|proxy[_-]?authorization|cookie|set[_-]?cookie|credential|credentials|private[_-]?key|session|session[_-]?id|webhook[_-]?token|client[_-]?secret)$/i

export const REDACTED = '[REDACTED]'

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/gh[pousr]_[A-Za-z0-9_]{8,}/g, 'ghp_[REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{8,}/g, 'github_pat_[REDACTED]'],
  [/tok_live_[A-Za-z0-9_]+/g, 'tok_live_[REDACTED]'],
  [/eps_ai_[A-Za-z0-9_-]{8,}/g, 'eps_ai_[REDACTED]'],
  [/Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [REDACTED]'],
]

/** Recursively redact secrets by key and by well-known token patterns. Never mutates the input. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[TRUNCATED]'
  if (typeof value === 'string') return redactString(value)
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) out[key] = REDACTED
      else out[key] = redactValue(v, depth + 1)
    }
    return out
  }
  return value
}

export function redactString(input: string): string {
  let out = input
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement)
  // Strip credentials embedded in URLs: scheme://user:pass@host -> scheme://[REDACTED]@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
  return out
}

interface AuditRow {
  id: number
  at: string
  actor: string | null
  action: string
  target: string | null
  details: string | null
  ip: string | null
}

export class Audit implements AuditService {
  constructor(private readonly db: DbService) {}

  record(input: AuditInput): void {
    const details = input.details === undefined || input.details === null ? null : redactValue(input.details)
    this.db.run(
      'INSERT INTO audits (at, actor, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?)',
      [
        new Date().toISOString(),
        input.actor ?? null,
        input.action,
        input.target ?? null,
        details === null ? null : JSON.stringify(details),
        input.ip ?? null,
      ],
    )
  }

  list(query: { page?: number; size?: number; action?: string; actor?: string } = {}): Paginated<AuditRecord> {
    const { page, size } = parsePagination(query)
    const where: string[] = []
    const params: (string | number)[] = []
    if (query.action) {
      where.push('action LIKE ?')
      params.push(`%${query.action}%`)
    }
    if (query.actor) {
      where.push('actor = ?')
      params.push(query.actor)
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const total = Number((this.db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM audits ${clause}`, params)?.c ?? 0))
    const rows = this.db.all<AuditRow>(
      `SELECT id, at, actor, action, target, details, ip FROM audits ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size],
    )
    const items: AuditRecord[] = rows.map((row) => ({
      id: Number(row.id),
      at: row.at,
      actor: row.actor,
      action: row.action,
      target: row.target,
      details: row.details ? redactValue(safeJsonParse<Record<string, unknown>>(row.details, {})) as Record<string, unknown> : null,
      ip: row.ip,
    }))
    return { items, total, page, size }
  }

  redact(value: unknown): unknown {
    return redactValue(value)
  }
}

export const auditPlugin: Component = {
  name: 'eps-audit',
  inject: ['db'],
  apply(ctx: Context) {
    const audit = new Audit(ctx.db)
    ctx.provide('audit', audit)
  },
}
