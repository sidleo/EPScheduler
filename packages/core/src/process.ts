import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import type { Component, Context } from 'cordis'
import type { ProcessRunOptions, ProcessRunResult, ProcessService } from '@epscheduler/sdk'

const DEFAULT_MAX_OUTPUT = 1024 * 1024

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      /* best effort */
    }
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

/**
 * Bounded subprocess execution with process-tree termination.
 * Resolves for non-zero exits; spawn failures are reported in `error` with `exitCode: null`.
 */
export class Processes implements ProcessService {
  run(options: ProcessRunOptions): Promise<ProcessRunResult> {
    const startedAt = Date.now()
    return new Promise<ProcessRunResult>((resolvePromise) => {
      const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
      let settled = false
      let timedOut = false
      let aborted = Boolean(options.signal?.aborted)
      let spawnError: string | null = null
      let timer: NodeJS.Timeout | undefined
      let child: ChildProcess

      const finish = (exitCode: number | null, signalName: string | null) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolvePromise({
          exitCode,
          signal: signalName,
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          timedOut,
          aborted,
          durationMs: Date.now() - startedAt,
          error: spawnError,
        })
      }

      if (aborted) {
        resolvePromise({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: true,
          durationMs: 0,
          error: null,
        })
        return
      }

      const stdoutChunks: string[] = []
      const stderrChunks: string[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let stdoutTruncated = false
      let stderrTruncated = false

      const onAbort = () => {
        aborted = true
        killProcessTree(child)
      }

      try {
        child = spawn(options.command, options.args ?? [], {
          cwd: options.cwd,
          env: { ...process.env, ...(options.env ?? {}) },
          shell: options.shell === true,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (err) {
        spawnError = err instanceof Error ? err.message : String(err)
        finish(null, null)
        return
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        options.onStdout?.(text)
        if (stdoutBytes < maxOutput) {
          const remaining = maxOutput - stdoutBytes
          const buf = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
          stdoutChunks.push(buf.toString('utf8'))
          stdoutBytes += buf.length
          if (buf.length < chunk.length) stdoutTruncated = true
        } else {
          stdoutTruncated = true
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        options.onStderr?.(text)
        if (stderrBytes < maxOutput) {
          const remaining = maxOutput - stderrBytes
          const buf = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
          stderrChunks.push(buf.toString('utf8'))
          stderrBytes += buf.length
          if (buf.length < chunk.length) stderrTruncated = true
        } else {
          stderrTruncated = true
        }
      })

      child.on('error', (err) => {
        spawnError = err.message
        finish(null, null)
      })

      child.on('close', (code, signalName) => {
        const out = stdoutChunks.join('') + (stdoutTruncated ? '\n[eps: stdout truncated]\n' : '')
        const err = stderrChunks.join('') + (stderrTruncated ? '\n[eps: stderr truncated]\n' : '')
        stdoutChunks.length = 0
        stderrChunks.length = 0
        stdoutChunks.push(out)
        stderrChunks.push(err)
        finish(code === null ? null : code, signalName ?? null)
      })

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true
          killProcessTree(child)
        }, options.timeoutMs)
        timer.unref?.()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        if (options.stdin !== undefined && options.stdin !== null) child.stdin?.write(options.stdin)
        child.stdin?.end()
      } catch {
        /* child may have exited immediately */
      }
    })
  }
}

export const processPlugin: Component = {
  name: 'eps-process',
  apply(ctx: Context) {
    const processes = new Processes()
    ctx.provide('process', processes)
  },
}
