# 多插件仓库示例（examples/multi-plugin-repo）

[English](README.md) | 简体中文

一个仓库包含两个插件包，共用一次发布（同一个 `eps-plugins.json` 与 `release`/`commit`）：

- `packages/alpha` → `@example/eps-plugin-alpha@0.1.0`，注册 `alpha.hello`（纯节点，返回问候文本）
- `packages/beta` → `@example/eps-plugin-beta@0.2.0`，注册 `beta.bye`（纯节点，返回告别文本）

仓库根 `package.json` 不带 `epscheduler` 字段；`eps-plugin-pack` 会自动发现 `plugins/builtin/*` 与 `plugins/external/*` 下声明了 `epscheduler` 的包，并兼容扫描旧的 `packages/*` 与 `plugins/*`（每个目录内按名称排序）。本示例使用旧的 `packages/*` 布局。也可以用重复的 `--package <相对目录>` 显式指定。

## 构建

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter example-multi-plugin-repo build:release
```

等价 CLI：

```bash
eps-plugin-pack --repo examples/multi-plugin-repo --out examples/multi-plugin-repo/dist-release --release 2026.12.0 --clean
eps-plugin-check index examples/multi-plugin-repo/dist-release --engine 1.0.0
```

产物（`dist-release/` 已忽略，不提交）：

```text
dist-release/
  eps-plugins.json
  example-eps-plugin-alpha-0.1.0.tgz
  example-eps-plugin-beta-0.2.0.tgz
```

安装时按包名精确选择其中一个；安装仓库不会隐式安装所有包。

> 注意：`examples/multi-plugin-repo/packages/*` 的包没有声明任何依赖，入口是纯 ESM JS；可以直接被 plugin-tooling 打包，无需安装或构建。仓库根 `package.json` 的 `build:release` 脚本会调用工作区内的 plugin-tooling CLI。
