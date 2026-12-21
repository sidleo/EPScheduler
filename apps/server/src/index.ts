#!/usr/bin/env node
import { startServer } from './app.js'

async function main(): Promise<void> {
  const server = await startServer()
  // A single, machine-readable line that scripts/tests can wait for.
  console.log(`EPS listening on ${server.url}`)

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    const force = setTimeout(() => process.exit(0), 5000)
    force.unref?.()
    void server
      .close()
      .catch((err) => {
        console.error(`[eps] error while shutting down after ${signal}: ${err instanceof Error ? err.message : String(err)}`)
      })
      .finally(() => {
        clearTimeout(force)
        process.exit(0)
      })
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('unhandledRejection', (reason) => {
    console.error('[eps] unhandled rejection:', reason instanceof Error ? reason.message : String(reason))
  })
}

main().catch((err) => {
  console.error(`[eps] failed to start: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  process.exit(1)
})
