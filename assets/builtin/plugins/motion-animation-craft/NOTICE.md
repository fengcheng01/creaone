# 来源与许可

本内置技能基于 Motion 官方免费开源的 AI Kit（`/motion` 与 `skills/` 免费指南）改写并补充 CreaOne 动效工程规范：

- 仓库：https://github.com/motiondivision/ai-kit
- 官方文档：https://motion.dev/docs/ai-kit
- 上游版本：`motion-ai v14.5.0`（`plugins/motion` `1.0.0`）
- 固定参考提交：`293de53a125d2f1626a5a315fe33d99b0b5349a6`
- 上游版权：Copyright (c) Motion (Matt Perry, https://motion.dev)
- 上游许可：MIT，完整文本见同目录 `LICENSE`

## 改写与裁剪范围

本实现保留并整理上游免费开源内容（`plugins/motion/skills/motion/SKILL.md`、`plugins/motion/rules/motion.mdc`、`skills/animate/*` 中的 `SKILL.md`、`css-or-motion.md`、`react.md`、`vue.md`、`motion.md`、`base-ui.md`，以及 `skills/upgrade` 与 `skills/css-spring` 中的核心离线选型、迁移与曲线实践），并面向 CreaOne 内置 Skill 体系完成以下裁剪与增强：

- **完全离线可用**：移除对托管 Motion MCP 服务器（`motion://skills`、`search-motion-docs`、`generate-css-easing`）的依赖，不打包任何 MCP 配置、安装脚本、外部服务地址或运行时代码。
- **不包含付费内容**：未引入也不依赖任何 Motion+ 付费功能（MotionScore 性能审计、付费示例与组件源码库、实验性视觉调参工具等）。
- **补充 CreaOne 动效工程规范**：增加简单交互优先 CSS、动效克制自然、合成层属性优先、高频与流式区域禁止持续布局动画并保护滚动锚点、尊重 `prefers-reduced-motion` 并覆盖浅色/深色主题、窄窗口与 Windows 高 DPI、引入前检查既有依赖并按需加载、以及与 UI 视觉设计类 Skill 协同分工等工程约束。
- **按需加载参考资料**：将平台与性能细则拆分至 `references/` 下的只读文件，主 `SKILL.md` 保持精简可执行，命中后再按需读取。
