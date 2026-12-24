# 单插件示例仓库（@example/eps-plugin-demo）

[English](README.md) | 简体中文

这是一个可直接安装的最小 EPScheduler 插件包模板：一个 `package.json`、一个 ESM 入口 `index.js`、一个构建脚本。它注册 `demo.echo` 节点（纯计算，回显 `message` 与 `params.name`）。

## 目录

| 路径 | 作用 |
|---|---|
| `package.json` | 插件清单：`engines.epscheduler`、`epscheduler.apiVersion`、`permissions` 披露标签、静态 `epscheduler.nodes` 目录 |
| `index.js` | 默认导出 Cordis 插件 `{ name, inject: ['nodes'], apply(ctx) }`，在 `ctx.effect` 中调用 `ctx.nodes.register(definition)`，卸载时自动注销 |
| `scripts/build-release.mjs` | 调用 `@epscheduler/plugin-tooling` 的 CLI 打包 `dist-release/`（tarball + `eps-plugins.json`） |
| `scripts/verify.mjs` | 用 plugin-tooling 的契约测试助手运行节点，并校验发布目录（摘要、清单一致性等） |

## 构建与验证

先构建工作区内的 `plugin-tooling`（真实插件仓库中直接 `pnpm add -D @epscheduler/plugin-tooling` 并使用 `eps-plugin-pack` 命令）：

```bash
pnpm --filter @epscheduler/plugin-tooling build
pnpm --filter @example/eps-plugin-demo build:release
pnpm --filter @example/eps-plugin-demo verify
```

构建产物（已被 `.gitignore` 忽略，不提交）：

```text
dist-release/
  eps-plugins.json                    # 发布索引：format=1、release、commit(40 位 SHA)、plugins[]
  example-eps-plugin-demo-0.1.0.tgz   # npm-pack 风格 tarball，全部条目位于 package/ 下
```

等价的 CLI 命令（`--clean` 会先清除输出目录里旧的 `*.tgz` 与 `eps-plugins.json`）：

```bash
eps-plugin-pack --repo . --out dist-release --release 2026.12.0 --clean
eps-plugin-check index dist-release --engine 1.0.0
```

发布到 GitHub Release 时，把 `eps-plugins.json` 与该索引列出的 tarball 一起作为 release assets 上传即可（离线包就是“含 `eps-plugins.json` 与所引用 tarball 的目录”）。`release` 名称可用 `EPS_RELEASE` 覆盖，`commit` 由 CLI 通过 `git rev-parse HEAD` 读取，也可显式传 `--commit`。

## 关键约束（plugin-tooling 会在打包/检查时强制）

- ESM 入口：`type: "module"`，`exports["."]` 指向包内 `./*.js`；`@epscheduler/sdk` 只允许 `import type`，运行时不得 import/bundle `cordis` 或宿主内部模块。
- 运行时依赖必须打进 `dist`（或入口文件）；发布清单不得声明 `dependencies`/`optionalDependencies`。
- 禁止安装期生命周期脚本（`preinstall`/`install`/`postinstall`/`prepare`/`prepack` 等）；构建在发布前手动完成。
- 静态 `epscheduler.nodes` 必须与激活时实际注册的节点 code/displayName 完全一致；本示例可用 `verify.mjs` 自查。
- tarball 只接受 `package/` 下的安全相对路径：拒绝绝对路径、`..`、反斜杠、符号链接、硬链接、设备文件，以及超限条目（512 个文件、240 字节路径、32 MiB 单文件、64 MiB 总解压大小）。
- 节点 `configSchema` 顶层必须是 `type: "object"` 且 `additionalProperties: false`。

## 节点 demo.echo

- 配置：`message`（可选字符串，默认 `hello`）。
- 运行参数：`params.name`（可选字符串，默认 `world`）。
- 输出：`{ data: { text, mode }, value: text }`，`text = "<message>, <name>!"`，`mode` 为 `test` 或 `real`。
- 纯计算节点：测试通道正常执行返回真实输出；真实运行同样执行。

## 最小契约测试

用 `@epscheduler/plugin-tooling` 的 `createPluginTestHost`（`scripts/verify.mjs` 已演示）：

```js
import plugin from '../index.js'
import manifest from '../package.json' with { type: 'json' }
import { createPluginTestHost } from '@epscheduler/plugin-tooling'

const host = await createPluginTestHost(plugin, { manifest, engineVersion: '1.0.0' })
if (!host.ok) throw new Error(host.formatIssues())
const result = await host.runNode('demo.echo', {}, { params: { name: 'Ada' } })
await host.dispose()
```

`createPluginTestHost` 会检查：默认导出形状、`inject` 是否声明 `nodes`、清单与静态目录、运行时注册的节点 code/displayName 是否一致、`configSchema` 是否为严格 object、`outputs`/`outputsFromConfig` 是否声明、`plugin` 元数据是否与清单匹配，以及 `dispose()` 后是否残留注册。
