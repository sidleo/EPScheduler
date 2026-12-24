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
