import { useEffect, useRef, useState } from 'react'
import type { UiExtensionSlot } from '../api/types'
import { LoadingBlock } from './StateBlocks'
import {
  EXTENSION_SLOT_KIND_LABEL,
  buildExtensionSlotUrl,
  buildSlotContextMessage,
  parseSlotActionMessage,
  type SlotAction,
} from '../utils/extensionSlots'

export interface ExtensionSlotFrameProps {
  slot: UiExtensionSlot
  jobCode: string
  runSeq: number
  context?: Record<string, unknown>
  variant?: 'card' | 'plain'
  onAction?: (action: SlotAction) => void
}

/**
 * 外部插件 slot 宿主 iframe：
 * - 同源 iframe（sandbox 与 ExtPageHost 相同：allow-scripts allow-same-origin allow-forms allow-popups allow-downloads；
 *   不发 referrer）；页面加载后向 iframe 发送 eps:slot:context；
 * - 仅接受同源、来自当前 iframe 的 eps:slot:action；由 parseSlotActionMessage 校验 slot/plugin/page 与 payload；
 * - URL：<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>。
 */
export function ExtensionSlotFrame({
  slot,
  jobCode,
  runSeq,
  context,
  variant = 'card',
  onAction,
}: ExtensionSlotFrameProps) {
  const url = buildExtensionSlotUrl(slot, { jobCode, runSeq })
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const onActionRef = useRef(onAction)
  onActionRef.current = onAction
  const contextRef = useRef(context)
  contextRef.current = context
  const [loaded, setLoaded] = useState(false)
  const title = slot.title || EXTENSION_SLOT_KIND_LABEL[slot.slot]

  useEffect(() => {
    setLoaded(false)
  }, [url])

  useEffect(() => {
    if (!url) return undefined
    const handler = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      const frame = frameRef.current
      if (!frame || !frame.contentWindow) return
      // 仅接受本 slot iframe 发来的消息，避免其它 iframe/窗口借用 action
      if (event.source !== frame.contentWindow) return
      const parsed = parseSlotActionMessage(event.data, slot)
      if (!parsed.ok) return
      onActionRef.current?.(parsed.action)
    }
    window.addEventListener('message', handler)
    return () => window.removeEventListener('message', handler)
  }, [slot, url])

  if (!url) return null

  const sendContext = (): void => {
    const frame = frameRef.current
    if (!frame?.contentWindow) return
    frame.contentWindow.postMessage(
      buildSlotContextMessage(slot, { jobCode, runSeq, context: contextRef.current }),
      window.location.origin,
    )
  }

  const handleLoad = (): void => {
    setLoaded(true)
    sendContext()
  }

  const frameTestId = `ext-slot-iframe-${slot.pluginId}-${slot.id}`

  return (
    <section
      className={variant === 'plain' ? 'ext-slot ext-slot--plain' : 'ext-slot card ext-slot--card'}
      data-testid={`ext-slot-${slot.slot}-${slot.pluginId}-${slot.id}`}
      data-slot-kind={slot.slot}
      data-plugin-id={slot.pluginId}
      data-slot-id={slot.id}
      aria-label={title}
    >
      <div className="ext-slot__head">
        <div className="ext-slot__heading">
          <h3 className="ext-slot__title">{title}</h3>
          {slot.description && <p className="ext-slot__description">{slot.description}</p>}
        </div>
        <span className="ext-slot__plugin small-text muted">
          {slot.pluginDisplayName || slot.pluginName || slot.pluginId}
        </span>
      </div>
      <div className="ext-slot__body">
        {!loaded && (
          <div className="ext-slot__loading" role="status" data-testid={`ext-slot-loading-${slot.pluginId}-${slot.id}`}>
            <LoadingBlock label="正在加载扩展槽…" rows={3} />
          </div>
        )}
        <iframe
          ref={frameRef}
          key={url}
          className="ext-slot__iframe"
          data-testid={frameTestId}
          title={title}
          src={url}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          referrerPolicy="no-referrer"
          loading="eager"
          onLoad={handleLoad}
        />
      </div>
    </section>
  )
}
