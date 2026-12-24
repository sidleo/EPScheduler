/**
 * Contract-test helpers for plugin authors. Provides a small in-memory Cordis
 * stand-in (nodes registry + effect lifecycle), manifest/catalog cross-checks,
 * and node runners that mirror the host's test-channel semantics.
 */
import type {
  AssetsService,
  DryRunResult,
  Issue,
  NodeDefinition,
  NodeExecutionContext,
  NodeExecuteInput,
  NodeLogger,
  NodeMode,
  NodeRegistrationOptions,
  NodeRegistryService,
  NodeValidateContext,
  ProcessRunOptions,
  ProcessRunResult,
  ProcessService,
  SecretsService,
} from '@epscheduler/sdk'
import { formatIssues, hasErrors, issue, type ValidationIssue } from './errors.js'
import {
  checkCompatibility,
  validateManifest,
  verifyRegisteredNodes,
  type ValidatedPluginManifest,
} from './manifest.js'
import { validateConfig, validateNodeConfigSchema } from './schema.js'

export interface RecordingLogger extends NodeLogger {
  lines: string[]
}

export function createRecordingLogger(): RecordingLogger {
  const lines: string[] = []
  const append = (prefix: string, message: string): void => {
    lines.push(prefix ? `[${prefix}] ${message}` : message)
  }
  return {
    lines,
    debug: (message) => append('debug', message),
    info: (message) => append('info', message),
    warn: (message) => append('warn', message),
    error: (message) => append('error', message),
    log: (line) => append('', line),
  }
}

function normalizeSecretRef(name: string): string {
  return name.replace(/^secret:\/\//, '').replace(/^secret:/, '')
}

/** In-memory secrets service for tests (overrides > providers in order). Values never leave the test process. */
export function createMemorySecrets(initial: Record<string, string> = {}): SecretsService {
  const store = new Map<string, string>()
  const providers: Array<{ id: string; label?: string; get(name: string): string | undefined }> = []
  for (const [key, value] of Object.entries(initial)) store.set(normalizeSecretRef(key), value)
  const resolve = (name: string): string | undefined => {
    const key = normalizeSecretRef(name)
    if (key === '') return undefined
    if (store.has(key)) return store.get(key)
    for (const provider of providers) {
      const value = provider.get(key)
      if (typeof value === 'string') return value
    }
    return undefined
  }
  return {
    get: (name) => resolve(name),
    has: (name) => resolve(name) !== undefined,
    require: (name) => {
      const value = resolve(name)
      if (value === undefined) throw new Error(`Secret not found: ${name}`)
      return value
    },
    set: (name, value) => {
      store.set(normalizeSecretRef(name), value)
    },
    delete: (name) => store.delete(normalizeSecretRef(name)),
    registerProvider: (provider) => {
      const rec = { id: provider.id, ...(provider.label !== undefined ? { label: provider.label } : {}), get: provider.get }
      providers.push(rec)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const index = providers.indexOf(rec)
        if (index >= 0) providers.splice(index, 1)
      }
    },
    listProviders: () => providers.map((p) => ({ id: p.id, ...(p.label !== undefined ? { label: p.label } : {}) })),
  }
}

export type MockProcessHandler = (options: ProcessRunOptions) => ProcessRunResult | Promise<ProcessRunResult>

export interface MockProcessService extends ProcessService {
  calls: ProcessRunOptions[]
}

export function emptyProcessResult(overrides: Partial<ProcessRunResult> = {}): ProcessRunResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    durationMs: 0,
    error: null,
    ...overrides,
  }
}

/** Deterministic process service double. Records calls; default succeeds with empty output. */
export function createMockProcessService(handler?: MockProcessHandler): MockProcessService {
  const calls: ProcessRunOptions[] = []
  return {
    calls,
    async run(options: ProcessRunOptions): Promise<ProcessRunResult> {
      calls.push(options)
      if (handler) return await handler(options)
      return emptyProcessResult()
    },
  }
}

/**
 * In-memory assets service double. Resolves relative paths under `root` and
 * rejects absolute paths, `..`, backslashes and NUL — mirroring the host's
 * `ctx.assets.resolve` path rules without touching the filesystem.
 */
export function createTestAssets(root = '/tmp/eps-test-assets'): AssetsService {
  const normalizedRoot = root.replace(/\/+$/, '')
  return {
    root: normalizedRoot,
    resolve(relativePath: string): string {
      if (typeof relativePath !== 'string' || relativePath.trim() === '') {
        throw new Error('Asset path must be a non-empty relative path')
      }
      if (relativePath.includes('\0') || relativePath.includes('\\') || relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) {
        throw new Error(`Invalid asset path: ${relativePath}`)
      }
      const segments = relativePath.split('/')
      if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
        throw new Error(`Invalid asset path: ${relativePath}`)
      }
      return `${normalizedRoot}/${segments.join('/')}`
    },
  }
}

type AnyDefinition = NodeDefinition<any, any>

interface MutableTestContext {
  nodes: NodeRegistryService
  effect<T>(setup: () => unknown, label?: string): () => void
  provide(name: string, value: unknown): void
  on(...args: unknown[]): () => void
  [key: string]: unknown
}

function createFakeContext(state: {
  definitions: Map<string, AnyDefinition>
  cleanups: Array<() => unknown>
  pending: Array<Promise<void>>
}): MutableTestContext {
  const disposers = new Set<() => void>()
  const nodes: NodeRegistryService = {
    register(definition: AnyDefinition, _options?: NodeRegistrationOptions): () => void {
      if (!definition || typeof definition.code !== 'string' || definition.code === '') {
        throw new Error('Node definition must have a non-empty code')
      }
      if (state.definitions.has(definition.code)) {
        throw new Error(`Node type "${definition.code}" is already registered`)
      }
      state.definitions.set(definition.code, definition)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        if (state.definitions.get(definition.code) === definition) state.definitions.delete(definition.code)
      }
    },
    unregister(code: string): void {
      state.definitions.delete(code)
    },
    has: (code) => state.definitions.has(code),
    get: (code) => state.definitions.get(code),
    getInfo: () => undefined,
    list: () => [...state.definitions.values()],
    listInfo: () => [],
    onChange: () => () => {},
  }
  const context: MutableTestContext = {
    nodes,
    effect<T>(setup: () => unknown, _label?: string): () => void {
      const result = setup()
      if (typeof result === 'function') {
        const cleanup = result as () => unknown
        state.cleanups.push(cleanup)
        let removed = false
        const disposer = (): void => {
          if (removed) return
          removed = true
          disposers.delete(disposer)
          cleanup()
        }
        disposers.add(disposer)
        return disposer
      }
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        state.pending.push(
          Promise.resolve(result).then((resolved) => {
            if (typeof resolved === 'function') state.cleanups.push(resolved as () => unknown)
          }),
        )
      }
      return () => {}
    },
    provide(name: string, value: unknown): void {
      context[name] = value
    },
    on(): () => void {
      return () => {}
    },
  }
  return context
}

interface NormalizedPlugin {
  name?: string
  inject?: readonly string[] | Record<string, unknown>
  apply: (ctx: unknown) => unknown
}

function normalizePluginExported(exported: unknown): NormalizedPlugin | null {
  let value = exported
  if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'default')) {
    value = (value as { default: unknown }).default
  }
  if (typeof value === 'function') {
    const fn = value as ((ctx: unknown) => unknown) & { inject?: NormalizedPlugin['inject']; name?: string }
    return { name: fn.name, inject: fn.inject, apply: fn }
  }
  if (value && typeof value === 'object' && typeof (value as { apply?: unknown }).apply === 'function') {
    const object = value as { apply: (ctx: unknown) => unknown; inject?: NormalizedPlugin['inject']; name?: string }
    return { name: object.name, inject: object.inject, apply: object.apply.bind(object) }
  }
  return null
}

function injectDeclares(plugin: NormalizedPlugin, service: string): boolean {
  const inject = plugin.inject
  if (Array.isArray(inject)) return inject.includes(service)
  if (inject && typeof inject === 'object') return Object.prototype.hasOwnProperty.call(inject, service)
  return false
}

function normalizeScopeVariables(
  params: Record<string, unknown>,
  upstream: Record<string, unknown>,
  explicit: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...params, ...upstream, ...(explicit ?? {}) }
}

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

function resolvePath(root: unknown, segments: string[]): unknown {
  let current: unknown = root
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined
      current = current[Number(segment)]
      continue
    }
    if (typeof current !== 'object' || !hasOwn(current as object, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function splitRef(ref: string): string[] {
  return ref
    .trim()
    .replace(/^\$\./, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((segment) => segment !== '')
}

interface ScopeParts {
  config: Record<string, unknown>
  params: Record<string, unknown>
  variables: Record<string, unknown>
  upstream: Record<string, unknown>
}

function resolveReference(scope: ScopeParts, ref: string): unknown {
  const segments = splitRef(ref)
  if (segments.length === 0) return undefined
  const [root, ...rest] = segments
  if (root === 'params') return resolvePath(scope.params, rest)
  if (root === 'config') return resolvePath(scope.config, rest)
  if (root === 'upstream') return resolvePath(scope.upstream, rest)
  if (root === 'variables') return resolvePath(scope.variables, rest)
  if (hasOwn(scope.variables, root)) return resolveNodeScopePath(scope.variables[root], rest)
  if (hasOwn(scope.params, root)) return resolveNodeScopePath(scope.params[root], rest)
  if (hasOwn(scope.upstream, root)) return resolveNodeScopePath(scope.upstream[root], rest)
  return undefined
}

/**
 * Mirror the host runner's ancestor-output fallbacks:
 * - `${A.data.k}` falls back to `${A.k}` when the output has no own `data`;
 * - `${A.value}` falls back to `_value`, `${A.branch}` falls back to `_branch`.
 */
function resolveNodeScopePath(value: unknown, rest: string[]): unknown {
  if (rest.length === 0) return value
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const first = rest[0]
    if (first === 'data' && !hasOwn(record, 'data')) return resolvePath(record, rest.slice(1))
    if (first === 'value' && !hasOwn(record, 'value') && hasOwn(record, '_value')) {
      return resolvePath(record._value, rest.slice(1))
    }
    if (first === 'branch' && !hasOwn(record, 'branch') && hasOwn(record, '_branch')) {
      return resolvePath(record._branch, rest.slice(1))
    }
  }
  return resolvePath(value, rest)
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

const TEMPLATE_RE = /\$\{([^}]+)\}/g

function resolveTemplates(value: unknown, scope: ScopeParts): unknown {
  if (typeof value === 'string') {
    const full = /^\$\{([^}]+)\}$/.exec(value)
    if (full) return resolveReference(scope, full[1])
    return value.replace(TEMPLATE_RE, (_match, ref: string) => stringifyValue(resolveReference(scope, ref)))
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplates(item, scope))
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) output[key] = resolveTemplates(item, scope)
    return output
  }
  return value
}

export interface PluginTestHostOptions {
  /** package.json content used for manifest/catalog cross-checks. */
  manifest?: unknown
  /** Host engine version for compatibility checks (default `1.0.0`). */
  engineVersion?: string
  apiVersion?: number
  mode?: NodeMode
  params?: Record<string, unknown>
  variables?: Record<string, unknown>
  upstream?: Record<string, unknown>
  signal?: AbortSignal
  logger?: NodeLogger
  secrets?: SecretsService | Record<string, string>
  process?: ProcessService
  assets?: AssetsService
  jobCode?: string
  runSeq?: number
  attempt?: number
  /** Services the plugin must declare in `inject` (default `['nodes']`; pass `[]` to skip). */
  requireInject?: string[]
}

export interface NodeRunOverrides {
  mode?: NodeMode
  nodeKey?: string
  params?: Record<string, unknown>
  variables?: Record<string, unknown>
  upstream?: Record<string, unknown>
  signal?: AbortSignal
  logger?: NodeLogger
  secrets?: SecretsService | Record<string, string>
  process?: ProcessService
  assets?: AssetsService
  jobCode?: string
  runSeq?: number
  attempt?: number
}

export interface TestNodeRunResult {
  status: 'success' | 'failed' | 'skipped'
  output?: unknown
  error?: string
  logs: string[]
  validationIssues?: ValidationIssue[]
  dryRun?: DryRunResult
}

export interface PluginTestHost {
  /** Registered definitions keyed by node code. */
  definitions: Map<string, AnyDefinition>
  /** Live contract issues; `dispose()` adds lifecycle issues if any. */
  contractIssues: ValidationIssue[]
  readonly ok: boolean
  /** Fake Cordis context passed to `apply`. */
  ctx: MutableTestContext
  runNode(code: string, config?: Record<string, unknown>, overrides?: NodeRunOverrides): Promise<TestNodeRunResult>
  dryRunNode(code: string, config?: Record<string, unknown>, overrides?: NodeRunOverrides): Promise<DryRunResult>
  validateNode(code: string, config?: Record<string, unknown>, overrides?: NodeRunOverrides): Promise<Issue[]>
  dispose(): Promise<void>
  formatIssues(): string
}

function checkDefinitionStructure(definition: AnyDefinition): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const base = `nodes.${String(definition?.code ?? '<unknown>')}`
  if (!definition || typeof definition !== 'object') {
    return [issue('error', 'invalid-node-definition', '节点定义必须是对象', base)]
  }
  if (typeof definition.code !== 'string' || definition.code.trim() === '') {
    issues.push(issue('error', 'invalid-node-definition', '节点缺少 code', `${base}.code`))
  }
  if (typeof definition.category !== 'string' || definition.category.trim() === '') {
    issues.push(issue('error', 'invalid-node-definition', '节点缺少 category', `${base}.category`))
  }
  if (typeof definition.displayName !== 'string' || definition.displayName.trim() === '') {
    issues.push(issue('error', 'invalid-node-definition', '节点缺少 displayName', `${base}.displayName`))
  }
  if (typeof definition.description !== 'string') {
    issues.push(issue('error', 'invalid-node-definition', '节点缺少 description', `${base}.description`))
  } else if (definition.description.trim() === '') {
    issues.push(issue('warning', 'empty-node-description', '节点 description 为空', `${base}.description`))
  }
  if (typeof definition.sideEffects !== 'boolean') {
    issues.push(issue('error', 'invalid-node-definition', '节点必须声明 sideEffects: boolean', `${base}.sideEffects`))
  }
  if (definition.version !== undefined && typeof definition.version !== 'string') {
    issues.push(issue('error', 'invalid-node-definition', 'version 必须是字符串', `${base}.version`))
  }
  issues.push(...validateNodeConfigSchema(definition.configSchema, `${base}.configSchema`))
  const hasOutputs = Array.isArray(definition.outputs) && definition.outputs.length > 0 && definition.outputs.every((item) => typeof item === 'string' && item !== '')
  const hasOutputsFromConfig = typeof definition.outputsFromConfig === 'function'
  if (!hasOutputs && !hasOutputsFromConfig) {
    issues.push(issue('error', 'outputs-missing', '节点必须声明 outputs 或 outputsFromConfig', `${base}.outputs`))
  }
  if (definition.outputs !== undefined && !Array.isArray(definition.outputs)) {
    issues.push(issue('error', 'invalid-outputs', 'outputs 必须是字符串数组', `${base}.outputs`))
  }
  if (definition.outputsFromConfig !== undefined && typeof definition.outputsFromConfig !== 'function') {
    issues.push(issue('error', 'invalid-outputs', 'outputsFromConfig 必须是函数', `${base}.outputsFromConfig`))
  }
  if (definition.sideEffects === true && typeof definition.dryRun !== 'function') {
    issues.push(
      issue('warning', 'side-effect-without-dry-run', '有副作用的节点未提供 dryRun，测试通道将跳过该节点', `${base}.dryRun`),
    )
  }
  for (const hook of ['execute', 'dryRun', 'validate'] as const) {
    if (definition[hook] !== undefined && typeof definition[hook] !== 'function') {
      issues.push(issue('error', 'invalid-node-definition', `${hook} 必须是函数`, `${base}.${hook}`))
    }
  }
  if (typeof definition.execute !== 'function') {
    issues.push(issue('error', 'execute-missing', '节点必须实现 execute', `${base}.execute`))
  }
  return issues
}

function checkManifestAgainstDefinitions(
  manifest: ValidatedPluginManifest,
  definitions: Map<string, AnyDefinition>,
): ValidationIssue[] {
  return verifyRegisteredNodes(manifest, [...definitions.values()].map((definition) => ({ code: definition.code, displayName: definition.displayName })))
}

/**
 * Apply a plugin against an in-memory host, validate its manifest/catalog and
 * node definitions, and return helpers to run registered nodes.
 */
export async function createPluginTestHost(
  pluginExported: unknown,
  options: PluginTestHostOptions = {},
): Promise<PluginTestHost> {
  const definitions = new Map<string, AnyDefinition>()
  const cleanups: Array<() => unknown> = []
  const pending: Array<Promise<void>> = []
  const context = createFakeContext({ definitions, cleanups, pending })
  const contractIssues: ValidationIssue[] = []

  const normalized = normalizePluginExported(pluginExported)
  if (!normalized) {
    contractIssues.push(issue('error', 'invalid-plugin-export', '插件默认导出必须是函数或带 apply(ctx) 的对象'))
  } else {
    for (const service of options.requireInject ?? ['nodes']) {
      if (!injectDeclares(normalized, service)) {
        contractIssues.push(issue('error', 'missing-inject', `插件必须在 inject 中声明 "${service}"`, 'inject'))
      }
    }
    try {
      const result = normalized.apply(context)
      if (typeof result === 'function') cleanups.push(result as () => unknown)
      else if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        pending.push(
          Promise.resolve(result).then((resolved) => {
            if (typeof resolved === 'function') cleanups.push(resolved as () => unknown)
          }),
        )
      }
      await Promise.all(pending)
    } catch (error) {
      contractIssues.push(issue('error', 'apply-failed', `插件 apply 抛错: ${(error as Error).message}`))
    }
  }

  let validatedManifest: ValidatedPluginManifest | null = null
  if (options.manifest !== undefined) {
    const manifestIssues = validateManifest(options.manifest)
    manifestIssues.push(
      ...checkCompatibility(options.manifest, {
        engineVersion: options.engineVersion ?? '1.0.0',
        apiVersion: options.apiVersion,
      }),
    )
    contractIssues.push(...manifestIssues)
    if (!hasErrors(manifestIssues)) validatedManifest = options.manifest as ValidatedPluginManifest
  }
  for (const definition of definitions.values()) {
    contractIssues.push(...checkDefinitionStructure(definition))
    if (definition.plugin !== undefined) {
      const metadata = definition.plugin as { name?: unknown; version?: unknown } | null
      if (
        !metadata ||
        typeof metadata !== 'object' ||
        typeof metadata.name !== 'string' ||
        typeof metadata.version !== 'string'
      ) {
        contractIssues.push(
          issue('error', 'invalid-plugin-metadata', `节点 "${definition.code}" 的 plugin 必须是 { name, version }`, `nodes.${definition.code}.plugin`),
        )
      } else if (validatedManifest && (metadata.name !== validatedManifest.name || metadata.version !== validatedManifest.version)) {
        contractIssues.push(
          issue(
            'error',
            'plugin-metadata-mismatch',
            `节点 "${definition.code}" 的 plugin 元数据 ${metadata.name}@${metadata.version} 与清单 ${validatedManifest.name}@${validatedManifest.version} 不一致`,
            `nodes.${definition.code}.plugin`,
          ),
        )
      }
    } else if (validatedManifest) {
      contractIssues.push(
        issue(
          'warning',
          'plugin-metadata-missing',
          `节点 "${definition.code}" 未携带 plugin: { name, version }；安装管理器会补盖章，但显式声明可用于修订版本 pin`,
          `nodes.${definition.code}.plugin`,
        ),
      )
    }
  }
  if (validatedManifest) {
    contractIssues.push(...checkManifestAgainstDefinitions(validatedManifest, definitions))
  }

  const buildScope = (
    code: string,
    rawConfig: Record<string, unknown>,
    overrides: NodeRunOverrides = {},
  ) => {
    const params = overrides.params ?? options.params ?? {}
    const upstream = overrides.upstream ?? options.upstream ?? {}
    const variables = normalizeScopeVariables(params, upstream, overrides.variables ?? options.variables)
    const mode = overrides.mode ?? options.mode ?? 'test'
    const scopeParts: ScopeParts = { config: rawConfig, params, variables, upstream }
    const resolvedConfig = resolveTemplates(rawConfig, scopeParts) as Record<string, unknown>
    const finalParts: ScopeParts = { config: resolvedConfig, params, variables, upstream }
    const templateScope = {
      config: resolvedConfig,
      params,
      variables,
      mode,
      resolveVariable: (ref: string) => resolveReference(finalParts, ref),
      interpolate: (template: string) =>
        template.replace(TEMPLATE_RE, (_match, ref: string) => stringifyValue(resolveReference(finalParts, ref))),
    }
    const logger = overrides.logger ?? options.logger ?? createRecordingLogger()
    const secrets =
      overrides.secrets ?? options.secrets
        ? isSecretsService(overrides.secrets ?? options.secrets)
          ? (overrides.secrets ?? options.secrets) as SecretsService
          : createMemorySecrets((overrides.secrets ?? options.secrets) as Record<string, string>)
        : createMemorySecrets()
    const process =
      overrides.process ?? options.process ?? createMockProcessService()
    const assets = overrides.assets ?? options.assets ?? createTestAssets()
    const execCtx: NodeExecutionContext = {
      ...templateScope,
      jobCode: overrides.jobCode ?? options.jobCode ?? 'test-job',
      runSeq: overrides.runSeq ?? options.runSeq ?? 1,
      nodeKey: overrides.nodeKey ?? code,
      attempt: overrides.attempt ?? options.attempt ?? 1,
      signal: overrides.signal ?? options.signal ?? new AbortController().signal,
      logger,
      secrets,
      process,
      assets,
      upstream,
    }
    return { templateScope, execCtx, logger, resolvedConfig, mode }
  }

  const host: PluginTestHost = {
    definitions,
    contractIssues,
    get ok() {
      return !hasErrors(contractIssues)
    },
    ctx: context,
    async runNode(code, config = {}, overrides = {}): Promise<TestNodeRunResult> {
      const definition = definitions.get(code)
      if (!definition) return { status: 'failed', error: `Node type "${code}" is not registered`, logs: [] }
      const scope = buildScope(code, config, overrides)
      const logs = (scope.logger as Partial<RecordingLogger>).lines ?? []
      const schemaIssues = validateConfig(definition.configSchema, scope.resolvedConfig)
      if (hasErrors(schemaIssues)) {
        return {
          status: 'failed',
          error: `Invalid config for ${code}:\n${formatIssues(schemaIssues)}`,
          logs,
          validationIssues: schemaIssues,
        }
      }
      if (scope.mode === 'test' && definition.sideEffects) {
        if (typeof definition.dryRun !== 'function') {
          logs.push(`[info] Node ${code} has side effects and no dryRun; skipped in test mode`)
          return { status: 'skipped', logs }
        }
        try {
          const result = await definition.dryRun(scope.resolvedConfig, scope.execCtx)
          if (result.logs) logs.push(...result.logs)
          if (!result.ok) {
            return { status: 'failed', error: result.message ?? 'dryRun returned ok=false', logs, dryRun: result }
          }
          return {
            status: 'success',
            output: result.output ?? result.preview ?? { dryRun: true },
            logs,
            dryRun: result,
          }
        } catch (error) {
          return { status: 'failed', error: (error as Error).message, logs }
        }
      }
      if (typeof definition.execute !== 'function') {
        return { status: 'failed', error: `Node ${code} does not implement execute`, logs }
      }
      const input: NodeExecuteInput = {
        config: scope.templateScope.config as Record<string, unknown>,
        params: scope.templateScope.params,
        variables: scope.templateScope.variables,
        resolveVariable: scope.templateScope.resolveVariable,
        interpolate: scope.templateScope.interpolate,
        mode: scope.mode,
      }
      try {
        const output = await definition.execute(input, scope.execCtx)
        return { status: 'success', output, logs }
      } catch (error) {
        return { status: 'failed', error: (error as Error).message, logs }
      }
    },
    async dryRunNode(code, config = {}, overrides = {}): Promise<DryRunResult> {
      const definition = definitions.get(code)
      if (!definition) return { ok: false, message: `Node type "${code}" is not registered` }
      const scope = buildScope(code, config, overrides)
      if (typeof definition.dryRun !== 'function') {
        return { ok: false, message: `Node ${code} does not implement dryRun` }
      }
      return await definition.dryRun(scope.resolvedConfig, scope.execCtx)
    },
    async validateNode(code, config = {}, overrides = {}): Promise<Issue[]> {
      const definition = definitions.get(code)
      if (!definition) {
        return [{ level: 'error', code: 'unknown-node', message: `Node type "${code}" is not registered`, nodeKey: overrides.nodeKey ?? code, scope: 'node' }]
      }
      const scope = buildScope(code, config, overrides)
      const issues: Issue[] = validateConfig(definition.configSchema, scope.resolvedConfig).map((item) => ({
        level: item.level,
        code: item.code,
        message: item.message,
        field: item.path,
        nodeKey: overrides.nodeKey ?? code,
        scope: 'node',
      }))
      if (typeof definition.validate === 'function') {
        const validateCtx: NodeValidateContext = {
          nodeKey: overrides.nodeKey ?? code,
          typeCode: code,
          params: scope.templateScope.params,
        }
        const extra = await definition.validate(scope.templateScope.config, validateCtx)
        if (Array.isArray(extra)) issues.push(...extra)
      }
      return issues
    },
    async dispose(): Promise<void> {
      await Promise.all(pending)
      for (const cleanup of cleanups.reverse()) {
        try {
          await Promise.resolve(cleanup())
        } catch (error) {
          contractIssues.push(issue('error', 'dispose-failed', `卸载清理抛错: ${(error as Error).message}`))
        }
      }
      cleanups.length = 0
      if (definitions.size > 0) {
        contractIssues.push(
          issue(
            'error',
            'dispose-leak',
            `卸载后仍有节点未注销: ${[...definitions.keys()].join(', ')}（注册必须通过 ctx.effect 或返回的 disposer 撤销）`,
          ),
        )
      }
    },
    formatIssues: () => formatIssues(contractIssues),
  }
  return host
}

function isSecretsService(value: unknown): value is SecretsService {
  return Boolean(value) && typeof value === 'object' && typeof (value as SecretsService).get === 'function' && typeof (value as SecretsService).require === 'function'
}
