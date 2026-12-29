# EPScheduler Web 控制台设计基线

[English](DESIGN.md) | 简体中文

> 适用：`apps/web`（React 19 + Vite 7 + TypeScript strict + Ant Design 6 + @xyflow/react 12 + react-router-dom 7 + dayjs）。
> 本文是实现的唯一设计口径：色彩、字型、间距、圆角、阴影、状态色、信息架构与页面布局均以此为准。
> 风格关键词：**中文暖纸编辑风、墨黑主操作、克制的运营控制台**。不做旧页面复刻，不使用企业标识、业务词、外部字体、外部图片或匿名统计。

## 1. 设计方向

> **适用范围（强制）**：本暖纸编辑风是 EPScheduler 所有 Web 页面的唯一视觉基线，包括现有与后续新增的内置页面以及插件自有 iframe 页面。新页面必须复用本文件的令牌与组件规则，不得另起第二套主题、引入外部字体或采用不同的按钮/卡片/焦点语言；改版既有页面时，须在同一次改动中迁移到本基线。验收标准（axe 严重/致命 0、文字对比度可读、1440/1024/819 无横向溢出、焦点可见、保持 testid 与文案）同样适用于所有新页面。

1. **状态先行**：运营人员打开页面先看清「什么在跑、什么失败、什么没发布」。颜色只承担语义：状态色只用于状态徽标、画布节点与提示条，不做装饰性渐变或大色块。
2. **暖纸 + 墨黑**：暖纸画布 `#FCFAF8`、白色内容卡片、暖色细线 `#F0EBE5`、墨色文本阶梯，主强调色改为墨黑 `#111111` 用于药丸主操作。橙色 `#FB8147` 只留给焦点环与少量点缀，绝不作为主按钮底色。语义色使用浅底 + 可读深色文字 + 同色系细线；危险操作保留独立警示红。这是把暖纸编辑风参考适配为高密度运营控制台：不使用营销 Hero、视频、自定义光标、滚动揭示或打字机效果。
3. **服务于扫读的编辑式留白**：正文 14px、辅助说明 12px，页面标题 30px/400、卡片标题 18px/700；卡片内边距 20–24px、圆角 24px；每屏一个墨黑药丸主按钮，次要操作为 1px 墨色描边药丸。
4. **编辑一条主线**：作业编辑器采用「节点目录 → 画布 → 属性面板」三区；保存、校验、测试运行、真实运行、发布、启停、修订历史在同一页头可达。宽屏（≥1360px）三栏并列，<1360px（含 1280）左右两区收入抽屉，画布不被挤压。
5. **可信与可恢复**：危险操作（删除作业/用户、停止运行、真实模式运行、停用/卸载/回滚插件）一律二次确认，确认框标题与正文点名对象、说清后果，确认按钮使用危险色并写动作词，默认焦点落在取消。所有失败都保留原因、可重试、不吞错。
6. **诚实的数据来源**：默认直连真实 `/api`。仅当显式设置 `VITE_USE_MOCK=true` 时启用本地演示数据，并在顶栏持续显示「演示数据」徽标；真实后端未实现的接口显示明确的错误/不可用态，不用假数据伪装。
7. **静止扁平，悬停/浮层才有层次**：白色卡片静止无投影（只有暖色细线），交互卡片/节点悬停抬升，浮层使用柔和阴影。暖色表面（`#FCFAF8` / `#F7F3EF` / `#F0EBE5` / `#E8E2DA`）取代冷灰蓝；使用系统 PingFang SC / Noto Sans SC 与 Geist Mono 回退等宽栈，不引入外部字体、图片、企业标识或统计。

## 2. 设计令牌

所有令牌在 `src/styles/tokens.css` 定义为 CSS 自定义属性，同时映射到 Ant Design `ConfigProvider` 的 `theme.token` 与 `@xyflow/react` 变量；组件样式中不写裸色值。

### 2.1 颜色

| 令牌 | 值 | 用途 |
|---|---|---|
| `--color-bg` | `#FCFAF8` | 暖纸页面画布 |
| `--color-bg-subtle` | `#F7F3EF` | 次级暖表面、表头、只读区域 |
| `--color-surface` | `#FFFFFF` | 卡片、面板、弹层 |
| `--color-surface-hover` | `#F7F3EF` | 行/项悬停 |
| `--color-surface-active` | `#F0EBE5` | 选中项/暖色激活底 |
| `--color-border` | `#F0EBE5` | 暖色细分隔线、卡片描边 |
| `--color-border-strong` | `#E8E2DA` | 分组边界、强暖色描边 |
| `--color-control-border` | `#8F877F` | 输入框/控件描边（暖中性灰，对白底 ≥3:1） |
| `--color-text` | `#1A1A1A` | 主墨色文本 |
| `--color-text-secondary` | `#4A4A4A` | 次要文本 |
| `--color-text-tertiary` | `#666666` | 辅助说明、占位（≥4.5:1） |
| `--color-text-disabled` | `#6B6B6B` | 禁用文字（保持可读，不用浅灰正文） |
| `--color-primary` | `#111111` | 墨黑主强调（白字对比度 >16:1） |
| `--color-primary-hover` | `#2B2B2B` | 主色悬停 |
| `--color-primary-active` | `#000000` | 主色按下 |
| `--color-primary-soft` | `#F0EBE5` | 暖色选中/主色浅底 |
| `--color-primary-border` | `#D8D1C8` | 暖色浅描边 |
| `--color-focus` | `#FB8147` | 橙色焦点环（2px 实线 + 2px 偏移）；绝不作为主按钮底色 |
| `--color-danger` | `#C0362C` | 危险操作/失败文字 |
| `--color-danger-hover` / `--color-danger-active` | `#A62D25` / `#8F241E` | 危险悬停/按下 |
| `--color-danger-soft` / `--color-danger-border` | `#FCEDEA` / `#F1BDB6` | 失败浅底/描边 |
| `--color-warning` | `#8A5300` | 警告文本（对 `#FFF4E2` 约 5.5:1） |
| `--color-warning-soft` / `--color-warning-border` | `#FFF4E2` / `#F0D39A` | 警告浅底/描边 |
| `--color-success` | `#1F6F2E` | 成功文本（对白底 ≥5.9:1） |
| `--color-success-soft` / `--color-success-border` | `#EDF6EA` / `#CFE8C8` | 成功浅底/描边 |
| `--color-info` | `#1D4ED8` | 信息/运行中文本 |
| `--color-info-soft` / `--color-info-border` | `#EEF4FF` / `#C7D8FB` | 信息浅底/描边 |
| `--color-neutral` | `#4A4A4A` | 中性状态文本 |
| `--color-neutral-soft` / `--color-neutral-border` | `#F0EDE8` / `#DDD6CC` | 中性状态浅底/描边 |
| `--color-overlay` / `--color-mask` | `rgba(20, 16, 12, 0.42)` | 暖色弹层遮罩 |
| `--color-disabled-bg` / `--color-disabled-text` / `--color-disabled-border` | `#F2EEE9` / `#6B6B6B` / `#E8E2DA` | 禁用控件 |
| `--color-topbar` | `rgba(252, 250, 248, 0.92)` | 顶栏暖纸半透明底（配合模糊） |
| `--color-hover-wash` | `rgba(20, 16, 12, 0.04)` | 描边按钮悬停浅洗色 |
| `--color-code-inline-bg` / `--color-code-inline-text` | `#ECEEEF` / `#3F4046` | 行内代码芯片 |
| `--color-code-text` | `#383A42` | 浅色代码/日志文本 |

### 2.2 状态色映射（文字 + 图标 + 色彩同时表达，不单靠颜色）

| 语义 | 运行状态 RunStatus | 节点状态 NodeStatus | 徽标色 |
|---|---|---|---|
| 等待 | `pending` | `pending` | 暖中性灰 `neutral` |
| 运行中 | `running` | `running` | 信息蓝 `info` + 旋转/脉冲图标 |
| 成功 | `success` | `success` | 成功绿 `success` |
| 失败 | `failed` | `failed` | 危险红 `danger` |
| 已取消 | `cancelled` | `cancelled` | 暖中性灰 `neutral` |
| 已中断 | `interrupted` | — | 警告琥珀 `warning` |
| 已跳过 | — | `skipped` | 暖中性灰 `neutral`（虚线描边） |

插件状态：`active` 成功绿（已启用），`disabled` 中性暖灰（已停用），`failed` 危险红（异常）。
修订状态：`revisionDirty=true` 警告琥珀「有未发布修改」；`revisionDirty=false` 且 `revisionNo!=null` 成功绿「已发布 rN」；`revisionNo=null` 中性「未发布」。
状态徽标统一使用语义浅底 + 同色系可读深字 + 细描边；颜色始终与文案、图标同时出现。

### 2.3 字型

| 令牌 | 值 |
|---|---|
| `--font-sans` | `"PingFang SC", -apple-system, BlinkMacSystemFont, "MiSans", "Noto Sans SC", "Microsoft YaHei", "Hiragino Sans GB", "Segoe UI", sans-serif` |
| `--font-mono` | `"Geist Mono", ui-monospace, "SFMono-Regular", "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", Menlo, monospace` |

| 令牌 | 字号/行高/字重 | 用途 |
|---|---|---|
| `--text-page-title` | 30px / 1.25 / 400（字距 -0.01em） | 页面 h1——以字号与留白而非加粗建立编辑式层级 |
| `--text-section` | 18px / 24px / 700（字距 -0.18px） | 卡片/区块标题 |
| `--text-subsection` | 14px / 22px / 600 | 表单分组标题、面板标题 |
| `--text-body` | 14px / 22px / 400 | 正文、表单、表格主信息 |
| `--text-small` | 13px / 20px / 400 | 次要表格、说明 |
| `--text-caption` | 12px / 18px / 400 | 表头、徽标、辅助说明（最小可读字号，不低于 12px） |
| `--text-code` | 12px / 22px / 400 | 日志、JSON、YAML、标识符（等宽） |

数字（时间、耗时、计数、版本号、运行序号）统一 `font-variant-numeric: tabular-nums`；编码、SHA-256、版本号与关键统计使用等宽栈（有 Geist Mono 时优先，否则 ui-monospace）。耗时统一格式：小于 1s 显示 `350ms`，否则 `1.2s`、`2m 05s`、`1h 03m`；未结束显示 `—`。不加载外部字体，各平台使用系统栈。

### 2.4 间距

4px 基准：`--space-1: 4px`、`--space-2: 8px`、`--space-3: 12px`、`--space-4: 16px`、`--space-5: 20px`、`--space-6: 24px`、`--space-8: 32px`、`--space-10: 40px`。

约定：页头到内容 20px；卡片内边距 20–24px（紧凑卡片 14px）；表单分组间距 18–20px；筛选项间距 12px；按钮组间距 8px；内容区上 28px / 左右 24px / 下 40px（<1200px 左右 16px；移动端 20/16/32）。

### 2.5 圆角

`--radius-xs: 4px`（徽标、标签、行内代码）、`--radius-sm: 8px`（小控件、菜单项、行内块）、`--radius-md: 12px`（输入框/选择器用 10px，代码块、表格容器；统计块 16px）、`--radius-lg: 16px`（交互卡片、画布节点、下拉/弹层、登录演示块）、`--radius-xl: 24px`（主卡片与弹窗；移动端卡片 18px）、`--radius-pill: 999px`（主/次/动作按钮、登录提交、用户菜单触发）。输入框/选择器 10px；登录卡 28px；纯图标按钮为圆形。

### 2.6 阴影

`--shadow-xs: 0 1px 2px rgba(26, 22, 18, 0.03)`；`--shadow-sm: 0 8px 28px rgba(26, 22, 18, 0.08)`；`--shadow-md: 0 4px 24px rgba(20, 16, 12, 0.08), 0 1px 4px rgba(20, 16, 12, 0.04)`；`--shadow-focus: 0 0 0 3px rgba(251, 129, 71, 0.28)`。白色卡片静止时扁平（仅暖色细线，无投影）；交互卡片/节点悬停时 `translateY(-1px)` + `--shadow-sm`；下拉、弹层、消息与弹窗使用 `--shadow-md`。

### 2.7 布局令牌

`--layout-sidebar: 216px`；`--layout-sidebar-collapsed: 60px`；`--layout-topbar: 56px`；`--layout-page-pad: 24px`（<1200px 为 16px）；`--layout-editor-palette: 220px`；`--layout-editor-inspector: 330px`；`--layout-content-max: 1600px`；`--z-header: 20`。

### 2.8 动效

仅用于状态反馈与悬停抬升：`--motion-fast: 140ms ease`、`--motion-base: 220ms cubic-bezier(0.23, 1, 0.32, 1)`。悬停抬升/微阴影使用基础曲线；颜色/透明度过渡使用快速曲线。支持 `prefers-reduced-motion: reduce` 时关闭过渡与旋转动画（运行中改为静态圆点）。控制台不使用自定义光标、打字/揭示动画或公告跑马灯。

### 2.9 组件样式（实现契约）

- **外壳**：暖纸应用底色；侧栏米白 `#FCFAF8` + 右侧 `#F0EBE5` 细线；黑色品牌标（32px、圆角 10px）+ 16px/600 字标 + 11px 次要副标题；导航项高 40px、圆角 10px，悬停暖色 `#F0EBE5`，激活为实心墨黑药丸 + 白字/白图标（无左侧竖条）；顶栏半透明暖纸（`--color-topbar` + 10px 模糊）底部细线；面包屑 13px 暖次要文字，当前页为墨色；用户菜单药丸暖色悬停、黑色圆形头像；内容区上 28px/左右 24px/下 40px。
- **登录 `/login`**：暖纸画布带轻微暖色径向晕染；品牌居中（48px 黑色圆角 14 标识、34px/500 字标、13px 副标题）；白色卡片 1px 暖细线、28px 圆角、34px 内边距、柔和 `--shadow-md`；标题 28px/500；全宽 46px 墨黑药丸提交；暖色 `#F7F3EF` 演示区（16px 圆角、无琥珀虚线）；次要文案 `#666`。
- **页头与卡片**：页面标题 30px/400 + 14px 次要说明；卡片白底、1px 暖细线、24px 圆角、20–22px 内边距、静止无投影；卡片标题 18px/700、字距 -0.18px；移动端卡片 18px 圆角/16px 内边距、页面标题 26px。
- **按钮**：主按钮墨黑药丸（`999px`）白字，悬停 `#2B2B2B` + `translateY(-1px)` + 柔和深色阴影；次按钮透明/白底 + 1px 墨色描边药丸，悬停 `rgba(20,16,12,.04)` 浅洗 + `translateY(-1px)`；危险主按钮使用危险红药丸；危险描边为红字红边；纯图标按钮为圆形；链接/文字按钮保持文字（墨色），链接悬停下划线。
- **表单与表格**：输入框/选择器/日期选择 10px 圆角、暖强描边 `#8F877F`、白底、悬停墨色描边；焦点使用橙色 `controlOutline`/外框；label 13px/500 墨色；校验错误危险红；表格容器 14px 圆角，表头 `#FAF7F3` + 12px 次要文字，行以暖细线分隔、悬停 `#F7F3EF`，操作列固定右侧；分页项 8px 圆角。
- **弹窗与抽屉**：弹窗内容 24px 圆角、24px/26px 内边距、20px 标题、柔和 `--shadow-md`；确认标题 18px/600；抽屉头/身/尾暖色内边距与细线；下拉/选择面板 16px 圆角 + 柔和阴影，菜单项 10px 圆角；气泡 16px 圆角；Tooltip 12px 圆角墨色底 `#1A1A1A`；消息 14px 圆角。
- **提示条、标签、代码与日志**：提示条 12px 圆角，语义浅底/深字/细线；标签 4px 圆角；代码块与日志查看器为浅色——白/近白底、12px 圆角、12px 等宽 / 22px 行高、文本 `#383A42`，行内代码芯片 `#ECEEEF` 底 `#3F4046` 字；日志行悬停暖色 `#F7F3EF`。
- **编辑器与画布**：React Flow 画布底 `#FAF7F3`；节点卡白底、16px 圆角、`#E8E2DA` 暖细线、静止无投影，悬停抬升 + 描边 `#8F877F`；选中节点墨色描边 + 橙色焦点环（`0 0 0 2px white, 0 0 0 4px #FB8147`）；边 `#C9C0B5`（选中 `#1A1A1A`、连接线 `#FB8147`），边标签 `#4A4A4A` 于 `#FAF7F3` 上；小地图/控件白底 12px 圆角；运行节点 16px 圆角、静止白底，仅运行/失败状态使用柔和信息蓝/危险红语义浅底；节点列表项 12px 圆角。
- **设置与插件视图**：设置导航为白底 20px 圆角面板，激活行暖色 `#F7F3EF` + 墨字；统计块为暖色 `#FAF7F3` 16px 圆角、等宽数字；节点目录卡 18px 圆角、静止无投影、暖色悬停抬升；内置/第三方插件行沿用同一白卡细线语言。
- **插件自有 Web 页面**：由插件 `web/` 目录提供的页面在同源 iframe 中加载，不继承控制台样式。插件页面必须自带匹配暖纸语言的独立资源：`#FCFAF8` 画布、白底 24px 圆角卡片 + `#F0EBE5` 暖细线 + 静止无投影、`#FAF7F3` 表头与暖色行悬停、墨黑药丸主按钮（`#111111`/白字，悬停 `#2B2B2B`）、1px 墨色描边次按钮药丸、红色实心危险药丸（`#C0362C`）、橙色 `#FB8147` 仅作焦点环、4px 语义软色徽标 + 可读深字、10px 输入框 + `#8F877F` 描边、24px 圆角弹窗（头尾固定、内容内部滚动）、系统 PingFang SC + Geist Mono 回退栈，不引入外部字体/图片/网络请求。插件页面须保留既有 testid、API 路由、文案、键盘焦点与 Esc 行为。
- **无障碍**：橙色从不作为唯一语义线索；以上文本/语义配色保证基本对比度（关键正文在其表面 ≥4.5:1），所有可交互控件保留可见焦点环，状态始终同时用文案 + 图标 + 颜色表达，减少动效时关闭过渡。

## 3. 信息架构与路由

全局壳层：左侧固定导航（216px；<1200px 收为 60px 图标栏，保留 tooltip 与 `aria-label`），右侧顶部栏 56px（面包屑/当前页、演示数据徽标、用户菜单：显示名 + 角色，修改密码，退出登录）。

| 路由 | 页面 | 导航 | 访问角色 |
|---|---|---|---|
| `/login` | 登录 | 独立布局 | 未登录 |
| `/jobs` | 作业列表 | 作业 | 全部角色；非管理员只列出存在有效负责人且自己负责或被授权的作业（无负责人作业仅管理员可见） |
| `/jobs/:code` | 作业编辑器 | 作业（高亮） | 仅负责人、被授权人或管理员可读（不可见作业返回 404）；编辑/运行/发布按角色门控 |
| `/runs` | 运行历史（`?jobCode=`（兼容读取旧 `?job_code=`）、`?status=`、`?triggerType=` 或旧 `?trigger_type=` 可筛选） | 运行历史 | 全部角色；非管理员只列出可见作业的运行 |
| `/runs/:jobCode/:runSeq` | 运行详情 | 运行历史（高亮） | 仅负责人、被授权人或管理员可见（不可见作业返回 404） |
| `/batch-runs` | 批量运行（独立 backfill 插件页面 `batch-runs` / 组件 `web:batch-runs`；需要 `api:backfill`） | 批量运行 | 所有已登录角色；记录过滤为可见作业；backfill 插件、`web:batch-runs` 或 `api:backfill` 停用时页面隐藏/不可用；旧 `/backfill` 重定向到此 |
| `/alerts` | 告警中心（独立 alerts 插件页面 `alerts` / 组件 `web:alerts`；需要 `api:alerts`） | 告警中心 | 所有已登录角色；非管理员 feed 只包含可见作业的告警；alerts 插件、`web:alerts` 或 `api:alerts` 停用时页面隐藏/不可用 |
| `/catalog` | 节点目录 | 节点目录 | 全部角色 |
| `/files` | 文件管理（作业资源 + 我的共享文件；需要 assets 插件 `web:files` + `api:assets`） | 文件管理 | 所有已登录角色；viewer/operator 可管理自己的文件并浏览可见作业资源，但不能写入作业资源或编辑作业（作业资源写入需要 `edit`） |
| `/plugins` | 插件管理（安装向导；单一内置分组默认收起） | 插件（仅管理员） | 仅管理员（生命周期/管理接口需 admin；`GET /api/plugins` 所有角色可读）；非管理员直达显示无权限页 |
| `/settings` | 设置（符合条件的 admin 可用 `?tab=info|users|audit`；所有角色可用插件设置分区） | 设置（所有已登录角色） | 所有已登录角色；页面由独立 `settings` 插件（页面 id `settings`、组件 `web:settings`、`canDisable:false`）承载，与 `admin` 解耦；admin 角色且 admin 插件启用时可见系统分区（用户/审计还要求 `api:users`/`api:audits`），其它角色或 admin 停用时只显示插件设置 |
| `/system` | 旧路径重定向到 `/settings`（保留查询串与 hash） | — | 与目标页相同的访问规则 |
| `*` | 404 | — | 提供返回作业列表入口 |

角色能力（前端按层级 `admin > editor > operator > viewer` 门控，后端仍为最终裁决）：只能查看存在有效负责人且自己负责或被授权的作业及其运行、告警与资源（管理员可见全部）；`operator+` 可运行/停止/重试；`editor+` 可新建/编辑/保存/校验/发布/回滚修订/启停作业/删除作业；`admin` 可管理插件、用户、审计。文件管理独立于作业编辑：所有已登录角色可在 `/files` 管理自己的个人文件并浏览可见作业资源，但不会因此获得作业编辑权限或写入作业资源的能力（作业资源写入需要 `editor+`，服务端仍做最终裁决）。无权限操作不渲染或置为禁用并说明原因（tooltip/旁注）。

## 4. 全局组件规范

- **页头 PageHeader**：左：h1（30px/400，字距 -0.01em）+ 一行说明（14px 次要文本）；右：主操作与次操作（药丸按钮组，8px 间距）。页头下方 20px 进入内容。
- **卡片 Card**：白底、`1px solid var(--color-border)` 暖细线、圆角 24（移动端 18）、内边距 20–22px（移动端 16px）、静止无投影；标题 18px/700（字距 -0.18px），右侧可放筛选与操作。
- **状态徽标 StatusTag**：`icon + 中文文案`，圆角 4，语义浅底 + 同色系可读深字 + 浅描边；高度 22px；不用 antd 默认多色 tag 调色。
- **按钮层级**：每屏一个主按钮（墨黑药丸，实心 `#111111` 白字）；次要操作为透明/白底 1px 墨色描边药丸；危险描边为红字红边，仅确认弹窗内危险实心；链接/文字按钮保持文字（墨色，链接悬停下划线）。编辑器工具栏按状态定唯一主按钮：存在未保存修改时「保存」为主，干净且可发布时「发布」为主；「真实运行」用危险描边，仅确认弹窗内危险实心。确认按钮写动作词（如「删除作业」「停止运行」「确认安装」），不写「确定」。
- **确认弹窗**：标题 = 动作 + 对象；正文 = 后果 + 是否可恢复；`okButtonProps.danger: true`；所有危险确认（含自定义 Modal 的危险步骤）显式把初始焦点放到取消/返回按钮（`Modal.confirm` 用 `autoFocusButton: 'cancel'`，自定义 Modal 用 `autoFocus` 或打开后聚焦），保证打开后直接按 Enter 不触发危险动作；Esc 取消；关闭后焦点回到触发元素。
- **空态 / 错误态 / 加载态**：三者必须视觉可区分。加载用骨架或带文案的加载指示；空态给下一步动作（新建/清除筛选/去安装插件）；错误态给原因（`error.message`）+「重试」按钮；禁用给原因。
- **焦点**：全局 `:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }` 使用橙色 `#FB8147`；antd 控件同步 `controlOutline` 为同色橙；不隐藏任何焦点环。画布节点 `tabIndex=0`、Enter/Space 选中；画布提供「节点列表」键盘替代路径与「添加连线」表单（从/到选择）。
- **代码/日志/JSON 区**：浅色表面（白底代码块/日志查看器、12px 圆角、12px 等宽 / 22px 行高、文本 `#383A42`），行内代码芯片 `#ECEEEF` 底 + `#3F4046` 字；内部 `overflow:auto`、`white-space: pre-wrap; overflow-wrap:anywhere`（JSON/YAML），日志 `pre` 保留空白允许横向滚动但容器自身滚动，不撑破页面；长标识符可换行。
- **表格**：默认 `size="middle"`，表头 12px 次要文本 + 暖色 `#FAF7F3`，白底行以暖细线 `#F0EBE5` 分隔、悬停 `#F7F3EF`，行高约 44px；容器圆角 14px；长文本 `ellipsis` + `title`/详情；数字与时间使用等宽；操作列固定右侧（`fixed="right"`），表格自身 `scroll.x`，页面级不横向滚动。
- **图标**：统一 `@ant-design/icons`；纯图标按钮必须带 `aria-label` 与 `title`。

## 5. 关键页面线框

### 5.1 登录 `/login`

```
+------------------------------- 中性浅灰底 -------------------------------+
|                          [EPS]  EPScheduler                             |
|                    可视化 DAG 作业调度与插件化节点平台                      |
|                     +------------------------------+                   |
|                     | 登录                          |                   |
|                     | 用户名 [__________________]   |                   |
|                     | 密码   [______________ 显示]   |                   |
|                     | [ 登录中… / 登录 ]             |                   |
|                     | 错误条（凭据错误/网络错误区分）   |                   |
|                     +------------------------------+                   |
|                 （仅演示模式）演示账号：admin / editor / …                  |
+-------------------------------------------------------------------------+
```

居中单卡 400px（窄屏 `min(400px, 100% - 32px)`）；初始焦点用户名；Enter 提交；空字段就地校验；提交中按钮禁用并显示「登录中…」；登录成功跳回 `location.state.from`；失败保留用户名、清空密码；不回显口令。
- 自助修改密码：所有已登录角色都可在用户菜单进入「修改密码」（`user-menu-change-password`）。「修改密码」弹窗（`change-password-form`）包含原密码（`change-password-current`）、新密码（`change-password-new`；至少 6 位，不限制字符组成或最大长度）、确认新密码（`change-password-confirm`）、提示标题「修改后当前登录保持有效，其他设备上的登录会失效。」、说明「新密码至少 6 位，不限制字符组成。」与底部「取消 / 确认修改」按钮（`change-password-submit`）。原密码错误就地显示「原密码不正确，请重新输入」；成功显示 toast「密码已修改」并关闭弹窗，当前会话保持有效。

### 5.2 作业列表 `/jobs`

```
作业                                         [刷新] [新建作业]
管理调度作业的草稿、发布版本与运行状态
+ 卡片 -----------------------------------------------------------------+
| [搜索名称/编码/负责人] [分组 v] [启用状态 v] [清除筛选]     共 N 个       |
| +------------+----+------+----------+---------------+------+--------+ |
| | 作业        |分组| 调度  | 状态      | 最近运行       |下次  | 操作   | |  <- 表格容器内滚动，首列与操作列固定
| +------------+----+------+----------+---------------+------+--------+ |
|                                                     [< 1 2 3 >]      |
+-----------------------------------------------------------------------+
```

- 列：作业（名称 14px 加粗 + 编码等宽 + 描述省略）、分组、调度摘要、状态（启用/停用 + 修订 `rN` /「有未发布修改」）、最近运行（状态徽标 + 相对时间/耗时）、下次运行、操作（编辑；运行 = 测试运行/真实运行；更多 = 启用/停用、删除）。搜索框防抖 300ms，筛选与分页写入 URL query，可回退并保持。
- 新建作业弹窗：编码（`[a-z0-9][a-z0-9._-]*`，创建后不可改）、名称、描述、分组；创建成功跳转编辑器。
- 状态：首屏骨架；错误卡片带原因 + 重试；空列表引导新建；筛选无结果给「清除筛选」；行内操作按角色禁用并 Tooltip 说明原因；启用/停用确认文案说明「仅切换定时调度，不改修订与草稿，停用后仍可手动/Webhook 运行」；真实运行先弹运行参数与确认；删除仅停用后可用，确认写明不可恢复。

### 5.3 作业编辑器 `/jobs/:code`

```
<- 作业 / <作业名>  [已启用] [r3 · 有未发布修改]
+ 工具栏（可换行）------------------------------------------------------+
| [节点目录] [保存] [校验] [修订历史] [问题 3]  … [测试运行] [真实运行] [发布] [启用/停用] [更多 v] |
+-----------------------------------------------------------------------+
+ 节点面板 236 + + 画布 (React Flow) -------------------+ + 属性面板 344 ------+
| [搜索节点…]   | | 工具栏：适应视图 / 缩放 / 连接提示    | | [节点配置][作业设置][问题 3] |
| v 通用        | |   +---------+      +---------+      | | 节点标题 / 类型 / 副作用       |
|   . 空操作    | |   | 节点 A  |----->| 节点 B  |      | | Schema 表单（JSON Schema）      |
|   . 条件分支  | |   +---------+      +---------+      | | 重试覆盖 / 超时覆盖 / 资源       |
| v 数据        | |        Controls / MiniMap            | | [删除节点]                     |
| …（按分类）   | |  空白引导：从左侧拖入节点或点击添加     | | [保存]（保存草稿）              |
+--------------+ +------------------------------------+ +---------------------------+
```

- **宽屏（≥1360px）**：三栏并列，画布自适应剩余宽度；面板内部纵向滚动，底部操作条固定。
- **<1360px（含 1280）**：节点面板收入左侧 Drawer，属性面板收入右侧 Drawer（选中节点/点击「属性」自动打开），页头工具栏保留「节点目录」「属性」入口；画布占满主体，仍可拖拽/缩放/连线。1024 与 819 等效宽度下无页面级横向滚动。
- **节点面板**：按 `category` 分组（可折叠），项显示 displayName + 等宽 code + 副作用小标；不可用节点（`available=false`）置灰并显示原因，不可拖入；支持拖拽到画布或点击「添加」放到视口中心；目录加载失败时面板内给出错误 + 重试，不影响已加载画布。
- **画布**：自定义节点卡片显示标题（`title || displayName || typeCode`）、类型 code、校验问题角标（error 红 / warning 琥珀）；选中态使用主色 2px 描边 + 外发光 + 左上角勾选标；节点可键盘聚焦、Enter 选中；右下角 Controls（放大/缩小/适应视图）；连线带箭头，选中连线可在属性面板编辑 `condition` 或删除；禁止自环与重复边并给出提示；删除节点需确认（说明将同时删除其相连的边）；画布内节点位置 `pos` 写回草稿并标记 dirty；节点 ≥10 时可缩放适应全部。空白画布给出「从左侧节点目录拖入或点击添加第一个节点」引导。键盘替代：节点面板/属性面板顶部提供「添加连线」表单（起点/终点下拉 + 条件），确保不使用拖拽也能连线。
- **属性面板标签页**：
  - 「节点配置」：无选中时显示画布概览与提示（或「作业设置」快捷入口）；选中节点时显示：节点键（可改，需唯一）、标题、类型（只读 + 来源插件）、副作用说明、按 `configSchema` 渲染的动态表单（支持 `string` / `number` / `integer` / `boolean` / `enum` / `array` / `object`，多行 `textarea`；按 `title`、`enum`、`required` 渲染，长文本换行）、`retryOverride` / `retryIntervalSeconds` / `timeoutOverride`、`resource`（通用键值对列表，键值自由输入，可增删；语义由插件定义）、删除节点。`description` 是面向 Agent/API 的详细文档，Web 表单与 Tooltip 都不渲染；可选 `x-help`（可操作的简洁 Tooltip 指引：格式、示例、默认值或后果；单行、通常不超过 60 字，不是一段长说明）在 label 旁显示信息图标及 hover/focus Tooltip；可选短输入 placeholder 提供就地示例；必填星号、校验错误与 loading 状态仍就地展示；未提供 `x-help` 的插件不显示 Web 提示（不回退到 `description`）。表单字段级错误保留输入值并定位。
  - 「作业设置」：基本信息（name、description、group、tags）；调度（manual / **Cron 定时** / interval / date 联动；选中 Cron 定时后始终显示 Cron 表达式输入，含快捷预设、信息图标、客户端校验以及所选时区下未来三次运行预览；interval 秒；date 选择器；时区及有效性错误；misfireGraceSeconds；coalesce 仅 cron/interval 显示；切换类型保留各自配置到草稿，不丢不相关字段）。非法 Cron 表达式或时区会阻止保存、检查、发布与运行，并就地报错；并发（policy allow/skip/queue，queueLimit 仅在 queue 时启用，maxParallelNodes）；重试与超时（retryNum、nodeTimeoutSeconds、runTimeoutSeconds）；默认参数（等宽 JSON 编辑，非法 JSON 就地报错并保留文本）；钩子（on_success / on_failure 列表，typeCode + JSON config + title，可增删）。作业设置末尾附 **访问权限** 区（`job-access-section`）：展示负责人与授权成员，并说明仅负责人、被授权人和管理员可查看、编辑/运行仍需角色能力、定时与外部触发不受影响。只有负责人或管理员可以选择负责人与授权成员并通过 `PUT /api/jobs/:code/access` 保存（`job-access-owner`、`job-access-users`、`job-access-save`）；角色选项使用中文角色标签。保存只提交变化字段（`ownerUserId` 与 `authorizedUserIds` 仅在变化时携带）。保存草稿或回滚修订刷新作业详情时不会重置未保存的访问权限选择；未保存的访问权限修改计入 dirty 标识和离开/刷新确认。非管理员负责人转让时显示就地失去权限提示；保存结果会移除当前负责人自身可见性时先弹二次确认（默认焦点 Cancel）；草稿有未保存修改时同时提示这些修改也会丢失。其他角色显示只读的 `job-access-owner-readonly` / `job-access-users-readonly`，不显示保存按钮。无负责人时显示「未指定负责人（仅管理员可操作）」。
  - 「校验」：问题列表（error 红 / warning 琥珀 + scope/节点/字段 + message），点击定位到对应节点并选中、切到「节点配置」；无问题显示成功态；校验中 loading；校验失败（接口错误）保留问题列表并展示错误。画布节点角标与问题数一致。
- **保存**：PUT 草稿，成功后更新基线并清 dirty；失败保留草稿并提示，不丢用户输入。存在未保存修改时离开（路由跳转/刷新）触发确认；`beforeunload` 监听。保存/校验/发布/运行按钮提交中禁用并显示进行中文案。
- **测试运行 / 真实运行**：弹窗展示当前参数（`defaultParams` 预填，可编辑 JSON，支持 `params` 覆盖），说明测试模式（副作用节点只预览不执行）与真实模式（真实产生外部副作用）；运行前自动保存当前草稿并说明；真实运行额外二次确认（确认按钮「确认真实运行」+ 危险色）；提交 `POST /api/jobs/:code/runs {mode, params}` 成功后跳转运行详情。
- **发布**：先调用校验，若有 error 则展示问题列表并阻止发布（不关闭上下文）；通过后弹窗填写版本说明（可选）→ `POST publish` → 成功提示新版本号并清 dirty。
- **修订历史**：右侧 Drawer 列出 `revisions`（revNo、message、createdAt、createdBy、pluginPins 摘要）；查看该修订（只读展示定义 JSON 摘要）；「恢复为草稿」二次确认，写明将覆盖当前草稿、需重新发布才生效；有未保存修改时先提示保存/放弃。底部「发布当前草稿」入口。
- **启停**：启用/停用按钮按状态切换，确认文案与列表一致（仅切换定时调度，不影响手动/Webhook 运行）；停用后仍可运行。真实运行与发布按钮均可操作，启停不会清 dirty。
- **更多**：删除作业（仅停用后可用；启用时禁用并说明「请先停用作业」）；导出 YAML（展示可复制文本，失败给错误）；Webhook 令牌查看/轮换（管理员/编辑者，二次确认轮换，显示新令牌并提示仅显示一次，可复制）。
- **只读角色**：viewer 不渲染保存/校验/发布/运行等写按钮；operator 不渲染编辑相关写操作；服务端 403 时展示错误信息。
- **字段帮助与信息提示**：`x-help` 与 InfoTip 提供简短、可操作的指引（格式、示例、默认值或后果），单行且通常不超过 60 字，不使用长段落；可选短 placeholder 提供就地示例。Schema 的 `description` 是面向 Agent/API 的文档，Web 表单与 Tooltip 都不渲染。当前示例：Cron 帮助说明 5 段格式（或 6 段含秒）、示例 `0 8 * * *` 与所选时区；节点键帮助说明连线引用唯一英文代号（如 `fetch_data`）、通常不改、改名会自动更新相关连线；执行条件给出 `data.result == true`，留空表示总是执行；资源占用说明同名资源的节点会排队（如共用账号填 `olap`），留空行忽略；副作用说明正式运行会修改外部数据或调用外部系统，试运行只预览；添加连线说明选择起点和终点即可添加，不便拖拽时使用；资产编辑文件名说明文件保存在服务器、运行时自动读取，并列出支持扩展名及保存后会影响后续运行（包括已发布作业）；运行参数说明是 JSON 对象，默认来自作业设置，可在运行弹窗临时覆盖，`{}` 表示不额外传参，并提供短示例 placeholder。
- **代码/脚本文件区（`general.code`、`general.script`）**：属性面板隐藏 SchemaForm 中原始 `module_path`/`path` 输入，展示「代码文件 / 脚本文件」区。InfoTip 说明作业资源（`job://`）默认保存到当前作业、可切换到「我的共享」使用个人文件、无前缀旧配置仍为个人共享文件，以及测试运行用当前操作者的文件、正式运行用作业发布人的文件。传入作业编码时，作用域按钮 `node-asset-scope-job` / `node-asset-scope-personal` 默认选中当前作业；作业尚未保存时提示保存后默认使用当前作业资源。当前文件显示文件名与引用（作业资源带 `job://`，个人共享无前缀）或空态；隐藏路径的校验错误仍显示在这里。无前缀旧引用显示 `node-asset-legacy-badge`「个人共享文件」徽标和 `node-asset-migrate`「迁入当前作业」动作。可编辑用户看到 **上传文件**（`node-asset-upload`）、**选择已有文件**（`node-asset-pick`）、**在线编辑**（`node-open-asset-editor`）以及指向 `/files` 的链接（`node-asset-manage-files`；作业作用域文案「管理作业文件」，个人作用域文案「管理我的文件」）；只读角色只看到当前文件/空态，无按钮和原始路径。
- **节点上传文件**：由主作用域决定目标。作业作用域通过 `GET/PUT /api/jobs/:code/resources`（逻辑路径，节点配置保留 `job://` 引用）保存到当前作业的 `job://jobs/<basename>`（代码）或 `job://scripts/<basename>`（脚本）；个人作用域沿用个人 `GET/PUT /api/assets/code` 与无前缀路径。文件输入只接受与节点语言匹配的扩展名（Python `.py`；JavaScript `.js/.mjs/.cjs`；TypeScript `.ts/.mts/.cts`），绝不自动转换语言；须 ≤512 KiB、无 NUL 的有效 UTF-8 文本、basename 合法；非法文件给出人话错误且不发 PUT。目标已存在时弹出破坏性确认，说明会覆盖全部内容且其他引用会读到新内容；默认焦点取消，Esc/取消不改动，确认时使用当前 SHA-256 覆盖（否则以 `expectedSha256: null` 创建）。作业资源失败使用作业文件错误文案，个人失败保留原资产文案。成功后把路径写入配置，仅路径变化时标脏草稿，并显示新文件名/路径。
- **选择已有文件**：以当前主作用域打开。作业作用域调用 `GET /api/jobs/:code/resources/files`（仅逻辑路径，API 路径不含 `job://`），显示「仅显示当前作业资源」/「只列出当前作业的资源文件」、`code-asset-picker-empty` 空态和 **管理作业文件** 链接。传入作业编码时，`code-asset-picker-scope-job` / `code-asset-picker-scope-personal` 可切换到个人 `GET /api/assets/code/files`（只列自己的文件），文案为「仅显示你自己的文件」/「只列出你自己的共享文件」，链接为 **管理我的文件**。两种作用域都有文件名搜索、加载、错误重试、无文件/无当前语言兼容文件/搜索无结果空态，按当前节点语言过滤扩展名，并显示文件名、大小、修改时间、逻辑路径与「当前」标记。选中作业资源写入 `job://<逻辑路径>` 并关闭；选中个人文件保留无前缀旧路径。个人文件限额（最多 2000 个、深度 12、仅元数据、无 content/sha）见 `docs/api-contract.md`。
- **节点在线编辑**：个人文件和作业作用域新建文件时只填写文件名（自动解析到 `jobs/` 或 `scripts/`，带建议文件名与短示例 placeholder）；作业作用域新文件默认 `job://jobs/<nodeKey>.<ext>`（或 scripts），无前缀旧初始路径和「我的共享」保持个人作用域。节点新建/打开仍先校验文件名与语言扩展名，修改文件名后需重新读取或新建（绝不覆盖旧文件），有未保存修改时关闭/Esc 先确认，保存使用乐观 SHA-256 冲突保护（冲突要求重新读取）。作业资源保存调用作业资源 API（逻辑路径）；顶部横幅标题为「保存到作业草稿」，说明「测试运行读取最新草稿；正式运行读取已发布修订的资源快照，重新发布后生效。」。个人文件保存保留「保存后立即生效」及立即生效文案。弹窗保留短路径参考与当前文件状态。从文件管理页以固定路径模式打开的作业 `job://` 文件允许任意 UTF-8 文本扩展名，未知语言显示「纯文本」；个人固定路径仍按代码/脚本扩展名校验。
- **旧个人引用迁移**：绝不自动迁移。迁移动作打开弹窗后先以 `dryRun: true`、`rewriteConfig: true` 调用 `POST /api/jobs/:code/resources/migrate`，在 `node-asset-migrate-preview` 中展示 `node-asset-migrate-from`、`node-asset-migrate-to`（逻辑目标显示为 `job://...`）与计划动作；取消（`node-asset-migrate-cancel`）不改动任何内容。确认（`node-asset-migrate-confirm`）以 `dryRun: false` 调用迁移，把个人文件复制进作业、仅把当前选中的草稿节点引用改写为 `job://...`、切到当前作业作用域，不删除原个人文件，也不迁移其他引用。成功后关闭弹窗并清除旧引用徽标；失败在 `node-asset-migrate-error` 显示。

### 5.4 运行历史 `/runs`

```
运行历史
可见作业的执行记录（管理员可见全部），运行中自动刷新
+ 卡片 --------------------------------------------------------------+
| [作业筛选 v] [状态 v] [触发 v]    共 N 条    自动刷新：开 [开关]      |
| 作业 | 运行 | 状态 | 模式/触发 | 修订 | 开始时间 | 耗时 | 操作          |
| 分页                                                               |
+--------------------------------------------------------------------+
```

- 列：作业（名称 + code）、运行（`#seq` 等宽）、状态徽标、模式（测试/真实）+ 触发方式（手动测试/手动真实/定时/Webhook/重试/重跑/批量运行/插件触发）、修订、开始时间、耗时、操作（查看）。行点击/「查看」进入详情。存在 `pending/running` 时每 3 秒静默轮询（不闪骨架、不重置筛选）。
- 过滤：状态下拉（`runs-status-filter`，选项来自 `RUN_STATUS_VALUES`/`RUN_STATUS_LABEL`）与触发方式下拉（`runs-trigger-filter`，全部 `TRIGGER_TYPE_VALUES`，含 `plugin` 标签「插件触发」），与既有 jobCode/rootOnly/page/size 一起调用 `GET /api/runs?status=<单值>&triggerType=<单值>`（AND）；URL 中非法值忽略，清除筛选按钮 `runs-clear-filters`。后端只接受单值（逗号/重复/未知值 → 400；同时传时 `triggerType` 优先于 `trigger_type`），mock 同等支持。
- 空态（区分「暂无运行记录」与筛选无结果）、错误可重试。

### 5.5 运行详情 `/runs/:jobCode/:runSeq`

```
<- 运行历史 / <作业名> #12   [失败] [真实] [手动真实] [r3]
错误摘要条（失败时，可展开全文）              [停止运行] [重试失败节点] [再次运行 v]
+ 运行概览条 ----------------------------------------------------------+
| 创建 / 开始 / 结束 / 耗时 / 修订 / 参数（JSON 折叠） / 实时连接状态       |
+----------------------------------------------------------------------+
+ DAG 画布（只读，节点按状态着色）-------------+ + 节点详情/日志 面板 ------------+
|  [节点 A 成功]-->[节点 B 运行中]-->[节点 C 失败] | | 选中节点标题 + 状态 + 尝试次数   |
|  节点可点击/键盘选中                         | | [概览] [日志] [输出] 标签页      |
|                                             | | 日志：等宽，跟随开关，错误高亮     |
|                                             | | 输出：格式化 JSON（空显示「无输出」） |
+---------------------------------------------+ +--------------------------------+
```

- 宽屏左右两栏（画布 flex + 右侧 380px 面板）；≤1100px 上下堆叠或面板切换，不出现两栏各 300px 挤压。
- 节点图：取 `GET /api/jobs/:code` 的 `graph.nodes/edges` 获取位置与连线（只读），与 `RunDetail.nodes` 按 `nodeKey` 合并；若作业定义获取失败，则降级为节点列表/时间线（不阻塞日志与操作）。没有运行节点记录时显示说明「尚无节点运行记录（等待调度）」。
- 实时：`useEventStream` 订阅 `/api/events` 的 `run.updated` / `node.updated` / `log`；收到匹配事件后刷新 `RunDetail` 或增量追加日志；SSE 断开自动重连并显示「实时连接已断开，已降级为轮询」提示，轮询每 3 秒（终态停止轮询）。不使用假进度。
- 日志：选中节点的 `GET .../log` 拉取历史日志文本；SSE `log` 行追加；自动滚动仅在用户位于底部时跟随，提供「跟随最新」开关；空日志说明「该节点尚未产生日志」。
- 操作：停止运行仅 `pending/running` 可见（确认：「停止运行 #12」；说明已完成节点结果保留、正在运行节点将取消）；重试失败节点仅存在 `failed` 节点时可见（确认或说明将创建新运行，本轮保留）；终态不显示停止；没有失败节点时重试不出现（或禁用 + 原因）。操作提交中禁用并显示进行中文案。
- 运行状态为终态后停止轮询与 SSE 刷新；再次运行（测试/真实）可选当前作业重新发起。
- slot 宿主协议：`src/registry/slots.tsx` 是三种 slot kind（`run.detail.actions`、`run.artifact.renderer`、`job.settings.sections`）的内置注册表。内置贡献也走同一注册表：`ArtifactCardSlot`（注册 id `artifact-card`；产物卡片/打开/重跑，使用 `formatArtifactRerunParams` + `artifact.rerun`）挂载到 `run.artifact.renderer`，`NodeRerunActionsSlot`（注册 id `node-rerun-actions`）挂载到 `run.detail.actions`（保留 `run-artifact-*`、`run-node-actions`、`run-rerun-*` testid）。当前 `RunDetailPage` 挂载 `run.detail.actions` 与 `run.artifact.renderer`；`job.settings.sections` 已定义、校验、角色门控、列出并有协议 helper 支持，但宿主尚无挂载点。外部 slot 来自 `GET /api/ext/slots`，按 slot kind + 当前角色 + 引用页面 roles 规范化/排序/过滤（严格白名单，roles 为空=所有登录角色），通过 `ExtensionSlotFrame` 渲染在运行工作区下方（`run-ext-slots-actions`）与产物区（`run-ext-slots-artifacts`）：同源 iframe，URL `<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`，sandbox `allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`，`referrerPolicy="no-referrer"`，展示标题/说明/插件名（testid `ext-slot-{slot}-{pluginId}-{id}`、`ext-slot-iframe-{pluginId}-{id}`）。iframe load 后宿主向其 origin 发送 `{type:'eps:slot:context', slot, pluginId, jobCode, runSeq, context?}`。宿主只接受同源且来自当前 slot iframe 的 `{type:'eps:slot:action', action, payload}`，拒绝 slot/plugin/page 不匹配与未知 action，并处理：`rerun-node`（payload `{nodeKey, params?}` → 校验权限并打开同一重跑确认弹窗、按 params 预填，含 `rerun-slot-hint`，API 仍走既有 `/rerun` 流程）、`open-url`（仅 http/https → `window.open(..., '_blank', 'noopener,noreferrer')`）、`navigate`（仅站内 `/...` 路径 → 路由跳转）。外部页面 `/api/ext/ui` 与 `/api/ext/pages` 新增 `roles: Role[]`（[]=所有登录角色；严格白名单，admin 不绕过）：AppShell 隐藏无权限外部导航、落地页兜底按角色过滤，无权限角色直达 `/ext/...` 渲染 `ext-page-forbidden` 且不渲染 iframe。

### 5.6 节点目录 `/catalog`

```
节点目录
平台与已安装插件提供的节点类型
+ 工具栏： [搜索名称/编码/说明] [分类 v] [仅看可用 开关]   共 N 个       +
| +--------------+ +--------------+ +--------------+                 |
| | 显示名 [有副作用]| | …            | | …            |                 |
| | code (等宽)   | |              | |              |                 |
| | 描述（2 行省略）| |              | |              |                 |
| | 分类 · v1.0 · 来源插件 |              |              |                 |
| +--------------+ +--------------+ +--------------+                 |
| 分页或分组                                                           |
+---------------------------------------------------------------------+
```

- 卡片网格自适应（≥1280 三列、1024 两列、819 一列）；不可用节点（`available=false`）用警告条标注「不可用」+ 原因全文，卡片置灰但可打开详情；`sideEffects=true` 统一用琥珀描边标签「有副作用」+ 图标；来源插件显示 `plugin.name@version`，无插件显示「内置」。
- 点击卡片/「查看详情」打开右侧 Drawer（宽 `min(640px, 100vw)`）：描述、可用性与错误、分类/版本/来源、副作用说明、输出键、配置 Schema（格式化 JSON，折叠）、docs（安全 Markdown 渲染：标题、段落、列表、行内代码、代码块、粗体；不执行 HTML）。
- 空态：无节点 → 「暂无可用节点，去插件管理安装节点插件」；无筛选结果 → 清除筛选；加载失败 → 原因 + 重试。

### 5.7 插件管理 `/plugins` 与安装向导

```
插件                                           [刷新] [安装插件]
管理节点插件包的安装、启停、回滚与卸载
+ [▸] 内置插件  12 个  <- 单一折叠组，默认收起                          |
| （展开）12 个内置插件行，扁平，按包名排序                             |
|                                                                     |
| 其他插件（扁平，始终可见；无标题/分组）                               |
| +---------------------------------------------------------------+   |
| | @acme/eps-plugin-warehouse  v1.2.0  [已启用]  [停用] [回滚 v] [卸载] |   |
| | 显示名 · 描述                                                    |   |
| | 来源 git URL · ref · commit 短哈希 · 安装时间                      |   |
| | 权限：network、secrets:warehouse   节点：2 个（可展开）              |   |
| | 失败时：红色错误条 + 原因 + 恢复路径（回滚/停用/重试）                |   |
| +---------------------------------------------------------------+   |
| 没有其他插件时的轻量提示：还没有安装其他插件（安装后会显示在这里。）     |
+---------------------------------------------------------------------+
```

- 页面仅管理员可访问：路由按角色守卫，非管理员直达时渲染「无权限访问插件管理」无权限视图（`GET /api/plugins` 仍对所有已登录角色可读）。无插件空态：「尚未安装插件」+「安装插件」按钮；加载错误可重试。启用/禁用/回滚/卸载按钮按角色门控。
- 列表结构：顶部概览为「共 N 个插件（内置 M 个）」，有插件失败时追加「，有插件暂不可用」。单一可折叠的 **内置插件** 分组以扁平列表展示全部十二个内置插件（按包名排序）；每次页面加载默认收起（展开状态仅本地、不持久化），折叠按钮使用 `aria-expanded`/`aria-controls` 并支持键盘。其他插件直接渲染为扁平、始终可见的列表（按包名排序），没有单独标题或分组；没有时显示轻量提示「还没有安装其他插件」（「安装后会显示在这里。」），不使用分组空态。点击 **详情** 打开抽屉，展示元数据、权限、依赖与组件（含 `requires` 标签和启停开关）。
- 操作：启用/禁用（禁用确认说明依赖该插件节点的作业校验/运行可能受阻）、回滚（弹窗选择 `installedVersions` 中目标版本，展示当前 → 目标，说明将切换活动版本、需重新发布受影响的作业）、卸载（危险确认，命名插件与版本，说明影响与不可恢复，需勾选「我了解卸载后需重新安装才能恢复」且不预勾选）、每次操作有结果反馈（成功 message / 失败保留错误原因）。
- **安装向导**（宽 `min(760px, calc(100vw - 32px))` 的 Modal；步骤条 4 步：来源 → 选择包 → 确认安装 → 结果；可返回上一步，关闭不产生副作用；有输入时关闭需确认）：
  1. **来源**：GitHub URL（必填，示例 `https://github.com/owner/repo`；就地校验 https 且 github.com 主机） + ref（可选 tag/branch/commit）；「解析仓库」按钮 loading 禁用；错误按分类中文提示（URL 不支持 / 仓库不可达或为私有 / 未找到发布 / 发布索引无效 / 摘要不匹配 / 与当前引擎不兼容 / 插件包无效 / 激活失败），并展示服务端 message；解析失败留在本步。
  2. **选择包**：展示 release 版本、commit，以及该仓库发布索引中的全部包；**单选，默认不选中任何包**（多包或单包都必须显式点击选择）。每项显示：displayName、包名、精确版本、描述、`engines.epscheduler` 兼容范围、`apiVersion`、权限清单、节点清单（code + displayName）、tarball、SHA-256（等宽截断/可展开）。底部「下一步：确认安装」在未选择包时禁用；单选可换。
  3. **确认安装（信任确认）**：同屏展示：来源 URL、ref、commit（完整/可展开）；包名 + 精确版本；`engines.epscheduler` + `apiVersion` + 兼容结论（「与当前引擎版本兼容」/不兼容则阻止安装）；完整 SHA-256（等宽、可展开）；权限清单 + 固定说明「权限仅为披露：插件以服务进程权限运行，不是沙箱」；将注册的节点（code + 显示名）；来源可信提醒「请仅安装来自可信来源的插件」。无预勾选复选框。底部按钮：「返回上一步」与强调按钮「确认安装 `<包名>@<版本>`」。点击才调用 `POST /api/plugins/install {url, ref, package, confirm: true}`，提交中禁用。
  4. **结果**：成功：显示已安装版本、启用状态、注册节点，可「查看插件列表」或「完成」；失败：保留已选包与来源信息，显示失败阶段（解析/下载/校验/兼容/激活）与中文原因 + 重试/返回上一步。

### 5.8 设置 `/settings`

```
设置                                                 [刷新]
按角色展示：admin 见系统分区 + 插件分区；非 admin 仅见插件分区
+ 左侧分区 -------------------------+ + 内容 -----------------------------------+
| admin 系统分区                     | | admin 默认：系统概览 (info)            |
|  系统概览 (info)                   | | 内置：概览 / 用户 / 操作记录           |
|  用户管理 (users)                  | | 非 admin：首个插件分区（无则为空态）   |
|  操作记录 (audit)                  | | 插件：标题、描述、插件名称/版本/包名   |
| 插件设置（所有角色）               | | + iframe（插件自有 UI 与持久化）       |
|  <GET /api/ext/settings 条目>      | |                                        |
+------------------------------------+ +----------------------------------------+
```

- 设置页对所有已登录角色可用，归独立 `settings` 内置插件所有（pluginId `settings`、页面 id `settings`、组件 `web:settings`、`canDisable:false`），导航文案「设置」、路由 `/settings`。旧 `/system` 链接重定向到 `/settings` 并保留 `?tab=` 与 hash。设置页与 `admin` 解耦：admin 插件停用（不再存在 `web:system`）不会隐藏 `/settings` 或插件设置分区；只有不可禁用的 `web:settings` 组件不可用时 `nav-settings` 才消失。
- 系统分区由 `GET /api/plugins` 与角色计算：仅在 `admin` 角色且 `admin` 插件启用时存在。系统概览（`info`）要求 admin 插件启用（数据来自内核路由 `/api/health`、`/api/system/info`、`/api/system/stats`）；用户管理（`users`）还要求 admin 的 `api:users` 组件启用；操作记录（`audit`）还要求 `api:audits` 启用。admin 停用或对应组件停用时隐藏分区，不挂载对应分区组件、不请求其管理 API。admin 首次读取插件目录期间显示 `settings-admin-loading`；没有任何可用系统分区时回退到插件设置 / `settings-empty`，且不请求任何管理 API。
- admin 且存在系统分区时：users 与 audit 都可用时页头说明「管理用户、查看操作记录，并配置插件。」，仅部分可用时「查看系统状态与可用设置，并配置插件。」；系统分区仅按可用子集以固定顺序展示：系统概览（`info`）、用户管理（`users`）、操作记录（`audit`），另有「插件设置」组。活动分区优先取第一个可用系统分区，否则第一个插件分区，再无则 `null`（空态）；未知或不可用的 tab key 按同样规则回退。插件设置列表加载失败时，仅当确有可用系统分区才显示「插件设置加载失败，内置设置仍可用。」/「内置设置仍可正常使用。」与重试，否则显示仅插件设置的错误文案。
- 非 admin 视图（以及 admin 停用或无系统分区时的 admin 视图）：页头说明「管理个人设置与插件提供的设置。」；只显示「插件设置」组，默认选中第一个插件分区；`?tab=info|users|audit` 或任何未知/隐藏 tab 回退到第一个插件分区。没有插件分区时显示 `settings-empty`（「暂无可配置的设置」/「目前没有可配置的插件设置。」），不渲染系统分区，也不发起任何管理 API 调用（`/api/users`、审计；概览内核路由同样不请求）。插件设置加载失败时显示「插件设置加载失败」/「暂时无法加载插件提供的设置，请稍后重试。」与重试。
- 插件设置分区来自 `GET /api/ext/settings`，归入「插件设置」组；仅当父插件 active、被引用 Web 页面由同一插件注册且该页面组件启用时显示。URL 中的分区 key 为 `plugin:<pluginId>:<id>`。选中面板展示标题/描述、插件显示名、版本与包名，并以沙箱 `allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`、不发送 referrer 的 iframe 嵌入被引用页面 URL；宿主只列出分区并嵌入页面，设置 UI 与持久化归插件所有。
- 主侧栏整合：被活动设置分区引用（`pluginId` 与 `pageId` 同时匹配）的外部插件页面，仅在设置页可用且设置列表成功加载时隐藏于侧栏；首次设置请求进行中外部入口等待结果。设置加载失败或设置页（settings 插件 / `web:settings`）不可用时外部导航 fail-open（入口保持可见）。直接访问 `/ext/<pluginId>/<pageId>` 与 iframe 页面仍可用，未被引用的外部页面仍在导航中；插件生命周期/组件操作或用户切换后刷新设置与扩展页面缓存。插件提供的账号设置（如「账号设置」）通过「设置 → 账号设置」进入，不新增主导航账号入口，也不新增数据库、密钥或账号迁移；插件页面可用 `/settings?tab=plugin:<pluginId>:<id>` 深链到对应分区（例如 `accounts` 分区）；账号设置类插件在帮助文案中指向「设置 → 账号设置」，空态使用该深链形式。
- 概览（admin 角色且 admin 插件启用）：`/api/health`、`/api/system/info`、`/api/system/stats` 并行请求，各自错误独立展示（部分接口未实现时该卡片给明确错误原因 + 重试，不阻塞其他信息）；`stats` 数值等宽展示，字段名兼容契约（展示后端返回的全部计数键值对，中文标签映射 + 未知键保留原名）。
- 用户（admin 角色且 `api:users` 组件启用）：表格（用户名、显示名、角色、启用状态、操作：编辑/重置口令/删除）；「新建用户」弹窗：用户名、显示名、密码、角色（带角色说明）；创建/编辑校验（创建/重置密码只要求至少 6 位，不限制字符组成或最大长度）；删除与改密二次确认并命名用户；不能删除/禁用当前登录用户（按钮禁用 + 原因），最后一个管理员由后端保护，前端对 409 显示服务端原因。
- 审计日志（admin 角色且 `api:audits` 组件启用）：分页表格（时间、操作者、动作、对象、结果/摘要），详情可展开（JSON 折叠展示，等宽）；空态、错误重试；分页保持。
- 概览字段若后端未提供（如 `/api/system/info` 404）显示「接口不可用」与原因，其余仍可用。

### 5.9 文件管理 `/files`

```
文件管理                                             [刷新] [上传文件]
管理自己的代码、脚本与作业配置文本；作业资源按作业隔离并随作业发布固定，我的共享仅你自己可见。 (i)
[搜索当前目录]              当前目录：2 个文件夹，0 个文件 · 请选择作用域
上传的文件保存在 files/ 目录。
根目录
+ 作业资源     文件夹  每个作业独立的代码、脚本与配置文件        [进入] |
+ 我的共享     文件夹  仅你自己可见的个人共享文件（旧路径默认引用这里） [进入] |
+----------------------------------------------------------------------------+
进入某个作业后：
根目录 / 作业资源 / <作业名>（<code>） / jobs / nested/    （当前段 aria-current=page）
+ 文件名 / 路径 | 语言/类型 | 大小 | 修改时间 | 操作 ------------------------+
| [文件夹] jobs      文件夹  2 个文件  ...  [进入]                              |
| jobs/a.py          Python  2.1 KB   ...  [在线编辑] [删除]                   |
+-------------------------------------------------------------------------------+
```

- 路由与归属：`/files`，导航文案「文件管理」，order 35，所有已登录角色；由内置 `assets` 插件通过组件 `web:files`（requires `api:assets`）提供。停用 assets 插件、`web:files` 或 `api:assets` 会隐藏 `nav-files`，`/files` 按其他内置页规则回退。页面分为两个顶层作用域：**作业资源**（每个作业独立的 `job://` 资源；写入需要 `edit` 能力，viewer/operator 可浏览可见作业资源但看不到作业内的上传/编辑/删除动作，服务端仍拒绝越权写入）与 **我的共享**（现有个人目录树；无前缀旧路径默认指向个人资源）。所有权隔离作用于 API 与运行时，不是针对受信任插件/服务端代码的沙箱；文件管理本身不授予作业编辑权限，但所有角色都可在此管理自己的个人文件。
- 作用域根与作业列表：根目录只显示两个作用域行 `files-scope-row-jobs` / `files-scope-row-personal`，主按钮 `files-scope-jobs` / `files-scope-personal`（aria-label 进入作业资源 / 进入我的共享），动作 `files-open-scope-jobs` / `files-open-scope-personal`；根搜索只过滤这两行，无结果显示 `files-no-results`。进入「作业资源」后分页加载全部可见作业（`GET /api/jobs?page=&size=100`），每行 `files-job-row-${codeAssetSlug(job.code)}` + `data-job`，展示显示名、`job.code`、资源数（`N 个资源`；单个作业资源清单读取失败时显示「资源数未知」）与更新时间；主按钮 `files-job-${slug}`（aria-label 进入作业 ${code}），动作 `files-open-job-${slug}`。加载中 `files-jobs-loading`，错误 `files-jobs-error` + `files-jobs-retry`，空 `files-jobs-empty`。作业列表搜索只过滤作业名称/编码。
- 面包屑：`<nav data-testid="files-breadcrumb" aria-label="文件目录">` 起始为 `files-breadcrumb-root`；我的共享追加 `files-breadcrumb-scope-personal` 与每级累积目录 `files-breadcrumb-${codeAssetSlug(segPath)}`；作业列表追加 `files-breadcrumb-scope-jobs`；进入作业追加 `files-breadcrumb-job-${slug(jobCode)}` 与目录 `files-breadcrumb-job-${slug(jobCode)}-${slug(dirPath)}`。当前段带 `aria-current="page"`，祖先保持可点击；切换作用域/作业会清空当前目录和搜索。目录为空时面包屑仍可见并可返回。
- 目录树与进入：在「我的共享」或某个作业内，把扁平逻辑路径（如 `jobs/a.py`、`jobs/sub/b.js`、`scripts/c.ts`、`files/x.py` 或任意文本资源）分组成目录树；支持最多 12 段深度。作用域/作业根只显示顶层目录与不含 `/` 的根级文件，不显示更深层文件；进入目录后只显示直接子目录和直接文件。目录排在文件前，按名称升序。目录行显示文件夹图标、名称按钮、带末尾 `/` 的完整目录路径（如 `jobs/sub/`）、类型「文件夹」、递归文件数 `N 个文件` 与子树最近修改时间；点击名称按钮或「进入」动作进入。作业资源 API 路径为逻辑路径（无 `job://`），界面引用与编辑器显示 `job://...`。
- 工具栏、搜索与摘要：搜索占位「搜索当前目录」；仅过滤当前目录的直接子目录和直接文件（名称/路径包含，大小写不敏感）；根目录搜索不会显示深层文件，切换目录清空 query。`files-summary` 为 `当前目录：X 个文件夹，Y 个文件` 后接个人作用域的 ` · 仅你自己可见`、作业内的 ` · 作业资源随作业发布并固定`、作业列表的 ` · 选择作业进入资源目录`、作用域根的 ` · 请选择作用域`。`files-upload-hint` 在个人/根上传时为「上传的文件保存在 files/ 目录。」；作业内为 `上传的文件保存在当前作业的 <currentDir>/ 目录；作业资源随作业发布并固定。`（作业根为 `当前作业的 files/ 目录`）；作业列表提示先进入某个作业。PageHeader 描述为「管理自己的代码、脚本与作业配置文本；作业资源按作业隔离并随作业发布固定，我的共享仅你自己可见。」。
- 状态：作用域/作业目录加载沿用 `files-loading` / `files-job-resources-loading`；个人加载错误 `files-error` + `files-retry`（标题「加载文件失败」）；作业资源加载错误 `files-job-resources-error` + `files-job-resources-retry`；个人空根 `files-empty` / `files-empty-upload`（「还没有代码文件」/「上传代码或脚本文件；这些文件只有你能看到和使用。」）；作业空态 `files-job-empty` + `files-job-empty-upload`（「这个作业还没有资源文件」，仅可编辑角色显示上传）；任意非根空目录 `files-dir-empty` + `files-dir-empty-upload`（只读作业角色不显示上传动作，并说明当前仅能查看）；搜索无结果 `files-no-results`，文案「没有找到匹配的文件或目录」/「换个关键词试试。」。
- 列表列与文件行：`files-table` 中目录行排在文件行前；文件行保留 `files-row-${slug}`、`data-path`、文件名 / 路径（文件名主、完整逻辑路径次）、语言（按扩展名推断：Python、JavaScript、TypeScript 或 未知类型）、大小、修改时间、操作（**在线编辑**、**删除**，testid `files-edit-*` / `files-delete-*`）。个人文件对所有角色显示这两个操作；作业资源只对 admin/editor 显示。目录行 testid 为 `files-folder-row-${codeAssetSlug(dirPath)}` + `data-dir={dirPath}`，主按钮 `files-folder-${codeAssetSlug(dirPath)}`（`aria-label="进入目录 ${dirPath}"`），动作 `files-open-${codeAssetSlug(dirPath)}`（作业目录同样使用）。
- 上传：个人作用域（或作用域根，按个人上传处理）只接受受支持代码扩展名（`.py`、`.js`、`.mjs`、`.cjs`、`.ts`、`.mts`、`.cts`），无 NUL 的有效 UTF-8 文本，≤512 KiB，basename 合法，经个人 API 保存到 `files/<basename>`。进入某个作业后允许任意安全的文件名/扩展名，须为无 NUL 的 UTF-8 文本且 ≤512 KiB，保存到当前目录（作业根默认 `files/`），逻辑路径经 `GET/PUT /api/jobs/:code/resources` 写入；允许 `.json`、`.yaml`、`.txt` 等非代码文本。同名已存在：破坏性确认「覆盖已有文件「…」？」，说明覆盖后其他引用会读到新内容；默认焦点取消，Esc/取消不改动，确认时以现有 SHA-256 调用 PUT。个人上传成功进入个人 `files` 目录；作业上传成功进入该作业的目标目录；两者都清空搜索。上传错误或覆盖取消保持当前目录。手动刷新保持当前目录；整页重新加载回到作用域根。没有独立上传端点；错误文案可操作。
- 在线编辑：以固定路径模式打开 `asset-editor`——完整路径只读（无文件名/路径输入，无创建/打开按钮），语言按扩展名推断，保留 SHA-256 冲突保护、冲突/重读指引、未保存关闭/Esc 确认与保存后刷新；保存后保持当前目录。个人文件保留横幅「保存后立即生效 / 已发布的作业和之后的运行都会使用新文件。」；作业资源显示 `job://...`，允许任意 UTF-8 文本扩展名（未知类型显示「纯文本」），横幅标题「保存到作业草稿」，说明「测试运行读取最新草稿；正式运行读取已发布修订的资源快照，重新发布后生效。」。
- 删除：破坏性确认「删除文件「…」？」说明删除不可恢复，使用该文件的作业（包括已发布作业）下次运行可能失败而历史运行不受影响；默认焦点取消，Esc/取消不改动；个人文件调用 `DELETE /api/assets/code?path=<path>`，作业资源调用 `DELETE /api/jobs/:code/resources?path=<逻辑路径>`，随后刷新当前作用域并保持当前目录。删除目录最后一项后停留在该目录，显示 `files-dir-empty`，面包屑仍可见。失败显示「无法删除文件」、错误详情与重试操作。
- 节点面板整合：选择已有文件/上传/在线编辑默认使用当前作业作用域（见 5.3）；无前缀旧引用仍为个人共享，显示徽标并可显式迁移，绝不自动迁移。测试运行读取当前草稿的作业资源；正式运行（含定时/webhook）读取已发布修订的资源快照，因此编辑作业资源后需要重新发布才对正式运行生效。个人共享文件保持实时生效的旧行为。

### 5.10 告警
### 5.10 告警中心 `/alerts` 与批量运行 `/batch-runs`

- `/alerts` 与 `/batch-runs` 为独立内置插件页面（页面目录门控见 5.8 与第 8 节）。停用 `backfill` 只隐藏 `/batch-runs`（runs/alerts/settings 仍可用）；停用 `alerts` 只隐藏 `/alerts`；`settings` 不可停用。`runs` 在其他依赖它的插件（如 `backfill`）仍启用时不可停用；在停用依赖的 Web 组件后停用 `api:alerts`/`api:backfill` 时，对应页面不可用。
- 告警中心适配新响应字段 `lastTickAt`、`stale`、`source`、`sources`（旧响应缺省时均可选兼容）：`stale=true` 时显示警告提示 `alerts-stale`，标题「监控数据可能已过期/失联」，`lastTickAt` 存在时一并展示最近心跳时间；有数据来源时显示 `alerts-source` 与来源名称（优先 `sources[].label`）。kind 标签与色彩覆盖 watchdog 实际 kind：`slot`（档位告警，warning）、`drift`（配置漂移，warning）、`api`（接口/监控异常，danger），同时保留 `missed_schedule`（漏跑）、`run_failed`（运行失败）、`run_interrupted`（运行中断）、`node_failed`（节点失败）、`watchdog`（监控异常）；未知 kind 原样展示。
- 告警中心自动刷新：组件挂载期间由 `startVisibilityPolling` 在页面可见时每 15 秒（`ALERTS_POLL_INTERVAL_MS=15000`）重新请求 `GET /api/alerts`；`document.visibilityState === 'hidden'` 时清除/暂停计时器，恢复可见后继续，卸载时清理 interval 与监听。保留手动刷新（`alerts-refresh`）；ack 进行中跳过自动刷新 tick，避免打断确认操作。`alerts-refresh-meta` 显示「每 15 秒自动刷新（页面隐藏时暂停）」，`alerts-last-refreshed` 显示「最后刷新：<时间>」（首次响应前为「尚未完成」），每次成功读取/刷新后更新。
- mock 的 `/api/plugins` 按后端顺序列出 12 个内置插件（general/nodes/assets/jobs/runs/backfill/alerts/scheduler/catalog/plugins/settings/admin），名称、描述、`requires`、`canDisable` 与组件与真实后端一致；mock 告警返回 `lastTickAt`/`stale`/`source`/`sources` 并提供新鲜度/可用性测试辅助。

### 5.11 Agent 接入弹窗

- 入口：顶栏用户头像旁的图标（`ai-entry`，`aria-label="Agent 接入"`）与用户菜单项（`user-menu-ai-tokens`）在全站打开同一个标题为「Agent 接入」的弹窗。
- 上半区提供 Agent Skill 下载（`agent-skill-download`，`href="/api/agent/skill/download"`），说明 Node.js 24+、解压到 skills 目录及 `eps instance add` 用法；内联命令使用 `white-space: nowrap`，不会跨行拆开。
- 令牌区保留创建/列表/撤销（`ai-token-name`、`ai-token-create`、`ai-token-row`、`ai-token-revoke`、`ai-token-empty`）。创建成功后显示一次性明文（`ai-token-secret`、`ai-token-copy-secret`）与「复制接入提示词」（`ai-token-copy-prompt`），提示词包含 Skill 地址、实例 origin、建议实例名、令牌及 `instance add ... --use`/`instance list` 指引。
- 创建请求进行中禁用关闭按钮与弹窗关闭入口。关闭即丢弃明文；撤销刚创建的令牌会同时清除明文与接入提示词。接入提示词包含令牌，只在本次创建会话中显示。

## 6. 响应式与溢出

| 断点 | 壳层 | 关键适配 |
|---|---|---|
| ≥1360px | 侧栏 216px；内容内边距 24px | 编辑器三栏（1440 画布约 600px）；节点目录 3 列；运行详情左右两栏；表格完整列 |
| 1200–1359px（含 1280） | 侧栏 216px；内边距 24px | 编辑器两侧抽屉，画布占满主区（实测约 1170px）；节点目录 2–3 列；运行详情左右两栏（画布 flex + 右侧 384px）；表格完整列可容纳 |
| 1024–1199px（含 1024×768 / 1024×640） | 侧栏 60px 图标轨（≤1319px 收起）；内边距 16px | 编辑器两侧抽屉，画布实测约 930px、高度 ≥356px；节点目录 2 列；运行详情上下堆叠；作业列表 <1200px 折叠次要列（分组、下次运行），作业/调度/状态/最近运行/操作完整可见不再横滚；运行历史/用户/审计表在容器内滚动、操作列固定 |
| 820–1023px（含 819 等效视口） | 侧栏 60px 图标轨；内边距 16px | 编辑器画布约 725×330px（高度 ≥300px）；页头按钮组换行；表格容器内滚动；节点目录 2 列；弹窗顶部 16px、头尾固定、内容内部滚动；不出现页面级横向滚动 |
| <820px | 侧栏 60px 图标轨 | 仅保证主要入口可达、内容不破损；弹窗内部滚动 |

原则：不依赖 `overflow-x: hidden/clip` 掩盖溢出；根本方案是容器 `min-width: 0`、长文本 `overflow-wrap:anywhere`、表格/代码/日志/画布各自在自己的容器内滚动。每个断点验证 `document.documentElement.scrollWidth <= clientWidth + 1` 且无元素 `rect.right > viewport`。

## 7. 状态、错误与文案规范

- Web 文案面向人工操作者，使用简洁的简体中文；同一概念同一词：作业、草稿、修订、发布、运行、测试运行、真实运行、启用、停用、插件、节点、连线、设置、卸载、回滚、审计日志。画布节点始终称「节点」，不使用「步骤」。按钮使用简短动作词；技术标识（code、typeCode、JSON 字段、SHA-256、URL）保持原文。错误说明发生了什么与下一步；次要细节放在 Tooltip 或高级区域；安全确认说明后果与可恢复性。（CLI 面向 Agent，约定见 `docs/architecture.zh-CN.md`：英文祈使句帮助、结构化结果确定性 JSON（`eps ext` 默认原样打印字符串，除非传 `--json`），错误含状态码/错误码/提示。）
- HTTP 错误统一转换为 `ApiError {status, code, message, details}`：优先使用服务端 `error.message`；网络失败给出「无法连接服务器，请检查服务是否运行」；401 清空会话并跳转登录（带原地址）；403 显示「没有权限执行此操作」；404 显示资源不存在；409/422 显示服务端原因；404/501 接口未实现时页面给出明确「接口暂不可用」提示。
- 提交中：按钮 `loading` + 禁用 + 进行中文字；重复点击不产生重复请求。
- 结果反馈：`App.useApp().message` 成功提示 3 秒；错误提示保留原因、可关闭，严重错误在页面内错误条展示。
- 状态变化（运行状态、保存结果）用 `aria-live="polite"` 区域播报。
- 禁用按钮配 Tooltip 或在旁注文字说明原因；不可用节点在卡片上直接显示原因。

## 8. 数据与 API 约定

- `src/api/types.ts` 的核心 DTO 以 type-only 方式复用 SDK（`packages/sdk/src/contract.ts`：Role/Job*/Run*/NodeArtifact/RerunOf/NodeRun/Alert*/Plugin*/Issue 等；`packages/sdk/src/extensions.ts`：PluginSlotInfo/PluginWebPageInfo；`packages/sdk/src/services.ts`：仅 Backfill*），不引入任何 SDK 运行时代码。`RunListQuery` 并未从 SDK `services.ts` 导入：Web 在 `src/api/client.ts` 本地定义，以匹配单值 `status`/`triggerType` 的 HTTP 约束（SDK service 侧的 `RunListQuery` 可接受 `status` 数组）。保留的 Web 专用/更宽松别名均有注释：`User.id` 兼容 mock 字符串 id、`ApiErrorBody.error.details` 可选、`PluginComponentInfo.canDisable` 规范为必填布尔、`AlertEntry` 旧字段可选可空、`AlertsResponse` 新鲜度字段规范化前可选、`Backfill*` 旧可选字段，以及视图类型（`LoginResponse`、`RerunRequest`、runtime/code-asset/remote-options/ext-settings）。`TriggerType` 复用 SDK `RunTriggerType`（含 `'plugin'` → 标签「插件触发」）。`src/api/client.ts` 是唯一请求入口（`listRuns` 支持 `status`/`triggerType`；`listUiExtensionSlots` 调用 `/api/ext/slots`），`credentials: 'include'`，写请求自动带 `x-csrf-token`，错误结构统一解析。
- 作业资源 Web 接入：`src/api/types.ts` 定义 Web 视图类型 `JobResourceFile`、`JobResourceFileListResponse`、`JobResourceResponse`、`JobResourceSaveInput`、`JobResourceSaveResult`、`JobResourceMigrateItem/Request/ItemResult/Response`、`JobResourceBundleEntry`、`JobBundleResponse`、`TransferImportRequest`、`TransferImportPreviewIssue/Response`。`src/api/client.ts` 提供 `listJobResources`（`GET /api/jobs/:code/resources/files`）、`getJobResource`（`GET /api/jobs/:code/resources?path=`）、`saveJobResource`（`PUT /api/jobs/:code/resources`，body `{path, content, expectedSha256}`）、`deleteJobResource`（`DELETE /api/jobs/:code/resources?path=`）、`migrateJobResources`（`POST /api/jobs/:code/resources/migrate`，body `{items, rewriteConfig, dryRun}`）、`exportJobBundle`（`GET /api/jobs/:code/export?include=resources`）以及 `previewTransferImport` / `applyTransferImport`（`POST /api/transfer/import/preview|apply`）。作业资源 API 的 path 始终是逻辑路径（不带 `job://`）；节点配置与界面引用使用 `job://<逻辑路径>`，无前缀路径仍是旧个人资源。`src/utils/jobResources.ts` 负责 `job://` 纯函数：`JOB_RESOURCE_PREFIX`、`isJobResourceRef`、`jobResourceLogicalPath`、`toJobResourceRef`、`isLegacyPersonalRef`、`validateJobResourcePath`（允许任意扩展名，≤12 段/240 字符，拒绝绝对路径、`..`、反斜杠与 Windows 保留名）、`displayResourcePath` 与 `describeJobResourceError`。SDK 的 `JobRevision.resourcesDigest` 与 `RunSummary.resourcesDigest/resourcesFrom`（`draft`/`revision`/`none`）已反映到 mock。后端 migrate 返回 `{dryRun, items:[{fromPath,toPath,action,sha256,bytes}], draft?, resourcesDigest}`，冲突/非法输入抛 4xx；mock 返回同等语义字段，并兼容附带 `definition` 与 item `ok/status`。后端 transfer import preview/apply 需要 `edit`；后端未知错误可能使用通用错误码（如 `not_found`），没有匹配到专用作业资源错误码时界面直接展示原始错误消息。
- 作业资源 mock 与单测：`src/api/mockJobResources.ts` 实现按作业隔离的资源列表/读取/保存/删除，真实 SHA-256 与按 `<path>\0<sha256>\n` 排序行计算的 `resourcesDigest`，超过 512 KiB/非 UTF-8/含 NUL 的约束，乐观冲突检查，带递归 `rewriteConfig` 的 dry-run/执行迁移，以及 bundle 条目导出/校验。`tests/jobResources.test.ts` 覆盖路径/引用纯函数、CRUD/摘要/冲突/错误、迁移保留源文件/dry-run/执行/rewriteConfig/冲突，以及 bundle 校验（5 个用例；Web 单测共 26 个文件 / 260 个用例）。独立 E2E 的 files-manager、asset-editor、asset-upload 已覆盖双作用域、作业目录浏览/搜索/上传/编辑/删除、任意文本作业资源、发布快照隔离、旧引用迁移的预览/取消/确认与原文件保留。
- mock 收缩：`apps/web/src/api/mock.ts` 改为复用 `utils/jobVariables` 的纯函数（`normalizeJobVariableDefs`、`isJobVariableType`、`secretRefVariableEntries`、`secretRefFormatError`、key/type/mask 等）与 `utils/batchRuns` 的纯函数（`todayInTimezone`、日期/档位校验、上限常量、`buildBackfillRunParams`），删除本地重复实现；mock `/api/ext/ui` + `/api/ext/pages` 与 `/api/ext/slots` 按当前用户角色过滤（slot 还需引用页面存在且其 roles 允许），mock `/api/runs` 支持单值 status/triggerType 解析/过滤并拒绝非法值。
- 开发：`vite.config.ts` 将 `/api` 与 `/webhook` 代理到 `http://127.0.0.1:9434`；默认端口 `5173`。
- 路由与旧链接兼容：第二波插件页面为独立内置分组：`backfill` 拥有页面 `batch-runs`（`/batch-runs`，导航 `nav-backfill`，组件 `web:batch-runs`），`alerts` 拥有页面 `alerts`（`/alerts`，导航 `nav-alerts`，组件 `web:alerts`），`settings` 拥有页面 `settings`（`/settings`，导航 `nav-settings`，组件 `web:settings`，`canDisable:false`）；`runs` 只保留 `runs`/`run-detail`，`admin` 不再有 Web 页面/`web:system`（仅 `api:users`/`api:audits`）。旧 `/backfill` 重定向到 `/batch-runs`，旧 `/system` 重定向到 `/settings`，均保留查询参数与 hash。API 路径（`/api/backfills*`）、`Backfill*` 类型名与 `backfill-*` testid 保持不变；mock 内置插件/组件元数据与真实后端 12 个内置插件契约一致。
- 本地演示：`VITE_USE_MOCK=true pnpm --filter @epscheduler/web dev` 启用内存 mock（路由不变，顶栏显示「演示数据」；该开关为编译期常量，真实生产构建不包含 mock 代码与演示口令，动态导入的 mock 仅在开启时加载）；演示账号 `admin` / `editor` / `operator` / `viewer`，密码 `eps-demo-2026`（仅 mock 模式在登录页提示）。mock 覆盖登录、作业草稿/校验/发布/修订/启停/删除、运行（按时间推进节点与日志、停止、重试失败）、节点目录、插件解析/安装/启停/回滚/卸载及失败态、插件分组与设置分区（默认空）、个人文件管理及作业级资源（files/读/写/删/迁移/导出 bundle/导入预览与执行）、系统信息/用户/审计、SSE 事件模拟，用于视觉与交互审查；真实后端就绪后以真实模式联调。
- 视觉审查启动方式：mock 模式 `VITE_USE_MOCK=true pnpm --filter @epscheduler/web dev --host 127.0.0.1 --port 5173`；真实模式 `pnpm --filter @epscheduler/web dev`（需后端在 9434 运行）。也可 `pnpm --filter @epscheduler/web build && pnpm --filter @epscheduler/web preview`（4173，同样代理 /api）。

## 9. 可访问性与验收清单

- 焦点：全局 `:focus-visible` 2px 主色描边 + 2px 偏移；antd 组件保持默认焦点管理；确认弹窗默认焦点取消；关闭后焦点回到触发元素。
- 键盘：登录 Enter 提交；画布节点 `tabIndex=0` + Enter/Space 选中；节点面板项为按钮可 Tab + Enter 添加；属性面板提供「添加连线」表单（起点/终点/条件 + 添加按钮）作为拖拽连线替代；表单完整 Tab 顺序。
- 语义：每页一个 `h1`；表单 label 关联；图标按钮 `aria-label`；校验错误通过 `aria-live`/旁注播报；状态徽标 `aria-label` 包含文字。
- 对比度：正文/辅助文字 ≥4.5:1；控件描边 ≥3:1；焦点环 ≥3:1（见令牌表）。
- 验收：`pnpm --filter @epscheduler/web typecheck`、`pnpm --filter @epscheduler/web build`、`pnpm --filter @epscheduler/web test` 通过（26 个测试文件 / 260 个用例）；主要页面在 1440/1280/1024/819 及 1152×720、1024×640 无页面级横向溢出；真实后端联调通过；独立 E2E `EPS_E2E_SKIP_BUILD=1 node tests/e2e/run-e2e.mjs` 共 40 条公开用例（全部通过；通用私有迁移演练仍需外部夹具、默认跳过）；视觉审查阻断项清零。作业负责人/授权界面（被授权人只读视图、管理员转让负责人及非管理员负责人保存授权成员）由 `job-lifecycle.spec.ts` 覆盖；runs 过滤、告警自动刷新、外部 slot/postMessage 与页面 roles 仍由 Web 单测/source 断言覆盖。
- 稳定测试选择器约定：页面/弹窗关键控件带 `data-testid`（登录 `login-*`；列表 `jobs-table`、`runs-table`、`users-table`、`audits-table`、`job-row-{code}`；创建/发布/用户弹窗 `job-create-submit`、`publish-submit`、`user-submit`；插件 `plugin-card-{safeId}`、`plugin-detail-{safeId}`、`plugin-enable/disable/rollback/remove-{safeId}`、`plugin-builtin-toggle`/`plugin-builtin-content`、`plugin-group-builtin`、`plugin-third-party-empty`（第三方列表使用 `.plugin-third-party-list` 类）、`plugin-components`、`plugin-component-{componentId}`、`plugin-component-requires-{componentId}`、`plugin-builtin-notice-{id}`、`plugin-component-toggle-{safeId(pluginName)}-{safeId(componentId)}`、`wizard-package-input-{safeId}`、`wizard-finish`、`plugin-uninstall-ack/confirm`；编辑器 `palette-item-{typeCode}`、`flow-node-{nodeKey}`、`editor-*`、`inspector-*`、`node-config-*`、`settings-variables-section`、`job-access-section`、`job-access-owner`、`job-access-users`、`job-access-save`、`job-access-owner-readonly`、`job-access-users-readonly`、`settings-add-variable`、`settings-variable-row-{index}`、`settings-variable-key-{index}`、`settings-variable-key-error-{index}`、`settings-variable-type-{index}`、`settings-variable-default-{index}`、`settings-variable-no-default-{index}`、`settings-variable-required-{index}`、`settings-variable-secret-ref-{index}`, `settings-variable-secret-ref-error-{index}`, `settings-variable-secret-hint-{index}`, `settings-variable-clear-secret-{index}`, `settings-variable-clear-secret-default-{index}`、`settings-variable-description-{index}`、`settings-variable-remove-{index}`、`settings-variables-empty`；节点文件区 `node-asset-*`、`code-asset-picker-*`、`asset-editor-*`；文件管理 `files-page`、`files-upload-hint`、`files-breadcrumb`、`files-breadcrumb-root`、`files-breadcrumb-{codeAssetSlug(segPath)}`、`files-table`、`files-folder-row-{slug}`（带 `data-dir`）、`files-folder-{slug}`、`files-open-{slug}`、`files-row-{slug}`（带 `data-path`）、`files-edit-*`、`files-delete-*`、`files-dir-empty`、`files-dir-empty-upload`、`files-upload-input`、`files-search`、`files-overwrite-*`、`files-scope-jobs`、`files-scope-personal`、`files-scope-row-jobs`、`files-scope-row-personal`、`files-open-scope-jobs`、`files-open-scope-personal`、`files-jobs-loading`、`files-jobs-error`、`files-jobs-retry`、`files-jobs-empty`、`files-job-row-{slug}`（带 `data-job`）、`files-job-{slug}`、`files-open-job-{slug}`、`files-job-resources-loading`、`files-job-resources-error`、`files-job-resources-retry`、`files-job-empty`、`files-job-empty-upload`、`files-breadcrumb-scope-jobs`、`files-breadcrumb-scope-personal`、`files-breadcrumb-job-{slug}`、`files-breadcrumb-job-{jobSlug}-{dirSlug}`、`node-asset-scope-job`、`node-asset-scope-personal`、`node-asset-legacy-badge`、`node-asset-migrate`、`node-asset-migrate-preview`、`node-asset-migrate-from`、`node-asset-migrate-to`、`node-asset-migrate-cancel`、`node-asset-migrate-confirm`、`node-asset-migrate-error`、`code-asset-picker-scope-job`、`code-asset-picker-scope-personal`；运行 `runs-job-filter`、`runs-status-filter`、`runs-trigger-filter`、`runs-clear-filters`、`runs-auto-refresh`、`runs-root-only`、`run-node-{nodeKey}`、`run-stop`（终态保留 disabled）、`run-retry`、`run-log`、`run-relations`、`run-parent-link`、`run-parent-node`、`run-children`、`run-child-{jobCode}-{runSeq}`、`run-node-actions`、`run-rerun-downstream`、`run-rerun-node`、`rerun-dialog`、`rerun-params-input`、`rerun-submit`、`rerun-error`、`rerun-slot-hint`、`run-artifacts`、`run-ext-slots-actions`、`run-ext-slots-artifacts`、`ext-slot-{slot}-{pluginId}-{id}`、`ext-slot-loading-{pluginId}-{id}`、`ext-slot-iframe-{pluginId}-{id}`、`ext-page-forbidden`、`ext-page-host`、`ext-page-iframe-loading`、`ext-page-iframe`、`run-artifact-{index}`、`run-artifact-open-{index}`、`run-artifact-rerun-{index}`、`run-secret-ref-hint`、`run-secret-ref-error`、`run-secret-mask-hint`、`run-reused-notice`、`run-node-reused-{nodeKey}`、`run-node-list-reused-{nodeKey}`、`run-rerun-of-link`、`run-rerun-of-node`；批量运行（`/batch-runs`；旧 `/backfill` 重定向）`nav-backfill`、`backfill-form`、`backfill-job-select`、`backfill-date-mode`、`backfill-date-start`、`backfill-date-end`、`backfill-date-list`、`backfill-slots`、`backfill-params`、`backfill-skip-existing`、`backfill-plan-submit`、`backfill-plan`、`backfill-start-submit`、`backfill-start-confirm`、`backfill-progress`、`backfill-cancel`、`backfill-recent`、`backfill-recent-view-{id}`；告警 `nav-alerts`、`alerts-refresh`、`alerts-unavailable`、`alerts-active`、`alerts-history`、`alert-item-{safeKey}`、`alert-ack-{safeKey}`、`alert-acked-{safeKey}`、`alert-run-link-{safeKey}`、`alerts-stale`、`alerts-source`、`alerts-refresh-meta`、`alerts-last-refreshed`；设置 `settings-admin-loading`、`settings-empty`、`settings-plugin-loading`、`settings-plugin-error`）。2 字中文按钮关闭 antd 自动空格；弹窗统一 `top:16px`、头尾固定、body 内部滚动。
