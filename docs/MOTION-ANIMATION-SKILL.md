# Motion 动效设计（内置 Skill）

CreaOne 内置插件 `motion-animation-craft` 提供面向前端动效设计与性能治理的 Skill「Motion 动效设计」。它复用现有的插件与 Skills 管理、对话输入框 Skill 选择和统一 Skill 加载链路，完全离线本地可用，不默认安装 MCP、不全局安装 Motion 运行库，也不依赖 Motion+ 付费功能。

## 使用方式

- **显式选择**：在对话输入框输入 `/motion` 或从 Skill 选择器手动选中「Motion 动效设计」。选择按会话草稿隔离，发送或排队成功后只消费本次选择；切换引擎、消息排队与重发均保留已选 Skill，不会影响后续未选择的轮次。
- **按需加载**：默认上下文仅提供 Skill 名称与简介目录，不注入完整正文，也不会新增任何工具定义。仅在用户手动选择、开启「常驻」或任务明确命中 UI 动效/微交互/过渡动画/性能优化规则时才加载正文；参考资料按需读取。
- **误匹配防护**：普通编码、聊天、Word/PPT/Excel 排版以及视频生成/剪辑/Remotion/MP4 导出等任务不会误触发；包含 `/motion` 的 URL 或文件路径也不会误触发。
- **多 Skill 协同**：与「UI 设计与精修」、Oil UI 等视觉设计类 Skill 同时命中时，运行时会自动附加分工指引——视觉设计负责布局、配色、字体与组件一致性，Motion 动效设计负责动效选型、节奏曲线、手势/布局过渡与动画性能，避免重复读取或冲突规范。
- **常驻与关闭**：可在「设置 → 插件与 Skills」单独开启「常驻」或停用该 Skill / 整个 `motion-animation-craft` 插件。设置状态属于用户偏好，重启与插件重载后保持不变。

Skill 正文会经统一解析链路进入内置 Agent 与已接入的外部 Agent（Claude Code、Codex、ACP 类引擎与 Pi），但只是任务方法指导，不扩大工具权限、不自动安装依赖、不要求额外授权，也不能绕过审批或修改第三方 Agent 的本地配置。

## CreaOne 动效工程规范

主 Skill 位于 `assets/builtin/plugins/motion-animation-craft/SKILL.md`，在官方免费指南基础上补充以下硬性工程规范：

1. **CSS 优先**：简单 hover、按压、淡入淡出优先 CSS；复杂布局过渡、可中断弹簧、退场与手势序列才使用 Motion。
2. **克制自然**：避免过度弹跳、夸张缩放与无意义入场动画；严肃工作台避免过冲，动画不得延迟可操作状态。
3. **合成层优先**：优先使用 `transform`、`opacity`，减少布局重算与重绘；热路径避免对象分配，慎用 `will-change`。
4. **高频稳定性**：流式消息、高频状态更新、长列表、虚拟滚动、审批条禁止持续布局动画，确保滚动锚点稳定，不出现果冻屏或上下跳动。
5. **无障碍与多环境**：尊重系统 `prefers-reduced-motion`，交付前覆盖浅色/深色主题、窄窗口及 Windows 高 DPI 缩放。
6. **依赖与按需加载**：确需使用 Motion 时先检查既有依赖与框架兼容性，禁止与旧版 `framer-motion` 并存，采用按需加载（如 `LazyMotion` + `domAnimation`）并评估包体积与性能影响。

## 只读参考资料（按需加载）

以下参考文件位于 `assets/builtin/plugins/motion-animation-craft/references/`，仅在遇到对应问题时读取：

- `css-or-motion.md`：CSS 与 Motion 场景选型、弹簧与 CSS `linear()` 曲线、依赖与包体积评估清单。
- `react-patterns.md`：Motion for React（`motion/react`）、`MotionConfig`、`AnimatePresence`、`layout`/`layoutId`、Radix/Base UI 集成与迁移要点。
- `vue-and-vanilla.md`：Motion for Vue（`motion-v`）与原生 JS/TS（`motion`）导入、语法与缓动约定。
- `performance-and-stability.md`：主线程降级条件、`will-change`、高频区域稳定性与多环境验收清单。

## 来源与许可

基于 [motiondivision/ai-kit](https://github.com/motiondivision/ai-kit)（官方文档：[motion.dev/docs/ai-kit](https://motion.dev/docs/ai-kit)）的免费开源 MIT 版 `/motion` 与 `skills/` 指南改写：

- 上游版本：`motion-ai v14.5.0`（`plugins/motion` `1.0.0`）
- 固定参考提交：`293de53a125d2f1626a5a315fe33d99b0b5349a6`
- 上游版权：Copyright (c) Motion (Matt Perry, https://motion.dev)
- 许可：MIT，完整文本见 `assets/builtin/plugins/motion-animation-craft/LICENSE`，裁剪与改写说明见同目录 `NOTICE.md`。

本实现未打包任何 MCP 配置、托管服务调用或 Motion+ 付费功能，也不会为 CreaOne 自身强行添加动画或修改现有 UI 外观。
