# 迁移旧版 EPScheduler 部署

[English](migration.md) | 简体中文

本指南涵盖公开的 v1 迁移契约。组织专属的
作业名称、代码资产、提供者实现与生产证据
属于私有运维仓库，不在此处。

## 范围

迁移内容：

- 通过旧版 YAML 导出格式迁移作业定义与修订；
- 通过安装匹配的节点包迁移节点类型：通用节点随
  `plugins/general` 提供，组织专属节点来自私有插件
  仓库，遵循相同的 `engines.epscheduler` / `apiVersion` 契约；
- 将文件部署到 v1 主机上各用户的个人作用域 `EPS_ASSETS_DIR/users/<userId>/`
  以迁移作业代码与 SQL 资产（升级时，放在旧基础根目录下的所有普通文件会在启动时
  一次性复制到符合条件的用户个人根；见
  [api-contract.md](api-contract.zh-CN.md#代码资产)）；
- 通过部署环境或密钥引用迁移凭据，绝不
  通过公开仓库中的导出作业 YAML 传递凭据。

运行历史与审计历史不会重写到新数据库。在切流
验收前，请把旧数据库保留为只读归档。

## 旧版 YAML 导入

`POST /api/transfer/import/preview` 接受旧版导出结构：

```yaml
schema_version: 1
jobs:
  - schema_version: 1
    job:
      code: example_job
      name: Example
      group_name: Examples
      schedule: { kind: cron, cron: "0 9 * * *", timezone: Asia/Shanghai }
      # ...
    graph:
      nodes:
        - node_key: n1
          type_code: general.noop
          config: {}
      edges: []
      hooks: []
```

导入会把 snake_case 字段映射为 v1 的 camelCase 草稿，保留作业 code、
节点 key 与节点类型 code，并让新作业保持停用状态。对于
`general.script` 节点，旧版 `python` 配置字段会重命名为
`runtime`（所选 Python 解释器）；缺少 `language` 字段的
旧配置按 `python` 处理。旧文件中的 `enabled` 是给操作员的
元数据；请只在 v1 中完成校验、测试运行与发布后再启用。

旧版 YAML 的 `owner` 字段仅作信息展示，导入时会被忽略：导入者成为新作业的
负责人（见 api-contract.zh-CN.md「作业访问控制」）。从早期 v1 数据库升级的
存量作业只把旧的 `draft_json.owner` 作为迁移输入；它不再被返回，也不可编辑。

在多语言节点之前创建的既有 v1 开发数据库，其草稿可能
仍包含旧的 `general.script` 配置字段 `python`。请重新导入
旧版 YAML（或用 `runtime` 重新保存该草稿）后再校验和
发布；已存储的修订是不可变的，升级时不会被改写
（运行只会忽略被替换的 `python` 字段，并在 `runtime` 缺失时使用默认运行时）。

旧版节点专属校验规则不会随图自动加载。
v1 图校验器检查类型、schema、变量来源、
条件、钩子与调度；当插件实现了额外校验时，
相应的提供者校验才会运行。迁移过程中请比对校验结果，并把缺失的
提供者级规则迁入私有插件。

## 1.2.2 行为变化

升级到 `@epscheduler/plugin-general` 1.2.2 会改变两项安全默认值。切换前请检查
依赖旧行为的作业：

- `general.code` 的测试通道现在默认 `test_mode=skip`（只预览，不执行入口函数）。
  需要测试运行时执行入口函数的代码节点，请显式设置 `test_mode: execute`；`check`
  只导入模块并确认入口可调用（模块顶层代码仍会执行）。真实运行不受 `test_mode`
  影响。
- `general.script` 现在默认 `pass_params_env=false`；除非设置
  `pass_params_env: true`，否则不再把参数值注入 `EPS_PARAM_<NAME>` 环境变量。
  显式开启后，`params_env_keys` 可限定只注入列出的键（列表为空时保留注入全部合法键
  的旧行为）；声明的键不存在或大小写折叠后重名会校验失败，不再静默跳过。
  `EPS_JOB_CODE`、`EPS_RUN_SEQ`、`EPS_NODE_KEY` 与 `EPS_CHANNEL` 始终注入。

`@epscheduler/plugin-general` 1.2.2 还新增六个节点（`general.file_list`、
`general.file_read`、`general.file_write`、`general.rows_transform`、
`general.job_call`、`general.foreach`），并把 `general.glue` 的展示名改为
「字段映射」。`general.job_call`/`general.foreach` 需要服务端提供 `subjobs`
运行时能力；旧服务端会以清晰错误失败。内置 general 插件不能作为外部包安装或替换
（`plugin.builtin_name_reserved`），因此这些节点需要配套的服务端版本。
`general.http_request` 支持通过 `ctx.secrets`（`EPS_SECRET_<NAME>`）解析的
`auth`（`bearer`/`basic`/`header`/`query`），不要把明文令牌写进请求头；
`max_response_bytes`（默认 10,000,000，最大 500,000,000）会在 Content-Length
或流式读取超过上限时中止响应并报错，而不是继续缓冲。

外置插件在各自的独立仓库中开发和发布。外置飞书插件（含配置与节点说明）文档位于其独立仓库的
README（例如兄弟目录 `EPScheduler_feishu` 仓库），其版本与节点文档不在本仓库维护。

## 作业级资源升级

升级会幂等应用 migration v4：创建 `job_resources`、`job_resource_revisions` 与
`job_resource_archives`，并新增 `job_revisions.resources_digest` 与
`runs.resources_digest`/`resources_from`。已有个人文件与数据库行不会被改写；旧修订的
`resources_digest` 为 `""`，已有运行的 `resources_from` 为 `"none"`。作业资源位于
`EPS_JOB_RESOURCES_DIR`（默认 `<dataDir>/job-resources`，被 `.gitignore` 忽略），必须与
`EPS_DATA_DIR` 一起备份与部署。

既有无前缀引用继续解析为个人共享资源。新的编辑器上传/选择默认使用作业作用域
（`job://jobs/<basename>` 或 `job://scripts/<basename>`），旧无前缀引用显示兼容徽标。按作业
显式执行 `POST /api/jobs/:code/resources/migrate`（或 Web 预览/确认流程，或先
`eps job resource migrate --dry-run` 再去掉 `--dry-run`）进行迁移；迁移把个人文件复制进作业
草稿，绝不删除个人源文件。发布快照作业资源并记录 `resourcesDigest`；回滚恢复目标修订的草稿
资源；没有资源的旧修订回滚时清空草稿资源。带有 `job://` 引用的正式运行及其重试/重跑必须
有已记录快照，快照缺失或损坏返回 `job_resource_missing`，绝不回退到草稿。

默认 YAML 导出/导入不变。若要把作业资源随作业一起迁移，使用
`GET /api/jobs/:code/export?include=resources`（或 `eps job resource export`），再以 bundle 调用
`POST /api/transfer/import/preview|apply`（或 `eps job resource import --apply`）；导入绝不覆盖
已有作业。删除作业会归档其草稿/修订资源；`GET /api/jobs/resource-archives` 与
`POST /api/jobs/resource-archives/:id/restore`（或 `eps job resource archive list|restore`）列出
并恢复归档为停用且无 webhook token 的作业。详见 [job-resources.zh-CN.md](job-resources.zh-CN.md)。

## 作业负责人与授权升级

migration v5 新增 `jobs.owner_user_id` 与 `job_authorizations` 表
（`job_code`、`user_id`、`granted_by`、`created_at`；作业或用户删除时外键级联）。
首次升级且新增该列时，`ALTER TABLE jobs ADD COLUMN owner_user_id` 与一次性回填在
同一事务内执行：用存量自由文本 `draft_json.owner`（去除首尾空白）与
`users.username` 精确匹配回填；未匹配、为空或草稿损坏的作业保持
`owner_user_id = NULL`：这些作业及其运行/资源仅管理员可见可操作，直到管理员通过
`PUT /api/jobs/:code/access` 指定负责人。其他用户的授权行会保留但在无负责人期间
不生效，重新指定有效负责人后恢复生效。回填只在新增列时执行一次，之后创建同名用户不会
自动继承无主作业。存量作业的授权名单为空。删除用户会在删除用户的同一事务中清空其
拥有作业的 `owner_user_id` 并删除其本人的授权记录；其他用户的授权保留（无负责人期间
不生效）。删除作业的归档清单会保存负责人与授权名单，恢复归档时若相关账号仍存在则一并
恢复。只有真正 pre-v5 的归档 manifest（job 对象没有 `owner_user_id` 属性）才回退按
旧负责人文本匹配；现代归档的 `owner_user_id` 为 null 或账号已删除时恢复为无负责人，
恢复的授权在无负责人期间不生效。

迁移后的旧 YAML 导入会忽略 `owner` 字段：新作业归导入人所有。复制作业同样归复制人，
不继承源作业的授权。详见 [api-contract.zh-CN.md](api-contract.zh-CN.md#作业访问控制)。

## 运行历史模式兼容

升级时会在启动阶段为现有 `runs` 表幂等补上可为空的 `parent_job_code`、
`parent_run_seq` 与 `parent_node_key` 列，并创建 `(parent_job_code, parent_run_seq)`
索引。这是原地兼容步骤：`schema_migrations` 包含 `[1, 2, 3, 4, 5]`（v4 新增作业资源，v5 新增作业负责人与授权），
历史运行数据保留且父字段读回为 `null`，不需要单独执行迁移命令。`RunSummary`/`RunDetail` 始终包含这
三个可空字段；`GET /api/runs` 支持成对使用 `parentJobCode`+`parentRunSeq` 或使用
`rootOnly=1` 查看运行树。

## 私有提供者

私有插件仓库每次发版发布一个 `eps-plugins.json`，并为每个包发布一个
tarball。首个迁移版本可以通过内置的 worker 进程包装
既有 Python SDK 行为，同时保持节点类型 code、配置
schema 与输出键不变。worker 及其依赖由
运维方提供；公开宿主不安装 Python 包。

私有仓库还负责：

- 不让部署 runbook 与真实作业导出进入公开仓库；
- 记录所需的解释器/运行时与环境变量；
- 在切流前检查迁移作业使用的每个活动节点 code 与钩子
  都可用且健康。

## 验收门

1. **导入对等**：每个迁移作业的归一化图、
   调度、默认参数、重试/超时设置、资源与钩子
   都与旧定义相同（忽略明确声明不支持的字段）。
2. **提供者健康**：迁移作业使用的每个 `typeCode` 都能解析到
   可用提供者；发布时记录钉住的版本。
3. **校验**：图校验通过；与旧提供者校验之间任何预期的差异
   都经过评审并记录。
4. **测试通道**：测试运行产生预期的数据流，并且对标记
   `sideEffects` 的节点绝不触发外部副作用。
5. **受控真实运行**：先针对非生产目标运行代表性作业，
   验证输出与副作用，并记录证据。
6. **调度对等**：受控的短间隔/cron 检查确认
   时区、下次运行时间计算、并发策略与重启恢复。
7. **RBAC/审计**：对触发/编辑/发布/管理员插件管理的
   角色限制进行演练；审计记录不含密钥。
8. **回滚**：旧服务与数据库保持可运行，且
   已记录的回滚能无数据丢失地把流量切回它们。

生产切流是单独且需明确批准的操作。公开
仓库只提供上述机制，以及演练同一导入/校验/运行流水线的
合成夹具。
