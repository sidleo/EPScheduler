import { api } from '../api/client'
import type {
  ExtensionSlotKind,
  Role,
  UiExtensionPage,
  UiExtensionSlot,
} from '../api/types'
import {
  extensionRolesAllowed,
  findUiExtensionPage,
  normalizeExtensionRoles,
} from './extensionPages'

export const EXTENSION_SLOT_KINDS: readonly ExtensionSlotKind[] = [
  'run.detail.actions',
  'run.artifact.renderer',
  'job.settings.sections',
]

export const EXTENSION_SLOT_KIND_LABEL: Record<ExtensionSlotKind, string> = {
  'run.detail.actions': '运行详情动作',
  'run.artifact.renderer': '产物展示',
  'job.settings.sections': '作业设置',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function isExtensionSlotKind(value: unknown): value is ExtensionSlotKind {
  return typeof value === 'string' && (EXTENSION_SLOT_KINDS as readonly string[]).includes(value)
}

/** 规范化单个 slot（GET /api/ext/slots 项）；未知 slot kind / 缺 pluginId/id 丢弃。 */
export function normalizeExtensionSlot(raw: unknown): UiExtensionSlot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const pluginId = str(record.pluginId).trim()
  const id = str(record.id).trim()
  const slot = record.slot
  if (!pluginId || !id || !isExtensionSlotKind(slot)) return null
  const pluginName = str(record.pluginName).trim() || pluginId
  const pluginDisplayName = str(record.pluginDisplayName).trim() || pluginName
  const pageIdRaw = str(record.pageId).trim()
  const pageId = pageIdRaw || null
  const pagePathRaw = str(record.pagePath).trim()
  const pagePath = pageId
    ? pagePathRaw || `/ext/${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}`
    : pagePathRaw || null
  return {
    pluginId,
    pluginName,
    pluginVersion: str(record.pluginVersion),
    pluginDisplayName,
    id,
    slot,
    title: str(record.title).trim(),
    description: str(record.description).trim(),
    pageId,
    pagePath,
    roles: normalizeExtensionRoles(record.roles),
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** 排序：slot kind 按常量顺序 → pluginDisplayName → pluginName → id（码点比较）。 */
export function sortUiExtensionSlots(slots: readonly UiExtensionSlot[]): UiExtensionSlot[] {
  return [...slots].sort((a, b) => {
    const byKind = EXTENSION_SLOT_KINDS.indexOf(a.slot) - EXTENSION_SLOT_KINDS.indexOf(b.slot)
    if (byKind !== 0) return byKind
    const byDisplay = compareText(
      a.pluginDisplayName || a.pluginName || a.pluginId,
      b.pluginDisplayName || b.pluginName || b.pluginId,
    )
    if (byDisplay !== 0) return byDisplay
    return (
      compareText(a.pluginName || a.pluginId, b.pluginName || b.pluginId) ||
      compareText(a.pluginId, b.pluginId) ||
      compareText(a.id, b.id)
    )
  })
}

export function normalizeUiExtensionSlots(input: unknown): UiExtensionSlot[] {
  if (!Array.isArray(input)) return []
  const slots: UiExtensionSlot[] = []
  for (const item of input) {
    const slot = normalizeExtensionSlot(item)
    if (slot) slots.push(slot)
  }
  return sortUiExtensionSlots(slots)
}

/** slot 可见性：slot.roles 白名单（空=所有登录角色）且（有 pageId 且已加载页面时）对应页面存在并允许该角色。 */
export function slotAllowedForRole(
  slot: Pick<UiExtensionSlot, 'roles' | 'pluginId' | 'pageId'>,
  role: Role | null | undefined,
  pages?: readonly UiExtensionPage[] | null,
): boolean {
  if (!extensionRolesAllowed(slot.roles, role)) return false
  if (!slot.pageId) return true
  if (!pages) return true
  const page = findUiExtensionPage(pages, slot.pluginId, slot.pageId)
  if (!page) return false
  return extensionRolesAllowed(page.roles, role)
}

export function filterVisibleExtensionSlots(
  slots: readonly UiExtensionSlot[],
  kind: ExtensionSlotKind,
  role: Role | null | undefined,
  pages?: readonly UiExtensionPage[] | null,
): UiExtensionSlot[] {
  return sortUiExtensionSlots(
    slots.filter((slot) => slot.slot === kind && slotAllowedForRole(slot, role, pages)),
  )
}

export interface SlotRunParams {
  jobCode: string
  runSeq: number
}

/** 构造外部 slot iframe URL：`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`；无 pageId/pagePath 返回 null。 */
export function buildExtensionSlotUrl(slot: UiExtensionSlot, params: SlotRunParams): string | null {
  if (!slot.pageId || !slot.pagePath) return null
  const base = slot.pagePath.trim()
  if (!base.startsWith('/') || base.startsWith('//') || base.includes('\\')) return null
  const query = new URLSearchParams()
  query.set('slot', slot.slot)
  query.set('jobCode', params.jobCode)
  query.set('runSeq', String(params.runSeq))
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}${query.toString()}`
}

export interface SlotContextMessage {
  type: 'eps:slot:context'
  slot: ExtensionSlotKind
  pluginId: string
  jobCode: string
  runSeq: number
  context?: Record<string, unknown>
}

export function buildSlotContextMessage(
  slot: Pick<UiExtensionSlot, 'slot' | 'pluginId'>,
  params: SlotRunParams & { context?: Record<string, unknown> },
): SlotContextMessage {
  const message: SlotContextMessage = {
    type: 'eps:slot:context',
    slot: slot.slot,
    pluginId: slot.pluginId,
    jobCode: params.jobCode,
    runSeq: params.runSeq,
  }
  if (params.context !== undefined) message.context = params.context
  return message
}

export function isHttpUrlString(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** 仅允许站内路径：以单个 `/` 开头、非 `//`、无反斜杠/控制字符，拒绝协议注入。 */
export function isSafeInternalPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return false
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false
  return !/[\u0000-\u001f\u007f]/.test(value)
}

export interface SlotRerunNodeAction {
  type: 'eps:slot:action'
  action: 'rerun-node'
  payload: { nodeKey: string; params?: Record<string, unknown> }
}

export interface SlotOpenUrlAction {
  type: 'eps:slot:action'
  action: 'open-url'
  payload: { url: string }
}

export interface SlotNavigateAction {
  type: 'eps:slot:action'
  action: 'navigate'
  payload: { path: string }
}

export type SlotAction = SlotRerunNodeAction | SlotOpenUrlAction | SlotNavigateAction

export type SlotActionParseResult =
  | { ok: true; action: SlotAction }
  | { ok: false; error: string }

/** 解析并校验 iframe postMessage 的 `eps:slot:action`；拒绝未知 action、错误 slot/page 与非法 payload。 */
export function parseSlotActionMessage(
  data: unknown,
  slot: Pick<UiExtensionSlot, 'slot' | 'pluginId' | 'pageId'>,
): SlotActionParseResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'invalid_message' }
  }
  const record = data as Record<string, unknown>
  if (record.type !== 'eps:slot:action') return { ok: false, error: 'invalid_message' }
  if (record.slot !== undefined && record.slot !== slot.slot) return { ok: false, error: 'slot_mismatch' }
  if (record.pluginId !== undefined && record.pluginId !== slot.pluginId) {
    return { ok: false, error: 'plugin_mismatch' }
  }
  if (
    record.pageId !== undefined &&
    slot.pageId !== null &&
    record.pageId !== slot.pageId
  ) {
    return { ok: false, error: 'page_mismatch' }
  }
  const action = record.action
  const payload = record.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid_payload' }
  }
  const p = payload as Record<string, unknown>
  if (action === 'rerun-node') {
    const nodeKey = typeof p.nodeKey === 'string' ? p.nodeKey.trim() : ''
    if (!nodeKey) return { ok: false, error: 'invalid_payload' }
    if (
      p.params !== undefined &&
      p.params !== null &&
      (typeof p.params !== 'object' || Array.isArray(p.params))
    ) {
      return { ok: false, error: 'invalid_payload' }
    }
    const out: SlotRerunNodeAction = {
      type: 'eps:slot:action',
      action: 'rerun-node',
      payload: { nodeKey },
    }
    if (p.params && typeof p.params === 'object') {
      out.payload.params = { ...(p.params as Record<string, unknown>) }
    }
    return { ok: true, action: out }
  }
  if (action === 'open-url') {
    if (!isHttpUrlString(p.url)) return { ok: false, error: 'invalid_payload' }
    return { ok: true, action: { type: 'eps:slot:action', action: 'open-url', payload: { url: p.url } } }
  }
  if (action === 'navigate') {
    if (!isSafeInternalPath(p.path)) return { ok: false, error: 'invalid_payload' }
    return { ok: true, action: { type: 'eps:slot:action', action: 'navigate', payload: { path: p.path } } }
  }
  return { ok: false, error: 'unknown_action' }
}

/* ----------------------------- 缓存/加载（与 extensionPages 同形） ----------------------------- */

let cachedSlots: UiExtensionSlot[] | null = null
let inflight: Promise<UiExtensionSlot[]> | null = null
let epoch = 0
const listeners = new Set<() => void>()

export function getCachedUiExtensionSlots(): UiExtensionSlot[] | null {
  return cachedSlots
}

export function subscribeUiExtensionSlots(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function invalidateUiExtensionSlotsCache(): void {
  cachedSlots = null
  inflight = null
  epoch += 1
  for (const listener of [...listeners]) listener()
}

export function resetUiExtensionSlotsCacheForTest(): void {
  cachedSlots = null
  inflight = null
  epoch = 0
  listeners.clear()
}

export async function loadUiExtensionSlots(force = false): Promise<UiExtensionSlot[]> {
  if (!force && cachedSlots) return cachedSlots
  if (!inflight) {
    if (force) {
      cachedSlots = null
      epoch += 1
    }
    const requestEpoch = epoch
    let tracked: Promise<UiExtensionSlot[]>
    tracked = api
      .listUiExtensionSlots()
      .then((res) => {
        const items = normalizeUiExtensionSlots(res?.items)
        if (requestEpoch === epoch) cachedSlots = items
        return items
      })
      .finally(() => {
        if (inflight === tracked) inflight = null
      })
    inflight = tracked
  }
  return inflight
}
