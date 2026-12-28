import type {
  NodeDefinition,
  NodeRegistryListener,
  NodeRegistryService,
  NodeRegistrationOptions,
  NodeScope,
  NodeTypeInfo,
} from '@epscheduler/sdk'

export interface NodeProvider {
  name: string
  version: string
  sha256?: string
}

interface RegisteredNode {
  definition: NodeDefinition<any, any>
  provider: NodeProvider | null
  available: boolean
  error: string | null
  scopes: NodeScope[]
  runInTestMode: boolean
}

const DEFAULT_SCOPES: readonly NodeScope[] = ['flow', 'hook']

function normalizeScopes(code: string, raw: unknown): NodeScope[] {
  if (raw === undefined) return [...DEFAULT_SCOPES]
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Node "${code}" scopes must be a non-empty array of "flow" and/or "hook"`)
  }
  const scopes: NodeScope[] = []
  for (const value of raw) {
    if (value !== 'flow' && value !== 'hook') {
      throw new Error(`Node "${code}" has invalid scope: ${String(value)}`)
    }
    if (!scopes.includes(value)) scopes.push(value)
  }
  return scopes
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export class NodeRegistry implements NodeRegistryService {
  private readonly entries = new Map<string, RegisteredNode>()
  private readonly listeners = new Set<NodeRegistryListener>()
  /** Nodes hidden by component-level disable state (still registered; treated as unavailable). */
  private readonly disabled = new Set<string>()

  register(definition: NodeDefinition<any, any>, options?: NodeRegistrationOptions): () => void {
    if (!definition || typeof definition !== 'object') throw new Error('Node definition must be an object')
    if (typeof definition.code !== 'string' || !CODE_RE.test(definition.code)) {
      throw new Error(`Invalid node code: ${String(definition.code)}`)
    }
    if (typeof definition.displayName !== 'string' || definition.displayName.trim() === '') {
      throw new Error(`Node "${definition.code}" is missing displayName`)
    }
    if (this.entries.has(definition.code)) {
      throw new Error(`Node code "${definition.code}" is already registered`)
    }
    const provider: NodeProvider | null =
      options?.plugin ?? (definition.plugin ? { ...definition.plugin } : null)
    let error: string | null = null
    if (typeof definition.execute !== 'function' && typeof definition.dryRun !== 'function') {
      error = 'Node definition has no execute() function'
    }
    if (definition.runInTestMode !== undefined && typeof definition.runInTestMode !== 'boolean') {
      throw new Error(`Node "${definition.code}" runInTestMode must be a boolean`)
    }
    const entry: RegisteredNode = {
      definition,
      provider,
      available: error === null,
      error,
      scopes: normalizeScopes(definition.code, definition.scopes),
      runInTestMode: definition.runInTestMode === true,
    }
    this.entries.set(definition.code, entry)
    this.notify(definition.code)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.entries.get(definition.code) === entry) {
        this.entries.delete(definition.code)
        this.notify(definition.code)
      }
    }
  }

  unregister(code: string): void {
    const had = this.entries.delete(code)
    this.disabled.delete(code)
    if (had) this.notify(code)
  }

  /** Enable/disable a registered node component (component-level gate; registration is kept). */
  setNodeEnabled(code: string, enabled: boolean): void {
    const changed = enabled ? this.disabled.delete(code) : !this.disabled.has(code)
    if (!enabled) this.disabled.add(code)
    if (changed) this.notify(code)
  }

  isNodeEnabled(code: string): boolean {
    return this.entries.has(code) && !this.disabled.has(code)
  }

  has(code: string): boolean {
    return this.entries.has(code) && !this.disabled.has(code)
  }

  get(code: string): NodeDefinition<any, any> | undefined {
    if (this.disabled.has(code)) return undefined
    return this.entries.get(code)?.definition
  }

  providerOf(code: string): NodeProvider | null {
    return this.entries.get(code)?.provider ?? null
  }

  getInfo(code: string): NodeTypeInfo | undefined {
    const entry = this.entries.get(code)
    if (!entry || this.disabled.has(code)) return undefined
    return this.toInfo(code, entry)
  }

  list(): NodeDefinition<any, any>[] {
    return [...this.entries.entries()].filter(([code]) => !this.disabled.has(code)).map(([, e]) => e.definition)
  }

  listInfo(): NodeTypeInfo[] {
    return [...this.entries.entries()].filter(([code]) => !this.disabled.has(code)).map(([code, entry]) => this.toInfo(code, entry))
  }

  onChange(listener: NodeRegistryListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Stamp ownership on nodes registered without explicit provider metadata. */
  stampProvider(codes: string[], provider: NodeProvider): boolean {
    let ok = true
    for (const code of codes) {
      const entry = this.entries.get(code)
      if (!entry) {
        ok = false
        continue
      }
      if (entry.provider === null) entry.provider = { ...provider }
      else if (entry.provider.name !== provider.name || entry.provider.version !== provider.version) {
        ok = false
      }
      this.notify(code)
    }
    return ok
  }

  /** Remove every node owned by `providerName` (used when an activation is torn down). */
  unregisterByProvider(providerName: string): string[] {
    const removed: string[] = []
    for (const [code, entry] of [...this.entries.entries()]) {
      if (entry.provider?.name === providerName) {
        this.entries.delete(code)
        this.disabled.delete(code)
        removed.push(code)
        this.notify(code)
      }
    }
    return removed
  }

  private toInfo(code: string, entry: RegisteredNode): NodeTypeInfo {
    const def = entry.definition
    let outputs: string[] = Array.isArray(def.outputs) ? def.outputs.filter((o): o is string => typeof o === 'string') : []
    if (outputs.length === 0 && typeof def.outputsFromConfig === 'function') {
      try {
        const computed = def.outputsFromConfig({})
        if (Array.isArray(computed)) outputs = computed.filter((o): o is string => typeof o === 'string')
      } catch {
        /* outputsFromConfig may need real config */
      }
    }
    return {
      code,
      category: typeof def.category === 'string' ? def.category : 'general',
      displayName: def.displayName,
      description: typeof def.description === 'string' ? def.description : '',
      version: typeof def.version === 'string' ? def.version : '1.0.0',
      configSchema: def.configSchema && typeof def.configSchema === 'object' ? def.configSchema : { type: 'object' },
      outputs,
      docs: typeof def.docs === 'string' ? def.docs : '',
      sideEffects: Boolean(def.sideEffects),
      scopes: entry.scopes,
      runInTestMode: entry.runInTestMode,
      available: entry.available,
      error: entry.error,
      plugin: entry.provider ? { name: entry.provider.name, version: entry.provider.version } : null,
    }
  }

  private notify(code: string): void {
    const info = this.getInfo(code)
    for (const listener of [...this.listeners]) {
      try {
        if (info) listener(info)
      } catch {
        /* listeners must not break registration */
      }
    }
  }
}
