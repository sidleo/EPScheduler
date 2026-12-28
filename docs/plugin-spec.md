# EPScheduler Plugin Specification (v1)

English | [简体中文](plugin-spec.zh-CN.md)

> Status: normative for version 1.0.0 releases. The reference implementation
> and test kit live in `packages/plugin-tooling`.

## 1. Terms and trust boundary

- **Repository** — a GitHub repository that distributes one or more plugin
  packages.
- **Plugin package** — the only installable unit. One package exposes one
  Cordis plugin entry point. It may register multiple workflow node types
  and services.
- **Release index** — `eps-plugins.json`, published as a GitHub Release asset,
  listing every plugin package in that release with its tarball and SHA-256.
- **Host** — the running EPScheduler server.
- **Built-in plugin** — a plugin registered by the server composition root in
  memory, not an installed package. Built-in components are loaded by the
  plugin manager and may contribute full host routes; built-ins are never
  written to `plugins`/`plugin_versions` (enable state of disableable
  built-ins is stored in `builtin_plugin_state`).

**Installing a plugin grants it the server account's full trust.** Plugin code
runs in the server process, can read environment variables and the filesystem,
and may inject any Cordis service exposed on the context. A Cordis fiber gives
lifecycle isolation only; it is not a sandbox. The `permissions` array is a
free-text disclosure shown at install time and is not enforced. There is no
restricted service allow-list in v1. Plugin Web pages served through the
extension runtime are same-origin and run with the signed-in user's session,
so they are trusted like plugin server code.

The v1 authenticity anchor is the GitHub account plus HTTPS transport and the
operator's confirmation. SHA-256 binds the tarball to the index, but an index
and tarball distributed together by a compromised repository can both change.
Release signing and provenance attestations are not part of v1; operators
must treat a repository as trusted code.

## 2. Repository shape

One repository SHOULD contain one plugin package. A repository MAY contain
several packages when they are one family sharing authentication, runtime
dependencies and release cadence. Unrelated plugins MUST NOT be bundled in one
package.

Package names in one release index MUST be unique. Installation always selects
a package by its exact package name; installing a repository MUST NOT
implicitly install every package it contains.

A recommended single-package layout:

```text
package.json
src/index.ts
dist/index.js
tests/
README.md
LICENSE
web/                 # optional static pages for extension Web UI
```

For a multi-package repository, each package has its own `package.json`; one
release produces one `eps-plugins.json` and one tarball per package.

This repository contains only EPScheduler's own source and the built-in plugin
packages directly under
`plugins/{general,nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}`:
`plugins/general` is the default-loaded built-in generic node pack, while
`plugins/{nodes,assets,jobs,runs,backfill,alerts,scheduler,catalog,admin}` are
private workspace packages (`@epscheduler/plugin-<name>`) exporting the
in-memory built-in plugin implementations used by the server composition root.
`plugins/` contains only these built-in packages; there is no `plugins/builtin/`
or `plugins/external/` subdirectory. External plugins are not part of this
repository: their source lives in separate repositories/directories (for
example sibling the `EPScheduler_feishu` repository),
and installed copies at runtime live under `<EPS_DATA_DIR>/plugins/` (default
`data/plugins/`, git-ignored). Package names remain `@epscheduler/plugin-*`.
Built-in implementation packages are not installable plugin packages, have no
release index/tarball, and are not accepted as a substitute for external plugin
bundles. The built-in plugin manifest at
`apps/server/src/builtin-manifest.ts` defines eleven entries; `general` is
loaded dynamically at startup and appended as the twelfth built-in. `plugins`
and `settings` are metadata-only entries with no package directory.
`@epscheduler/core` keeps only base service implementations plus
`feature-shared`; admin and scheduler plugin code live in `plugins/admin` and
`plugins/scheduler`. `packages/` contains only `core`, `sdk` and
`plugin-tooling`: `@epscheduler/plugin-tooling` is the authoring/CLI package
(formerly `plugin-kit`; `eps-plugin-check` and `eps-plugin-pack` command names
are unchanged), and external plugin repositories should depend on
`@epscheduler/plugin-tooling`. Its `discoverPluginPackages` scans the root
package and `plugins/*`, and retains legacy `packages/*` scanning compatibility.
`plugins/*` is the pnpm workspace glob for the built-in packages in this
repository.

## 3. Package manifest

A plugin package is a standard npm-style ESM package:

```json
{
  "name": "@acme/eps-plugin-warehouse",
  "version": "1.2.0",
  "type": "module",
  "exports": { ".": "./dist/index.js" },
  "engines": { "epscheduler": ">=1.0.0 <2" },
  "epscheduler": {
    "apiVersion": 1,
    "displayName": "Warehouse nodes",
    "description": "Lookup nodes for Acme Warehouse",
    "permissions": ["subprocess", "network", "secrets:warehouse"],
    "nodes": [
      { "code": "acme.warehouse.lookup", "displayName": "Warehouse lookup" }
    ]
  }
}
```

`package.json` is authoritative for the package identity, version, engines,
API version, permissions and static node catalog.

- `name` and `version` are required and follow npm package-name and semver
  rules. Scoped names are allowed.
- `engines.epscheduler` is required and must cover the host version. The host
  enforces it at resolve, install and activation.
- `epscheduler.apiVersion` is required and must equal a contract version the
  host supports (v1 supports `1`).
- `epscheduler.permissions` is a display-only disclosure list of free-text
  labels.
- `epscheduler.nodes` is the static node catalog used for pre-install
  inspection. It MAY be omitted or empty for a plugin that contributes only
  Web pages, slots, API routes, CLI commands or settings sections through the
  extension runtime. When
  present, every node registered at activation MUST appear in it, and every
  declared node MUST be registered. Duplicate codes are invalid.
- `epscheduler.requires` is an optional array of plugin ids (derived ids) the
  plugin depends on. It is exposed as `PluginInfo.requires` (default `[]`).

The release index entry for a package MUST equal these manifest fields. A
mismatch between index, tarball manifest and runtime registration is a hard
failure at installation or activation.

## 4. Runtime contract

The package's default export is a Cordis plugin (an object with `apply(ctx)`
or a function). It may declare `inject` to wait for host services. The
installed plugin receives the host's Cordis context; the host waits for its
fiber to become active, with a timeout.

Plugins MUST:

- register everything inside `apply(ctx)` or `ctx.effect(...)` so unloading
  removes node types and listeners;
- use host-provided `ctx` services instead of importing host internals;
- keep `execute` asynchronous and cooperative with the supplied `AbortSignal`;
- keep the tarball self-contained: third-party runtime dependencies are
  bundled into the ESM artifact;
- avoid install-time lifecycle scripts — the installer never runs them;
- throw from `execute` to fail an attempt; the runner handles retries.

Plugins MUST NOT import or bundle `cordis`, `@deepseek-ai/cordis` or other
host-runtime modules at runtime. Type-only imports from `@epscheduler/sdk`
(or type-only Cordis imports) are erased at build time and are allowed. A
bundled second copy of Cordis creates a second instance and is rejected by the
package checks. Native addons that require install-time builds are not
supported in v1.

`package.json` scripts such as `preinstall`, `install`, `postinstall`,
`prepare`, `prepack` and publish hooks are forbidden in a plugin package. A
build pipeline may run its own scripts before publishing, but the release
tarball must already contain the built files.

Activation is bounded by the host timeout. A missing injected service leaves a
fiber pending; after the timeout the plugin is marked failed while the host
continues running. Plugin code can still block the process; only install
trusted code.

Root-provided services available to plugin code (installed plugins are trusted
and may inject any exposed Cordis service):

- `ctx.secrets` (`SecretsService extends SecretReader`): `get`/`has`/`require`
  resolve normalized names (`secret://name`, `secret:name`, plain `name`).
  Resolution precedence is in-memory overrides (`set`) > registered
  `SecretProvider`s in registration order > `EPS_SECRET_<NORMALIZED_NAME>`
  environment variables; a provider returns `string | undefined` and a
  throwing provider is skipped without blocking later providers/environment.
  `registerProvider({id, label?, get})` returns an idempotent disposer;
  invalid definitions return 400 `invalid_request`, duplicate ids 409
  `secret_provider_conflict`; `listProviders()` returns registration-ordered
  `{id, label?}`. `set`/`delete` manage transient in-memory overrides.
  Nodes and hooks receive only a frozen read-only `SecretReader` facade
  (`get`/`has`/`require`), never mutation or provider-registration methods.
  Values are never persisted, logged or audited.
- `ctx.triggers` (`TriggersService`): register run-producing providers with
  `registerProvider({id, label?, description?, start?, stop?})`; `id` must be
  a non-empty string without control characters, optional strings are trimmed,
  and invalid definitions return 400 `invalid_request`; duplicate ids return
  409 `trigger_provider_conflict`. `list()` returns registration-ordered
  `{id, label?, description?}`; the disposer is idempotent and stops that
  provider. The root triggers service starts on mount; a provider registered
  while started is started immediately; shutdown stops active providers in
  reverse registration order and tolerates/logs individual failures. A
  provider launches work through `ctx.runner.startRun` with
  `triggerType: "plugin"` (the runner accepts `plugin` as a `RunTriggerType`;
  there is no HTTP trigger-provider endpoint). `triggerType: "plugin"` is a
  valid `GET /api/runs` filter value.

### Extension runtime

`apply(ctx, config)` receives
`config.epsPlugin = {name, version, id, dir, dataDir, builtin?}`:
`name` and `version` are the package identity, `id` is derived from the package
name (last segment, strip a leading `eps-plugin-` or `plugin-`,
non-alphanumerics to `-`, lowercase; `@acme/eps-plugin-warehouse` →
`warehouse`), `dir` is the installed package directory and `dataDir` is the
host data directory; `builtin` is true for host-registered built-ins. A plugin
that contributes runtime extensions injects `extensions` (`ctx.extensions`,
SDK `PluginExtensionsService`) and passes `config.epsPlugin` as the owner:

- `registerWebPage(owner, {id, label, title?, entry, component?, componentRequires?, roles?})` registers a page shown
  in the console navigation. `id` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is
  unique within the plugin; `entry` is a relative path under the package's
  `web/` directory and must already exist. `title` defaults to `label`. An
  optional `component` string overrides the default component id
  `web:<pageId>`. `roles` is an optional `Role[]` allowlist
  (`admin|editor|operator|viewer`): omitted/empty allows every authenticated
  role; a non-empty list is strict (admin is not exempt); invalid/non-array
  values fail with 422 `plugin.extension_invalid`; duplicates are removed
  preserving order. `GET /api/ext/ui` and `GET /api/ext/pages` return the
  normalized `roles` array (empty for all-roles pages) and filter pages by
  the caller's role server-side. The Web console hides navigation for
  disallowed roles, rejects direct `/ext/<pluginId>/<pageId>` access with a
  no-permission view without rendering the iframe, excludes the page from
  landing fallback, and re-evaluates after role/plugin changes.
- `registerApiRoute(owner, {method?, path, capability?, component?, componentRequires?, handler})`
  registers an HTTP handler below `/api/ext/api/<pluginId>`. `method` defaults to `GET` and
  is one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`; `path` starts with `/`,
  supports `:param` segments and is matched against the part after the plugin
  id. `capability` defaults to `read` and is one of `read`, `run`, `edit`,
  `admin`. The handler receives `{params, query, body, user, csrfToken?}`;
  `csrfToken` is present only for cookie-authenticated requests. It returns a
  plain value (200 JSON), `ctx.extensions.reply(status, body?)` for another
  status (`204` or an omitted body sends no body), or
  `ctx.extensions.error(status, code, message, details?)` for an
  `{error: {code, message, details}}` envelope. A thrown error becomes 500
  `internal_error` without leaking its message.
- `registerCliCommand(owner, {name, summary?, usage?, component?, componentRequires?, handler})` registers a CLI
  command. `name` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique within the
  plugin. The handler receives `{args, user, csrfToken?}` and returns a value
  with the same rules as an API handler.
- `registerHostRoute(owner, {method?, url, capability?, component?, componentRequires?, handler})` registers a
  full host route under its original `/api/...` path (built-in plugins only).
  `url` must be an absolute path under `/api/` (`/webhook/` is also accepted
  for public webhook routes), supports `:param` segments, and rejects
  wildcards, `?`, `#`, backslashes, whitespace and empty/`.`/`..` segments.
  `method` defaults to `GET`; `capability` defaults to `read` and accepts
  `public`, `read`, `run`, `edit`, `admin` (`public` disables authentication).
  The handler receives `{req, reply, user, csrfToken, ip, params, query, body, audit}`;
  `user` and `csrfToken` are null for public routes, and
  `audit(actor, action, target, details?, ip?)` records an audit entry with
  host redaction. Responses follow the plain/`reply`/`error` rules above.
  External plugins calling `registerHostRoute` receive 422
  `plugin.extension_invalid`. Host routes exist only while the owning built-in
  is enabled and are removed on disable.
- `registerSettings(owner, {id, title, description?, order?, pageId})`
  registers a settings section backed by one of the plugin's Web pages. `id`
  matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique within the plugin
  (duplicate ids return 409 `plugin.extension_conflict`); `title` is required
  and trimmed non-empty; `description` is an optional string (trimmed, default
  `""`); `order` is an optional finite number (default 100); `pageId` matches
  the same id pattern and names a Web page registered by the same owner.
  Invalid values or an owner mismatch return 422 `plugin.extension_invalid`.
  Registration returns an idempotent disposer; `clearOwner`, plugin disable,
  removal or activation failure removes the owner's settings sections. The
  page reference is resolved at list time (not registration time): the page
  may be registered later, a missing page omits the section, and the
  referenced page's Web component (`web:<pageId>` or explicit `component`)
  must be enabled — disabling it hides the section, enabling it restores the
  section. Only active plugins' sections are listed. Settings are not
  components and do not appear in `PluginInfo.components`.
  `GET /api/ext/settings` (authenticated `read`; all four roles 200, anonymous 401)
  returns `{items: PluginSettingsInfo[]}` sorted by `order` ascending, then
  `pluginDisplayName`, `pluginName` and `id`; each item has 12 fields:
  `pluginId`, `pluginName`, `pluginVersion`, `pluginDisplayName`, `id`,
  `title`, `description`, `order`, `pageId`, `url`, `path` and `label`
  (the last three come from the referenced page). The plugin owns the settings
  UI and persistence; the host only lists sections and embeds the page URL in
  an iframe under the same sandbox/trust rules as plugin Web pages.

- `registerSlot(owner, {id, slot, title?, pageId?, roles?, description?})`
  registers a plugin slot contribution. `id` matches
  `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique within the plugin; `slot` is one
  of `run.detail.actions`, `run.artifact.renderer` or
  `job.settings.sections`; optional `title`/`description` are strings (trimmed,
  default `""`); optional `pageId` must reference a Web page already registered
  by the same owner; optional `roles` is the same strict `Role[]` allowlist as
  pages (empty = all authenticated roles, invalid/non-array → 422
  `plugin.extension_invalid`). Unknown slot kind, bad pageId or unknown page,
  bad id/roles, or a missing/invalid owner return 422
  `plugin.extension_invalid`; a duplicate id within the owner returns 409
  `plugin.extension_conflict`. Registration returns an idempotent disposer;
  clearing/disabling/uninstalling the owner removes its slots, unregistering a
  referenced page removes dependent slots, and disabling the referenced page's
  component or a role mismatch hides the slot from lists.

Contributions are grouped into components: extension Web pages default to
`web:<pageId>`, CLI commands to `cli:<name>`, and API/host routes to
`api:<first path segment>` after an optional `/api/` prefix (for example
`/api/jobs` → `api:jobs`, `/webhook/:token` → `api:webhook`); an explicit
`component` string groups related contributions (built-in jobs groups the
three public webhook routes under `api:webhooks`). Components are exposed in
`PluginInfo.components` and can be toggled per component. Each contribution
may also set `componentRequires?: string[]` with non-empty component ids
(deduplicated and sorted); invalid values fail registration with 422
`plugin.extension_invalid`. Dependencies merge declared ids with the default
rules: `web:<suffix>` requires `api:<suffix>` when the same plugin provides
it; `node:*` requires every `api:*` component of the same plugin; API and CLI
components have no default dependencies. `PluginInfo.components[].requires`
is the sorted list of required component ids. Disabling a `web`
component filters its pages from `GET /api/ext/ui`; disabling a `cli`
component filters its commands from `GET /api/ext/commands` and makes
`POST /api/ext/cli/...` return 404 `not_found`; disabling an `api` component
makes the matching `/api/ext/api/<pluginId>/*` routes and host routes return
404 `not_found`. Node definitions become `node:<code>` components and are
hidden from the node catalog and validation while disabled.

Component toggles are safety-checked in API order: disabling a component that
enabled components of active plugins require returns 409
`plugin.component_required_by` with `{name, component, dependents}` (including
same-plugin dependents, excluding the target itself, sorted, no cascade);
disabling a `node:*` component referenced by any published revision (all
`job_revisions`, including disabled jobs and history) or by a
`pending`/`running` run returns 409 `plugin.component_in_use` with
`{name, component, code, jobs, runs}` without terminating runs. Enabling a
component with missing, disabled or inactive required components returns 409
`plugin.component_dependency_unavailable` with
`{name, component, missing}`. Plugin-level disable/enable also respects
component dependencies (`plugin.required_by` with `componentDependents`;
`plugin.dependency_unavailable` with `componentMissing` and rolled-back
activation). See [api-contract.md](api-contract.md#plugin-components) for the
full error order and details.

Every registration returns an idempotent disposer. Registrations live in memory
and are scoped to the owner; the host claims the runtime id before activation,
removes every registration for that owner when the plugin is disabled, removed
or fails to activate (`clearOwner`), and rejects an id already claimed by
another active plugin or a built-in as `plugin.extension_id_conflict`. Invalid
owners or contributions fail with 422 `plugin.extension_invalid`; duplicate
page ids, CLI command names or extension API route method+path shapes within
one plugin, and duplicate host route method+path shapes across built-ins, fail
with 409 `plugin.extension_conflict` (parameter names do not affect route
conflict detection). During install or enable the host may report an activation
failure as 422 `plugin.activation_failed` with the cause in the message.
Plugins own any data they store; the extension registry is not persisted.

Web pages are served from the package's `web/` directory at
`/api/ext/assets/<pluginId>/*` and listed with `GET /api/ext/ui`. The console
adds a navigation entry per page and embeds `url` in an iframe with
`allow-scripts allow-same-origin allow-forms allow-popups allow-downloads` and
no referrer. The host never evaluates plugin JavaScript in the console
document itself. Because pages are same-origin and run with the signed-in
user's session, they can call `/api/ext/api/<pluginId>/*` under that user's
capabilities and CSRF rules; treat every installed plugin's UI as trusted code,
like its server code. Plugin-owned pages render inside an iframe and do not
inherit the console stylesheet; they must bundle self-contained assets and
follow the warm-paper visual language (palette, pill buttons, card radii,
orange focus ring, semantic badges, typography and modal rules in
`apps/web/DESIGN.md` §2.9, "Plugin-owned Web pages"), while keeping the page's
test IDs, API routes, copy and keyboard behavior. This is the mandatory visual
baseline for every new or changed Web page, including future plugin-owned
pages; plugin authors must not ship a separate visual theme. Assets are available only while the plugin is active and
has at least one registered page; the host serves only allowlisted MIME types
(`html`, `js`, `css`, `json`, `svg`, `png`, `jpg`, `jpeg`, `ico`, `woff2`,
`txt`) with `Cache-Control: no-cache`, rejects traversal and symlinks, and
returns 404 `not_found` otherwise. The Plugins page itself is admin-only
(other roles get the no-permission view); `GET /api/plugins` remains readable
by every authenticated role. In the console, the twelve built-in plugins
appear flat inside one collapsible 内置插件 group that starts collapsed on
every page load; other plugins render directly as a flat, always-visible list
with no separate heading or group, and an empty subtle note "还没有安装其他插件"
when none are installed. The summary reads "共 N 个插件（内置 M 个）" (plus
"，有插件暂不可用" on failures). The Settings page (`/settings`; legacy
`/system` redirects there preserving query/hash) is available to every
authenticated role owned by the always-active `@epscheduler/plugin-settings`
(`web:settings`, non-disableable) and available independently of admin; admin users see built-in system sections plus plugin sections, while
non-admin users see only plugin sections, default to the first plugin section,
and fall back to it when `?tab=info|users|audit` (or an unknown/hidden tab) is
given. With no plugin sections, non-admins see the `settings-empty` state
("暂无可配置的设置" / "目前没有可配置的插件设置。") and make no admin API
calls. External plugin pages referenced by active settings sections (matching
`pluginId` + `pageId`) are hidden from the main navigation only while the
Settings page is available and settings loaded successfully; on settings load
errors or while the Settings page is unavailable, external
navigation fails open. Direct `/ext/<pluginId>/<pageId>` routes and iframe
pages still work, unreferenced external pages remain in navigation, and
settings/extension-page caches refresh after plugin actions or user switches.
Plugin-provided account settings are reached via 设置 → 账号设置; this adds
no main-nav account entry and no database, key or account migration. See
[api-contract.md](api-contract.md#plugin-extensions) for the full HTTP rules.

### Extension slots and roles

`GET /api/ext/slots` (authenticated `read`; anonymous 401; all four roles
200; no query parameters) returns `{items: PluginSlotInfo[]}`. Each item is
`{pluginId, pluginName, pluginVersion, pluginDisplayName, id, slot, title,
description, pageId, pagePath, roles}`: `slot` is one of the three kinds,
`pageId` is `null` unless declared, `pagePath` is `/ext/<pluginId>/<pageId>`
or `null`, and `roles` is the normalized allowlist array (`[]` = all
authenticated roles). Only active owners' slots are listed; a slot with
`pageId` is omitted when the referenced page is missing, its page component
(`web:<pageId>` or explicit `component`) is disabled, or its page `roles`
disallow the caller; the slot's own non-empty `roles` must also include the
caller. Admin has no role bypass. Sorting is slot order
`run.detail.actions` → `run.artifact.renderer` → `job.settings.sections`,
then `pluginDisplayName`, `pluginName` and `id` (string comparison).

**Iframe protocol.** External slots are hosted same-origin in an iframe
(sandbox `allow-scripts allow-same-origin allow-forms allow-popups
allow-downloads`, `referrerPolicy="no-referrer"`). The frame URL is
`<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`; slots without a
`pageId`/`pagePath` are not mounted. After the iframe loads, the host posts
`{type: "eps:slot:context", slot, pluginId, jobCode, runSeq, context?}` to the
iframe with target origin `window.location.origin`. The iframe may post
`{type: "eps:slot:action", slot?, pluginId?, pageId?, action, payload}` back;
when present, optional `slot`/`pluginId`/`pageId` must match the slot (page
match is enforced when the slot has a page). Supported actions:

- `rerun-node` — payload `{nodeKey: string (non-empty), params?: object}`;
- `open-url` — payload `{url: string}` restricted to absolute `http:`/`https:`
  URLs;
- `navigate` — payload `{path: string}` restricted to a safe internal path
  (starts with a single `/`, not `//`, no backslash or control characters,
  at most 2000 characters).

The host accepts slot messages only when `event.origin` equals
`window.location.origin` and `event.source` is the current iframe's
`contentWindow`; unknown actions, wrong slot/plugin/page, invalid payloads and
malformed messages are ignored. Built-in React contributions (`artifact-card`
for `run.artifact.renderer`, `node-rerun-actions` for `run.detail.actions`)
share the same slot kind semantics and are rendered directly. The Web console
currently mounts external/built-in slots for `run.detail.actions` and
`run.artifact.renderer` on the run detail page; `job.settings.sections` is
recognized, validated, role-gated and listed by `GET /api/ext/slots` (with
protocol definitions), but has no host mount point yet.

### Built-in plugins

The server composition root registers in-memory plugins through
`ctx.plugins.registerBuiltin(input)`. `input` has fields `name`, `version`,
`displayName`, `description`, `permissions`, `nodes`, and optional `canDisable`,
`component`, `config`, `order`, `requires` and `components`:

- `canDisable` (default `false`) allows `enable`/`disable` through the plugin
  API. Built-ins with `canDisable: false` reject `enable`, `disable`,
  `rollback` and `remove` with 409 `plugin.builtin_readonly`; with
  `canDisable: true` only `enable`/`disable` are allowed, while `rollback` and
  `remove` still return 409 `plugin.builtin_readonly`. Enable/disable state of
  `canDisable: true` built-ins is persisted in `builtin_plugin_state`
  (migration v2); built-ins never write to `plugins`/`plugin_versions`, a
  missing state row means enabled, `canDisable: false` built-ins ignore stored
  state, and the user's choice is restored after a restart.
- `requires` is an optional array of plugin ids (derived ids) that must be
  active before this built-in can be enabled. Enabling with missing active
  dependencies returns 409 `plugin.dependency_unavailable` with details
  `{name, requires, missing}`; disabling a built-in that active plugins require
  returns 409 `plugin.required_by` with details `{name, id, dependents}` and
  never cascades. External packages may declare the same ids under manifest
  `epscheduler.requires`; active external dependents also block disabling a
  built-in target. Plugin-level enable/disable also honors component
  dependencies: disabling with enabled components of other active plugins
  requiring its components returns `plugin.required_by` with
  `componentDependents: [{plugin, component}]`; enabling validates enabled
  components after activation and returns `plugin.dependency_unavailable`
  with `componentMissing` and rolls back on failure.
- `component` is an optional Cordis plugin (function or `{apply}` object)
  loaded by the plugin manager. `config` is an optional object merged with
  `{epsPlugin: runtimeInfo}` when applying the component; built-in runtime
  info carries `builtin: true`, its derived id, and the host data directory as
  `dir`/`dataDir`. On `init()` and `enable()` the component is applied in a
  child fiber; on `disable()` the fiber is disposed and all of its
  registrations (Web pages, slots, extension routes, CLI commands, host routes,
  settings sections and id claim) are cleared. Without a component the built-in is metadata-only (the
  host has already loaded it).
- `order` is a finite number sorting built-ins in `GET /api/plugins` (lower
  first, default 1000, registration order breaks ties). Built-ins are listed
  before installed external plugins, which are sorted by package name.
- `PluginInfo` has 17 fields; plugin groups in the Web list are a fixed UI
  presentation (one built-in group and a flat third-party list), not plugin
  metadata.
- `components` is an optional array of static component declarations
  `{id, type, label, canDisable?, requires?}` (for example compiled Web pages).
  The resulting `PluginInfo.components` merges these declarations,
  `node:<code>` entries from the node catalog and inferred extension
  components, sorted `node` → `web` → `api` → `cli` then by id ascending; each
  component includes the sorted `requires` ids.

Built-in entries appear as `PluginInfo` with `builtin: true`, `source: null`,
`activeVersion: version`, `installedVersions: [version]`, current
`enabled`/`status` (default enabled/active), `canDisable` and `requires` as
declared. They are not
written to `plugins` or `plugin_versions`; only the enable/disable state of
disableable built-ins is stored in `builtin_plugin_state`. Registering an
invalid definition returns 400 `invalid_request` with `details.issues`;
registering the same name twice returns 409 `plugin.builtin_conflict`;
registering a built-in name that is already installed returns 409
`plugin.builtin_name_reserved`; a derived plugin id already used by another
built-in or active plugin returns 409 `plugin.extension_id_conflict`.
Installing an external package with a built-in plugin's package name returns
409 `plugin.builtin_name_reserved`.

Component-level state is separate from plugin-level state: `canDisable: true`
components persist enable/disable in `plugin_component_state` (migration v3:
`plugin_name`, `component_id`, `enabled`, `updated_at`; primary key
`(plugin_name, component_id)`; no row means enabled), while
`canDisable: false` components stay enabled and ignore stored state. Parent
plugin disable preserves component rows and the saved state applies again on
enable or restart; toggling a component never unloads the parent plugin
(`syncRuntimeComponents` pushes disabled ids into the extension registry and
node registry). The v3 migration is idempotent and relabels an old v3
"account providers" row in place while leaving legacy tables untouched;
migration v4 adds job resources and migration v5 adds job ownership/authorizations while component gating itself remains on v3.
Inferred extension components are refreshed from
live registrations while a plugin is active (external fiber or built-in
fiber), and a fresh set — including an empty set — replaces the cache so
removed/renamed components after upgrade or rollback do not remain as stale
ghosts; inactive owners retain the last observed cache so a disabled parent
keeps its component list and persisted state visible.

Requires merge declaration ids with the default inference: `web:<suffix>`
requires `api:<suffix>` when the same plugin provides it, and `node:*` requires
every `api:*` component of the same plugin; API/CLI components default to `[]`.
The built-in matrix is: assets `web:files` → `['api:assets']`; jobs `web:jobs` → `['api:jobs']`,
`web:job-editor` → `['api:assets', 'api:catalog', 'api:jobs']`, API groups
`[]`; runs `web:runs` and `web:run-detail` → `['api:runs']`, `api:runs` `[]`;
backfill `web:batch-runs` → `['api:backfill']`, `api:backfill` `[]`, plugin
`requires: ['jobs', 'runs']`; alerts `web:alerts` → `['api:alerts']`,
`api:alerts` `[]`; catalog `web:catalog` → `['api:catalog']`, `api:catalog` `[]`;
admin has no `web:system`, only `api:audits`/`api:users` `[]`; assets
`api:assets` `[]`; backfill, alerts and settings plugins are separate; plugins
`web:plugins` `[]`; settings `web:settings` (`canDisable: false`) `[]`;
general's thirteen `node:*` components `[]`; nodes and scheduler have no
components. The default static Web components are assets `web:files`
("文件管理"), jobs `web:jobs` ("作业列表") and `web:job-editor` ("在线编辑器"),
runs `web:runs` ("运行历史") and `web:run-detail` ("运行详情"), backfill
`web:batch-runs` ("批量运行"), alerts `web:alerts` ("告警中心"), catalog
`web:catalog` ("节点目录"), plugins `web:plugins` ("插件管理", `canDisable:
false`) and settings `web:settings` ("设置", `canDisable: false`);
built-in API components are assets `api:assets`, jobs
`api:jobs`/`api:transfer`/`api:webhooks`, runs `api:runs`, backfill
`api:backfill`, alerts `api:alerts`, catalog `api:catalog`, and admin
`api:users`/`api:audits`.
Component disable/enable is protected by dependency and in-use checks
(`plugin.component_required_by`, `plugin.component_dependency_unavailable`,
`plugin.component_in_use`), and plugin-level toggles also consider component
dependencies; see
[api-contract.md](api-contract.md#plugin-components) for the component toggle
API, error order and gating rules.

A disabled built-in releases its derived plugin id. An external package with a
different package name but the same derived id (for example
`@acme/plugin-jobs` → `jobs`) can then be installed and activated; the list
shows the disabled built-in and the active external plugin side by side, and
that state survives a restart. The replacement only takes over extension
contributions for that id: its `/api/ext/api/<id>/*` routes, `/ext/<id>/*`
pages and `eps ext` CLI commands; it cannot take over the built-in host routes
or compiled console pages — being disableable / replaceable on the extension
surface does not mean the built-in as a whole can be replaced. Installing a
same-id external package while the built-in is enabled returns 409
`plugin.extension_id_conflict` and keeps the failed install record
(`status: "failed"`, `enabled: false`, removable) for a later retry; enabling a
built-in while an active external plugin owns its id also returns 409
`plugin.extension_id_conflict` with details `{name, id, owner}`.

The default built-ins are:

- `@epscheduler/plugin-general` (id `general`, "通用节点", version `1.2.2`,
  order 0, `canDisable: false`): metadata for the thirteen `general.*` nodes and
  permissions `subprocess` and `network`. The server composition root loads
  its component itself and registers the built-in metadata.
- `@epscheduler/plugin-nodes` (id `nodes`, "节点注册表", order 10,
  `canDisable: false`, `requires: []`): the `nodesPlugin` component; provides
  the node registry service (`ctx.nodes`).
- `@epscheduler/plugin-assets` (id `assets`, "代码资源", order 20,
  `canDisable: true`, `requires: []`): the `assetsFeaturePlugin` component
  with `dir: assetsDir`; provides `ctx.assets` (legacy shared scope) and the
  per-user `/api/assets/code` (`GET`/`PUT`/`DELETE`) and
  `/api/assets/code/files` (`GET`) routes, and declares `web:files`
  (文件管理, requires `api:assets`).
- `@epscheduler/plugin-jobs` (id `jobs`, "作业管理", order 30,
  `canDisable: true`, `requires: ['nodes', 'assets']`): the `jobsFeaturePlugin`
  component with `{hostVersion, defaultTimezone}`; provides `ctx.graph`,
  `ctx.jobs` and `ctx.jobResources`, and registers the job, revision,
  validate, publish, rollback, job-resource, copy, archive, export/transfer-
  import and public webhook routes (static archive routes precede
  `/api/jobs/:code`).
- `@epscheduler/plugin-runs` (id `runs`, "运行与历史", order 40,
  `canDisable: true`, `requires: ['nodes', 'assets', 'jobs']`): the
  `runsFeaturePlugin` component with `{hostVersion}`; provides `ctx.runner` and
  registers `POST /api/jobs/:code/runs` plus `/api/runs*`; `web:runs` and
  `web:run-detail` require `api:runs`. `ctx.secrets`/`ctx.process` are
  root-bootstrapped, not owned by runs.
- `@epscheduler/plugin-backfill` (id `backfill`, "批量运行", order 45,
  `canDisable: true`, `requires: ['jobs', 'runs']`): `backfillFeaturePlugin`;
  provides `ctx.backfill` and registers `/api/jobs/:code/backfill*` and
  `/api/backfills*`; components `web:batch-runs` (requires `api:backfill`) and
  `api:backfill`. Persists records/items in SQLite (`backfill_records`/
  `backfill_items`, idempotent creation, no new migration version of its own;
  migration v4 adds job resources and migration v5 adds job ownership/authorizations, so `schema_migrations` includes
  `[1, 2, 3, 4, 5]`), recovers interrupted `running`
  batches on startup as `failed` (`pending` items `cancelled`), keeps old
  records beyond the 50-record list window, and audits terminal batches via
  `backfill.finish` plus `backfill.complete`/`backfill.failed`/`backfill.cancel`.
- `@epscheduler/plugin-alerts` (id `alerts`, "告警中心", order 47,
  `canDisable: true`, `requires: []`): `alertsFeaturePlugin` with `dataDir`;
  provides `ctx.alerts` (provider registry, aggregate reads/freshness, ack
  dispatch; default `watchdogFile` provider), `/api/alerts*`, and the built-in
  `alerts.notify` alert node (multi-channel sending with fixed platform copy,
  `scopes: ["flow","hook"]`, `runInTestMode: true`); components
  `node:alerts.notify` (requires `api:alerts`), `web:alerts` and `api:alerts`.
- `@epscheduler/plugin-scheduler` (id `scheduler`, "调度器", order 50,
  `canDisable: true`, `requires: ['jobs', 'runs']`): the `schedulerPlugin`
  component with `{tickMs, disabled}`; provides scheduling, self-starts its
  ticker when enabled, restarts on re-enable and stops on dispose; has no HTTP
  routes. v1 has no custom `ScheduleProvider` SPI: schedules are fixed to the
  built-in `manual`, `cron`, `interval` and `date` kinds; adding another kind
  requires modifying the built-in scheduler and schema.
- `@epscheduler/plugin-catalog` (id `catalog`, "节点目录", order 60,
  `canDisable: true`, `requires: ['nodes']`): the `catalogFeaturePlugin`
  component; registers `/api/nodetypes*` and `/api/runtime-environments`.
- `@epscheduler/plugin-plugins` (id `plugins`, "插件管理", order 70,
  `canDisable: false`, `requires: []`): metadata-only control-plane entry; the
  plugin management API remains in the kernel.
- `@epscheduler/plugin-settings` (id `settings`, "设置", order 75,
  `canDisable: false`, `requires: []`): metadata-only Settings shell providing
  `web:settings` (non-disableable), independent of admin.
- `@epscheduler/plugin-admin` (id `admin`, "系统管理", version `1.0.0`, order 80,
  `canDisable: true`, `requires: []`): the `adminPlugin` component, which
  registers only the user and audit host routes (`/api/users*`,
  `/api/system/audits`; components `api:users`/`api:audits`, no `web:system`).
  Disabling removes only those APIs; the Settings page remains available.

`GET /api/plugins` requires `read` (every authenticated user; anonymous
requests return 401); all other plugin management endpoints require `admin`.
The response includes `source` and `error` for every plugin, so plugin
metadata and error text must not contain secrets. Compiled-in Web console
pages and CLI command modules are separate from extension registrations:
`apps/web` ships the jobs (including the job editor), runs, backfill, alerts,
catalog, assets/files, plugins and settings pages; admin has no compiled page
or `web:system` component. `apps/cli` ships the `jobs` (job), `runs` (run),
`catalog` (nodetypes) and `plugins` (plugin) modules; their metadata display
names are English (`Jobs`, `Runs`, `Catalog`, `Plugins`). Server-side
`registerWebPage`, `registerSlot`, `registerApiRoute`, `registerCliCommand`,
`registerHostRoute` and `registerSettings` contributions follow the extension
runtime rules above. See
[architecture.md](architecture.md#web-and-cli-shells) for the Web and CLI
layout and [api-contract.md](api-contract.md#plugins) for the HTTP shapes.

### Job-scoped resources

Jobs expose a job-scoped resource tree addressed by immutable job code in
addition to personal shared assets. The host resource service (core
`eps-job-resources`, wired by the jobs built-in) stores draft metadata and
immutable revision snapshots; plugin code only reads through the injected
resolver. The contract is:

- Configuration values use `job://<relative-path>` for job resources (for
  example `job://jobs/etl.py`, `job://scripts/task.py`,
  `job://files/config.json`); unprefixed paths remain personal shared
  resources resolved via `userAssets ?? assets`. `job://` is valid only in a
  job context (draft validation, publish, hooks and job nodes);
  missing/foreign job context rejects with `job_asset_unavailable`.
- `NodeExecutionContext` and hook contexts expose optional
  `jobAssets?: JobAssetsService` for the run:
  `{ jobCode, root, readOnly: true, resolve(relativePath): string }`.
  `resolve()` validates safe relative paths, rejects symlink escapes and
  missing files with `JobAssetError` codes (`invalid_asset_path`,
  `job_asset_not_found`). SDK exports `JobAssetsService`, `JobAssetError`,
  `isJobAssetRef`, `parseJobAssetRef` and `assertSafeJobAssetPath`.
- Built-in `general.code` (`module_path`), `general.script` (`path`),
  `general.file_list` (`dir`) and `general.file_read` (`path`) accept
  `job://`. `general.file_write` rejects `job://` with
  `job_resource_read_only` (validation issue and runtime error); a run
  request surfaces 422 `validation_failed` with that issue. `general.command`
  keeps shared `ctx.assets` for relative `cwd`. Nodes that do not consume
  `jobAssets` keep their old behavior.
- Test runs/test retries inject a draft resolver (`resourcesFrom: "draft"`);
  real runs, scheduler/webhook, retries, reruns and backfill inject the
  latest published revision snapshot (`resourcesFrom: "revision"`; legacy
  revisions with no resources and no `job://` refs use `"none"`). Missing or
  corrupt snapshots fail with `job_resource_missing` and never fall back to
  the draft/personal files. Hooks use the same run resolver; subjobs resolve
  their own job scope, never the parent's resolver.
- Resource limits are 2,000 files, 512 KiB/file, 32 MiB/job, 12 segments and
  240 characters, strict UTF-8 text without NUL, no symlink traversal or
  unsafe Windows names. `resourcesDigest` is SHA-256 over sorted
  `<path>\0<sha256>\n` lines and contributes to rerun node reuse. Mutating
  resource operations, draft saves, publish, rollback, delete, copy, migrate
  and import are serialized by a per-job async FIFO mutex; published
  snapshots are read-only.
- Host API/lifecycle (resource CRUD, migrate, copy, export/import bundle,
  delete archive/restore, publish/rollback) belongs to the jobs host routes;
  see [job-resources.md](job-resources.md) and
  [api-contract.md](api-contract.md#job-scoped-resources) for the full
  contracts, permissions, error codes and audits. Plugins must not write
  `job://` paths or attempt to bypass the read-only resolver.

## 5. Node definitions

A plugin injects `nodes` and registers node types through
`ctx.nodes.register(definition)`. Registration returns a disposer;
`ctx.effect` is the preferred form. A node definition contains:

- identity: `code`, `category`, `displayName`, `description`, optional
  `version` and optional `docs` Markdown;
- `configSchema`: JSON Schema draft-07 subset for the node configuration
  (no remote `$ref`, no custom code keywords);
- `outputs` or `outputsFromConfig(config)`: produced keys, the latter taking
  precedence when present;
- `sideEffects`: whether a real run changes external state;
- `scopes`: optional `("flow" | "hook")[]`; omitted means both for
  compatibility. Flow nodes require `"flow"` and hooks require `"hook"`;
  validation and the runner reject disallowed placements;
- `runInTestMode`: when `true`, test runs execute `execute` for real instead of
  dry-run/skip and may trigger the node as a hook; defaults to `false`;
- optional `validate(config, ctx)`, `dryRun(config, ctx)`, `execute(input, ctx)`.

`execute` returns the node's output object or value and receives the
interpolated config, unified parameters, ancestor namespaces, logger, process
and secrets services, and an `AbortSignal`. The test channel runs `dryRun`
instead when provided: pure nodes execute normally and return real outputs;
side-effecting nodes return a preview and skip the side effect. A `dryRun`
result with `ok: false` fails the node. A dry run that skips side effects must
still return the data needed by downstream pure nodes. Nodes with
`runInTestMode: true` are the explicit exception: test runs call `execute`
instead. Hooks are skipped in test mode unless their node declares this flag;
cancellation and shutdown never trigger hooks.

Every execution context includes optional `runInfo`: `{jobCode, jobName,
runSeq, mode, triggerType, source}` where `source` is either
`{kind: "node", nodeKey, title, typeCode}` or
`{kind: "hook", event: "on_success" | "on_failure", title, typeCode}`. Hook
contexts also include `outcome: {status: "success" | "failed", failedNodes:
[{nodeKey, title}]}`. Alert nodes use this snapshot for fixed platform copy;
the snapshot never includes resolved secrets.

For the Web console, `configSchema` properties may carry non-validating UI
hints. `x-hidden: true` keeps a legacy field stored without rendering it; its
value is preserved and server validation errors for the hidden field are still
shown. `x-widget: "remote-select"` with `x-options-url` renders a generic
remote dropdown. `x-options-url` must be a same-origin relative path (starts
with `/`, not `//`, no backslash); the form issues a `GET` with the session
cookie and expects `{items: [{value, label}]}`. `x-empty-text` overrides the
default empty-state text; optional `x-empty-link` and `x-empty-link-label` add
a same-origin link. Loading errors offer a retry. A current value that is not
returned by the options is kept as a disabled "option unavailable" entry and
is never silently cleared. `description` is detailed technical documentation
for agents/API/CLI and is never rendered in the Web form or its tooltips. An
optional string extension `x-help` provides actionable, concise tooltip
guidance (format, example, default or consequence), a single line typically
at most 60 characters rather than a paragraph, shown next to the field label
as an info icon with a Tooltip on hover and keyboard focus; optional short
`placeholder` values give inline examples, while required markers, validation
errors and loading states stay inline. The thirteen general nodes provide 99
`x-help` entries (97 definitions; shared language/runtime hints counted on both
code and script) while full `description` text is preserved. External
plugins add `x-help` when they want Web hints. These hints
do not change JSON Schema validation.

Validation and execution contexts also carry `userId`: a generic effective
identity for plugin-side permission and credential checks. Validation and test
runs use the acting user (the operator validating or publishing, the test
initiator, or the retrying user for test retries); real runs use the publisher
of the latest published revision (`created_by`), including scheduled and
webhook triggers. `userId` is undefined for non-user actors (scheduler,
webhook, unknown) and plugins MUST treat it as optional. Execution contexts
also expose optional `userAssets`: test runs and retries use the initiating
user, while real runs and retries (manual, scheduler, webhook and
retry-failed) use the latest published revision's publisher (`created_by`),
regardless of trigger; hooks use the same run identity. `general.code` and
`general.script` resolve via `ctx.userAssets ?? ctx.assets` and MUST NOT fall
back to legacy/shared assets when `userAssets` is provided but the file is
missing or the scope unavailable (job-scoped `job://` reads instead use the
run's `jobAssets` resolver; see [Job-scoped resources](#job-scoped-resources)); an unavailable scope (undefined/deleted
publisher) throws `asset_owner_unavailable` and fails safely. Only code/script
personal assets are isolated; other nodes (for example `general.command`
`cwd`) and legacy `ctx.assets` consumers keep using the shared root. Tests
never see another user's files. Plugins that provide account-like features
store and encrypt their own data and enforce any ownership or isolation rules
using `userId`.

Node type codes and existing config-field semantics are compatibility surface.
Renaming a node code requires a new code; changing the meaning of an existing
field requires a major plugin version and a migration note.

The built-in `general.code` (entry function in a module) and
`general.script` (script file) nodes select their runtime with a `language`
field (`python`, `javascript`, `typescript`) and an optional `runtime`
command (see `GET /api/runtime-environments` and `EPS_RUNTIME_ENVS`). The
language enum and runtime adapters are extensible; adding a language must
keep omitted `language` meaning `python` and must validate the file
extensions/config for that language. Other plugins contributing execution
nodes should follow the same rule: a node's name/description must make its
supported runtimes clear, and a multi-language node must expose an explicit
language selector rather than silently assuming Python.

The Web inspector for the built-in `general.code` and `general.script` nodes
hides the raw `module_path` / `path` input and shows a 代码文件 / 脚本文件
section with the current file (filename and logical path) or empty state,
plus 上传文件, 选择已有文件, 在线编辑 and scope/migration controls for users
who can edit the job; read-only roles see only the current file or empty
state and no actions. The underlying config still stores `module_path` (code)
or `path` (script), so API, CLI and agent schemas are unchanged.

Node editor upload, picker and online editing default to the current job
scope and write `job://jobs/<basename>` (code) or
`job://scripts/<basename>` (script); a scope switch to 我的共享 uses
unprefixed personal files. Legacy unprefixed refs show a compatibility badge
and explicit migration (preview/confirm rewrite via
`POST /api/jobs/:code/resources/migrate`), never automatic migration. Inside
the job scope, any safe UTF-8 text extension is accepted (up to 512 KiB,
without NUL) and edit targets are fixed logical `job://` paths; personal
uploads keep the node-language extension rule. The asset editor keeps
SHA-256 conflict protection and unsaved-edit confirmation; job-resource copy
explains draft vs published-snapshot semantics, while personal files keep
their immediate-effect behavior. The file picker uses
`GET /api/jobs/:code/resources/files` in job scope and
`GET /api/assets/code/files` in personal scope (read capability, own files
only).

The 文件管理 page (`/files`, owned by assets builtin through `web:files`
requiring `api:assets`) has two roots: **作业资源** lists jobs and lets
editor/admin browse each job's tree, upload/edit/delete any safe UTF-8 text
file (viewer/operator can browse but see no write actions; the server rejects
unauthorized writes); **我的共享** keeps the personal directory tree and
upload/edit/delete behavior with existing personal limits. Personal code
assets remain per-user (`users/<userId>/` via optional
`NodeExecutionContext.userAssets`; prefixed paths never appear in configs or
API responses), with test runs using the initiator's files and real
runs/hooks using the latest revision publisher's files. Job resource
execution instead uses the run's draft/snapshot `jobAssets` resolver (test
draft, real latest published revision, legacy `none`; missing snapshot →
`job_resource_missing`). A missing/deleted publisher still fails safely with
`asset_owner_unavailable` and never falls back to legacy/shared assets. Files
are read at run time, so saved changes apply to later runs including
published jobs. Legacy base-root files are copied once at startup to eligible
existing personal roots (admin/editor or revision publishers) using
`.legacy-assets-migrated-v1`; this legacy-copy step adds no database
migration (migration v4 is the job-resource schema and v5 is the job-ownership/authorization schema). See
[job-resources.md](job-resources.md) and
[api-contract.md](api-contract.md#code-assets) for storage, endpoints and
limits.

## 6. Release index

Each GitHub Release is a release train and attaches `eps-plugins.json` plus
every tarball it lists:

```json
{
  "format": 1,
  "release": "2026.12.0",
  "commit": "<full git commit>",
  "plugins": [
    {
      "name": "@acme/eps-plugin-warehouse",
      "version": "1.2.0",
      "displayName": "Warehouse nodes",
      "description": "Lookup nodes for Acme Warehouse",
      "tarball": "acme-eps-plugin-warehouse-1.2.0.tgz",
      "sha256": "<64 lowercase hex characters>",
      "engines": { "epscheduler": ">=1.0.0 <2" },
      "apiVersion": 1,
      "permissions": ["subprocess", "network", "secrets:warehouse"],
      "nodes": [{ "code": "acme.warehouse.lookup", "displayName": "Warehouse lookup" }]
    }
  ]
}
```

- `format` MUST be `1`. `commit` MUST be the full commit SHA of the release
  tag. `release` is the release train version.
- Package names MUST be unique within an index. `name` selects a package.
- Tarballs are npm-pack style archives with a top-level `package/` directory.
  They are deterministic build outputs and contain no install scripts.
- `sha256` is the lowercase SHA-256 of the exact tarball bytes.

The release tag and commit are part of the resolved identity. The host verifies
that the fetched release's commit matches the confirmed commit and that the
index commit matches it. Checksums protect against corruption and substitution
between resolve and install; they are not signatures.

### Local release pipeline

`scripts/release-plugin.mjs` is a dependency-free Node.js script that builds
one package into a deterministic offline bundle and can optionally deploy it
through the admin API. Run it directly with `node` (no package install or
`packages/plugin-tooling` build is required):

```bash
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo
node scripts/release-plugin.mjs --package examples/demo-plugin --release 0.1.0 --out /srv/eps-bundles/demo \
  --deploy --server https://eps.example.com --token-file /secure/eps-token --activate
```

- A release is refused when the package directory or the script itself has
  dirty, staged or untracked git files; `--allow-dirty` skips that check
  explicitly. The package manifest, entry targets, `epscheduler` metadata,
  non-empty node catalog, README version references (including
  `README.zh-CN.md` when present) and the `files` allowlist are validated
  before packing.
- The tarball is deterministic (sorted paths under `package/`, `mtime=0`,
  `uid=gid=0`) and `eps-plugins.json` follows the format above with the git
  commit of `HEAD`. `--check-only` validates and computes the same digest
  without writing artifacts.
- `--deploy` resolves the offline bundle, verifies the server-returned
  commit/release/version/digest/node catalog, installs with confirmation and
  the expected commit and digest, and with `--activate` switches to the target
  version through the rollback endpoint and verifies `activeVersion`,
  `status`, `enabled` and the node catalog from `GET /api/plugins`. Any
  failure after installation attempts to restore the previously active
  version (or deactivate a first-time activation) and reports the outcome;
  the token file contents are never printed. The bundle path is resolved on
  the server, so it must be readable by the server process.

## 7. Installation flow

1. Resolve a canonical GitHub URL `https://github.com/<owner>/<repo>` with an
   optional release tag/ref. The host rejects other schemes, hosts, ports,
   userinfo, IP literals and credentials in URLs. Credentials come only from
   `EPS_GITHUB_TOKEN` or the server's git credential helper and are never
   persisted or logged. Redirects never carry the token.
2. Fetch the release assets and validate the index, package names, engines,
   API version and static catalog. Return candidates with release tag,
   authoritative commit and each candidate's tarball name and SHA-256.
3. The operator explicitly confirms one package. The install request carries
   the confirmed `expected.commit` and `expected.sha256`.
4. Re-fetch or reuse the immutable resolved release, verifying commit,
   index/package/tarball digest and manifest consistency before activation.
   A changed release fails with a digest or release mismatch.
5. Extract to a fresh temporary directory, then atomically move to an
   immutable versioned directory. Reject absolute paths, `..`, backslashes,
   symlinks, hard links, device files, reserved Windows names, more than 512
   files, a path longer than 240 bytes, a single file over 32 MiB or a total
   uncompressed size over 64 MiB.
6. Activate in a child Cordis fiber with a timeout. Verify registered node
   codes exactly match the static catalog and no code collides with another
   active provider. A failed activation is recorded with its error; other
   plugins and the host keep running.
7. After activation, validate the package's plugin-level `requires` and the
   `requires` of its enabled components. A missing dependency deactivates the
   plugin (no extensions/nodes remain exposed), returns 409
   `plugin.dependency_unavailable` with
   `{name, requires, missing, componentMissing?}`, and retains the install
   record as `status: "failed"`, `enabled: false`, `active_version: null`
   (removable; the same applies to `install-bundle` and `install-upload`
   whenever they activate the package). An already active version is never
   switched silently, so a newly installed inactive version is not validated
   until enabled or rolled back.

Installed versions are immutable. Installation does not switch an already
active version silently; the operator enables or rolls back explicitly.
Disabling, switching or removing a plugin is refused while an active or queued
run uses its nodes. Removing a package referenced by any published revision is
refused; disabling it is allowed with an explicit effect on those jobs.

Rollback activates the target version and validates plugin-level and enabled
component dependencies; on failure it deactivates the target, restores the
previous active version when one exists (otherwise leaves the plugin failed),
and returns 409 `plugin.dependency_unavailable` without exposing the failed
target's routes/pages. On startup (`init`), persisted external plugins are
validated after activation: missing plugin/component dependencies mark them
`enabled: false`, `status: "failed"`, `active_version: null` with the error
message; they are retried in multiple rounds as other external plugins load
until a full round makes no progress (multi-level reverse-ordered dependency
chains converge), and unresolved plugins remain failed/disabled. Active built-in
components that persist as enabled but require missing components are
automatically disabled by writing `enabled=0` to `plugin_component_state`
(migration v3). Migration v4 adds job resources and migration v5 adds job ownership/authorizations; component gating itself remains on v3.

## 8. Private and offline installation

Private repositories use server-side read credentials as described above.
The API and logs must not echo tokens or private repository contents beyond
the selected package metadata.

An offline bundle is a directory (or deterministic `.tgz`/`.zip` of that
directory) containing `eps-plugins.json` and the referenced tarballs.
`eps plugin fetch` creates it on a connected machine. On the target,
`eps plugin install-bundle <path>` sends the server-local path to the
admin-only install endpoint, which performs the same index, commit, digest,
manifest, extraction and activation checks as GitHub installation. The web
console can also upload a local `.zip`/`.tgz`/`.tar.gz` offline bundle;
`POST /api/plugins/resolve-upload` stages it and
`POST /api/plugins/install-upload` installs a selected package after operator
confirmation. Upload archives obey the same entry-count, path, type and size
limits as plugin tarballs (512 entries / 240-byte path / 32 MiB per file /
64 MiB total; 64 MiB upload limit). No GitHub access or token is needed on the
target.

## 9. Versioning and revision pins

- Plugin packages follow semver. The host version and plugin API version are
  checked independently.
- Each job revision pins every provider actually used by its nodes and hooks:
  `name -> { version, sha256? }`, plus the host version. Built-in node packs are
  pinned by version; installed packages also carry the tarball SHA-256.
- A run of a revision whose pinned provider version/hash is not active is
  refused with a blocking error. Revalidate and republish, or roll back the
  plugin. Installed but unused plugins never block a run.
- Installing or enabling a package that registers a node code already owned by
  another active plugin fails without disturbing the existing provider.
