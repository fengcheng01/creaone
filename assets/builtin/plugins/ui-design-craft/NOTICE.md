# 来源与许可

本内置技能基于 tinydesign-wq/chris-skills 的 `de-ai-ui` Skill 改写：

- 仓库：https://github.com/tinydesign-wq/chris-skills
- 固定参考提交：`16a248fb9cab6c9ebb033fe638c5f867304c4d50`
- 上游版权：Copyright (c) 2026 吴哲轩Chris
- 上游许可：MIT，完整文本见同目录 `LICENSE`

本实现保留上游的「布局秩序、视觉降噪、图标图表、排版文案」四步精修思路，并改写为 CreaOne 内置技能：

- 不再绑定 Figma MCP 或任何网络服务，只面向代码与本地可预览界面。
- 增加继承项目设计系统、复用现有组件、桌面开发工作台、动态布局稳定、性能与动效、真实数据与文案、功能保护、无障碍和实际视觉验收等工程约束。
- 将执行细则拆分到 `references/` 下的只读参考文件，主 Skill 保持短而可执行。
- 未打包上游仓库的示例图片、Figma 执行文件或其他运行时。
