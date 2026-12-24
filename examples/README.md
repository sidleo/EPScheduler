# examples

English | [简体中文](README.zh-CN.md)

Buildable, testable plugin repository fixtures and templates (no real credentials or business code):

| Directory | Description | Build command |
|---|---|---|
| [`demo-plugin`](./demo-plugin/README.md) | Single-plugin repository template: `@example/eps-plugin-demo@0.1.0`, one `demo.echo` node | `pnpm --filter @example/eps-plugin-demo build:release` |
| [`multi-plugin-repo`](./multi-plugin-repo/README.md) | Multi-plugin repository fixture: `packages/alpha` (`@example/eps-plugin-alpha@0.1.0`) and `packages/beta` (`@example/eps-plugin-beta@0.2.0`) | `pnpm --filter example-multi-plugin-repo build:release` |

Both build scripts generate their output through the `@epscheduler/plugin-tooling` CLI:

- `dist-release/eps-plugins.json`: `format: 1`, `release`, a 40-character `commit`, and `plugins[]` (each entry matches the `package.json` inside its tarball for name/version/engines/apiVersion/permissions/nodes).
- `dist-release/<scope-name>-<version>.tgz`: deterministic npm-pack-style tarballs; all files live under `package/`, and each tarball is self-contained with no install scripts.

`dist-release/` is ignored by each example's `.gitignore`; the repository does not commit tarballs or the generated index. When publishing to a GitHub Release, upload the index and the tarballs it lists as release assets; an offline bundle is simply a directory containing both kinds of files.

## Quick build (from the repository root)

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter @example/eps-plugin-demo build:release
pnpm --filter @example/eps-plugin-demo verify
pnpm --filter example-multi-plugin-repo build:release
node packages/plugin-tooling/dist/cli.js index examples/multi-plugin-repo/dist-release --engine 1.0.0
```

The `EPS_RELEASE` environment variable overrides the release name (default `2026.12.0`). The CLI reads `commit` via `git rev-parse HEAD`; in plain directory fixtures (not a git repository) pass it explicitly with `--commit <40-char SHA>`.
