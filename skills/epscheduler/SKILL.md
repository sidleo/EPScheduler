---
name: epscheduler
description: Operate EPScheduler instances through the bundled eps CLI — manage named instances, inspect and edit jobs, validate and publish revisions, run test or real runs, read logs, handle job files, batch runs, alerts and personal code files, discover node types and plugin commands, and call any HTTP API endpoint. Use when the user asks to work with EPScheduler or provides an EPScheduler instance URL.
---

# EPScheduler

Bundled CLI version: {{VERSION}} (matches the EPScheduler server release that built this skill).

## Requirements

- Node.js 24 or newer. Check with `node --version`; if Node is missing or older, tell the human this skill needs Node 24+ before using it.
- The skill is self-contained: run its CLI with `node scripts/eps.mjs` from this skill directory. All commands print JSON; failures exit non-zero with HTTP status, error code, message and hint when available.
- Never print, echo or store access tokens in replies, files, job definitions or logs. The CLI stores tokens in `~/.eps/config.json` (0600).

## Start of every session

1. Check for updates:
   `node scripts/eps.mjs skill check-update --all`
   If `updateAvailable` is true, tell the human to download the current Agent Skill from the EPScheduler web console (top-bar `Agent 接入` entry → 下载 Agent Skill) and reload it. If an instance reports `skillNewer`, note the version mismatch.
2. List configured instances:
   `node scripts/eps.mjs instance list`
   Every command targets the `current` instance unless you pass `--instance <name>`. Use the instance the human means; do not assume a default when several are configured.
3. If the needed instance is not configured, ask the human for its base URL and an agent access token created in the EPScheduler web console (`Agent 接入` → `Agent 访问令牌`), then add it once:
   `node scripts/eps.mjs instance add <name> --server <url> --token-stdin`
   (or `--token <token>`; `--token-stdin` avoids putting the token in the command line). The CLI validates the token with `GET /api/auth/me` and stores the named instance. Tokens are never printed by `instance list`. Use `--use` to make it current, or `instance use <name>`.
   Adding an existing name fails unless `--replace` is passed; confirm with the human before replacing an instance.
   Never reuse one token across instances; each base URL + token stays a pair.
4. Read the job or node catalog before acting:
   - `node scripts/eps.mjs nodetypes` — list node types and config schemas.
   - `node scripts/eps.mjs job get <code>` — read a job draft/revision state.

## Instances and API escape hatch

- `instance add <name> --server <url> --token <token>|--token-stdin [--use] [--replace]`
- `instance list`, `instance use <name>`, `instance remove <name>`
- `api <METHOD> <PATH> [--body <json>]` — call any instance HTTP endpoint with the stored credentials (use for operations without a dedicated command). Output is the response JSON; an empty success body prints `null`.
- Global flags: `--instance <name>`, `--server <url>`, `--token <token>`. Prefer named instances over global flags; do not rely on `EPS_SERVER`/`EPS_TOKEN` when several instances are configured.

## Common CLI commands

- Jobs: `job list [--search] [--group] [--enabled]`, `job get <code>`, `job create --code <code> --name <name>`, `job validate <code> [--file <draft.json>]`, `job publish <code> [--message]`, `job enable|disable <code>`, `job run <code> --mode test|real [--params <json>|--params-file <path>]`, `job delete <code>`.
- Job resources: `job resource list|get|put|delete|migrate|export|import` (run `job resource --help` for flags); `job resource archive list|restore`.
- Runs: `run list`, `run get <code> <runSeq>`, `run log <code> <runSeq> --node <nodeKey>`, `run stop ...`, `run retry ...`.
- Catalog: `nodetypes`.
- Plugins: `plugin` (admin) and `ext` for server-contributed CLI commands; run `node scripts/eps.mjs <command> --help` for exact flags.
- Skill: `skill check-update [--all]` (reports per-instance `error` for unreachable instances).

## Operating rules

- Only perform state-changing actions (create/edit/publish/delete, enable/disable, `real` runs, batch runs, alert acks, webhook rotation) when the human asked for them.
- Prefer a narrow read first and `test` runs before `real` runs. `test` runs use the saved draft; `real` runs use the latest published clean revision and fail with 409 `revision_missing` or `revision_dirty` otherwise.
- Fix validation issues returned by `validate`, `publish` or a 422 response instead of guessing. Do not publish drafts with error-level issues.
- A 404 for a job may simply mean the configured token's user cannot see it. A route that returns 404 for everyone may belong to a disabled built-in plugin.
- `enable`/`disable` controls automatic schedules only; disabled jobs can still be run manually, by test, or by webhook.
- Deleting a job requires it to be disabled with no active run; prefer updating or disabling unless the human explicitly asked to delete.

## Full API reference

When you need a route, request/response shape or a worked example, read
[references/api.md](references/api.md). It lists every HTTP route for the matching server
version, the draft/graph/run shapes and the create → validate → publish → run workflow.
Remind the user to refresh the skill when `skill check-update` reports a newer version.
