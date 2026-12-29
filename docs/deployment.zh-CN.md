# 部署与配置

[English](deployment.md) | 简体中文

本文说明如何在服务器上运行 EPScheduler、有哪些环境变量、需要备份哪些内容，以及向团队开放前应完成的安全检查。

## 部署模型

- **一个 SQLite 数据库对应一个服务进程。** 服务启用了 SQLite WAL 与 busy timeout，调度器也会以事务方式认领到期工作，但不支持多个服务进程共用同一个数据库。EPScheduler 不是双活或分布式集群调度器。
- **Node.js 24+ 与 pnpm 11.21+。** 服务端使用 Node 内置的 `node:sqlite` 模块，不需要构建原生数据库。CI 覆盖 Linux 与 Windows。
- **同一进程托管静态控制台。** 构建到 `apps/web/dist` 的 Web 控制台与 `/api` 由同一个服务提供；可以用 `EPS_WEB_DIST` 指向其他构建目录。
- **TLS 由反向代理终止。** 默认的本地 HTTP 模式面向开发与可信网络；生产环境的 HTTPS 由服务前面的反向代理终止。
- **运行在服务所在主机上。** 作业节点在同一主机上启动子进程。执行代码或命令的节点需要服务账号能使用所选运行时。

## 构建与启动

在仓库根目录执行：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build

export EPS_DATA_DIR=/var/lib/epscheduler
export EPS_HOST=127.0.0.1 EPS_PORT=9434
export EPS_ADMIN_USERNAME=admin
export EPS_ADMIN_PASSWORD='<set-a-strong-password-before-first-boot>'
pnpm --filter @epscheduler/server start
```

`pnpm build` 会构建工作区各包，并把 Web 控制台输出到 `apps/web/dist`。服务启动后打印 `EPS listening on <url>`，并在收到 `SIGTERM` 或 `SIGINT` 时优雅关闭。

首次使用空数据目录启动时，服务会用 `EPS_ADMIN_USERNAME` 与 `EPS_ADMIN_PASSWORD` 创建管理员；如果仍在使用默认 `admin` / `admin123`，会打印警告。这两个变量只用于初始化空用户表，之后修改它们不会重置已有账号。修改密码请在控制台右上角账号菜单中操作。健康检查地址为 `GET /api/health`。

可以用任意进程守护工具在失败时重启服务；工作目录保持在仓库根目录，以便解析已构建的工作区包与 `apps/web/dist`。

## 反向代理与 HTTPS

- 反向代理与服务在同一主机时，保持 `EPS_HOST=127.0.0.1`，把公网流量转发到 `EPS_PORT`（默认 `9434`）。只有在网络路径可信时才把 `EPS_HOST` 绑定到具体外部接口。
- 在反向代理终止 TLS；服务通过 HTTPS 访问时设置 `EPS_COOKIE_SECURE=1`。
- 只有可信反向代理会写入或覆盖客户端 IP 信息时，才设置 `EPS_TRUST_PROXY=1` 或可信代理列表；该配置用于记录客户端 IP 与限流。
- 不需要单独部署静态 Web 服务器：EPScheduler 服务会从 `EPS_WEB_DIST`（自动探测 `apps/web/dist`）托管构建好的控制台。

## 环境变量

| 变量 | 默认值 | 用途 |
|---|---|---|
| `EPS_DATA_DIR` | `./data` | SQLite 数据库、插件包/上传暂存与监控状态回退（无 core 产物存储） |
| `EPS_WATCHDOG_STATE_FILE` | 未设置 | `GET /api/alerts` 默认 watchdog provider 状态文件（默认 `<dataDir>/../watchdog/state.json`）；确认写入同目录 `acks.json`（或由 provider 的 `ack()` 处理） |
| `EPS_ALERTS_STALE_SECONDS` / `EPS_ALERTS_STALE_AFTER_SECONDS` / `EPS_ALERTS_STALE_MS` | `180` 秒 | 告警新鲜度阈值（按所列顺序取首个正有限值；插件配置可覆盖） |
| `EPS_ASSETS_DIR` | `<dataDir>/assets` | 资产根目录：`users/<userId>/` 下的个人文件，以及共享资产消费者使用的旧版共享根目录 |
| `EPS_JOB_RESOURCES_DIR` | `<dataDir>/job-resources` | 作业级资源根目录：草稿树、不可变修订快照与删除归档；被 `.gitignore` 忽略，必须与 `EPS_DATA_DIR` 一起备份/部署 |
| `EPS_HOST` / `EPS_PORT` | `127.0.0.1` / `9434` | HTTP 监听地址与端口 |
| `EPS_WEB_DIST` | 自动探测 `apps/web/dist` | 构建好的 Web 控制台目录 |
| `EPS_SKILL_PATH` | 自动探测 `dist/agent-skill/epscheduler-skill.zip` | 供 `/api/agent/skill/*` 下载的预构建 Agent Skill 归档（由 `pnpm build:skill` 生成；构建与运行时的 `EPS_VERSION` 保持一致；显式路径缺失或归档版本不一致时启动失败） |
| `EPS_SKILL_DISABLED` | 未设置 | 设为 `1` 禁用 Agent Skill 归档（`/api/agent/skill/*` 返回 503 `skill_unavailable`） |
| `EPS_ADMIN_USERNAME` / `EPS_ADMIN_PASSWORD` | `admin` / `admin123`（仅限本地） | 首次启动时的管理员；任何真实部署都应修改 |
| `EPS_COOKIE_SECURE` | 未设置 | 通过 HTTPS 提供服务时设为 `1` |
| `EPS_VERSION` | `1.0.0` | 上报的主机版本与插件兼容性判断基准 |
| `EPS_TIMEZONE` | `Asia/Shanghai` | 默认调度时区 |
| `EPS_GITHUB_TOKEN` | 未设置 | 用于读取私有 GitHub 插件仓库的只读令牌 |
| `EPS_GITHUB_API_BASE` | `https://api.github.com` | 兼容 GitHub 的 API 基址（测试 / 企业镜像） |
| `EPS_SCHEDULER_DISABLED` | 未设置 | 设为 `1` 后启动时不运行调度循环 |
| `EPS_SCHEDULER_TICK_MS` | `1000` | 调度器轮询间隔 |
| `EPS_PLUGIN_ACTIVATION_TIMEOUT_MS` | `10000` | 插件 fiber 激活超时时间 |
| `EPS_TRUST_PROXY` | 未设置 | 位于可信反向代理之后时设为 `1`（或可信代理列表），以便正确记录客户端 IP 并执行限流 |
| `EPS_PYTHON` | `python3`（Windows 上为 `python`） | `general.code` / `general.script` 节点默认使用的 Python 解释器 |
| `EPS_NODE` | 运行服务端的 Node.js 二进制文件 | JavaScript / TypeScript 代码与脚本默认使用的 Node.js 运行时 |
| `EPS_RUNTIME_ENVS` | 未设置 | 节点表单可选命名运行环境的 JSON 映射，例如 `{"python":{"生产环境":"/opt/app/venv/bin/python"},"node":{"Node 20":"/usr/local/bin/node20"}}` |
| `EPS_FEISHU_APP_ID` / `EPS_FEISHU_APP_SECRET` | 未设置 | 供外置飞书插件（`@epscheduler/plugin-feishu`，源码在独立仓库）安装后使用的飞书应用凭据 |
| `EPS_FEISHU_BASE_URL` | `https://open.feishu.cn` | 供外置飞书插件安装后使用的飞书/Lark 开放平台 API 基址 |
| `EPS_SECRET_<KEY>` | 未设置 | 供 `secret://<key>` 引用的密钥值（例如 `EPS_SECRET_WAREHOUSE_TOKEN`） |

节点的 `secret` 引用可写成 `secret://name`、`secret:name` 或纯 `name`。密钥值从内存或环境变量中解析，绝不持久化；不要把密钥写进节点输出、日志或导出的作业 YAML。

`general.code` 与 `general.script` 节点支持 Python、JavaScript 和 TypeScript。可以选择语言，并可选地指定已配置的运行环境（例如 Python 虚拟环境）；运行环境留空时使用 `EPS_PYTHON` / `EPS_NODE` 或平台默认值。TypeScript 通过 Node 24 内置的类型转换运行，因此不支持 `tsconfig` 路径别名与 JSX。选定的运行环境是一个可执行文件名或路径（不是带附加参数的 shell 命令）。

## 数据、备份与升级

- `EPS_DATA_DIR`（默认 `./data`）存放 SQLite 数据库、已安装插件与上传文件，也是文件根目录与作业资源根目录的默认父目录。
- `EPS_ASSETS_DIR`（默认 `<EPS_DATA_DIR>/assets`）在 `users/<userId>/` 下存放个人文件。`EPS_JOB_RESOURCES_DIR`（默认 `<EPS_DATA_DIR>/job-resources`）存放草稿树、不可变修订快照与删除归档。
- 备份需要同时覆盖 `EPS_DATA_DIR` 与 `EPS_JOB_RESOURCES_DIR`。如果把 `EPS_ASSETS_DIR` 设置在 `EPS_DATA_DIR` 之外，也要一并备份。这些目录包含作业定义、文件内容与已安装插件。
- 需要一致副本时，请先停止服务再复制数据目录，或使用包含 WAL 文件的 SQLite 专用备份方式。不要只复制部分数据库状态。
- 数据库迁移在打开数据库时自动执行，当前数据库结构版本为 v5。升级前先备份；不要让两个服务进程同时使用同一份数据目录。
- 从旧版部署升级（包括 YAML 导入与个人文件迁移）见[迁移指南](migration.zh-CN.md)。

## 插件

外部插件通过「插件」页面或 `eps plugin` 命令行安装，存放在 `<EPS_DATA_DIR>/plugins/`，因此会随数据目录一起备份。插件源码位于独立仓库；包结构、发布索引与带校验的安装流程由[插件规范](plugin-spec.zh-CN.md)定义。

无法访问 GitHub 的主机可以先用 `eps plugin fetch` 制作离线包，再用 `eps plugin resolve-bundle` 解析，并用 `eps plugin install-bundle` 安装。只有使用私有 GitHub 插件仓库时才需要设置 `EPS_GITHUB_TOKEN`；该令牌不会写入离线包、数据库或日志。

## 安全检查清单

- 首次启动前设置强 `EPS_ADMIN_PASSWORD`，或在首次登录后立即通过账号菜单修改默认密码。不要把 `admin` / `admin123` 暴露到网络。
- 生产环境只通过 HTTPS 提供控制台，并设置 `EPS_COOKIE_SECURE=1`。
- 放在反向代理之后时绑定回环地址，并且只对可信代理设置 `EPS_TRUST_PROXY`。
- 限制数据目录的文件系统权限；备份中包含作业定义与文件内容。
- 只安装可信插件：插件以服务账号权限运行，清单中的权限只是披露，不是沙箱。信任模型与漏洞报告流程见 [SECURITY.zh-CN.md](../SECURITY.zh-CN.md)。
- 把凭据放在环境变量或密钥提供方中，并在节点与钩子里使用 `secretRef`；不要写入作业 YAML、节点输出、日志或导出文件。

## 相关文档

- [架构：部署假设](architecture.zh-CN.md#部署假设)
- [安全](../SECURITY.zh-CN.md)
- [迁移指南](migration.zh-CN.md)
- [插件规范](plugin-spec.zh-CN.md)
- [作业级资源](job-resources.zh-CN.md)
- [文档索引](README.zh-CN.md)
