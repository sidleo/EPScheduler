# EPScheduler 文档

[English](README.md) | 简体中文

本目录是 EPScheduler 的参考文档。新读者可以先看[项目 README](../README.zh-CN.md)与[入门指南](getting-started.zh-CN.md)；运维、插件作者与贡献者可以直接按下面的阅读路径进入。

## 阅读路径

- **先试一试：** [README 快速开始](../README.zh-CN.md#快速开始) → [入门](getting-started.zh-CN.md) → [通用节点包](../plugins/general/README.zh-CN.md)。
- **给团队部署：** [部署与配置](deployment.zh-CN.md) → [安全](../SECURITY.zh-CN.md) → [作业级资源](job-resources.zh-CN.md)。
- **开发插件：** [插件规范](plugin-spec.zh-CN.md) → [插件开发工具包](../packages/plugin-tooling/README.zh-CN.md) → [示例](../examples/README.zh-CN.md)。
- **参与内核开发：** [架构](architecture.zh-CN.md) → [HTTP API 契约](api-contract.zh-CN.md) → [测试](../tests/README.zh-CN.md) → [参与贡献](../CONTRIBUTING.zh-CN.md)。
- **升级旧版部署：** [迁移指南](migration.zh-CN.md) → [作业级资源](job-resources.zh-CN.md)。

## 指南

| 文档 | 回答什么问题 |
|---|---|
| [入门](getting-started.zh-CN.md) | 作业、节点、修订与运行分别是什么？怎样创建并发布第一个工作流？测试运行与正式运行有什么区别？ |
| [部署与配置](deployment.zh-CN.md) | 怎样在单台服务器上安全运行 EPScheduler？有哪些环境变量、需要备份什么？插件与密钥在生产环境如何使用？ |

## 参考

| 文档 | 回答什么问题 |
|---|---|
| [架构](architecture.zh-CN.md) | 内核、内置插件、持久化、执行、信任模型与部署怎样组织？ |
| [HTTP API 契约](api-contract.zh-CN.md) | 有哪些端点、请求/响应结构、错误码、认证规则、事件与插件扩展？ |
| [作业级资源](job-resources.zh-CN.md) | 作业文件、修订快照、`job://` 引用、限制、迁移与执行语义如何工作？ |
| [插件规范](plugin-spec.zh-CN.md) | 插件仓库、清单、发布索引、运行时契约与安装流程如何定义？ |
| [迁移指南](migration.zh-CN.md) | 旧版 YAML 导出、运行历史与数据库结构升级如何对应到版本 1？ |
| [Web 设计系统](../apps/web/DESIGN.zh-CN.md) | 控制台页面遵循哪些视觉、交互与无障碍规则？ |

## 相关资料

- [通用节点包](../plugins/general/README.zh-CN.md) —— 内置通用节点的配置、输出、测试通道行为与运行环境。
- [插件开发工具包](../packages/plugin-tooling/README.zh-CN.md) —— 清单校验、打包、作者测试辅助工具与命令行。
- [示例](../examples/README.zh-CN.md) —— 单包与多包插件仓库模板。
- [测试](../tests/README.zh-CN.md) —— 独立测试套件、环境变量与浏览器端到端测试。
- [品牌素材](../brand/README.zh-CN.md) —— 标志变体、色板与使用规则。
- [参与贡献](../CONTRIBUTING.zh-CN.md) 与 [安全](../SECURITY.zh-CN.md) —— 开发流程、信任模型与漏洞报告。

控制台界面目前为简体中文；API、CLI 帮助与本目录文档均为中英双语。
