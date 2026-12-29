# Motion for Vue 与原生 JS/TS 指南

本文件汇总 Motion 官方免费 MIT 指南中面向 Vue（`motion-v`）与原生 JS/TS（`motion`）的核心约定。

## Motion for Vue（`motion-v`）

### 导入

- 统一从 `"motion-v"` 导入，例如：`import { motion, AnimatePresence, useMotionValue, useTransform } from "motion-v"`。
- 不要引入旧版或不对应的 React 包名。

### 核心模式

- 使用 `ref` / `reactive` 管理状态，动态样式通过 `:style` 绑定。
- 不要在模板中直接读取 `MotionValue` 的值；改用 `watch`、回调或 `useTransform` 派生。
- 组合使用 `useMotionValue`、`useTransform`、`useSpring` 与 `useVelocity`，避免复杂命令式条件分支。
- 通过 `style` / `:style` 绑定 `MotionValue` 驱动时，不再额外叠加 `transition` prop，直接调用 `animate()` 驱动源值。
- `useTransform` 优先使用 `useTransform(value, inputRange, outputRange, options)` 或无参函数写法 `useTransform(() => other.get() * 2)`。
- 退场与布局动画结合 `v-if` / `v-show` 与 `AnimatePresence` 使用。
- 仅在主线程降级路径短暂启用 `willChange`，避免无节制使用 `transform: translateZ(0)`。

## 原生 JS / HTML / TypeScript（`motion`）

### 导入

- 统一从 `"motion"` 导入，严禁引入旧版 `framer-motion`。

### `animate` 三种合法签名

1. **驱动 MotionValue**：`animate(motionValue, targetValue, options)`
2. **驱动普通数值**：`animate(originValue, targetValue, { ...options, onUpdate })`
3. **驱动 DOM 元素或普通对象**：`animate(objectOrElement, values, options)`

### 取消与并发

- 驱动 `MotionValue` 时无需手动保存动画句柄，新启动的动画会自动取消同一值上的旧动画；需要主动终止时直接调用 `value.stop()`。

### 缓动名称约定

- 在 JS/TS 的 `ease` 选项中统一使用 **camelCase** 名称，例如 `"easeOut"`、`"easeInOut"`、`"circOut"`，不要写成 CSS 短横线形式（`"ease-out"`、`"ease-in-out"`）。
- 仅在手写 CSS 文件中使用 CSS 短横线命名。
