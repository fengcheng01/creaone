# UI 设计与精修（内置 Skill）

CreaOne 内置插件 `ui-design-craft` 提供一个面向界面工作的 Skill「UI 设计与精修」。它复用现有的插件与 Skills 管理、对话输入框 Skill 选择和统一 Skill 加载链路，不需要额外服务或网络连接。

## 使用方式

- **显式选择**：输入框中的 Skill 选择按会话草稿隔离；发送或排队成功后只消费本次选择，失败时保留。选择不会改变工作场景，后续未选择的轮次不会重复注入。
- **按需加载**：场景只用于筛选候选 Skill，不再直接注入正文。候选 Skill 默认只向模型提供名称与简介目录；仅当用户显式选择、任务明确匹配（如点名 Skill，或命中插件清单声明的动作+对象规则）或用户开启「常驻」时才加载完整正文。
- **按需自动触发**：内置 UI Skill 的匹配规则声明在 `plugin.json` 的 `match` 中，而不是代码里的 UI 专用正则。仅在明确的界面创建、重构、视觉精修、UI 评审任务中加载，例如「重构这个设置页面的布局和视觉样式」「评审这个界面的可访问性」。普通后端开发、命令执行或仅提到「前端」「代码」不会触发，「审查分页查询」「请审查 UI 的权限逻辑」等业务语境也不会触发。
- **常驻**：需要每轮加载正文的 Skill 可在「设置 → 插件与 Skills」中单独开启「常驻」，在所属场景（或声明 `anyScene` 的场景）中每轮注入；开关状态属于用户设置，升级和插件重载不会覆盖。
- **关闭**：在「设置 → 插件与 Skills」停用该 Skill 或整个 `ui-design-craft` 插件。停用后重启仍保持停用；插件关闭或项目范围不匹配时不会注入。显式选择不可用技能时，运行时会返回结构化的 `skill_unavailable` 原因，界面直接提示，不依赖模型转述。

Skill 的正文会进入内置 Agent 与 Claude Code、Codex、ACP 类引擎（OpenCode、MiMo、OMP、DSH 等）及 Pi 的实际模型请求；同一轮按显式选择优先、常驻与明确匹配次之、目录简介兜底的顺序组装，预算按完整条目分配，不会截断关键规则。具体适配器是否发出请求仍受其自身连接与权限状态约束。

## 规则与参考

主 Skill 位于 `assets/builtin/plugins/ui-design-craft/SKILL.md`，保留「布局秩序、视觉降噪、图标与图表、排版/文案/状态」四步流程，并加入继承设计系统、组件复用、桌面工作台、动态布局稳定、性能与动效、真实数据、无障碍、功能保护和实际视觉验收等约束。

需要细节时再读取 `assets/builtin/plugins/ui-design-craft/references/` 下的只读文件，不要求每轮全部加载：

- `design-system-and-layout.md`
- `components-and-dynamic-layout.md`
- `charts-copy-accessibility.md`
- `visual-verification.md`

Skill 只是任务指导，不是权限授权；不能绕过审批、扩大工作区范围或修改第三方 Agent 的本地 Skills 配置。

## 来源与许可

基于 [tinydesign-wq/chris-skills](https://github.com/tinydesign-wq/chris-skills) 的 `de-ai-ui` Skill 改写，固定参考提交 `16a248fb9cab6c9ebb033fe638c5f867304c4d50`。上游采用 MIT 许可，版权归吴哲轩Chris所有；完整许可见 `assets/builtin/plugins/ui-design-craft/LICENSE`，改写与来源说明见同目录 `NOTICE.md`。本实现未打包上游仓库、示例图片或 Figma 集成，也不依赖网络服务。
