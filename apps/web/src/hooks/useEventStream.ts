import { useEffect, useRef, useState } from 'react'
import { subscribeEvents, type EventHandlers, type StreamStatus } from '../api/events'

/** 订阅 SSE；handlers 始终使用最新闭包，effect 只在 enabled 变化时重连。 */
export function useEventStream(enabled: boolean, handlers: EventHandlers): StreamStatus {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  const [status, setStatus] = useState<StreamStatus>('idle')

  useEffect(() => {
    if (!enabled) {
      setStatus('idle')
      return
    }
    const unsubscribe = subscribeEvents(
      {
        onRunUpdated: (payload) => handlersRef.current.onRunUpdated?.(payload),
        onNodeUpdated: (payload) => handlersRef.current.onNodeUpdated?.(payload),
        onLog: (payload) => handlersRef.current.onLog?.(payload),
        onPluginUpdated: (payload) => handlersRef.current.onPluginUpdated?.(payload),
        onReconnected: () => handlersRef.current.onReconnected?.(),
      },
      (next) => setStatus(next),
    )
    return unsubscribe
  }, [enabled])

  return status
}
