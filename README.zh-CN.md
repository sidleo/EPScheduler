# EPScheduler

[English](README.md) | 简体中文

[![CI](https://github.com/sidleo/EPScheduler/actions/workflows/ci.yml/badge.svg)](https://github.com/sidleo/EPScheduler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-black.svg)](LICENSE)

**面向人与 Agent、可自托管的开源可视化工作流调度器。**

EPScheduler 把定时任务、脚本与多步骤流程变成可视化 DAG。你可以在画布上用带类型的节点编排流程，先安全试跑，再发布不可变修订，然后按排期、Webhook、REST API 或面向 Agent 的 CLI 运行。整个服务是单个 Node.js 24 进程，使用 SQLite 存储，不需要外部数据库或消息队列。

![EPScheduler 作业编辑器](docs/assets/job-editor.png)

## 快速开始

环境要求：Node.js 24+ 与 pnpm 11.21+。

```bash
pnpm install
pnpm build
pnpm --filter @epscheduler/server start
```

打开 <http://127.0.0.1:9434>。使用全新的数据目录时，本地开发管理员为 `admin` / `admin123`，服务启动时会打印警告。对外暴露服务前，请设置 `EPS_ADMIN_USERNAME` 与 `EPS_ADMIN_PASSWORD`。

`pnpm build` 会同时把 Web 控制台构建到 `apps/web/dist`；该目录存在时由服务端直接托管。如需自动重建的开发模式，在两个终端分别运行 `pnpm dev:server` 与 `pnpm dev:web`，然后打开 <http://127.0.0.1:5173>；Vite 会把 `/api` 代理到服务端。

## 为什么选择 EPScheduler

- **带类型节点的可视化 DAG 编辑器。** 在画布上搭建流程，拖拽连线，并按 JSON Schema 生成的表单配置节点。内置节点覆盖条件判断、字段映射、HTTP 请求、Python/JavaScript/TypeScript 代码、命令、文件读写、表格行变换与子作业调用。
- **安全试跑与不可变发布。** 改动先在测试通道验证，再发布修订。正式运行始终使用最新已发布修订；已发布修订可以恢复到草稿；作业文件会随修订一起快照。
- **灵活的调度与触发方式。** 一个作业可配置多组带时区的 Cron 排期，也可以手动运行、通过 Webhook 或 REST API 触发，或按日期与时间段规划批量运行。
- **同时面向 Agent 与人工操作。** REST API、SSE 实时事件与 `eps` CLI 和控制台共用同一套模型。CLI 输出确定性 JSON，带稳定错误码与可操作提示。每个实例还发布随服务端版本更新的 Agent Skill（要求 Node.js 24+），内含单文件 CLI，可管理多个实例、调用任意 HTTP 接口并检查更新；登录用户在顶栏「Agent 接入」弹窗中下载 Skill 并管理可撤销的 Agent 访问令牌。
- **多用户权限。** 四种角色（`admin`、`editor`、`operator`、`viewer`），按作业设置负责人与显式授权名单，个人文件按用户隔离，密钥引用避免凭据进入导出的 YAML 与日志。
- **一切皆插件。** 作业、运行、节点、资产、批量运行、告警、调度、节点目录与后台管理都是内置插件；外部插件可以通过同一套契约扩展节点、页面、API、CLI 命令与设置。
- **轻量部署。** 单个 Node.js 24 进程、基于内置 `node:sqlite` 模块的 SQLite 数据库和静态 Web 资源。CI 覆盖 Linux 与 Windows；不需要运维外部数据库、消息队列或缓存。

典型用途包括定时导入导出、报表与文件生成、数据清洗、Webhook 驱动的自动化，以及由 Agent 发起的工作流。

## 适用范围与当前限制

- **单进程。** 一个 SQLite 数据库对应一个服务进程。EPScheduler 不是双活或分布式集群调度器，运行也在服务所在主机上执行。
- **受信任的插件。** 插件以服务账号权限运行；清单中的权限只是披露，不是沙箱。安装第三方代码前请阅读 [SECURITY.zh-CN.md](SECURITY.zh-CN.md)。
- **控制台语言。** Web 控制台目前为简体中文；HTTP API、CLI 帮助、插件契约与文档提供英文版本。
- **发布阶段。** 1.0.0 目前为候选发布版本。

## CLI 与 API

```bash
# after pnpm build
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 login \
  --username admin --password admin123
node apps/cli/bin/eps.js --server http://127.0.0.1:9434 job list
```

CLI 在 `~/.eps/config.json` 保存命名实例（权限 0600；可设置 `EPS_CONFIG_DIR` 使用其他目录），也接受 `EPS_SERVER`、`EPS_TOKEN`、`--server`、`--token` 与 `--instance`。每个命令组可用 `eps <command> --help` 查看帮助。HTTP API 覆盖认证、作业、运行、Webhook、批量运行、告警、插件、扩展与 SSE 事件；完整契约见 [docs/api-contract.zh-CN.md](docs/api-contract.zh-CN.md)。

每个实例在 `GET /api/agent/skill/manifest` 与 `GET /api/agent/skill/download` 提供与版本匹配的 Agent Skill。归档包含通用 `SKILL.md`、`references/api.md` 与单文件 `eps` CLI（`scripts/eps.mjs`，要求 Node.js 24+，无需安装依赖包）。登录用户从顶栏用户头像旁的「Agent 接入」图标（用户菜单中也可打开）打开弹窗，下载 Skill 并创建、一次性复制或撤销个人 Agent 访问令牌。创建令牌后可复制一次性接入提示词，把 Skill 下载地址、实例地址和令牌一次交给 Agent。安装 Skill 并创建令牌后，用 `eps instance add <name> --server <url> --token-stdin`（或 `--token`）为每个实例配置一次；命令通过 `--instance <name>` 选择实例，没有专用命令的接口用 `eps api <METHOD> <PATH>`，`eps skill check-update --all` 比较内置 CLI 版本与各实例版本。不要把令牌写入 Skill 文件、作业配置、日志或仓库。

## 文档

- [文档索引](docs/README.zh-CN.md) —— 面向使用者、运维、插件作者与贡献者的阅读路径。
- [入门](docs/getting-started.zh-CN.md) —— 核心概念、控制台导览、第一个工作流，以及测试运行与正式运行的区别。
- [部署与配置](docs/deployment.zh-CN.md) —— 单进程部署、反向代理、全部环境变量、备份与安全加固。
- [架构](docs/architecture.zh-CN.md)、[HTTP API 契约](docs/api-contract.zh-CN.md) 与 [插件规范](docs/plugin-spec.zh-CN.md) —— 参考契约。
- [通用节点包](plugins/general/README.zh-CN.md) —— 内置 `general.*` 节点的配置与测试通道行为。
- [作业级资源](docs/job-resources.zh-CN.md) 与 [迁移指南](docs/migration.zh-CN.md) —— 作业文件、修订与旧版部署升级。
- [插件开发工具包](packages/plugin-tooling/README.zh-CN.md) 与 [示例](examples/README.zh-CN.md) —— 构建并发布插件。
- [参与贡献](CONTRIBUTING.zh-CN.md) 与 [安全](SECURITY.zh-CN.md) —— 开发流程与信任模型。

## 项目结构

| 路径 | 内容 |
|---|---|
| `apps/server` | 服务端组合根，加载内核与内置插件 |
| `apps/web` | React + Vite Web 控制台与扩展宿主 |
| `apps/cli` | 面向作业、运行、节点、插件与扩展的 `eps` CLI |
| `packages/core`、`packages/sdk`、`packages/plugin-tooling` | 内核与基础服务、共享公共契约、插件开发与校验工具 |
| `plugins/*` | 内置插件包（`general`、`nodes`、`assets`、`jobs`、`runs`、`backfill`、`alerts`、`scheduler`、`catalog`、`admin`） |
| `docs` | 指南与参考契约 |
| `examples` | 插件仓库模板 |
| `tests` | 独立的黑盒、插件、迁移与 Playwright 测试 |

## 开发

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm scan:public

# browser end-to-end (installs its own test dependencies under tests/)
cd tests && npm ci && npm run e2e
```

架构约定见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)，测试套件布局与环境变量见 [tests/README.zh-CN.md](tests/README.zh-CN.md)。

## 贡献与安全

欢迎提交 issue 与 pull request。较大改动前请先阅读 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)；漏洞请按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 私下报告。

## 许可证

[MIT](LICENSE)
