# examples

[English](README.md) | 简体中文

可构建、可测试的插件仓库夹具与模板（不包含任何真实凭据或业务代码）：

| 目录 | 说明 | 构建命令 |
|---|---|---|
| [`demo-plugin`](./demo-plugin/README.zh-CN.md) | 单插件仓库模板：`@example/eps-plugin-demo@0.1.0`，一个 `demo.echo` 节点 | `pnpm --filter @example/eps-plugin-demo build:release` |
| [`multi-plugin-repo`](./multi-plugin-repo/README.zh-CN.md) | 多插件仓库夹具：`packages/alpha`（`@example/eps-plugin-alpha@0.1.0`）与 `packages/beta`（`@example/eps-plugin-beta@0.2.0`） | `pnpm --filter example-multi-plugin-repo build:release` |

两个构建脚本都通过 `@epscheduler/plugin-tooling` 的 CLI 生成：

- `dist-release/eps-plugins.json`：`format: 1`、`release`、40 位 `commit`、`plugins[]`（每个条目与 tarball 内 `package.json` 的 name/version/engines/apiVersion/permissions/nodes 完全一致）。
- `dist-release/<scope-name>-<version>.tgz`：npm-pack 风格的确定性 tarball，全部文件位于 `package/` 下，自包含、无安装脚本。

`dist-release/` 已被各自的 `.gitignore` 忽略；仓库不提交 tarball 或生成的索引。发布到 GitHub Release 时，将索引与其列出的 tarball 作为 release assets 上传；离线包就是包含这两类文件的目录。

## 快速构建（在仓库根目录）

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter @example/eps-plugin-demo build:release
pnpm --filter @example/eps-plugin-demo verify
pnpm --filter example-multi-plugin-repo build:release
node packages/plugin-tooling/dist/cli.js index examples/multi-plugin-repo/dist-release --engine 1.0.0
```

`EPS_RELEASE` 环境变量可覆盖 release 名称（默认 `2026.12.0`）。CLI 通过 `git rev-parse HEAD` 读取 `commit`；在纯目录夹具（非 git 仓库）中可用 `--commit <40 位 SHA>` 显式传入。
