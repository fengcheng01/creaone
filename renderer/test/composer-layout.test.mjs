/**
 * 需求 2 回归防护：对话框底部 .composer-bar 非全屏/窄窗口防遮挡布局静态断言。
 * 项目无 Playwright/Puppeteer，以 CSS 结构断言 + ChatStage 类名一致性保护该修复不被回退：
 * - .composer-actions 禁止压缩（flex: 0 0 auto），任何窗口尺寸下不与左侧「协同编排」按钮重叠；
 * - @container composer 520px 两行切换断点，常规宽度按内容换行，窄窗口下工具区/操作区各占整行；
 * - .composer-model-trigger 可控宽度 + 省略截断；workspace-layout 窄屏最小轨道适配 840px 最小窗口。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const css = readFileSync(join(root, "src/styles/app.css"), "utf8");
const navigation = readFileSync(join(root, "src/styles/navigation.css"), "utf8");
const history = readFileSync(join(root, "src/styles/history.css"), "utf8");
const queue = readFileSync(join(root, "src/styles/queue.css"), "utf8");
const app = readFileSync(join(root, "src/App.tsx"), "utf8");
const chatStage = readFileSync(join(root, "src/components/ChatStage.tsx"), "utf8");
const titleBar = readFileSync(join(root, "src/components/TitleBar.tsx"), "utf8");

/** 提取首个匹配选择器的声明体 */
function ruleBody(selector) {
  const index = css.indexOf(selector + " {");
  assert.notEqual(index, -1, "缺少样式块：" + selector);
  return css.slice(css.indexOf("{", index) + 1, css.indexOf("}", css.indexOf("{", index)));
}

/** 提取两个标记之间的片段（用于 @media / @container 块） */
function between(startMarker, endMarker) {
  const start = css.indexOf(startMarker);
  assert.notEqual(start, -1, "缺少块：" + startMarker);
  const end = css.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, "缺少块：" + endMarker);
  return css.slice(start, end);
}

test("composer-actions 不可压缩、工具区可换行，模型选择器可控宽度省略截断", () => {
  const actions = ruleBody(".composer-actions");
  assert.match(actions, /flex:\s*0 0 auto/u, "右侧操作区禁止被压缩到与左侧按钮重叠");
  assert.match(actions, /margin-left:\s*auto/u);
  const tools = ruleBody(".composer-tools");
  assert.match(tools, /flex-wrap:\s*wrap/u);
  assert.match(ruleBody(".composer-bar"), /flex-wrap:\s*wrap/u);
  const trigger = ruleBody(".composer-model-trigger");
  assert.match(trigger, /max-width:\s*clamp\(/u, "长模型名（mimo-v2.6... 256K）需可控宽度");
  assert.match(trigger, /overflow:\s*hidden/u);
  assert.match(trigger, /min-width:\s*0/u);
});

test("输入栏按剩余空间分配宽度，只有内容确实放不下才换行，520px 以下工具区和发送区分别占满一行", () => {
  const medium = between("@container composer (max-width: 680px)", "@container composer (max-width: 520px)");
  assert.doesNotMatch(medium, /flex:\s*1 0 100%/u);
  assert.match(ruleBody(".composer-tools"), /flex:\s*1 1 0/u,
    "工具区须从零基准分配操作区之外的剩余空间，不能按长模型名的固有宽度把操作区挤到下一行");
  const container = between("@container composer (max-width: 520px)", "@container composer (max-width: 420px)");
  assert.match(container, /\.composer-tools\s*\{[^}]*flex:\s*1 0 100%/su, "两行态工具区占满第一行");
  assert.match(container, /\.composer-actions\s*\{[^}]*flex:\s*1 0 100%/su, "两行态操作区占满第二行");
  assert.ok(!/@container composer \(max-width: 820px\)/u.test(css), "两行切换断点不得回退到 820px");
});

test("workspace-layout 窄屏最小轨道适配 840px 最小窗口，中栏不被右栏压盖", () => {
  assert.match(navigation, /grid-template-columns: var\(--sidebar-width\) minmax\(0, 1fr\) var\(--panel-width\)/u);
  assert.match(navigation, /\.left-collapsed \{ --sidebar-width: 0px/u);
  assert.match(navigation, /\.right-collapsed \{ --panel-width: 0px/u);
  assert.match(app, /narrow && !rightCollapsed/u);
  const width = Number(navigation.match(/@media \(max-width: 1120px\)[^}]*--panel-width: (\d+)px/u)?.[1]);
  assert.ok(840 - width >= 480, "最窄窗口打开面板仍须保留至少 480px 对话区");
});

test("ChatStage 与 ComposerModelPopover 渲染的 composer 类名与样式表保持一致", () => {
  const modelPopover = readFileSync(join(root, "src/components/ComposerModelPopover.tsx"), "utf8");
  const combined = chatStage + "\n" + modelPopover;
  for (const className of [
    "composer-bar", "composer-tools", "composer-actions", "composer-model-trigger",
    "model-popover-reasoning"
  ]) {
    assert.ok(combined.includes(className), "composer 组件缺少类名：" + className);
  }
});

test("思考等级入口：统一归入 Agent & 模型选择器内，不再放入权限/运行策略浮层", () => {
  const inlineReasoning = ruleBody(".model-popover-reasoning");
  assert.match(inlineReasoning, /display:\s*flex/u, "Agent & 模型选择器内常显思考等级");
  assert.ok(!chatStage.includes("composer-reasoning-wrap"), "运行策略浮层中不应再包含思考等级区块");
  const container = between("@container composer (max-width: 680px)", "@container composer (max-width: 420px)");
  assert.match(container, /\.model-popover-reasoning\s*\{[^}]*display:\s*flex/su, "窄窗口下在模型菜单内同样展示思考等级");
});

test("对话消息列与输入区统一固定 900px 阅读宽度，不因展开时间线/代码/宽表产生横向跳变", () => {
  const workbench = readFileSync(join(root, "src/styles/workbench.css"), "utf8");
  assert.match(ruleBody(".main-stage"), /--reading-width:\s*900px/u);
  assert.match(workbench, /\.composer-wrap\s*\{\s*--conversation-width:\s*var\(--reading-width\)/u);
  assert.match(workbench, /\.main-stage:not\(\.welcome\)\s+\.msg-row\s*\{\s*max-width:\s*var\(--reading-width\)/u);
  assert.doesNotMatch(workbench, /:has\(pre,\s*table,\s*\.trace-body\)/u, "不得因动态内容切换消息宽度");
  assert.match(ruleBody(".main-stage"), /--conversation-width:\s*1120px/u);
  for (const selector of [".msg-row", ".composer-box", ".telemetry-bar", ".workflow-card"]) {
    assert.match(ruleBody(selector), /max-width:\s*var\(--conversation-width\)/u, selector);
  }
  assert.match(history, /max-width:\s*var\(--conversation-width, 1120px\)/u);
  assert.match(queue, /max-width:\s*var\(--conversation-width, 1120px\)/u);
});

test("Windows 窗口按钮尺寸统一，并用 CSS 线条绘制最小化、最大化和关闭图标", () => {
  const button = ruleBody(".win-btn");
  assert.match(button, /width:\s*40px/u);
  assert.match(button, /height:\s*34px/u);
  for (const selector of [".win-btn.min::before", ".win-btn.max::before", ".win-btn.close::before", ".win-btn.close::after"]) {
    assert.ok(css.includes(selector + " {"), "缺少窗口图标规则：" + selector);
  }
  for (const className of ["win-btn min", "win-btn max", "win-btn close"]) {
    assert.ok(titleBar.includes(className), "窗口按钮缺少类名：" + className);
  }
});

test("斜杠菜单直接列出可挂载 Skill，键盘导航时选中项完整滚入可视区", () => {
  assert.match(chatStage, /const directSlashSkills = useMemo/u, "一级斜杠菜单需直接包含已启用 Skill");
  assert.match(chatStage, /filteredSlashCommands\.length \+ directSlashSkills\.length/u, "键盘导航数量需包含直属 Skill");
  assert.match(chatStage, /querySelector<HTMLElement>\('\[aria-selected="true"\]'\)/u, "需定位当前选中项以修正滚动位置");
  assert.match(chatStage, /list\.scrollTop \+= itemRect\.bottom/u, "选中项超出底部时需滚入完整可见区域");
});
