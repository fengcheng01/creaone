# CSS 与 Motion 选型指南

优先选择能够稳定跨浏览器完成目标效果的最简方案。仅当动效会被后续手势/状态频繁打断、需要物理速度衔接、涉及退场或复杂布局变化时，才引入 Motion。

## 场景选型对照表

| 动效场景 | 推荐方案 | 说明 |
| --- | --- | --- |
| 简单 hover、focus、按压（active）状态 | 优先 CSS `transition` | 无运行时开销；仅在需要与拖拽等手势联动时改用 Motion 的 `whileHover` / `whileTap` |
| 简单颜色、边框、阴影、透明度切换 | CSS `transition` | 类名或状态切换即可表达，合成与绘制成本低 |
| 仅入场的淡入或轻位移 | CSS `@starting-style` 或 `@keyframes` | 若后续不再参与打断或状态切换，不必引入 JS 动画库 |
| 加载指示器、骨架屏微光等简单循环 | CSS `@keyframes` | 除非需要响应用户中断或速度变化 |
| 独立变换（`x`、`y`、`scale`、`rotate`）与频繁打断 | Motion | 默认物理弹簧，可中断并继承当前速度 |
| 元素卸载前的退场动画 | Motion `AnimatePresence` | React/Vue 默认会立即移除 DOM，纯 CSS 难以可靠拦截退场 |
| 布局引发的尺寸或位置变化（重排、网格切换、展开） | Motion `layout` | 纯 CSS 无法平滑插值两种布局；高频区域禁止使用 |
| 同一元素在两个位置间过渡（标签页指示条等） | Motion `layoutId` | 跨组件共享元素过渡，多实例场景必须配 `useId()` |
| `height: 0` 与 `auto` 间展开收起 | 小内容可用 Motion `animate={{ height: "auto" }}` | 逐帧触发布局，仅限小区块并配合 `overflow: hidden`；长内容慎用 |
| 拖拽、滑动、拖拽重排 | Motion `drag` / `Reorder` | 提供指针追踪、约束与释放速度；重排必须补齐键盘替代操作 |
| 短固定列表交错入场 / 动态列表交错退场 | 固定短列表用 CSS `transition-delay`；动态列表用 Motion `stagger()` | 避免长列表做大面积逐项入场 |
| 滚动进度、轻量视差 | Motion `scroll` / `useScroll` | 在浏览器支持时自动走硬件加速，也可安全驱动非 DOM 数值 |
| 进入视口时触发一次提示性入场 | Motion `whileInView` / `inView` | 克制使用，避免每滚动一屏都重复弹跳 |

## 物理弹簧与 CSS `linear()` 曲线取舍

- **在 Motion 内部**：直接使用弹簧参数，例如 `{ type: "spring", visualDuration: 0.35, bounce: 0 }`（严肃工作台推荐 `bounce: 0` 无过冲；轻快交互可适当取小值如 `0.15–0.2`）。真实弹簧可以在中途被打断并继承当前速度。
- **在纯 CSS 中**：如确需轻微弹性曲线，可编写经过核验的 `linear()` 缓动采样（无需强行引入运行时库），但注意 `linear()` 近似曲线在中断时无法保留物理速度；普通状态切换优先简洁的 `cubic-bezier`。
- **节奏参考**：
  - 敏捷/微反馈：约 `0.15s–0.2s`
  - 常规切换/浮层：约 `0.25s–0.35s`
  - 大面积面板：不超过 `0.5s`
  - 弹簧的 `visualDuration` 指感知到达时间，实际稳定收尾可能略长；同步兄弟元素动效时应以感知时长为基准。

## 引入 Motion 前的检查清单

1. **检查现有依赖**：读取项目 `package.json`，确认是否已安装 `motion`、`motion-v` 或旧版 `framer-motion`，同时核对 React/Vue 版本兼容性。
2. **禁止并存**：绝不要让旧版 `framer-motion` 与新版 `motion` 同时出现在依赖中；若项目已存在旧版包，先评估是否统一迁移到 `motion`。
3. **评估包体积与按需加载**：
   - React 场景优先评估 `LazyMotion` 配合 `domAnimation` 特性包（使用 `m` 组件替代全量 `motion`）或按需异步导入，仅在需要拖拽或布局投影时再加载 `domMax`。
   - 对仅含简单 hover/淡入淡出需求的项目，**不要**新增 Motion 依赖，直接使用 CSS 完成。
4. **严禁自动/全局安装**：向用户说明新增依赖的体积与收益，得到确认后才由项目本地安装；严禁全局安装运行库。
