import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import type { Component, Context } from 'cordis'
import type {
  Capability,
  PluginApiRequestContext,
  PluginApiRouteContribution,
  PluginApiRouteMethod,
  PluginCliCommandContribution,
  PluginCliCommandInfo,
  PluginCliRequestContext,
  PluginComponentType,
  PluginExtensionResponse,
  PluginExtensionsService,
  PluginHostRouteContribution,
  PluginHostRouteContext,
  PluginRuntimeInfo,
  PluginSettingsContribution,
  PluginSettingsInfo,
  PluginSlotContribution,
  PluginSlotInfo,
  PluginSlotKind,
  PluginWebPageContribution,
  PluginWebPageInfo,
  Role,
} from '@epscheduler/sdk'
import { PLUGIN_SLOT_KINDS } from '@epscheduler/sdk'
import { AppError, ERR } from './errors.js'
import { isPlainObject } from './util.js'

const EXT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
const ROUTE_METHODS = new Set<PluginApiRouteMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const CAPABILITIES = new Set<Capability>(['read', 'run', 'edit', 'admin'])
const ROLES = new Set<Role>(['admin', 'editor', 'operator', 'viewer'])
const SLOT_ORDER: Record<PluginSlotKind, number> = {
  'run.detail.actions': 0,
  'run.artifact.renderer': 1,
  'job.settings.sections': 2,
}
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function extensionInvalid(message: string, details: unknown = null): AppError {
  return new AppError(422, 'plugin.extension_invalid', message, details)
}

function extensionConflict(message: string, details: unknown = null): AppError {
  return new AppError(409, 'plugin.extension_conflict', message, details)
}

function extensionIdConflict(message: string, details: unknown = null): AppError {
  return new AppError(409, 'plugin.extension_id_conflict', message, details)
}

/** Canonical route shape: parameter names do not matter for conflict detection (`/items/:a` == `/items/:b`). */
function routeShape(segments: RouteSegment[]): string {
  return '/' + segments.map((s) => (s.kind === 'param' ? ':' : s.value)).join('/')
}

/** Default API component id from a route path: first path segment after `/` and optional `/api/`. */
export function inferApiComponentId(path: string): string {
  const clean = String(path).split('?')[0]?.split('#')[0] ?? '/'
  let rest = clean.replace(/^\/+/, '')
  if (rest.startsWith('api/')) rest = rest.slice(4)
  const first = rest.split('/')[0] ?? ''
  const seg = first === '' || first.startsWith(':') ? 'root' : first
  return `api:${seg}`
}

interface OwnerRecord {
  info: PluginRuntimeInfo
  displayName: string
  /** True only when the host plugin manager claimed this owner as a built-in plugin. */
  builtin: boolean
}

interface RegisteredPage {
  ownerName: string
  info: PluginWebPageInfo
  componentId: string
  componentRequires: string[]
  token: symbol
}

export interface PluginComponentDefinition {
  id: string
  type: PluginComponentType
  label: string
  canDisable?: boolean
  requires: string[]
}

type RouteSegment = { kind: 'literal'; value: string } | { kind: 'param'; name: string }

export interface RegisteredApiRoute {
  ownerName: string
  method: PluginApiRouteMethod
  pattern: string
  segments: RouteSegment[]
  capability: Capability
  componentId: string
  componentRequires: string[]
  handler: (ctx: PluginApiRequestContext) => unknown | Promise<unknown>
  token: symbol
}

export interface RegisteredHostRoute {
  ownerName: string
  method: PluginApiRouteMethod
  url: string
  segments: RouteSegment[]
  capability: Capability | 'public'
  componentId: string
  componentRequires: string[]
  handler: (ctx: PluginHostRouteContext) => unknown | Promise<unknown>
  token: symbol
}

export interface RegisteredSettings {
  ownerName: string
  id: string
  title: string
  description: string
  order: number
  pageId: string
  token: symbol
}

export interface RegisteredSlot {
  ownerName: string
  id: string
  slot: PluginSlotKind
  title: string
  description: string
  pageId: string | null
  roles: Role[]
  token: symbol
}

export interface RegisteredCliCommand {
  ownerName: string
  name: string
  summary: string
  usage: string
  componentId: string
  componentRequires: string[]
  handler: (ctx: PluginCliRequestContext) => unknown | Promise<unknown>
  token: symbol
}

/**
 * In-memory registry for plugin v2 extensions (web pages, server API routes, CLI commands).
 * Registrations are owned by an active plugin runtime (`config.epsPlugin`) and are removed
 * immediately when that plugin is deactivated (or fails to activate).
 */
export class Extensions implements PluginExtensionsService {
  private readonly owners = new Map<string, OwnerRecord>()
  private readonly ownerIds = new Map<string, string>()
  private readonly pages = new Map<string, RegisteredPage>()
  private readonly routesByOwner = new Map<string, RegisteredApiRoute[]>()
  private readonly hostRoutes: RegisteredHostRoute[] = []
  private readonly cliCommands = new Map<string, RegisteredCliCommand>()
  private readonly settings = new Map<string, RegisteredSettings>()
  private readonly slots = new Map<string, RegisteredSlot>()
  /** Component ids disabled for each active/known owner; gates listing/dispatch immediately. */
  private readonly disabledComponents = new Map<string, Set<string>>()

  private validateRuntimeInfo(owner: unknown): PluginRuntimeInfo {
    if (!isPlainObject(owner)) throw extensionInvalid('Plugin runtime info is required (pass config.epsPlugin as owner)')
    const o = owner as Record<string, unknown>
    if (typeof o.name !== 'string' || o.name.trim() === '') throw extensionInvalid('Plugin runtime info name must be a non-empty string')
    if (typeof o.version !== 'string' || o.version.trim() === '') throw extensionInvalid('Plugin runtime info version must be a non-empty string')
    if (typeof o.id !== 'string' || !PLUGIN_ID_RE.test(o.id)) throw extensionInvalid('Plugin runtime info id is invalid')
    if (typeof o.dir !== 'string' || o.dir.trim() === '') throw extensionInvalid('Plugin runtime info dir must be a non-empty string')
    if (typeof o.dataDir !== 'string' || o.dataDir.trim() === '') throw extensionInvalid('Plugin runtime info dataDir must be a non-empty string')
    if (o.builtin !== undefined && typeof o.builtin !== 'boolean') throw extensionInvalid('Plugin runtime info builtin must be a boolean when provided')
    return { name: o.name, version: o.version, id: o.id, dir: o.dir, dataDir: o.dataDir, builtin: o.builtin === true }
  }

  private displayNameFor(info: PluginRuntimeInfo): string {
    try {
      const raw = JSON.parse(readFileSync(join(info.dir, 'package.json'), 'utf8')) as {
        epscheduler?: { displayName?: unknown }
        name?: unknown
      }
      if (typeof raw.epscheduler?.displayName === 'string' && raw.epscheduler.displayName.trim() !== '') return raw.epscheduler.displayName
      if (typeof raw.name === 'string' && raw.name.trim() !== '') return raw.name
    } catch {
      /* fall back to the package name */
    }
    return info.name
  }

  /**
   * Claim an active plugin id before its fiber is applied. Throws on id conflicts / owner mismatch.
   * `builtin` marks the owner as a built-in plugin (host-route entitlement); the plugin manager
   * passes it explicitly; direct registrations fall back to `owner.builtin === true`.
   */
  claimOwner(owner: PluginRuntimeInfo, builtin?: boolean): void {
    const info = this.validateRuntimeInfo(owner)
    const isBuiltin = builtin === undefined ? info.builtin === true : builtin
    const existing = this.owners.get(info.name)
    if (existing) {
      if (
        existing.info.id === info.id &&
        existing.info.version === info.version &&
        existing.info.dir === info.dir &&
        existing.builtin === isBuiltin
      ) {
        return
      }
      throw extensionInvalid(`Plugin runtime info for "${info.name}" does not match the active owner`)
    }
    const idOwner = this.ownerIds.get(info.id)
    if (idOwner && idOwner !== info.name) {
      throw extensionIdConflict(`Plugin id "${info.id}" is already in use by "${idOwner}"`, { id: info.id, owner: idOwner, name: info.name })
    }
    this.owners.set(info.name, { info, displayName: this.displayNameFor(info), builtin: isBuiltin })
    this.ownerIds.set(info.id, info.name)
  }

  private ensureOwner(owner: unknown): OwnerRecord {
    const info = this.validateRuntimeInfo(owner)
    const existing = this.owners.get(info.name)
    const claimedBuiltin = info.builtin === true
    if (existing) {
      if (
        existing.info.id !== info.id ||
        existing.info.version !== info.version ||
        existing.info.dir !== info.dir ||
        existing.builtin !== claimedBuiltin
      ) {
        throw extensionInvalid(`Plugin runtime info for "${info.name}" does not match the active owner`)
      }
      return existing
    }
    this.claimOwner(info, claimedBuiltin)
    const created = this.owners.get(info.name)
    if (!created) throw extensionInvalid('Plugin owner could not be registered')
    return created
  }

  private parseRoles(value: unknown, label: string): Role[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) throw extensionInvalid(`${label} roles must be an array of Role strings when provided`)
    const out: Role[] = []
    for (const raw of value) {
      if (typeof raw !== 'string' || !ROLES.has(raw as Role)) {
        throw extensionInvalid(`${label} roles must contain only "admin", "editor", "operator" or "viewer"`)
      }
      if (!out.includes(raw as Role)) out.push(raw as Role)
    }
    return out
  }

  private parseComponentOption(value: unknown): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.trim() === '') throw extensionInvalid('component must be a non-empty string when provided')
    return value.trim()
  }

  private parseComponentRequires(value: unknown): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
      throw extensionInvalid('componentRequires must be an array of non-empty component id strings')
    }
    return [...new Set((value as string[]).map((v) => v.trim()))].sort()
  }

  private isComponentDisabled(ownerName: string, componentId: string): boolean {
    return this.disabledComponents.get(ownerName)?.has(componentId) ?? false
  }

  /** Replace the disabled component set for an owner (called by the plugin manager on state changes). */
  setDisabledComponents(ownerName: string, componentIds: string[]): void {
    if (componentIds.length === 0) this.disabledComponents.delete(ownerName)
    else this.disabledComponents.set(ownerName, new Set(componentIds))
  }

  /** Component metadata inferred from live extension registrations (web/api/cli) of an owner. */
  inferComponents(ownerName: string): PluginComponentDefinition[] {
    const out = new Map<string, { id: string; type: PluginComponentType; label: string; canDisable: boolean; requires: Set<string> }>()
    const add = (id: string, type: PluginComponentType, label: string, requires: string[]): void => {
      let cur = out.get(id)
      if (!cur) {
        cur = { id, type, label, canDisable: true, requires: new Set<string>() }
        out.set(id, cur)
      }
      for (const req of requires) cur.requires.add(req)
    }
    for (const page of this.pages.values()) {
      if (page.ownerName !== ownerName) continue
      add(page.componentId, 'web', page.info.label, page.componentRequires)
    }
    const apiLabel = (componentId: string): string => `API ${componentId.startsWith('api:') ? componentId.slice(4) : componentId}`
    for (const [name, routes] of this.routesByOwner) {
      if (name !== ownerName) continue
      for (const route of routes) add(route.componentId, 'api', apiLabel(route.componentId), route.componentRequires)
    }
    for (const route of this.hostRoutes) {
      if (route.ownerName === ownerName) add(route.componentId, 'api', apiLabel(route.componentId), route.componentRequires)
    }
    for (const command of this.cliCommands.values()) {
      if (command.ownerName !== ownerName) continue
      add(
        command.componentId,
        'cli',
        command.summary.trim() === '' ? `CLI ${command.name}` : command.summary.trim(),
        command.componentRequires,
      )
    }
    return [...out.values()].map((d) => ({
      id: d.id,
      type: d.type,
      label: d.label,
      canDisable: d.canDisable,
      requires: [...d.requires].sort(),
    }))
  }

  clearOwner(ownerName: string): void {
    const existing = this.owners.get(ownerName)
    this.disabledComponents.delete(ownerName)
    this.owners.delete(ownerName)
    if (existing && this.ownerIds.get(existing.info.id) === ownerName) this.ownerIds.delete(existing.info.id)
    for (const [key, page] of [...this.pages.entries()]) {
      if (page.ownerName === ownerName) this.pages.delete(key)
    }
    this.routesByOwner.delete(ownerName)
    for (const [key, setting] of [...this.settings.entries()]) {
      if (setting.ownerName === ownerName) this.settings.delete(key)
    }
    for (const [key, slot] of [...this.slots.entries()]) {
      if (slot.ownerName === ownerName) this.slots.delete(key)
    }
    for (let i = this.hostRoutes.length - 1; i >= 0; i--) {
      if (this.hostRoutes[i]!.ownerName === ownerName) this.hostRoutes.splice(i, 1)
    }
    for (const [key, command] of [...this.cliCommands.entries()]) {
      if (command.ownerName === ownerName) this.cliCommands.delete(key)
    }
  }

  private parseWebEntry(entry: unknown): string[] {
    if (typeof entry !== 'string' || entry === '') throw extensionInvalid('Web page entry must be a non-empty relative path under web/')
    if (CONTROL_CHARS.test(entry)) throw extensionInvalid('Web page entry must not contain control characters')
    if (entry.includes('\\')) throw extensionInvalid('Web page entry must use forward slashes')
    if (entry.startsWith('/') || /^[A-Za-z]:/.test(entry)) throw extensionInvalid('Web page entry must be relative to the plugin web/ directory')
    const segments = entry.split('/')
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        throw extensionInvalid('Web page entry must not contain empty, "." or ".." segments')
      }
    }
    return segments
  }

  /** Safely resolve a file below `<pluginDir>/web/`, rejecting symlinks and escapes. */
  private locateWebFile(pluginDir: string, segments: string[], onError: (message: string) => AppError): string {
    const webRoot = resolve(pluginDir, 'web')
    let rootStat: ReturnType<typeof lstatSync>
    try {
      rootStat = lstatSync(webRoot)
    } catch {
      throw onError('Plugin web/ directory was not found')
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw onError('Plugin web/ directory is not a directory')
    let current = webRoot
    for (let i = 0; i < segments.length; i++) {
      current = join(current, segments[i]!)
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(current)
      } catch {
        throw onError(`File "${segments.join('/')}" was not found under the plugin web/ directory`)
      }
      if (stat.isSymbolicLink()) throw onError('Symbolic links are not allowed in plugin web assets')
      if (i < segments.length - 1) {
        if (!stat.isDirectory()) throw onError('Invalid path under the plugin web/ directory')
      } else if (!stat.isFile()) {
        throw onError('Asset path is not a regular file')
      }
    }
    try {
      const realRoot = realpathSync(webRoot)
      const realTarget = realpathSync(current)
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) throw onError('Asset path escapes the plugin web/ directory')
      if (!statSync(realTarget).isFile()) throw onError('Asset path is not a regular file')
    } catch (err) {
      if (err instanceof AppError) throw err
      throw onError('Asset path could not be resolved')
    }
    return current
  }

  registerWebPage(owner: PluginRuntimeInfo, page: PluginWebPageContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!isPlainObject(page)) throw extensionInvalid('Web page contribution must be an object')
    const p = page as unknown as Record<string, unknown>
    const id = typeof p.id === 'string' ? p.id : ''
    if (!EXT_ID_RE.test(id)) throw extensionInvalid('Page id must match ^[a-z0-9][a-z0-9_-]{0,31}$')
    const label = typeof p.label === 'string' ? p.label.trim() : ''
    if (label === '') throw extensionInvalid('Page label must be a non-empty string')
    if (p.title !== undefined && typeof p.title !== 'string') throw extensionInvalid('Page title must be a string when provided')
    const titleText = typeof p.title === 'string' ? p.title.trim() : ''
    const title = titleText === '' ? label : titleText
    const segments = this.parseWebEntry(p.entry)
    const componentId = this.parseComponentOption(p.component) ?? `web:${id}`
    const componentRequires = this.parseComponentRequires(p.componentRequires)
    const roles = this.parseRoles(p.roles, 'Page')
    this.locateWebFile(rec.info.dir, segments, (message) => extensionInvalid(message))
    const key = `${rec.info.name}\u0000${id}`
    for (const existing of this.pages.values()) {
      if (existing.ownerName === rec.info.name && existing.info.id === id) {
        throw extensionConflict(`Page id "${id}" is already registered by plugin "${rec.info.name}"`)
      }
    }
    const info: PluginWebPageInfo = {
      pluginId: rec.info.id,
      pluginName: rec.info.name,
      pluginVersion: rec.info.version,
      pluginDisplayName: rec.displayName,
      id,
      label,
      title,
      path: `/ext/${rec.info.id}/${id}`,
      url: `/api/ext/assets/${rec.info.id}/${segments.map((s) => encodeURIComponent(s)).join('/')}?v=${encodeURIComponent(rec.info.version)}`,
      roles,
    }
    const token = Symbol(id)
    this.pages.set(key, { ownerName: rec.info.name, info, componentId, componentRequires, token })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.pages.get(key)
      if (current && current.token === token) {
        this.pages.delete(key)
        // Slots may only reference a registered page of the same plugin; removing the page
        // removes its dependent slots so they cannot become stale/ghost contributions.
        for (const [slotKey, slot] of [...this.slots.entries()]) {
          if (slot.ownerName === rec.info.name && slot.pageId === id) this.slots.delete(slotKey)
        }
      }
    }
  }

  listWebPages(role?: Role): PluginWebPageInfo[] {
    return [...this.pages.values()]
      .filter((page) => !this.isComponentDisabled(page.ownerName, page.componentId))
      .filter((page) => role === undefined || page.info.roles.length === 0 || page.info.roles.includes(role))
      .map((page) => ({ ...page.info, roles: [...page.info.roles] }))
  }

  registerSlot(owner: PluginRuntimeInfo, contribution: PluginSlotContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!isPlainObject(contribution)) throw extensionInvalid('Slot contribution must be an object')
    const raw = contribution as unknown as Record<string, unknown>
    const id = typeof raw.id === 'string' ? raw.id : ''
    if (!EXT_ID_RE.test(id)) throw extensionInvalid('Slot id must match ^[a-z0-9][a-z0-9_-]{0,31}$')
    if (typeof raw.slot !== 'string' || !(PLUGIN_SLOT_KINDS as readonly string[]).includes(raw.slot)) {
      throw extensionInvalid(`Slot kind must be one of ${PLUGIN_SLOT_KINDS.join(', ')}`)
    }
    if (raw.title !== undefined && typeof raw.title !== 'string') throw extensionInvalid('Slot title must be a string when provided')
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      throw extensionInvalid('Slot description must be a string when provided')
    }
    const roles = this.parseRoles(raw.roles, 'Slot')
    let pageId: string | null = null
    if (raw.pageId !== undefined) {
      if (typeof raw.pageId !== 'string' || !EXT_ID_RE.test(raw.pageId)) {
        throw extensionInvalid('Slot pageId must match ^[a-z0-9][a-z0-9_-]{0,31}$')
      }
      pageId = raw.pageId
      let pageExists = false
      for (const page of this.pages.values()) {
        if (page.ownerName === rec.info.name && page.info.id === pageId) {
          pageExists = true
          break
        }
      }
      if (!pageExists) throw extensionInvalid(`Slot "${id}" references unknown page "${pageId}"`)
    }
    const key = `${rec.info.name}\u0000${id}`
    if (this.slots.has(key)) {
      throw extensionConflict(`Slot id "${id}" is already registered by plugin "${rec.info.name}"`)
    }
    const token = Symbol('slot')
    this.slots.set(key, {
      ownerName: rec.info.name,
      id,
      slot: raw.slot as PluginSlotKind,
      title: typeof raw.title === 'string' ? raw.title.trim() : '',
      description: typeof raw.description === 'string' ? raw.description.trim() : '',
      pageId,
      roles,
      token,
    })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.slots.get(key)
      if (current && current.token === token) this.slots.delete(key)
    }
  }

  /** Slot contributions of active owners, gated by their referenced page component and role allowlists. */
  listSlots(role?: Role): PluginSlotInfo[] {
    const out: PluginSlotInfo[] = []
    const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
    for (const slot of this.slots.values()) {
      const owner = this.owners.get(slot.ownerName)
      if (!owner) continue
      let pagePath: string | null = null
      if (slot.pageId !== null) {
        let page: RegisteredPage | undefined
        for (const candidate of this.pages.values()) {
          if (candidate.ownerName === slot.ownerName && candidate.info.id === slot.pageId) {
            page = candidate
            break
          }
        }
        if (!page) continue
        if (this.isComponentDisabled(page.ownerName, page.componentId)) continue
        if (role !== undefined) {
          const pageAllowed = page.info.roles.length === 0 || page.info.roles.includes(role)
          if (!pageAllowed) continue
        }
        pagePath = page.info.path
      }
      if (role !== undefined && slot.roles.length > 0 && !slot.roles.includes(role)) continue
      out.push({
        pluginId: owner.info.id,
        pluginName: owner.info.name,
        pluginVersion: owner.info.version,
        pluginDisplayName: owner.displayName,
        id: slot.id,
        slot: slot.slot,
        title: slot.title,
        description: slot.description,
        pageId: slot.pageId,
        pagePath,
        roles: [...slot.roles],
      })
    }
    out.sort(
      (a, b) =>
        SLOT_ORDER[a.slot] - SLOT_ORDER[b.slot] ||
        cmp(a.pluginDisplayName, b.pluginDisplayName) ||
        cmp(a.pluginName, b.pluginName) ||
        cmp(a.id, b.id),
    )
    return out
  }

  resolveAsset(pluginId: string, rawRelative: string): { content: Buffer; contentType: string } {
    const notFound = (): AppError => ERR.notFound('Asset not found')
    const ownerName = this.ownerIds.get(pluginId)
    if (!ownerName) throw notFound()
    const owner = this.owners.get(ownerName)
    if (!owner) throw notFound()
    let hasPage = false
    for (const page of this.pages.values()) {
      if (page.ownerName === ownerName) {
        hasPage = true
        break
      }
    }
    if (!hasPage) throw notFound()
    const relative = typeof rawRelative === 'string' ? rawRelative.replace(/^\/+/, '') : ''
    if (relative === '') throw notFound()
    const segments: string[] = []
    for (const part of relative.split('/')) {
      if (part === '') throw notFound()
      let decoded: string
      try {
        decoded = decodeURIComponent(part)
      } catch {
        throw notFound()
      }
      if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
        throw notFound()
      }
      segments.push(decoded)
    }
    const contentType = MIME_TYPES[extname(segments[segments.length - 1]!).toLowerCase()]
    if (!contentType) throw notFound()
    const abs = this.locateWebFile(owner.info.dir, segments, notFound)
    let content: Buffer
    try {
      content = readFileSync(abs)
    } catch {
      throw notFound()
    }
    return { content, contentType }
  }

  private parseRoutePath(path: unknown): { pattern: string; segments: RouteSegment[] } {
    if (typeof path !== 'string' || !path.startsWith('/')) throw extensionInvalid('Route path must be a string starting with "/"')
    if (CONTROL_CHARS.test(path)) throw extensionInvalid('Route path must not contain control characters')
    if (path.includes('?') || path.includes('#') || path.includes('\\')) {
      throw extensionInvalid('Route path must not contain "?", "#" or backslashes')
    }
    if (path === '/') return { pattern: '/', segments: [] }
    const parts = path.slice(1).split('/')
    const segments: RouteSegment[] = []
    for (const part of parts) {
      if (part === '' || part === '.' || part === '..') throw extensionInvalid('Route path must not contain empty, "." or ".." segments')
      if (part.startsWith(':')) {
        const name = part.slice(1)
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw extensionInvalid('Route parameter names must match [A-Za-z0-9_]+')
        segments.push({ kind: 'param', name })
      } else {
        if (part.includes(':') || part.includes('*') || /\s/.test(part)) {
          throw extensionInvalid('Route literal segments must not contain ":", "*" or whitespace')
        }
        segments.push({ kind: 'literal', value: part })
      }
    }
    const pattern = '/' + segments.map((s) => (s.kind === 'param' ? `:${s.name}` : s.value)).join('/')
    return { pattern, segments }
  }

  registerApiRoute(owner: PluginRuntimeInfo, route: PluginApiRouteContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!isPlainObject(route)) throw extensionInvalid('API route contribution must be an object')
    const r = route as unknown as Record<string, unknown>
    const methodRaw = r.method === undefined ? 'GET' : r.method
    if (typeof methodRaw !== 'string' || !ROUTE_METHODS.has(methodRaw.toUpperCase() as PluginApiRouteMethod)) {
      throw extensionInvalid('Route method must be one of GET, POST, PUT, PATCH, DELETE')
    }
    const method = methodRaw.toUpperCase() as PluginApiRouteMethod
    const { pattern, segments } = this.parseRoutePath(r.path)
    const capabilityRaw = r.capability === undefined ? 'read' : r.capability
    if (typeof capabilityRaw !== 'string' || !CAPABILITIES.has(capabilityRaw as Capability)) {
      throw extensionInvalid('Route capability must be one of read, run, edit, admin')
    }
    const capability = capabilityRaw as Capability
    const componentId = this.parseComponentOption(r.component) ?? inferApiComponentId(String(r.path))
    const componentRequires = this.parseComponentRequires(r.componentRequires)
    if (typeof r.handler !== 'function') throw extensionInvalid('Route handler must be a function')
    const list = this.routesByOwner.get(rec.info.name) ?? []
    if (list.some((existing) => existing.method === method && routeShape(existing.segments) === routeShape(segments))) {
      throw extensionConflict(`Route ${method} ${pattern} is already registered by plugin "${rec.info.name}"`)
    }
    const token = Symbol('route')
    list.push({
      ownerName: rec.info.name,
      method,
      pattern,
      segments,
      capability,
      componentId,
      componentRequires,
      handler: r.handler as (ctx: PluginApiRequestContext) => unknown | Promise<unknown>,
      token,
    })
    this.routesByOwner.set(rec.info.name, list)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.routesByOwner.get(rec.info.name)
      if (!current) return
      const index = current.findIndex((entry) => entry.token === token)
      if (index >= 0) current.splice(index, 1)
      if (current.length === 0) this.routesByOwner.delete(rec.info.name)
    }
  }

  matchApiRoute(pluginId: string, method: string, rawRelativePath: string): { route: RegisteredApiRoute; params: Record<string, string> } | undefined {
    const ownerName = this.ownerIds.get(pluginId)
    if (!ownerName) return undefined
    const list = this.routesByOwner.get(ownerName)
    if (!list || list.length === 0) return undefined
    let raw = typeof rawRelativePath === 'string' ? rawRelativePath : '/'
    if (raw === '') raw = '/'
    if (!raw.startsWith('/')) raw = '/' + raw
    while (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1)
    let reqSegments: string[] = []
    if (raw !== '/') {
      for (const part of raw.slice(1).split('/')) {
        if (part === '') return undefined
        let decoded: string
        try {
          decoded = decodeURIComponent(part)
        } catch {
          return undefined
        }
        reqSegments.push(decoded)
      }
    }
    const upper = method.toUpperCase()
    for (const route of list) {
      if (this.isComponentDisabled(ownerName, route.componentId)) continue
      if (route.method !== upper || route.segments.length !== reqSegments.length) continue
      const params: Record<string, string> = {}
      let matched = true
      for (let i = 0; i < route.segments.length; i++) {
        const pattern = route.segments[i]!
        if (pattern.kind === 'param') params[pattern.name] = reqSegments[i]!
        else if (pattern.value !== reqSegments[i]) {
          matched = false
          break
        }
      }
      if (matched) return { route, params }
    }
    return undefined
  }

  private parseHostUrl(url: unknown): { pattern: string; segments: RouteSegment[] } {
    if (typeof url !== 'string' || !(url.startsWith('/api/') || url.startsWith('/webhook/'))) {
      throw extensionInvalid('Host route url must be an absolute path under "/api/" or "/webhook/"')
    }
    if (CONTROL_CHARS.test(url)) throw extensionInvalid('Host route url must not contain control characters')
    if (url.includes('?') || url.includes('#') || url.includes('\\')) {
      throw extensionInvalid('Host route url must not contain "?", "#" or backslashes')
    }
    if (url.includes('//')) throw extensionInvalid('Host route url must not contain empty segments')
    const parts = url.slice(1).split('/')
    const segments: RouteSegment[] = []
    for (const part of parts) {
      if (part === '' || part === '.' || part === '..') throw extensionInvalid('Host route url must not contain empty, "." or ".." segments')
      if (part.startsWith(':')) {
        const name = part.slice(1)
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw extensionInvalid('Host route parameter names must match [A-Za-z0-9_]+')
        segments.push({ kind: 'param', name })
      } else {
        if (part.includes(':') || part.includes('*') || /\s/.test(part)) {
          throw extensionInvalid('Host route literal segments must not contain ":", "*" or whitespace')
        }
        segments.push({ kind: 'literal', value: part })
      }
    }
    return {
      pattern: '/' + segments.map((s) => (s.kind === 'param' ? `:${s.name}` : s.value)).join('/'),
      segments,
    }
  }

  registerHostRoute(owner: PluginRuntimeInfo, route: PluginHostRouteContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!rec.builtin) throw extensionInvalid('Host routes are only available to built-in plugins')
    if (!isPlainObject(route)) throw extensionInvalid('Host route contribution must be an object')
    const r = route as unknown as Record<string, unknown>
    const methodRaw = r.method === undefined ? 'GET' : r.method
    if (typeof methodRaw !== 'string' || !ROUTE_METHODS.has(methodRaw.toUpperCase() as PluginApiRouteMethod)) {
      throw extensionInvalid('Host route method must be one of GET, POST, PUT, PATCH, DELETE')
    }
    const method = methodRaw.toUpperCase() as PluginApiRouteMethod
    const { segments } = this.parseHostUrl(r.url)
    const capabilityRaw = r.capability === undefined ? 'read' : r.capability
    if (typeof capabilityRaw !== 'string' || (capabilityRaw !== 'public' && !CAPABILITIES.has(capabilityRaw as Capability))) {
      throw extensionInvalid('Host route capability must be one of public, read, run, edit, admin')
    }
    const capability = capabilityRaw as Capability | 'public'
    const componentId = this.parseComponentOption(r.component) ?? inferApiComponentId(r.url as string)
    const componentRequires = this.parseComponentRequires(r.componentRequires)
    if (typeof r.handler !== 'function') throw extensionInvalid('Host route handler must be a function')
    if (this.hostRoutes.some((existing) => existing.method === method && routeShape(existing.segments) === routeShape(segments))) {
      throw extensionConflict(`Host route ${method} ${r.url} is already registered`)
    }
    const token = Symbol('host-route')
    this.hostRoutes.push({
      ownerName: rec.info.name,
      method,
      url: r.url as string,
      segments,
      capability,
      componentId,
      componentRequires,
      handler: r.handler as (ctx: PluginHostRouteContext) => unknown | Promise<unknown>,
      token,
    })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = this.hostRoutes.findIndex((entry) => entry.token === token)
      if (index >= 0) this.hostRoutes.splice(index, 1)
    }
  }

  /** Match a full host API request path against active built-in host routes (static segments win over params). */
  matchHostRoute(method: string, rawPath: string): { route: RegisteredHostRoute; params: Record<string, string> } | undefined {
    let raw = typeof rawPath === 'string' ? rawPath : '/'
    if (raw === '') raw = '/'
    if (!raw.startsWith('/')) raw = '/' + raw
    while (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1)
    const reqSegments: string[] = []
    if (raw !== '/') {
      for (const part of raw.slice(1).split('/')) {
        if (part === '') return undefined
        let decoded: string
        try {
          decoded = decodeURIComponent(part)
        } catch {
          return undefined
        }
        reqSegments.push(decoded)
      }
    }
    const upper = method.toUpperCase()
    let best: { route: RegisteredHostRoute; params: Record<string, string>; literals: number } | undefined
    for (const route of this.hostRoutes) {
      if (this.isComponentDisabled(route.ownerName, route.componentId)) continue
      if (route.method !== upper || route.segments.length !== reqSegments.length) continue
      const params: Record<string, string> = {}
      let matched = true
      let literals = 0
      for (let i = 0; i < route.segments.length; i++) {
        const pattern = route.segments[i]!
        if (pattern.kind === 'param') params[pattern.name] = reqSegments[i]!
        else {
          if (pattern.value !== reqSegments[i]) {
            matched = false
            break
          }
          literals++
        }
      }
      if (!matched) continue
      if (!best || literals > best.literals) best = { route, params, literals }
    }
    return best ? { route: best.route, params: best.params } : undefined
  }

  registerSettings(owner: PluginRuntimeInfo, contribution: PluginSettingsContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!isPlainObject(contribution)) throw extensionInvalid('Settings contribution must be an object')
    const raw = contribution as unknown as Record<string, unknown>
    const id = typeof raw.id === 'string' ? raw.id : ''
    if (!EXT_ID_RE.test(id)) throw extensionInvalid('Settings id must match ^[a-z0-9][a-z0-9_-]{0,31}$')
    const titleText = typeof raw.title === 'string' ? raw.title.trim() : ''
    if (titleText === '') throw extensionInvalid('Settings title must be a non-empty string')
    if (raw.description !== undefined && typeof raw.description !== 'string') {
      throw extensionInvalid('Settings description must be a string when provided')
    }
    const description = typeof raw.description === 'string' ? raw.description.trim() : ''
    const order = raw.order === undefined ? 100 : raw.order
    if (typeof order !== 'number' || !Number.isFinite(order)) throw extensionInvalid('Settings order must be a finite number when provided')
    const pageId = typeof raw.pageId === 'string' ? raw.pageId : ''
    if (!EXT_ID_RE.test(pageId)) throw extensionInvalid('Settings pageId must match ^[a-z0-9][a-z0-9_-]{0,31}$')
    const key = `${rec.info.name}\u0000${id}`
    if (this.settings.has(key)) {
      throw extensionConflict(`Settings id "${id}" is already registered by plugin "${rec.info.name}"`)
    }
    const token = Symbol('settings')
    this.settings.set(key, { ownerName: rec.info.name, id, title: titleText, description, order, pageId, token })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.settings.get(key)
      if (current && current.token === token) this.settings.delete(key)
    }
  }

  /** Settings sections of active owners whose referenced page is registered and its component enabled. */
  listSettings(): PluginSettingsInfo[] {
    const out: PluginSettingsInfo[] = []
    const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
    for (const setting of this.settings.values()) {
      const owner = this.owners.get(setting.ownerName)
      if (!owner) continue
      let page: RegisteredPage | undefined
      for (const candidate of this.pages.values()) {
        if (candidate.ownerName === setting.ownerName && candidate.info.id === setting.pageId) {
          page = candidate
          break
        }
      }
      if (!page) continue
      if (this.isComponentDisabled(page.ownerName, page.componentId)) continue
      out.push({
        pluginId: owner.info.id,
        pluginName: owner.info.name,
        pluginVersion: owner.info.version,
        pluginDisplayName: owner.displayName,
        id: setting.id,
        title: setting.title,
        description: setting.description,
        order: setting.order,
        pageId: setting.pageId,
        url: page.info.url,
        path: page.info.path,
        label: page.info.label,
      })
    }
    out.sort(
      (a, b) =>
        a.order - b.order ||
        cmp(a.pluginDisplayName, b.pluginDisplayName) ||
        cmp(a.pluginName, b.pluginName) ||
        cmp(a.id, b.id),
    )
    return out
  }

  registerCliCommand(owner: PluginRuntimeInfo, command: PluginCliCommandContribution): () => void {
    const rec = this.ensureOwner(owner)
    if (!isPlainObject(command)) throw extensionInvalid('CLI command contribution must be an object')
    const c = command as unknown as Record<string, unknown>
    const name = typeof c.name === 'string' ? c.name : ''
    if (!EXT_ID_RE.test(name)) throw extensionInvalid('Command name must match ^[a-z0-9][a-z0-9_-]{0,31}$')
    if (c.summary !== undefined && typeof c.summary !== 'string') throw extensionInvalid('Command summary must be a string when provided')
    if (c.usage !== undefined && typeof c.usage !== 'string') throw extensionInvalid('Command usage must be a string when provided')
    if (typeof c.handler !== 'function') throw extensionInvalid('Command handler must be a function')
    const componentId = this.parseComponentOption(c.component) ?? `cli:${name}`
    const componentRequires = this.parseComponentRequires(c.componentRequires)
    const key = `${rec.info.name}\u0000${name}`
    if (this.cliCommands.has(key)) {
      throw extensionConflict(`Command "${name}" is already registered by plugin "${rec.info.name}"`)
    }
    const token = Symbol('command')
    this.cliCommands.set(key, {
      ownerName: rec.info.name,
      name,
      summary: typeof c.summary === 'string' ? c.summary : '',
      usage: typeof c.usage === 'string' ? c.usage : '',
      componentId,
      componentRequires,
      handler: c.handler as (ctx: PluginCliRequestContext) => unknown | Promise<unknown>,
      token,
    })
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.cliCommands.get(key)
      if (current && current.token === token) this.cliCommands.delete(key)
    }
  }

  listCliCommands(): PluginCliCommandInfo[] {
    const out: PluginCliCommandInfo[] = []
    for (const command of this.cliCommands.values()) {
      if (this.isComponentDisabled(command.ownerName, command.componentId)) continue
      const owner = this.owners.get(command.ownerName)
      if (!owner) continue
      out.push({
        pluginId: owner.info.id,
        pluginName: owner.info.name,
        pluginVersion: owner.info.version,
        pluginDisplayName: owner.displayName,
        name: command.name,
        summary: command.summary,
        usage: command.usage,
      })
    }
    return out
  }

  getCliCommand(pluginId: string, name: string): RegisteredCliCommand | undefined {
    const ownerName = this.ownerIds.get(pluginId)
    if (!ownerName) return undefined
    const command = this.cliCommands.get(`${ownerName}\u0000${name}`)
    if (!command || this.isComponentDisabled(command.ownerName, command.componentId)) return undefined
    const owner = this.owners.get(ownerName)
    return owner ? command : undefined
  }

  reply(status: number, body?: unknown): PluginExtensionResponse {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw extensionInvalid('reply status must be an integer HTTP status code between 100 and 599')
    }
    return { __epsPluginResponse: true, kind: 'reply', status, body }
  }

  error(status: number, code: string, message: string, details: unknown = null): PluginExtensionResponse {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw extensionInvalid('error status must be an integer HTTP status code between 100 and 599')
    }
    if (typeof code !== 'string' || code.trim() === '') throw extensionInvalid('error code must be a non-empty string')
    if (typeof message !== 'string' || message.trim() === '') throw extensionInvalid('error message must be a non-empty string')
    return {
      __epsPluginResponse: true,
      kind: 'error',
      status,
      code,
      message,
      details: details === undefined ? null : details,
    }
  }
}

export const extensionsPlugin: Component = {
  name: 'eps-extensions',
  apply(ctx: Context) {
    const extensions = new Extensions()
    ctx.provide('extensions', extensions)
  },
}

export { MIME_TYPES as EXTENSION_MIME_TYPES }
