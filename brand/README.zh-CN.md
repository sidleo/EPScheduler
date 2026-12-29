# EPScheduler v1 品牌资产

[English](README.md) · 简体中文

## 设计理念

标志把字母 **E** 写成一张小型调度图：一条纵向主线、三条任务泳道，右端各有一个作业节点。暖纸色的线条代表编排与时间；唯一亮起的橙色节点，是此刻正在运行的任务。

色彩沿用控制台的暖纸编辑风：墨黑底、暖纸线条、一点运行橙。全部为纯色平涂，不使用渐变、阴影或发光。

## 文件

| 文件 | 用途 |
|---|---|
| [`logo-mark.svg`](logo-mark.svg) | 主应用图标 / 头像 / favicon 源文件 |
| [`logo-mark-mono.svg`](logo-mark-mono.svg) | 透明底墨黑单色标志，适合浅色纸张或单色印刷 |
| [`logo-mark-reverse.svg`](logo-mark-reverse.svg) | 透明底暖白标志，适合深色背景 |
| [`logo-horizontal.svg`](logo-horizontal.svg) | 横版组合（标志 + 字标 + `v1` 胶囊），用于浅色背景 |
| [`logo-horizontal-reverse.svg`](logo-horizontal-reverse.svg) | 深色背景横版组合 |
| [`exports/`](exports/) | PNG 导出：标志 1024/512/256/128/64/32 px，横版 1024 px 宽，透明背景 |
| [`preview.svg`](preview.svg) / [`preview.png`](preview.png) | 展示板 |
| [`social-preview.png`](social-preview.png) | GitHub 社交预览图（1280 × 640） |

## 色板

| 名称 | 色值 | 作用 |
|---|---|---|
| 墨黑 | `#111111` | 圆角方块底 / 主字标 |
| 暖纸 | `#FCFAF8` | 墨黑底上的线条与节点 |
| 运行橙 | `#FB8147` | 仅用于中央运行中的节点 |
| 暖砂 | `#F0EBE5` | `v1` 胶囊底色 |
| 次级墨 | `#4A4A4A` | `v1` 胶囊文字 |

## 使用规范

- **安全留白：** 标志四周至少保留「图标高度 / 4」的空白（64 px 图标留 16 px）。
- **最小尺寸：** 屏幕标志不小于 24 px，印刷不小于 8 mm；横版屏幕不小于 140 px 宽，印刷不小于 40 mm。
- **背景：** 暖纸（`#FCFAF8`）、白色或浅中性色上使用墨黑圆角主标志；墨黑或深色照片上使用 `logo-mark-reverse.svg` 或 `logo-horizontal-reverse.svg`。只有全彩场景才保留橙色节点，否则改用单色标志。
- **禁止：** 旋转、拉伸、倾斜、更改橙色节点的颜色、添加阴影/渐变/描边、裁切圆角方块，或把墨黑标志放在低对比度深色背景上。
- **字标：** `EPScheduler` 使用几何无衬线字体栈（`Inter`、`Helvetica Neue`、`PingFang SC`、`Noto Sans SC`、Arial）。SVG 中字标保留为可编辑文本；若目标环境缺少这些字体，出片前请转曲。
- **v1 胶囊：** 是可选的产品版本标记，纯净产品组合时可去掉；不要替换成其他文字。

## 应用建议

- 应用顶栏 32 × 32 px：`logo-mark.svg`。
- 登录页 48 × 48 px：`logo-mark.svg`。
- 浏览器 favicon 32 × 32 px：`exports/logo-mark-32.png`（现代浏览器也可直接用 SVG）。
- 文档 / 幻灯片：暖纸或白底上使用 `logo-horizontal.svg`。
