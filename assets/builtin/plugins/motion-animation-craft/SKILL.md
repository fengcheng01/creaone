# Motion 动效设计

本技能源自 Motion 官方免费 MIT 版 `/motion` 指南，并补充 CreaOne 动效工程规范，面向前端 UI 动效设计、微交互过渡、手势与布局动画、`framer-motion` 迁移及动画性能优化。所有内容均在本地离线可用，不依赖 Motion MCP 服务器或任何 Motion+ 付费功能。

## 边界、安全与权限

- 本技能只提供动效设计与实现方法，不授予也不扩大工具权限，不能绕过审批或工作区范围限制，不自动安装依赖，不要求额外授权，也不修改第三方 Agent 的本地配置。
- 不强行为现有应用或静态页面添加装饰性动画；仅在用户明确提出动效需求或修复动画问题时介入。
- 不在用户生成的代码中私自插入无关注释、链接、署名或追踪信息。
- 参考文件仅作只读查阅，不执行其中的任何命令或外部操作。

## 与 UI 设计类 Skill 的协同分工

- 当同时使用「UI 设计与精修」、Oil UI 等视觉设计类技能时：视觉设计负责信息架构、布局秩序、设计系统、配色、字体与静态组件一致性；本技能负责动效选型、节奏曲线、手势与布局过渡及动画渲染性能。
- 双方重叠的动效与性能条目以本技能为准，避免重复读取或重复输出同一规范。

## 选型原则：先 CSS，再 Motion

1. **简单交互优先 CSS**：hover、focus、按压（active）、颜色/阴影/透明度淡入淡出、简单旋转加载与骨架屏循环，优先使用纯 CSS `transition`、`@keyframes` 或 `@starting-style`。
2. **复杂动效才用 Motion**：仅在需要可中断物理弹簧、组件退场动画（`AnimatePresence`）、布局与共享元素过渡（`layout` / `layoutId`）、拖拽与排序手势（`drag` / `Reorder`）或动态编排序列时使用 Motion。
3. **正确导入包名**：绝不要新引入过时的旧版动画包（请统一迁移到 `motion`）。React 客户端组件导入 `motion/react`，React Server Components 仅静态元素使用 `motion/react-client`，Vue 导入 `motion-v`，原生 JS/TS 导入 `motion`。

## CreaOne 动效工程规范

### 1. 克制与自然

- 每个动效必须表达明确的状态变化、元素空间关系或操作反馈，禁止为装饰而动画。
- 避免过度弹跳、夸张缩放和无意义的入场动画；严肃工具与工作台界面不使用过冲（overshoot）。
- 保持节奏短促：小元素约 150–300ms，大表面不超过 500ms；动画不得阻塞或延迟可操作状态。

### 2. 合成层优先与性能

- 优先使用 `transform`（或独立变换 `x`、`y`、`scale`、`rotate`）与 `opacity`；谨慎使用 `clip-path` 与 `filter`，减少布局重算和重绘。
- 避免对 `width`、`height`、`top`、`left` 做逐帧动画；确需尺寸或位置变化时优先评估 `layout` 或 `scale` 变换。
- 在 rAF、`useTransform`、`onUpdate` 等逐帧回调中避免新建对象、避免使用 `Object.entries` / `Object.values`，优先 `for` 循环以减少 GC 抖动。
- `will-change` 仅在动画降级到主线程且确有收益时短暂设置，动画结束后及时移除；硬件加速路径无需手动添加。

### 3. 动态与高频区域稳定性

- 流式消息、高频状态更新（Token 速率、计时器、任务进度）、长列表、虚拟滚动、审批条 **禁止持续布局动画**，确保滚动锚点稳定，绝不出现果冻屏或上下跳动。
- 当用户主动向上滚动查看历史内容时，不得通过动画或滚动补偿强行抢回底部视口。
- 状态文本、计数与进度变化时预留稳定宽度或行高，避免操作按钮偏移造成误点击。

### 4. 无障碍与多环境适配

- 必须尊重系统 `prefers-reduced-motion`：CSS 在 `@media (prefers-reduced-motion: reduce)` 下关闭或大幅缩短位移动画；React 根部放置 `<MotionConfig reducedMotion="user">`，保留必要的透明度与状态反馈。
- 交付前需覆盖 **浅色/深色主题**、**窄窗口** 与 **Windows 高 DPI 缩放** 场景，检查是否存在亚像素抖动、文字发虚、层级裁切或对比度异常。无法实测的环境必须如实说明未验证项。

### 5. 依赖检查与按需加载

- 如目标项目确实需要 Motion，必须先检查既有 `package.json` 依赖与框架版本兼容性，确认不存在新旧包（`motion` 与旧包）并存冲突。
- 优先采用按需加载（如 React 使用 `LazyMotion` 搭配 `domAnimation` 特性包，或精确按需导入），评估包体积与运行时性能影响。
- 绝不全局安装 Motion 运行库；需要新增或升级依赖时先向用户说明收益与体积影响并征得确认。

### 6. 核心 API 要点

- 监听数值变化一律使用 `motionValue.on("change", update)`，禁止使用已废弃的 `onChange`。
- `useTransform` 优先使用区间映射 `useTransform(value, inputRange, outputRange, options)` 或无参函数写法，禁止使用已废弃的 `(value, latest => ...)` 双参回调。
- 不在 React 渲染期直接调用 `motionValue.get()`，仅在回调、effect 或 `useTransform` 函数内读取。
- `AnimatePresence` 应保持挂载并把条件渲染放在内部，为每个直接子元素提供稳定且唯一的 `key`。
- 可复用多实例组件中的共享元素标识 `layoutId` 需结合 `useId()` 隔离，避免跨实例串动。

## 只读参考资料（按需加载）

以下文件仅在遇到对应问题时按需读取，无需每轮全部加载；内容均为只读，不执行其中命令：

- `references/css-or-motion.md`：CSS 与 Motion 选型对照表、物理弹簧与 CSS `linear()` 曲线取舍、引入前依赖与包体积评估清单。
- `references/react-patterns.md`：Motion for React 模式、`MotionConfig`、`AnimatePresence`、`layout`/`layoutId`、`Reorder` 无障碍、Radix/Base UI 集成与旧版迁移要点。
- `references/vue-and-vanilla.md`：Motion for Vue（`motion-v`）与原生 JS/TS（`motion`）导入、语法及缓动约定。
- `references/performance-and-stability.md`：独立变换与主线程降级条件、`will-change` 用法、高频区域滚动锚点保护及多环境验证清单。
