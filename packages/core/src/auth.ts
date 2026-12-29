import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Component, Context } from 'cordis'
import type {
  AiTokenInfo,
  AuthContext,
  AuthService,
  Capability,
  CreateAiTokenResult,
  CreateUserInput,
  DbService,
  LoginResult,
  Role,
  UpdateUserInput,
  User,
} from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { nowIso, randomToken, sha256Hex } from './util.js'

export const ROLES: readonly Role[] = ['admin', 'editor', 'operator', 'viewer']
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const AI_TOKEN_PREFIX = 'eps_ai_'
const AI_TOKEN_NAME_MAX = 100

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_MAXMEM = 128 * 1024 * 1024

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/

export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  try {
    const n = Number(parts[1])
    const r = Number(parts[2])
    const p = Number(parts[3])
    const salt = Buffer.from(parts[4]!, 'hex')
    const expected = Buffer.from(parts[5]!, 'hex')
    if (!n || !r || !p || salt.length === 0 || expected.length === 0) return false
    const actual = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem: SCRYPT_MAXMEM })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

const CAPABILITIES: Record<Role, ReadonlySet<Capability>> = {
  admin: new Set<Capability>(['read', 'run', 'edit', 'admin']),
  editor: new Set<Capability>(['read', 'run', 'edit']),
  operator: new Set<Capability>(['read', 'run']),
  viewer: new Set<Capability>(['read']),
}

interface UserRow {
  id: number
  username: string
  display_name: string
  password_hash: string
  role: Role
  active: number
  created_at: string
  updated_at: string
}

interface SessionRow {
  token_hash: string
  user_id: number
  csrf_token: string
  created_at: string
  expires_at: string
}

interface AiTokenRow {
  id: number
  user_id: number
  name: string
  token_hash: string
  created_at: string
}

function mapUser(row: Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'active'>): User {
  return {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    active: Boolean(row.active),
  }
}

interface ThrottleBucket {
  failures: number[]
}

const THROTTLE_WINDOW_MS = 5 * 60 * 1000
const THROTTLE_MAX_FAILURES_USER = 5
const THROTTLE_MAX_FAILURES_IP = 20

export class Auth implements AuthService {
  private readonly throttle = new Map<string, ThrottleBucket>()

  constructor(private readonly db: DbService) {}

  hashPassword(password: string): string {
    return hashPassword(password)
  }

  verifyPassword(password: string, stored: string): boolean {
    return verifyPassword(password, stored)
  }

  can(role: Role, capability: Capability): boolean {
    return CAPABILITIES[role]?.has(capability) ?? false
  }

  private assertUsername(username: unknown): string {
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
      throw ERR.invalidRequest('username must be 2-64 characters: letters, digits, dot, underscore or dash, starting with a letter or digit')
    }
    return username
  }

  private assertPassword(password: unknown): string {
    if (typeof password !== 'string' || password.length < 6) {
      throw ERR.invalidRequest('password must be a string of at least 6 characters')
    }
    return password
  }

  private assertRole(role: unknown): Role {
    if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
      throw ERR.invalidRequest(`role must be one of: ${ROLES.join(', ')}`)
    }
    return role as Role
  }

  private assertDisplayName(displayName: unknown, fallback: string): string {
    if (displayName === undefined || displayName === null || displayName === '') return fallback
    if (typeof displayName !== 'string' || displayName.length > 100) {
      throw ERR.invalidRequest('displayName must be a string of at most 100 characters')
    }
    return displayName
  }

  // --- throttling ---------------------------------------------------------

  private throttleKeys(username: string, ip?: string | null): string[] {
    const keys = [`u:${username}`]
    if (ip) keys.push(`ip:${ip}`)
    return keys
  }

  private throttleLimit(key: string): number {
    return key.startsWith('ip:') ? THROTTLE_MAX_FAILURES_IP : THROTTLE_MAX_FAILURES_USER
  }

  private checkThrottle(username: string, ip?: string | null): void {
    const now = Date.now()
    for (const key of this.throttleKeys(username, ip)) {
      const bucket = this.throttle.get(key)
      if (!bucket) continue
      bucket.failures = bucket.failures.filter((t) => now - t < THROTTLE_WINDOW_MS)
      if (bucket.failures.length === 0) {
        this.throttle.delete(key)
        continue
      }
      if (bucket.failures.length >= this.throttleLimit(key)) {
        throw new AppError(429, 'too_many_attempts', 'Too many failed login attempts; try again later')
      }
    }
  }

  private recordFailure(username: string, ip?: string | null): void {
    const now = Date.now()
    for (const key of this.throttleKeys(username, ip)) {
      const bucket = this.throttle.get(key) ?? { failures: [] }
      bucket.failures = bucket.failures.filter((t) => now - t < THROTTLE_WINDOW_MS)
      bucket.failures.push(now)
      this.throttle.set(key, bucket)
    }
  }

  private clearFailures(username: string, ip?: string | null): void {
    for (const key of this.throttleKeys(username, ip)) this.throttle.delete(key)
  }

  // --- sessions -----------------------------------------------------------

  login(username: string, password: string, ip?: string | null): LoginResult | null {
    if (typeof username !== 'string' || typeof password !== 'string') return null
    this.checkThrottle(username, ip)
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', [username])
    // Always run a scrypt verification so unknown users and wrong passwords take comparable time.
    const stored = row?.password_hash ?? hashPassword('invalid-password-placeholder')
    const ok = verifyPassword(password, stored)
    if (!row || !ok || !row.active) {
      this.recordFailure(username, ip)
      return null
    }
    this.clearFailures(username, ip)
    const sessionToken = randomToken(32)
    const csrfToken = randomToken(24)
    const now = Date.now()
    this.db.run(
      'INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      [
        sha256Hex(sessionToken),
        row.id,
        csrfToken,
        new Date(now).toISOString(),
        new Date(now + SESSION_TTL_MS).toISOString(),
        new Date(now).toISOString(),
      ],
    )
    return { user: mapUser(row), sessionToken, csrfToken }
  }

  logoutByToken(token: string): void {
    if (!token) return
    this.db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256Hex(token)])
  }

  authenticate(token: string): AuthContext | null {
    if (!token) return null
    const tokenHash = sha256Hex(token)
    const session = this.db.get<SessionRow>('SELECT * FROM sessions WHERE token_hash = ?', [tokenHash])
    if (session) {
      if (Date.parse(session.expires_at) <= Date.now()) {
        this.db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash])
        return null
      }
      const userRow = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [session.user_id])
      if (!userRow || !userRow.active) {
        this.db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash])
        return null
      }
      return { user: mapUser(userRow), csrfToken: session.csrf_token, tokenHash, kind: 'session' }
    }
    // Long-lived agent access tokens are hashed like session tokens but have no expiry; they are
    // revoked explicitly, or implicitly when the owning user is deactivated or deleted.
    const aiToken = this.db.get<AiTokenRow>('SELECT * FROM ai_tokens WHERE token_hash = ?', [tokenHash])
    if (!aiToken) return null
    const userRow = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [aiToken.user_id])
    if (!userRow || !userRow.active) {
      return null
    }
    return { user: mapUser(userRow), csrfToken: '', tokenHash, kind: 'agentToken' }
  }

  seedAdmin(username: string, password: string): boolean {
    const count = Number(this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users')?.c ?? 0)
    if (count > 0) return false
    this.assertUsername(username)
    this.assertPassword(password)
    this.insertUser({ username, displayName: 'Administrator', password, role: 'admin' })
    return true
  }

  // --- users --------------------------------------------------------------

  listUsers(): User[] {
    const rows = this.db.all<UserRow>('SELECT * FROM users ORDER BY id ASC')
    return rows.map(mapUser)
  }

  getUser(id: number): User | undefined {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id])
    return row ? mapUser(row) : undefined
  }

  private insertUser(input: CreateUserInput): User {
    const username = this.assertUsername(input.username)
    const password = this.assertPassword(input.password)
    const role = this.assertRole(input.role)
    const displayName = this.assertDisplayName(input.displayName, username)
    const active = input.active === false ? 0 : 1
    const existing = this.db.get<{ id: number }>('SELECT id FROM users WHERE username = ?', [username])
    if (existing) throw ERR.conflict(`Username "${username}" already exists`, 'username_exists')
    const now = nowIso()
    const result = this.db.run(
      'INSERT INTO users (username, display_name, password_hash, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [username, displayName, hashPassword(password), role, active, now, now],
    )
    return {
      id: Number(result.lastInsertRowid),
      username,
      displayName,
      role,
      active: active === 1,
    }
  }

  createUser(input: CreateUserInput): User {
    if (!input || typeof input !== 'object') throw ERR.invalidRequest('Invalid user payload')
    return this.insertUser(input)
  }

  private countOtherActiveAdmins(excludeId: number): number {
    return Number(
      this.db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND active = 1 AND id != ?",
        [excludeId],
      )?.c ?? 0,
    )
  }

  updateUser(id: number, patch: UpdateUserInput): User {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id])
    if (!row) throw ERR.notFound('User not found')
    if (!patch || typeof patch !== 'object') throw ERR.invalidRequest('Invalid user patch')
    let username = row.username
    let displayName = row.display_name
    let role = row.role
    let active = Boolean(row.active)
    let passwordHash = row.password_hash

    if (patch.username !== undefined) {
      username = this.assertUsername(patch.username)
      if (username !== row.username) {
        const dup = this.db.get<{ id: number }>('SELECT id FROM users WHERE username = ? AND id != ?', [username, id])
        if (dup) throw ERR.conflict(`Username "${username}" already exists`, 'username_exists')
      }
    }
    if (patch.displayName !== undefined) displayName = this.assertDisplayName(patch.displayName, row.username)
    if (patch.role !== undefined) role = this.assertRole(patch.role)
    if (patch.active !== undefined) {
      if (typeof patch.active !== 'boolean') throw ERR.invalidRequest('active must be a boolean')
      active = patch.active
    }
    if (patch.password !== undefined) passwordHash = hashPassword(this.assertPassword(patch.password))

    const wasActiveAdmin = row.role === 'admin' && Boolean(row.active)
    const staysActiveAdmin = role === 'admin' && active
    if (wasActiveAdmin && !staysActiveAdmin && this.countOtherActiveAdmins(id) === 0) {
      throw ERR.conflict('The last active administrator cannot be disabled or demoted', 'last_admin')
    }

    this.db.run(
      'UPDATE users SET username = ?, display_name = ?, password_hash = ?, role = ?, active = ?, updated_at = ? WHERE id = ?',
      [username, displayName, passwordHash, role, active ? 1 : 0, nowIso(), id],
    )
    if (!active || patch.password !== undefined) {
      // Deactivating or changing the password revokes existing sessions.
      this.db.run('DELETE FROM sessions WHERE user_id = ?', [id])
    }
    if (!active) {
      // Deactivation also revokes agent access tokens; reactivation requires issuing new ones.
      this.db.run('DELETE FROM ai_tokens WHERE user_id = ?', [id])
    }
    return { id: Number(row.id), username, displayName, role, active }
  }

  changePassword(userId: number, currentPassword: string, newPassword: string, keepTokenHash?: string): void {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [userId])
    if (!row) throw ERR.notFound('User not found')
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, row.password_hash)) {
      throw new AppError(400, 'invalid_current_password', 'Current password is incorrect')
    }
    const nextPassword = this.assertPassword(newPassword)
    this.db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
      hashPassword(nextPassword),
      nowIso(),
      userId,
    ])
    if (keepTokenHash) {
      this.db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', [userId, keepTokenHash])
    } else {
      this.db.run('DELETE FROM sessions WHERE user_id = ?', [userId])
    }
  }

  // --- agent access tokens ---------------------------------------------------

  createAiToken(userId: number, name: string): CreateAiTokenResult {
    const user = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [userId])
    if (!user) throw ERR.notFound('User not found')
    if (typeof name !== 'string') throw ERR.invalidRequest('name must be a string')
    const trimmed = name.trim()
    if (trimmed === '' || trimmed.length > AI_TOKEN_NAME_MAX) {
      throw ERR.invalidRequest(`name must be 1-${AI_TOKEN_NAME_MAX} characters`)
    }
    const token = `${AI_TOKEN_PREFIX}${randomToken(32)}`
    const createdAt = nowIso()
    const result = this.db.run(
      'INSERT INTO ai_tokens (user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)',
      [userId, trimmed, sha256Hex(token), createdAt],
    )
    return { id: Number(result.lastInsertRowid), name: trimmed, createdAt, token }
  }

  listAiTokens(userId: number): AiTokenInfo[] {
    const rows = this.db.all<{ id: number; name: string; created_at: string }>(
      'SELECT id, name, created_at FROM ai_tokens WHERE user_id = ? ORDER BY id DESC',
      [userId],
    )
    return rows.map((row) => ({ id: Number(row.id), name: row.name, createdAt: row.created_at }))
  }

  revokeAiToken(userId: number, id: number): void {
    const row = this.db.get<{ id: number }>('SELECT id FROM ai_tokens WHERE id = ? AND user_id = ?', [id, userId])
    if (!row) throw ERR.notFound('agent access token not found')
    this.db.run('DELETE FROM ai_tokens WHERE id = ? AND user_id = ?', [id, userId])
  }

  deleteUser(id: number, actorId?: number): void {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id])
    if (!row) throw ERR.notFound('User not found')
    if (actorId !== undefined && Number(row.id) === Number(actorId)) {
      throw ERR.conflict('A user cannot delete their own account through the API', 'cannot_delete_self')
    }
    if (row.role === 'admin' && Boolean(row.active) && this.countOtherActiveAdmins(id) === 0) {
      throw ERR.conflict('The last active administrator cannot be deleted', 'last_admin')
    }
    // Clear job ownership and authorizations for the deleted account; jobs without a valid
    // owner stay admin-only until an administrator assigns a new owner. Keep other users'
    // authorization rows (inert while unowned) so they apply again after reassignment.
    this.db.transaction(() => {
      this.db.run('UPDATE jobs SET owner_user_id = NULL WHERE owner_user_id = ?', [id])
      this.db.run('DELETE FROM job_authorizations WHERE user_id = ?', [id])
      this.db.run('DELETE FROM users WHERE id = ?', [id])
    })
  }
}

export const authPlugin: Component = {
  name: 'eps-auth',
  inject: ['db'],
  apply(ctx: Context) {
    const auth = new Auth(ctx.db)
    ctx.provide('auth', auth)
  },
}
