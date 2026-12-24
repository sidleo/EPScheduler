import type { Component, Context } from 'cordis'
import { assetsPlugin } from './assets.js'
import { ERR } from './errors.js'
import { asObject, hostRuntime, requireBuiltinOwner, type BuiltinFeatureConfig, type CodeAssetsService } from './feature-shared.js'

/** Built-in assets plugin (`@epscheduler/plugin-assets`, id assets, canDisable true): assets service + /api/assets/code. */
export const assetsFeaturePlugin: Component<BuiltinFeatureConfig> = {
  name: 'eps-assets-builtin',
  async apply(ctx: Context, config: BuiltinFeatureConfig) {
    const owner = requireBuiltinOwner('assets plugin', config)
    await ctx.plugin(assetsPlugin, { dir: config.dir ?? '' })
    const runtime = hostRuntime(ctx, owner)
    const { register } = runtime
    const assets = runtime.getService<CodeAssetsService>('assets')
    // --- per-user code assets (online editor/file manager) ------------------
    // All authenticated roles manage only their own personal scope; the legacy base root is
    // never served by these routes. Component gating stays on the assets plugin (`api:assets`).
    register('GET', '/api/assets/code', 'read', 200, (c) => {
      const q = c.query
      if (typeof q.path !== 'string') throw ERR.invalidRequest('path query parameter is required')
      return assets.forUser(c.user!.id).readCodeAsset(q.path)
    })
    register('GET', '/api/assets/code/files', 'read', 200, (c) => assets.forUser(c.user!.id).listCodeAssets())
    register('PUT', '/api/assets/code', 'read', 200, (c) => {
      const body = asObject(c.body)
      if (typeof body.path !== 'string') throw ERR.invalidRequest('path must be a string')
      if (typeof body.content !== 'string') throw ERR.invalidRequest('content must be a string')
      if (!Object.prototype.hasOwnProperty.call(body, 'expectedSha256')) {
        throw ERR.invalidRequest('expectedSha256 is required (null for a new file, or the current sha256 hex to overwrite)')
      }
      const expected = body.expectedSha256
      if (expected !== null && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))) {
        throw ERR.invalidRequest('expectedSha256 must be null or a 64-character lowercase hex SHA-256')
      }
      const result = assets.forUser(c.user!.id).writeCodeAsset(body.path, body.content, expected)
      c.audit(c.user!.username, 'asset.write', result.path, { path: result.path, sha256: result.sha256, bytes: result.bytes, created: result.created }, c.ip)
      return result
    })
    register('DELETE', '/api/assets/code', 'read', 204, (c) => {
      const q = c.query
      if (typeof q.path !== 'string') throw ERR.invalidRequest('path query parameter is required')
      const userAssets = assets.forUser(c.user!.id)
      userAssets.deleteCodeAsset(q.path)
      c.audit(c.user!.username, 'asset.delete', q.path, { path: q.path }, c.ip)
    })

  },
}
