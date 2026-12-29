# Motion for React 实践与迁移

本文件汇总 Motion 官方免费 MIT 指南中的 React 核心模式（适用于 `motion/react` v12 与 v13）。

## 导入约定

- 客户端组件统一从 `"motion/react"` 导入组件、Hooks（如 `AnimatePresence`、`MotionConfig`、`useMotionValue`）和 `animate` 函数。
- React Server Components 若仅渲染静态动画包装元素，使用 `import * as motion from "motion/react-client"`；凡涉及 Hooks、`AnimatePresence`、`MotionConfig` 均须位于 `"use client"` 组件内。
- 严禁新引入旧版 `framer-motion` 导入路径。
- **v13 差异提示**：v13 不再自动检测 `@emotion/is-prop-valid`；使用 styled-components 或 Emotion 时，请将其作为 `isValidProp` 传给 `MotionConfig`，或使用 `motion.create()` 包装组件。

## 按需加载（降低包体积）

在需要控制首屏体积的应用中，使用 `LazyMotion` 搭配精简特性包 `domAnimation` 与 `m` 组件（仅在确需 `layout` 或 `drag` 时再升级为 `domMax`）：

```jsx
import { LazyMotion, domAnimation, m } from "motion/react";

export function Panel({ open }) {
  return (
    <LazyMotion features={domAnimation}>
      {open ? (
        <m.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, ease: "easeOut" }}
        />
      ) : null}
    </LazyMotion>
  );
}
```

## MotionValue 与 `useTransform`

- **不要**在 React 渲染期直接调用 `motionValue.get()`（如 `propName={value.get()}`）；只在 effect、事件回调或函数式 `useTransform` 中读取。
- 监听变化一律使用 `motionValue.on("change", callback)`，不要使用已废弃的 `onChange`。
- 优先组合声明式链路：`useMotionValue` → `useTransform` → `useSpring` → `useVelocity`。
- 当属性通过 `style` 绑定 `MotionValue` 驱动时，不要再给该元素叠加重复的 `transition` prop；改用 `animate(sourceValue, target, options)` 驱动源值，派生值会自动跟随。
- `useTransform` 合法写法：
  1. 区间映射（优先）：`useTransform(value, [0, 1], [0, 100], options)`
  2. 无参函数：`useTransform(() => otherValue.get() * 2)`
  3. 禁止使用已废弃的双参回调：`useTransform(value, (latest) => ...)`

## 全局减少动效

在应用根部配置一次 `MotionConfig`：

```jsx
<MotionConfig reducedMotion="user">
  <App />
</MotionConfig>
```

`reducedMotion="user"` 会在用户开启系统减少动效时自动禁用位移与布局动画，同时保留透明度与颜色等必要状态反馈。

## `AnimatePresence` 与退场动画

- 保持 `AnimatePresence` 始终挂载，把条件分支放在其内部，并为每个直接子元素分配稳定且唯一的 `key`。
- `mode="wait"`：先完成退场再进入新内容，适合原地切换视图或文案。
- `mode="popLayout"`：退场元素立即脱离文档流，让带 `layout` 的兄弟元素平滑补位；父容器 `position` 不能为 `static`，自定义子组件需正确转发 `ref` 到真实 DOM 节点。

## 布局与共享元素动画

- `layout` 适用于渲染后尺寸或位置变化的低频元素，Motion 会以变换方式插值；严禁用于流式输出、长列表、虚拟滚动或审批条。
- `layoutId` 用于同一指示器在两处之间切换（例如 Tab 下划线），须在同一次状态更新中移除旧节点并挂载新节点。
- 当组件可能在同一页面出现多次时，使用 `useId()` 生成实例级 `layoutId`，防止不同组件间发生串动。

## 展开收起（`height: 0 ↔ "auto"`）

```jsx
<AnimatePresence initial={false}>
  {isOpen ? (
    <motion.div
      key="content"
      initial={{ height: 0 }}
      animate={{ height: "auto" }}
      exit={{ height: 0 }}
      style={{ overflow: "hidden" }}
    />
  ) : null}
</AnimatePresence>
```

注意：此写法会逐帧触发布局计算，仅限小面积折叠内容使用；长内容或高频刷新的容器请避免。

## 无障碍与组件库集成

- **拖拽重排**：`Reorder.Group` / `Reorder.Item` 仅响应指针拖拽，必须为键盘用户提供替代排序方式（如方向键或上下移按钮）。
- **Radix UI**：通过 `asChild` 嵌套 `motion` 元素；如需退场/布局动画，将受控状态提升至 `useState`（`open`/`onOpenChange` 或 `value`/`onValueChange`），仅在支持 `forceMount` 的 Radix 组件上设置 `forceMount` 并置于 `AnimatePresence` 内（切勿把 `forceMount` 加在普通 DOM 元素上）。
- **Base UI**：通过 `render` prop 传入 `motion` 元素（避免函数展开写法造成类型错误）；对自管理弹层（如 `ContextMenu`、`Popover`）提升 `open` 状态，在 `Portal` 上使用 `keepMounted` 并包在 `AnimatePresence` 中，至少动画化一个硬件加速属性（如 `opacity`、`transform`、`filter`、`clipPath`）以便 `element.getAnimations()` 正确感知退场结束。

## 从旧版包迁移要点

1. 先检查项目 `package.json` 中的旧版动画包及 React 版本，按版本差异逐段排查破坏性变更，切勿跳步摘要化执行。
2. 将全部客户端导入路径替换为 `"motion/react"`（Server Components 用 `"motion/react-client"`）。
3. 清理已废弃 API（`onChange`、双参 `useTransform`、`AnimateSharedLayout` 等）。
4. 移除旧版包，确保依赖中只保留 `motion`，并运行类型检查与构建验证。
