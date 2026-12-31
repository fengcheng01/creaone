/**
 * CreaOne 可视化编排指挥台与运行态实时投影纯逻辑单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  STANDARD_NODE_POSITIONS,
  autoLayoutStandardGraph,
  buildDefaultStandardGraphElements,
  buildUnifiedGraphElements,
  buildGraphEdgePath,
  collectWorkflowFlowTokens,
  computeCenteredViewportPosition,
  computeTraceTimelineMetrics,
  computeWorkflowMergeReadiness,
  computeWorkflowNodeTiming,
  computeWorktreePodBounds,
  createDraftGraphEdge,
  createDraftGraphNode,
  createFallbackWorkflowGraphsState,
  describeWorkflowEdgeActivityBadge,
  describeWorkflowEdgeRuntime,
  describeRuntimeActivityBadge,
  extractLiveNodeActivity,
  formatLiveElapsed,
  findExecutionNodeId,
  DISPLAY_ONLY_GRAPH_EDITABLE,
  isExecutionNode,
  projectWorkflowRunVisuals,
  resolveNodePermissionMeta,
  resolveStudioEngineColor,
  sanitizeNodeSubtitle,
  selectNewWorkflowFlowTokens,
  shouldApplyCanvasFocusSignal,
  validateWorkflowGraphDraft
} from "../src/utils/workflowGraph.ts";
import {
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE,
  shouldRefreshCheckpointsOnWorkflowUpdate
} from "../src/utils/orchestration.ts";

function createSampleRun(overrides = {}) {
  return {
    id: "wf-graph-1",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    turnId: "turn-wf-1",
    mode: "full",
    prompt: "实现可视化编排指挥台",
    status: "planning",
    currentPhase: "planning",
    round: 1,
    maxRounds: 3,
    profileSnapshot: DEFAULT_ORCHESTRATION_PROFILE,
    specMd: "",
    tasksMd: "",
    reviews: [],
    stages: [],
    finalReportMd: "",
    haltReason: null,
    checkpointIds: [],
    errorMessage: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    ...overrides
  };
}

test("标准 7 节点、统一实现 6 节点与 2 套离线兜底图集符合规格", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements(DEFAULT_ORCHESTRATION_PROFILE);
  assert.equal(nodes.length, 7);
  assert.equal(edges.length, 10);
  assert.deepEqual(
    edges.map((e) => e.id),
    ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10"]
  );

  for (const id of ["n-plan", "n-gate", "n-fe", "n-be", "n-merge", "n-review", "n-done"]) {
    const pos = STANDARD_NODE_POSITIONS[id];
    const found = nodes.find((n) => n.id === id);
    assert.ok(found, `应包含标准节点 ${id}`);
    assert.equal(found.x, pos.x);
    assert.equal(found.y, pos.y);
  }

  const loopEdge = edges.find((e) => e.id === "e8");
  assert.ok(loopEdge);
  assert.equal(loopEdge.kind, "loop");
  assert.equal(loopEdge.from, "n-review");
  assert.equal(loopEdge.to, "n-fe");

  const gateLoopEdge = edges.find((e) => e.id === "e9");
  assert.ok(gateLoopEdge);
  assert.equal(gateLoopEdge.kind, "loop");
  assert.equal(gateLoopEdge.from, "n-gate");
  assert.equal(gateLoopEdge.to, "n-plan");

  const backendLoopEdge = edges.find((e) => e.id === "e10");
  assert.ok(backendLoopEdge);
  assert.equal(backendLoopEdge.kind, "loop");
  assert.equal(backendLoopEdge.from, "n-review");
  assert.equal(backendLoopEdge.to, "n-be");

  const fallbackState = createFallbackWorkflowGraphsState(
    DEFAULT_ORCHESTRATION_PRESETS,
    DEFAULT_ORCHESTRATION_PROFILE
  );
  assert.equal(fallbackState.activeGraphId, "unified-implementation");
  assert.equal(fallbackState.graphs.length, 2);
  const unified = fallbackState.graphs.find(graph => graph.id === "unified-implementation");
  assert.equal(unified.nodes.length, 6);
  assert.equal(unified.edges.length, 7);
  assert.equal(unified.execution?.implementationMode, "unified");
  assert.deepEqual(unified.nodes.filter(node => node.permission === "worktree_write").map(node => node.id), ["n-unified"]);
  assert.equal(fallbackState.graphs.filter(graph => graph.id !== "unified-implementation")
    .every((g) => g.builtin && g.nodes.length === 7 && g.edges.length === 10), true);
  const built = buildUnifiedGraphElements(DEFAULT_ORCHESTRATION_PROFILE);
  assert.deepEqual(built.nodes.map(node => node.title).slice(0, 3), ["需求分析", "确认需求与验收条件", "统一实现"]);
});

test("SVG 贝塞尔连线与底部 loop-to 回跳弧线几何计算准确", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const plan = nodes.find((n) => n.id === "n-plan");
  const gate = nodes.find((n) => n.id === "n-gate");
  const review = nodes.find((n) => n.id === "n-review");
  const fe = nodes.find((n) => n.id === "n-fe");
  assert.ok(plan && gate && review && fe);

  const normalEdge = edges.find((e) => e.id === "e1");
  const loopEdge = edges.find((e) => e.id === "e8");
  assert.ok(normalEdge && loopEdge);

  const normalPath = buildGraphEdgePath(normalEdge, plan, gate);
  const expectedX1 = plan.x + GRAPH_NODE_WIDTH;
  const expectedY1 = plan.y + GRAPH_NODE_HEIGHT / 2;
  assert.ok(normalPath.d.startsWith(`M ${expectedX1} ${expectedY1} C `));
  assert.ok(normalPath.d.endsWith(`${gate.x} ${gate.y + GRAPH_NODE_HEIGHT / 2}`));

  const loopPath = buildGraphEdgePath(loopEdge, review, fe);
  const bottomY1 = review.y + GRAPH_NODE_HEIGHT;
  const bottomY2 = fe.y + GRAPH_NODE_HEIGHT;
  const expectedControlY = Math.max(bottomY1, bottomY2) + 135;
  assert.ok(loopPath.d.includes(`C ${review.x + GRAPH_NODE_WIDTH * 0.5} ${expectedControlY}`));
  assert.equal(loopPath.labelPos.y, expectedControlY - 22);
});

test("Git Worktree 并行隔离舱动态包围盒随节点坐标实时伸缩", () => {
  const { nodes } = buildDefaultStandardGraphElements();
  const pod = computeWorktreePodBounds(nodes);
  assert.ok(pod);
  assert.deepEqual(pod.nodeIds, ["n-fe", "n-be"]);
  assert.equal(pod.left, 678 - 22);
  assert.equal(pod.top, 84 - 28);
  assert.equal(pod.width, GRAPH_NODE_WIDTH + 44);
  assert.equal(pod.height, 290 + GRAPH_NODE_HEIGHT + 20 - (84 - 28));

  // 向右下方拖动 n-be 后包围盒应自动扩大
  const movedNodes = nodes.map((n) => (n.id === "n-be" ? { ...n, x: 800, y: 400 } : n));
  const expandedPod = computeWorktreePodBounds(movedNodes);
  assert.ok(expandedPod);
  assert.equal(expandedPod.width, 800 + GRAPH_NODE_WIDTH + 22 - (678 - 22));
  assert.equal(expandedPod.height, 400 + GRAPH_NODE_HEIGHT + 20 - (84 - 28));

  // 移除所有 worktree_write 节点后返回 null
  const noWtNodes = nodes.map((n) => ({
    ...n,
    worktreeGroup: false,
    permission: "read_only"
  }));
  assert.equal(computeWorktreePodBounds(noWtNodes), null);
});

test("适配视图让节点和回跳连线在窄窗与左右侧栏组合下留有边距", async () => {
  const { fitWorkflowViewport } = await import("../src/utils/workflowGraph.ts");
  const boxes = [
    { x: -60, y: 20, width: 242, height: 112 },
    { x: 1380, y: 300, width: 242, height: 112 },
    { x: 15, y: 135, width: 1510, height: 405 }
  ];
  for (const width of [1440, 1072, 840, 634, 354, 260]) {
    for (const height of [620, 235, 146]) {
      const fit = fitWorkflowViewport(boxes, { width, height });
      assert.ok(fit.zoom > 0 && fit.zoom <= 1.05);
      for (const box of boxes) {
        assert.ok(fit.x + box.x * fit.zoom >= 33);
        assert.ok(fit.y + box.y * fit.zoom >= 29);
        assert.ok(fit.x + (box.x + box.width) * fit.zoom <= width - 17);
        assert.ok(fit.y + (box.y + box.height) * fit.zoom <= height - 61);
      }
    }
  }
});

test("运行态状态投影：门禁挂起、Worktree 并行亮绿、回跳流光、三泳道与监控排序", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };

  // 1. 规划门禁等待态
  const awaitingRun = createSampleRun({
    status: "awaiting_approval",
    specMd: "# 架构规格书",
    stages: [
      {
        id: "st-plan",
        phase: "planning",
        role: "planner",
        round: 0,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-plan",
        status: "completed",
        summary: "已产出 01-spec.md",
        startedAt: "2026-12-07T10:00:00.000Z",
        finishedAt: "2026-12-07T10:00:02.000Z"
      }
    ]
  });
  const awaitingProj = projectWorkflowRunVisuals(awaitingRun, graph);
  assert.equal(awaitingProj.nodeVisuals["n-plan"].status, "done");
  assert.equal(awaitingProj.nodeVisuals["n-gate"].status, "waiting");
  const rejected = projectWorkflowRunVisuals({ ...awaitingRun, status: "halted", haltReason: "user_rejected" }, graph);
  assert.equal(rejected.nodeVisuals["n-gate"].status, "rejected");
  assert.equal(rejected.nodeVisuals["n-done"].status, "cancelled");
  assert.equal(rejected.nodeVisuals["n-fe"].status, "idle");
  assert.equal(awaitingProj.edgeStates["e1"], "waiting");
  assert.equal(awaitingProj.worktreePodActive, false);
  assert.equal(awaitingProj.sortedMonitorNodes[0].node.id, "n-gate");

  // 2. 并行实施 + 审测回跳与三泳道/Diff 聚合
  const loopingRun = createSampleRun({
    status: "fixing",
    round: 2,
    activeEdgeIds: ["e8"],
    loopTriggered: true,
    checkpointIds: ["chk-8a2f1234"],
    stages: [
      {
        id: "st-fe-1",
        phase: "implementing",
        role: "frontend",
        round: 1,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-fe",
        status: "completed",
        summary: "初次实现",
        files: [
          {
            filePath: "renderer/src/components/studio/GraphCanvas.tsx",
            additions: 120,
            deletions: 0,
            diffText: "+ export const GraphCanvas = () => null;"
          }
        ]
      },
      {
        id: "st-fe-2",
        phase: "fixing",
        role: "frontend",
        round: 2,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-fe",
        status: "running",
        summary: "定向修复 ISS-001",
        output: "正在清理跨会话选中状态…",
        traces: [
          {
            id: "tr-1",
            lane: "input",
            title: "挂载 Worktree",
            status: "ok",
            startedAt: "2026-12-07T10:01:00.000Z",
            durationMs: 50
          },
          {
            id: "tr-2",
            lane: "model",
            title: "定位缺陷代码",
            status: "ok",
            startedAt: "2026-12-07T10:01:00.100Z",
            durationMs: 400
          },
          {
            id: "tr-3",
            lane: "tool",
            title: "运行前端单测",
            status: "running",
            startedAt: "2026-12-07T10:01:00.500Z",
            durationMs: 250
          }
        ]
      },
      {
        id: "st-be-1",
        phase: "implementing",
        role: "backend",
        round: 1,
        harnessId: "codex",
        modelId: "gpt-5.3-codex",
        nodeId: "n-be",
        status: "completed",
        summary: "后端接口已完成",
        files: [
          {
            filePath: "src/shared/workflow-graph.ts",
            additions: 88,
            deletions: 0
          }
        ]
      }
    ],
    reviews: [
      {
        round: 1,
        passed: false,
        summary: "发现前端选中状态残影",
        issues: [
          {
            id: "ISS-001",
            severity: "major",
            owner: "frontend",
            summary: "切换会话未清理选区"
          }
        ],
        finishedAt: "2026-12-07T10:00:50.000Z"
      }
    ]
  });

  const loopProj = projectWorkflowRunVisuals(loopingRun, graph);
  assert.equal(loopProj.nodeVisuals["n-fe"].status, "running");
  assert.equal(loopProj.nodeVisuals["n-fe"].traces.length, 3);
  assert.equal(loopProj.nodeVisuals["n-fe"].output, "正在清理跨会话选中状态…");
  assert.equal(loopProj.nodeVisuals["n-be"].status, "done");
  assert.equal(loopProj.nodeVisuals["n-review"].status, "failed");
  assert.equal(loopProj.nodeVisuals["n-merge"].status, "done");
  assert.equal(loopProj.nodeVisuals["n-merge"].files.length, 2);
  assert.equal(loopProj.edgeStates["e8"], "loop-active");
  assert.equal(loopProj.edgeStates["e9"], "idle");
  assert.equal(loopProj.edgeStates["e10"], "idle");
  assert.equal(loopProj.worktreePodActive, true);
  assert.equal(loopProj.sortedMonitorNodes[0].node.id, "n-fe");
  assert.equal(loopProj.sortedMonitorNodes[1].node.id, "n-review");
});

test("运行态状态投影：门禁 revise 回跳仅点亮 e9，不误点亮 e8/e10", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };

  const gateReviseRun = createSampleRun({
    status: "planning",
    currentPhase: "planning",
    round: 1,
    activeEdgeIds: ["e9"],
    loopTriggered: true,
    stages: [
      {
        id: "st-plan-revise",
        phase: "planning",
        role: "planner",
        round: 1,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-plan",
        status: "running",
        summary: "按门禁反馈修订规格"
      }
    ]
  });

  const proj = projectWorkflowRunVisuals(gateReviseRun, graph);
  assert.equal(proj.edgeStates["e9"], "loop-active");
  assert.equal(proj.edgeStates["e8"], "idle");
  assert.equal(proj.edgeStates["e10"], "idle");
});

test("运行态状态投影：自定义图 activeEdgeIds 为空且 fixingTargets 不可解析时不误点亮任何 loop 边", () => {
  const customGraph = {
    nodes: [
      {
        id: "n-custom-plan",
        type: "role",
        role: "planner",
        title: "自定义规划",
        icon: "🧭",
        x: 56,
        y: 184,
        harnessId: "antigravity",
        permission: "read_only"
      },
      {
        id: "n-custom-gate",
        type: "gate",
        role: "gate",
        title: "自定义门禁",
        icon: "🛡️",
        x: 356,
        y: 184,
        harnessId: "creaone-native",
        permission: "approval"
      },
      {
        id: "n-custom-worker",
        type: "role",
        role: "custom-worker",
        title: "自定义执行节点",
        icon: "🤖",
        x: 678,
        y: 184,
        harnessId: "codex",
        permission: "worktree_write"
      },
      {
        id: "n-custom-review",
        type: "role",
        role: "reviewer",
        title: "自定义审测",
        icon: "🔍",
        x: 992,
        y: 184,
        harnessId: "claude-code",
        permission: "read_only"
      }
    ],
    edges: [
      { id: "ce1", from: "n-custom-plan", to: "n-custom-gate", kind: "normal", label: "提交规划" },
      { id: "ce2", from: "n-custom-gate", to: "n-custom-worker", kind: "normal", label: "放行执行" },
      { id: "ce3", from: "n-custom-worker", to: "n-custom-review", kind: "normal", label: "提请审测" },
      { id: "cloop-gate", from: "n-custom-gate", to: "n-custom-plan", kind: "loop", label: "门禁回跳" },
      { id: "cloop-review", from: "n-custom-review", to: "n-custom-worker", kind: "loop", label: "审测回跳" }
    ]
  };

  // activeEdgeIds 为空，且 fixing 阶段目标无法解析（无 nodeId 且非 frontend/backend），fixingTargets 为空
  const unresolvedFixingRun = createSampleRun({
    status: "fixing",
    currentPhase: "fixing",
    round: 2,
    activeEdgeIds: [],
    loopTriggered: true,
    stages: [
      {
        id: "st-custom-fix",
        phase: "fixing",
        role: "custom-worker",
        round: 2,
        harnessId: "codex",
        status: "running",
        summary: "未知目标返工中"
      }
    ]
  });

  const unresolvedProj = projectWorkflowRunVisuals(unresolvedFixingRun, customGraph);
  assert.equal(unresolvedProj.edgeStates["cloop-gate"], "idle");
  assert.equal(unresolvedProj.edgeStates["cloop-review"], "idle");

  // 对照验证：当 fixing 目标可解析时，兜底分支仅点亮命中的 loop 边
  const resolvedFixingRun = createSampleRun({
    status: "fixing",
    currentPhase: "fixing",
    round: 2,
    activeEdgeIds: [],
    loopTriggered: true,
    stages: [
      {
        id: "st-custom-fix-resolved",
        phase: "fixing",
        role: "custom-worker",
        nodeId: "n-custom-worker",
        round: 2,
        harnessId: "codex",
        status: "running",
        summary: "定向返工中"
      }
    ]
  });

  const resolvedProj = projectWorkflowRunVisuals(resolvedFixingRun, customGraph);
  assert.equal(resolvedProj.edgeStates["cloop-review"], "loop-active");
  assert.equal(resolvedProj.edgeStates["cloop-gate"], "idle");
});

test("三泳道甘特轴时间比例计算稳定且不溢出 100%", () => {
  const metrics = computeTraceTimelineMetrics([
    {
      id: "t1",
      lane: "input",
      title: "注入边界",
      status: "ok",
      startedAt: "2026-12-07T10:00:00.000Z",
      durationMs: 100
    },
    {
      id: "t2",
      lane: "model",
      title: "推理规划",
      status: "ok",
      startedAt: "2026-12-07T10:00:00.100Z",
      durationMs: 500
    },
    {
      id: "t3",
      lane: "tool",
      title: "执行校验",
      status: "ok",
      startedAt: "2026-12-07T10:00:00.600Z",
      durationMs: 400
    }
  ]);

  assert.equal(metrics.totalDurationMs, 1000);
  assert.equal(metrics.byLane.input[0].leftPct, 0);
  assert.equal(metrics.byLane.input[0].widthPct, 10);
  assert.equal(metrics.byLane.model[0].leftPct, 10);
  assert.equal(metrics.byLane.model[0].widthPct, 50);
  assert.equal(metrics.byLane.tool[0].leftPct, 60);
  assert.equal(metrics.byLane.tool[0].widthPct, 40);
});

test("图结构合法性校验、自动排布与异构引擎色谱解析", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  assert.equal(validateWorkflowGraphDraft(nodes, edges).valid, true);

  // 无 role 节点应拦截
  const gateOnly = nodes.map((n) => ({ ...n, type: "gate" }));
  assert.equal(validateWorkflowGraphDraft(gateOnly, []).valid, false);

  // 自环连线应拦截
  const selfLoopEdge = { id: "e-self", from: "n-plan", to: "n-plan", kind: "normal", label: "自环" };
  assert.equal(validateWorkflowGraphDraft(nodes, [...edges, selfLoopEdge]).valid, false);

  // 无效 loop-to 目标节点应拦截
  const badOnFailNodes = nodes.map((n) =>
    n.id === "n-review" ? { ...n, onFail: "loop-to:not-exists" } : n
  );
  assert.equal(validateWorkflowGraphDraft(badOnFailNodes, edges).valid, false);

  // 自动排布应将标准节点恢复标准坐标，并将自定义节点排到下方安全区
  const customNode = createDraftGraphNode("role", nodes);
  const scrambled = [
    ...nodes.map((n) => ({ ...n, x: 999, y: 999 })),
    { ...customNode, x: 10, y: 10 }
  ];
  const layouted = autoLayoutStandardGraph(scrambled);
  assert.equal(layouted.find((n) => n.id === "n-plan")?.x, 56);
  assert.equal(layouted.find((n) => n.id === customNode.id)?.y, 470);

  // 连线草稿与引擎色谱/权限解析
  const newEdge = createDraftGraphEdge("n-plan", "n-fe", edges, "normal");
  assert.ok(newEdge.id.startsWith("e-"));
  assert.equal(resolveStudioEngineColor("codex").color, "var(--green)");
  assert.equal(resolveStudioEngineColor("qoder").color, "var(--studio-blue)");
  assert.equal(resolveStudioEngineColor("acp-custom-agent").shortLabel, "Custom Agent");
  assert.equal(resolveNodePermissionMeta("worktree_write").shortLabel, "Worktree");
});

test("GraphCanvas 聚焦信号去重与节点居中坐标计算：相同 seq 不触发二次回跳", () => {
  assert.equal(shouldApplyCanvasFocusSignal(null, 0), false);
  assert.equal(shouldApplyCanvasFocusSignal({ nodeId: "", seq: 1 }, 0), false);
  assert.equal(shouldApplyCanvasFocusSignal({ nodeId: "n-fe", seq: 0 }, 0), false);
  assert.equal(shouldApplyCanvasFocusSignal({ nodeId: "n-fe", seq: 1 }, 0), true);
  // 相同 seq（例如 SSE 刷新 nodes 引用但未发出新聚焦指令）严禁再次平移
  assert.equal(shouldApplyCanvasFocusSignal({ nodeId: "n-fe", seq: 1 }, 1), false);
  // 递增的新 seq 允许再次定位
  assert.equal(shouldApplyCanvasFocusSignal({ nodeId: "n-review", seq: 2 }, 1), true);

  const pos = computeCenteredViewportPosition({ x: 678, y: 84 }, { width: 1200, height: 800 }, 1);
  assert.equal(pos.x, 600 - (678 + GRAPH_NODE_WIDTH / 2));
  assert.equal(pos.y, 400 - (84 + GRAPH_NODE_HEIGHT / 2));
});

test("onWorkflowUpdated Checkpoint 刷新节流：仅在列表变化或首次进入终态时触发请求", () => {
  // 1. 首次收到 planning 且无 checkpoint -> 不发请求
  const step1 = shouldRefreshCheckpointsOnWorkflowUpdate(undefined, {
    checkpointIds: [],
    status: "planning"
  });
  assert.equal(step1.shouldFetch, false);

  // 2. 产生第 1 个 checkpoint -> 触发请求
  const step2 = shouldRefreshCheckpointsOnWorkflowUpdate(step1.nextState, {
    checkpointIds: ["cp-1"],
    status: "implementing"
  });
  assert.equal(step2.shouldFetch, true);

  // 3. 流式输出期间重复推送相同 checkpointIds -> 不再重复请求
  const step3 = shouldRefreshCheckpointsOnWorkflowUpdate(step2.nextState, {
    checkpointIds: ["cp-1"],
    status: "reviewing"
  });
  assert.equal(step3.shouldFetch, false);

  // 4. 首次进入终态（即使 checkpointIds 未增减）-> 触发 1 次终态校准请求
  const step4 = shouldRefreshCheckpointsOnWorkflowUpdate(step3.nextState, {
    checkpointIds: ["cp-1"],
    status: "completed"
  });
  assert.equal(step4.shouldFetch, true);

  // 5. 重复推送相同终态 -> 不再触发
  const step5 = shouldRefreshCheckpointsOnWorkflowUpdate(step4.nextState, {
    checkpointIds: ["cp-1"],
    status: "completed"
  });
  assert.equal(step5.shouldFetch, false);

  // 6. 另一个未产生 checkpoint 但直接 failed 的任务首次进入终态 -> 触发 1 次
  const failedFirst = shouldRefreshCheckpointsOnWorkflowUpdate(step1.nextState, {
    checkpointIds: [],
    status: "failed"
  });
  assert.equal(failedFirst.shouldFetch, true);
});

test("formatLiveElapsed 实时耗时格式化覆盖秒/分/小时与边界值", () => {
  const start = "2026-12-07T10:00:00.000Z";
  const baseMs = Date.parse(start);
  assert.equal(formatLiveElapsed(undefined, baseMs), "");
  assert.equal(formatLiveElapsed("invalid-date", baseMs), "");
  assert.equal(formatLiveElapsed(start, baseMs - 5000), "0s");
  assert.equal(formatLiveElapsed(start, baseMs + 24_000), "24s");
  assert.equal(formatLiveElapsed(start, baseMs + 72_000), "1m 12s");
  assert.equal(formatLiveElapsed(start, baseMs + 3725_000), "1h 2m 5s");
});

test("运行态实时活动提取：running/completed 工具轨迹、流式输出、挂起审批匹配与实时跑表", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };
  const startIso = "2026-12-07T10:00:00.000Z";
  const nowMs = Date.parse("2026-12-07T10:01:12.000Z");

  // 1. 纯 extractLiveNodeActivity 各优先级验证
  const completedSteps = Array.from({ length: 7 }, (_, idx) => ({
    id: `tr-done-${idx}`,
    lane: "tool",
    title: "read_file",
    status: "ok",
    payload: "读取旧文件",
    startedAt: startIso,
    durationMs: 20
  }));
  const step8Trace = {
    id: "tr-done-7",
    lane: "tool",
    title: "read_file",
    status: "ok",
    payload: "读取 workbench.tsx · 完成",
    startedAt: startIso,
    durationMs: 35
  };
  const completedAct = extractLiveNodeActivity({
    traces: [...completedSteps, step8Trace]
  });
  assert.equal(completedAct.liveStepCount, 8);
  assert.equal(completedAct.waitingApproval, false);
  assert.equal(completedAct.subtitle, "已完成第 8 步 · 读取 workbench.tsx");

  const runningReadAct = extractLiveNodeActivity({
    traces: [
      ...completedSteps,
      {
        id: "tr-read-live",
        lane: "tool",
        title: "read_file",
        status: "running",
        payload: "ChatStage.tsx",
        startedAt: startIso,
        durationMs: 0
      }
    ]
  });
  assert.equal(runningReadAct.subtitle, "📄 read_file · ChatStage.tsx");
  assert.equal(runningReadAct.liveToolName, "read_file");

  const modelAct = extractLiveNodeActivity({
    output: "分析上下文完成\n\n实现图片灯箱预览…"
  });
  assert.equal(modelAct.subtitle, "💬 正在输出：实现图片灯箱预览…");
  assert.equal(modelAct.liveStepCount, 0);

  const emptyAct = extractLiveNodeActivity({ stageSummary: "" });
  assert.equal(emptyAct.subtitle, "正在初始化上下文…");

  // 2. 并行执行时挂起审批精准归属到阻塞节点（不误标正常运行的 sibling 节点与无关 turnId 审批）
  const parallelRun = createSampleRun({
    turnId: "turn-wf-live",
    status: "implementing",
    round: 1,
    stages: [
      {
        id: "st-fe-live",
        phase: "implementing",
        role: "frontend",
        round: 1,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-fe",
        status: "running",
        summary: "",
        startedAt: startIso,
        traces: [
          {
            id: "call-fe-read",
            lane: "tool",
            title: "read_file",
            status: "running",
            payload: "ChatStage.tsx",
            startedAt: startIso,
            durationMs: 0
          }
        ]
      },
      {
        id: "st-be-live",
        phase: "implementing",
        role: "backend",
        round: 1,
        harnessId: "codex",
        modelId: "gpt-5.3-codex",
        nodeId: "n-be",
        status: "running",
        summary: "",
        startedAt: "2026-12-07T10:00:48.000Z",
        traces: [
          {
            id: "call-be-1",
            lane: "tool",
            title: "read_file",
            status: "ok",
            payload: "读取 server.ts",
            startedAt: "2026-12-07T10:00:49.000Z",
            durationMs: 40
          },
          {
            id: "call-be-shell",
            lane: "tool",
            title: "run_command",
            status: "running",
            payload: "npm test",
            startedAt: "2026-12-07T10:00:52.000Z",
            durationMs: 0
          }
        ]
      }
    ]
  });

  const proj = projectWorkflowRunVisuals(parallelRun, graph, {
    nowMs,
    pendingApprovals: [
      {
        approvalId: "appr-other-turn",
        sessionId: "sess-1",
        turnId: "turn-other-chat",
        callId: "call-other",
        toolName: "run_shell",
        riskLevel: "L3",
        commandOrPath: "rm -rf tmp",
        title: "无关对话审批",
        detail: "不应匹配到当前流水线"
      },
      {
        approvalId: "appr-be-npm",
        sessionId: "sess-1",
        turnId: "turn-wf-live",
        callId: "call-be-shell",
        toolName: "run_shell",
        riskLevel: "L3",
        commandOrPath: "npm test",
        title: "执行测试命令",
        detail: "需要批准"
      }
    ]
  });

  // 前端节点保持自身实时进度与 1m 12s 计时
  assert.equal(proj.nodeVisuals["n-fe"].status, "running");
  assert.equal(proj.nodeVisuals["n-fe"].waitingApproval, undefined);
  assert.equal(proj.nodeVisuals["n-fe"].subtitle, "📄 read_file · ChatStage.tsx");
  assert.equal(proj.nodeVisuals["n-fe"].durationText, "1m 12s");
  assert.equal(proj.nodeVisuals["n-fe"].liveStepCount, 1);

  // 后端节点被匹配为审批阻塞态并排到监控条首位
  assert.equal(proj.nodeVisuals["n-be"].status, "running");
  assert.equal(proj.nodeVisuals["n-be"].waitingApproval, true);
  assert.equal(proj.nodeVisuals["n-be"].subtitle, "⏳ 等待审批：npm test");
  assert.equal(proj.nodeVisuals["n-be"].durationText, "24s");
  assert.equal(proj.nodeVisuals["n-be"].liveStepCount, 2);
  assert.equal(proj.edgeStates["e2"], "active", "未阻塞的前端分支继续使用执行态");
  assert.equal(proj.edgeStates["e3"], "waiting", "后端分支等待审批时改为静态琥珀色");
  assert.equal(proj.edgeStates["e10"], "idle", "首次实现等待审批不应点亮尚未触发的后端返工回路");
  assert.equal(proj.edgeStates["e8"], "idle", "首次实现等待审批不应点亮尚未触发的前端返工回路");
  assert.equal(proj.edgeStates["e9"], "idle", "首次实现等待审批不应点亮门禁驳回回路");
  assert.equal(proj.sortedMonitorNodes[0].node.id, "n-be");

  const resumed = projectWorkflowRunVisuals(parallelRun, graph, { nowMs, pendingApprovals: [] });
  assert.equal(resumed.edgeStates["e3"], "active", "批准解除阻塞后恢复执行态");
});

test("运行态状态投影：返工回路真实等待审批时仅对应回路变为等待态", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };
  const fixingRun = createSampleRun({
    turnId: "turn-wf-fix",
    status: "fixing",
    round: 2,
    loopTriggered: true,
    activeEdgeIds: ["e10"],
    stages: [
      {
        id: "st-be-fix",
        phase: "fixing",
        role: "backend",
        round: 2,
        harnessId: "codex",
        modelId: "gpt-5.3-codex",
        nodeId: "n-be",
        status: "running",
        summary: "",
        startedAt: "2026-12-07T10:01:00.000Z",
        traces: [
          {
            id: "call-be-fix",
            lane: "tool",
            title: "run_command",
            status: "running",
            payload: "npm test",
            startedAt: "2026-12-07T10:01:01.000Z",
            durationMs: 0
          }
        ]
      },
      {
        id: "st-fe-fix-done",
        phase: "fixing",
        role: "frontend",
        round: 2,
        harnessId: "antigravity",
        modelId: "gemini-4-neon-high",
        nodeId: "n-fe",
        status: "completed",
        summary: "前端返工完成",
        startedAt: "2026-12-07T10:00:30.000Z",
        finishedAt: "2026-12-07T10:00:50.000Z"
      }
    ]
  });

  const projected = projectWorkflowRunVisuals(fixingRun, graph, {
    nowMs: Date.parse("2026-12-07T10:01:10.000Z"),
    pendingApprovals: [
      {
        approvalId: "appr-be-fix",
        sessionId: "sess-1",
        turnId: "turn-wf-fix",
        callId: "call-be-fix",
        toolName: "run_command",
        riskLevel: "L3",
        commandOrPath: "npm test",
        title: "执行测试命令",
        detail: "需要批准"
      }
    ]
  });

  assert.equal(projected.nodeVisuals["n-be"].waitingApproval, true);
  assert.equal(projected.edgeStates["e10"], "waiting", "实际触发且正在等待审批的后端返工回路保持阻塞提示");
  assert.equal(projected.edgeStates["e8"], "idle", "未分配给前端且未触发的返工回路不误着色");
  assert.equal(projected.edgeStates["e3"], "idle", "返工期间不重新点亮首次实现的正常入边");
});

test("运行态状态投影：活动边写入早于 Worker 启动时不提前显示执行中", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };
  const baseStage = {
    round: 1,
    harnessId: "codex",
    modelId: "gpt-5.3-codex",
    summary: ""
  };
  const queuedRun = createSampleRun({
    status: "implementing",
    activeEdgeIds: ["e2", "e3"],
    stages: [
      {
        ...baseStage,
        id: "fe-running",
        phase: "implementing",
        role: "frontend",
        nodeId: "n-fe",
        status: "running"
      },
      {
        ...baseStage,
        id: "be-queued",
        phase: "implementing",
        role: "backend",
        nodeId: "n-be",
        status: "queued"
      }
    ]
  });

  const queued = projectWorkflowRunVisuals(queuedRun, graph);
  assert.equal(queued.nodeVisuals["n-fe"].status, "running");
  assert.equal(queued.nodeVisuals["n-be"].status, "idle");
  assert.equal(queued.nodeVisuals["n-be"].queued, true, "排队阶段应保留中性的已排队提示");
  assert.equal(queued.nodeVisuals["n-fe"].queued, undefined);
  assert.match(queued.nodeVisuals["n-be"].reason, /已排队/u);
  assert.equal(queued.edgeStates["e2"], "active", "已启动的前端分支正常显示执行中");
  assert.equal(queued.edgeStates["e3"], "idle", "后端仍在排队时不因 activeEdgeIds 提前变蓝");

  const started = projectWorkflowRunVisuals(
    {
      ...queuedRun,
      stages: queuedRun.stages.map(stage =>
        stage.nodeId === "n-be" ? { ...stage, status: "running" } : stage
      )
    },
    graph
  );
  assert.equal(started.edgeStates["e3"], "active", "Worker 真正启动后才显示执行态");
  assert.equal(started.nodeVisuals["n-be"].queued, undefined, "启动后不再沿用排队提示");

  const queuedFix = projectWorkflowRunVisuals(
    createSampleRun({
      status: "fixing",
      round: 2,
      loopTriggered: true,
      activeEdgeIds: ["e10"],
      stages: [
        {
          ...baseStage,
          id: "be-fix-queued",
          phase: "fixing",
          role: "backend",
          round: 2,
          nodeId: "n-be",
          status: "queued"
        }
      ]
    }),
    graph
  );
  assert.equal(queuedFix.edgeStates["e10"], "idle", "返工阶段排队时也不提前点亮回路");

  const legacyQueuedFix = projectWorkflowRunVisuals(
    {
      ...createSampleRun({
        status: "fixing",
        round: 2,
        loopTriggered: true,
        stages: [
          {
            ...baseStage,
            id: "be-fix-legacy-queued",
            phase: "fixing",
            role: "backend",
            round: 2,
            nodeId: "n-be",
            status: "queued"
          }
        ]
      }),
      activeEdgeIds: []
    },
    graph
  );
  assert.equal(legacyQueuedFix.edgeStates["e10"], "idle", "缺少显式边 ID 时也不按排队目标点亮返工回路");
});

test("连线运行状态说明统一用于详情与无障碍名称", () => {
  assert.deepEqual(describeWorkflowEdgeRuntime({ kind: "normal" }, "active"), {
    label: "执行中",
    tone: "active",
    detail: "信号正在沿这条边流向目标节点。"
  });
  const waiting = describeWorkflowEdgeRuntime({ kind: "normal" }, "waiting");
  assert.equal(waiting.label, "等待审批");
  assert.equal(waiting.tone, "waiting");
  assert.match(waiting.detail, /目标节点正在等待人工审批/u);
  assert.equal(describeWorkflowEdgeRuntime({ kind: "loop" }, "loop-active").tone, "loop");
  assert.equal(describeWorkflowEdgeRuntime({ kind: "normal" }, "done").label, "已完成");
  assert.match(describeWorkflowEdgeRuntime({ kind: "loop" }, "idle").detail, /返工回路尚未/u);
  assert.match(describeWorkflowEdgeRuntime({ kind: "normal" }, "idle").detail, /没有活动中的流转/u);
  assert.deepEqual(describeWorkflowEdgeActivityBadge({ kind: "normal" }, "waiting"), {
    tone: "waiting",
    text: "等待审批",
    title: "目标节点正在等待人工审批，这条入边已暂停；批准后会恢复流转并触发一次信号。"
  });
  assert.equal(describeWorkflowEdgeActivityBadge({ kind: "normal" }, "active").tone, "live");
  assert.equal(describeWorkflowEdgeActivityBadge({ kind: "loop" }, "loop-active").tone, "failed");
  assert.equal(describeWorkflowEdgeActivityBadge({ kind: "normal" }, "idle").tone, "ended");
});

test("节点状态只跟随自己的当前阶段，不因整轮仍在实现或返工而常亮", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };
  const baseStage = {
    round: 1,
    harnessId: "codex",
    modelId: "gpt-test",
    summary: "",
    startedAt: "2026-12-07T10:00:00.000Z"
  };

  const implementing = createSampleRun({
    status: "implementing",
    currentPhase: "implementing",
    stages: [
      {
        ...baseStage,
        id: "fe-done",
        phase: "implementing",
        role: "frontend",
        nodeId: "n-fe",
        status: "completed",
        summary: "前端已完成",
        finishedAt: "2026-12-07T10:01:00.000Z"
      },
      {
        ...baseStage,
        id: "be-running",
        phase: "implementing",
        role: "backend",
        nodeId: "n-be",
        status: "running",
        startedAt: "2026-12-07T10:01:01.000Z"
      }
    ]
  });
  const implementingProjection = projectWorkflowRunVisuals(implementing, graph);
  assert.equal(implementingProjection.nodeVisuals["n-fe"].status, "done");
  assert.equal(implementingProjection.nodeVisuals["n-be"].status, "running");

  const fixing = createSampleRun({
    status: "fixing",
    currentPhase: "fixing",
    round: 2,
    loopTriggered: true,
    stages: [
      {
        ...baseStage,
        id: "fe-old-running",
        phase: "implementing",
        role: "frontend",
        nodeId: "n-fe",
        status: "running"
      },
      {
        ...baseStage,
        id: "be-fix-running",
        phase: "fixing",
        role: "backend",
        nodeId: "n-be",
        round: 2,
        status: "running"
      }
    ],
    reviews: [
      {
        round: 1,
        passed: false,
        summary: "仅后端需要返工",
        issues: [
          {
            id: "ISS-BE",
            severity: "major",
            owner: "backend",
            summary: "接口字段错误"
          }
        ],
        finishedAt: "2026-12-07T10:02:00.000Z"
      }
    ]
  });
  const fixingProjection = projectWorkflowRunVisuals(fixing, graph);
  assert.equal(fixingProjection.nodeVisuals["n-fe"].status, "idle");
  assert.match(fixingProjection.nodeVisuals["n-fe"].reason, /跳过返工/u);
  assert.equal(fixingProjection.nodeVisuals["n-be"].status, "running");
});

test("右侧抽屉徽标绑定所选节点，已完成节点不因整轮运行而显示运行中", () => {
  const now = Date.parse("2026-12-07T10:03:10.000Z");
  const runningAt = Date.parse("2026-12-07T10:01:01.000Z");
  const doneBadge = describeRuntimeActivityBadge({
    scope: "node",
    visual: { status: "done" },
    runActive: true,
    lastActivityAt: Date.parse("2026-12-07T10:01:00.000Z"),
    nowMs: now
  });
  assert.equal(doneBadge.tone, "done");
  assert.equal(doneBadge.text, "已完成");
  assert.doesNotMatch(doneBadge.text, /运行中/u);

  const liveBadge = describeRuntimeActivityBadge({
    scope: "node",
    visual: { status: "running" },
    runActive: true,
    lastActivityAt: runningAt,
    nowMs: Date.parse("2026-12-07T10:01:05.000Z")
  });
  assert.equal(liveBadge.tone, "live");
  assert.match(liveBadge.text, /运行中 · 最近活动 4s 前/u);

  const staleBadge = describeRuntimeActivityBadge({
    scope: "node",
    visual: { status: "running" },
    runActive: true,
    lastActivityAt: runningAt,
    nowMs: now
  });
  assert.equal(staleBadge.tone, "stale");
  assert.match(staleBadge.title, /可能卡住/u);

  const waitingBadge = describeRuntimeActivityBadge({
    scope: "node",
    visual: { status: "running", waitingApproval: true },
    runActive: true,
    lastActivityAt: runningAt,
    nowMs: now
  });
  assert.equal(waitingBadge.tone, "waiting");
  assert.equal(waitingBadge.text, "等待审批");

  const queuedBadge = describeRuntimeActivityBadge({
    scope: "node",
    visual: { status: "idle", queued: true },
    runActive: true,
    lastActivityAt: 0,
    nowMs: now
  });
  assert.equal(queuedBadge.tone, "ended");
  assert.equal(queuedBadge.text, "已排队");
  assert.match(queuedBadge.title, /等待 Worker 启动/u);

  const runBadge = describeRuntimeActivityBadge({
    scope: "run",
    visual: null,
    runActive: true,
    lastActivityAt: runningAt,
    nowMs: Date.parse("2026-12-07T10:01:05.000Z")
  });
  assert.equal(runBadge.tone, "live");
  assert.match(runBadge.text, /运行中 · 最近活动 4s 前/u);
});

test("审测节点字幕清洗：优先取结构化 latestReview.summary 并过滤原始 Markdown/JSON 围栏", () => {
  const { nodes, edges } = buildDefaultStandardGraphElements();
  const graph = { nodes, edges };

  // 1. 存在 latestReview.summary 时即使 stage.summary 含 ```json 也不暴露原始 JSON
  const haltedWithReview = createSampleRun({
    status: "halted",
    haltReason: "contract_conflict",
    stages: [
      {
        id: "st-rev-1",
        phase: "reviewing",
        role: "reviewer",
        round: 1,
        harnessId: "claude-code",
        modelId: "claude-opus",
        nodeId: "n-review",
        status: "completed",
        summary: '```json\n{\n  "passed": false,\n  "issues": [{ "owner": "contract" }]\n}\n```'
      }
    ],
    reviews: [
      {
        round: 1,
        passed: false,
        summary: "检出跨端附件契约冲突，已触发熔断",
        issues: [
          {
            id: "ISS-CONTRACT",
            severity: "blocker",
            owner: "contract",
            summary: "前后端未对接附件字段"
          }
        ],
        finishedAt: "2026-12-07T10:02:00.000Z"
      }
    ]
  });
  const proj1 = projectWorkflowRunVisuals(haltedWithReview, graph);
  assert.equal(proj1.nodeVisuals["n-review"].status, "failed");
  assert.equal(proj1.nodeVisuals["n-review"].subtitle, "检出跨端附件契约冲突，已触发熔断");
  assert.equal(proj1.nodeVisuals["n-review"].subtitle.includes("```"), false);

  // 2. 即使缺少 reviews，仅剩截断的 ```json 片段也能安全清洗或回退中文提示
  assert.equal(sanitizeNodeSubtitle('```json\n{ "passed": false, "summary": "存在阻断缺陷" }\n```'), "存在阻断缺陷");
  assert.equal(sanitizeNodeSubtitle('```json\n{ "passed": false, "issues": ['), "");
  const haltedWithoutReview = createSampleRun({
    status: "halted",
    haltReason: "contract_conflict",
    stages: [
      {
        id: "st-rev-2",
        phase: "reviewing",
        role: "reviewer",
        round: 1,
        harnessId: "claude-code",
        modelId: "claude-opus",
        nodeId: "n-review",
        status: "failed",
        summary: '```json\n{ "passed": false, "issues": ['
      }
    ],
    reviews: []
  });
  const proj2 = projectWorkflowRunVisuals(haltedWithoutReview, graph);
  assert.equal(proj2.nodeVisuals["n-review"].subtitle, "审测未通过并熔断");
});

test("画布结构默认只读；流水线只读取各职责的标准节点，手工新增与多余节点不参与执行", () => {
  assert.equal(DISPLAY_ONLY_GRAPH_EDITABLE, false);
  const { nodes } = buildDefaultStandardGraphElements();
  for (const node of nodes) {
    assert.equal(isExecutionNode(nodes, node), true, node.id);
  }

  // 手工新增的「专项 Agent」与多余的同类门禁不参与执行，排在前面也不会顶替标准节点。
  const custom = createDraftGraphNode("role", nodes);
  const extraGate = createDraftGraphNode("gate", nodes);
  const withExtras = [extraGate, custom, ...nodes];
  assert.equal(isExecutionNode(withExtras, custom), false);
  assert.equal(isExecutionNode(withExtras, extraGate), false);
  assert.equal(findExecutionNodeId(withExtras, "gate"), "n-gate");
  assert.equal(findExecutionNodeId(withExtras, "custom"), undefined);

  // 没有标准编号的节点时取同职责的第一个，与运行时选取规则一致。
  const renamed = nodes.map((node) => (node.id === "n-review" ? { ...node, id: "n-review-copy" } : node));
  assert.equal(findExecutionNodeId(renamed, "reviewer"), "n-review-copy");
});

test("试运行按实际依赖和责任方推演，单端与只审测模式不额外派发实现", async () => {
  const { applyRouting, routingError, trialRoute } = await import("../../common/workflow-routing.ts");
  const graph = buildDefaultStandardGraphElements();
  const original = JSON.stringify(graph);
  const routed = applyRouting(graph, { first: "backend", frontend: true, backend: false });
  const profile = { ...DEFAULT_ORCHESTRATION_PROFILE, haltOnContractConflict: true };
  assert.equal(routingError(routed), undefined);
  assert.equal(JSON.stringify(graph), original);
  const run = (mode, result) => trialRoute(routed, mode, result, profile);
  assert.deepEqual(run("full", "frontend"), ["规划", "人工确认", "后端实现", "前端实现", "汇总改动",
    "审测 1", "前端返工", "汇总改动", "审测 2", "交付"]);
  assert.deepEqual(run("review_only", "pass"), ["审测 1", "交付"]);
  assert.ok(!run("frontend_only", "backend").includes("后端返工"));
  assert.match(run("full", "both").at(-1), /人工处理/);
  assert.match(run("review_only", "contract").at(-1), /契约冲突/);
  assert.deepEqual(run("full", "revise"), ["规划", "人工确认", "重规划", "人工确认", "后端实现", "前端实现",
    "汇总改动", "审测 1", "交付"], "用户主动修订不再有次数上限");
  const unified = {
    ...buildUnifiedGraphElements(),
    execution: { implementationMode: "unified" }
  };
  assert.deepEqual(trialRoute(unified, "backend_only", "pass", profile),
    ["规划", "人工确认", "统一实现", "汇总改动", "审测 1", "交付"]);
  assert.deepEqual(trialRoute(unified, "full", "backend", profile),
    ["规划", "人工确认", "统一实现", "汇总改动", "审测 1", "统一实现返工", "汇总改动", "审测 2", "交付"]);
  const continuous = applyRouting(routed, { first: "independent", frontend: true, backend: true });
  assert.match(trialRoute(continuous, "full", "repeat", { ...profile, haltOnRepeatedError: false }).at(-1), /无固定次数上限/u);
  // 旧图的 maxRevisions 不会被当作 0 删除既有回跳连线，也不会为没有回跳的旧图静默补线。
  const legacyWithoutLoop = {
    ...graph,
    execution: { maxRevisions: 0 },
    edges: graph.edges.filter(edge => !(edge.from === graph.nodes.find(n => n.role === "gate").id
      && edge.to === graph.nodes.find(n => n.role === "planner").id && edge.kind === "loop")),
    nodes: graph.nodes.map(node => node.role === "gate" ? { ...node, onFail: "block" } : node),
  };
  const migrated = applyRouting(legacyWithoutLoop, { first: "independent", frontend: true, backend: true });
  const gateId = migrated.nodes.find(node => node.role === "gate").id;
  const plannerId = migrated.nodes.find(node => node.role === "planner").id;
  assert.equal(migrated.edges.some(edge => edge.from === gateId && edge.to === plannerId && edge.kind === "loop"), false);
  assert.equal(migrated.nodes.find(node => node.role === "gate").onFail, "block");
  assert.equal("maxRevisions" in (migrated.execution ?? {}), false);
});

test("返工试运行区分样式、行为与契约影响，并阻断未授权的依赖返工", async () => {
  const {
    applyRouting, fixTargetsForIssues, trialIssues, trialRoute
  } = await import("../../common/workflow-routing.ts");
  const profile = { ...DEFAULT_ORCHESTRATION_PROFILE, haltOnContractConflict: true };
  const backendFirst = applyRouting(buildDefaultStandardGraphElements(), {
    first: "backend", frontend: false, backend: true
  });

  const style = trialRoute(backendFirst, "full", "backend-style", profile);
  assert.ok(style.indexOf("审测 1") < style.indexOf("后端返工"));
  assert.ok(style.indexOf("后端返工") < style.lastIndexOf("汇总改动"));
  assert.ok(style.lastIndexOf("汇总改动") < style.indexOf("审测 2"));
  assert.equal(style.at(-1), "交付");
  assert.equal(
    fixTargetsForIssues(backendFirst, "full", trialIssues("backend", ["frontend", "backend"])),
    null,
    "后端行为变化必须沿依赖传给前端，前端返工未启用时实际规则会阻断"
  );
  assert.match(trialRoute(backendFirst, "full", "backend", profile).at(-1), /人工处理/u);
  assert.match(trialRoute(backendFirst, "full", "contract", profile).at(-1), /契约冲突/u);

  const frontendFirst = applyRouting(buildDefaultStandardGraphElements(), {
    first: "frontend", frontend: true, backend: false
  });
  const frontendStyle = trialRoute(frontendFirst, "full", "frontend-style", profile);
  assert.equal(frontendStyle.at(-1), "交付");
  assert.equal(frontendStyle.includes("后端返工"), false);
});

test("专项审查独立投影，试运行逐轮检查，移除后恢复原路径", async () => {
  const { withReviewChecks, applyRouting, trialRoute, routingError } = await import("../../common/workflow-routing.ts");
  const graph = applyRouting(buildDefaultStandardGraphElements(), { first: "frontend", frontend: true, backend: true });
  const next = withReviewChecks(graph, [{ role: "custom", id: "docs", title: "文档检查", type: "role", permission: "read_only", prompt: "检查示例" }]);
  assert.equal(routingError(next), undefined);
  assert.deepEqual(trialRoute(next, "review_only", "frontend-style", DEFAULT_ORCHESTRATION_PROFILE),
    ["文档检查", "审测 1", "前端返工", "汇总改动", "文档检查", "审测 2", "交付"]);
  const run = createSampleRun({ mode: "review_only", status: "reviewing", graphSnapshot: next, reviews: [],
    stages: [{ phase: "reviewing", role: "reviewer", nodeId: "docs", status: "running", trigger: "已进入专项" }] });
  const { nodeVisuals } = projectWorkflowRunVisuals(run, next);
  assert.equal(nodeVisuals.docs.reason, "已进入专项");
  assert.equal(nodeVisuals.docs.status, "running");
  assert.notEqual(nodeVisuals["n-review"].status, "running");
  assert.match(nodeVisuals["n-fe"].reason, /跳过/);
  const removed = withReviewChecks(next, []);
  assert.equal(routingError(removed), undefined);
  assert.deepEqual(removed.nodes, graph.nodes);
});

test("统一实现返工按唯一节点投影，不因问题责任方是后端而误报跳过", () => {
  const graph = {
    ...buildUnifiedGraphElements(),
    execution: { implementationMode: "unified" }
  };
  const run = createSampleRun({
    status: "fixing",
    currentPhase: "fixing",
    graphSnapshot: graph,
    reviews: [{
      round: 1,
      passed: false,
      summary: "后端接口需要修复",
      issues: [{ id: "backend", severity: "major", owner: "backend", summary: "修正接口" }],
      finishedAt: "2026-12-17T10:01:00.000Z"
    }],
    stages: [{
      phase: "fixing",
      role: "frontend",
      nodeId: "n-unified",
      status: "running",
      round: 1,
      trigger: "返工依据 · 后端接口需要修复",
      startedAt: "2026-12-17T10:01:01.000Z"
    }]
  });
  const { nodeVisuals } = projectWorkflowRunVisuals(run, graph);
  assert.equal(nodeVisuals["n-unified"].status, "running");
  assert.match(nodeVisuals["n-unified"].reason, /返工依据/u);
  assert.doesNotMatch(nodeVisuals["n-unified"].reason, /跳过返工/u);
});

test("合并就绪度只读取真实依赖与节点状态，审批等待不提前点亮验证节点", () => {
  const graph = buildDefaultStandardGraphElements();
  const baseVisual = (status, extra = {}) => ({
    nodeId: "n",
    status,
    subtitle: "",
    durationText: "",
    stage: null,
    traces: [],
    output: "",
    files: [],
    ...extra
  });
  const projection = {
    nodeVisuals: {
      "n-fe": baseVisual("done"),
      "n-be": baseVisual("running", { waitingApproval: true }),
      "n-merge": baseVisual("idle")
    }
  };

  const waiting = computeWorkflowMergeReadiness(
    createSampleRun({ status: "implementing" }),
    graph,
    projection
  )["n-merge"];
  assert.deepEqual(
    { ready: waiting.ready, total: waiting.total, state: waiting.state, text: waiting.text },
    { ready: 1, total: 2, state: "waiting", text: "○ 等待上游 · 1/2" }
  );
  assert.match(waiting.ariaLabel, /已到位 1\/2/u);

  // 审批解除并真实运行后，信号选择器才会让后端边恢复可播放。
  const tokensWhileBlocked = collectWorkflowFlowTokens(
    createSampleRun({
      status: "implementing",
      activeEdgeIds: ["e2", "e3"]
    }),
    graph,
    {
      nodeVisuals: {
        "n-fe": {
          ...baseVisual("running"),
          stage: { id: "fe-stage-1" }
        },
        "n-be": {
          ...baseVisual("running", { waitingApproval: true }),
          stage: { id: "be-stage-1" }
        }
      },
      edgeStates: { e2: "active", e3: "active" }
    }
  );
  assert.deepEqual(tokensWhileBlocked.map((item) => item.edgeId), ["e2"]);

  const resumedTokens = collectWorkflowFlowTokens(
    createSampleRun({
      status: "implementing",
      activeEdgeIds: ["e2", "e3"]
    }),
    graph,
    {
      nodeVisuals: {
        "n-fe": {
          ...baseVisual("running"),
          stage: { id: "fe-stage-1" }
        },
        "n-be": {
          ...baseVisual("running"),
          stage: { id: "be-stage-1" }
        }
      },
      edgeStates: { e2: "active", e3: "active" }
    }
  );
  assert.deepEqual(resumedTokens.map((item) => item.edgeId), ["e2", "e3"]);
  assert.deepEqual(selectNewWorkflowFlowTokens(null, resumedTokens), []);
  assert.deepEqual(selectNewWorkflowFlowTokens(resumedTokens, resumedTokens), []);
  assert.deepEqual(
    selectNewWorkflowFlowTokens(tokensWhileBlocked, resumedTokens).map((item) => item.edgeId),
    ["e3"]
  );

  const bothReady = computeWorkflowMergeReadiness(
    createSampleRun({ status: "implementing" }),
    graph,
    {
      nodeVisuals: {
        "n-fe": baseVisual("done"),
        "n-be": baseVisual("done"),
        "n-merge": baseVisual("idle")
      }
    }
  )["n-merge"];
  assert.equal(bothReady.ready, 2);
  assert.equal(bothReady.state, "ready");
  assert.equal(bothReady.text, "○ 已就绪 · 2/2");

  // 视觉摘要不会把“2/2”当作调度指令；只有后端投影确实开始验证才进入 running。
  const actuallyRunning = computeWorkflowMergeReadiness(
    createSampleRun({ status: "implementing", currentPhase: "merge" }),
    graph,
    {
      nodeVisuals: {
        "n-fe": baseVisual("done"),
        "n-be": baseVisual("done"),
        "n-merge": baseVisual("running")
      }
    }
  )["n-merge"];
  assert.equal(actuallyRunning.state, "running");
  assert.equal(actuallyRunning.text, "● 合并中 · 2/2");

  // 返工轮仍有上一轮 checkpoint 时，不得把旧的 merge done 当成当前轮验证完成。
  const reworkReady = computeWorkflowMergeReadiness(
    createSampleRun({ status: "fixing", checkpointIds: ["old-checkpoint"] }),
    graph,
    {
      nodeVisuals: {
        "n-fe": baseVisual("done"),
        "n-be": baseVisual("done"),
        "n-merge": baseVisual("done")
      }
    }
  )["n-merge"];
  assert.equal(reworkReady.state, "ready");

  const backendOnly = computeWorkflowMergeReadiness(
    createSampleRun({ mode: "backend_only", status: "implementing" }),
    graph,
    {
      nodeVisuals: {
        "n-fe": baseVisual("idle"),
        "n-be": baseVisual("done"),
        "n-merge": baseVisual("idle")
      }
    }
  )["n-merge"];
  assert.deepEqual([backendOnly.ready, backendOnly.total], [1, 1]);
});

test("Worktree 合并读取显式进度，首个 Checkpoint 或 2/2 都不得冒充全部完成", () => {
  const graph = buildDefaultStandardGraphElements();
  const stage = (role, nodeId) => ({
    id: `stage-${role}`,
    phase: "implementing",
    role,
    round: 1,
    harnessId: "creaone-native",
    modelId: "primary",
    nodeId,
    status: "completed",
    summary: "实现完成"
  });
  const base = createSampleRun({
    status: "implementing",
    currentPhase: "implementing",
    activeEdgeIds: ["e4", "e5"],
    checkpointIds: ["checkpoint-first"],
    mergeState: "merging",
    mergeCompleted: 1,
    mergeTotal: 2,
    stages: [stage("frontend", "n-fe"), stage("backend", "n-be")]
  });

  const merging = projectWorkflowRunVisuals(base, graph);
  assert.equal(merging.nodeVisuals["n-merge"].status, "running");
  assert.match(merging.nodeVisuals["n-merge"].subtitle, /1\/2/u);
  assert.equal(merging.edgeStates["e4"], "active");
  assert.equal(merging.edgeStates["e5"], "active");
  const readiness = computeWorkflowMergeReadiness(base, graph, merging)["n-merge"];
  assert.equal(readiness.state, "running");
  assert.equal(readiness.text, "● 合并中 · 1/2");
  assert.deepEqual(
    collectWorkflowFlowTokens(base, graph, merging).map((item) => item.edgeId).sort(),
    ["e4", "e5"]
  );

  const completed = projectWorkflowRunVisuals({
    ...base,
    checkpointIds: ["checkpoint-first", "checkpoint-second"],
    mergeState: "completed",
    mergeCompleted: 2,
    mergeTotal: 2,
    activeEdgeIds: []
  }, graph);
  assert.equal(completed.nodeVisuals["n-merge"].status, "done");
  assert.match(completed.nodeVisuals["n-merge"].subtitle, /2\/2/u);
  assert.equal(
    computeWorkflowMergeReadiness(
      { ...base, mergeState: "completed", mergeCompleted: 2, mergeTotal: 2 },
      graph,
      completed
    )["n-merge"].state,
    "done"
  );

  const conflict = projectWorkflowRunVisuals({
    ...base,
    status: "halted",
    haltReason: "merge_conflict",
    mergeState: "conflict",
    mergeCompleted: 1,
    mergeTotal: 2,
    activeEdgeIds: []
  }, graph);
  assert.equal(conflict.nodeVisuals["n-merge"].status, "failed");
  assert.match(conflict.nodeVisuals["n-merge"].subtitle, /1\/2/u);
  assert.match(
    computeWorkflowMergeReadiness({
      ...base,
      status: "halted",
      haltReason: "merge_conflict",
      mergeState: "conflict",
      mergeCompleted: 1,
      mergeTotal: 2
    }, graph, conflict)["n-merge"].text,
    /合并冲突/u
  );

  // 升级前在合并中的运行只在存在指向合并节点的活动边时推断为运行中。
  const legacyMerging = projectWorkflowRunVisuals({
    ...base,
    mergeState: undefined,
    mergeCompleted: undefined,
    mergeTotal: undefined,
    activeEdgeIds: ["e4"]
  }, graph);
  assert.equal(legacyMerging.nodeVisuals["n-merge"].status, "running");

  // 只有首个 Checkpoint 而没有合并活动边或审测记录时，只能显示依赖已就绪。
  const legacyCheckpointOnly = projectWorkflowRunVisuals({
    ...base,
    mergeState: undefined,
    mergeCompleted: undefined,
    mergeTotal: undefined,
    activeEdgeIds: []
  }, graph);
  assert.equal(legacyCheckpointOnly.nodeVisuals["n-merge"].status, "idle");
  assert.equal(
    computeWorkflowMergeReadiness({
      ...base,
      mergeState: undefined,
      mergeCompleted: undefined,
      mergeTotal: undefined,
      activeEdgeIds: []
    }, graph, legacyCheckpointOnly)["n-merge"].state,
    "ready"
  );
});

test("返工开始后显式合并状态回到未触发，不沿用上一轮已完成和检查点", () => {
  const graph = buildDefaultStandardGraphElements();
  const stage = (id, phase, role, status, extra = {}) => ({
    id,
    phase,
    role,
    round: 1,
    harnessId: "creaone-native",
    modelId: "primary",
    nodeId: role === "frontend" ? "n-fe" : role === "backend" ? "n-be" : "n-review",
    status,
    summary: "阶段记录",
    ...extra
  });
  const reviewRound = {
    round: 1,
    planVersion: 1,
    passed: false,
    summary: "后端需要返工",
    issues: [{ id: "issue-1", severity: "major", owner: "backend", summary: "修复接口校验" }],
    finishedAt: "2026-12-07T10:05:00.000Z"
  };
  const stages = [
    stage("impl-fe", "implementing", "frontend", "completed", { finishedAt: "2026-12-07T10:02:00.000Z" }),
    stage("impl-be", "implementing", "backend", "completed", { finishedAt: "2026-12-07T10:02:00.000Z" }),
    stage("review-1", "reviewing", "reviewer", "completed", { finishedAt: "2026-12-07T10:05:00.000Z" }),
    stage("fix-be", "fixing", "backend", "running", { startedAt: "2026-12-07T10:06:00.000Z" })
  ];
  const fixing = createSampleRun({
    status: "fixing",
    currentPhase: "fixing",
    round: 1,
    loopTriggered: true,
    mergeState: "idle",
    mergeCompleted: 0,
    mergeTotal: 0,
    reviews: [reviewRound],
    checkpointIds: ["checkpoint-round-1"],
    stages
  });

  const fixingVisuals = projectWorkflowRunVisuals(fixing, graph);
  assert.equal(fixingVisuals.nodeVisuals["n-merge"].status, "idle");
  assert.doesNotMatch(fixingVisuals.nodeVisuals["n-merge"].subtitle, /已完成|Checkpoint/u);
  const fixingReadiness = computeWorkflowMergeReadiness(fixing, graph, fixingVisuals)["n-merge"];
  assert.notEqual(fixingReadiness.state, "done");
  assert.doesNotMatch(fixingReadiness.text, /已完成/u);
});

test("流转信号只在实际返工开始时触发一次，审批、重渲染和终态不补播", () => {
  const graph = buildDefaultStandardGraphElements();
  const visual = (status, stageId, extra = {}) => ({
    nodeId: "n",
    status,
    subtitle: "",
    durationText: "",
    stage: stageId ? { id: stageId } : null,
    traces: [],
    output: "",
    files: [],
    ...extra
  });
  const fixingRun = createSampleRun({ status: "fixing", round: 2, loopTriggered: true });
  const loopTokens = collectWorkflowFlowTokens(fixingRun, graph, {
    nodeVisuals: {
      "n-fe": visual("running", "frontend-fix-2")
    },
    edgeStates: { e8: "loop-active" }
  });
  assert.equal(loopTokens.length, 1);
  assert.equal(loopTokens[0].edgeId, "e8");
  assert.equal(loopTokens[0].kind, "loop");
  assert.match(loopTokens[0].token, /e8:loop:frontend-fix-2/u);

  // 同一阶段刷出更多轨迹时 token 不变，不会重复播放。
  const rerenderedLoopTokens = collectWorkflowFlowTokens(
    { ...fixingRun, revision: 99 },
    graph,
    {
      nodeVisuals: {
        "n-fe": visual("running", "frontend-fix-2", {
          traces: [{ id: "new-tool-step" }]
        })
      },
      edgeStates: { e8: "loop-active" }
    }
  );
  assert.deepEqual(selectNewWorkflowFlowTokens(loopTokens, rerenderedLoopTokens), []);

  // activeEdgeIds 已写入、但 Worker 尚未真正启动时不动。
  const beforeWorkerStarts = collectWorkflowFlowTokens(
    createSampleRun({ status: "implementing", activeEdgeIds: ["e3"] }),
    graph,
    {
      nodeVisuals: { "n-fe": visual("idle", null) },
      edgeStates: { e3: "active" }
    }
  );
  assert.deepEqual(beforeWorkerStarts, []);

  const completed = collectWorkflowFlowTokens(
    createSampleRun({ status: "completed", activeEdgeIds: [] }),
    graph,
    {
      nodeVisuals: { "n-fe": visual("done", "frontend-1") },
      edgeStates: { e3: "done" }
    }
  );
  assert.deepEqual(completed, []);
});

test("审批拒绝或运行取消后不再保留可流转信号", () => {
  const graph = buildDefaultStandardGraphElements();
  const running = {
    nodeId: "n-be",
    status: "running",
    subtitle: "",
    durationText: "",
    stage: { id: "backend-1" },
    traces: [],
    output: "",
    files: []
  };
  const implementing = createSampleRun({
    status: "implementing",
    activeEdgeIds: ["e3"]
  });
  const beforeDecision = collectWorkflowFlowTokens(implementing, graph, {
    nodeVisuals: { "n-be": running },
    edgeStates: { e3: "active" }
  });
  assert.deepEqual(beforeDecision.map((item) => item.edgeId), ["e3"]);

  // 拒绝后 Worker 不再实际运行；即使活动边尚未被下一帧清掉，也不能继续播放。
  const afterReject = collectWorkflowFlowTokens(implementing, graph, {
    nodeVisuals: {
      "n-be": {
        ...running,
        status: "failed",
        durationText: "已拒绝"
      }
    },
    edgeStates: { e3: "active" }
  });
  assert.deepEqual(afterReject, []);

  // 取消优先于可能晚到的节点投影：终态一旦写入，已有信号立即失去资格。
  const afterCancel = collectWorkflowFlowTokens(
    { ...implementing, status: "canceled" },
    graph,
    {
      nodeVisuals: { "n-be": running },
      edgeStates: { e3: "active" }
    }
  );
  assert.deepEqual(afterCancel, []);
});

test("节点耗时只按真实事件拆分等待、执行、审批、合并与验证", () => {
  const stage = {
    id: "frontend-fix-1",
    phase: "fixing",
    role: "frontend",
    status: "completed",
    queuedAt: "2026-12-18T10:00:00.000Z",
    startedAt: "2026-12-18T10:01:00.000Z",
    finishedAt: "2026-12-18T10:03:00.000Z"
  };
  assert.deepEqual(
    computeWorkflowNodeTiming(createSampleRun(), { role: "frontend" }, stage),
    {
      waitingDependencyMs: null,
      waitingApprovalMs: null,
      waitingConcurrencyMs: 60_000,
      executionMs: 120_000,
      mergeMs: null,
      verificationMs: null
    }
  );

  const gate = computeWorkflowNodeTiming(
    createSampleRun({
      status: "completed",
      approvalWaitStartedAt: "2026-12-18T10:00:00.000Z",
      approvalWaitFinishedAt: "2026-12-18T10:00:45.000Z"
    }),
    { role: "gate" },
    undefined
  );
  assert.equal(gate.waitingApprovalMs, 45_000);

  const merging = computeWorkflowNodeTiming(
    createSampleRun({
      status: "implementing",
      mergeState: "merging",
      mergeStartedAt: "2026-12-18T10:00:00.000Z"
    }),
    { role: "merge" },
    undefined,
    Date.parse("2026-12-18T10:00:12.000Z")
  );
  assert.equal(merging.mergeMs, 12_000);

  const reviewing = computeWorkflowNodeTiming(
    createSampleRun(),
    { role: "reviewer" },
    {
      phase: "reviewing",
      status: "running",
      queuedAt: "2026-12-18T10:00:00.000Z",
      startedAt: "2026-12-18T10:00:05.000Z"
    },
    Date.parse("2026-12-18T10:00:35.000Z")
  );
  assert.equal(reviewing.waitingConcurrencyMs, 5_000);
  assert.equal(reviewing.verificationMs, 30_000);
  assert.equal(reviewing.executionMs, null);

  // 历史记录没有事件时明确返回空，不拿节点总时长反推。
  assert.deepEqual(
    computeWorkflowNodeTiming(null, { role: "frontend" }, {
      phase: "implementing",
      status: "completed"
    }),
    {
      waitingDependencyMs: null,
      waitingApprovalMs: null,
      waitingConcurrencyMs: null,
      executionMs: null,
      mergeMs: null,
      verificationMs: null
    }
  );
});
