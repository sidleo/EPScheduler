# @epscheduler/plugin-general

English | [简体中文](README.zh-CN.md)

General-purpose node pack for EPScheduler (a Cordis plugin). It injects the `nodes` service and registers 7 nodes in `apply(ctx)` via `ctx.effect(() => ctx.nodes.register(definition))`; unloading the plugin fiber removes them all. It does not import the `cordis` runtime, and `@epscheduler/sdk` is referenced for types only.

- Package: `@epscheduler/plugin-general`, version `1.0.0`
- Manifest: `engines.epscheduler: ">=1.0.0 <2"`, `epscheduler.apiVersion: 1`, `permissions: ["subprocess","network"]` (install disclosure labels only, not a sandbox)
- Static node catalog (identical to the runtime registrations):

| code | displayName | sideEffects | outputs |
|---|---|---|---|
| `general.noop` | 空操作 (No-op) | false | dynamic (`outputsFromConfig`) |
| `general.condition` | 条件判断 (Condition) | false | `_branch`, `_value` |
| `general.glue` | 汇合 (Glue) | false | dynamic (`outputsFromConfig`) |
| `general.http_request` | HTTP 请求 (HTTP request) | true | `status`, `body`, `json`, `url`, `elapsed_ms`, `request_id`, `log_id` |
| `general.code` | 代码 (Code) | true | `rows_affected`, `_result` (+ `output_keys` declaration) |
| `general.script` | 脚本 (Script) | true | `returncode`, `stdout`, `stderr`, `json` |
| `general.command` | 命令 (Command) | true | `returncode`, `stdout`, `stderr`, `success`, `elapsed_ms` (plus `json` when `parse_stdout_json` is enabled) |

Every node definition carries `plugin: { name: "@epscheduler/plugin-general", version: "1.0.0" }` for revision provider pins; every `configSchema` is a top-level `type: "object"` with `additionalProperties: false`.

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

- Pure nodes (`noop` / `condition` / `glue`): the test channel executes normally and returns real results.
- Side-effecting nodes (`http_request` / `code` / `script` / `command`): when `mode === "test"` the runner does not call `execute`; it calls `dryRun(config, ctx)` instead, and `dryRun` returning `ok: false` fails the node. Legacy fields keep the test-channel behavior for these four nodes compatible:
  - `general.http_request.test_method` defaults to `SKIP` (return a preview only, no request); `GET`/`HEAD` makes a **real probe** to the URL in the test channel; other values fail validation.
  - `general.code.test_mode` defaults to `execute` (the test channel runs the selected language's entry function); `check` only imports the module and confirms the entry is callable without calling it (note: `import` executes module top-level code and may have side effects — it is **not a pure syntax check**); `skip` only returns a preview.
  - `general.script.test_mode` defaults to `syntax_check` (only checks the selected language's syntax, without executing the script); `skip` only returns a preview; `run` really runs the selected language's script in the test channel, returning `ok: false` when `returncode != 0`.
  - `general.command.test_mode` defaults to `skip` (preview only); `run` really executes in the test channel, returning `ok: false` when `success: false`.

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
- When an edge condition is a bare branch name (e.g. `send`), the runner reads the source node's `_branch` output and compares it for strict equality.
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
- Matched in order, first match wins: top-level `branch` and `_branch` are the branch name (e.g. `skip-send`); when `output` is an object its fields are spread onto the top-level output, and `data`/`value` equal `output` (null when not provided).
- If nothing matches: `branch`/`_branch` is `defaultBranch` (null when empty); `defaultOutput` is spread into the output and `data`/`value` the same way.
- Example:

```json
{
  "selector": "params.send_card",
  "compare": "eq",
  "value": false,
  "branches": [
    { "name": "skip-send", "selector": "params.send_card", "compare": "eq", "value": false, "output": { "decision": "skip" } }
  ],
  "defaultBranch": "send",
  "defaultOutput": { "decision": "send" }
}
```

`outputsFromConfig`: shape one returns `["_branch","_value"]`; shape two returns `["branch","_branch","data","value"]`.

### general.glue

Fields (all optional): `rename`, `extract`, `template`, `cast`, `keep_only`.

The input is the runtime flat scope (`input.variables`: containing `params`, ancestor-node namespaces, and built-in variables). Processing order and semantics:

1. Start from a shallow copy of the original scope as the output.
2. `rename: { newKey: oldKey }`: copies the value of `oldKey` from the current output (or scope) into `newKey` (the old key remains).
3. `extract: { outputKey: dotPath }`: reads from the scope by dot path (`params.x`, `A._result.rows`, `A.data.items.0.name`); **if the original scope already has a key with the same name, the scope value wins**; a missing path produces null.
4. `cast: { outputKey: int|float|str|bool|json }`: `int` truncates toward zero; `float`; `str`; `bool` ("true/1/yes/y/是/on" are true, "false/0/no/n/否/off/empty string" are false); `json` (parses a string as JSON); int/float keep null for null/undefined; failures throw.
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

Fields: `method`, `url` (required), `headers`, `query`, `body`, `raw_body`, `timeout_seconds` (default 30), `expect_status`, `parse_json` (default true), `test_method` (default `SKIP`).

- Outputs always include: `status`, `body` (response text), `json` (the JSON.parse result when `parse_json` is enabled and parsing succeeds, otherwise null), `url` (final URL), `elapsed_ms`, `request_id`, `log_id` (trace ids are `""` when unavailable; headers `x-request-id`/`request-id`, `x-log-id`/`log-id` take precedence, then response JSON `request_id`/`requestId`, `log_id`/`logId`).
- When `body` is a string or `raw_body: true`, it is sent verbatim; otherwise objects are JSON-serialized with `content-type: application/json` added automatically. When `raw_body` is a string and `body` is not provided, it is used directly as the raw request body. Sending a body with GET/HEAD is an error.
- `query` entries are appended to the URL; arrays expand to repeated parameters, objects serialize as JSON strings.
- `timeout_seconds` defaults to 30; 0 disables the extra timer (only the runner node timeout/cancellation signal applies). Timeouts, cancellation, and network errors throw.
- `expect_status` accepts an integer, an integer array, or a string (`"404"`, `"200-299"`, `"2xx"`, `"200,404"`). **When not configured, non-2xx responses are not rejected** and are returned normally; when configured, a mismatch throws.
- Test channel: `test_method` defaults to `SKIP`, returning a preview (no request); `GET`/`HEAD` makes a real probe (no body, no `expect_status` rejection, returns real outputs); other values fail validation. In previews, sensitive headers such as `Authorization`/`Cookie`/`Token`/`API Key`/`Password` are shown as `***`; logs only record method/URL/status code/elapsed time.

In the Web inspector, the raw `module_path` / `path` input is hidden. The 代码文件 / 脚本文件 section shows the current file (or an empty state) and provides **上传文件**, **选择已有文件** and **在线编辑** for editors/admins; read-only roles see only the current file/empty state and no actions. Uploads must match the node language's extension (`.py` for Python; `.js`, `.mjs`, `.cjs` for JavaScript; `.ts`, `.mts`, `.cts` for TypeScript), be valid UTF-8 text without NUL and at most 512 KiB, and are saved under the signed-in user's personal resource directory as `jobs/<basename>` (Code) or `scripts/<basename>` (Script); same-name uploads require an explicit overwrite confirmation. The picker uses `GET /api/assets/code/files`; the online editor keeps SHA-256 conflict protection. Underlying node config still stores the logical `module_path`/`path`, so API and CLI schemas are unchanged and paths stay logical relative names (never host absolute paths). Files are personal per-user resources: `general.code` and `general.script` resolve paths at run time through `ctx.userAssets ?? ctx.assets` using the effective run identity — test runs and test retries use the initiator; real runs and real retries (including scheduler/webhook triggers) use the publisher of the published revision; hooks use the same run identity. When `ctx.userAssets` is provided, only that personal resource service is used; a missing personal file or unavailable personal assets service (for example a deleted publisher identity, which raises `asset_owner_unavailable`) fails instead of falling back to the legacy shared root (`ctx.assets` is used only when the host provides no `userAssets`). Other nodes such as `general.command` still use the legacy `ctx.assets` root for `cwd`. Files are read at run time, so saves immediately affect later runs, including published jobs. Code requires an entry function and runs only that function; Script runs the whole file and has no function name.

### general.code (Code)

Runs the entry function of a module in the executing user's personal resource directory according to `language`. Fields: `language` (default `python`), `runtime` (default empty), `module_path`, `entry` (required), `params` (object), `output_keys` (string[]), `pass_context` (default true), `timeout_seconds` (default 0), `test_mode` (default `execute`).

- `module_path`: logical safe relative path to the module in the executing user's personal resource directory (e.g. `jobs/etl.py`), resolved at run time via `(ctx.userAssets ?? ctx.assets).resolve` (test runs use the initiator's personal assets; real runs use the revision publisher's; a provided `userAssets` service is authoritative — missing personal files fail and never fall back to the legacy global assets root). Web hides this path field and uses the personal file manager/upload/picker; API/CLI still use logical relative paths. The extension must match `language` (see the table above). `entry`: entry name supporting an export name or dotted property path (`main`, `Task.run`, `default`).
- Python entry: `fn(params)`, also compatible with zero-argument `fn()` and `fn(**params)`; returned awaitables are awaited automatically.
- JavaScript/TypeScript entry: a function exported by the module (ESM dynamic `import`, file URL); if the namespace has no such export, properties on the `default` export object are tried; called as `fn(params)` and returned Promises are awaited automatically. The module must be loadable by Node.js (`.cts`/`.cjs` are CommonJS; use `.ts`/`.mts`/`.mjs`/`.js` for ESM exports); TS runs through Node.js >= 24 `--experimental-transform-types`, with no tsconfig path alias or JSX support.
- `pass_context` defaults to true: merges the flat variable scope (params, ancestor-node namespaces, built-in variables) into the function `params`; when false only `config.params` is passed (still injecting `_eps`). `config.params` is merged last and overrides same-named keys. Always injects `params._eps = { job_code, run_seq, node_key, attempt, channel }` (`channel` is `test`/`real`).
- Return value: `None`/`undefined`/`null` → `{}`; an object (Python dict / JS plain object) → the whole output; other values → `{ "_result": value }`. Real runs add `duration_ms`.
- JS/TS outputs that cannot be serialized to JSON (circular references, BigInt, etc.) produce a readable error and fail the node; module/entry resolution failures, non-function entries, and execution exceptions all include the language, entry, and stderr summary.
- `output_keys` is only a validation-time output declaration (`outputsFromConfig` returns `rows_affected`, `_result` plus these keys); it never trims the actual returned output.
- `timeout_seconds > 0` acts as a node-level timeout and throws; the cancellation signal terminates the process tree; non-zero exits/entry exceptions throw (with language and stderr summary).
- `test_mode`: `execute` (default, the test channel runs the entry function), `check` (only imports the module and confirms the entry is callable, without calling it), `skip` (returns a preview only). Real runs ignore this field. The dryRun preview includes `language`, the resolved `runtime` command, `module_path`, `entry`, and more.

### general.script (Script)

Runs a script in the executing user's personal resource directory according to `language`. Fields: `language` (default `python`), `runtime` (default empty), `path` (required), `args` (string[]), `pass_params_env` (default true), `timeout_seconds` (default 0), `parse_stdout_json` (default false), `test_mode` (default `syntax_check`). The legacy `python` field has been removed (writing it fails validation; core import maps old YAML to `runtime`).

- `path` must be a logical safe relative path to a script in the executing user's personal resource directory (e.g. `scripts/job.py`; no absolute paths/`..`/backslashes), resolved at run time via `(ctx.userAssets ?? ctx.assets).resolve` (test runs use the initiator's personal assets; real runs use the revision publisher's; a provided `userAssets` service is authoritative — missing personal files fail and never fall back to the legacy global assets root). Web hides this path field and uses the personal file manager/upload/picker; API/CLI still use logical relative paths. Its extension must match `language` (see the table above).
- Actual commands: Python `<python> -u <absolute-script-path> ...args`; JavaScript `<Node.js> <absolute-script-path> ...args`; TypeScript `<Node.js> --experimental-transform-types <absolute-script-path> ...args` (requires Node.js >= 24; supports type transforms such as enum/namespace; no tsconfig path alias or JSX; the script must be a module runnable by Node.js). Runs in a subprocess via `ctx.process.run` without blocking the event loop; timeout/cancellation terminates the process tree and throws.
- `pass_params_env` defaults to true: injects values of valid keys from `{ ...upstream, ...params }` as `EPS_PARAM_<UPPERCASE>` (objects are JSON-serialized); also injects `EPS_JOB_CODE`, `EPS_RUN_SEQ`, `EPS_NODE_KEY`, `EPS_CHANNEL` (`test`/`real`).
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

Tests use `@epscheduler/plugin-kit`'s `createPluginTestHost` plus a real Cordis `Context` (verifying `inject: ['nodes']`, `ctx.effect` registration, and fiber-unload disposal). `general.code` / `general.script` use a real `ProcessService` to invoke the local Python interpreter and Node.js (JS and TS via `--experimental-transform-types`) respectively, covering real execution in all three languages, syntax-check/check modes, runtime overrides, timeouts, cancellation, and failure paths.

> `general.code` does not statically read the Python module's top-level `OUTPUTS` constant (without `output_keys` the output declaration is `rows_affected`/`_result`); if a legacy module relies on that static declaration, list the keys explicitly in `output_keys` or add them during migration.
