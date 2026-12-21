/**
 * 最小 SSE 读取器（仅用于黑盒验证 /api/events）。
 */
export interface SseEvent {
  event: string
  data: any
  raw: string
}

export interface SseStream {
  status: number
  contentType: string | null
  events: SseEvent[]
  waitFor: (predicate: (ev: SseEvent) => boolean, timeoutMs?: number, label?: string) => Promise<SseEvent>
  close: () => void
}

export async function openSse(url: string, headers: Record<string, string>): Promise<SseStream> {
  const controller = new AbortController()
  const res = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  })
  const events: SseEvent[] = []
  const waiters: {
    predicate: (ev: SseEvent) => boolean
    resolve: (ev: SseEvent) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }[] = []
  let streamError: Error | null = null
  let closed = false

  const checkWaiters = (ev: SseEvent) => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!
      if (w.predicate(ev)) {
        clearTimeout(w.timer)
        waiters.splice(i, 1)
        w.resolve(ev)
      }
    }
  }

  const pump = (async () => {
    if (!res.body) return
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let idx
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          let eventName = 'message'
          const dataLines: string[] = []
          for (const line of block.split('\n')) {
            if (line.startsWith(':') || line.length === 0) continue
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          }
          if (dataLines.length === 0) continue
          const raw = dataLines.join('\n')
          let data: any = raw
          try {
            data = JSON.parse(raw)
          } catch {
            // 非 JSON data 保留原文
          }
          const ev: SseEvent = { event: eventName, data, raw }
          // 先装入 events 再匹配 waiters，避免去重竞态
          if (!events.some((e) => e.raw === raw && e.event === eventName)) {
            events.push(ev)
            checkWaiters(ev)
          }
        }
      }
    } catch (err) {
      if (!closed) streamError = err instanceof Error ? err : new Error(String(err))
    }
  })()

  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    events,
    waitFor(predicate, timeoutMs = 10_000, label = 'sse event') {
      const existing = events.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise<SseEvent>((resolve, reject) => {
        const entry = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const i = waiters.indexOf(entry)
            if (i >= 0) waiters.splice(i, 1)
            reject(
              new Error(
                `等待 SSE 事件超时（${label}）；已收到事件：${events.map((e) => e.event).join(', ') || '(无)'}` +
                  (streamError ? `；流错误：${streamError.message}` : ''),
              ),
            )
          }, timeoutMs),
        }
        entry.timer.unref?.()
        waiters.push(entry)
        if (streamError) {
          clearTimeout(entry.timer)
          waiters.splice(waiters.indexOf(entry), 1)
          reject(new Error(`SSE 流错误：${streamError.message}`))
        }
      })
    },
    close() {
      closed = true
      controller.abort()
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer)
        w.reject(new Error('SSE 流已关闭'))
      }
      void pump
    },
  }
}
