# Single-plugin example repository (@example/eps-plugin-demo)

English | [简体中文](README.zh-CN.md)

This is a minimal, directly installable EPScheduler plugin package template: one `package.json`, one ESM entry `index.js`, and one build script. It registers the `demo.echo` node (pure computation that echoes `message` and `params.name`).

## Layout

| Path | Purpose |
|---|---|
| `package.json` | Plugin manifest: `engines.epscheduler`, `epscheduler.apiVersion`, `permissions` disclosure labels, and the static `epscheduler.nodes` catalog |
| `index.js` | Default-exports the Cordis plugin `{ name, inject: ['nodes'], apply(ctx) }`; calls `ctx.nodes.register(definition)` inside `ctx.effect`, so the registration is removed automatically on unload |
| `scripts/build-release.mjs` | Invokes the `@epscheduler/plugin-tooling` CLI to package `dist-release/` (tarball + `eps-plugins.json`) |
| `scripts/verify.mjs` | Runs the node with plugin-tooling's contract test helper and verifies the release directory (digests, manifest consistency, etc.) |

## Build and verify

Build the workspace `plugin-tooling` first (in a real plugin repository just run `pnpm add -D @epscheduler/plugin-tooling` and use the `eps-plugin-pack` command):

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter @example/eps-plugin-demo build:release
pnpm --filter @example/eps-plugin-demo verify
```

Build output (ignored by `.gitignore`, not committed):

```text
dist-release/
  eps-plugins.json                    # release index: format=1, release, commit (40-char SHA), plugins[]
  example-eps-plugin-demo-0.1.0.tgz   # npm-pack-style tarball with all entries under package/
```

Equivalent CLI commands (`--clean` first removes the old `*.tgz` and `eps-plugins.json` from the output directory):

```bash
eps-plugin-pack --repo . --out dist-release --release 2026.12.0 --clean
eps-plugin-check index dist-release --engine 1.0.0
```

When publishing to a GitHub Release, upload `eps-plugins.json` together with the tarballs listed in the index as release assets (an offline bundle is a directory containing `eps-plugins.json` and the tarballs it references). The `release` name can be overridden with `EPS_RELEASE`; `commit` is read by the CLI via `git rev-parse HEAD`, or passed explicitly with `--commit`.

## Key constraints (enforced by plugin-tooling during pack/check)

- ESM entry: `type: "module"` and `exports["."]` points to `./*.js` inside the package; `@epscheduler/sdk` may only be imported with `import type`, and the runtime must not import or bundle `cordis` or host-internal modules.
- Runtime dependencies must be bundled into `dist` (or the entry file); the release manifest must not declare `dependencies`/`optionalDependencies`.
- Install-time lifecycle scripts (`preinstall`/`install`/`postinstall`/`prepare`/`prepack`, etc.) are forbidden; build manually before publishing.
- The static `epscheduler.nodes` catalog must exactly match the node code/displayName actually registered on activation; this example can self-check with `verify.mjs`.
- Tarballs only accept safe relative paths under `package/`: absolute paths, `..`, backslashes, symlinks, hard links, device files, and oversized entries (512 files, 240-byte paths, 32 MiB per file, 64 MiB total uncompressed size) are rejected.
- A node's `configSchema` top level must be `type: "object"` with `additionalProperties: false`.

## Node demo.echo

- Config: `message` (optional string, default `hello`).
- Run parameters: `params.name` (optional string, default `world`).
- Output: `{ data: { text, mode }, value: text }`, where `text = "<message>, <name>!"` and `mode` is `test` or `real`.
- Pure node: the test channel executes normally and returns real output; real runs execute it as well.

## Minimal contract test

Using `createPluginTestHost` from `@epscheduler/plugin-tooling` (already demonstrated in `scripts/verify.mjs`):

```js
import plugin from '../index.js'
import manifest from '../package.json' with { type: 'json' }
import { createPluginTestHost } from '@epscheduler/plugin-tooling'

const host = await createPluginTestHost(plugin, { manifest, engineVersion: '1.0.0' })
if (!host.ok) throw new Error(host.formatIssues())
const result = await host.runNode('demo.echo', {}, { params: { name: 'Ada' } })
await host.dispose()
```

`createPluginTestHost` checks: default export shape, whether `inject` declares `nodes`, the manifest and static catalog, whether the node code/displayName registered at runtime match, whether `configSchema` is a strict object, whether `outputs`/`outputsFromConfig` are declared, whether the `plugin` metadata matches the manifest, and whether any registrations remain after `dispose()`.
