import type { LogEventPayload, NodeUpdatedPayload, PluginInfo, RunDetail } from './types'

export const MOCK_ENABLED = import.meta.env.VITE_USE_MOCK === 'true'

export type StreamStatus = 'idle' | 'connected' | 'reconnecting'

export interface EventHandlers {
  onRunUpdated?: (payload: RunDetail) => void
  onNodeUpdated?: (payload: NodeUpdatedPayload) => void
  onLog?: (payload: LogEventPayload) => void
  onPluginUpdated?: (payload: PluginInfo) => void
  onReconnected?: () => void
}

type MockListener = (type: string, payload: unknown) => void
const mockListeners = new Set<MockListener>()

/** 仅 mock 模式使用：向内存事件总线投递事件（模拟 SSE）。真实构建不会包含 mock 模块。 */
export function emitMockEvent(type: string, payload: unknown): void {
  for (const listener of mockListeners) {
    try {
      listener(type, payload)
    } catch {
      /* 单个监听器异常不影响其他监听器 */
    }
  }
}

function safeParse(data: unknown): unknown {
  if (typeof data !== 'string') return data
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

/**
 * 订阅服务端事件流。真实模式使用同源 cookie 的 EventSource（自带断线重连）；
 * mock 模式订阅内存事件总线。返回取消订阅函数。
 */
export function subscribeEvents(
  handlers: EventHandlers,
  onStatus: (status: StreamStatus) => void,
): () => void {
  const dispatch = (type: string, raw: unknown): void => {
    const payload = safeParse(raw)
    if (payload === null || payload === undefined) return
    switch (type) {
      case 'run.updated':
        handlers.onRunUpdated?.(payload as RunDetail)
        break
      case 'node.updated':
        handlers.onNodeUpdated?.(payload as NodeUpdatedPayload)
        break
      case 'log':
        handlers.onLog?.(payload as LogEventPayload)
        break
      case 'plugin.updated':
        handlers.onPluginUpdated?.(payload as PluginInfo)
        break
      default:
        break
    }
  }

  if (MOCK_ENABLED) {
    const listener: MockListener = (type, payload) => dispatch(type, payload)
    mockListeners.add(listener)
    onStatus('connected')
    return () => {
      mockListeners.delete(listener)
      onStatus('idle')
    }
  }

  if (typeof EventSource === 'undefined') {
    onStatus('reconnecting')
    return () => {}
  }

  let closed = false
  let openedBefore = false
  const source = new EventSource('/api/events', { withCredentials: true })

  const bind = (type: string): void => {
    source.addEventListener(type, (event) => {
      dispatch(type, (event as MessageEvent).data)
    })
  }
  bind('run.updated')
  bind('node.updated')
  bind('log')
  bind('plugin.updated')

  source.onopen = () => {
    if (closed) return
    onStatus('connected')
    if (openedBefore) handlers.onReconnected?.()
    openedBefore = true
  }
  source.onerror = () => {
    if (closed) return
    // EventSource 会自动重连（readyState=CONNECTING）；CLOSED 时由浏览器放弃重试
    onStatus('reconnecting')
  }

  return () => {
    closed = true
    source.close()
    onStatus('idle')
  }
}
