/**
 * `eps plugin fetch` — download a GitHub Release into a server-local offline plugin bundle
 * (directory with `eps-plugins.json`, its tarballs and a `eps-plugin-bundle.json` fetch manifest).
 *
 * This command runs on a connected machine and never talks to an EPScheduler server.
 * GitHub credentials come only from EPS_GITHUB_TOKEN and are never printed or written to disk.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { validateReleaseIndex } from '@epscheduler/core/release-index'
import type { ReleaseIndex, ReleaseIndexEntry } from '@epscheduler/sdk'

export class FetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FetchError'
  }
}

export interface FetchBundleOptions {
  url: string
  ref?: string
  out?: string
  all?: boolean
  packages?: string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  now?: Date
}

export interface FetchedPackage {
  name: string
  version: string
  tarball: string
  sha256: string
  path: string
}

export interface FetchBundleResult {
  outDir: string
  repository: { url: string; owner: string; repo: string }
  requestedRef: string | null
  release: { tag: string; commit: string; releaseName: string }
  packages: FetchedPackage[]
  indexFile: string
  manifestFile: string
}

interface HttpResult {
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}

const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const FORBIDDEN_REF_SEGMENTS = new Set(['', '.', '..'])
const SAFE_TARBALL_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.(?:tgz|tar\.gz)$/

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function sanitizeOutSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' || FORBIDDEN_REF_SEGMENTS.has(cleaned) ? 'bundle' : cleaned.slice(0, 80)
}

/** Strict canonical GitHub URL parser: https://github.com/<owner>/<repo> with optional /tree/<ref>. */
export function parseGithubUrlStrict(input: unknown): { owner: string; repo: string; ref?: string; canonical: string } {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    throw new FetchError('Repository URL must be https://github.com/<owner>/<repo>')
  }
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new FetchError('Repository URL must be https://github.com/<owner>/<repo>')
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '' || url.username !== '' || url.password !== '') {
    throw new FetchError('Only https://github.com/<owner>/<repo> URLs are supported (no credentials, ports, other hosts or schemes)')
  }
  if (url.search !== '' || url.hash !== '') throw new FetchError('Repository URL must not carry query parameters or fragments')
  const segments = url.pathname.split('/').filter((s) => s !== '')
  let owner: string
  let repo: string
  let ref: string | undefined
  if (segments.length === 2) {
    owner = segments[0]!
    repo = segments[1]!
  } else if (segments.length === 4 && segments[2] === 'tree') {
    owner = segments[0]!
    repo = segments[1]!
    try {
      ref = decodeURIComponent(segments[3]!)
    } catch {
      throw new FetchError('Invalid ref in repository URL')
    }
  } else {
    throw new FetchError('Repository URL must be https://github.com/<owner>/<repo>')
  }
  repo = repo.replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || FORBIDDEN_REF_SEGMENTS.has(owner) || FORBIDDEN_REF_SEGMENTS.has(repo)) {
    throw new FetchError('Repository URL must be https://github.com/<owner>/<repo>')
  }
  return { owner, repo, ref, canonical: `https://github.com/${owner}/${repo}` }
}

function assertSafeTarballName(name: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 200 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.includes('..') ||
    !SAFE_TARBALL_RE.test(name) ||
    name === 'eps-plugins.json' ||
    name === 'eps-plugin-bundle.json'
  ) {
    throw new FetchError(`Refusing unsafe tarball file name in release index: ${JSON.stringify(name)}`)
  }
}

interface ReleaseAsset {
  name: string
  url?: string
  browser_download_url?: string
}

interface ReleaseJson {
  tag_name?: string
  target_commitish?: string
  draft?: boolean
  assets?: ReleaseAsset[]
}

class GithubClient {
  private readonly apiBase: string
  private readonly token: string | undefined

  constructor(apiBase: string, token: string | undefined) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.token = token && token !== '' ? token : undefined
  }

  private shouldSendAuth(targetUrl: string): boolean {
    try {
      const u = new URL(targetUrl)
      const api = new URL(this.apiBase)
      if (u.origin === api.origin) return true
      return u.protocol === 'https:' && (u.hostname === 'api.github.com' || u.hostname === 'github.com' || u.hostname.endsWith('.githubusercontent.com'))
    } catch {
      return false
    }
  }

  resolveAssetUrl(asset: ReleaseAsset): { url: string; isApiAsset: boolean } {
    const raw = typeof asset.url === 'string' && asset.url !== '' ? asset.url : typeof asset.browser_download_url === 'string' ? asset.browser_download_url : ''
    if (raw === '') throw new FetchError(`Release asset "${asset.name ?? '?'}" has no download URL`)
    const url = raw.startsWith('/') ? `${this.apiBase}${raw}` : raw
    const isApiAsset = typeof asset.url === 'string' && asset.url !== '' && (url === asset.url || raw === asset.url)
    return { url, isApiAsset }
  }

  /** GET with manual redirect handling; Authorization is only attached to trusted hosts and dropped on cross-origin redirects. */
  async request(url: string, headers: Record<string, string> = {}): Promise<HttpResult> {
    let current = url
    let sendAuth = this.shouldSendAuth(current)
    for (let i = 0; i < 6; i++) {
      const h: Record<string, string> = { ...headers }
      if (sendAuth && this.token) h.authorization = `Bearer ${this.token}`
      let res: HttpResult
      try {
        res = (await fetch(current, { method: 'GET', headers: h, redirect: 'manual' })) as unknown as HttpResult
      } catch (err) {
        throw new FetchError(
          `Repository host is unreachable: ${err instanceof Error ? err.message : String(err)}. Check network access and EPS_GITHUB_API_BASE.`,
        )
      }
      const location = res.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        let next: string
        try {
          next = new URL(location, current).toString()
        } catch {
          throw new FetchError('Repository returned an invalid redirect')
        }
        if (new URL(next).origin !== new URL(current).origin) sendAuth = false
        current = next
        continue
      }
      return res
    }
    throw new FetchError('Too many redirects while fetching repository assets')
  }

  async apiGet(path: string): Promise<HttpResult> {
    return this.request(`${this.apiBase}${path}`, {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'epscheduler-cli',
    })
  }

  async apiJsonSafe<T = unknown>(path: string): Promise<{ status: number; body: T | null; remaining: string | null }> {
    const res = await this.apiGet(path)
    const remaining = res.headers.get('x-ratelimit-remaining')
    if (res.status < 200 || res.status >= 300) return { status: res.status, body: null, remaining }
    const text = await res.text()
    try {
      return { status: res.status, body: JSON.parse(text) as T, remaining }
    } catch {
      throw new FetchError('Repository host returned an invalid JSON payload')
    }
  }

  async downloadText(url: string, headers: Record<string, string>): Promise<string> {
    const res = await this.request(url, headers)
    return res.text()
  }

  async downloadBytes(url: string, headers: Record<string, string>): Promise<Buffer> {
    const res = await this.request(url, headers)
    return Buffer.from(await res.arrayBuffer())
  }
}

function classifyStatus(status: number, remaining: string | null, context: string): never {
  if (status === 403 && remaining === '0') throw new FetchError('GitHub API rate limit exceeded (set EPS_GITHUB_TOKEN for a higher limit)')
  if (status === 429) throw new FetchError('GitHub API rate limit exceeded (set EPS_GITHUB_TOKEN for a higher limit)')
  if (status === 401 || status === 403) {
    throw new FetchError('Repository is private or credentials are missing/invalid (set EPS_GITHUB_TOKEN with read access)')
  }
  if (status === 404) {
    throw new FetchError(
      context === 'repo'
        ? 'Repository is private or does not exist (set EPS_GITHUB_TOKEN with read access for private repositories)'
        : 'Repository has no published release',
    )
  }
  throw new FetchError(`Repository host returned HTTP ${status}`)
}

async function probeRepository(client: GithubClient, owner: string, repo: string): Promise<'exists' | 'private'> {
  const probe = await client.apiGet(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)
  if (probe.status === 200) return 'exists'
  if (probe.status === 401 || probe.status === 403 || probe.status === 404) return 'private'
  throw new FetchError(`Repository host returned HTTP ${probe.status}`)
}

async function readIndexFromRelease(client: GithubClient, release: ReleaseJson): Promise<{ index: ReleaseIndex; indexAssetUrl: string }> {
  const assets = Array.isArray(release.assets) ? release.assets : []
  const indexAsset = assets.find((a) => a && a.name === 'eps-plugins.json')
  if (!indexAsset) throw new FetchError('Release has no eps-plugins.json asset')
  const resolved = client.resolveAssetUrl(indexAsset)
  const text = await client.downloadText(resolved.url, { accept: resolved.isApiAsset ? 'application/octet-stream' : 'application/json', 'user-agent': 'epscheduler-cli' })
  let raw: unknown
  try {
    raw = JSON.parse(text.length > 4 * 1024 * 1024 ? '' : text)
  } catch {
    throw new FetchError('Release index is not valid JSON')
  }
  const validation = validateReleaseIndex(raw)
  if (!validation.index) {
    const err = new FetchError(`Invalid release index: ${validation.issues[0] ?? 'schema error'}`)
    ;(err as FetchError & { issues?: string[] }).issues = validation.issues
    throw err
  }
  return { index: validation.index, indexAssetUrl: resolved.url }
}

async function resolveRefCommit(client: GithubClient, ow: string, rp: string, ref: string): Promise<string | null> {
  const shaOf = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : null)
  try {
    const commit = await client.apiJsonSafe<{ sha?: unknown }>(`/repos/${ow}/${rp}/commits/${encodeURIComponent(ref)}`)
    const direct = commit.status === 200 && commit.body ? shaOf(commit.body.sha) : null
    if (direct) return direct
    const refData = await client.apiJsonSafe<{ object?: { sha?: unknown; type?: unknown } }>(`/repos/${ow}/${rp}/git/ref/tags/${encodeURIComponent(ref)}`)
    const object = refData.status === 200 && refData.body ? refData.body.object : undefined
    const objectSha = object ? shaOf(object.sha) : null
    if (!objectSha) return null
    if (object?.type === 'tag') {
      const tagData = await client.apiJsonSafe<{ object?: { sha?: unknown } }>(`/repos/${ow}/${rp}/git/tags/${objectSha}`)
      return tagData.status === 200 && tagData.body?.object ? shaOf(tagData.body.object.sha) : null
    }
    return objectSha
  } catch {
    return null
  }
}

async function fetchRelease(client: GithubClient, owner: string, repo: string, ref: string | undefined): Promise<{ release: ReleaseJson; index: ReleaseIndex }> {
  const ow = encodeURIComponent(owner)
  const rp = encodeURIComponent(repo)
  if (ref && /^[0-9a-f]{40}$/i.test(ref)) {
    // Commit refs cannot be looked up through /releases/tags; scan recent releases for a matching index commit.
    const list = await client.apiJsonSafe<ReleaseJson[]>(`/repos/${ow}/${rp}/releases?per_page=100`)
    if (list.status === 200 && Array.isArray(list.body)) {
      for (const release of list.body) {
        if (!release || release.draft) continue
        try {
          const { index } = await readIndexFromRelease(client, release)
          if (index.commit === ref.toLowerCase()) return { release, index }
        } catch {
          /* skip releases without a valid index */
        }
      }
      if (list.body.length > 0) throw new FetchError(`No release found for commit ${ref}`)
    }
    if (list.status === 404) {
      if ((await probeRepository(client, owner, repo)) === 'private') {
        throw new FetchError('Repository is private or does not exist (set EPS_GITHUB_TOKEN with read access for private repositories)')
      }
      throw new FetchError('Repository has no published release')
    }
    if (list.status !== 200) classifyStatus(list.status, list.remaining, 'repo')
  }
  const path = ref ? `/repos/${ow}/${rp}/releases/tags/${encodeURIComponent(ref)}` : `/repos/${ow}/${rp}/releases/latest`
  const res = await client.apiJsonSafe<ReleaseJson>(path)
  if (res.status !== 200 || !res.body) {
    if (res.status === 404) {
      const exists = await probeRepository(client, owner, repo)
      if (exists === 'exists') {
        throw new FetchError(`Repository "${owner}/${repo}" has no published release${ref ? ` for ref "${ref}"` : ''}`)
      }
      throw new FetchError('Repository is private or does not exist (set EPS_GITHUB_TOKEN with read access for private repositories)')
    }
    classifyStatus(res.status, res.remaining, 'release')
  }
  const release = res.body
  const { index } = await readIndexFromRelease(client, release)
  const targetCommitish = typeof release.target_commitish === 'string' ? release.target_commitish.toLowerCase() : ''
  // Resolve the release tag to a real git commit (commits API, then git refs for annotated tags);
  // only if the API cannot resolve it may a full commit SHA in target_commitish stand in.
  const tagName = typeof release.tag_name === 'string' && release.tag_name !== '' ? release.tag_name : ref ?? ''
  let resolvedCommit: string | null = null
  if (tagName) resolvedCommit = await resolveRefCommit(client, ow, rp, tagName)
  if (!resolvedCommit && /^[0-9a-f]{40}$/.test(targetCommitish)) resolvedCommit = targetCommitish
  if (!resolvedCommit) {
    throw new FetchError(`Could not resolve release tag "${tagName}" to a git commit to verify the release index (commit ${index.commit})`)
  }
  if (resolvedCommit !== index.commit) {
    throw new FetchError(`Release tag "${tagName}" resolves to commit ${resolvedCommit}, which does not match the commit ${index.commit} declared in the release index`)
  }
  return { release, index }
}

export async function fetchPluginBundle(options: FetchBundleOptions): Promise<FetchBundleResult> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const parsed = parseGithubUrlStrict(options.url)
  const explicitRef = typeof options.ref === 'string' && options.ref.trim() !== '' ? options.ref.trim() : undefined
  const ref = explicitRef ?? parsed.ref
  const selectedNames = [...new Set((options.packages ?? []).map((p) => String(p).trim()).filter((p) => p !== ''))]
  if (options.all && selectedNames.length > 0) throw new FetchError('Use only one of --all or --package.')

  const apiBase = env.EPS_GITHUB_API_BASE && env.EPS_GITHUB_API_BASE !== '' ? env.EPS_GITHUB_API_BASE : 'https://api.github.com'
  const client = new GithubClient(apiBase, env.EPS_GITHUB_TOKEN)
  const { release, index } = await fetchRelease(client, parsed.owner, parsed.repo, ref)

  const assets = new Map<string, ReleaseAsset>()
  for (const asset of Array.isArray(release.assets) ? release.assets : []) {
    if (asset && typeof asset.name === 'string') assets.set(asset.name, asset)
  }
  for (const entry of index.plugins) assertSafeTarballName(entry.tarball)

  let selected: ReleaseIndexEntry[]
  if (selectedNames.length > 0) {
    const missing = selectedNames.filter((name) => !index.plugins.some((p) => p.name === name))
    if (missing.length > 0) {
      throw new FetchError(`Package(s) not found in release index: ${missing.join(', ')} (available: ${index.plugins.map((p) => p.name).join(', ')})`)
    }
    selected = index.plugins.filter((p) => selectedNames.includes(p.name))
  } else {
    selected = [...index.plugins]
  }
  for (const entry of selected) {
    if (!assets.has(entry.tarball)) throw new FetchError(`Tarball "${entry.tarball}" is not attached to the release`)
  }

  const tag = typeof release.tag_name === 'string' && release.tag_name !== '' ? release.tag_name : ref ?? ''
  const releaseName = index.release
  const outDir = resolve(cwd, options.out && options.out !== '' ? options.out : `eps-plugin-bundle-${parsed.repo}-${sanitizeOutSegment(tag || 'latest')}`)

  if (existsSync(outDir) && !statSync(outDir).isDirectory()) {
    throw new FetchError(`Output path exists and is not a directory: ${outDir}`)
  }
  mkdirSync(dirname(outDir), { recursive: true })
  const staging = mkdtempSync(join(dirname(outDir), '.eps-plugin-fetch-'))
  try {
    const fetched: FetchedPackage[] = []
    for (const entry of selected) {
      const asset = assets.get(entry.tarball)!
      const resolved = client.resolveAssetUrl(asset)
      const bytes = await client.downloadBytes(resolved.url, {
        accept: resolved.isApiAsset ? 'application/octet-stream' : '*/*',
        'user-agent': 'epscheduler-cli',
      })
      if (bytes.length > MAX_TARBALL_BYTES) {
        throw new FetchError(`Tarball "${entry.tarball}" exceeds the ${MAX_TARBALL_BYTES} byte download limit`)
      }
      const actual = sha256Hex(bytes)
      if (actual !== entry.sha256) {
        throw new FetchError(`Tarball SHA-256 mismatch for "${entry.name}@${entry.version}": expected ${entry.sha256}, got ${actual}`)
      }
      writeFileSync(join(staging, entry.tarball), bytes, { mode: 0o644 })
      fetched.push({
        name: entry.name,
        version: entry.version,
        tarball: entry.tarball,
        sha256: entry.sha256,
        path: join(outDir, entry.tarball),
      })
    }

    // Only advertise packages that are actually present in this bundle.
    const bundleIndex: ReleaseIndex = {
      format: 1,
      release: index.release,
      commit: index.commit,
      plugins: index.plugins.filter((p) => selected.some((s) => s.name === p.name)),
    }
    writeFileSync(join(staging, 'eps-plugins.json'), `${JSON.stringify(bundleIndex, null, 2)}\n`, { mode: 0o644 })
    const manifest = {
      format: 1,
      generator: 'eps plugin fetch',
      fetchedAt: (options.now ?? new Date()).toISOString(),
      repository: { url: parsed.canonical, owner: parsed.owner, repo: parsed.repo },
      requestedRef: explicitRef ?? null,
      release: { tag, commit: index.commit, name: releaseName },
      packages: fetched.map((p) => ({ name: p.name, version: p.version, tarball: p.tarball, sha256: p.sha256 })),
    }
    writeFileSync(join(staging, 'eps-plugin-bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })

    // Move everything into the final directory only after every file passed verification.
    mkdirSync(outDir, { recursive: true })
    for (const file of ['eps-plugins.json', 'eps-plugin-bundle.json', ...selected.map((s) => s.tarball)]) {
      const target = join(outDir, file)
      if (existsSync(target)) rmSync(target, { force: true })
      renameSync(join(staging, file), target)
    }
    return {
      outDir,
      repository: { url: parsed.canonical, owner: parsed.owner, repo: parsed.repo },
      requestedRef: explicitRef ?? null,
      release: { tag, commit: index.commit, releaseName },
      packages: fetched,
      indexFile: join(outDir, 'eps-plugins.json'),
      manifestFile: join(outDir, 'eps-plugin-bundle.json'),
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** Verify a fetched bundle directory is self-consistent (used by CLI tests / self-check). */
export function verifyFetchedBundle(dir: string): { ok: boolean; issues: string[]; index: ReleaseIndex | null } {
  const issues: string[] = []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(dir, 'eps-plugins.json'), 'utf8'))
  } catch (err) {
    return { ok: false, issues: [`cannot read eps-plugins.json: ${err instanceof Error ? err.message : String(err)}`], index: null }
  }
  const validation = validateReleaseIndex(raw)
  if (!validation.index) return { ok: false, issues: validation.issues, index: null }
  for (const entry of validation.index.plugins) {
    try {
      assertSafeTarballName(entry.tarball)
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err))
      continue
    }
    const file = join(dir, entry.tarball)
    if (!existsSync(file)) {
      issues.push(`missing tarball ${entry.tarball}`)
      continue
    }
    const hash = sha256Hex(readFileSync(file))
    if (hash !== entry.sha256) issues.push(`digest mismatch for ${entry.tarball}`)
  }
  return { ok: issues.length === 0, issues, index: validation.index }
}
