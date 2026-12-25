/**
 * 1.3.10 全站 UI 审查回归防护测试：
 * 锁定亮/暗双主题语义前景色令牌、未定义 CSS 变量清理、旧品牌橙红残留清理及关键选择器修复。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("tokens.css 亮/暗双模式均定义实底语义前景色令牌", () => {
  const tokens = read("src/styles/tokens.css");
  assert.match(tokens, /:root\s*\{[\s\S]*--on-accent:\s*#ffffff;[\s\S]*--on-green:\s*#ffffff;[\s\S]*--on-red:\s*#ffffff;/);
  assert.match(tokens, /html\[data-theme="dark"\]\s*\{[\s\S]*--on-accent:\s*#0e1426;[\s\S]*--on-green:\s*#07261a;[\s\S]*--on-red:\s*#240909;/);
});

test("app.css 不再引用未定义变量且不再残留旧品牌橙红色", () => {
  const app = read("src/styles/app.css");
  assert.doesNotMatch(app, /var\(--(?:border|border-subtle|bg-subtle|danger|surface)[\s,)]/);
  assert.doesNotMatch(app, /rgba\(\s*217,\s*83,\s*47/);
});

test("app.css 视频失败提示、错误边界、遥测告警与审批完成标签修复生效", () => {
  const app = read("src/styles/app.css");
  assert.match(app, /\.file-video-error\s*\{[^}]*background:\s*var\(--bg-panel\);/s);
  assert.match(app, /\.error-boundary-fallback\s*\{[^}]*var\(--red\)[^}]*var\(--bg-elevated\)/s);
  assert.doesNotMatch(app, /\.telemetry-context-btn[^{]*\{[^}]*!important/s);
  assert.match(app, /\.telemetry-context-btn:not\(\.warn\):not\(\.danger\)/);
  assert.match(app, /\.interrupted\s+\.trace-step\s+\.badge:not\(\.sub\):not\(\.cap-mcp\):not\(\.cap-skill\)/);
  assert.match(app, /\.agent-tasks-chip\.tone-completed\s*\{[^}]*var\(--green-soft\)[^}]*var\(--green\)/s);
  assert.match(app, /\.btn-green\s*\{[^}]*color:\s*var\(--on-green\);/s);
  assert.match(app, /\.stop-btn\s*\{[^}]*color:\s*var\(--on-red\);/s);
  assert.match(app, /\.composer-model-popover\.dual-pane\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(app, /\.dual-em-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;/s);
  assert.doesNotMatch(app, /\.dual-em-body\s*\{[^}]*min-height:\s*260px;/s);
  assert.match(app, /\.dual-em-foot\s*\{[^}]*flex:\s*none;/s);
  assert.match(app, /@container composer \(max-width: 560px\)\s*\{[\s\S]*?\.dual-em-body\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.doesNotMatch(app, /@container composer \(max-width: 560px\)\s*\{[\s\S]*?\.dual-em-left\s*\{[^}]*max-height:\s*140px;/s);
  assert.match(app, /@container composer \(max-width: 560px\)\s*\{[\s\S]*?\.dual-em-right\s*\{[^}]*overflow:\s*visible;/s);
  assert.match(app, /\.composer-bar\s+\.stop-btn\s*\{[^}]*height:\s*30px;/s);
  assert.match(app, /\.composer-bar\s+\.more-btn\s*\{[^}]*height:\s*30px;/s);
});

test("独立样式表选择器、Toast 描边长度与任务中心弹窗样式修复生效", () => {
  const turnInput = read("src/styles/turn-input.css");
  const lucian = read("src/styles/lucian-uxui.css");
  const tasks = read("src/styles/tasks.css");
  const select = read("src/styles/select.css");
  const polish = read("src/styles/prompt-polish.css");
  const dag = read("src/styles/dag-studio.css");

  assert.doesNotMatch(turnInput, /\.turn-input-row\s+:is\(/);
  assert.match(turnInput, /\.turn-input-row:is\(\.missed,\s*\.uncertain\)\s*>\s*svg/);
  assert.match(turnInput, /\.more-btn:hover:not\(:disabled\)/);
  assert.match(lucian, /\.u435-ic\s+path\s*\{[^}]*stroke-dasharray:\s*28;/s);
  assert.match(lucian, /html\[data-theme="dark"\]\s+\.u433-sw\[aria-checked="true"\]::after/);

  assert.doesNotMatch(tasks, /\.task-dialog\s*>\s*div\b/);
  assert.doesNotMatch(tasks, /color-scheme:\s*light dark/);
  assert.match(tasks, /\.task-dialog\s*>\s*\.task-dialog-body/);
  assert.match(tasks, /\.task-queue-save\s*\{[^}]*color:\s*var\(--on-accent\);/s);
  assert.match(tasks, /\.task-session-notify\.muted\s*\{[^}]*background:\s*var\(--amber-soft\);/s);
  assert.match(select, /\.crea-select-menu\s*\{[^}]*height:\s*auto;/s);

  assert.match(polish, /html\[data-theme="dark"\]\s+\.composer-box\.is-polishing/);
  assert.match(polish, /\.polish-btn\[data-mode="same"\]:hover:not\(:disabled\)\s*\{[^}]*color:\s*#11573b;/s);
  assert.match(polish, /html\[data-theme="dark"\]\s+\.polish-btn\[data-mode="same"\]:hover:not\(:disabled\)\s*\{[^}]*color:\s*#6be4b5;/s);
  assert.match(polish, /\.polish-btn\[data-mode="error"\]:hover:not\(:disabled\)\s*\{[^}]*color:\s*#7c4806;/s);
  assert.match(polish, /html\[data-theme="dark"\]\s+\.polish-btn\[data-mode="error"\]:hover:not\(:disabled\)\s*\{[^}]*color:\s*#f7ca7c;/s);
  assert.match(dag, /#dag-run-arrow-idle\s+path/);
  assert.match(dag, /\.dag-connect-badge\.is-invalid\s*\{[^}]*color:\s*var\(--on-red\);/s);
  assert.doesNotMatch(dag, /color-mix\(in srgb,\s*var\(--text-primary\)/);
});

test("TSX 组件类名拼写、主题变量与运行箭头修复生效", () => {
  const agentTasks = read("src/components/chat/AgentTasks.tsx");
  const chatStage = read("src/components/ChatStage.tsx");
  const taskCenter = read("src/components/TaskCenter.tsx");
  const dagOverlay = read("src/components/studio/DagStudioOverlay.tsx");
  const rightPanel = read("src/components/RightPanel.tsx");

  assert.doesNotMatch(agentTasks, /agent-task-chip\b/);
  assert.doesNotMatch(chatStage, /--warning/);
  assert.match(taskCenter, /className="task-dialog-body"/);
  assert.match(dagOverlay, /id="dag-run-arrow-idle"/);
  assert.match(rightPanel, /aria-label="拒绝并终止"/);
});
