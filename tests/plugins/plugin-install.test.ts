/**
 * 插件安装黑盒契约（docs/plugin-spec.md §3/§6/§7、docs/api-contract.md「Plugins」）：
 * 本地夹具 release → 离线 bundle / install-bundle：单/多插件选择安装、confirm、摘要错误、
 * engine/apiVersion 不兼容、非法包、包内 manifest 与索引不一致、重复包名、激活失败隔离、resolve URL 校验。
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { describeResponse, errorShapeOk, type ApiResponse } from '../helpers/client.ts'
import { adminOf, useIsolatedServer } from '../helpers/suite.ts'
import {
  buildBundleTgz,
  buildRelease,
  echoNode,
  type BuiltRelease,
  type FixturePluginSpec,
} from '../helpers/plugin-fixtures.ts'

const ctx = useIsolatedServer()
const admin = () => adminOf(ctx)

const tempDirs: string[] = []
function workDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `eps-plug-${tag}-`))
  tempDirs.push(d)
  return d
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function sha(release: BuiltRelease, pkgName: string): string {
  const entry = release.index.plugins.find((p) => p.name === pkgName)
  if (!entry) throw new Error(`夹具索引缺少包 ${pkgName}`)
  return String(entry.sha256)
}

function installFromDir(release: BuiltRelease, pkgName: string, extra: Record<string, unknown> = {}) {
  return admin().post('/api/plugins/install-bundle', {
    path: release.dir,
    package: pkgName,
    confirm: true,
    expected: { commit: release.index.commit, sha256: sha(release, pkgName) },
    ...extra,
  })
}

async function pluginNames(): Promise<string[]> {
  const res = await admin().get('/api/plugins')
  expect(res.status, describeResponse(res)).toBe(200)
  expect(Array.isArray(res.body.items)).toBe(true)
  return res.body.items.map((p: any) => p.name)
}

async function nodeInfo(code: string): Promise<any | undefined> {
  const res = await admin().get('/api/nodetypes')
  expect(res.status, describeResponse(res)).toBe(200)
  return res.body.items.find((i: any) => i.code === code)
}

function expectPluginError(res: ApiResponse, allowedCodes: string[], label: string): void {
  expect([400, 404, 409, 422], `${label} 应返回 4xx：${describeResponse(res)}`).toContain(res.status)
  expect(errorShapeOk(res.body), `${label} 错误体：${res.text}`).toBe(true)
  expect(allowedCodes, `${label} 错误码：${res.text}`).toContain(res.body.error.code)
}

function checkPluginInfo(info: any, label: string) {
  for (const key of [
    'name', 'version', 'activeVersion', 'installedVersions', 'enabled', 'status', 'error',
    'displayName', 'description', 'source', 'permissions', 'nodes', 'installedAt',
  ]) {
    expect(key in info, `${label} PluginInfo 缺字段 ${key}：${JSON.stringify(info)}`).toBe(true)
  }
  expect(['active', 'disabled', 'failed']).toContain(info.status)
  expect(Array.isArray(info.installedVersions)).toBe(true)
  expect(Array.isArray(info.permissions)).toBe(true)
  expect(Array.isArray(info.nodes)).toBe(true)
  expect(info.error === null || typeof info.error === 'string').toBe(true)
  expect(Number.isNaN(Date.parse(info.installedAt))).toBe(false)
}

function multiRelease(tag: string): BuiltRelease {
  return buildRelease(
    [
      {
        name: '@fixture/eps-plugin-alpha',
        version: '1.0.0',
        displayName: 'Alpha 夹具插件',
        description: 'alpha synthetic plugin',
        permissions: ['network'],
        nodes: [echoNode('fixture.alpha.echo', 'Alpha Echo')],
      },
      {
        name: '@fixture/eps-plugin-beta',
        version: '1.0.0',
        displayName: 'Beta 夹具插件',
        description: 'beta synthetic plugin',
        nodes: [echoNode('fixture.beta.echo', 'Beta Echo')],
      },
    ],
    { release: `fixture.${tag}` },
  )
}

describe('本地夹具 release：多插件选择安装', () => {
  it('resolve-bundle 列出全部候选；install-bundle 只安装所选包，不隐式安装同仓库其他包', async () => {
    const release = multiRelease('multi')
    const resolved = await admin().post('/api/plugins/resolve-bundle', { path: release.dir })
    expect(resolved.status, `resolve-bundle：${describeResponse(resolved)}`).toBe(200)
    expect(resolved.body.release.commit).toBe(release.index.commit)
    expect(typeof resolved.body.release.tag).toBe('string')
    expect('url' in resolved.body.release).toBe(true)
    expect(Array.isArray(resolved.body.plugins)).toBe(true)
    expect(resolved.body.plugins.map((p: any) => p.name).sort()).toEqual([
      '@fixture/eps-plugin-alpha',
      '@fixture/eps-plugin-beta',
    ])
    for (const cand of resolved.body.plugins) {
      for (const key of [
        'name', 'version', 'displayName', 'description', 'engines', 'apiVersion', 'permissions', 'nodes', 'tarball', 'sha256',
      ]) {
        expect(key in cand, `PluginCandidate 缺字段 ${key}：${JSON.stringify(cand)}`).toBe(true)
      }
      expect(cand.engines.epscheduler).toBe('>=1.0.0 <2')
      expect(cand.apiVersion).toBe(1)
      expect(cand.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(cand.sha256).toBe(sha(release, cand.name))
      expect(cand.tarball.endsWith('.tgz')).toBe(true)
    }

    const installAlpha = await installFromDir(release, '@fixture/eps-plugin-alpha')
    expect([200, 201], `安装 alpha：${describeResponse(installAlpha)}`).toContain(installAlpha.status)
    const alpha = installAlpha.body
    checkPluginInfo(alpha, 'alpha')
    expect(alpha).toMatchObject({
      name: '@fixture/eps-plugin-alpha',
      version: '1.0.0',
      activeVersion: '1.0.0',
      enabled: true,
      status: 'active',
      error: null,
      displayName: 'Alpha 夹具插件',
      permissions: ['network'],
      nodes: [{ code: 'fixture.alpha.echo', displayName: 'Alpha Echo' }],
    })
    expect(alpha.installedVersions).toContain('1.0.0')
    expect(alpha.source, '安装信息应记录来源').toBeTruthy()
    expect(alpha.source.commit).toBe(release.index.commit)
    expect(alpha.source.sha256).toBe(sha(release, '@fixture/eps-plugin-alpha'))

    // 只安装 alpha：列表里没有 beta
    const names = await pluginNames()
    expect(names).toContain('@fixture/eps-plugin-alpha')
    expect(names, '不得隐式安装同仓库的 beta 包').not.toContain('@fixture/eps-plugin-beta')

    // 节点目录：alpha 节点可用且带 plugin 归属；beta 节点未注册
    const alphaNode = await nodeInfo('fixture.alpha.echo')
    expect(alphaNode, 'alpha 节点应出现在节点目录').toBeTruthy()
    expect(alphaNode.available).toBe(true)
    expect(alphaNode.sideEffects).toBe(false)
    expect(alphaNode.plugin).toEqual({ name: '@fixture/eps-plugin-alpha', version: '1.0.0' })
    const betaNode = await nodeInfo('fixture.beta.echo')
    expect(betaNode, '未安装的 beta 节点不应可用').toBeFalsy()

    // 再安装 beta（同一 release 目录）→ 两个都在
    const installBeta = await installFromDir(release, '@fixture/eps-plugin-beta')
    expect([200, 201], `安装 beta：${describeResponse(installBeta)}`).toContain(installBeta.status)
    expect((await pluginNames()).sort()).toEqual([
      '@epscheduler/plugin-admin',
      '@epscheduler/plugin-alerts',
      '@epscheduler/plugin-assets',
      '@epscheduler/plugin-backfill',
      '@epscheduler/plugin-catalog',
      '@epscheduler/plugin-general',
      '@epscheduler/plugin-jobs',
      '@epscheduler/plugin-nodes',
      '@epscheduler/plugin-plugins',
      '@epscheduler/plugin-runs',
      '@epscheduler/plugin-scheduler',
      '@epscheduler/plugin-settings',
      '@fixture/eps-plugin-alpha',
      '@fixture/eps-plugin-beta',
    ])
    const betaNode2 = await nodeInfo('fixture.beta.echo')
    expect(betaNode2?.available).toBe(true)
    expect(betaNode2.plugin).toEqual({ name: '@fixture/eps-plugin-beta', version: '1.0.0' })
  })

  it('confirm 必须为 true；缺省或 false 被拒且不落库', async () => {
    const release = buildRelease(
      [{ name: '@fixture/eps-plugin-confirm', version: '1.0.0', nodes: [echoNode('fixture.confirm.echo')] }],
      { release: 'fixture.confirm' },
    )
    const noConfirm = await admin().post('/api/plugins/install-bundle', {
      path: release.dir,
      package: '@fixture/eps-plugin-confirm',
      confirm: false,
      expected: { commit: release.index.commit, sha256: sha(release, '@fixture/eps-plugin-confirm') },
    })
    expect([400, 422], `confirm:false：${describeResponse(noConfirm)}`).toContain(noConfirm.status)
    expect(errorShapeOk(noConfirm.body), `confirm:false 错误体：${noConfirm.text}`).toBe(true)
    const missing = await admin().post('/api/plugins/install-bundle', {
      path: release.dir,
      package: '@fixture/eps-plugin-confirm',
      expected: { commit: release.index.commit, sha256: sha(release, '@fixture/eps-plugin-confirm') },
    })
    expect([400, 422], `缺 confirm：${describeResponse(missing)}`).toContain(missing.status)
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-confirm')
  })
})

describe('插件安装失败路径（错误码可区分）', () => {
  it('摘要错误：篡改 tarball / 错误 expected.sha256 / 索引摘要错误 → 拒绝且不安装', async () => {
    // a) 篡改 tarball 字节（索引 sha 仍为原值）
    const releaseA = buildRelease(
      [{ name: '@fixture/eps-plugin-tamper', version: '1.0.0', nodes: [echoNode('fixture.tamper.echo')] }],
      { release: 'fixture.tamper' },
    )
    const tgzPath = releaseA.plugins[0]!.tarballPath
    const bytes = readFileSync(tgzPath)
    bytes[bytes.length - 10] = bytes[bytes.length - 10]! ^ 0xff
    writeFileSync(tgzPath, bytes)
    const tampered = await admin().post('/api/plugins/install-bundle', {
      path: releaseA.dir,
      package: '@fixture/eps-plugin-tamper',
      confirm: true,
      expected: { commit: releaseA.index.commit, sha256: releaseA.plugins[0]!.sha256 },
    })
    expectPluginError(tampered, ['plugin.digest_mismatch'], '篡改 tarball')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-tamper')

    // b) expected.sha256 与索引不一致（resolve 后包被替换）
    const releaseB = buildRelease(
      [{ name: '@fixture/eps-plugin-wrongexp', version: '1.0.0', nodes: [echoNode('fixture.wrongexp.echo')] }],
      { release: 'fixture.wrongexp' },
    )
    const wrongExpected = await admin().post('/api/plugins/install-bundle', {
      path: releaseB.dir,
      package: '@fixture/eps-plugin-wrongexp',
      confirm: true,
      expected: { commit: releaseB.index.commit, sha256: '0'.repeat(64) },
    })
    expectPluginError(wrongExpected, ['plugin.digest_mismatch', 'plugin.release_mismatch'], 'expected.sha256 不匹配')
    // expected.commit 与索引不一致 → release_mismatch
    const wrongCommit = await admin().post('/api/plugins/install-bundle', {
      path: releaseB.dir,
      package: '@fixture/eps-plugin-wrongexp',
      confirm: true,
      expected: { commit: '1'.repeat(40), sha256: sha(releaseB, '@fixture/eps-plugin-wrongexp') },
    })
    expectPluginError(wrongCommit, ['plugin.release_mismatch'], 'expected.commit 不匹配')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-wrongexp')

    // c) 索引自身 sha256 错误
    const releaseC = buildRelease(
      [{ name: '@fixture/eps-plugin-badsha', version: '1.0.0', nodes: [echoNode('fixture.badsha.echo')] }],
      { release: 'fixture.badsha', indexOverrides: { '@fixture/eps-plugin-badsha': { sha256: 'f'.repeat(64) } } },
    )
    const badSha = await installFromDir(releaseC, '@fixture/eps-plugin-badsha')
    expectPluginError(badSha, ['plugin.digest_mismatch'], '索引 sha256 错误')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-badsha')
  })

  it('不兼容的 engine / apiVersion → plugin.incompatible，不安装', async () => {
    const release = buildRelease(
      [
        {
          name: '@fixture/eps-plugin-engine2',
          version: '1.0.0',
          engines: '>=2.0.0 <3',
          nodes: [echoNode('fixture.engine2.echo')],
        },
        {
          name: '@fixture/eps-plugin-api2',
          version: '1.0.0',
          apiVersion: 2,
          nodes: [echoNode('fixture.api2.echo')],
        },
      ],
      { release: 'fixture.incompat' },
    )
    for (const [pkg, label] of [
      ['@fixture/eps-plugin-engine2', 'engine 不兼容'],
      ['@fixture/eps-plugin-api2', 'apiVersion 不兼容'],
    ] as [string, string][]) {
      const res = await installFromDir(release, pkg)
      expectPluginError(res, ['plugin.incompatible'], label)
      expect(await pluginNames()).not.toContain(pkg)
    }
    // resolve-bundle 也执行兼容校验（任一不可用即报错或过滤；此处两个均不兼容 → 报错）
    const resolved = await admin().post('/api/plugins/resolve-bundle', { path: release.dir })
    if (resolved.status === 200) {
      expect(resolved.body.plugins, 'resolve 结果不应包含不兼容候选').toEqual([])
    } else {
      expectPluginError(resolved, ['plugin.incompatible'], 'resolve-bundle 不兼容')
    }
  })

  it('非法包：lifecycle 脚本包被拒且安装脚本从未执行；manifest 与索引不一致被拒；重复包名被拒', async () => {
    const marker = join(workDir('lifecycle'), 'postinstall-ran.marker')
    const releaseScript = buildRelease(
      [
        {
          name: '@fixture/eps-plugin-postinstall',
          version: '1.0.0',
          nodes: [echoNode('fixture.postinstall.echo')],
          packageJsonOverrides: {
            scripts: {
              postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`,
            },
          },
        },
      ],
      { release: 'fixture.lifecycle' },
    )
    const scriptRes = await installFromDir(releaseScript, '@fixture/eps-plugin-postinstall')
    expectPluginError(scriptRes, ['plugin.invalid_package'], 'lifecycle 脚本包')
    expect(existsSync(marker), '安装器绝不能执行包内 lifecycle 脚本').toBe(false)
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-postinstall')

    // 索引与包内 manifest 不一致（索引声明的 nodes 与 package.json 不同）
    const releaseMismatch = buildRelease(
      [{ name: '@fixture/eps-plugin-mismatch', version: '1.0.0', nodes: [echoNode('fixture.mismatch.echo')] }],
      {
        release: 'fixture.mismatch',
        indexOverrides: {
          '@fixture/eps-plugin-mismatch': { nodes: [{ code: 'fixture.mismatch.other', displayName: 'Other' }] },
        },
      },
    )
    const mismatchRes = await installFromDir(releaseMismatch, '@fixture/eps-plugin-mismatch')
    expectPluginError(
      mismatchRes,
      ['plugin.invalid_package', 'plugin.invalid_index', 'plugin.release_mismatch'],
      'manifest 与索引不一致',
    )
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-mismatch')

    // 索引中重复包名
    const releaseDup = buildRelease(
      [
        { name: '@fixture/eps-plugin-dupname', version: '1.0.0', nodes: [echoNode('fixture.dupname.echo')] },
        { name: '@fixture/eps-plugin-dupname', version: '1.1.0', nodes: [echoNode('fixture.dupname.echo')] },
      ],
      { release: 'fixture.dupname' },
    )
    const dupRes = await admin().post('/api/plugins/resolve-bundle', { path: releaseDup.dir })
    expectPluginError(dupRes, ['plugin.invalid_index'], '重复包名 resolve')
    const dupInstall = await installFromDir(releaseDup, '@fixture/eps-plugin-dupname')
    expectPluginError(dupInstall, ['plugin.invalid_index'], '重复包名 install')
    expect(await pluginNames()).not.toContain('@fixture/eps-plugin-dupname')
  })

  it('激活失败隔离：apply 抛错/节点冲突的插件失败，但宿主健康、既有插件与后续健康插件不受影响', async () => {
    // 确保已有 alpha 在运行（依赖前面的测试顺序；若单独运行则先装一个）
    let alphaList = (await admin().get('/api/plugins')).body.items
    let alpha = alphaList.find((p: any) => p.name === '@fixture/eps-plugin-alpha')
    if (!alpha) {
      const base = multiRelease('multi-fallback')
      const ins = await installFromDir(base, '@fixture/eps-plugin-alpha')
      expect([200, 201], describeResponse(ins)).toContain(ins.status)
    }

    // a) apply 直接抛错
    const releaseBoom = buildRelease(
      [
        {
          name: '@fixture/eps-plugin-boom',
          version: '1.0.0',
          nodes: [echoNode('fixture.boom.echo')],
          entrySource: `export default { name: '@fixture/eps-plugin-boom', inject: ['nodes'], apply() { throw new Error('fixture activation boom') } }\n`,
        },
      ],
      { release: 'fixture.boom' },
    )
    const boomRes = await installFromDir(releaseBoom, '@fixture/eps-plugin-boom')
    if ([200, 201].includes(boomRes.status)) {
      // 安装被记录为 failed（激活失败记录错误，不阻止宿主）
      checkPluginInfo(boomRes.body, 'boom')
      expect(boomRes.body.status, `激活失败应记录 failed：${boomRes.text}`).toBe('failed')
      expect(typeof boomRes.body.error).toBe('string')
      expect(boomRes.body.error.length).toBeGreaterThan(0)
    } else {
      expectPluginError(boomRes, ['plugin.activation_failed'], '激活抛错插件')
    }

    // 宿主健康 & 失败插件节点不可用
    const health = await admin().get('/api/health')
    expect(health.status, `激活失败后宿主仍应健康：${describeResponse(health)}`).toBe(200)
    expect(await nodeInfo('fixture.boom.echo'), '激活失败的插件节点不应可用').toBeFalsy()
    const listAfterBoom = (await admin().get('/api/plugins')).body.items
    const boomRecord = listAfterBoom.find((p: any) => p.name === '@fixture/eps-plugin-boom')
    if (boomRecord) {
      expect(boomRecord.status, '若记录保留，状态应为 failed 或 disabled').toMatch(/failed|disabled/)
    }

    // b) 与已激活插件节点代码冲突：安装失败但不影响既有 provider
    const releaseDupNode = buildRelease(
      [
        {
          name: '@fixture/eps-plugin-dupnode',
          version: '1.0.0',
          nodes: [echoNode('fixture.alpha.echo', 'Dup Alpha Echo')],
        },
      ],
      { release: 'fixture.dupnode' },
    )
    const dupNodeRes = await installFromDir(releaseDupNode, '@fixture/eps-plugin-dupnode')
    if ([200, 201].includes(dupNodeRes.status)) {
      checkPluginInfo(dupNodeRes.body, 'dupnode')
      expect(dupNodeRes.body.status).toBe('failed')
    } else {
      expectPluginError(dupNodeRes, ['plugin.activation_failed', 'plugin.duplicate_node'], '节点冲突插件')
    }
    const alphaNode = await nodeInfo('fixture.alpha.echo')
    expect(alphaNode, '既有 alpha 节点不应被冲突插件破坏').toBeTruthy()
    expect(alphaNode.available).toBe(true)
    expect(alphaNode.plugin, '既有 provider 归属不变').toEqual({ name: '@fixture/eps-plugin-alpha', version: '1.0.0' })

    // c) 之后安装健康插件仍成功激活
    const releaseHealthy = buildRelease(
      [{ name: '@fixture/eps-plugin-healthy', version: '1.0.0', nodes: [echoNode('fixture.healthy.echo')] }],
      { release: 'fixture.healthy' },
    )
    const healthyRes = await installFromDir(releaseHealthy, '@fixture/eps-plugin-healthy')
    expect([200, 201], `激活失败后安装健康插件：${describeResponse(healthyRes)}`).toContain(healthyRes.status)
    expect(healthyRes.body.status).toBe('active')
    const healthyNode = await nodeInfo('fixture.healthy.echo')
    expect(healthyNode?.available).toBe(true)
  })

  it('resolve 只接受 canonical GitHub URL；其他 scheme/host/端口/userinfo/IP 被拒为 plugin.unsupported_url', async () => {
    const badUrls = [
      'ftp://github.com/acme/plugin',
      'http://github.com/acme/plugin',
      'https://gitlab.com/acme/plugin',
      'https://github.com:8443/acme/plugin',
      'https://user:pass@github.com/acme/plugin',
      'https://127.0.0.1/acme/plugin',
      'file:///tmp/acme/plugin',
      'not-a-url',
    ]
    for (const url of badUrls) {
      const res = await admin().post('/api/plugins/resolve', { url })
      expectPluginError(res, ['plugin.unsupported_url'], `resolve(${url})`)
      expect(res.text, `错误响应不得回显 userinfo 凭据：${url}`).not.toContain('user:pass')
    }
  })
})

describe('离线 bundle tgz', () => {
  it('根级布局与单层目录布局的 bundle .tgz 均可安装；bundle 内摘要错误被拒', async () => {
    const spec: FixturePluginSpec = {
      name: '@fixture/eps-plugin-bundle',
      version: '1.0.0',
      displayName: 'Bundle 夹具插件',
      nodes: [echoNode('fixture.bundle.echo')],
    }
    const release = buildRelease([spec], { release: 'fixture.bundle' })
    const bundleRoot = buildBundleTgz(release, { outFile: join(workDir('bundle-root'), 'bundle.tgz') })
    const res = await admin().post('/api/plugins/install-bundle', {
      path: bundleRoot,
      package: spec.name,
      confirm: true,
      expected: { commit: release.index.commit, sha256: sha(release, spec.name) },
    })
    expect([200, 201], `bundle(.tgz 根级) 安装：${describeResponse(res)}`).toContain(res.status)
    checkPluginInfo(res.body, 'bundle')
    expect(res.body.status).toBe('active')
    expect((await nodeInfo('fixture.bundle.echo'))?.available).toBe(true)

    // 单层目录布局（wrapDir）且使用新包名
    const spec2: FixturePluginSpec = {
      name: '@fixture/eps-plugin-bundle2',
      version: '1.0.0',
      displayName: 'Bundle2 夹具插件',
      nodes: [echoNode('fixture.bundle2.echo')],
    }
    const release2 = buildRelease([spec2], { release: 'fixture.bundle2' })
    const bundleWrapped = buildBundleTgz(release2, {
      outFile: join(workDir('bundle-wrap'), 'wrapped.tgz'),
      wrapDir: 'bundle',
    })
    const res2 = await admin().post('/api/plugins/install-bundle', {
      path: bundleWrapped,
      package: spec2.name,
      confirm: true,
      expected: { commit: release2.index.commit, sha256: sha(release2, spec2.name) },
    })
    expect([200, 201], `bundle(.tgz 单层目录) 安装：${describeResponse(res2)}`).toContain(res2.status)
    expect(res2.body.status).toBe('active')

    // 篡改 bundle 内 tarball → digest mismatch
    const spec3: FixturePluginSpec = {
      name: '@fixture/eps-plugin-bundle3',
      version: '1.0.0',
      nodes: [echoNode('fixture.bundle3.echo')],
    }
    const release3 = buildRelease([spec3], { release: 'fixture.bundle3' })
    const tamperedCopy = join(workDir('bundle-tamper'), 'release')
    cpSync(release3.dir, tamperedCopy, { recursive: true })
    const tgz3 = join(tamperedCopy, release3.plugins[0]!.tarball)
    const b3 = readFileSync(tgz3)
    b3[b3.length - 12] = b3[b3.length - 12]! ^ 0xff
    writeFileSync(tgz3, b3)
    const tamperedBundle = buildBundleTgz({ ...release3, dir: tamperedCopy }, {
      outFile: join(workDir('bundle-tamper'), 'tampered.tgz'),
    })
    const bad = await admin().post('/api/plugins/install-bundle', {
      path: tamperedBundle,
      package: spec3.name,
      confirm: true,
      expected: { commit: release3.index.commit, sha256: sha(release3, spec3.name) },
    })
    expectPluginError(bad, ['plugin.digest_mismatch'], 'bundle 内 tarball 摘要错误')
    expect(await pluginNames()).not.toContain(spec3.name)
  })
})
