import type { Component, Context } from 'cordis'
import type { SecretsService } from '@epscheduler/sdk'

function normalizeSecretName(name: string): string {
  let key = String(name ?? '').trim()
  if (key.startsWith('secret://')) key = key.slice('secret://'.length)
  else if (key.startsWith('secret:')) key = key.slice('secret:'.length)
  return key
}

function envName(key: string): string {
  return `EPS_SECRET_${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

/** In-memory / environment credential resolution. Values are never persisted, logged or audited. */
export class Secrets implements SecretsService {
  private readonly overrides = new Map<string, string>()

  get(name: string): string | undefined {
    const key = normalizeSecretName(name)
    if (!key) return undefined
    if (this.overrides.has(key)) return this.overrides.get(key)
    const value = process.env[envName(key)]
    return value === undefined || value === '' ? undefined : value
  }

  has(name: string): boolean {
    return this.get(name) !== undefined
  }

  require(name: string): string {
    const key = normalizeSecretName(name)
    const value = this.get(key)
    if (value === undefined) throw new Error(`Secret "${key}" is not configured (set ${envName(key)} or register it in memory)`)
    return value
  }

  set(name: string, value: string): void {
    const key = normalizeSecretName(name)
    if (!key) throw new Error('Secret name must not be empty')
    this.overrides.set(key, String(value))
  }

  delete(name: string): boolean {
    return this.overrides.delete(normalizeSecretName(name))
  }
}

export const secretsPlugin: Component = {
  name: 'eps-secrets',
  apply(ctx: Context) {
    const secrets = new Secrets()
    ctx.provide('secrets', secrets)
  },
}
