import type { Component, Context } from 'cordis'
import type { SecretProvider, SecretProviderInfo, SecretsService } from '@epscheduler/sdk'
import { AppError } from './errors.js'

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function normalizeSecretName(name: string): string {
  let key = String(name ?? '').trim()
  if (key.startsWith('secret://')) key = key.slice('secret://'.length)
  else if (key.startsWith('secret:')) key = key.slice('secret:'.length)
  return key
}

function envName(key: string): string {
  return `EPS_SECRET_${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

interface ProviderRecord {
  id: string
  label?: string
  provider: SecretProvider
}

/**
 * In-memory / pluggable-provider / environment credential resolution.
 * Resolution precedence: in-memory overrides (`set`) > registered providers in registration
 * order > `EPS_SECRET_*` environment variables. Values are never persisted, logged or audited.
 */
export class Secrets implements SecretsService {
  private readonly overrides = new Map<string, string>()
  private readonly providers: ProviderRecord[] = []

  get(name: string): string | undefined {
    const key = normalizeSecretName(name)
    if (!key) return undefined
    if (this.overrides.has(key)) return this.overrides.get(key)
    for (const rec of this.providers) {
      try {
        const value = rec.provider.get(key)
        if (typeof value === 'string') return value
      } catch {
        // A failing provider must not break resolution through later providers/environment.
      }
    }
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

  registerProvider(provider: SecretProvider): () => void {
    if (provider === null || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new AppError(400, 'invalid_request', 'Secret provider must be an object')
    }
    const id = typeof provider.id === 'string' ? provider.id.trim() : ''
    if (id === '') throw new AppError(400, 'invalid_request', 'Secret provider id must be a non-empty string')
    if (CONTROL_CHARS.test(id)) throw new AppError(400, 'invalid_request', 'Secret provider id must not contain control characters')
    if (provider.label !== undefined && typeof provider.label !== 'string') {
      throw new AppError(400, 'invalid_request', 'Secret provider label must be a string when provided')
    }
    if (typeof provider.get !== 'function') {
      throw new AppError(400, 'invalid_request', 'Secret provider get must be a function')
    }
    if (this.providers.some((rec) => rec.id === id)) {
      throw new AppError(409, 'secret_provider_conflict', `Secret provider "${id}" is already registered`)
    }
    const label = typeof provider.label === 'string' && provider.label.trim() !== '' ? provider.label.trim() : undefined
    const rec: ProviderRecord = { id, ...(label !== undefined ? { label } : {}), provider }
    this.providers.push(rec)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.providers.indexOf(rec)
      if (index >= 0) this.providers.splice(index, 1)
    }
  }

  listProviders(): SecretProviderInfo[] {
    return this.providers.map((rec) => ({ id: rec.id, ...(rec.label !== undefined ? { label: rec.label } : {}) }))
  }
}

export const secretsPlugin: Component = {
  name: 'eps-secrets',
  apply(ctx: Context) {
    const secrets = new Secrets()
    ctx.provide('secrets', secrets)
  },
}
