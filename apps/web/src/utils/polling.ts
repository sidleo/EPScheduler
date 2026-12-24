/** 告警中心自动刷新间隔（毫秒）。 */
export const ALERTS_POLL_INTERVAL_MS = 15_000

export interface VisibilityPollingDocument {
  visibilityState: string
  addEventListener: (type: 'visibilitychange', listener: () => void) => void
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void
}

export interface VisibilityPollingOptions {
  intervalMs: number
  onTick: () => void
  /** 缺省使用全局 document（浏览器环境）；测试可注入伪 document */
  doc?: VisibilityPollingDocument | null
}

/**
 * 页面可见时按 intervalMs 定时触发 onTick；页面隐藏时暂停（清除 interval），重新可见时恢复；
 * 返回的清理函数移除监听与定时器（幂等）。
 */
export function startVisibilityPolling(options: VisibilityPollingOptions): () => void {
  const doc =
    options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? (document as unknown as VisibilityPollingDocument)
        : null
  let timer: ReturnType<typeof setInterval> | null = null
  let stopped = false

  const clear = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const start = (): void => {
    if (stopped || timer !== null) return
    timer = setInterval(() => {
      if (doc && doc.visibilityState === 'hidden') return
      options.onTick()
    }, options.intervalMs)
  }
  const handleVisibility = (): void => {
    if (doc && doc.visibilityState === 'hidden') clear()
    else start()
  }

  if (!doc || doc.visibilityState !== 'hidden') start()
  doc?.addEventListener('visibilitychange', handleVisibility)

  return () => {
    stopped = true
    clear()
    doc?.removeEventListener('visibilitychange', handleVisibility)
  }
}
