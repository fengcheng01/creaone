import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const graph = read("../src/components/studio/GraphCanvas.tsx");
const orchestrator = read("../src/components/studio/OrchestratorStudio.tsx");
const rightPanel = read("../src/components/RightPanel.tsx");
const titleBar = read("../src/components/TitleBar.tsx");
const chat = read("../src/components/ChatStage.tsx");
const taskCenter = read("../src/components/TaskCenter.tsx");
const dagStudio = read("../src/components/studio/DagStudioOverlay.tsx");
const workbench = read("../src/stores/workbench.tsx");
const modelsSecurity = read("../src/components/settings/ModelsSecurityTab.tsx");
const aboutUpdate = read("../src/components/settings/AboutUpdateTab.tsx");
const appCss = read("../src/styles/app.css");
const tasksCss = read("../src/styles/tasks.css");

test("编排画布按实际内容适配，低缩放切换概览并保留键盘节点操作", () => {
  assert.match(graph, /fitWorkflowViewport\(boxes/);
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
  assert.match(chat, /!needsModel && !hasComposerContent && !selectedSkill/);
  assert.match(appCss, /\.welcome-model-setup\s*\{/);
});

test("任务中心通知设置默认折叠，避免占用任务列表和筛选区域", () => {
  assert.match(taskCenter, /<details className="task-notification-disclosure">/);
  assert.match(taskCenter, /审批提醒\{notify \? "开" : "关"\}/);
  assert.doesNotMatch(taskCenter, /<details className="task-notification-disclosure" open/);
  assert.match(tasksCss, /\.task-notification-disclosure > summary/);
  assert.match(tasksCss, /\.task-notification-disclosure\[open\]/);
});

test("自由流程待确认通知会带入会话并定位到对应运行和节点", () => {
  assert.match(taskCenter, /if \(target\.dagRunId\) \{\s*openDagStudio\(\{ runId: target\.dagRunId, nodeId: target\.dagNodeId \}\);/);
  assert.match(taskCenter, /setTarget\(\{\s*\.\.\.desired,\s*navigationRequestId: requestId,?\s*\}\);/);
  assert.match(taskCenter, /dagRunId: firstTarget\?\.dagRunId,\s*dagNodeId: firstTarget\?\.dagNodeId,/);
  assert.match(workbench, /const \[dagStudioTarget, setDagStudioTarget\]/);
  assert.match(orchestrator, /initialRunId=\{dagStudioTarget\?\.runId\}/);
  assert.match(orchestrator, /initialNodeId=\{dagStudioTarget\?\.nodeId\}/);
  assert.match(dagStudio, /useState<string \| undefined>\(initialRunId\)/);
  assert.match(dagStudio, /setTab\("run"\)/);
});

test("权限规则保留按需展开，MCP 团队配置包与无签名放行指引不再展示", () => {
  const mcp = read("../src/components/settings/McpServersTab.tsx");
  assert.match(modelsSecurity, /<details className="security-guardrail-details">/);
  assert.match(modelsSecurity, /强制拒绝 \{HARD_DENY_GUARDRAILS\.length\} 条/);
  assert.doesNotMatch(modelsSecurity, /<details className="security-guardrail-details" open/);
  assert.match(appCss, /\.security-guardrail-details > summary/);
  assert.doesNotMatch(aboutUpdate, /about-install-details|首次安装无签名放行指引|Run anyway|Open Anyway/);
  assert.match(aboutUpdate, /UpdateInstallConfirmDialog/);
  assert.doesNotMatch(mcp, /team-bundle-card|团队配置包|syncTeamBundle|refreshTeamBundleConfig/);
  assert.match(mcp, /<IdeaMcpCard/);
  assert.match(mcp, /testMcpServer/);
  assert.doesNotMatch(appCss, /\.about-install-details|\.team-bundle-card/);
});

test("运行视图用单次流转信号替换无限虚线，并尊重减少动态效果", () => {
  assert.match(graph, /export const WORKFLOW_FLOW_MOTION_MS = 450;/);
  assert.match(graph, /getPointAtLength\(headAt\)/);
  assert.match(graph, /requestAnimationFrame\(tick\)/);
  assert.match(graph, /const prefersReducedMotion = useReducedMotion\(\)/);
  assert.match(graph, /prefersReducedMotion[\s\S]*selectNewWorkflowFlowTokens/);
  assert.match(graph, /if \(isDesign \|\| !runId \|\| prefersReducedMotion\)[\s\S]*setFlowMotions/);
  assert.match(graph, /selectNewWorkflowFlowTokens\(previousFlowTokensRef\.current, currentFlowTokens\)/);

  const runtimeActive = appCss.match(
    /\.studio-canvas-viewport\.is-runtime \.studio-edge-path\.runtime-active \{[\s\S]*?\}/
  )?.[0] ?? "";
  assert.match(runtimeActive, /animation: none;/);
  assert.match(runtimeActive, /stroke: var\(--accent\)/);
  const runtimeWaiting = appCss.match(
    /\.studio-canvas-viewport\.is-runtime \.studio-edge-path\.runtime-waiting \{[\s\S]*?\}/
  )?.[0] ?? "";
  assert.match(runtimeWaiting, /animation: none;/);
  assert.match(runtimeWaiting, /stroke: var\(--amber\)/);
  assert.match(graph, /isWaitingFlow \? "waiting" : ""/);
  assert.match(appCss, /\.studio-edge-label-bg\.waiting[\s\S]*?fill: var\(--amber-soft\)/);
  assert.match(appCss, /\.studio-edge-label-text\.waiting[\s\S]*?fill: var\(--amber\)/);
  assert.match(graph, /studio-arrow-waiting/);
  const drawer = read("../src/components/studio/NodeInspectorDrawer.tsx");
  assert.match(drawer, /if \(selected\?\.kind === "edge"\) return null;/);
  assert.match(drawer, /describeWorkflowEdgeActivityBadge\(selectedEdge, selectedEdgeState \?\? "idle"\)/);
  assert.match(drawer, /describeWorkflowEdgeRuntime\(selectedEdge, selectedEdgeState\)/);
  assert.match(drawer, /className=\{`node-reason studio-edge-runtime-card \$\{selectedEdgeStatus\.tone\}`\}/);
  assert.match(graph, /role=\{mode === "runtime" \? "button" : undefined\}/);
  assert.match(graph, /tabIndex=\{mode === "runtime" \? 0 : -1\}/);
  assert.match(graph, /aria-label=\{runtimeDescription[\s\S]*?按 Enter 或空格查看详情/);
  assert.match(graph, /event\.key !== "Enter" && event\.key !== " "/);
  assert.match(graph, /if \(queued\) return "○ 已排队"/);
  assert.match(graph, /nodeMergeReadiness,\s*Boolean\(visual\?\.queued\)/);
  assert.match(orchestrator, /visual\.queued\s*\? "已排队"/);
  assert.match(appCss, /\.studio-edge-hit:focus-visible[\s\S]*?stroke: var\(--accent-soft\)/);
  assert.match(appCss, /\.studio-canvas-viewport\.is-runtime \.studio-edge-path\.runtime-done[\s\S]*?stroke: var\(--text-muted\)/);
  assert.match(appCss, /\.studio-canvas-viewport\.is-runtime \.studio-edge-path\.runtime-idle[\s\S]*?stroke-dasharray: 5 5/);
});

test("运行节点只保留任务名、Agent 与状态，设计态信息继续使用原节点结构", () => {
  assert.match(graph, /className="studio-node-runtime-row"/);
  assert.match(graph, /className="studio-node-agent"/);
  assert.match(graph, /\{runtimeStatusText\}/);
  assert.match(graph, /\{isDesign \? \([\s\S]*?studio-node-engine-row[\s\S]*?studio-node-meta-row[\s\S]*?studio-node-subtitle/);
  assert.doesNotMatch(
    graph.match(/className="studio-node-runtime-row"[\s\S]*?<\/div>\s*\)/u)?.[0] ?? "",
    /durationText|subtitle|liveStepCount/u
  );
});

test("右侧编排缩略图复用待审批投影，不把等审批显示成运行中", () => {
  assert.match(rightPanel, /sessionWorkflows,\s*pendingApprovals,/);
  assert.match(
    rightPanel,
    /projectWorkflowRunVisuals\(latestWorkflowRun, miniDisplayGraph, \{ pendingApprovals \}\)/
  );
  assert.match(rightPanel, /const isWaitingApproval = Boolean\(vis\?\.waitingApproval\);/);
  assert.match(rightPanel, /isWaitingApproval\s*\?\s*"⏳ 审批"/);
  assert.match(rightPanel, /mini-node \$\{isWaitingApproval \? "waiting" : st\}/);
  assert.match(rightPanel, /studio-runtime-chip \$\{isWaitingApproval \? "waiting" : st\}/);
  assert.match(rightPanel, /resolveWorkflowApprovalAttention\(\s*latestWorkflowRun,\s*pendingApprovals\.length/);
  assert.match(rightPanel, /workflowApprovalAttention\.active[\s\S]*?workflowApprovalAttention\.label/);
  assert.match(titleBar, /pendingApprovals,/);
  assert.match(titleBar, /resolveWorkflowApprovalAttention\(\s*latestWorkflow,\s*pendingApprovals\.length/);
  assert.match(titleBar, /workflowApprovalAttention\.active \? "orchestration" : null/);
});
