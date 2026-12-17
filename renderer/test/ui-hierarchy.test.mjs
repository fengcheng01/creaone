import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const graph = read("../src/components/studio/GraphCanvas.tsx");
const chat = read("../src/components/ChatStage.tsx");
const taskCenter = read("../src/components/TaskCenter.tsx");
const modelsSecurity = read("../src/components/settings/ModelsSecurityTab.tsx");
const aboutUpdate = read("../src/components/settings/AboutUpdateTab.tsx");
const appCss = read("../src/styles/app.css");
const tasksCss = read("../src/styles/tasks.css");

test("编排画布保留可读缩放下限，低缩放切换概览并保留键盘节点操作", () => {
  assert.match(graph, /const FIT_MIN_ZOOM = 0\.72;/);
  assert.match(graph, /const OVERVIEW_ZOOM_THRESHOLD = 0\.8;/);
  assert.match(graph, /\$\{isOverview \? "is-overview" : ""\}/);
  assert.match(graph, /role=\{showInlineGateActions \? "group" : "button"\}[\s\S]*tabIndex=\{0\}[\s\S]*onKeyDown=/);
  assert.match(graph, /KEYBOARD_NODE_STEP/);
  assert.match(graph, /studio-overview-badge/);
  assert.match(appCss, /\.studio-canvas-viewport\.is-overview \.studio-edge-group:not\(\.selected\) \.studio-edge-label-text/);
  assert.match(appCss, /\.studio-node-card:focus-visible/);
  assert.match(appCss, /\.studio-overview-badge/);
});

test("未配置模型时首页直接引导连接模型，并暂不显示不可执行的任务示例", () => {
  assert.match(chat, /className="welcome-model-setup"/);
  assert.match(chat, /先连接一个模型/);
  assert.match(chat, /添加模型供应商并选择可用模型后即可开始对话。/);
  assert.doesNotMatch(
    chat,
    /className="welcome-model-setup"[\s\S]*?添加模型供应商，或同步本机 Magpie 路由模型后即可开始对话。/
  );
  assert.match(chat, /openSettings\("models"\)/);
  assert.match(chat, /!needsModel && !inputText\.trim\(\) && !selectedSkill/);
  assert.match(appCss, /\.welcome-model-setup\s*\{/);
});

test("任务中心通知设置默认折叠，避免占用任务列表和筛选区域", () => {
  assert.match(taskCenter, /<details className="task-notification-disclosure">/);
  assert.match(taskCenter, /审批提醒\{notify \? "开" : "关"\}/);
  assert.doesNotMatch(taskCenter, /<details className="task-notification-disclosure" open/);
  assert.match(tasksCss, /\.task-notification-disclosure > summary/);
  assert.match(tasksCss, /\.task-notification-disclosure\[open\]/);
});

test("权限规则和首次安装放行指引收进按需展开区域", () => {
  assert.match(modelsSecurity, /<details className="security-guardrail-details">/);
  assert.match(modelsSecurity, /强制拒绝 \{HARD_DENY_GUARDRAILS\.length\} 条/);
  assert.match(aboutUpdate, /<details className="ext-card about-install-details">/);
  assert.doesNotMatch(modelsSecurity, /<details className="security-guardrail-details" open/);
  assert.doesNotMatch(aboutUpdate, /<details className="ext-card about-install-details" open/);
  assert.match(appCss, /\.security-guardrail-details > summary/);
  assert.match(appCss, /\.about-install-details > summary/);
});
