# @epscheduler/plugin-tooling

English | [简体中文](README.zh-CN.md)

Authoring toolkit for EPScheduler plugins: manifest/release-index validation, deterministic tarball packing and safe extraction, SHA-256, release builds, and a plugin contract-test helper. Zero runtime dependencies (`@epscheduler/sdk` is imported for types only and erased at compile time).

```bash
pnpm --filter @epscheduler/plugin-tooling typecheck
pnpm --filter @epscheduler/plugin-tooling test
pnpm --filter @epscheduler/plugin-tooling build
```

## CLI

After building, two bins are available (both point to `dist/cli.js` and dispatch by invocation name/subcommand):

```bash
# Validate a package.json plugin manifest (defaults to the current directory; --engine overrides the host version, defaulting to $EPS_VERSION or 1.0.0)
eps-plugin-check [dir] [--engine 1.0.0] [--json]
eps-plugin-check manifest [dir]

# Validate a single tarball (safety, manifest, digest)
eps-plugin-check tarball <file.tgz> [--sha256 <hex>] [--engine 1.0.0] [--json]

# Validate a release directory/index: index structure + each tarball digest + manifest consistency + missing/unlisted tarballs
eps-plugin-check index <eps-plugins.json|dir> [--engine 1.0.0] [--json]

# Pack a release: discovers plugin packages (a root package.json with epscheduler, or packages under plugins/builtin/* and plugins/external/*; legacy packages/* and plugins/* are also scanned)
eps-plugin-pack --repo <dir> [--package <relative-dir>]... --out <outDir> --release <name>
                [--commit <40-hex>] [--engine 1.0.0] [--clean] [--json]
```

When invoking the script directly, pass the subcommand (or use the bin name `eps-plugin-pack`): `node dist/cli.js pack --repo <dir> --out <outDir> --release <name>`.

- `--clean` removes old `*.tgz` files and `eps-plugins.json` from the output directory only after every package has validated/packed successfully (other files are untouched).
- Without `--commit`, the commit is read via `git -C <repo> rev-parse HEAD`; non-git directories must pass an explicit 40-character commit.
- Package discovery checks a root manifest with an `epscheduler` block first; otherwise it scans `plugins/builtin/*`, `plugins/external/*` and (for compatibility) legacy `packages/*` and `plugins/*`, keeping only directories whose `package.json` declares `epscheduler` (names sorted within each parent directory).
- Release artifacts: `<scope-name>-<version>.tgz` (for example `@acme/eps-plugin-warehouse` → `acme-eps-plugin-warehouse-1.2.0.tgz`) and `eps-plugins.json`. An offline bundle / set of release assets is "the index plus the tarballs it lists".

## Library API

Everything is exported from the package root. Validator functions return `ValidationIssue[]` (`{ level: 'error' | 'warning', code, message, path? }`) and do not throw; `assertValidManifest` / `inspectTarball` / `extractTarballSync` / `buildRelease` etc. throw `PluginKitError` on errors (`error.issues` holds the structured issue list).

### Manifest (manifest.ts)

```ts
validateManifest(manifest, { engineVersion?, checkLifecycleScripts?, checkRuntimeDependencies? }): ValidationIssue[]
checkCompatibility(manifest, { engineVersion, apiVersion? }): ValidationIssue[]
assertValidManifest(manifest, options?): ValidatedPluginManifest
readPluginManifest(packageDir, options?): ValidatedPluginManifest
resolveRootExportTarget(exportsField): string | null
verifyRegisteredNodes(manifest, [{ code, displayName? }]): ValidationIssue[]
```

What is validated:

- Package name (lowercase npm package name, optionally `@scope/`), semver `version`, `type: "module"`, and `exports["."]` pointing at a `.js`/`.mjs` entry that starts with `./` and stays inside the package directory.
- `engines.epscheduler` is required and must be a valid semver range; when `engineVersion` is passed, compatibility is checked too (`checkCompatibility` returns `incompatible-engine` / `incompatible-api-version`).
- `epscheduler.apiVersion` must be `1`; `displayName` non-empty; `description` a string; `nodes` may be omitted or empty; when present, codes must be valid and unique and displayNames non-empty.
- `permissions` are **display-only free-text disclosure labels** (only non-empty strings are required; duplicates produce a warning). They are not executable permissions, there is no allowlist, and the tool does not treat them as a sandbox.
- Install-time lifecycle scripts are forbidden: `preinstall`, `install`, `postinstall`, `preuninstall`, `uninstall`, `postuninstall`, `prepare`, `prepack`, `postpack`, `prepublish`, `prepublishOnly` (matching SDK `FORBIDDEN_PLUGIN_SCRIPTS`). Because the installer never runs these scripts, builds must be completed manually before publishing.
- Declared runtime dependencies are rejected: non-empty `dependencies` / `optionalDependencies` → error (`peerDependencies` only warns). **Runtime dependency bundling convention**: bundle third-party dependencies into the ESM artifact (e.g. `dist/index.js`) with tsup/esbuild etc., and remove `dependencies` from the published `package.json`; the tarball must be self-contained. Native addons that need install-time builds are not supported in v1.
- At runtime, plugins must not import or bundle `cordis`, `@deepseek-ai/cordis`, or other host-internal modules: tarball checks scan `.js/.mjs/.cjs` files for static/dynamic `import`, `export ... from`, `require()`, and bundled remnants such as `FiberState` / `FiberError` / `@cordisjs/` (`forbidden-runtime-import`). Only `import type` (erased at compile time) is allowed.

`verifyRegisteredNodes(manifest, registered)` is used after activation: the static `epscheduler.nodes` catalog and the runtime-registered codes/displayNames must match exactly (missing, extra, or mismatched entries are all errors).

### Release index (release.ts)

```ts
validateReleaseIndex(index, { engineVersion?, apiVersion?, checkTarballNaming? }): ValidationIssue[]
verifyReleaseBundle(index, tarballs: Map|Record<filename, Uint8Array>, { engineVersion? }): {
  ok, issues, index, plugins: [{ name, version, tarball, sha256, manifest }]
}
verifyReleaseDir(dirOrIndexPath, { engineVersion? }): ReleaseVerification & { indexFile }
buildRelease({ packageDirs, outDir, release, commit?, repoDir?, engineVersion?, clean?, pack? }): BuiltRelease
discoverPluginPackages(repoDir): string[]
isSafeTarballFileName(name): boolean
```

Index validation (`format: 1`):

- `release` non-empty, `commit` a 40-character lowercase git SHA; `plugins` a non-empty array.
- Each entry: `name` (valid package name and **unique** within the index → `duplicate-package-name`), `version` (semver), `tarball` (a bare `.tgz` filename without `/`, `\`, or `..`, which by default must equal `<scope-name>-<version>.tgz` → `tarball-name-mismatch`; duplicate filenames → `duplicate-tarball-name`), `sha256` (64 lowercase hex characters), `engines.epscheduler` (valid range; compatibility is checked when `engineVersion` is passed), `apiVersion` (1), `permissions` (free-text array), `nodes` (optional static catalog; may be omitted or empty, with unique codes when present); `displayName`/`description` are type-checked when provided.
- `verifyReleaseBundle` / `verifyReleaseDir` additionally: compare each tarball's actual digest against `sha256` (`digest-mismatch`), report missing tarballs (`tarball-missing`), validate tarball safety and manifests, and enforce that the index entry exactly equals the tarball's `package/package.json` for `name` / `version` / `engines.epscheduler` / `apiVersion` / `permissions` / `nodes` (plus `displayName` / `description` when provided) (`manifest-mismatch`). `verifyReleaseDir` warns about `.tgz` files in the directory that the index does not list (`unlisted-tarball`).

### Tarballs (tar.ts / tarball.ts)

```ts
// tarball layer
packTarball(packageDir, options?): { data, sha256, fileName, manifest, files }
writeTarball(packageDir, outDir, options?): WrittenTarball
analyzeTarball(data, { engineVersion?, expectedSha256?, limits?, ...manifestOptions }): TarballAnalysis
inspectTarball(data, options?): TarballAnalysis
extractTarballSync(data, destDir, { limits?, engineVersion?, allowNonEmptyDestination? }): { destDir, packageDir, files }
extractTarball(data, destDir, options?): Promise<...>
checkTarballPath(raw, { maxPathLength? }): { ok, path, relativePath } | { ok: false, message }
sha256Hex(data): string
scanForbiddenRuntimeImports(source, file?): ForbiddenRuntimeReference[]
createTar / parseTar / DEFAULT_TAR_MODE …
```

Extraction/parsing safety boundary (shared by `analyzeTarball` and `extractTarballSync`):

- **Only safe relative paths under `package/` are accepted**: absolute paths, drive letters, backslashes, `..`, `.`, empty segments, Windows reserved device names (CON/NUL/COM1 etc.), illegal characters, and segments ending with a dot/space are rejected (`tarball-unsafe-path`); PAX / GNU long-name path overrides are validated as well.
- Symlinks and hard links (`tarball-link`), as well as FIFO/device/other special entries (`tarball-unsupported-entry`), are rejected; duplicate paths and file/directory conflicts are rejected (`tarball-duplicate-path` / `tarball-path-conflict`).
- Default limits (matching the plugin spec, adjustable via `limits`): **512 entries, path ≤ 240 bytes, single file ≤ 32 MiB, total uncompressed size ≤ 64 MiB**; exceeding them reports `tarball-too-many-entries` / `tarball-file-too-large` / `tarball-too-large` / `tarball-unsafe-path`.
- A valid `package/package.json` is mandatory (`missing-package-json` / `invalid-package-json`) and is validated against the manifest rules (including the `forbidden-runtime-import` scan).
- Extraction validates everything up front (on failure the destination directory is not created and nothing is written). The destination must be a **fresh or empty directory** (non-empty destinations are rejected by default with `extract-destination-not-empty`); extract into a temporary directory supplied by the caller; walk components with `lstat` and refuse to traverse existing symlinks (`extract-symlink-escape`); create files exclusively with `wx` (never overwrite existing files); strip setuid/setgid/sticky bits.
- `packTarball` produces deterministic tarballs (fixed mtime, sorted entries, gzip level 9): `package.json` plus root-level README/LICENSE/CHANGELOG are always included; the `files` allowlist/globs (`*`, `?`, `**`) decide the rest; directories such as `node_modules`/`.git` are skipped; symlinks inside the package and cross-platform illegal file names are rejected; the manifest is validated first (lifecycle scripts, runtime dependencies, manifest structure); the output directory is excluded even when it lives inside the package.

### Plugin author contract-test helper (testing.ts)

```ts
createPluginTestHost(pluginExport, {
  manifest?, engineVersion?, apiVersion?, mode?, params?, variables?, upstream?,
  signal?, logger?, secrets?, process?, assets?, jobCode?, runSeq?, attempt?, requireInject?
}): Promise<PluginTestHost>
```

`PluginTestHost` provides:

- `contractIssues` / `ok` / `formatIssues()`: manifest validation and compatibility, default export shape, whether `inject` declares `nodes` (overridable via `requireInject`), whether `configSchema` is a strict object schema, `outputs`/`outputsFromConfig`, whether `plugin` metadata matches the manifest, whether the static node catalog matches runtime registrations, `apply` failures, and more.
- `definitions`: the in-memory node table (simulating Cordis `ctx.nodes.register` / `ctx.effect` registration and disposal).
- `runNode(code, config?, overrides?)`: runs with the runner's semantics — resolves `${...}` templates (whole-string references keep their type); in `mode === 'test'` with `sideEffects`, calls `dryRun` (`ok: false` fails the node; on success the output is `output ?? preview ?? {dryRun:true}`; without `dryRun` the node is skipped); pure nodes run `execute` normally; returns `{ status, output?, error?, logs, dryRun?, validationIssues? }`.
- `dryRunNode(...)`, `validateNode(...)` (configSchema validation + the `validate` hook).
- `dispose()`: runs cleanup functions collected from `ctx.effect`/`apply` and reports nodes left registered (`dispose-leak`).
- Companion utilities: `createRecordingLogger()`, `createMemorySecrets(initial?)`, `createMockProcessService(handler?)` (records calls and allows custom results), `emptyProcessResult(overrides?)`, `createTestAssets(root?)` (an in-memory stand-in for `ctx.assets` that rejects absolute paths, `..`, and backslashes per host rules).

> This helper populates the legacy `ctx.assets` field (from the `assets` option or `createTestAssets()`); it does not populate `ctx.userAssets` or `ctx.userId`. Nodes that read `ctx.userAssets ?? ctx.assets` therefore use the supplied legacy test assets. It is a lightweight stand-in and does not replace real Cordis/host integration tests. For testing real `inject` and fiber disposal, using `cordis`'s `Context` is still recommended (see `plugins/builtin/general/tests/plugin.test.ts` for an example). Do not call `dryRun` yourself inside a node's `execute` based on mode — the runner handles it.

## Examples

- [`examples/demo-plugin`](../../examples/demo-plugin/README.md): single-plugin template and build script.
- [`examples/multi-plugin-repo`](../../examples/multi-plugin-repo/README.md): repository fixture where two packages share one release.
- [`plugins/builtin/general`](../../plugins/builtin/general/README.md): full implementation and tests for the 13 general nodes.
