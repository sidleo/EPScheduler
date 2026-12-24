# 参与贡献

[English](CONTRIBUTING.md) | 简体中文

感谢你帮助改进 EPScheduler。项目仍处于早期里程碑阶段；开始大规模改动前请先提交 issue，以便先就契约达成一致。

## 开发环境搭建

```bash
corepack enable
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

需要 Node.js 24+ 与 pnpm 11+。默认的 SQLite 存储使用 Node 内置的 `node:sqlite`，因此无需构建原生数据库。

浏览器端到端测试位于独立的 `tests/` 包：

```bash
cd tests && npm ci && npm run e2e
```

## 架构原则：一切皆插件

业务能力一律作为插件交付，不向内核堆业务代码；不能因为把代码放进 `core` 更快就绕过边界：

- 当前仓库只包含 EPScheduler 自身源码与 `plugins/<name>` 下的内置插件（当前为 general、nodes、assets、jobs、runs、backfill、alerts、scheduler、catalog、admin；包名 `@epscheduler/plugin-<name>`）。`plugins/` 下没有 `builtin`/`external` 子目录。外置插件不在本仓库：源码在独立仓库/目录（例如兄弟目录 `../EPScheduler_feishu` 仓库），运行时安装副本位于 `<EPS_DATA_DIR>/plugins/`（默认 `data/plugins/`，被 `.gitignore` 忽略）。禁止重新引入 `plugins/builtin`、`plugins/external`，或把外置插件源码、安装副本纳入版本控制。
- `packages/` 只放 `core`、`sdk` 与 `plugin-tooling`；不得在 `packages/` 新增 `plugin-*` 包或业务功能模块，也不得向 `core` 重新加入 `feature-*`/`builtin-features` 业务实现。
- `core` 只保留最小内核与无法插件化的基础服务；新增路由、页面、调度、告警、密钥/触发 provider 等业务能力一律放进插件包。`apps/server` 只做组合根；`apps/web` 只做控制台壳与扩展宿主；`apps/cli/src/commands` 只放 CLI 命令组，不是插件包。
- 内置与外置只按加载/发行方式区分，共用同一插件契约；对外 API、旧 URL、包名与 testid 的兼容别名只能放在明确的兼容层，新代码不得沿用已淘汰的内部名字（`packages/plugin-*`、`plugin-kit`、`plugins/builtin`、`plugins/external`、`apps/cli/src/plugins`、`src/plugins`、`BackfillPage`、`SystemPage`）。
- 新增功能前先确定归属插件，更新 manifest/组件/slot，并补齐测试与中英文文档；参见 `docs/architecture.zh-CN.md` 与 `docs/plugin-spec.zh-CN.md`。

## 基本规则

- 修改公开接口前，请先阅读 `docs/architecture.zh-CN.md`、`docs/api-contract.zh-CN.md` 与 `docs/plugin-spec.zh-CN.md`。
- 公开仓库内容不得包含凭据、个人路径、客户/业务数据以及组织专属的节点名称。示例使用中性的占位符。
- 一个 pull request 应只聚焦一件事。行为变更需新增或更新测试，并在描述中附上你运行过的命令。
- 不要在插件包中添加安装期生命周期脚本。插件以预构建的 tarball + 校验和的形式分发。
- 生成产物、本地数据目录、`.env` 文件与报告不提交入库。

## 插件作者

规范契约见 [docs/plugin-spec.zh-CN.md](docs/plugin-spec.zh-CN.md)。从 `examples/` 下的模板开始，并在发布 release 索引前运行 plugin-tooling 检查。

## 报告安全问题

不要为漏洞或泄露的凭据提交公开 issue。请按照 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 操作。
