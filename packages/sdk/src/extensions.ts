import type { Role, User } from './contract.js'
import type { Capability } from './services.js'

/** Runtime identity/config passed to an installed plugin as `config.epsPlugin`. */
export interface PluginRuntimeInfo {
  name: string
  version: string
  /** Path/URL-safe id derived from the package name (e.g. `@acme/eps-plugin-warehouse` → `warehouse`). */
  id: string
  /** Installed version directory of the plugin package (contains package.json, dist/, web/, …). */
  dir: string
  /** Host data directory (EPS data dir). */
  dataDir: string
  /** True for in-memory built-in plugins managed by the host plugin manager. */
  builtin?: boolean
}

/** Host-recognised response object produced by `ctx.extensions.reply()` / `.error()`. */
export interface PluginExtensionResponse {
  readonly __epsPluginResponse: true
  readonly kind: 'reply' | 'error'
  readonly status: number
  readonly body?: unknown
  readonly code?: string
  readonly message?: string
  readonly details?: unknown
}

export interface PluginWebPageContribution {
  /** Page id, `^[a-z0-9][a-z0-9_-]{0,31}$`, unique within the plugin. */
  id: string
  label: string
  title?: string
  /** Relative file under the plugin package's `web/` directory (e.g. `accounts.html`). */
  entry: string
  /** Optional explicit component id; defaults to `web:<page.id>`. */
  component?: string
  /** Additional component ids required by this component (merged with inferred/default dependencies). */
  componentRequires?: string[]
  /** Optional role allowlist; omitted/empty means all authenticated roles. */
  roles?: Role[]
}

/** Host-recognised extension slot kinds (mount points in the built-in Web console). */
export const PLUGIN_SLOT_KINDS = ['run.detail.actions', 'run.artifact.renderer', 'job.settings.sections'] as const
export type PluginSlotKind = (typeof PLUGIN_SLOT_KINDS)[number]

/** A plugin-contributed slot entry (e.g. an action button, artifact renderer or settings section). */
export interface PluginSlotContribution {
  /** Slot contribution id, `^[a-z0-9][a-z0-9_-]{0,31}$`, unique within the plugin. */
  id: string
  /** One of PLUGIN_SLOT_KINDS. */
  slot: string
  title?: string
  /** Optional id of a Web page already registered by the same plugin. */
  pageId?: string
  /** Optional role allowlist; omitted/empty means all authenticated roles. */
  roles?: Role[]
  description?: string
}

export interface PluginSlotInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  slot: PluginSlotKind
  title: string
  description: string
  pageId: string | null
  /** SPA path `/ext/<pluginId>/<pageId>` of the referenced page, or null when pageId is omitted. */
  pagePath: string | null
  roles: Role[]
}

export type PluginApiRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface PluginApiRequestContext {
  params: Record<string, string>
  query: Record<string, unknown>
  body: unknown
  user: User
  /** Present for cookie-authenticated requests; absent for Bearer authentication. */
  csrfToken?: string
}

export interface PluginApiRouteContribution {
  /** HTTP method; defaults to GET. */
  method?: PluginApiRouteMethod
  /** Path relative to `/api/ext/api/<pluginId>`, must start with `/` (e.g. `/accounts`, `/accounts/:id`). */
  path: string
  /** Required capability for callers; defaults to `read`. */
  capability?: Capability
  /** Optional explicit component id; defaults to `api:<first path segment>`. */
  component?: string
  /** Additional component ids required by this component (merged with inferred/default dependencies). */
  componentRequires?: string[]
  handler: (ctx: PluginApiRequestContext) => unknown | Promise<unknown>
}

export interface PluginCliRequestContext {
  args: string[]
  user: User
  csrfToken?: string
}

export interface PluginCliCommandContribution {
  /** Command name, `^[a-z0-9][a-z0-9_-]{0,31}$`, unique within the plugin. */
  name: string
  summary?: string
  usage?: string
  /** Optional explicit component id; defaults to `cli:<name>`. */
  component?: string
  /** Additional component ids required by this component (merged with inferred/default dependencies). */
  componentRequires?: string[]
  handler: (ctx: PluginCliRequestContext) => unknown | Promise<unknown>
}

export interface PluginWebPageInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  label: string
  title: string
  path: string
  url: string
  /** Role allowlist; empty means all authenticated roles. */
  roles: Role[]
}

/** Request context passed to a built-in plugin's host route handler. */
export interface PluginHostRouteContext {
  /** Raw Fastify request (for delegation, uploads/SSE or advanced host behaviour). */
  req: unknown
  /** Raw Fastify reply. */
  reply: unknown
  user: User | null
  csrfToken: string | null
  ip: string
  params: Record<string, string>
  query: Record<string, unknown>
  body: unknown
  /** Record an audit entry using the host's redaction/failure-tolerant audit helper. */
  audit(actor: string | null, action: string, target: string | null, details?: unknown, ip?: string | null): void
}

/**
 * Full host API route contributed by a built-in plugin (`ctx.extensions.registerHostRoute`).
 * The URL is an absolute host path under `/api/`; existing paths/auth/CSRF/RBAC semantics are
 * preserved. Routes are live only while the owning built-in plugin is enabled.
 */
export interface PluginHostRouteContribution {
  method?: PluginApiRouteMethod
  /** Absolute host path under `/api/` (e.g. `/api/users`, `/api/users/:id`); `:param` segments supported. */
  url: string
  /** Defaults to `read`. `public` disables authentication for this host route. */
  capability?: Capability | 'public'
  /** Optional explicit component id; defaults to `api:<first path segment>`. */
  component?: string
  /** Additional component ids required by this component (merged with inferred/default dependencies). */
  componentRequires?: string[]
  handler: (ctx: PluginHostRouteContext) => unknown | Promise<unknown>
}

/**
 * A settings section contributed by a plugin to the host Settings page. Content is the plugin's
 * registered Web page referenced by `pageId` (resolved at list time, not registration time).
 */
export interface PluginSettingsContribution {
  /** Section id, `^[a-z0-9][a-z0-9_-]{0,31}$`, unique within the plugin. */
  id: string
  title: string
  description?: string
  /** Sort order, defaults to 100. */
  order?: number
  /** Id of a Web page registered by the same plugin. */
  pageId: string
}

export interface PluginSettingsInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  id: string
  title: string
  description: string
  order: number
  pageId: string
  /** Versioned asset URL of the referenced page. */
  url: string
  /** SPA path of the referenced page. */
  path: string
  /** Label of the referenced page. */
  label: string
}

export interface PluginCliCommandInfo {
  pluginId: string
  pluginName: string
  pluginVersion: string
  pluginDisplayName: string
  name: string
  summary: string
  usage: string
}

/**
 * Plugin v2 extension runtime served as `ctx.extensions`. Plugins register web pages, server
 * API routes and CLI commands against their runtime owner (`config.epsPlugin`); every
 * registration returns an idempotent disposer and disappears immediately when the plugin is
 * disabled/uninstalled or when the owner is cleared by the host.
 */
export interface PluginExtensionsService {
  registerWebPage(owner: PluginRuntimeInfo, page: PluginWebPageContribution): () => void
  /** Register an extension slot contribution; optional pageId must reference the same plugin's Web page. */
  registerSlot(owner: PluginRuntimeInfo, contribution: PluginSlotContribution): () => void
  registerApiRoute(owner: PluginRuntimeInfo, route: PluginApiRouteContribution): () => void
  registerCliCommand(owner: PluginRuntimeInfo, command: PluginCliCommandContribution): () => void
  /** Register a full host API route (`/api/...`, preserving existing URLs). Built-in plugins only. */
  registerHostRoute(owner: PluginRuntimeInfo, route: PluginHostRouteContribution): () => void
  /** Register a settings section backed by one of the plugin's Web pages (resolved at list time). */
  registerSettings(owner: PluginRuntimeInfo, contribution: PluginSettingsContribution): () => void
  /** List available Web pages (optionally filtered to a caller role). */
  listWebPages(role?: Role): PluginWebPageInfo[]
  /** List available slot contributions (optionally filtered to a caller role). */
  listSlots(role?: Role): PluginSlotInfo[]
  /** Wrap an arbitrary status/body response (204 sends no body). */
  reply(status: number, body?: unknown): PluginExtensionResponse
  /** Return the standard `{error:{code,message,details}}` envelope with the given status. */
  error(status: number, code: string, message: string, details?: unknown): PluginExtensionResponse
  /** Remove every extension registration (and owner/id claim) for the named plugin. */
  clearOwner(ownerName: string): void
}

/** Derive the plugin id from a package name: last path segment, strip `eps-plugin-`/`plugin-`, non-alphanumerics → `-`, lowercase. */
export function derivePluginId(packageName: string): string {
  const raw = String(packageName ?? '')
  const last = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  let id = last
  if (id.startsWith('eps-plugin-')) id = id.slice('eps-plugin-'.length)
  else if (id.startsWith('plugin-')) id = id.slice('plugin-'.length)
  id = id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return id === '' ? 'plugin' : id
}

/** True when a value is an extension response created by `ctx.extensions.reply()`/`.error()`. */
export function isPluginExtensionResponse(value: unknown): value is PluginExtensionResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __epsPluginResponse?: unknown }).__epsPluginResponse === true &&
    ((value as { kind?: unknown }).kind === 'reply' || (value as { kind?: unknown }).kind === 'error') &&
    typeof (value as { status?: unknown }).status === 'number'
  )
}
