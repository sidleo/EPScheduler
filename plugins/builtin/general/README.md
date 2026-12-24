# @epscheduler/plugin-general

English | [简体中文](README.zh-CN.md)

General-purpose node pack for EPScheduler (a Cordis plugin). It injects the `nodes` service and registers 13 nodes in `apply(ctx)` via `ctx.effect(() => ctx.nodes.register(definition))`; unloading the plugin fiber removes them all. It does not import the `cordis` runtime, and `@epscheduler/sdk` is referenced for types only.

- Package: `@epscheduler/plugin-general`, version `1.2.2`
- Manifest: `engines.epscheduler: ">=1.0.0 <2"`, `epscheduler.apiVersion: 1`, `permissions: ["subprocess","network"]` (install disclosure labels only, not a sandbox)
- Static node catalog (identical to the runtime registrations):

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `general.noop` | 空操作 (No-op) | false | dynamic (`outputsFromConfig`) |
| `general.condition` | 条件判断 (Condition) | false | `_branch`, `_value` |
| `general.glue` | 字段映射 (Field mapping) | false | dynamic (`outputsFromConfig`) |
| `general.http_request` | HTTP 请求 (HTTP request) | true | `status`, `body`, `json`, `url`, `elapsed_ms`, `request_id`, `log_id` |
| `general.code` | 代码 (Code) | true | `rows_affected`, `_result` (+ `output_keys` declaration) |
| `general.script` | 脚本 (Script) | true | `returncode`, `stdout`, `stderr`, `json` |
| `general.command` | 命令 (Command) | true | `returncode`, `stdout`, `stderr`, `success`, `elapsed_ms` (plus `json` when `parse_stdout_json` is enabled) |
| `general.file_list` | 列出文件 (List files) | false | `files`, `count` |
| `general.file_read` | 读取文件 (Read file) | false | dynamic (`content`/`json`/`rows`, `columns`, `rowcount`, `size`, `path`) |
| `general.file_write` | 写入文件 (Write file) | true | `path`, `bytes_written`, `format`, `appended` |
| `general.rows_transform` | 表格行变换 (Transform rows) | false | `rows`, `columns`, `rowcount` |
| `general.job_call` | 调用作业 (Call job) | true | `job_code`, `run_seq`, `status`, `outputs` |
| `general.foreach` | 遍历调用作业 (For each job) | true | `job_code`, `count`, `results` |

Every node definition carries `plugin: { name: "@epscheduler/plugin-general", version: "1.2.2" }` for revision provider pins; every `configSchema` is a top-level `type: "object"` with `additionalProperties: false`. The 13 node schemas expose 99 runtime `x-help` entries (97 definition sites; the shared language/runtime hints are counted once per field).

## Languages and runtime environments

`general.code` (Code) and `general.script` (Script) both let the node configuration choose a language and a runtime environment:

- `language`: `python` (default), `javascript`, `typescript`. When omitted, legacy configs are treated as `python`. The schema carries `x-enum-labels` (`{python:'Python',javascript:'JavaScript',typescript:'TypeScript'}`) for UI display.
- `runtime`: string, default empty, schema carries `x-widget: 'runtime-environment'`. When left empty, the language's default runtime is used; an administrator-configured runtime (such as a Python virtualenv or a specific Node.js) can be selected.
  - Python: `config.runtime || EPS_PYTHON || (win32 ? 'python' : 'python3')`
  - JavaScript/TypeScript: `config.runtime || EPS_NODE || process.execPath`
  - A custom runtime must be a **single executable (command name or full path, no extra arguments)** (for example `"python3 -u"` is treated as one executable name and fails with spawn ENOENT); if it cannot be started you get a "runtime failed to start" error.
- File extensions must match `language`:

| language | allowed extensions for code `module_path` / script `path` | how it runs |
|---|---|---|
| `python` | `.py` | Python interpreter: entry function `fn(params)` / `python -u <script> ...args` |
| `javascript` | `.js`, `.mjs`, `.cjs` | Node.js ESM: dynamic `import` of the module entry / `<Node.js> <script> ...args` |
| `typescript` | `.ts`, `.mts`, `.cts` | Run directly with Node.js >= 24 `--experimental-transform-types` (supports type transforms such as enum/namespace); `.cts` is CommonJS per Node rules — use `.ts`/`.mts` for ESM syntax |

Limitations and conventions:

- TypeScript uses Node.js 24 type transformation: no `tsconfig` path aliases and no JSX; modules/scripts must be ESM/modules that Node.js can import and run directly (JS must be loadable by Node.js as well). `.cts`/`.cjs` are treated as CommonJS per Node.js rules (ESM `export` is a syntax error); use `.ts`/`.mts`/`.mjs`/`.js` for ESM.
- To add a future language: extend the `language` enum (and each language's `x-enum-labels`), extend the extension table, and add the language's command and syntax-check branches; JavaScript/TypeScript share the Node.js runtime. Do not put language-specific execution into `general.command` (it remains generic command execution).
- The legacy `python` field of `general.script` has been removed from the node schema (writing the old field in new configs fails validation because of `additionalProperties: false`); mapping old YAML `python → runtime` is the responsibility of the core import layer.

## Test-channel semantics

- Pure nodes (`noop` / `condition` / `glue` / `rows_transform` / `file_list` / `file_read`): the test channel executes normally and returns real results.
- Side-effecting nodes (`http_request` / `code` / `script` / `command` / `file_write` / `job_call` / `foreach`): when `mode === "test"` the runner does not call `execute`; it calls `dryRun(config, ctx)` instead, and `dryRun` returning `ok: false` fails the node. The per-node test-channel behavior is:
  - `general.http_request.test_method` defaults to `SKIP` (return a preview only, no request); `GET`/`HEAD` makes a **real probe** to the URL in the test channel; other values fail validation.
  - `general.code.test_mode` defaults to `skip` (preview only, does not run user code); `execute` explicitly runs the entry function in the test channel; `check` only imports the module and confirms the entry is callable without calling it (note: `import` executes module top-level code and may have side effects — it is **not a pure syntax check**).
  - `general.script.test_mode` defaults to `syntax_check` (only checks the selected language's syntax, without executing the script); `skip` only returns a preview; `run` really runs the selected language's script in the test channel, returning `ok: false` when `returncode != 0`.
  - `general.command.test_mode` defaults to `skip` (preview only); `run` really executes in the test channel, returning `ok: false` when `success: false`.
  - `general.file_write` returns a preview in the test channel without reading or writing files; configuration, format, columns, delimiter and content are validated by the same `prepareWrite` path as real execution.
  - `general.job_call.test_mode` and `general.foreach.test_mode` default to `skip` (validate and preview, no child run); `run` calls the child job in test mode.

## Node configuration (legacy-compatible fields)

Every field supports `${...}` templates (except variable-path fields such as `selector`/`key`); the runner interpolates them before invoking the node.

### general.noop

Fields: `message` (string), `sleep_seconds` (number ≥ 0, default 0), `output` (any JSON).

- First logs `message` (when non-empty), then waits `sleep_seconds` seconds (cancellable).
- When `output` is a non-empty JSON object, the node output is that object and the produced keys are taken dynamically from its keys; otherwise the output is `{ value: output }` (when omitted, `value` is `message`; an empty message yields `null`).
- Example: `{ "message": "hi", "sleep_seconds": 1, "output": { "a": 1 } }` → output `{ "a": 1 }`; downstream references are `${n.a}` or `${n.data.a}`.

### general.condition

Supports two legacy config shapes (with top-level `additionalProperties: false`; they cannot be mixed):

**Shape one: `key` / `rules` / `default_branch` (outputs `_branch`, `_value`)**

- Fields: `key` (required, string), `rules` (required, array), `default_branch` (string | null, optional).

- `key` is a dot path evaluated against the runtime variable scope (array indexes supported), e.g. `params.env`, `run.seq`, `A._result.status`, `A.data.items.0.id`.
- A rule is `{ op?, value?, branch }`; evaluated in order and stops at the first match. `op` defaults to `eq`:
  - `eq` / `ne`: loose equality (numbers and strings compare as strings; objects/arrays compare structurally).
  - `in`: `value` must be an array; `contains`: string containment or array containment.
  - `gt` / `gte` / `lt` / `lte`: numeric comparison; `value` must be a number.
  - `regex`: `value` is a valid regex string, searched against the key value.
  - `truthy` / `falsy`.
- Outputs **only** `_branch` and `_value`: `_branch` is the matched rule's `branch` (may be an empty string or null); when nothing matches it is `default_branch` (null when empty); `_value` is the actual value fetched for `key` in the scope (null when undefined).
- When an edge condition is a bare branch name (e.g. `notify`), the runner reads the source node's `_branch` output and compares it for strict equality.
- Validation: no rules and no default branch → warning; duplicate branch, non-array `in` value, non-number comparison value, invalid regex, unknown op → error.

```json
{
  "key": "params.env",
  "rules": [
    { "op": "eq", "value": "prod", "branch": "prod" },
    { "op": "ne", "value": "dev", "branch": "other" }
  ],
  "default_branch": "fallback"
}
```

**Shape two: `selector` / `compare` / `value` / `branches` / `defaultBranch` / `defaultOutput` (outputs top-level `branch`)**

- `selector` is a variable path; `compare` defaults to `eq`; `value` is the top-level comparison value.
- Each `branches` item is `{ name?, branch?, selector?, compare?, value?, output? }` (missing `selector`/`compare`/`value` fall back to the top level; `branch` is an alias for `name`).
- Matched in order, first match wins: top-level `branch` and `_branch` are the branch name (e.g. `skip-notify`); when `output` is an object its fields are spread onto the top-level output, and `data`/`value` equal `output` (null when not provided).
- If nothing matches: `branch`/`_branch` is `defaultBranch` (null when empty); `defaultOutput` is spread into the output and `data`/`value` the same way.
- Example:

```json
{
  "selector": "params.notify_mode",
  "compare": "eq",
  "value": "off",
  "branches": [
    { "name": "skip-notify", "selector": "params.notify_mode", "compare": "eq", "value": "off", "output": { "decision": "skip" } }
  ],
  "defaultBranch": "notify",
  "defaultOutput": { "decision": "notify" }
}
```

`outputsFromConfig`: shape one returns `["_branch","_value"]`; shape two returns `["branch","_branch","data","value"]`.

### general.glue

Fields (all optional): `rename`, `extract`, `template`, `cast`, `keep_only`.

The input is the runtime flat scope (`input.variables`: containing `params`, ancestor-node namespaces, and built-in variables). Processing order and semantics:

1. Start from a shallow copy of the original scope as the output.
2. `rename: { newKey: oldKey }`: copies the value of `oldKey` from the current output (or scope) into `newKey` (the old key remains).
3. `extract: { outputKey: dotPath }`: reads from the scope by dot path (`params.x`, `A._result.rows`, `A.data.items.0.name`); **if the original scope already has a key with the same name, the scope value wins**; a missing path produces null.
4. `cast: { outputKey: int|float|str|bool|json }`: `int` truncates toward zero; `float`; `str`; `bool` ("true/1/yes/y/是/on" are true, "false/0/no/n/否/off/empty string" are false, any other string throws); `json` (parses a string as JSON); int/float keep null for null/undefined; failures throw.
5. `template: { outputKey: template }`: renders a `${...}` template with the scope (e.g. `"${params.env}-${A._result.id}"`); non-strings are written as-is.
6. `keep_only: [key...]`: filters the output by the allowlist.

The node output is the organized object itself (not wrapped in `data/value`); with no transforms it returns the merged scope. `outputsFromConfig` returns the allowlist keys when `keep_only` is configured, otherwise the explicitly declared output keys (at runtime the output also contains the original scope fields).

```json
{
  "rename": { "envName": "env" },
  "extract": { "rows": "A._result.rows", "missing": "A.nope" },
  "cast": { "count": "int", "flag": "bool" },
  "template": { "label": "${params.env}-${A._result.id}" },
  "keep_only": ["envName", "rows", "label"]
}
```

### general.http_request

Fields: `method`, `url` (required), `headers`, `auth`, `query`, `body`, `raw_body`, `timeout_seconds` (default 30), `max_response_bytes` (default 10,000,000, max 500,000,000), `expect_status`, `parse_json` (default true), `test_method` (default `SKIP`).

- Outputs always include: `status`, `body` (response text), `json` (the JSON.parse result when `parse_json` is enabled and parsing succeeds, otherwise null), `url` (final URL), `elapsed_ms`, `request_id`, `log_id` (trace ids are `""` when unavailable; headers `x-request-id`/`request-id`, `x-log-id`/`log-id` take precedence, then response JSON `request_id`/`requestId`, `log_id`/`logId`).
- `auth` references credentials from `ctx.secrets` instead of putting tokens in `headers`: `bearer` requires `secret` (default prefix `Bearer `); `basic` requires `username_secret` and `password_secret`; `header` requires `secret` (`header_name` defaults to `X-API-Key`); `query` requires `secret` (`query_name` defaults to `api_key`); `prefix` is optional. Logs, previews and `output.url` redact query auth parameters and common sensitive query names as `***` and remove URL userinfo; missing secrets fail clearly.
- Redirects are followed manually up to 10 hops, only to http/https. Cross-origin redirects strip `Authorization`, `Cookie`, custom auth headers and sensitive token/secret/api_key/password headers and query parameters. 301/302/303 switch POST (and non-HEAD 303) to GET; 307/308 preserve method and body.
- When `body` is a string or `raw_body: true`, it is sent verbatim; otherwise objects are JSON-serialized with `content-type: application/json` added automatically. When `raw_body` is a string, it is used directly as the raw request body (taking precedence over `body` if both are present). Sending a body with GET/HEAD is an error.
- `query` entries are appended to the URL; arrays expand to repeated parameters, objects serialize as JSON strings.
- `timeout_seconds` defaults to 30; 0 disables the extra timer (only the runner node timeout/cancellation signal applies). Timeouts, cancellation, and network errors throw.
- `max_response_bytes` defaults to 10,000,000 (10MB) and accepts 1–500,000,000. `Content-Length` over the limit or streamed reading exceeding the limit aborts the response and throws a clear error without URL, response content or secrets.
- `expect_status` accepts an integer, an integer array, or a string (`"404"`, `"200-299"`, `"2xx"`, `"200,404"`). **When not configured, non-2xx responses are not rejected** and are returned normally; when configured, a mismatch throws.
- Test channel: `test_method` defaults to `SKIP`, returning a preview (no request); `GET`/`HEAD` makes a real probe (no body, no `expect_status` rejection, returns real outputs); other values fail validation. In previews, sensitive headers and sensitive query parameters are shown as `***` and URL userinfo is removed; logs only record method/redacted URL/status code/elapsed time.

In the Web inspector, the raw `module_path` / `path` input is hidden. The 代码文件 / 脚本文件 section shows the current file (or an empty state) and provides **上传文件**, **选择已有文件** and **在线编辑** for editors/admins; read-only roles see only the current file/empty state and no actions. Uploads must match the node language's extension (`.py` for Python; `.js`, `.mjs`, `.cjs` for JavaScript; `.ts`, `.mts`, `.cts` for TypeScript), be valid UTF-8 text without NUL and at most 512 KiB, and are saved under the signed-in user's personal resource directory as `jobs/<basename>` (Code) or `scripts/<basename>` (Script); same-name uploads require an explicit overwrite confirmation. The picker uses `GET /api/assets/code/files`; the online editor keeps SHA-256 conflict protection. Underlying node config still stores the logical `module_path`/`path`, so API and CLI schemas are unchanged and paths stay logical relative names (never host absolute paths). Files are personal per-user resources: `general.code` and `general.script` resolve paths at run time through `ctx.userAssets ?? ctx.assets` using the effective run identity — test runs and test retries use the initiator; real runs and real retries (including scheduler/webhook triggers) use the publisher of the published revision; hooks use the same run identity. When `ctx.userAssets` is provided, only that personal resource service is used; a missing personal file or unavailable personal assets service (for example a deleted publisher identity, which raises `asset_owner_unavailable`) fails instead of falling back to the legacy shared root (`ctx.assets` is used only when the host provides no `userAssets`). Other nodes such as `general.command` still use the legacy `ctx.assets` root for `cwd`. Files are read at run time, so saves immediately affect later runs, including published jobs. Code requires an entry function and runs only that function; Script runs the whole file and has no function name.

### general.code (Code)

Runs the entry function of a module in the executing user's personal resource directory according to `language`. Fields: `language` (default `python`), `runtime` (default empty), `module_path`, `entry` (required), `params` (object), `output_keys` (string[]), `pass_context` (default true), `timeout_seconds` (default 0), `test_mode` (default `skip`).

- `module_path`: logical safe relative path to the module in the executing user's personal resource directory (e.g. `jobs/etl.py`), resolved at run time via `(ctx.userAssets ?? ctx.assets).resolve` (test runs use the initiator's personal assets; real runs use the revision publisher's; a provided `userAssets` service is authoritative — missing personal files fail and never fall back to the legacy global assets root). Web hides this path field and uses the personal file manager/upload/picker; API/CLI still use logical relative paths. The extension must match `language` (see the table above). `entry`: entry name supporting an export name or dotted property path (`main`, `Task.run`, `default`).
- Python entry: `fn(params)`, also compatible with zero-argument `fn()` and `fn(**params)`; returned awaitables are awaited automatically.
- JavaScript/TypeScript entry: a function exported by the module (ESM dynamic `import`, file URL); if the namespace has no such export, properties on the `default` export object are tried; called as `fn(params)` and returned Promises are awaited automatically. The module must be loadable by Node.js (`.cts`/`.cjs` are CommonJS; use `.ts`/`.mts`/`.mjs`/`.js` for ESM exports); TS runs through Node.js >= 24 `--experimental-transform-types`, with no tsconfig path alias or JSX support.
- `pass_context` defaults to true: merges the flat variable scope (params, ancestor-node namespaces, built-in variables) into the function `params`; when false only `config.params` is passed (still injecting `_eps`). `config.params` is merged last and overrides same-named keys. Always injects `params._eps = { job_code, run_seq, node_key, attempt, channel }` (`channel` is `test`/`real`).
- Return value: `None`/`undefined`/`null` → `{}`; an object (Python dict / JS plain object) → the whole output; other values → `{ "_result": value }`. Real runs add `duration_ms`.
- JS/TS outputs that cannot be serialized to JSON (circular references, BigInt, etc.) produce a readable error and fail the node; module/entry resolution failures, non-function entries, and execution exceptions all include the language, entry, and stderr summary.
- `output_keys` is only a validation-time output declaration (`outputsFromConfig` returns `rows_affected`, `_result` plus these keys); it never trims the actual returned output.
- `timeout_seconds > 0` acts as a node-level timeout and throws; the cancellation signal terminates the process tree; non-zero exits/entry exceptions throw (with language and stderr summary).
- `test_mode`: `skip` (default, returns a preview only without running user code), `execute` (explicitly runs the entry function in the test channel), `check` (only imports the module and confirms the entry is callable, without calling it). Real runs ignore this field. The dryRun preview includes `language`, the resolved `runtime` command, `module_path`, `entry`, and more.

### general.script (Script)

Runs a script in the executing user's personal resource directory according to `language`. Fields: `language` (default `python`), `runtime` (default empty), `path` (required), `args` (string[]), `pass_params_env` (default false), `params_env_keys` (string[]), `timeout_seconds` (default 0), `parse_stdout_json` (default false), `test_mode` (default `syntax_check`). The legacy `python` field has been removed (writing it fails validation; core import maps old YAML to `runtime`).

- `path` must be a logical safe relative path to a script in the executing user's personal resource directory (e.g. `scripts/job.py`; no absolute paths/`..`/backslashes), resolved at run time via `(ctx.userAssets ?? ctx.assets).resolve` (test runs use the initiator's personal assets; real runs use the revision publisher's; a provided `userAssets` service is authoritative — missing personal files fail and never fall back to the legacy global assets root). Web hides this path field and uses the personal file manager/upload/picker; API/CLI still use logical relative paths. Its extension must match `language` (see the table above).
- Actual commands: Python `<python> -u <absolute-script-path> ...args`; JavaScript `<Node.js> <absolute-script-path> ...args`; TypeScript `<Node.js> --experimental-transform-types <absolute-script-path> ...args` (requires Node.js >= 24; supports type transforms such as enum/namespace; no tsconfig path alias or JSX; the script must be a module runnable by Node.js). Runs in a subprocess via `ctx.process.run` without blocking the event loop; timeout/cancellation terminates the process tree and throws.
- `pass_params_env` defaults to false: business parameters are not injected as environment variables; `EPS_JOB_CODE`, `EPS_RUN_SEQ`, `EPS_NODE_KEY`, `EPS_CHANNEL` (`test`/`real`) are still injected. When set to true, `params_env_keys` is an allowlist (empty means all valid keys for legacy compatibility, where invalid identifiers and null/undefined values are skipped); values from `{ ...upstream, ...params }` are injected as `EPS_PARAM_<UPPERCASE>` (objects are JSON-serialized). Allowlist keys must be valid environment variable identifiers (letter/underscore first, then letters/digits/underscore); declared keys that are missing, whose value is null/undefined, or whose upper-case names collide fail clearly (invalid identifiers fail validation and runtime even when `pass_params_env=false`).
- `parse_stdout_json` defaults to false; when enabled, parses the **last non-empty line** of stdout and writes it to `json` only if the result is a JSON object (Python dict / JS plain object), otherwise `json` is null.
- Outputs `{ returncode, stdout, stderr, json }`. In real runs a non-zero script exit code throws (with language and stderr summary); in test `run` mode a non-zero exit code returns `ok: false`.
- Test channel: `syntax_check` does not execute user code — Python uses `ast.parse`; JavaScript uses `<runtime> --check <script>`; TypeScript uses host Node 24 `stripTypeScriptTypes(source, { mode: "transform" })` to generate a temporary `.mjs`, then `<runtime> --check <temp-file>` (the temporary directory is removed afterwards). `skip` returns a preview only; `run` really runs the script and returns `ok: false` when `returncode != 0`. The dryRun preview includes `language`, the resolved `runtime` command, `path`, `args`, `test_mode`, and more.

### general.command

Generic command execution node (language-agnostic; it does not interpret scripting languages; use `general.code` / `general.script` above for Python/JavaScript/TypeScript code or scripts).

Fields: `command` (required, string or string[]), `shell` (default false), `allow_shell_injection` (default false), `cwd`, `env`, `timeout_seconds` (default 600), `parse_stdout_json` (default false), `test_mode` (default `skip`).

- `shell=false`: an array is the argv; a string is split with shlex rules (quotes, backslash escapes). `shell=true`: a string is handed to the platform shell as-is; an array is escaped and joined per platform rules.
- When `allow_shell_injection=false`, `shell=true`, and `command` is a string containing dangerous shell characters (`;`, `&`, `|`, `$`, backticks, parentheses, redirections, etc.), validation fails; set it to true to allow them.
- An empty `cwd` uses the default; when set it must be inside the assets root (`EPS_ASSETS_DIR`) (relative paths must not contain `..`/backslashes; absolute paths are verified with realpath so they cannot escape the assets root).
- `env` is a string key/value map; `EPS_JOB_CODE`, `EPS_RUN_SEQ`, `EPS_NODE_KEY`, `EPS_CHANNEL` are injected automatically.
- Outputs `{ returncode, stdout, stderr, success, elapsed_ms }`; when `parse_stdout_json` is enabled, the last non-empty stdout line is parsed as a JSON object into `json` (null on failure) and added to the output declaration.
- **A non-zero exit code in a real run does not throw**; it returns `returncode` and `success: false` as usual. Only spawn failures, timeouts, and cancellation throw (default timeout 600s).
- Test channel: `skip` returns a preview only; `run` really executes and returns `ok: false` when `success: false`.

## Minimal JobDraft example

```json
{
  "name": "general nodes smoke",
  "description": "",
  "group": "",
  "tags": [],
  "owner": "admin",
  "schedule": { "kind": "manual", "timezone": "Asia/Shanghai" },
  "concurrency": { "policy": "allow", "queueLimit": 1, "maxParallelNodes": 2 },
  "defaultParams": { "env": "prod" },
  "retryNum": 0,
  "nodeTimeoutSeconds": 60,
  "runTimeoutSeconds": 300,
  "graph": {
    "nodes": [
      { "nodeKey": "start", "typeCode": "general.noop", "config": { "message": "hello", "output": { "a": 1 } } },
      {
        "nodeKey": "route",
        "typeCode": "general.condition",
        "config": {
          "key": "params.env",
          "rules": [{ "op": "eq", "value": "prod", "branch": "prod" }],
          "default_branch": "other"
        }
      },
      {
        "nodeKey": "final",
        "typeCode": "general.glue",
        "config": {
          "extract": { "a": "start.a", "branch": "route._branch" },
          "template": { "label": "${params.env}-${route._branch}" },
          "keep_only": ["a", "branch", "label"]
        }
      }
    ],
    "edges": [
      { "fromNodeKey": "start", "toNodeKey": "route" },
      { "fromNodeKey": "route", "toNodeKey": "final", "condition": "prod" }
    ],
    "hooks": []
  }
}
```

## Build and test

```bash
pnpm --filter @epscheduler/plugin-general typecheck
pnpm --filter @epscheduler/plugin-general test
pnpm --filter @epscheduler/plugin-general build
```

Tests use `@epscheduler/plugin-tooling`'s `createPluginTestHost` plus a real Cordis `Context` (verifying `inject: ['nodes']`, `ctx.effect` registration, and fiber-unload disposal). `general.code` / `general.script` use a real `ProcessService` to invoke the local Python interpreter and Node.js (JS and TS via `--experimental-transform-types`) respectively, covering real execution in all three languages, syntax-check/check modes, runtime overrides, timeouts, cancellation, and failure paths.

> `general.code` does not statically read the Python module's top-level `OUTPUTS` constant (without `output_keys` the output declaration is `rows_affected`/`_result`); if a legacy module relies on that static declaration, list the keys explicitly in `output_keys` or add them during migration.

## Additional general nodes

All file nodes prefer `ctx.userAssets` and fail rather than falling back to the legacy shared assets root when personal assets are unavailable.

### general.file_list

Lists files and directories under personal assets. The schema is top-level `type: "object"` with `additionalProperties: false`; fields are `dir` (safe relative directory, default root), `recursive` (default false) and `max_entries` (1–10000, default 1000). Paths are validated before execution; symlink entries are not followed; results are sorted by path and truncation is logged. Output: `{ files: [{ path, name, type: "file"|"dir", size, mtime }], count }`.

### general.file_read

Reads a personal file with a safe relative `path`; real paths outside the personal root are rejected. Text is decoded as strict UTF-8: files containing NUL bytes (likely binary) or invalid UTF-8 byte sequences fail with a clear path-bearing error instead of replacement characters. Fields: `path` (required), `format` (`text` default, `json`, `csv`, `jsonl`), `csv_delimiter` (single non-quote/non-newline character), `max_bytes` (default 5,000,000, max 50,000,000). Outputs: text `{ content, size, path }`; json `{ json, size, path }`; csv `{ rows, columns, rowcount, size, path }` (first row header, non-empty unique columns; quotes inside unquoted fields are rejected, empty quoted single-column values are preserved while blank lines are skipped); jsonl `{ rows, rowcount, size, path }` (each non-empty line a JSON object). UTF-8 BOM is ignored for parsed formats and JSONL errors report physical line numbers.

### general.file_write

Writes text/json/csv/jsonl to personal assets. Fields: `path`, `content` (required), `format` (default text), `columns` (unique CSV column order), `csv_delimiter`, `append` (default false), `overwrite` (default true). Parent symlinks and symlink/directory targets are rejected before any directory is created; missing parents are created one level at a time. Overwrite uses a same-directory temporary file plus rename and unlinks the temporary file on failure. CSV append does not repeat the header and rejects an existing header mismatch; JSONL append validates existing object lines and inserts a missing trailing newline; JSON cannot be appended. Output: `{ path, bytes_written, format, appended }`.

### general.rows_transform

Shapes a `rows: list[dict]` input (array or JSON string) and outputs `{ rows, columns, rowcount }`; columns are preserved even when the result is empty. Fixed order: `filter` → `select` → `rename` → `cast` → `sort` → `dedupe_by` → `limit`. `filter` operators are `eq/ne/gt/gte/lt/lte/contains/not_empty/in` (`in` requires an array); missing columns, unknown operators and invalid value shapes error before filtering. `cast` supports `string|number|boolean|date`; date casts accept `YYYY-MM-DD`, `YYYY-MM-DD HH:mm[:ss[.SSS]]`, `T` separators and `Z`/`±HH:mm` offsets (local wall time uses `timezone`, default `EPS_TIMEZONE` or `Asia/Shanghai`), validate calendar dates and DST gaps strictly, and interpret numeric timestamps as milliseconds at `≥1e12` or seconds at `1e6–1e12` (1970–9999 only, otherwise error). `limit: 0` returns an empty result with columns retained.

### general.job_call and general.foreach

`general.job_call` synchronously calls a child job with `job_code`, optional `params` (merged under the child's defaults, params win), `timeout_seconds` (default 300; 0 uses default) and `test_mode` (`skip` default / `run`); output is `{ job_code, run_seq, status, outputs }`. `general.foreach` sequentially calls `job_code` for each item in `items`, merging common `params` plus `item_param` (default `item`) and `index_param` (default `index`), with `max_items` (default 100, max 1000), `timeout_seconds` and `test_mode`; output is `{ job_code, count, results: [{ index, job_code, run_seq, status, outputs }] }`. Both require the runtime `subjobs` capability, guard cycles (`subjob_cycle`) and depth > 8 (`subjob_depth_exceeded`), stop the child on timeout/parent cancellation, and stop on the first failed/cancelled child.

## Safe defaults and credentials

- `general.code` defaults to `test_mode=skip` in the test channel (preview only); set `test_mode=execute` explicitly to run the entry. `check` only imports/verifies the entry (module top-level still runs).
- `general.script` defaults `pass_params_env=false`; when set to `true`, use `params_env_keys` as an allowlist for `EPS_PARAM_*`; declared keys must be valid environment variable identifiers with non-null values; missing declared keys, null/undefined declared values and case-folding collisions fail clearly.
- `general.http_request` supports `auth` (`bearer`/`basic`/`header`/`query`) resolved from `ctx.secrets`; never put tokens in plain headers. Query auth parameters, sensitive query parameters and URL userinfo are redacted from logs/previews/output URLs, and custom auth/Authorization/Cookie headers are stripped on cross-origin redirects.
- `general.glue` is displayed as Field mapping and does not perform multi-branch joins; use `general.rows_transform` for row-level table shaping.
