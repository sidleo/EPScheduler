/**
 * 本地插件夹具构建器：完全独立于 packages/plugin-tooling（不 import 产品实现），
 * 在临时目录生成符合 docs/plugin-spec.md 的 ESM 插件包、npm 风格 tarball（package/ 前缀）、
 * eps-plugins.json 发布索引与离线 bundle tgz。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface FixtureNode {
  code: string
  displayName: string
  sideEffects?: boolean
  category?: string
  description?: string
  configSchema?: Record<string, unknown>
  outputs?: string[]
  /** execute(input, ctx) 的函数体 JS 源码；缺省返回 { ok: true }。 */
  executeBody?: string
  /** 覆盖整个 execute 函数源码（含 async execute(...) {...}）；优先于 executeBody。 */
  executeSource?: string
}

export interface FixturePluginSpec {
  name: string
  version: string
  displayName?: string
  description?: string
  engines?: string
  apiVersion?: number
  permissions?: string[]
  nodes?: FixtureNode[]
  /** 覆盖 dist/index.js 整个模块源码（用于激活失败等场景）。 */
  entrySource?: string
  /** 合并进 package.json（用于 lifecycle scripts、缺失引擎等非法包场景）。 */
  packageJsonOverrides?: Record<string, unknown>
  /** 写入额外文件（相对 package 目录）。 */
  extraFiles?: Record<string, string>
}

export interface BuiltPlugin {
  spec: FixturePluginSpec
  tarball: string
  tarballPath: string
  sha256: string
  indexEntry: Record<string, unknown>
}

export interface ReleaseOptions {
  dir?: string
  release?: string
  commit?: string
  /** 每个插件的索引条目覆盖（用于制造索引/清单不一致）。 */
  indexOverrides?: Record<string, Record<string, unknown>>
  /** 从索引中省略的插件包名。 */
  omitFromIndex?: string[]
}

export interface BuiltRelease {
  dir: string
  indexFile: string
  index: {
    format: number
    release: string
    commit: string
    plugins: Record<string, unknown>[]
  }
  plugins: BuiltPlugin[]
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function tarballNameFor(name: string, version: string): string {
  return `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** 用系统 tar 把 staging/<dirName> 打包为 tgz（保留顶层目录）。 */
function tarGz(tgzPath: string, cwd: string, entry: string): void {
  const args = ['-czf', tgzPath, '-C', cwd, entry]
  execFileSync('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] })
}

function buildEntrySource(spec: FixturePluginSpec): string {
  if (spec.entrySource !== undefined) return spec.entrySource
  const nodes = spec.nodes ?? []
  const nodeSources = nodes.map((n) => {
    const executeSource =
      n.executeSource ??
      `async execute(input, ctx) {\n      ${n.executeBody ?? 'return { ok: true, value: input?.config?.value ?? null }'}\n    }`
    return `  {
    code: ${JSON.stringify(n.code)},
    category: ${JSON.stringify(n.category ?? 'fixture')},
    displayName: ${JSON.stringify(n.displayName)},
    description: ${JSON.stringify(n.description ?? 'synthetic fixture node')},
    version: ${JSON.stringify(spec.version)},
    configSchema: ${JSON.stringify(n.configSchema ?? { type: 'object', properties: {}, additionalProperties: true })},
    outputs: ${JSON.stringify(n.outputs ?? ['value', 'data'])},
    sideEffects: ${n.sideEffects === true},
    ${executeSource}
  }`
  })
  return [
    `const definitions = [`,
    nodeSources.join(',\n'),
    `]`,
    `export default {`,
    `  name: ${JSON.stringify(spec.name)},`,
    `  inject: ['nodes'],`,
    `  apply(ctx) {`,
    `    for (const def of definitions) {`,
    `      ctx.effect(() => ctx.nodes.register(def))`,
    `    }`,
    `  },`,
    `}`,
    '',
  ].join('\n')
}

export function buildPackageJson(spec: FixturePluginSpec): Record<string, unknown> {
  const pkg: Record<string, unknown> = {
    name: spec.name,
    version: spec.version,
    type: 'module',
    exports: { '.': './dist/index.js' },
    engines: { epscheduler: spec.engines ?? '>=1.0.0 <2' },
    epscheduler: {
      apiVersion: spec.apiVersion ?? 1,
      displayName: spec.displayName ?? spec.name,
      description: spec.description ?? 'synthetic fixture plugin',
      permissions: spec.permissions ?? [],
      nodes: (spec.nodes ?? []).map((n) => ({ code: n.code, displayName: n.displayName })),
    },
  }
  return { ...pkg, ...(spec.packageJsonOverrides ?? {}) }
}

/** 生成 release 目录（索引 + 各插件 tarball）。 */
export function buildRelease(specs: FixturePluginSpec[], options: ReleaseOptions = {}): BuiltRelease {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'eps-release-'))
  mkdirSync(dir, { recursive: true })
  const commit = options.commit ?? createHash('sha1').update(`release:${dir}:${specs.map((s) => s.name).join(',')}`).digest('hex')
  const releaseName = options.release ?? 'fixture.1'

  const built: BuiltPlugin[] = []
  for (const spec of specs) {
    const staging = mkdtempSync(join(tmpdir(), 'eps-stage-'))
    try {
      const pkgDir = join(staging, 'package')
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(buildPackageJson(spec), null, 2))
      writeFileSync(join(pkgDir, 'dist/index.js'), buildEntrySource(spec))
      for (const [rel, content] of Object.entries(spec.extraFiles ?? {})) {
        const abs = join(pkgDir, rel)
        mkdirSync(join(abs, '..'), { recursive: true })
        writeFileSync(abs, content)
      }
      const tarball = tarballNameFor(spec.name, spec.version)
      const tarballPath = join(dir, tarball)
      tarGz(tarballPath, staging, 'package')
      const sha256 = sha256Hex(readFileSync(tarballPath))
      const indexEntry: Record<string, unknown> = {
        name: spec.name,
        version: spec.version,
        displayName: spec.displayName ?? spec.name,
        description: spec.description ?? 'synthetic fixture plugin',
        tarball,
        sha256,
        engines: { epscheduler: spec.engines ?? '>=1.0.0 <2' },
        apiVersion: spec.apiVersion ?? 1,
        permissions: spec.permissions ?? [],
        nodes: (spec.nodes ?? []).map((n) => ({ code: n.code, displayName: n.displayName })),
      }
      built.push({ spec, tarball, tarballPath, sha256, indexEntry })
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }

  const overrides = options.indexOverrides ?? {}
  const omitted = new Set(options.omitFromIndex ?? [])
  const plugins = built
    .filter((b) => !omitted.has(b.spec.name))
    .map((b) => ({ ...b.indexEntry, ...(overrides[b.spec.name] ?? {}) }))

  const index = { format: 1, release: releaseName, commit, plugins }
  const indexFile = join(dir, 'eps-plugins.json')
  writeFileSync(indexFile, JSON.stringify(index, null, 2))
  return { dir, indexFile, index, plugins: built }
}

/** 把 release 目录打成离线 bundle tgz（根级文件或单层目录两种布局）。 */
export function buildBundleTgz(release: BuiltRelease, options: { outFile?: string; wrapDir?: string } = {}): string {
  const outFile = options.outFile ?? join(mkdtempSync(join(tmpdir(), 'eps-bundle-')), 'fixture-bundle.tgz')
  if (options.wrapDir) {
    const staging = mkdtempSync(join(tmpdir(), 'eps-bundle-stage-'))
    try {
      const inner = join(staging, options.wrapDir)
      mkdirSync(inner, { recursive: true })
      for (const f of readdirSync(release.dir)) {
        const raw = readFileSync(join(release.dir, f))
        writeFileSync(join(inner, f), raw)
      }
      tarGz(outFile, staging, options.wrapDir)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  } else {
    const files = readdirSync(release.dir).filter((f) => !f.startsWith('.'))
    execFileSync('tar', ['-czf', outFile, '-C', release.dir, ...files], { stdio: ['ignore', 'ignore', 'pipe'] })
  }
  return outFile
}

/** 常用夹具节点：echo（纯节点，回显 message/value）。 */
export function echoNode(code: string, displayName = 'Echo'): FixtureNode {
  return {
    code,
    displayName,
    sideEffects: false,
    executeBody: `return { value: input?.config?.message ?? 'pong', data: { echoed: true } }`,
  }
}

/** 常用夹具节点：slow（纯节点，可协作取消；用于运行中保护测试）。 */
export function slowNode(code: string, displayName = 'Slow'): FixtureNode {
  return {
    code,
    displayName,
    sideEffects: false,
    executeSource: `async execute(input, ctx) {
    const ms = Number(input?.config?.ms ?? 15000)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms)
      const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')) }
      if (ctx.signal.aborted) onAbort()
      else ctx.signal.addEventListener('abort', onAbort, { once: true })
    })
    return { value: 'slept', data: { ms } }
  }`,
  }
}

export { readFileSync }
