/**
 * 本地假 GitHub API 服务（供 EPS_GITHUB_API_BASE 使用，不访问外网）：
 * 实现 core-dev 约定的端点：
 *   GET /repos/{owner}/{repo}/releases/latest
 *   GET /repos/{owner}/{repo}/releases/tags/{ref}
 *   GET /repos/{owner}/{repo}/releases
 *   GET /repos/{owner}/{repo}
 *   GET /download/{owner}/{repo}/{tag}/{assetName}（assets[].url 为 /download/... 相对路径，browser_download_url 为绝对地址）
 */
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface FakeAsset {
  name: string
  body: string | Uint8Array
}

export interface FakeRelease {
  tag: string
  /** release.target_commitish */
  commit: string
  assets: FakeAsset[]
}

export interface FakeRepo {
  owner: string
  repo: string
  releases: FakeRelease[]
  /** 模拟私有仓库：release 与 repo 端点都 404（或按 private 标志返回 403/404） */
  private?: boolean
}

export interface RecordedRequest {
  method: string
  url: string
  authorization: string | null
  userAgent: string | null
  accept: string | null
}

export interface FakeGithub {
  baseUrl: string
  requests: RecordedRequest[]
  close(): Promise<void>
}

function toBuffer(body: string | Uint8Array): Buffer {
  return typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
}

export async function startFakeGithub(repos: FakeRepo[]): Promise<FakeGithub> {
  const requests: RecordedRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = decodeURIComponent(url.pathname)
    requests.push({
      method: req.method ?? 'GET',
      url: path,
      authorization: (req.headers.authorization as string | undefined) ?? null,
      userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
      accept: (req.headers.accept as string | undefined) ?? null,
    })
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const base = `http://127.0.0.1:${(server.address() as any).port}`
    const findRepo = (owner: string, name: string) => repos.find((r) => r.owner === owner && r.repo === name)
    const releaseJson = (r: FakeRepo, rel: FakeRelease) => ({
      tag_name: rel.tag,
      name: rel.tag,
      target_commitish: rel.commit,
      draft: false,
      prerelease: false,
      assets: rel.assets.map((a, i) => {
        const buf = toBuffer(a.body)
        return {
          id: i + 1,
          name: a.name,
          size: buf.length,
          content_type: a.name.endsWith('.json') ? 'application/json' : 'application/gzip',
          url: `/download/${r.owner}/${r.repo}/${encodeURIComponent(rel.tag)}/${encodeURIComponent(a.name)}`,
          browser_download_url: `${base}/download/${r.owner}/${r.repo}/${encodeURIComponent(rel.tag)}/${encodeURIComponent(a.name)}`,
        }
      }),
    })

    let m: RegExpMatchArray | null
    if (req.method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/releases\/latest$/))) {
      const r = findRepo(m[1]!, m[2]!)
      if (!r || r.private || r.releases.length === 0) return sendJson(404, { message: 'Not Found' })
      return sendJson(200, releaseJson(r, r.releases[0]!))
    }
    if (req.method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/releases\/tags\/(.+)$/))) {
      const r = findRepo(m[1]!, m[2]!)
      if (!r || r.private) return sendJson(404, { message: 'Not Found' })
      const rel = r.releases.find((x) => x.tag === m![3])
      if (!rel) return sendJson(404, { message: 'Not Found' })
      return sendJson(200, releaseJson(r, rel))
    }
    if (req.method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)\/releases$/))) {
      const r = findRepo(m[1]!, m[2]!)
      if (!r || r.private) return sendJson(404, { message: 'Not Found' })
      return sendJson(200, r.releases.map((rel) => releaseJson(r, rel)))
    }
    if (req.method === 'GET' && (m = path.match(/^\/repos\/([^/]+)\/([^/]+)$/))) {
      const r = findRepo(m[1]!, m[2]!)
      if (!r || r.private) return sendJson(404, { message: 'Not Found' })
      return sendJson(200, { full_name: `${r.owner}/${r.repo}`, private: false })
    }
    if (req.method === 'GET' && (m = path.match(/^\/download\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/))) {
      const r = findRepo(m[1]!, m[2]!)
      if (!r || r.private) return sendJson(404, { message: 'Not Found' })
      const rel = r.releases.find((x) => x.tag === m![3])
      const asset = rel?.assets.find((a) => a.name === m![4])
      if (!asset) return sendJson(404, { message: 'Not Found' })
      res.writeHead(200, { 'content-type': asset.name.endsWith('.json') ? 'application/json' : 'application/gzip' })
      res.end(toBuffer(asset.body))
      return
    }
    sendJson(404, { message: 'Not Found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port as number
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          server.closeAllConnections?.()
        } catch {
          // ignore
        }
        server.close(() => resolve())
      }),
  }
}

/** 从 BuiltRelease 构造假 GitHub release assets（index + tarballs）。 */
export function assetsFromRelease(release: {
  dir: string
  indexFile: string
  plugins: { tarball: string; tarballPath: string }[]
}): FakeAsset[] {
  return [
    { name: 'eps-plugins.json', body: readFileSync(release.indexFile) },
    ...release.plugins.map((p) => ({ name: p.tarball, body: readFileSync(p.tarballPath) })),
  ]
}
