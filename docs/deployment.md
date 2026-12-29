# Deployment and Configuration

English | [简体中文](deployment.zh-CN.md)

This guide covers running EPScheduler on a server, its environment variables,
what to back up, and the checks to complete before exposing it to a team.

## Deployment model

- **One server process per SQLite database.** SQLite WAL and a busy timeout
  are enabled and the scheduler claims due work transactionally, but sharing a
  database between multiple server processes is not a supported deployment.
  EPScheduler is not an active/active or distributed cluster scheduler.
- **Node.js 24+ and pnpm 11.21+.** The server uses Node's built-in
  `node:sqlite` module, so there is no native database build. CI covers Linux
  and Windows.
- **Static console served by the same process.** The built web console in
  `apps/web/dist` is served by the server alongside `/api`; `EPS_WEB_DIST` can
  point at another build directory.
- **TLS at a reverse proxy.** The default local HTTP mode is intended for
  development and trusted networks. Production HTTPS is terminated by a
  reverse proxy in front of the server.
- **Runs execute on the server host.** Job nodes spawn processes on the same
  host. Nodes that execute code or commands need the selected runtime
  executable available to the server account.

## Build and start

Run these commands from the repository root:

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build

export EPS_DATA_DIR=/var/lib/epscheduler
export EPS_HOST=127.0.0.1 EPS_PORT=9434
export EPS_ADMIN_USERNAME=admin
export EPS_ADMIN_PASSWORD='<set-a-strong-password-before-first-boot>'
pnpm --filter @epscheduler/server start
```

`pnpm build` builds the workspace packages and the web console into
`apps/web/dist`. The server logs `EPS listening on <url>` and shuts down
gracefully on `SIGTERM` and `SIGINT`.

On first boot with an empty data directory, the server creates the
administrator from `EPS_ADMIN_USERNAME` and `EPS_ADMIN_PASSWORD`, and prints a
warning when the default `admin` / `admin123` is used. These variables only
seed an empty user table; changing them later does not reset existing
accounts. Change the password from the account menu in the console. Check
health at `GET /api/health`.

A process supervisor of your choice can restart the server on failure. Keep
its working directory at the repository root so the built workspace packages
and `apps/web/dist` resolve.

## Reverse proxy and HTTPS

- Keep `EPS_HOST=127.0.0.1` when the reverse proxy runs on the same host, and
  forward public traffic to `EPS_PORT` (default `9434`). Set `EPS_HOST` to a
  specific interface only when the network path is trusted.
- Terminate TLS at the reverse proxy and set `EPS_COOKIE_SECURE=1` when the
  service is reached over HTTPS.
- Set `EPS_TRUST_PROXY=1` or a trusted proxy list only when a trusted reverse
  proxy sets client IP information; it is used for client IP recording and
  rate limiting.
- No separate static web server is needed: the EPScheduler server serves the
  built console from `EPS_WEB_DIST` (auto-detected `apps/web/dist`).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `EPS_DATA_DIR` | `./data` | SQLite database, plugin packages/uploads, monitoring state fallback (no core artifact store) |
| `EPS_WATCHDOG_STATE_FILE` | unset | Default watchdog provider state file for `GET /api/alerts` (default `<dataDir>/../watchdog/state.json`); acknowledgements use sibling `acks.json` unless the provider handles `ack()` |
| `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS` | `180` seconds | Alert freshness threshold (first positive finite value in the order listed; plugin config may override) |
| `EPS_ASSETS_DIR` | `<dataDir>/assets` | Asset root: per-user personal files under `users/<userId>/` plus the legacy shared root used by shared asset consumers |
| `EPS_JOB_RESOURCES_DIR` | `<dataDir>/job-resources` | Job-scoped resource root: draft trees, immutable revision snapshots and delete archives; git-ignored and must be backed up/deployed with `EPS_DATA_DIR` |
| `EPS_HOST` / `EPS_PORT` | `127.0.0.1` / `9434` | HTTP bind address and port |
| `EPS_WEB_DIST` | auto-detect `apps/web/dist` | Built web console directory |
| `EPS_SKILL_PATH` | auto-detect `dist/agent-skill/epscheduler-skill.zip` | Prebuilt Agent Skill archive served by `/api/agent/skill/*` (built by `pnpm build:skill`; use the same `EPS_VERSION` at build and runtime; a missing explicit path or mismatched archive version fails startup) |
| `EPS_SKILL_DISABLED` | unset | Set to `1` to disable the Agent Skill archive (`/api/agent/skill/*` return 503 `skill_unavailable`) |
| `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD` | `admin` / `admin123` (local only) | First-boot administrator; change in any real deployment |
| `EPS_COOKIE_SECURE` | unset | Set to `1` when served over HTTPS |
| `EPS_VERSION` | `1.0.0` | Reported host version and plugin compatibility engine |
| `EPS_TIMEZONE` | `Asia/Shanghai` | Default schedule timezone |
| `EPS_GITHUB_TOKEN` | unset | Read-only token for private GitHub plugin repositories |
| `EPS_GITHUB_API_BASE` | `https://api.github.com` | GitHub-compatible API base (tests/enterprise mirrors) |
| `EPS_SCHEDULER_DISABLED` | unset | Set to `1` to start without the scheduler loop |
| `EPS_SCHEDULER_TICK_MS` | `1000` | Scheduler polling interval |
| `EPS_PLUGIN_ACTIVATION_TIMEOUT_MS` | `10000` | Plugin fiber activation timeout |
| `EPS_TRUST_PROXY` | unset | Set to `1` (or a trusted proxy list) when behind a trusted reverse proxy so client IPs are recorded and rate-limited correctly |
| `EPS_PYTHON` | `python3` (`python` on Windows) | Default Python interpreter for the `general.code` / `general.script` nodes |
| `EPS_NODE` | the Node.js binary running the server | Default Node.js runtime for JavaScript / TypeScript code and scripts |
| `EPS_RUNTIME_ENVS` | unset | JSON map of named runtime environments for the node form, e.g. `{"python":{"生产环境":"/opt/app/venv/bin/python"},"node":{"Node 20":"/usr/local/bin/node20"}}` |
| `EPS_FEISHU_APP_ID` / `EPS_FEISHU_APP_SECRET` | unset | Feishu app credentials for the external Feishu plugin (`@epscheduler/plugin-feishu`) when installed; its source lives in a separate repository |
| `EPS_FEISHU_BASE_URL` | `https://open.feishu.cn` | Feishu/Lark Open Platform API base URL for the external Feishu plugin when installed |
| `EPS_SECRET_<KEY>` | unset | Secret value for reference `secret://<key>` (for example `EPS_SECRET_WAREHOUSE_TOKEN`) |

Node `secret` references accept `secret://name`, `secret:name` or plain
`name`. Secret values are resolved from memory or environment and are never
persisted; do not put secrets into node output, logs or exported job YAML.

The `general.code` and `general.script` nodes support Python, JavaScript and
TypeScript. Choose the language and optionally a configured runtime
environment (for example a Python virtualenv); leaving the runtime empty uses
`EPS_PYTHON` / `EPS_NODE` or the platform default. TypeScript runs through
Node 24's built-in type transformation, so `tsconfig` path aliases and JSX are
not supported. A selected runtime is a single executable name or path (not a
shell command with additional arguments).

## Data, backups and upgrades

- `EPS_DATA_DIR` (default `./data`) holds the SQLite database, installed
  plugins and uploads, and is the default parent of the file and job-resource
  roots.
- `EPS_ASSETS_DIR` (default `<EPS_DATA_DIR>/assets`) stores personal files
  under `users/<userId>/`. `EPS_JOB_RESOURCES_DIR` (default
  `<EPS_DATA_DIR>/job-resources`) stores draft trees, immutable revision
  snapshots and delete archives.
- Back up `EPS_DATA_DIR` and `EPS_JOB_RESOURCES_DIR` together. If
  `EPS_ASSETS_DIR` is set outside `EPS_DATA_DIR`, back it up too. These
  directories contain job definitions, file contents and installed plugins.
- For a consistent copy, stop the server before copying the data directory,
  or use a SQLite-aware backup method that includes the WAL files. Do not copy
  only part of the database state.
- Database migrations run automatically when the database is opened. The
  current schema version is v5. Back up before upgrading and never share one
  data directory between two server processes at the same time.
- Upgrading from a legacy deployment, including YAML import and personal-file
  migration, is covered in the [migration guide](migration.md).

## Plugins

External plugins are installed from the 插件 page or with the `eps plugin`
CLI and stored under `<EPS_DATA_DIR>/plugins/`, so they are included in the
data-directory backup. Plugin source code lives in separate repositories; the
[plugin specification](plugin-spec.md) defines package layout, release
indexes and the verified installation flow.

Hosts without GitHub egress can create an offline bundle with
`eps plugin fetch`, resolve it with `eps plugin resolve-bundle`, and install
it with `eps plugin install-bundle`. Set `EPS_GITHUB_TOKEN` only for private
GitHub plugin repositories; the token is never written to offline packages,
the database or logs.

## Security checklist

- Set a strong `EPS_ADMIN_PASSWORD` before the first boot, or change the
  default password immediately from the account menu. Never expose
  `admin` / `admin123` to a network.
- Serve the console only behind HTTPS in production and set
  `EPS_COOKIE_SECURE=1`.
- Bind to loopback behind a reverse proxy and set `EPS_TRUST_PROXY` only for
  trusted proxies.
- Restrict filesystem permissions on the data directories; backups contain
  job definitions and file contents.
- Install only trusted plugins: plugins run with the server account's
  privileges and permissions in the manifest are disclosure, not a sandbox.
  Read [SECURITY.md](../SECURITY.md) for the trust model and reporting process.
- Keep credentials in environment variables or a secret provider and use
  `secretRef` in nodes and hooks; never put them in job YAML, node output,
  logs or exported files.

## Related documents

- [Architecture: deployment assumptions](architecture.md#deployment-assumptions)
- [Security](../SECURITY.md)
- [Migration guide](migration.md)
- [Plugin specification](plugin-spec.md)
- [Job-scoped resources](job-resources.md)
- [Documentation index](README.md)
