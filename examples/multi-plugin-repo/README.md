# Multi-plugin repository example (examples/multi-plugin-repo)

English | [简体中文](README.zh-CN.md)

One repository contains two plugin packages that share a single release (the same `eps-plugins.json`, `release`, and `commit`):

- `packages/alpha` → `@example/eps-plugin-alpha@0.1.0`, registers `alpha.hello` (pure node that returns a greeting text)
- `packages/beta` → `@example/eps-plugin-beta@0.2.0`, registers `beta.bye` (pure node that returns a farewell text)

The repository root `package.json` has no `epscheduler` field; `eps-plugin-pack` automatically discovers packages declaring `epscheduler` under `plugins/*` (the canonical layout for plugin repositories) and keeps compatibility scanning of the legacy `packages/*` layout (names sorted within each directory). This example uses the legacy `packages/*` layout. You can also specify packages explicitly with repeated `--package <relative-dir>`.

## Build

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter example-multi-plugin-repo build:release
```

Equivalent CLI:

```bash
eps-plugin-pack --repo examples/multi-plugin-repo --out examples/multi-plugin-repo/dist-release --release 2026.12.0 --clean
eps-plugin-check index examples/multi-plugin-repo/dist-release --engine 1.0.0
```

Artifacts (`dist-release/` is ignored and not committed):

```text
dist-release/
  eps-plugins.json
  example-eps-plugin-alpha-0.1.0.tgz
  example-eps-plugin-beta-0.2.0.tgz
```

During installation, select exactly one package by its package name; installing the repository never implicitly installs every package.

> Note: The packages under `examples/multi-plugin-repo/packages/*` declare no dependencies and their entries are plain ESM JS; they can be packed directly by plugin-tooling without installing or building. The repository root `package.json`'s `build:release` script calls the workspace plugin-tooling CLI.
