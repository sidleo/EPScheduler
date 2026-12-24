import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ALERTS_POLL_INTERVAL_MS,
  startVisibilityPolling,
  type VisibilityPollingDocument,
} from '../src/utils/polling'

class FakeVisibilityDocument implements VisibilityPollingDocument {
  visibilityState: 'visible' | 'hidden' = 'visible'
  private listeners = new Set<() => void>()
  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener)
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener)
  }
  set(state: 'visible' | 'hidden'): void {
    this.visibilityState = state
    for (const listener of [...this.listeners]) listener()
  }
  listenerCount(): number {
    return this.listeners.size
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('告警中心 15s 自动刷新（页面可见才轮询，隐藏暂停）', () => {
  it('间隔常量为 15000ms；可见时每 15s 触发一次，隐藏时暂停，恢复可见后继续，清理后停止并移除监听', () => {
    expect(ALERTS_POLL_INTERVAL_MS).toBe(15_000)
    vi.useFakeTimers()
    const doc = new FakeVisibilityDocument()
    const onTick = vi.fn()
    const stop = startVisibilityPolling({ intervalMs: ALERTS_POLL_INTERVAL_MS, onTick, doc })
    expect(doc.listenerCount()).toBe(1)
    vi.advanceTimersByTime(14_999)
    expect(onTick).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onTick).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(15_000)
    expect(onTick).toHaveBeenCalledTimes(2)

    doc.set('hidden')
    vi.advanceTimersByTime(60_000)
    expect(onTick).toHaveBeenCalledTimes(2)

    doc.set('visible')
    vi.advanceTimersByTime(15_000)
    expect(onTick).toHaveBeenCalledTimes(3)

    stop()
    expect(doc.listenerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(onTick).toHaveBeenCalledTimes(3)
    stop() // 幂等
    expect(doc.listenerCount()).toBe(0)
  })

  it('初始页面隐藏时不启动计时，变为可见后才开始；重复可见事件不重复创建计时器', () => {
    vi.useFakeTimers()
    const doc = new FakeVisibilityDocument()
    doc.visibilityState = 'hidden'
    const onTick = vi.fn()
    const stop = startVisibilityPolling({ intervalMs: 1_000, onTick, doc })
    vi.advanceTimersByTime(5_000)
    expect(onTick).not.toHaveBeenCalled()
    doc.set('visible')
    doc.set('visible')
    vi.advanceTimersByTime(1_000)
    expect(onTick).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(2_000)
    expect(onTick).toHaveBeenCalledTimes(3)
    stop()
  })

  it('AlertsPage 接线：接入可见性轮询、保留手动刷新、显示最后刷新时间，ack 进行中跳过自动刷新', () => {
    const page = readFileSync(new URL('../src/pages/AlertsPage.tsx', import.meta.url), 'utf8')
    expect(page).toContain('ALERTS_POLL_INTERVAL_MS')
    expect(page).toContain('startVisibilityPolling')
    expect(page).toContain('ackingRef.current === null')
    expect(page).toContain('setLastRefreshedAt(new Date().toISOString())')
    expect(page).toContain('alerts-last-refreshed')
    expect(page).toContain('最后刷新：')
    expect(page).toContain('每 15 秒自动刷新（页面隐藏时暂停）')
    expect(page).toContain('alerts-refresh-meta')
    expect(page).toContain('alertsRes.reload()')
  })
})
