# Contributing

English | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for helping improve EPScheduler. The project is in an early milestone;
open an issue before starting a large change so the contract can be agreed
first.

## Development setup

```bash
corepack enable
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

Node.js 24+ and pnpm 11+ are required. The default SQLite storage uses Node's
built-in `node:sqlite`, so no native database build is needed.

Browser end-to-end tests live in the standalone `tests/` package:

```bash
cd tests && npm ci && npm run e2e
```

## Architecture: everything is a plugin

Business capabilities are plugins, not code added to the kernel. Keep this boundary even when a shortcut through `core` would be faster:

- This repository contains only EPScheduler's own source and the built-in plugins directly under `plugins/<name>` (currently general, nodes, assets, jobs, runs, backfill, alerts, scheduler, catalog, admin; package names `@epscheduler/plugin-<name>`). `plugins/` has no `builtin`/`external` subdirectories. External plugins are not part of this repository: their source lives in separate repositories/directories (for example the sibling `../EPScheduler_feishu` repository), and runtime-installed copies live under `<EPS_DATA_DIR>/plugins/` (default `data/plugins/`, git-ignored). Do not reintroduce `plugins/builtin` or `plugins/external`, or commit external plugin source/install copies into version control.
- `packages/` is limited to `core`, `sdk` and `plugin-tooling`. Do not add `plugin-*` packages or feature modules there, and do not add `feature-*`/`builtin-features` business implementations back to `core`.
- `core` keeps only the minimal kernel and base services that cannot be plugins. New routes, pages, schedulers, alert/secret/trigger providers and other business capabilities belong in a plugin package. `apps/server` is only the composition root; `apps/web` is the console shell and extension host; `apps/cli/src/commands` contains CLI command groups, not plugin packages.
- Built-in versus external is a loading/distribution distinction, not a second plugin contract. Compatibility aliases for public APIs, old URLs and package names are allowed only in an explicit compatibility layer; do not reuse retired internal names in new code (`packages/plugin-*`, `plugin-kit`, `plugins/builtin`, `plugins/external`, `apps/cli/src/plugins`, `src/plugins`, `BackfillPage`, `SystemPage`).
- Before adding a feature, decide which plugin owns it, update its manifest/components/slots, and cover tests and both language docs. See `docs/architecture.md` and `docs/plugin-spec.md`.

## Ground rules

- Read `docs/architecture.md`, `docs/api-contract.md` and
  `docs/plugin-spec.md` before changing a public surface.
- Keep public repository content free of credentials, personal paths,
  customer/business data and organization-specific node names. Examples use
  neutral placeholders.
- A pull request should change one concern. Add or update tests for behavior
  changes and include the commands you ran in the description.
- Do not add install-time lifecycle scripts to plugin packages. Plugins are
  distributed as prebuilt tarballs with a checksum.
- Generated output, local data directories, `.env` files and reports are not
  committed.

## Plugin authors

The normative contract is [docs/plugin-spec.md](docs/plugin-spec.md). Start
from the template under `examples/` and run the plugin-tooling checks before
publishing a release index.

## Reporting security issues

Do not open a public issue for a vulnerability or a leaked credential. Follow
[SECURITY.md](SECURITY.md).
