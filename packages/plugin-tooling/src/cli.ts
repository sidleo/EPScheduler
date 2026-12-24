#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { formatIssues, hasErrors, PluginKitError, type ValidationIssue } from './errors.js'
import { validateManifest, checkCompatibility } from './manifest.js'
import {
  buildRelease,
  discoverPluginPackages,
  resolveGitCommit,
  verifyReleaseDir,
} from './release.js'
import { analyzeTarball } from './tarball.js'

interface ParsedArgs {
  positional: string[]
  flags: Record<string, string | boolean | string[]>
}

const VALUE_FLAGS = new Set(['engine', 'sha256', 'repo', 'out', 'release', 'commit', 'package', 'manifest', 'index'])

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const flags: Record<string, string | boolean | string[]> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const equals = token.indexOf('=')
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals)
    if (VALUE_FLAGS.has(name)) {
      const value = equals === -1 ? argv[index + 1] : token.slice(equals + 1)
      if (equals === -1) index += 1
      if (value === undefined) throw new PluginKitError(`参数 --${name} 缺少值`)
      if (name === 'package') {
        const existing = flags[name]
        flags[name] = Array.isArray(existing) ? [...existing, value] : [value]
      } else {
        flags[name] = value
      }
    } else {
      flags[name] = true
    }
  }
  return { positional, flags }
}

function stringFlag(flags: ParsedArgs['flags'], name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' ? value : undefined
}

function printResult(ok: boolean, issues: ValidationIssue[], json: boolean, payload: Record<string, unknown>): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok, ...payload, issues }, null, 2)}\n`)
    return
  }
  for (const item of issues) {
    const location = item.path ? ` (${item.path})` : ''
    process.stdout.write(`${item.level === 'error' ? 'error' : 'warning'} ${item.code}${location}: ${item.message}\n`)
  }
  if (ok) process.stdout.write('OK\n')
}

function runCheck(argv: string[]): number {
  const { positional, flags } = parseArgs(argv)
  const json = flags.json === true
  const engineVersion = stringFlag(flags, 'engine') ?? process.env.EPS_VERSION ?? '1.0.0'
  const subcommand = positional[0] === 'manifest' || positional[0] === 'tarball' || positional[0] === 'index' ? positional[0] : 'manifest'
  const rest = positional[0] === subcommand ? positional.slice(1) : positional

  if (subcommand === 'tarball') {
    const file = rest[0]
    if (!file) throw new PluginKitError('用法: eps-plugin-check tarball <file.tgz> [--sha256 <hex>] [--engine <version>]')
    const data = readFileSync(resolve(file))
    const analysis = analyzeTarball(data, { engineVersion, expectedSha256: stringFlag(flags, 'sha256') })
    printResult(analysis.ok, analysis.issues, json, {
      file: resolve(file),
      sha256: analysis.sha256,
      files: analysis.files,
      totalBytes: analysis.totalBytes,
      package: analysis.manifest
        ? { name: analysis.manifest.name, version: analysis.manifest.version, nodes: analysis.manifest.epscheduler.nodes ?? [] }
        : null,
    })
    return analysis.ok ? 0 : 1
  }

  if (subcommand === 'index') {
    const target = rest[0] ?? stringFlag(flags, 'index') ?? '.'
    const result = verifyReleaseDir(resolve(target), { engineVersion })
    printResult(result.ok, result.issues, json, {
      indexFile: result.indexFile,
      release: result.index?.release ?? null,
      commit: result.index?.commit ?? null,
      plugins: result.plugins.map((item) => ({
        name: item.name,
        version: item.version,
        tarball: item.tarball,
        sha256: item.sha256,
        manifestValid: item.manifest !== null,
      })),
    })
    return result.ok ? 0 : 1
  }

  const dir = resolve(rest[0] ?? stringFlag(flags, 'dir') ?? '.')
  const manifestFile = stringFlag(flags, 'manifest') ?? join(dir, 'package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } catch (error) {
    throw new PluginKitError(`无法读取插件清单 ${manifestFile}: ${(error as Error).message}`)
  }
  const issues = validateManifest(parsed)
  issues.push(...checkCompatibility(parsed, { engineVersion }))
  const ok = !hasErrors(issues)
  printResult(ok, issues, json, {
    manifest: manifestFile,
    engineVersion,
    name: typeof (parsed as { name?: unknown })?.name === 'string' ? (parsed as { name: string }).name : null,
    version: typeof (parsed as { version?: unknown })?.version === 'string' ? (parsed as { version: string }).version : null,
  })
  return ok ? 0 : 1
}

function runPack(argv: string[]): number {
  const { positional, flags } = parseArgs(argv)
  if (flags.help === true || flags.h === true) {
    process.stdout.write(USAGE)
    return 0
  }
  const repoDir = resolve(stringFlag(flags, 'repo') ?? positional[0] ?? '.')
  const outDir = resolve(stringFlag(flags, 'out') ?? join(repoDir, 'dist-release'))
  const release = stringFlag(flags, 'release')
  if (!release) throw new PluginKitError('缺少 --release <name>（例如 2026.12.0）')
  const engineVersion = stringFlag(flags, 'engine')
  const commit = stringFlag(flags, 'commit') ?? resolveGitCommit(repoDir) ?? undefined
  const packageFlags = flags.package
  const packageDirs =
    Array.isArray(packageFlags)
      ? packageFlags.map((dir) => resolve(repoDir, dir))
      : typeof packageFlags === 'string'
        ? [resolve(repoDir, packageFlags)]
      : discoverPluginPackages(repoDir)
  if (packageDirs.length === 0) {
    throw new PluginKitError(`未在 ${repoDir} 找到插件包（根 package.json 带 epscheduler 字段，或 packages/*、plugins/*、plugins/builtin/*、plugins/external/* 下的插件包）`)
  }
  const built = buildRelease({
    packageDirs,
    outDir,
    release,
    commit,
    repoDir,
    engineVersion,
    clean: flags.clean === true,
  })
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, indexFile: built.indexFile, release: built.index.release, commit: built.index.commit, tarballs: built.tarballs }, null, 2)}\n`)
  } else {
    for (const tarball of built.tarballs) {
      process.stdout.write(`packed ${tarball.name}@${tarball.version} -> ${tarball.filePath} (sha256 ${tarball.sha256})\n`)
    }
    process.stdout.write(`index ${built.indexFile} (release ${built.index.release}, commit ${built.index.commit})\n`)
  }
  return 0
}

const USAGE = `EPScheduler plugin tooling

  eps-plugin-check [manifest] [dir] [--engine <version>] [--json]
  eps-plugin-check tarball <file.tgz> [--sha256 <hex>] [--engine <version>] [--json]
  eps-plugin-check index <eps-plugins.json|dir> [--engine <version>] [--json]
  eps-plugin-pack [--repo <dir>] [--package <dir>]... [--out <dir>] --release <name>
                  [--commit <40-hex>] [--engine <version>] [--clean] [--json]

The host engine version defaults to $EPS_VERSION or 1.0.0.
`

export function main(argv: string[] = process.argv.slice(2), invokedAs = basename(process.argv[1] ?? '')): number {
  // Only `check`/`pack` are stripped here. Subcommands handled by runCheck
  // (`manifest`, `tarball`, `index`) must stay in positional args, otherwise
  // `eps-plugin-check index <dir>` loses its mode and falls back to manifest
  // validation of `dist/package.json`.
  const explicitCommand = argv[0] === 'check' || argv[0] === 'pack' ? argv[0] : null
  // Direct `node dist/cli.js --repo ... --release ...` invocations (without the
  // bin name) are recognized as pack mode by their pack-only flags.
  const packFlagPresent = argv.some(
    (token) =>
      ['--repo', '--out', '--release', '--package', '--clean', '--commit'].includes(token) ||
      /^--(?:repo|out|release|package|commit)=/.test(token),
  )
  const mode = invokedAs.includes('pack') || explicitCommand === 'pack' || packFlagPresent ? 'pack' : 'check'
  const rest = explicitCommand ? argv.slice(1) : argv
  if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
    process.stdout.write(USAGE)
    return 0
  }
  try {
    return mode === 'pack' ? runPack(rest) : runCheck(rest)
  } catch (error) {
    if (error instanceof PluginKitError) {
      process.stderr.write(`${error.message}\n`)
      return 1
    }
    process.stderr.write(`Unexpected error: ${(error as Error).stack ?? String(error)}\n`)
    return 1
  }
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href
if (isDirectRun) {
  process.exitCode = main()
}
