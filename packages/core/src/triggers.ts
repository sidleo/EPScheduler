import type { Component, Context } from 'cordis'
import type { TriggerProvider, TriggerProviderInfo, TriggersService } from '@epscheduler/sdk'
import { AppError, errorMessage } from './errors.js'

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

interface ProviderRecord {
  provider: TriggerProvider
  id: string
  label?: string
  description?: string
  /** True while the provider was started by a started service (or is awaiting its stop). */
  active: boolean
}

export interface TriggersOptions {
  /** Optional warning logger for provider lifecycle failures; defaults to console.warn. */
  log?: (level: 'warn' | 'error', message: string) => void
}

/**
 * Trigger provider registry (root `ctx.triggers`). Providers registered while the service is
 * started are started immediately; disposing a provider or stopping the service calls stop() in
 * reverse registration order and tolerates individual provider failures.
 */
export class Triggers implements TriggersService {
  private readonly providers: ProviderRecord[] = []
  private startedFlag = false

  constructor(private readonly options: TriggersOptions = {}) {}

  get started(): boolean {
    return this.startedFlag
  }

  private report(message: string): void {
    try {
      if (this.options.log) this.options.log('warn', `[triggers] ${message}`)
      else console.warn(`[triggers] ${message}`)
    } catch {
      /* logging must never break lifecycle handling */
    }
  }

  private async startProvider(rec: ProviderRecord): Promise<void> {
    if (rec.active) return
    rec.active = true
    if (typeof rec.provider.start !== 'function') return
    try {
      await rec.provider.start()
    } catch (err) {
      this.report(`Trigger provider "${rec.id}" failed to start: ${errorMessage(err)}`)
    }
  }

  private async stopProvider(rec: ProviderRecord): Promise<void> {
    if (typeof rec.provider.stop !== 'function') return
    try {
      await rec.provider.stop()
    } catch (err) {
      this.report(`Trigger provider "${rec.id}" failed to stop: ${errorMessage(err)}`)
    }
  }

  registerProvider(provider: TriggerProvider): () => void {
    if (provider === null || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new AppError(400, 'invalid_request', 'Trigger provider must be an object')
    }
    const id = typeof provider.id === 'string' ? provider.id.trim() : ''
    if (id === '') throw new AppError(400, 'invalid_request', 'Trigger provider id must be a non-empty string')
    if (CONTROL_CHARS.test(id)) throw new AppError(400, 'invalid_request', 'Trigger provider id must not contain control characters')
    if (provider.label !== undefined && typeof provider.label !== 'string') {
      throw new AppError(400, 'invalid_request', 'Trigger provider label must be a string when provided')
    }
    if (provider.description !== undefined && typeof provider.description !== 'string') {
      throw new AppError(400, 'invalid_request', 'Trigger provider description must be a string when provided')
    }
    if (provider.start !== undefined && typeof provider.start !== 'function') {
      throw new AppError(400, 'invalid_request', 'Trigger provider start must be a function when provided')
    }
    if (provider.stop !== undefined && typeof provider.stop !== 'function') {
      throw new AppError(400, 'invalid_request', 'Trigger provider stop must be a function when provided')
    }
    if (this.providers.some((rec) => rec.id === id)) {
      throw new AppError(409, 'trigger_provider_conflict', `Trigger provider "${id}" is already registered`)
    }
    const label = typeof provider.label === 'string' && provider.label.trim() !== '' ? provider.label.trim() : undefined
    const description = typeof provider.description === 'string' && provider.description.trim() !== '' ? provider.description.trim() : undefined
    const rec: ProviderRecord = {
      provider,
      id,
      ...(label !== undefined ? { label } : {}),
      ...(description !== undefined ? { description } : {}),
      active: false,
    }
    this.providers.push(rec)
    if (this.startedFlag) void this.startProvider(rec)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.providers.indexOf(rec)
      if (index >= 0) this.providers.splice(index, 1)
      if (rec.active) {
        rec.active = false
        void this.stopProvider(rec)
      }
    }
  }

  list(): TriggerProviderInfo[] {
    return this.providers.map((rec) => ({
      id: rec.id,
      ...(rec.label !== undefined ? { label: rec.label } : {}),
      ...(rec.description !== undefined ? { description: rec.description } : {}),
    }))
  }

  /** Start all registered providers in registration order (idempotent; tolerates failures). */
  async start(): Promise<void> {
    if (this.startedFlag) return
    this.startedFlag = true
    for (const rec of this.providers) await this.startProvider(rec)
  }

  /** Stop all active providers in reverse registration order (idempotent; tolerates failures). */
  async stop(): Promise<void> {
    if (!this.startedFlag && !this.providers.some((rec) => rec.active)) return
    this.startedFlag = false
    for (let i = this.providers.length - 1; i >= 0; i--) {
      const rec = this.providers[i]!
      if (!rec.active) continue
      rec.active = false
      await this.stopProvider(rec)
    }
  }
}

/** Root runtime plugin providing `ctx.triggers` (not a disableable built-in feature plugin). */
export const triggersPlugin: Component = {
  name: 'eps-triggers',
  apply(ctx: Context) {
    const triggers = new Triggers()
    ctx.provide('triggers', triggers)
    void triggers.start()
    ctx.effect(() => () => triggers.stop())
  },
}
