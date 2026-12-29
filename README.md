# EPScheduler

English | [简体中文](README.zh-CN.md)

[![CI](https://github.com/sidleo/EPScheduler/actions/workflows/ci.yml/badge.svg)](https://github.com/sidleo/EPScheduler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)

**Open-source, self-hosted visual workflow scheduler for humans and agents.**

EPScheduler turns cron jobs, scripts and multi-step workflows into a visual
DAG. Design a flow on a canvas with typed nodes, test it safely, publish an
immutable revision, then run it on a schedule, from a webhook, through the
REST API, or with the agent-friendly CLI. It runs as a single Node.js 24
process backed by SQLite — no external database or message queue required.

![EPScheduler job editor](docs/assets/job-editor.png)

## Quick start

Requirements: Node.js 24+ and pnpm 11.21+.

```bash
pnpm install
pnpm build
pnpm --filter @epscheduler/server start
```

Open <http://127.0.0.1:9434>. On a fresh data directory the local development
administrator is `admin` / `admin123` and the server prints a warning. Set
`EPS_ADMIN_USERNAME` and `EPS_ADMIN_PASSWORD` before exposing the service to
any network.

`pnpm build` also builds the web console into `apps/web/dist`, which the
server serves whenever that directory exists. For development with automatic
rebuilds, run `pnpm dev:server` and `pnpm dev:web` in two terminals and open
<http://127.0.0.1:5173>; Vite proxies `/api` to the server.

## Why EPScheduler

- **Visual DAG editor with typed nodes.** Build flows on a canvas, connect
  nodes by dragging, and configure each node from a schema-driven form.
  Built-in nodes cover conditions, field mapping, HTTP requests,
  Python/JavaScript/TypeScript code, shell commands, files, row transforms and
  child jobs.
- **Safe iterations, immutable releases.** Test changes in a test channel
  before they touch production, then publish a revision. Real runs always use
  the latest published revision, published revisions can be restored to the
  draft, and job files are snapshotted with each revision.
- **Flexible scheduling and triggers.** Give a job one or more timezone-aware
  cron schedules, run it manually, trigger it through a webhook or the REST
  API, or plan batch runs by date and time slot.
- **Built for agents as well as people.** The REST API, server-sent events and
  the `eps` CLI expose the same model as the console. CLI output is
  deterministic JSON with stable error codes and actionable hints. Each
  instance publishes a downloadable Agent Skill (Node.js 24+) with a
  single-file CLI that manages named instances, calls any HTTP endpoint and
  checks for updates; signed-in users download it and manage revocable agent
  access tokens from the top-bar **Agent 接入** dialog.
- **Multi-user access control.** Four roles (`admin`, `editor`, `operator`,
  `viewer`), per-job ownership and explicit authorization lists, personal
  file scopes, and secret references that keep credentials out of exported
  YAML and logs.
- **Everything is a plugin.** Jobs, runs, nodes, assets, backfill, alerts,
  scheduling, catalog and admin are built-in plugins; external plugins add
  nodes, pages, APIs, CLI commands and settings through the same contract.
- **Small footprint.** One Node.js 24 process, a SQLite database through the
  built-in `node:sqlite` module, and static web assets. CI runs on Linux and
  Windows; there is no external database, queue or cache to operate.

Typical uses include scheduled imports and exports, report and file
generation, data clean-up, webhook-driven automation, and workflows invoked by
an agent.

## Scope and limits

- **Single process.** One server process per SQLite database. EPScheduler is
  not an active/active or distributed cluster scheduler, and runs execute on
  the server host.
- **Trusted plugins.** Plugins run with the server account's privileges.
  Manifest permissions are disclosure only, not a sandbox. Read
  [SECURITY.md](SECURITY.md) before installing third-party code.
- **Console language.** The web console is currently Simplified Chinese; the
  HTTP API, CLI help, plugin contract and documentation are available in
  English.
- **Release stage.** Version 1.0.0 is a release candidate.

## CLI and API

```bash
# after pnpm build
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 login \
  --username admin --password admin123
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 job list
```

The CLI stores named instances in `~/.eps/config.json` (mode 0600; set
`EPS_CONFIG_DIR` to use another directory) and also accepts `EPS_SERVER`,
`EPS_TOKEN`, `--server`, `--token` and `--instance`. Use `eps <command> --help`
for each command group. The HTTP API covers authentication, jobs, runs,
webhooks, batch runs, alerts, plugins, extensions and SSE events; the full
contract is [docs/api-contract.md](docs/api-contract.md).

Every instance serves a version-matched Agent Skill at
`GET /api/agent/skill/manifest` and `GET /api/agent/skill/download`. The archive
contains a generic `SKILL.md`, `references/api.md` and a single-file `eps` CLI
(`scripts/eps.mjs`, Node.js 24+, no package installation). Signed-in users open
the **Agent 接入** dialog from the top-bar icon next to the user avatar (also in
the user menu) to download the skill and create, copy once or revoke personal
agent access tokens. After creating a token, copy the one-time setup prompt to
hand the skill download URL, instance URL and token to an agent in one step.
Install the skill, create a token, then register each instance once with
`eps instance add <name> --server <url> --token-stdin` (or `--token`). Commands
select an instance with `--instance <name>`, use `eps api
<METHOD> <PATH>` for routes without a dedicated command, and run `eps skill
check-update --all` to compare the bundled CLI version with each instance.
Never write tokens into skill files, job configurations, logs or repositories.

## Documentation

- [Documentation index](docs/README.md) — reading paths for users, operators,
  plugin authors and contributors.
- [Getting started](docs/getting-started.md) — core concepts, a console tour,
  your first workflow, and test vs. real runs.
- [Deployment and configuration](docs/deployment.md) — single-process
  deployment, reverse proxy, every environment variable, backups and
  hardening.
- [Architecture](docs/architecture.md), [HTTP API contract](docs/api-contract.md)
  and [Plugin specification](docs/plugin-spec.md) — the reference contracts.
- [General node pack](plugins/general/README.md) — configuration and
  test-channel behavior for the built-in `general.*` nodes.
- [Job-scoped resources](docs/job-resources.md) and
  [Migration guide](docs/migration.md) — job files, revisions and upgrading
  from a legacy deployment.
- [Plugin authoring toolkit](packages/plugin-tooling/README.md) and
  [Examples](examples/README.md) — build and publish plugins.
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md) — development
  workflow and trust model.

## Project layout

| Path | Contents |
|---|---|
| `apps/server` | Server composition root that loads the kernel and built-in plugins |
| `apps/web` | React + Vite web console and extension host |
| `apps/cli` | `eps` CLI for jobs, runs, nodes, plugins and extensions |
| `packages/core`, `packages/sdk`, `packages/plugin-tooling` | Kernel and base services, shared public contracts, plugin authoring and validation tooling |
| `plugins/*` | Built-in plugin packages (`general`, `nodes`, `assets`, `jobs`, `runs`, `backfill`, `alerts`, `scheduler`, `catalog`, `admin`) |
| `docs` | Guides and reference contracts |
| `examples` | Plugin repository templates |
| `tests` | Independent black-box, plugin, migration and Playwright tests |

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm scan:public

# browser end-to-end (installs its own test dependencies under tests/)
cd tests && npm ci && npm run e2e
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture rules and
[tests/README.md](tests/README.md) for the test suite layout and environment
variables.

## Contributing and security

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md)
before a large change and report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
