import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ProcessRunOptions, ProcessRunResult, ProcessService } from '@epscheduler/sdk'
import { createPluginTestHost, type PluginTestHost, type PluginTestHostOptions } from '@epscheduler/plugin-tooling'
import type { NodeDefinition } from '@epscheduler/sdk'
import generalPlugin, { definitions } from '../src/index.js'

export const MANIFEST = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, any>

export async function makeHost(options: PluginTestHostOptions = {}): Promise<PluginTestHost> {
  return await createPluginTestHost(generalPlugin, { manifest: MANIFEST, engineVersion: '1.0.0', ...options })
}

/** Minimal real ProcessService (test-only) mirroring the SDK contract. */
export function createRealProcessService(): ProcessService {
  return {
    run(options: ProcessRunOptions): Promise<ProcessRunResult> {
      const startedAt = Date.now()
      return new Promise<ProcessRunResult>((resolvePromise) => {
        let settled = false
        let timedOut = false
        let aborted = false
        let stdout = ''
        let stderr = ''
        let spawnError: string | null = null
        let timer: NodeJS.Timeout | undefined
        const child = spawn(options.command, options.args ?? [], {
          cwd: options.cwd,
          env: { ...process.env, ...(options.env ?? {}) } as NodeJS.ProcessEnv,
          shell: options.shell === true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        const finish = (exitCode: number | null, signal: string | null): void => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          resolvePromise({
            exitCode,
            signal,
            stdout,
            stderr,
            timedOut,
            aborted,
            durationMs: Date.now() - startedAt,
            error: spawnError,
          })
        }
        const onAbort = (): void => {
          aborted = true
          child.kill('SIGKILL')
        }
        if (options.signal?.aborted) {
          aborted = true
          finish(null, null)
          return
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
          }, options.timeoutMs)
        }
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
          if (stdout.length > 1024 * 1024) stdout = stdout.slice(-1024 * 1024)
        })
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
          if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024)
        })
        child.on('error', (error) => {
          spawnError = error.message
          finish(null, null)
        })
        child.on('close', (code, signal) => finish(code, signal))
        if (options.stdin !== undefined) child.stdin.write(options.stdin)
        child.stdin.end()
      })
    },
  }
}

export function makeAssets(files: Record<string, string | Buffer> = {}): { root: string; resolve(relativePath: string): string; write(relativePath: string, content: string | Buffer): string } {
  const root = mkdtempSync(join(tmpdir(), 'eps-general-assets-'))
  const service = {
    root,
    resolve(relativePath: string): string {
      if (typeof relativePath !== 'string' || relativePath === '' || relativePath.startsWith('/') || relativePath.split('/').includes('..')) {
        throw new Error(`invalid asset path: ${relativePath}`)
      }
      return join(root, relativePath)
    },
    write(relativePath: string, content: string | Buffer): string {
      const target = join(root, relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
      return target
    },
  }
  for (const [relativePath, content] of Object.entries(files)) service.write(relativePath, content)
  return service
}

export function definitionOf(code: string): NodeDefinition<any, any> {
  const definition = definitions.find((item) => item.code === code)
  if (!definition) throw new Error(`definition not found: ${code}`)
  return definition
}
