/**
 * GitHub 解析/安装黑盒契约（EPS_GITHUB_API_BASE 指向本地假 GitHub 服务，不访问外网）：
 * resolve（latest / tag）→ 候选 → install（expected.commit / expected.sha256 绑定）
 * 失败路径：index 非法、index commit 与 release 不一致、无 release、私有/不存在仓库、不可达、expected 不匹配。
 * 凭据安全：EPS_GITHUB_TOKEN 只发往 api base；不得出现在日志/审计/插件记录/响应中。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ApiClient, describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { startInstance, TEST_ADMIN, type ServerInstance } from '../helpers/harness.ts'
import { buildRelease, echoNode, type BuiltRelease } from '../helpers/plugin-fixtures.ts'
import { startFakeGithub, type FakeGithub } from '../helpers/fake-github.ts'

const GITHUB_URL = 'https://github.com/fixture-org/eps-plugins'
const TOKEN = ['ghp', 'e2e' + 'github' + 'token' + '0123456789abcdef'].join('_')

const tempDirs: string[] = []
function workDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `eps-gh-${tag}-`))
  tempDirs.push(d)
  return d
}

function sha(release: BuiltRelease, pkgName: string): string {
  return String(release.index.plugins.find((p) => p.name === pkgName)!.sha256)
}

function expectGithubError(res: ApiResponse, codes: string[], label: string, statuses = [400, 404, 409, 422]) {
  expect(statuses, `${label} 非 2xx 错误状态：${describeResponse(res)}`).toContain(res.status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(codes, `${label} 错误码：${res.text}`).toContain(res.body.error.code)
}

let fake: FakeGithub
let fakeClosed = false
let server: ServerInstance
let admin: ApiClient

let relMain: BuiltRelease
let relTag2: BuiltRelease

beforeAll(async () => {
  relMain = buildRelease(
    [
      {
        name: '@fixture/eps-plugin-gh-alpha',
        version: '1.0.0',
        displayName: 'GH Alpha',
        nodes: [echoNode('fixture.gh.alpha', 'GH Alpha Echo')],
      },
      {
        name: '@fixture/eps-plugin-gh-beta',
        version: '1.0.0',
        displayName: 'GH Beta',
        nodes: [echoNode('fixture.gh.beta', 'GH Beta Echo')],
      },
    ],
    { release: 'gh.v1.0.0', dir: join(workDir('main'), 'release') },
  )
  relTag2 = buildRelease(
    [
      {
        name: '@fixture/eps-plugin-gh-gamma',
        version: '2.0.0',
        displayName: 'GH Gamma',
        nodes: [echoNode('fixture.gh.gamma', 'GH Gamma Echo')],
      },
    ],
    { release: 'gh.v2.0.0', dir: join(workDir('tag2'), 'release') },
  )

  const mainAssets = [
    { name: 'eps-plugins.json', body: readFileSync(relMain.indexFile) },
    ...relMain.plugins.map((p) => ({ name: p.tarball, body: readFileSync(p.tarballPath) })),
  ]
  const tag2Assets = [
    { name: 'eps-plugins.json', body: readFileSync(relTag2.indexFile) },
    ...relTag2.plugins.map((p) => ({ name: p.tarball, body: readFileSync(p.tarballPath) })),
  ]

  // index commit 与 release commit 不一致：release=bbb..，index=aaa..
  const badCommitRel = buildRelease(
    [{ name: '@fixture/eps-plugin-gh-badcommit', version: '1.0.0', nodes: [echoNode('fixture.gh.badcommit')] }],
    { release: 'gh.badcommit', commit: 'a'.repeat(40), dir: join(workDir('badcommit'), 'release') },
  )
  const badCommitAssets = [
    { name: 'eps-plugins.json', body: readFileSync(badCommitRel.indexFile) },
    ...badCommitRel.plugins.map((p) => ({ name: p.tarball, body: readFileSync(p.tarballPath) })),
  ]

  fake = await startFakeGithub([
    {
      owner: 'fixture-org',
      repo: 'eps-plugins',
      releases: [
        { tag: 'v2.0.0', commit: relTag2.index.commit, assets: tag2Assets },
        { tag: 'v1.0.0', commit: relMain.index.commit, assets: mainAssets },
      ],
    },
    {
      owner: 'fixture-org',
      repo: 'bad-index',
      releases: [{ tag: 'v1.0.0', commit: 'c'.repeat(40), assets: [{ name: 'eps-plugins.json', body: '{not-json' }] }],
    },
    {
      owner: 'fixture-org',
      repo: 'commit-mismatch',
      releases: [{ tag: 'v1.0.0', commit: 'b'.repeat(40), assets: badCommitAssets }],
    },
    { owner: 'fixture-org', repo: 'empty-repo', releases: [] },
  ])

  server = await startInstance({ env: { EPS_GITHUB_API_BASE: fake.baseUrl, EPS_GITHUB_TOKEN: TOKEN } })
  admin = new ApiClient(server.baseUrl)
  await admin.loginAdmin('cookie')
}, 45_000)

afterAll(async () => {
  if (server) {
    await server.stop()
    server.cleanup()
  }
  if (fake && !fakeClosed) await fake.close()
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
}, 20_000)

async function pluginNames(): Promise<string[]> {
  const res = await admin.get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.map((p: any) => p.name)
}

describe('GitHub resolve / install', () => {
  it('resolve latest 与按 tag resolve：返回 release{tag,commit,url} 与候选清单（名称/版本/摘要/tarball）', async () => {
    const latest = await admin.post('/api/plugins/resolve', { url: GITHUB_URL })
    expect(latest.status, `resolve latest：${describeResponse(latest)}`).toBe(200)
    expect(latest.body.release.tag).toBe('v2.0.0')
    expect(latest.body.release.commit).toBe(relTag2.index.commit)
    expect(latest.body.plugins.map((p: any) => p.name)).toEqual(['@fixture/eps-plugin-gh-gamma'])
    expect(latest.body.plugins[0]).toMatchObject({
      name: '@fixture/eps-plugin-gh-gamma',
      version: '2.0.0',
      sha256: sha(relTag2, '@fixture/eps-plugin-gh-gamma'),
      apiVersion: 1,
    })

    const tagged = await admin.post('/api/plugins/resolve', { url: GITHUB_URL, ref: 'v1.0.0' })
    expect(tagged.status, `resolve tag：${describeResponse(tagged)}`).toBe(200)
    expect(tagged.body.release.tag).toBe('v1.0.0')
    expect(tagged.body.release.commit).toBe(relMain.index.commit)
    expect(tagged.body.plugins.map((p: any) => p.name).sort()).toEqual([
      '@fixture/eps-plugin-gh-alpha',
      '@fixture/eps-plugin-gh-beta',
    ])
    for (const cand of tagged.body.plugins) {
      expect(cand.sha256).toBe(sha(relMain, cand.name))
    }

    // 假 GitHub 收到的 API 请求带 user-agent / accept，且带 Bearer token（同一 api base）
    const apiReqs = fake.requests.filter((r) => r.url.startsWith('/repos/fixture-org/eps-plugins'))
    expect(apiReqs.length).toBeGreaterThanOrEqual(2)
    for (const r of apiReqs) {
      expect(r.userAgent, 'GitHub API 请求应带 User-Agent').toBeTruthy()
      expect(r.accept ?? '').toContain('github')
      expect(r.authorization, 'EPS_GITHUB_TOKEN 应作为 Bearer 发送到 api base').toBe(`Bearer ${TOKEN}`)
    }
  })

  it('install 需 expected{commit,sha256} 绑定 resolve；安装后激活并注册节点，来源记录不含 token', async () => {
    const resolved = await admin.post('/api/plugins/resolve', { url: GITHUB_URL, ref: 'v1.0.0' })
    expect(resolved.status, describeResponse(resolved)).toBe(200)
    const alphaCand = resolved.body.plugins.find((p: any) => p.name === '@fixture/eps-plugin-gh-alpha')
    expect(alphaCand).toBeTruthy()

    const install = await admin.post('/api/plugins/install', {
      url: GITHUB_URL,
      ref: 'v1.0.0',
      package: '@fixture/eps-plugin-gh-alpha',
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: alphaCand.sha256 },
    })
    expect([200, 201], `install alpha：${describeResponse(install)}`).toContain(install.status)
    expect(install.body).toMatchObject({
      name: '@fixture/eps-plugin-gh-alpha',
      version: '1.0.0',
      activeVersion: '1.0.0',
      enabled: true,
      status: 'active',
      error: null,
    })
    expect(install.body.source, '应记录来源').toBeTruthy()
    expect(install.body.source.commit).toBe(relMain.index.commit)
    expect(install.body.source.sha256).toBe(alphaCand.sha256)
    expect(JSON.stringify(install.body)).not.toContain(TOKEN)
    expect(JSON.stringify(install.body.source)).not.toContain(TOKEN)

    // 只装了 alpha，beta 未装
    const names = await pluginNames()
    expect(names).toContain('@fixture/eps-plugin-gh-alpha')
    expect(names).not.toContain('@fixture/eps-plugin-gh-beta')

    const nodetypes = await admin.get('/api/nodetypes')
    const alphaNode = nodetypes.body.items.find((i: any) => i.code === 'fixture.gh.alpha')
    expect(alphaNode?.available).toBe(true)
    expect(alphaNode.plugin).toEqual({ name: '@fixture/eps-plugin-gh-alpha', version: '1.0.0' })

    // 下载 tarball 的请求走假服务
    const downloads = fake.requests.filter((r) => r.url.startsWith('/download/fixture-org/eps-plugins'))
    expect(downloads.length).toBeGreaterThanOrEqual(1)
  })

  it('expected.commit 错误 → plugin.release_mismatch；expected.sha256 错误 → plugin.digest_mismatch；不安装', async () => {
    const resolved = await admin.post('/api/plugins/resolve', { url: GITHUB_URL })
    expect(resolved.status, describeResponse(resolved)).toBe(200)
    const gamma = resolved.body.plugins[0]

    const wrongCommit = await admin.post('/api/plugins/install', {
      url: GITHUB_URL,
      package: '@fixture/eps-plugin-gh-gamma',
      confirm: true,
      expected: { commit: 'd'.repeat(40), sha256: gamma.sha256 },
    })
    expectGithubError(wrongCommit, ['plugin.release_mismatch'], 'expected.commit 不匹配')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-gh-gamma')

    const wrongSha = await admin.post('/api/plugins/install', {
      url: GITHUB_URL,
      package: '@fixture/eps-plugin-gh-gamma',
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: 'e'.repeat(64) },
    })
    expectGithubError(wrongSha, ['plugin.digest_mismatch', 'plugin.release_mismatch'], 'expected.sha256 不匹配')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-gh-gamma')

    // 正确的 expected → 安装成功
    const ok = await admin.post('/api/plugins/install', {
      url: GITHUB_URL,
      package: '@fixture/eps-plugin-gh-gamma',
      confirm: true,
      expected: { commit: resolved.body.release.commit, sha256: gamma.sha256 },
    })
    expect([200, 201], `install gamma：${describeResponse(ok)}`).toContain(ok.status)
    expect(ok.body.status).toBe('active')
    expect(await pluginNames()).toContain('@fixture/eps-plugin-gh-gamma')

    // confirm 缺失被拒
    const noConfirm = await admin.post('/api/plugins/install', {
      url: GITHUB_URL,
      package: '@fixture/eps-plugin-gh-beta',
      expected: { commit: resolved.body.release.commit, sha256: gamma.sha256 },
    })
    expect([400, 422], `缺 confirm：${describeResponse(noConfirm)}`).toContain(noConfirm.status)
  })

  it('index commit 与 release 不一致 → 4xx（plugin.release_mismatch / plugin.invalid_index）', async () => {
    const res = await admin.post('/api/plugins/resolve', { url: 'https://github.com/fixture-org/commit-mismatch' })
    expectGithubError(res, ['plugin.release_mismatch', 'plugin.invalid_index'], 'index/release commit 不一致')
  })

  it('非法 index → plugin.invalid_index；仓库存在但无 release → plugin.no_release；仓库不存在/私有 → plugin.private_repository', async () => {
    const badIndex = await admin.post('/api/plugins/resolve', { url: 'https://github.com/fixture-org/bad-index' })
    expectGithubError(badIndex, ['plugin.invalid_index'], '非法 index')

    const noRelease = await admin.post('/api/plugins/resolve', { url: 'https://github.com/fixture-org/empty-repo' })
    expectGithubError(noRelease, ['plugin.no_release'], '无 release')

    const missing = await admin.post('/api/plugins/resolve', { url: 'https://github.com/fixture-org/does-not-exist' })
    expectGithubError(missing, ['plugin.private_repository', 'plugin.unreachable'], '不存在/私有仓库')
  })

  it('凭据不泄露：插件列表、审计、服务日志均不含 EPS_GITHUB_TOKEN', async () => {
    const plugins = await admin.get('/api/plugins')
    expect(plugins.status).toBe(200)
    expect(JSON.stringify(plugins.body)).not.toContain(TOKEN)

    const added: any[] = []
    for (let page = 1; page <= 10; page++) {
      const audits = await admin.get(`/api/system/audits?page=${page}&size=100`)
      expect(audits.status).toBe(200)
      added.push(...audits.body.items)
      if (added.length >= audits.body.total || audits.body.items.length === 0) break
    }
    expect(added.length, '应有审计记录').toBeGreaterThan(0)
    const serialized = JSON.stringify(added)
    expect(serialized.includes(TOKEN), '审计记录不得包含 GitHub token').toBe(false)
    expect(serialized.includes('Bearer ' + TOKEN), '审计记录不得包含 Bearer 凭据').toBe(false)
    expect(server.logs().includes(TOKEN), '服务日志不得包含 GitHub token').toBe(false)
  })

  it('GitHub API 不可达 → 4xx plugin.unreachable（或 private_repository）', async () => {
    await fake.close()
    fakeClosed = true
    const res = await admin.post('/api/plugins/resolve', { url: GITHUB_URL })
    expectGithubError(res, ['plugin.unreachable', 'plugin.private_repository'], 'GitHub 不可达', [400, 404, 409, 422, 500, 502, 503, 504])
  })
})
