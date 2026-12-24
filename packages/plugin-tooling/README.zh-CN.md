# @epscheduler/plugin-tooling

[English](README.md) | 简体中文

EPScheduler 插件作者工具链：清单/发布索引校验、确定性 tarball 打包与安全解包、SHA-256、发布构建，以及插件契约测试助手。零运行时依赖（`@epscheduler/sdk` 只做类型引用，编译后被擦除）。

```bash
pnpm --filter @epscheduler/plugin-tooling typecheck
pnpm --filter @epscheduler/plugin-tooling test
pnpm --filter @epscheduler/plugin-tooling build
```

## CLI

构建后提供两个 bin（同一入口 `dist/cli.js`，按调用名/子命令分派）：

```bash
# 校验 package.json 插件清单（默认当前目录；--engine 覆盖宿主版本，默认 $EPS_VERSION 或 1.0.0）
eps-plugin-check [dir] [--engine 1.0.0] [--json]
eps-plugin-check manifest [dir]

# 校验单个 tarball（安全性、清单、摘要）
eps-plugin-check tarball <file.tgz> [--sha256 <hex>] [--engine 1.0.0] [--json]

# 校验发布目录/索引：索引结构 + 每个 tarball 摘要 + 清单一致性 + 缺失/未列出的 tarball
eps-plugin-check index <eps-plugins.json|dir> [--engine 1.0.0] [--json]

# 打包发布：发现插件包（根 package.json 带 epscheduler，或 plugins/builtin/*、plugins/external/* 下的插件包；同时兼容旧 packages/*、plugins/* 扫描）
eps-plugin-pack --repo <dir> [--package <相对目录>]... --out <outDir> --release <name>
                [--commit <40-hex>] [--engine 1.0.0] [--clean] [--json]
```

直接调用脚本时请写子命令（或使用 bin 名 `eps-plugin-pack`）：`node dist/cli.js pack --repo <dir> --out <outDir> --release <name>`。

- `--clean` 在全部包校验/打包成功之后，才删除输出目录中旧的 `*.tgz` 与 `eps-plugins.json`（不会动其他文件）。
- 未传 `--commit` 时通过 `git -C <repo> rev-parse HEAD` 读取；非 git 目录必须显式传 40 位 commit。
- 包发现先检查带 `epscheduler` 块的根清单；否则扫描 `plugins/builtin/*`、`plugins/external/*` 以及（兼容旧布局）`packages/*`、`plugins/*`，只保留 `package.json` 声明了 `epscheduler` 的目录（每个父目录内按名称排序）。
- 发布产物：`<scope-name>-<version>.tgz`（如 `@acme/eps-plugin-warehouse` → `acme-eps-plugin-warehouse-1.2.0.tgz`）与 `eps-plugins.json`。离线包/Release assets 就是“索引 + 索引列出的 tarball”。

## 库 API

全部从包根导出；校验类函数返回 `ValidationIssue[]`（`{ level: 'error' | 'warning', code, message, path? }`），不抛错；`assertValidManifest`/`inspectTarball`/`extractTarballSync`/`buildRelease` 等遇到 error 抛 `PluginKitError`（`error.issues` 为结构化问题列表）。

### 清单（manifest.ts）

```ts
validateManifest(manifest, { engineVersion?, checkLifecycleScripts?, checkRuntimeDependencies? }): ValidationIssue[]
checkCompatibility(manifest, { engineVersion, apiVersion? }): ValidationIssue[]
assertValidManifest(manifest, options?): ValidatedPluginManifest
readPluginManifest(packageDir, options?): ValidatedPluginManifest
resolveRootExportTarget(exportsField): string | null
verifyRegisteredNodes(manifest, [{ code, displayName? }]): ValidationIssue[]
```

校验内容：

- 包名（小写 npm 包名，可带 `@scope/`）、semver `version`、`type: "module"`、`exports["."]` 为以 `./` 开头且不越出包目录的 `.js`/`.mjs` 入口。
- `engines.epscheduler` 必填且为合法 semver 范围；传入 `engineVersion` 时同时校验兼容性（`checkCompatibility` 会返回 `incompatible-engine` / `incompatible-api-version`）。
- `epscheduler.apiVersion` 必须为 `1`；`displayName` 非空；`description` 字符串；`nodes` 可省略或为空数组；存在时 code 合法且不重复、displayName 非空。
- `permissions` 是**展示用自由文本披露标签**（仅要求非空字符串且不重复给出 warning），不是可执行权限，也没有白名单；工具不会把它当 sandbox。
- 禁止安装期生命周期脚本：`preinstall`、`install`、`postinstall`、`preuninstall`、`uninstall`、`postuninstall`、`prepare`、`prepack`、`postpack`、`prepublish`、`prepublishOnly`（与 SDK `FORBIDDEN_PLUGIN_SCRIPTS` 一致）。由于安装器永远不会执行这些脚本，发布前必须手动完成构建。
- 拒绝声明的运行时依赖：`dependencies`、`optionalDependencies` 非空 → error（`peerDependencies` 仅 warning）。**运行时依赖打包约定**：用 tsup/esbuild 等把第三方依赖打进 ESM 产物（如 `dist/index.js`），并从发布的 `package.json` 移除 `dependencies`；tarball 必须自包含。原生 addon 需安装期构建，v1 不支持。
- 运行时不得 import 或 bundle `cordis`、`@deepseek-ai/cordis` 或宿主内部模块：tarball 检查会扫描 `.js/.mjs/.cjs` 中的静态/动态 `import`、`export ... from`、`require()` 以及对 `FiberState`/`FiberError`/`@cordisjs/` 等打包残留标记（`forbidden-runtime-import`）。只允许 `import type`（编译期擦除）。

`verifyRegisteredNodes(manifest, registered)` 用于激活后校验：静态 `epscheduler.nodes` 与运行时注册的 code/displayName 必须完全一致（缺失/多余/不一致均为 error）。

### 发布索引（release.ts）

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

索引校验（`format: 1`）：

- `release` 非空、`commit` 为 40 位小写 git SHA；`plugins` 非空数组。
- 每项：`name`（合法包名且在索引内**唯一** → 重复报 `duplicate-package-name`）、`version`（semver）、`tarball`（裸 `.tgz` 文件名，不能含 `/`、`\`、`..`，默认还必须等于 `<scope-name>-<version>.tgz` → `tarball-name-mismatch`；文件名重复 → `duplicate-tarball-name`）、`sha256`（64 位小写十六进制）、`engines.epscheduler`（合法范围；传 `engineVersion` 时校验兼容）、`apiVersion`（1）、`permissions`（自由文本数组）、`nodes`（可选静态目录，可省略或为空数组，存在时 code 不重复）；`displayName`/`description` 若提供会校验类型。
- `verifyReleaseBundle` / `verifyReleaseDir` 还会：按 `sha256` 比对 tarball 实际摘要（`digest-mismatch`）、报告缺失 tarball（`tarball-missing`）、校验 tarball 安全与清单、并强制索引条目与 tarball 内 `package/package.json` 的 `name`/`version`/`engines.epscheduler`/`apiVersion`/`permissions`/`nodes`（以及提供的 `displayName`/`description`）完全一致（`manifest-mismatch`）。`verifyReleaseDir` 对索引未列出的 `.tgz` 给 warning（`unlisted-tarball`）。

### tarball（tar.ts / tarball.ts）

```ts
// tarball 层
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

解包/解析安全边界（`analyzeTarball` 与 `extractTarballSync` 共用）：

- **只接受 `package/` 下的安全相对路径**：拒绝绝对路径、盘符、反斜杠、`..`、`.`、空片段，以及 Windows 保留设备名（CON/NUL/COM1 等）、非法字符、以点/空格结尾的片段（`tarball-unsafe-path`）；PAX / GNU long-name 路径覆盖同样会被校验。
- 拒绝符号链接、硬链接（`tarball-link`）以及 FIFO/设备/其他特殊条目（`tarball-unsupported-entry`）；拒绝重复路径与文件/目录冲突（`tarball-duplicate-path` / `tarball-path-conflict`）。
- 默认上限（与插件规范一致，可通过 `limits` 收紧或放宽）：**512 个条目、路径 ≤ 240 字节、单文件 ≤ 32 MiB、解压总计 ≤ 64 MiB**；超限报 `tarball-too-many-entries` / `tarball-file-too-large` / `tarball-too-large` / `tarball-unsafe-path`。
- 必须包含有效的 `package/package.json`（`missing-package-json` / `invalid-package-json`），并按清单规则校验（含 `forbidden-runtime-import` 扫描）。
- 解包前先完整校验（失败不创建目标目录、不写任何文件）；目标目录必须是**全新或空目录**（默认拒绝非空目标，`extract-destination-not-empty`）；先解到调用方提供的临时目录；逐级 `lstat` 拒绝穿越已有符号链接（`extract-symlink-escape`），文件以 `wx` 独占创建（不覆盖已有文件），并剥离 setuid/setgid/sticky 位。
- `packTarball` 生成确定性 tarball（固定 mtime、排序条目、gzip level 9）：`package.json` 与根级 README/LICENSE/CHANGELOG 总是包含；`files` 白名单/glob（`*`、`?`、`**`）决定其余内容；跳过 `node_modules`/`.git` 等目录；包内符号链接、跨平台非法文件名直接拒绝；会先校验清单（生命周期脚本、运行时依赖、清单结构）；输出目录即使位于包内也会被排除。

### 插件作者契约测试助手（testing.ts）

```ts
createPluginTestHost(pluginExport, {
  manifest?, engineVersion?, apiVersion?, mode?, params?, variables?, upstream?,
  signal?, logger?, secrets?, process?, assets?, jobCode?, runSeq?, attempt?, requireInject?
}): Promise<PluginTestHost>
```

`PluginTestHost` 提供：

- `contractIssues` / `ok` / `formatIssues()`：清单校验与兼容性、默认导出形状、`inject` 是否声明 `nodes`（可用 `requireInject` 覆盖）、`configSchema` 是否严格 object、`outputs`/`outputsFromConfig`、`plugin` 元数据与清单是否一致、静态节点目录与运行时注册是否一致、`apply` 抛错等。
- `definitions`：内存节点表（模拟 Cordis `ctx.nodes.register` / `ctx.effect` 的注册与卸载）。
- `runNode(code, config?, overrides?)`：按运行器语义执行——解析 `${...}` 模板（整串引用保持类型）；`mode === 'test'` 且 `sideEffects` 时调用 `dryRun`（`ok: false` 判失败，成功输出 `output ?? preview ?? {dryRun:true}`；没有 `dryRun` 则 skipped）；纯节点正常 `execute`；返回 `{ status, output?, error?, logs, dryRun?, validationIssues? }`。
- `dryRunNode(...)`、`validateNode(...)`（configSchema 校验 + `validate` 钩子）。
- `dispose()`：执行 `ctx.effect`/`apply` 收集的清理函数，并检查是否有未注销的节点（`dispose-leak`）。
- 配套工具：`createRecordingLogger()`、`createMemorySecrets(initial?)`、`createMockProcessService(handler?)`（记录调用并可自定义返回值）、`emptyProcessResult(overrides?)`、`createTestAssets(root?)`（`ctx.assets` 的内存替身，按宿主规则拒绝绝对路径/`..`/反斜杠）。

> 该助手只填充旧版 `ctx.assets`（来自 `assets` 选项或 `createTestAssets()`），不会填充 `ctx.userAssets` 或 `ctx.userId`；读取 `ctx.userAssets ?? ctx.assets` 的节点在测试中因此使用传入的旧版测试资产。它是轻量替身，不替代真实 Cordis/宿主集成测试；测试真实 `inject` 与 fiber 卸载仍建议用 `cordis` 的 `Context`（`plugins/builtin/general/tests/plugin.test.ts` 有示例）。节点 `execute` 内不要自行按 mode 调用 `dryRun`——运行器会处理。

## 示例

- [`examples/demo-plugin`](../../examples/demo-plugin/README.zh-CN.md)：单插件模板与构建脚本。
- [`examples/multi-plugin-repo`](../../examples/multi-plugin-repo/README.zh-CN.md)：两个包共享一次发布的仓库夹具。
- [`plugins/builtin/general`](../../plugins/builtin/general/README.zh-CN.md)：13 个通用节点的完整实现与测试。
