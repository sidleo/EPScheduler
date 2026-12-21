import type { Component, Context } from 'cordis'
import type { EpsEventName, EventsService } from '@epscheduler/sdk'

export type EventListener = (event: EpsEventName, data: unknown) => void

export class Events implements EventsService {
  private readonly listeners = new Set<EventListener>()

  publish(event: EpsEventName, data: unknown): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event, data)
      } catch {
        /* listeners must never break the runner */
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get subscriberCount(): number {
    return this.listeners.size
  }
}

export const eventsPlugin: Component = {
  name: 'eps-events',
  apply(ctx: Context) {
    const events = new Events()
    ctx.provide('events', events)
  },
}
