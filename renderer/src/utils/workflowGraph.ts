/**
 * 可视化编排图文档与任务执行态实时投影纯逻辑工具
 * 包含异构引擎色谱、标准 7 节点 10 边生成、SVG 贝塞尔/回跳弧线计算、
 * Git Worktree 隔离舱动态包围盒、运行态节点/边状态投影、三泳道时间轴计算及图结构校验
 * 无 React / DOM 依赖，供 Studio 组件与 Node 单元测试共用
 */

import type {
  HarnessId,
  HarnessInfo,
  OrchestrationPreset,
  OrchestrationProfile,
  OrchestrationRoleId,
  PendingApprovalRecord,
  WorkflowGraphEdge,
  WorkflowGraphNode,
  WorkflowGraphPermission,
  WorkflowGraphRecord,
  WorkflowGraphsState,
  WorkflowRun,
  WorkflowStageFileDiff,
  WorkflowStageRecord,
  WorkflowTraceEntry,
  WorkflowTraceLane
} from "../types/contract.ts";
import { DEFAULT_HARNESS_LIST, resolveHarnessDisplayMeta } from "./harness.ts";
import {
  resolveWorkflowHaltReasonLabel,
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE,
  orchestrationImplementationMode
} from "./orchestration.ts";

/** 画布节点标准尺寸（与 CSS .studio-node-card 严格对齐） */
export const GRAPH_NODE_WIDTH = 242;
export const GRAPH_NODE_HEIGHT = 112;

export function fitWorkflowViewport(
  boxes: readonly { x: number; y: number; width: number; height: number }[],
  viewport: { width: number; height: number },
  controlsHeight = 36
) {
  if (!boxes.length || viewport.width <= 0 || viewport.height <= 0) return null;
  const left = Math.min(...boxes.map(box => box.x));
  const top = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  const width = Math.max(1, viewport.width - 52);
  const height = Math.max(1, viewport.height - controlsHeight - 56);
  const zoom = Math.min(1.05, width / Math.max(1, right - left), height / Math.max(1, bottom - top));
  return {
    zoom,
    x: 34 + (width - (left + right) * zoom) / 2,
    y: 30 + (height - (top + bottom) * zoom) / 2,
  };
}

/** 标准 7 节点默认坐标规范（严格对齐 01-spec.md 第 4.1 节） */
export const STANDARD_NODE_POSITIONS: Record<string, { x: number; y: number }> = {
  "n-plan": { x: 56, y: 184 },
  "n-gate": { x: 356, y: 184 },
  "n-fe": { x: 678, y: 84 },
  "n-be": { x: 678, y: 290 },
  "n-unified": { x: 678, y: 184 },
  "n-merge": { x: 992, y: 184 },
  "n-review": { x: 1292, y: 184 },
  "n-done": { x: 1592, y: 184 }
};

/** 异构引擎色谱配置 */
export interface StudioEngineVisualMeta {
  id: HarnessId;
  name: string;
  shortLabel: string;
  color: string;
  softBg: string;
  available: boolean;
  authenticated: boolean;
}

/** 固定内置引擎色谱映射 */
const BUILTIN_ENGINE_COLORS: Record<string, { color: string; softBg: string }> = {
  antigravity: { color: "var(--studio-blue)", softBg: "var(--studio-blue-soft)" },
  "claude-code": { color: "var(--accent)", softBg: "var(--accent-soft)" },
  codex: { color: "var(--green)", softBg: "var(--green-soft)" },
  pi: { color: "var(--studio-indigo)", softBg: "var(--studio-indigo-soft)" },
  "deepseek-harness": { color: "var(--studio-indigo)", softBg: "var(--studio-indigo-soft)" },
  opencode: { color: "var(--studio-copper)", softBg: "var(--studio-copper-soft)" },
  "mimo-code": { color: "var(--studio-copper)", softBg: "var(--studio-copper-soft)" },
  qoder: { color: "var(--studio-blue)", softBg: "var(--studio-blue-soft)" },
  "qoder-cn": { color: "var(--studio-blue)", softBg: "var(--studio-blue-soft)" },
  "creaone-native": { color: "var(--studio-slate)", softBg: "var(--studio-slate-soft)" }
};

/** 自定义 ACP 引擎按 ID 稳定分配色板 */
const CUSTOM_ENGINE_PALETTE: Array<{ color: string; softBg: string }> = [
  { color: "var(--studio-indigo)", softBg: "var(--studio-indigo-soft)" },
  { color: "var(--studio-copper)", softBg: "var(--studio-copper-soft)" },
  { color: "var(--studio-blue)", softBg: "var(--studio-blue-soft)" },
  { color: "var(--green)", softBg: "var(--green-soft)" }
];

/** 解析异构执行引擎的专属颜色、名称与可用状态 */
export function resolveStudioEngineColor(
  harnessId?: string | null,
  harnesses: readonly HarnessInfo[] = DEFAULT_HARNESS_LIST
): StudioEngineVisualMeta {
  const display = resolveHarnessDisplayMeta(harnessId, harnesses);
  const presetColor = BUILTIN_ENGINE_COLORS[display.id];
  if (presetColor) {
    return {
      id: display.id,
      name: display.name,
      shortLabel: display.shortLabel,
      color: presetColor.color,
      softBg: presetColor.softBg,
      available: display.available,
      authenticated: display.authenticated
    };
  }
  let hash = 0;
  for (let i = 0; i < display.id.length; i += 1) {
    hash = (hash * 31 + display.id.charCodeAt(i)) >>> 0;
  }
  const picked = CUSTOM_ENGINE_PALETTE[hash % CUSTOM_ENGINE_PALETTE.length];
  return {
    id: display.id,
    name: display.name,
    shortLabel: display.shortLabel,
    color: picked.color,
    softBg: picked.softBg,
    available: display.available,
    authenticated: display.authenticated
  };
}

/** 解析节点权限与隔离模式中文显示标签 */
export function resolveNodePermissionMeta(permission: WorkflowGraphPermission): {
  label: string;
  shortLabel: string;
} {
  switch (permission) {
    case "read_only":
      return { label: "🔒 只读沙盒", shortLabel: "只读" };
    case "worktree_write":
      return { label: "🌿 Worktree 读写", shortLabel: "Worktree" };
    case "approval":
      return { label: "🛡️ 人工门禁", shortLabel: "门禁" };
    case "checkpoint":
      return { label: "📌 Checkpoint", shortLabel: "检查点" };
  }
}

/** 根据编排配置生成标准 7 节点 10 边结构 */
export function buildDefaultStandardGraphElements(
  profile: OrchestrationProfile = DEFAULT_ORCHESTRATION_PROFILE
): { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[] } {
  const roleModel = (role: "planner" | "frontend" | "backend" | "reviewer") => {
    const config = profile.roles[role];
    const source = config.modelSource ?? (config.sharedConnectionId ? "creaone" : "inherit");
    return {
      harnessId: config.harnessId,
      modelId: config.modelId,
      modelSource: source,
      ...(source === "creaone" && config.sharedConnectionId
        ? { sharedConnectionId: config.sharedConnectionId }
        : {})
    };
  };
  const nodes: WorkflowGraphNode[] = [
    {
      id: "n-plan",
      type: "role",
      role: "planner",
      title: "规划与架构",
      icon: "🧭",
      x: STANDARD_NODE_POSITIONS["n-plan"].x,
      y: STANDARD_NODE_POSITIONS["n-plan"].y,
      ...roleModel("planner"),
      permission: "read_only",
      prompt:
        profile.roles.planner.extraPrompt ||
        "分析用户需求，输出前后端接口契约（01-spec.md）与目录边界任务单（02-tasks.md）。"
    },
    {
      id: "n-gate",
      type: "gate",
      role: "gate",
      title: "人工确认门禁",
      icon: "🛡️",
      x: STANDARD_NODE_POSITIONS["n-gate"].x,
      y: STANDARD_NODE_POSITIONS["n-gate"].y,
      harnessId: "creaone-native",
      modelId: "人机协同门禁",
      permission: "approval",
      requireApproval: profile.requirePlanApproval,
      onFail: "loop-to:n-plan",
      maxRounds: profile.maxReviewRounds,
      invariant: "前后端接口契约字段与错误码必须双方对齐后方可进入并行开发"
    },
    {
      id: "n-fe",
      type: "role",
      role: "frontend",
      title: "前端实现",
      icon: "🎨",
      x: STANDARD_NODE_POSITIONS["n-fe"].x,
      y: STANDARD_NODE_POSITIONS["n-fe"].y,
      ...roleModel("frontend"),
      permission: "worktree_write",
      worktreeGroup: profile.useWorktreeForParallel,
      prompt:
        profile.roles.frontend.extraPrompt ||
        "在 renderer/ 下实现可交互界面与状态管理，严禁越界修改后端源码。"
    },
    {
      id: "n-be",
      type: "role",
      role: "backend",
      title: "后端实现",
      icon: "⚙️",
      x: STANDARD_NODE_POSITIONS["n-be"].x,
      y: STANDARD_NODE_POSITIONS["n-be"].y,
      ...roleModel("backend"),
      permission: "worktree_write",
      worktreeGroup: profile.useWorktreeForParallel,
      prompt:
        profile.roles.backend.extraPrompt ||
        "在 src/ 下实现存储模型、状态机、REST/SSE 接口与单元测试，严禁修改前端代码。"
    },
    {
      id: "n-merge",
      type: "merge",
      role: "merge",
      title: "Worktree 合并",
      icon: "🌿",
      x: STANDARD_NODE_POSITIONS["n-merge"].x,
      y: STANDARD_NODE_POSITIONS["n-merge"].y,
      harnessId: "creaone-native",
      modelId: "GitCheckpoint",
      permission: "checkpoint",
      prompt: "自动合并前后端 Worktree 分支回主工作区并生成可一键回滚的 Git Checkpoint。"
    },
    {
      id: "n-review",
      type: "role",
      role: "reviewer",
      title: "只读审测 & 返工判定",
      icon: "🔍",
      x: STANDARD_NODE_POSITIONS["n-review"].x,
      y: STANDARD_NODE_POSITIONS["n-review"].y,
      ...roleModel("reviewer"),
      permission: "read_only",
      onFail: "loop-to:n-fe",
      maxRounds: profile.maxReviewRounds,
      prompt:
        profile.roles.reviewer.extraPrompt ||
        "禁用写入工具，对照规格审查全部 Diff 与测试结果，输出结构化 JSON 问题单并按责任方分派返工。"
    },
    {
      id: "n-done",
      type: "gate",
      role: "delivery",
      title: "终审汇总交付",
      icon: "✅",
      x: STANDARD_NODE_POSITIONS["n-done"].x,
      y: STANDARD_NODE_POSITIONS["n-done"].y,
      harnessId: "creaone-native",
      modelId: "Markdown 报告",
      permission: "read_only",
      requireApproval: false,
      onFail: "block",
      maxRounds: profile.maxReviewRounds,
      invariant: "0 blocker 且 0 major，全量构建与单测 100% 通过"
    }
  ];

  const edges: WorkflowGraphEdge[] = [
    { id: "e1", from: "n-plan", to: "n-gate", kind: "normal", label: "提交规划规格" },
    { id: "e2", from: "n-gate", to: "n-fe", kind: "normal", label: "批准并行（前端）" },
    { id: "e3", from: "n-gate", to: "n-be", kind: "normal", label: "批准并行（后端）" },
    { id: "e4", from: "n-fe", to: "n-merge", kind: "normal", label: "wt/frontend" },
    { id: "e5", from: "n-be", to: "n-merge", kind: "normal", label: "wt/backend" },
    { id: "e6", from: "n-merge", to: "n-review", kind: "normal", label: "提请全量审测" },
    { id: "e7", from: "n-review", to: "n-done", kind: "normal", label: "0 阻塞通过" },
    {
      id: "e8",
      from: "n-review",
      to: "n-fe",
      kind: "loop",
      label: `审测失败回跳 · loop-to (≤${profile.maxReviewRounds} 轮)`
    },
    { id: "e9", from: "n-gate", to: "n-plan", kind: "loop", label: "门禁驳回回跳" },
    { id: "e10", from: "n-review", to: "n-be", kind: "loop", label: "审测失败回跳（后端）" }
  ];

  return { nodes, edges };
}

/** 生成「需求分析 → 统一实现 → 审查验收」模板的六节点图；只保留一个可写实现节点。 */
export function buildUnifiedGraphElements(
  profile: OrchestrationProfile = DEFAULT_ORCHESTRATION_PROFILE
): { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[] } {
  const roleModel = (role: "planner" | "frontend" | "reviewer") => {
    const config = profile.roles[role];
    const source = config.modelSource ?? (config.sharedConnectionId ? "creaone" : "inherit");
    return {
      harnessId: config.harnessId,
      modelId: config.modelId,
      modelSource: source,
      ...(source === "creaone" && config.sharedConnectionId
        ? { sharedConnectionId: config.sharedConnectionId }
        : {})
    };
  };
  const nodes: WorkflowGraphNode[] = [
    {
      id: "n-plan", type: "role", role: "planner", title: "需求分析", icon: "🧭",
      x: STANDARD_NODE_POSITIONS["n-plan"].x, y: STANDARD_NODE_POSITIONS["n-plan"].y,
      ...roleModel("planner"), permission: "read_only",
      prompt: profile.roles.planner.extraPrompt ||
        "梳理改动范围、接口约定与验收条件；兼容只改前端或只改后端的任务。"
    },
    {
      id: "n-gate", type: "gate", role: "gate", title: "确认需求与验收条件", icon: "🛡️",
      x: STANDARD_NODE_POSITIONS["n-gate"].x, y: STANDARD_NODE_POSITIONS["n-gate"].y,
      harnessId: "creaone-native", modelId: "人机协同门禁", permission: "approval",
      requireApproval: profile.requirePlanApproval, onFail: "loop-to:n-plan",
      invariant: "改动范围、接口约定与验收条件已明确并获用户确认"
    },
    {
      id: "n-unified", type: "role", role: "frontend", title: "统一实现", icon: "🛠️",
      x: STANDARD_NODE_POSITIONS["n-unified"].x, y: STANDARD_NODE_POSITIONS["n-unified"].y,
      ...roleModel("frontend"), permission: "worktree_write", worktreeGroup: profile.useWorktreeForParallel,
      prompt: profile.roles.frontend.extraPrompt ||
        "在同一个执行工作区内完成实际需要的前端、后端与联调改动，不强制修改无关技术栈。"
    },
    {
      id: "n-merge", type: "merge", role: "merge", title: "汇总统一实现", icon: "🌿",
      x: STANDARD_NODE_POSITIONS["n-merge"].x, y: STANDARD_NODE_POSITIONS["n-merge"].y,
      harnessId: "creaone-native", modelId: "GitCheckpoint", permission: "checkpoint"
    },
    {
      id: "n-review", type: "role", role: "reviewer", title: "审查验收", icon: "🔍",
      x: STANDARD_NODE_POSITIONS["n-review"].x, y: STANDARD_NODE_POSITIONS["n-review"].y,
      ...roleModel("reviewer"), permission: "read_only", onFail: "loop-to:n-unified",
      maxRounds: profile.maxReviewRounds,
      prompt: profile.roles.reviewer.extraPrompt ||
        "只读检查统一实现的实际 Diff、接口和测试结果；未通过或必需测试失败时不得交付。"
    },
    {
      id: "n-done", type: "gate", role: "delivery", title: "交付结果", icon: "✅",
      x: STANDARD_NODE_POSITIONS["n-done"].x, y: STANDARD_NODE_POSITIONS["n-done"].y,
      harnessId: "creaone-native", modelId: "Markdown 报告", permission: "read_only",
      requireApproval: false, onFail: "block", invariant: "实际 Diff、接口与必需测试均通过审查验收"
    }
  ];
  const edges: WorkflowGraphEdge[] = [
    { id: "e1", from: "n-plan", to: "n-gate", kind: "normal", label: "提交需求与验收条件" },
    { id: "e2", from: "n-gate", to: "n-unified", kind: "normal", label: "批准统一实现" },
    { id: "e3", from: "n-unified", to: "n-merge", kind: "normal", label: "统一实现产物" },
    { id: "e4", from: "n-merge", to: "n-review", kind: "normal", label: "提请审查验收" },
    { id: "e5", from: "n-review", to: "n-done", kind: "normal", label: "审查验收通过" },
    { id: "e6", from: "n-review", to: "n-unified", kind: "loop", label: "验收失败回跳" },
    { id: "e7", from: "n-gate", to: "n-plan", kind: "loop", label: "需求分析驳回回跳" }
  ];
  return { nodes, edges };
}

/** 构造前端离线/初始化兜底的编排图集合状态 */
export function createFallbackWorkflowGraphsState(
  presets: readonly OrchestrationPreset[] = DEFAULT_ORCHESTRATION_PRESETS,
  profile: OrchestrationProfile = DEFAULT_ORCHESTRATION_PROFILE
): WorkflowGraphsState {
  const sourcePresets = presets.length > 0 ? presets : DEFAULT_ORCHESTRATION_PRESETS;
  const graphs: WorkflowGraphRecord[] = sourcePresets.map((preset) => {
    const roleConfig = (role: "planner" | "frontend" | "backend" | "reviewer") => {
      if (preset.id === profile.presetId) {
        const current = profile.roles[role];
        const source = current.modelSource ?? (current.sharedConnectionId ? "creaone" : "inherit");
        const { sharedConnectionId: _sharedConnectionId, ...currentWithoutShared } = current;
        return {
          ...currentWithoutShared,
          modelSource: source,
          ...(source === "creaone" && current.sharedConnectionId
            ? { sharedConnectionId: current.sharedConnectionId } : {})
        };
      }
      const presetRole = preset.roles[role];
      const source = presetRole.modelSource ?? (presetRole.sharedConnectionId ? "creaone" : "inherit");
      return {
        harnessId: presetRole.harnessId,
        modelId: presetRole.modelId ?? "",
        modelSource: source,
        ...(source === "creaone" && presetRole.sharedConnectionId
          ? { sharedConnectionId: presetRole.sharedConnectionId } : {}),
        extraPrompt: ""
      };
    };
    const mergedProfile: OrchestrationProfile = {
      ...profile,
      presetId: preset.id,
      implementationMode: preset.implementationMode ?? "standard",
      roles: {
        planner: roleConfig("planner"),
        frontend: roleConfig("frontend"),
        backend: roleConfig("backend"),
        reviewer: roleConfig("reviewer")
      }
    };
    const mode = orchestrationImplementationMode(mergedProfile, sourcePresets);
    const { nodes, edges } = mode === "unified"
      ? buildUnifiedGraphElements(mergedProfile)
      : buildDefaultStandardGraphElements(mergedProfile);
    return {
      id: preset.id,
      name: preset.name,
      description: preset.description,
      builtin: true,
      presetId: preset.id,
      ...(mode === "unified" ? { execution: { maxRevisions: 2, implementationMode: "unified" as const } } : {}),
      nodes,
      edges,
      updatedAt: ""
    };
  });

  const activeGraphId = graphs.some((g) => g.id === profile.presetId)
    ? profile.presetId
    : (graphs[0]?.id ?? "all-star");

  return { activeGraphId, graphs };
}

/** 计算 SVG 三次贝塞尔连线路径与标签锚点（区分主序边与底部 loop-to 回跳弧线） */
export function buildGraphEdgePath(
  edge: Pick<WorkflowGraphEdge, "kind">,
  fromNode: Pick<WorkflowGraphNode, "x" | "y">,
  toNode: Pick<WorkflowGraphNode, "x" | "y">,
  nodeWidth = GRAPH_NODE_WIDTH,
  nodeHeight = GRAPH_NODE_HEIGHT
): { d: string; labelPos: { x: number; y: number } } {
  if (edge.kind === "loop") {
    // 回跳弧线从下侧优雅绕回目标节点底部，避免穿越主干节点卡片
    const x1 = fromNode.x + nodeWidth * 0.5;
    const y1 = fromNode.y + nodeHeight;
    const x2 = toNode.x + nodeWidth * 0.5;
    const y2 = toNode.y + nodeHeight;
    const maxBottom = Math.max(y1, y2) + 135;
    const d = `M ${x1} ${y1} C ${x1} ${maxBottom}, ${x2} ${maxBottom}, ${x2} ${y2}`;
    return {
      d,
      labelPos: { x: (x1 + x2) / 2, y: maxBottom - 22 }
    };
  }

  if (Math.abs(fromNode.x - toNode.x) < nodeWidth && Math.abs(fromNode.y - toNode.y) > nodeHeight) {
    const down = fromNode.y < toNode.y;
    const x = fromNode.x + nodeWidth / 2, end = toNode.x + nodeWidth / 2;
    const y = fromNode.y + (down ? nodeHeight : 0), bottom = toNode.y + (down ? 0 : nodeHeight);
    return { d: `M ${x} ${y} L ${end} ${bottom}`, labelPos: { x: (x + end) / 2, y: (y + bottom) / 2 } };
  }
  const x1 = fromNode.x + nodeWidth;
  const y1 = fromNode.y + nodeHeight / 2;
  const x2 = toNode.x;
  const y2 = toNode.y + nodeHeight / 2;
  const dx = Math.max(54, Math.abs(x2 - x1) * 0.45);
  const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  return {
    d,
    labelPos: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 10 }
  };
}

/** Worktree 并行隔离舱包围盒坐标 */
export interface WorktreePodBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  nodeIds: string[];
}

/** 动态计算所有处于 Worktree 隔离组节点的最小外接包围盒 */
export function computeWorktreePodBounds(
  nodes: readonly WorkflowGraphNode[],
  nodeWidth = GRAPH_NODE_WIDTH,
  nodeHeight = GRAPH_NODE_HEIGHT
): WorktreePodBounds | null {
  const wtNodes = nodes.filter(
    (n) => Boolean(n.worktreeGroup) || n.permission === "worktree_write"
  );
  if (wtNodes.length === 0) return null;

  const minX = Math.min(...wtNodes.map((n) => n.x)) - 22;
  const minY = Math.min(...wtNodes.map((n) => n.y)) - 28;
  const maxX = Math.max(...wtNodes.map((n) => n.x + nodeWidth)) + 22;
  const maxY = Math.max(...wtNodes.map((n) => n.y + nodeHeight)) + 20;

  return {
    left: minX,
    top: minY,
    width: maxX - minX,
    height: maxY - minY,
    nodeIds: wtNodes.map((n) => n.id)
  };
}

/** 运行态单节点投影状态 */
export type NodeRuntimeStatus = "idle" | "running" | "waiting" | "done" | "failed" | "rejected" | "cancelled";

/** 运行态边视觉状态 */
export type EdgeRuntimeState = "idle" | "active" | "waiting" | "done" | "loop-active";

export interface WorkflowEdgeRuntimeDescription {
  label: string;
  tone: "idle" | "active" | "waiting" | "loop" | "done";
  detail: string;
}

/** 统一画布无障碍名称和右侧详情使用的边状态口径。 */
export function describeWorkflowEdgeRuntime(
  edge: Pick<WorkflowGraphEdge, "kind">,
  state: EdgeRuntimeState
): WorkflowEdgeRuntimeDescription {
  if (state === "active") {
    return { label: "执行中", tone: "active", detail: "信号正在沿这条边流向目标节点。" };
  }
  if (state === "waiting") {
    return {
      label: "等待审批",
      tone: "waiting",
      detail: "目标节点正在等待人工审批，这条入边已暂停；批准后会恢复流转并触发一次信号。"
    };
  }
  if (state === "loop-active") {
    return {
      label: "返工进行中",
      tone: "loop",
      detail: "审测判定需要返工，当前改动正沿这条回路送回负责节点。"
    };
  }
  if (state === "done") {
    return { label: "已完成", tone: "done", detail: "这条边已完成本轮流转。" };
  }
  return {
    label: "未触发",
    tone: "idle",
    detail: edge.kind === "loop"
      ? "这条返工回路尚未在本轮触发。"
      : "这条连线当前没有活动中的流转。"
  };
}

/** 单个节点运行态视觉投影数据 */
export interface NodeRuntimeVisual {
  nodeId: string;
  status: NodeRuntimeStatus;
  subtitle: string;
  durationText: string;
  reason?: string;
  stage: WorkflowStageRecord | null;
  traces: WorkflowTraceEntry[];
  output: string;
  files: WorkflowStageFileDiff[];
  /** 运行中工具调用累计步数 */
  liveStepCount?: number;
  /** 运行中是否命中当前会话挂起的风险审批 */
  waitingApproval?: boolean;
  /** 已创建阶段并排队，等待 Worker 实际启动 */
  queued?: boolean;
  /** 当前或最近执行中的工具名 */
  liveToolName?: string;
  /** 悬浮提示用的完整实时操作详情（未截断命令行或审批目标） */
  liveDetailTitle?: string;
}

/** 实时活动提取结果 */
export interface LiveNodeActivity {
  subtitle: string;
  liveStepCount: number;
  waitingApproval: boolean;
  liveToolName?: string;
  liveDetailTitle?: string;
}

/** 实时活动提取输入参数 */
export interface ExtractLiveNodeActivityInput {
  traces?: readonly WorkflowTraceEntry[];
  output?: string;
  stageSummary?: string;
  matchedApproval?: PendingApprovalRecord | null;
  fallbackSubtitle?: string;
}

/** 运行态投影可选上下文参数 */
export interface ProjectWorkflowVisualsOptions {
  nowMs?: number;
  pendingApprovals?: readonly PendingApprovalRecord[];
}

export type RuntimeActivityBadgeTone = "live" | "stale" | "waiting" | "done" | "failed" | "ended";

export interface RuntimeActivityBadge {
  tone: RuntimeActivityBadgeTone;
  text: string;
  title: string;
}

/** 将连线运行状态映射为抽屉顶部徽标，避免选中连线时回落到空节点提示。 */
export function describeWorkflowEdgeActivityBadge(
  edge: Pick<WorkflowGraphEdge, "kind">,
  state: EdgeRuntimeState
): RuntimeActivityBadge {
  const description = describeWorkflowEdgeRuntime(edge, state);
  const tone: RuntimeActivityBadgeTone = description.tone === "active"
    ? "live"
    : description.tone === "waiting"
      ? "waiting"
      : description.tone === "loop"
        ? "failed"
        : description.tone === "done"
          ? "done"
          : "ended";
  return {
    tone,
    text: description.label,
    title: description.detail
  };
}

function recentActivityLabel(lastActivityAt: number, nowMs: number) {
  if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0 || !Number.isFinite(nowMs)) {
    return { label: "", stale: false };
  }
  const seconds = Math.max(0, Math.round((nowMs - lastActivityAt) / 1000));
  const elapsed = seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return { label: `最近活动 ${elapsed} 前`, stale: seconds > 120 };
}

/**
 * 将右侧抽屉顶部徽标绑定到实际观测对象。
 * 节点页签只使用所选节点的投影状态，运行路径对照使用整轮状态。
 */
export function describeRuntimeActivityBadge(input: {
  scope: "run" | "node";
  visual?: Pick<NodeRuntimeVisual, "status" | "waitingApproval" | "queued"> | null;
  runActive: boolean;
  lastActivityAt: number;
  nowMs: number;
}): RuntimeActivityBadge {
  const activity = recentActivityLabel(input.lastActivityAt, input.nowMs);

  if (input.scope === "run") {
    if (!input.runActive) {
      return { tone: "ended", text: "已结束", title: "当前运行已结束" };
    }
    return activity.stale
      ? {
          tone: "stale",
          text: `运行中 · ${activity.label}`,
          title: "整条编排超过 2 分钟无活动，可能卡住"
        }
      : {
          tone: "live",
          text: activity.label ? `运行中 · ${activity.label}` : "运行中",
          title: "按所有阶段最近的模型输出、工具事件或状态变化计时"
        };
  }

  const visual = input.visual;
  if (visual?.status === "rejected") return { tone: "ended", text: "已拒绝", title: "用户拒绝了实施计划" };
  if (visual?.status === "cancelled") return { tone: "ended", text: "已取消", title: "当前节点已取消" };
  if (!input.runActive) {
    if (visual?.status === "done") {
      return { tone: "done", text: "已完成", title: "所选节点已完成" };
    }
    if (visual?.status === "failed") {
      return { tone: "failed", text: "检出问题", title: "所选节点已结束并检出问题" };
    }
    return { tone: "ended", text: "已结束", title: "当前运行已结束" };
  }
  if (!visual) {
    return { tone: "ended", text: "待执行", title: "所选节点当前没有运行中的阶段" };
  }
  if (visual.queued) {
    return { tone: "ended", text: "已排队", title: "所选节点已排队，等待 Worker 启动" };
  }
  if (visual.status === "waiting") {
    return { tone: "waiting", text: "等待批准", title: "所选节点正在等待人工批准" };
  }
  if (visual.status === "running" && visual.waitingApproval) {
    return { tone: "waiting", text: "等待审批", title: "所选节点正在等待操作审批" };
  }
  if (visual.status === "done") {
    return {
      tone: "done",
      text: "已完成",
      title: "所选节点已完成，整条编排可能仍在执行其他节点"
    };
  }
  if (visual.status === "failed") {
    return { tone: "failed", text: "检出问题", title: "所选节点已结束并检出问题" };
  }
  if (visual.status === "running") {
    return activity.stale
      ? {
          tone: "stale",
          text: `运行中 · ${activity.label}`,
          title: "所选节点超过 2 分钟无活动，可能卡住"
        }
      : {
          tone: "live",
          text: activity.label ? `运行中 · ${activity.label}` : "运行中",
          title: "按所选节点最近的模型输出、工具事件或状态变化计时"
        };
  }
  return { tone: "ended", text: "待执行", title: "所选节点当前没有运行中的阶段" };
}

/** 运行态监控条节点摘要 */
export interface MonitorNodeItem {
  node: WorkflowGraphNode;
  visual: NodeRuntimeVisual;
}

/** 整张编排图运行态投影结果 */
export interface WorkflowRunVisualProjection {
  nodeVisuals: Record<string, NodeRuntimeVisual>;
  edgeStates: Record<string, EdgeRuntimeState>;
  worktreePodActive: boolean;
  sortedMonitorNodes: MonitorNodeItem[];
  activeNodeCount: number;
}

/** 合并/验证节点只展示真实依赖的到位情况，不参与调度决策。 */
export interface WorkflowMergeReadiness {
  nodeId: string;
  ready: number;
  total: number;
  state: "idle" | "waiting" | "ready" | "running" | "done" | "failed";
  text: string;
  ariaLabel: string;
}

/** 一枚可沿现有 SVG 边路径单次播放的流转信号。 */
export interface WorkflowFlowSignalToken {
  edgeId: string;
  kind: "normal" | "loop";
  token: string;
}

/** 将阶段角色映射至标准图节点 ID */
function resolveFallbackNodeIdForStage(stage: WorkflowStageRecord): string {
  if (stage.nodeId && stage.nodeId.trim()) return stage.nodeId.trim();
  switch (stage.role) {
    case "planner":
      return "n-plan";
    case "frontend":
      return "n-fe";
    case "backend":
      return "n-be";
    case "reviewer":
      return "n-review";
  }
}

/**
 * 格式化运行中阶段实时递增耗时（如 24s / 1m 12s / 1h 2m 5s）
 * 若无有效 startedAt 则返回空字符串，交由调用方回退默认文案
 */
export function formatLiveElapsed(startedAt?: string, nowMs: number = Date.now()): string {
  if (!startedAt) return "";
  const startTs = Date.parse(startedAt);
  if (!Number.isFinite(startTs) || !Number.isFinite(nowMs)) return "";
  const totalSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m ${seconds}s`;
}

/** 格式化阶段耗时 */
function formatStageDuration(stage: WorkflowStageRecord | null, nowMs?: number): string {
  if (!stage) return "";
  if (stage.status === "running") {
    const liveElapsed = formatLiveElapsed(stage.startedAt, nowMs);
    if (liveElapsed) return liveElapsed;
    return stage.round > 0 ? `R${stage.round} 运行中` : "运行中";
  }
  if (stage.startedAt && stage.finishedAt) {
    const ms = Date.parse(stage.finishedAt) - Date.parse(stage.startedAt);
    if (Number.isFinite(ms) && ms >= 0) {
      return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
    }
  }
  if (stage.round > 0) return `R${stage.round}`;
  return "";
}

/**
 * 节点详情耗时全部来自真实事件时间戳。未记录的事件返回 null，不拿节点总时长反推。
 */
export interface WorkflowNodeTimingSummary {
  waitingDependencyMs: number | null;
  waitingApprovalMs: number | null;
  waitingConcurrencyMs: number | null;
  executionMs: number | null;
  mergeMs: number | null;
  verificationMs: number | null;
}

export function computeWorkflowNodeTiming(
  run: WorkflowRun | null | undefined,
  node: Pick<WorkflowGraphNode, "role"> | null | undefined,
  stage: WorkflowStageRecord | null | undefined,
  nowMs: number = Date.now()
): WorkflowNodeTimingSummary {
  const elapsed = (
    startValue: string | undefined,
    endValue: string | undefined,
    active: boolean
  ): number | null => {
    const start = startValue ? Date.parse(startValue) : NaN;
    if (!Number.isFinite(start)) return null;
    const end = endValue ? Date.parse(endValue) : active ? nowMs : NaN;
    return Number.isFinite(end) ? Math.max(0, end - start) : null;
  };
  const stageActive = Boolean(stage && ["queued", "running"].includes(stage.status));
  const executionMs = stage && stage.phase !== "reviewing"
    ? elapsed(stage.startedAt, stage.finishedAt, stage.status === "running")
    : null;
  const verificationMs = stage?.phase === "reviewing"
    ? elapsed(stage.startedAt, stage.finishedAt, stage.status === "running")
    : null;
  const waitingConcurrencyMs = stage
    ? elapsed(
        stage.queuedAt,
        stage.startedAt,
        stage.status === "queued" && stageActive
      )
    : null;
  const waitingApprovalMs = run && node?.role === "gate"
    ? elapsed(
        run.approvalWaitStartedAt,
        run.approvalWaitFinishedAt || undefined,
        run.status === "awaiting_approval"
      )
    : null;
  const mergeMs = run && node?.role === "merge"
    ? elapsed(
        run.mergeStartedAt,
        run.mergeFinishedAt || undefined,
        run.mergeState === "merging"
      )
    : null;
  return {
    waitingDependencyMs: null,
    waitingApprovalMs,
    waitingConcurrencyMs,
    executionMs,
    mergeMs,
    verificationMs
  };
}

/**
 * 清洗节点展示摘要：剥离 Markdown 围栏代码块标识、标题井号并压缩冗余空白
 * 若输入为审测原始 JSON 块则尽量提取其中的 summary 字段，避免把截断 JSON 直接暴露到卡片上
 */
export function sanitizeNodeSubtitle(raw?: string | null, maxLen = 120): string {
  if (!raw) return "";
  let text = String(raw).trim();
  if (!text) return "";

  text = text
    .replace(/```[a-zA-Z0-9_-]*\s*/gu, "")
    .replace(/```/gu, "")
    .replace(/^#+\s*/gmu, "")
    .trim();

  if (/^[\[{]/u.test(text)) {
    const summaryMatch = text.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/u);
    if (summaryMatch?.[1]) {
      text = summaryMatch[1]
        .replace(/\\"/gu, '"')
        .replace(/\\n/gu, " ")
        .replace(/\\\\/gu, "\\")
        .trim();
    } else if (/^\{\s*"(?:passed|issues|round|ok|status)"/iu.test(text)) {
      return "";
    }
  }

  text = text.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return text;
}

/** 按工具名称匹配展示图标 */
function resolveToolDisplayIcon(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (/(read|view|cat|open_file)/u.test(lower)) return "📄";
  if (/(write|edit|patch|replace|create)/u.test(lower)) return "✏️";
  if (/(search|grep|glob|find|list|ls)/u.test(lower)) return "🔍";
  return "🔧";
}

/** 从流式输出或 model 泳道轨迹中提取最新一条非空语义片段 */
function extractLatestModelSnippet(
  output?: string,
  traces?: readonly WorkflowTraceEntry[]
): string {
  let source = output?.trim() || "";
  if (!source && traces?.length) {
    const latestModelTrace = [...traces]
      .reverse()
      .find((t) => t.lane === "model" && Boolean(t.payload?.trim()));
    source = latestModelTrace?.payload?.trim() || "";
  }
  if (!source) return "";

  const lines = source
    .replace(/```[a-zA-Z0-9_-]*\s*/gu, "\n")
    .replace(/```/gu, "\n")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^[-*#>\s]+/u, "").trim())
    .filter((line) => {
      if (!line) return false;
      if (/^[\[\]{}(),.:;`"']+$/u.test(line)) return false;
      if (/^"(?:passed|issues|severity|owner|id)"\s*:/iu.test(line)) return false;
      return true;
    });

  if (lines.length === 0) return "";
  const latest = lines[lines.length - 1].replace(/\s+/gu, " ").trim();
  if (!latest) return "";
  return latest.length > 52 ? `${latest.slice(0, 51).trimEnd()}…` : latest;
}

/**
 * 提取运行中节点的实时动态字幕、工具步数与审批阻塞标记
 * 优先级：挂起审批 > 运行中工具轨迹 > 已完成工具轨迹 > 模型语义输出片段 > 默认初始化提示
 */
export function extractLiveNodeActivity(input: ExtractLiveNodeActivityInput): LiveNodeActivity {
  const traces = input.traces ?? [];
  const toolTraces = traces.filter((t) => t.lane === "tool");
  const liveStepCount = toolTraces.length;

  if (input.matchedApproval) {
    const rawTarget =
      input.matchedApproval.commandOrPath?.trim() ||
      input.matchedApproval.toolName ||
      input.matchedApproval.title ||
      "工具权限";
    const target = sanitizeNodeSubtitle(rawTarget, 64) || "工具权限";
    const subtitle = `⏳ 等待审批：${target}`;
    return {
      subtitle,
      liveStepCount,
      waitingApproval: true,
      liveToolName: input.matchedApproval.toolName || undefined,
      liveDetailTitle: `⏳ 等待审批：${rawTarget}`
    };
  }

  const runningTool = [...toolTraces].reverse().find((t) => t.status === "running");
  if (runningTool) {
    const toolTitle = sanitizeNodeSubtitle(runningTool.title, 40) || "工具调用";
    const icon = resolveToolDisplayIcon(toolTitle);
    const rawPayload = runningTool.payload?.replace(/\s+/gu, " ").trim() || "";
    const detail = sanitizeNodeSubtitle(rawPayload, 64);
    const subtitle = detail ? `${icon} ${toolTitle} · ${detail}` : `${icon} ${toolTitle}`;
    return {
      subtitle,
      liveStepCount,
      waitingApproval: false,
      liveToolName: toolTitle,
      liveDetailTitle: rawPayload ? `${icon} ${toolTitle} · ${rawPayload}` : subtitle
    };
  }

  const completedTool = [...toolTraces].reverse().find((t) => t.status !== "running");
  if (completedTool) {
    const toolTitle = sanitizeNodeSubtitle(completedTool.title, 40) || "工具调用";
    const rawPayload = completedTool.payload?.replace(/\s+/gu, " ").trim() || "";
    const cleanedDetail = sanitizeNodeSubtitle(rawPayload, 64)
      .replace(/\s*·\s*(完成|失败)$/u, "")
      .trim();
    const isGenericDetail =
      !cleanedDetail || cleanedDetail === "工具执行完成" || cleanedDetail === "工具执行失败";
    const actionText = isGenericDetail ? toolTitle : cleanedDetail;
    const subtitle = `已完成第 ${liveStepCount} 步 · ${actionText}`;
    return {
      subtitle,
      liveStepCount,
      waitingApproval: false,
      liveToolName: toolTitle,
      liveDetailTitle:
        !isGenericDetail && rawPayload
          ? `已完成第 ${liveStepCount} 步 · ${rawPayload}`
          : subtitle
    };
  }

  const modelSnippet = extractLatestModelSnippet(input.output, traces);
  if (modelSnippet) {
    return {
      subtitle: `💬 正在输出：${modelSnippet}`,
      liveStepCount,
      waitingApproval: false
    };
  }

  const stageSummary = sanitizeNodeSubtitle(input.stageSummary, 80);
  const fallback =
    stageSummary && stageSummary !== "执行中…" && stageSummary !== "执行中..."
      ? stageSummary
      : input.fallbackSubtitle || "正在初始化上下文…";
  return {
    subtitle: fallback,
    liveStepCount,
    waitingApproval: false
  };
}

/** 归一化工具名类别，用于关联审批记录与正在运行的工具轨迹 */
function normalizeToolFamily(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower === "run_shell" || lower === "run_command" || lower === "bash" || lower === "shell") {
    return "shell";
  }
  if (lower === "read_file" || lower === "view_file" || lower === "read") {
    return "read";
  }
  if (
    lower === "write_file" ||
    lower === "edit_file" ||
    lower === "patch_file" ||
    lower === "apply_patch" ||
    lower === "write" ||
    lower === "edit"
  ) {
    return "write";
  }
  return lower;
}

/** 将会话级挂起风险审批匹配到当前运行中的编排节点 */
function matchPendingApprovalsToNodes(
  run: WorkflowRun,
  runningNodes: ReadonlyArray<{
    node: WorkflowGraphNode;
    traces: readonly WorkflowTraceEntry[];
    taskId?: string;
  }>,
  pendingApprovals: readonly PendingApprovalRecord[]
): Map<string, PendingApprovalRecord> {
  const result = new Map<string, PendingApprovalRecord>();
  if (pendingApprovals.length === 0 || runningNodes.length === 0) return result;

  const scoped = pendingApprovals.filter(
    (appr) => !run.turnId || !appr.turnId || appr.turnId === run.turnId
  );
  if (scoped.length === 0) return result;

  for (const appr of scoped) {
    const apprFamily = normalizeToolFamily(appr.toolName || "");
    const cmdText = (appr.commandOrPath || "").trim().toLowerCase();
    const metaText = `${appr.title || ""} ${appr.detail || ""} ${cmdText}`.toLowerCase();

    let bestNodeId: string | null = null;
    let bestScore = 0;

    for (const item of runningNodes) {
      let score = 0;
      const runningTools = item.traces.filter((t) => t.lane === "tool" && t.status === "running");

      for (const rt of runningTools) {
        if (appr.callId && rt.id === appr.callId) {
          score = Math.max(score, 50);
        }
        if (apprFamily && normalizeToolFamily(rt.title) === apprFamily) {
          score += 10;
          const payloadLower = (rt.payload || "").toLowerCase();
          if (cmdText && payloadLower) {
            const firstToken = cmdText.split(/\s+/u)[0] || "";
            if (payloadLower.includes(cmdText) || (firstToken.length >= 3 && payloadLower.includes(firstToken))) {
              score += 20;
            }
          }
        }
      }

      if (item.taskId && metaText.includes(item.taskId.toLowerCase())) {
        score += 25;
      }
      if (item.node.role && metaText.includes(item.node.role.toLowerCase())) {
        score += 15;
      }
      if (item.node.title && metaText.includes(item.node.title.toLowerCase())) {
        score += 15;
      }

      if (score === 0 && runningNodes.length === 1) {
        score = 1;
      }

      if (score > bestScore && !result.has(item.node.id)) {
        bestScore = score;
        bestNodeId = item.node.id;
      }
    }

    if (bestNodeId && bestScore > 0) {
      result.set(bestNodeId, appr);
    }
  }

  return result;
}

/** 从节点历史阶段中合并所有文件 Diff（按 filePath 去重保留最新） */
function mergeStageFiles(stages: readonly WorkflowStageRecord[]): WorkflowStageFileDiff[] {
  const map = new Map<string, WorkflowStageFileDiff>();
  for (const st of stages) {
    for (const file of st.files ?? []) {
      map.set(file.filePath, file);
    }
  }
  return Array.from(map.values());
}

/** 判断 run.mode 是否包含指定研发角色 */
function isRoleIncludedInMode(
  mode: WorkflowRun["mode"],
  role: OrchestrationRoleId | string,
  graph?: Pick<WorkflowGraphRecord, "execution">
): boolean {
  if (graph?.execution?.implementationMode === "unified" && role === "frontend") return true;
  if (mode === "frontend_only") return role !== "backend";
  if (mode === "backend_only") return role !== "frontend";
  if (mode === "review_only") return role !== "planner";
  return true;
}

const MONITOR_PRIORITY: Record<NodeRuntimeStatus, number> = {
  waiting: 0,
  running: 1,
  failed: 2,
  rejected: 2,
  cancelled: 2,
  done: 3,
  idle: 4
};

/** 将 WorkflowRun 运行态精准投影至图节点、连线、Worktree 隔离舱与底部监控排序列表 */
export function projectWorkflowRunVisuals(
  run: WorkflowRun | null | undefined,
  graph: Pick<WorkflowGraphRecord, "nodes" | "edges" | "execution">,
  options?: ProjectWorkflowVisualsOptions
): WorkflowRunVisualProjection {
  const nodeVisuals: Record<string, NodeRuntimeVisual> = {};
  const edgeStates: Record<string, EdgeRuntimeState> = {};
  const nowMs = options?.nowMs ?? Date.now();
  const pendingApprovals = options?.pendingApprovals ?? [];

  if (!run) {
    for (const node of graph.nodes) {
      nodeVisuals[node.id] = {
        nodeId: node.id,
        status: "idle",
        subtitle: "",
        durationText: "",
        stage: null,
        traces: [],
        output: "",
        files: []
      };
    }
    for (const edge of graph.edges) {
      edgeStates[edge.id] = "idle";
    }
    return {
      nodeVisuals,
      edgeStates,
      worktreePodActive: false,
      sortedMonitorNodes: graph.nodes.map((node) => ({
        node,
        visual: nodeVisuals[node.id]
      })),
      activeNodeCount: 0
    };
  }

  // 按节点归集关联的全部阶段记录
  const reviewing = run.status === "reviewing" && (!graph.execution || !graph.nodes.some(node => node.role === "custom")
    || run.stages.at(-1)?.nodeId === graph.nodes.find(node => node.role === "reviewer")?.id);
  const stagesByNode = new Map<string, WorkflowStageRecord[]>();
  const nodeIdSet = new Set(graph.nodes.map((n) => n.id));
  for (const stage of run.stages) {
    let targetId = resolveFallbackNodeIdForStage(stage);
    if (!nodeIdSet.has(targetId)) {
      const matchedNode = graph.nodes.find((n) => n.role === stage.role);
      if (matchedNode) targetId = matchedNode.id;
    }
    const bucket = stagesByNode.get(targetId) ?? [];
    bucket.push(stage);
    stagesByNode.set(targetId, bucket);
  }

  const latestReview = run.reviews.length > 0 ? run.reviews[run.reviews.length - 1] : null;
  const hasPassedPlanning =
    run.status === "awaiting_approval" ||
    run.status === "implementing" ||
    run.status === "reviewing" ||
    run.status === "fixing" ||
    run.status === "completed" ||
    Boolean(run.specMd.trim()) ||
    run.stages.some((s) => s.phase !== "planning");
  const hasEnteredImplement =
    run.status === "implementing" ||
    run.status === "reviewing" ||
    run.status === "fixing" ||
    run.status === "completed" ||
    run.stages.some((s) => s.phase === "implementing" || s.phase === "reviewing" || s.phase === "fixing");
  const hasEnteredReview =
    run.status === "reviewing" ||
    run.status === "fixing" ||
    run.status === "completed" ||
    run.reviews.length > 0 ||
    run.stages.some((s) => s.phase === "reviewing");

  // 预先收集当前运行中的角色节点用于精准绑定会话挂起审批
  const runTerminal = run.status === "completed" || run.status === "halted" || run.status === "failed" || run.status === "cancelled";
  const runningCandidates: Array<{
    node: WorkflowGraphNode;
    traces: readonly WorkflowTraceEntry[];
    taskId?: string;
  }> = [];
  for (const node of graph.nodes) {
    if (node.type === "gate" || node.type === "merge" || node.role === "gate" || node.role === "delivery" || node.role === "merge") {
      continue;
    }
    const nodeStages = stagesByNode.get(node.id) ?? [];
    const latestStage = nodeStages.length > 0 ? nodeStages[nodeStages.length - 1] : null;
    const activeStage = !runTerminal && latestStage?.status === "running" && latestStage.phase === run.status
      ? latestStage : null;
    let isNodeRunning = false;
    if (node.role === "reviewer") {
      isNodeRunning = Boolean(activeStage) || (!latestStage && reviewing);
    } else if (node.role === "planner") {
      isNodeRunning =
        run.mode !== "review_only" &&
        (Boolean(activeStage) || (!latestStage && run.status === "planning"));
    } else if (isRoleIncludedInMode(run.mode, node.role, graph)) {
      isNodeRunning =
        Boolean(activeStage) ||
        (!latestStage &&
          !graph.execution && run.status === "implementing" &&
          (node.role === "frontend" || node.role === "backend"));
    }
    if (isNodeRunning) {
      runningCandidates.push({
        node,
        traces: activeStage?.traces ?? [],
        taskId: activeStage?.taskId
      });
    }
  }
  const approvalByNode = matchPendingApprovalsToNodes(run, runningCandidates, pendingApprovals);

  for (const node of graph.nodes) {
    const nodeStages = stagesByNode.get(node.id) ?? [];
    const latestStage = nodeStages.length > 0 ? nodeStages[nodeStages.length - 1] : null;
    const activeStage = !runTerminal && latestStage?.status === "running" && latestStage.phase === run.status
      ? latestStage : null;
    const queuedStage = !runTerminal && latestStage?.status === "queued" && latestStage.phase === run.status
      ? latestStage : null;
    const traces = nodeStages.flatMap((s) => s.traces ?? []);
    const files = mergeStageFiles(nodeStages);

    let status: NodeRuntimeStatus = "idle";
    let subtitle = "";
    let durationText = formatStageDuration(latestStage, nowMs);
    let output = latestStage?.output ?? "";
    let nodeFiles = files;
    let liveStepCount: number | undefined;
    let waitingApproval = false;
    const queued = Boolean(queuedStage);
    let liveToolName: string | undefined;
    let liveDetailTitle: string | undefined;

    if (node.type === "gate" && node.role === "gate") {
      // 规划人工确认门禁节点
      if (run.mode === "review_only") {
        status = "done";
        subtitle = "仅审测模式跳过";
      } else if (run.status === "awaiting_approval") {
        status = "waiting";
        subtitle = "等待人工批准放行";
        durationText = "待审批";
      } else if (run.haltReason === "user_rejected") {
        status = "rejected";
        subtitle = "用户已拒绝规划";
      } else if (run.haltReason === "revision_limit" || run.haltReason === "plan_changed" || run.haltReason === "model_route_changed") {
        status = "failed";
        subtitle = run.haltReason === "revision_limit" ? "修订已达上限"
          : run.haltReason === "plan_changed" ? "规划已更新，等待重新确认" : "模型连接已变化，等待重新确认";
      } else if (hasEnteredImplement) {
        status = "done";
        subtitle = node.requireApproval === false ? "自动放行" : "人工门禁已批准";
      } else if (hasPassedPlanning && run.profileSnapshot.requirePlanApproval === false) {
        status = "done";
        subtitle = "自动放行";
      }
      if (!output && run.specMd.trim()) {
        output = run.specMd;
      }
    } else if (node.type === "gate" && node.role === "delivery") {
      // 终审汇总交付节点
      if (run.status === "completed") {
        status = "done";
        subtitle = "已生成终审报告";
      } else if (run.haltReason === "user_rejected" || run.status === "cancelled") {
        status = "cancelled";
        subtitle = run.haltReason === "user_rejected" ? "用户拒绝规划，已取消交付" : "运行已取消";
      } else if (run.status === "failed" || run.status === "halted") {
        status = "failed";
        subtitle = run.haltReason ? "已熔断终止" : "流程未通过";
      }
      if (!output && run.finalReportMd.trim()) {
        output = run.finalReportMd;
      }
    } else if (node.type === "merge" || node.role === "merge") {
      // Worktree 合并与 Checkpoint 节点
      const allImplFiles = mergeStageFiles(
        run.stages.filter((s) => s.phase === "implementing" || s.phase === "fixing")
      );
      const mergeCompleted = Math.max(0, run.mergeCompleted ?? 0);
      const mergeTotal = Math.max(0, run.mergeTotal ?? 0);
      const mergeProgress = mergeTotal > 0 ? ` · ${Math.min(mergeCompleted, mergeTotal)}/${mergeTotal}` : "";
      const activeMergeEdge = graph.edges.some(
        (edge) => edge.to === node.id && Boolean(run.activeEdgeIds?.includes(edge.id))
      );
      if (nodeFiles.length === 0) nodeFiles = allImplFiles;
      if (run.mode === "review_only" && !run.stages.some(stage => stage.phase === "fixing")) {
        status = "done";
        subtitle = "仅审测，跳过合并";
      } else if (run.haltReason === "merge_conflict" || run.mergeState === "conflict") {
        status = "failed";
        subtitle = `合并发生文件冲突${mergeProgress}`;
      } else if (run.mergeState === "failed") {
        status = "failed";
        subtitle = `合并未完成${mergeProgress}`;
      } else if (run.mergeState === "merging" && runTerminal) {
        status = "failed";
        subtitle = `流程中止，合并未完成${mergeProgress}`;
      } else if (
        run.mergeState === "merging" &&
        !runTerminal
      ) {
        status = "running";
        subtitle = `正在合并 Worktree${mergeProgress}`;
      } else if (run.mergeState === "completed") {
        status = "done";
        subtitle =
          mergeTotal > 0
            ? `已合并全部 Worktree${mergeProgress}`
            : "无需合并，改动已在工作区生效";
        durationText = mergeTotal > 0
          ? run.checkpointIds[run.checkpointIds.length - 1]?.slice(0, 8) ?? ""
          : "";
      } else if (!runTerminal && activeMergeEdge && (run.status === "implementing" || run.status === "fixing")) {
        // 兼容升级前已经开始、但尚未写入 mergeState 的旧运行。
        status = "running";
        subtitle = "正在合并 Worktree…";
      } else if (run.mergeState === undefined && (hasEnteredReview || run.status === "completed")) {
        // 兼容升级前缺少 mergeState 的旧记录：保留原口径，只把已进入审测视为合并结束。
        status = "done";
        subtitle =
          run.checkpointIds.length > 0
            ? `已留存 ${run.checkpointIds.length} 个 Checkpoint`
            : "已汇总工作区改动";
        durationText = run.checkpointIds[run.checkpointIds.length - 1]?.slice(0, 8) ?? "";
      }
      if (!output) {
        output =
          run.checkpointIds.length > 0
            ? `已关联 Git Checkpoint：\n${run.checkpointIds.map((id) => `- ${id}`).join("\n")}`
            : "";
      }
    } else if (node.role === "reviewer") {
      // 只读审测节点
      if (activeStage || (!latestStage && reviewing)) {
        status = "running";
        const activity = extractLiveNodeActivity({
          traces: activeStage?.traces ?? [],
          output: activeStage?.output ?? "",
          stageSummary: activeStage?.summary ?? latestStage?.summary,
          matchedApproval: approvalByNode.get(node.id) ?? null,
          fallbackSubtitle: `第 ${Math.max(1, run.round)} 轮只读审测中…`
        });
        subtitle = activity.subtitle;
        liveStepCount = activity.liveStepCount;
        waitingApproval = activity.waitingApproval;
        liveToolName = activity.liveToolName;
        liveDetailTitle = activity.liveDetailTitle;
      } else if (run.status === "fixing" || run.loopTriggered) {
        status = "failed";
        subtitle = latestReview
          ? `Round ${latestReview.round} 检出 ${latestReview.issues.length} 个问题，触发回跳`
          : "检出问题触发回跳";
      } else if (
        latestStage?.status === "failed" ||
        (run.status === "halted" &&
          (run.haltReason === "contract_conflict" ||
            run.haltReason === "repeated_error" ||
            run.haltReason === "route_blocked" || run.haltReason === "max_rounds_exceeded" ||
            run.haltReason === "review_workspace_changed" || run.haltReason === "model_route_changed"))
      ) {
        status = "failed";
        subtitle =
          sanitizeNodeSubtitle(latestReview?.summary) ||
          sanitizeNodeSubtitle(latestStage?.summary) ||
          "审测未通过并熔断";
      } else if (latestReview && !latestReview.passed && run.status !== "completed") {
        status = "failed";
        subtitle =
          sanitizeNodeSubtitle(latestReview.summary) ||
          `Round ${latestReview.round} 检出 ${latestReview.issues.length} 项待修复`;
      } else if (
        latestStage?.status === "completed" ||
        latestReview?.passed ||
        run.status === "completed"
      ) {
        status = "done";
        subtitle =
          sanitizeNodeSubtitle(latestReview?.summary) ||
          sanitizeNodeSubtitle(latestStage?.summary) ||
          "审测通过";
      }
      if (!output && latestReview) {
        output = latestReview.rawOutput || JSON.stringify(latestReview, null, 2);
      }
    } else if (node.role === "planner") {
      // 规划节点
      if (run.mode === "review_only") {
        status = "idle";
        subtitle = "仅审测模式跳过";
      } else if (activeStage || (!latestStage && run.status === "planning")) {
        status = "running";
        const activity = extractLiveNodeActivity({
          traces: activeStage?.traces ?? [],
          output: activeStage?.output ?? "",
          stageSummary: activeStage?.summary ?? latestStage?.summary,
          matchedApproval: approvalByNode.get(node.id) ?? null,
          fallbackSubtitle: "正在初始化上下文…"
        });
        subtitle = activity.subtitle;
        liveStepCount = activity.liveStepCount;
        waitingApproval = activity.waitingApproval;
        liveToolName = activity.liveToolName;
        liveDetailTitle = activity.liveDetailTitle;
      } else if (latestStage?.status === "failed") {
        status = "failed";
        subtitle = sanitizeNodeSubtitle(latestStage.summary) || "规划失败";
      } else if (latestStage?.status === "completed" || hasPassedPlanning) {
        status = "done";
        subtitle = sanitizeNodeSubtitle(latestStage?.summary) || "已产出架构规格";
      }
      if (!output && (run.specMd.trim() || run.tasksMd.trim())) {
        output = [run.specMd.trim(), run.tasksMd.trim()].filter(Boolean).join("\n\n---\n\n");
      }
    } else {
      // 前端 / 后端 / 自定义角色节点
      const roleIncluded = isRoleIncludedInMode(run.mode, node.role, graph);
      if (!roleIncluded) {
        status = "idle";
        subtitle = "当前模式跳过";
      } else if (activeStage) {
        status = "running";
        const activity = extractLiveNodeActivity({
          traces: activeStage?.traces ?? [],
          output: activeStage?.output ?? "",
          stageSummary: activeStage?.summary,
          matchedApproval: approvalByNode.get(node.id) ?? null,
          fallbackSubtitle: "正在初始化上下文…"
        });
        subtitle = activity.subtitle;
        liveStepCount = activity.liveStepCount;
        waitingApproval = activity.waitingApproval;
        liveToolName = activity.liveToolName;
        liveDetailTitle = activity.liveDetailTitle;
      } else if (latestStage?.status === "failed" || latestStage?.status === "cancelled") {
        status = "failed";
        subtitle = sanitizeNodeSubtitle(latestStage.summary) || "执行异常";
      } else if (latestStage?.status === "completed") {
        status = latestStage.reviewPassed === false || latestStage.reviewInvalidated ? "failed" : "done";
        subtitle = sanitizeNodeSubtitle(latestStage.summary) || "阶段已完成";
      } else if (
        !latestStage &&
        !graph.execution && run.status === "implementing" &&
        (node.role === "frontend" || node.role === "backend")
      ) {
        status = "running";
        const activity = extractLiveNodeActivity({
          matchedApproval: approvalByNode.get(node.id) ?? null,
          fallbackSubtitle: "正在初始化上下文…"
        });
        subtitle = activity.subtitle;
        liveStepCount = activity.liveStepCount;
        waitingApproval = activity.waitingApproval;
        liveToolName = activity.liveToolName;
        liveDetailTitle = activity.liveDetailTitle;
      }
    }

    const stopped = ["failed", "halted", "cancelled"].includes(run.status);
    const stopReason = run.errorMessage || resolveWorkflowHaltReasonLabel(run.haltReason) || (run.status === "cancelled" ? "运行已取消" : "运行提前停止");
    let reason = latestStage?.trigger || subtitle;
    if (queued) {
      reason = latestStage?.trigger ? `已排队 · ${latestStage.trigger}` : "已排队，等待 Worker 启动";
    }
    if (!latestStage && node.type === "role" && !subtitle) {
      reason = stopped ? "未执行 · " + stopReason : run.mode === "review_only" && ["frontend", "backend"].includes(node.role)
        ? "仅审测模式跳过初次实现，出现对应问题时才会返工" : "等待前置步骤完成";
    }
    if (node.role === "delivery") reason = stopped ? "未交付 · " + stopReason :
      run.status === "completed" ? "审测已通过，没有未解决的阻塞或严重问题" : "等待审测通过";
    if (node.role === "reviewer" && stopped && run.haltReason) reason = stopReason;
    if (node.role === "reviewer" && run.status === "fixing" && latestReview) {
      const actionable = latestReview.issues.filter(issue => issue.severity !== "minor");
      const owners = [...new Set(actionable.map(issue => issue.owner))]
        .map(owner => owner === "frontend" ? "前端" : owner === "backend" ? "后端" : "契约")
        .join("、");
      const first = actionable[0]?.summary.replace(/\s+/gu, " ").trim().slice(0, 64);
      reason = `触发返工 · ${actionable.length} 项待修复${owners ? ` · ${owners}` : ""}${first ? ` · ${first}` : ""}`;
    }
    if (node.role === "merge" && !reason) reason = stopped ? "未合并 · " + stopReason : "等待实现完成";
    if (node.role === "gate" && !reason) reason = stopped ? "未放行 · " + stopReason : "等待规划完成";
    if (node.role === "custom" && latestStage?.reviewInvalidated) {
      reason = "专项结论作废 · 工作区已变化，等待重新审测";
    } else if (node.role === "custom" && latestStage?.reviewResult) {
      const actionable = latestStage.reviewResult.issues.filter(issue => issue.severity !== "minor").length;
      reason = latestStage.reviewResult.passed
        ? "专项通过 · 没有未解决的阻塞或严重问题"
        : `专项未通过 · ${actionable} 项待处理 · 打开右侧“输出”查看问题单`;
    } else if (node.role === "custom" && latestStage?.reviewPassed !== undefined) {
      reason += latestStage.reviewPassed ? " · 专项通过" : " · 专项未通过";
    }
    const unifiedImplementation = graph.execution?.implementationMode === "unified";
    if (run.status === "fixing" && (node.role === "frontend" || node.role === "backend") &&
      !latestReview?.issues.some(issue => issue.severity !== "minor" &&
        (unifiedImplementation || issue.owner === node.role || issue.owner === "contract"))) {
      reason = "本轮没有分配给该端的阻塞或严重问题，跳过返工";
    }
    nodeVisuals[node.id] = {
      reason,
      nodeId: node.id,
      status,
      subtitle,
      durationText,
      stage: latestStage,
      traces,
      output,
      files: nodeFiles,
      ...(liveStepCount !== undefined ? { liveStepCount } : {}),
      ...(waitingApproval ? { waitingApproval } : {}),
      ...(queued ? { queued } : {}),
      ...(liveToolName ? { liveToolName } : {}),
      ...(liveDetailTitle ? { liveDetailTitle } : {})
    };
  }

  // 投影边状态（优先尊重后端 activeEdgeIds；若触发回跳但无显式 loop 边 ID，优先匹配当前返工目标节点）
  const activeEdgeSet = new Set(run.activeEdgeIds ?? []);
  const hasExplicitLoopEdge = graph.edges.some(
    (e) => e.kind === "loop" && activeEdgeSet.has(e.id)
  );
  const fixingTargets = new Set(
    run.stages
      .filter((s) => s.phase === "fixing" && (s.status === "running" || s.status === "queued"))
      .map((s) => s.nodeId ?? (s.role === "frontend" ? "n-fe" : s.role === "backend" ? "n-be" : ""))
      .filter(Boolean)
  );
  for (const edge of graph.edges) {
    let edgeState: EdgeRuntimeState = "idle";
    const targetVisual = nodeVisuals[edge.to];
    const targetActive = targetVisual?.status === "running" || targetVisual?.status === "waiting";
    if (edge.kind === "loop") {
      if (activeEdgeSet.has(edge.id) && targetActive) {
        edgeState = "loop-active";
      } else if (
        run.loopTriggered &&
        !hasExplicitLoopEdge &&
        fixingTargets.size > 0 &&
        fixingTargets.has(edge.to) &&
        targetActive
      ) {
        edgeState = "loop-active";
      }
    } else if (activeEdgeSet.has(edge.id) && targetActive) {
      edgeState = "active";
    } else if (run.status !== "fixing" && !run.loopTriggered) {
      // 返工(fixing)阶段只应高亮「审测失败回跳」loop 边；否则「批准实施」这类正常入边会因下游节点在跑被误点亮。
      const fromVis = nodeVisuals[edge.from];
      const toVis = nodeVisuals[edge.to];
      if (fromVis?.status === "done" && toVis && toVis.status !== "idle") {
        edgeState = toVis.status === "running" || toVis.status === "waiting" ? "active" : "done";
      }
    }
    // 审批等待是一条已阻塞的静态分支：只把真正流入该节点的那条边从执行态降为等待态，
    // 同一目标历史上可能存在的返工回路仍保持未触发。
    if (
      (targetVisual?.waitingApproval || targetVisual?.status === "waiting") &&
      (edgeState === "active" || edgeState === "loop-active")
    ) {
      edgeState = "waiting";
    }
    edgeStates[edge.id] = edgeState;
  }

  // 运行已进入终态（完成/熔断/失败/中止）后，任何活动边一律降级，避免完成后线条仍在流动
  if (run.status === "completed" || run.status === "halted" || run.status === "failed" || run.status === "cancelled") {
    for (const edgeId of Object.keys(edgeStates)) {
      if (edgeStates[edgeId] === "active") edgeStates[edgeId] = "done";
      else if (edgeStates[edgeId] === "loop-active" || edgeStates[edgeId] === "waiting") edgeStates[edgeId] = "idle";
    }
  }

  const worktreePodActive = graph.nodes.some(
    (n) =>
      (Boolean(n.worktreeGroup) || n.permission === "worktree_write") &&
      nodeVisuals[n.id]?.status === "running"
  );

  const rankMonitorNode = (visual?: NodeRuntimeVisual): number => {
    if (!visual) return MONITOR_PRIORITY.idle;
    if (visual.waitingApproval) return MONITOR_PRIORITY.waiting;
    if (visual.queued) return MONITOR_PRIORITY.running + 0.5;
    return MONITOR_PRIORITY[visual.status];
  };

  const sortedMonitorNodes: MonitorNodeItem[] = [...graph.nodes]
    .sort((a, b) => rankMonitorNode(nodeVisuals[a.id]) - rankMonitorNode(nodeVisuals[b.id]))
    .map((node) => ({
      node,
      visual: nodeVisuals[node.id]
    }));

  const activeNodeCount = Object.values(nodeVisuals).filter(
    (v) => v.status === "running" || v.status === "waiting"
  ).length;

  return {
    nodeVisuals,
    edgeStates,
    worktreePodActive,
    sortedMonitorNodes,
    activeNodeCount
  };
}

/**
 * 计算运行态合并/验证节点的依赖到位情况。
 * 这里只读取真实节点与入边做展示，不创建激活、解锁或调度行为。
 */
export function computeWorkflowMergeReadiness(
  run: WorkflowRun | null | undefined,
  graph: Pick<WorkflowGraphRecord, "nodes" | "edges" | "execution">,
  projection: Pick<WorkflowRunVisualProjection, "nodeVisuals"> | null | undefined
): Record<string, WorkflowMergeReadiness> {
  const result: Record<string, WorkflowMergeReadiness> = {};
  if (!run || !projection) return result;

  const includedImplementers = new Set<OrchestrationRoleId>();
  if (graph.execution?.implementationMode === "unified") {
    includedImplementers.add("frontend");
  } else if (run.mode === "full") {
    includedImplementers.add("frontend");
    includedImplementers.add("backend");
  } else if (run.mode === "frontend_only") {
    includedImplementers.add("frontend");
  } else if (run.mode === "backend_only") {
    includedImplementers.add("backend");
  }

  for (const mergeNode of graph.nodes.filter(
    (node) => node.type === "merge" || node.role === "merge"
  )) {
    const dependencies = Array.from(new Set(
      graph.edges
        .filter((edge) => edge.kind === "normal" && edge.to === mergeNode.id)
        .map((edge) => graph.nodes.find((node) => node.id === edge.from))
        .filter((node): node is WorkflowGraphNode =>
          Boolean(node && includedImplementers.has(node.role as OrchestrationRoleId))
        )
        .map((node) => node.id)
    )).map((id) => graph.nodes.find((node) => node.id === id)!);
    const total = dependencies.length;
    const ready = dependencies.filter(
      (node) => projection.nodeVisuals[node.id]?.status === "done"
    ).length;
    const waitingForDependency = dependencies.some((node) => {
      const visual = projection.nodeVisuals[node.id];
      return Boolean(visual?.waitingApproval || visual?.status === "waiting");
    });
    const mergeVisual = projection.nodeVisuals[mergeNode.id];

    let state: WorkflowMergeReadiness["state"] = "idle";
    if (waitingForDependency) {
      state = "waiting";
    } else if (mergeVisual?.status === "failed") {
      state = "failed";
    } else if (mergeVisual?.status === "running") {
      state = "running";
    } else if (total > 0 && ready === total) {
      // 返工后仍保留上一轮检查点时，旧的“已完成”不能冒充本轮验证已完成。
      state = run.status !== "fixing" && mergeVisual?.status === "done" ? "done" : "ready";
    } else if (mergeVisual?.status === "done" && total === 0) {
      state = "done";
    }

    const ratio = total > 0 ? ` · ${ready}/${total}` : "";
    const mergeTotal = Math.max(0, run.mergeTotal ?? 0);
    const mergeCompleted = mergeTotal > 0 ? Math.min(mergeTotal, Math.max(0, run.mergeCompleted ?? 0)) : 0;
    const mergeRatio = mergeTotal > 0 ? ` · ${mergeCompleted}/${mergeTotal}` : ratio;
    const text =
      state === "waiting"
        ? `○ 等待上游${ratio}`
        : state === "running"
          ? `● 合并中${mergeRatio}`
          : state === "done"
            ? `✓ 已完成${ratio}`
            : state === "failed"
              ? run.mergeState === "conflict"
                ? `× 合并冲突${mergeRatio}`
                : `× 合并失败${mergeRatio}`
              : state === "ready"
                ? `○ 已就绪${ratio}`
                : `○ 未触发${ratio}`;
    const ariaLabel =
      state === "waiting"
        ? `等待上游依赖${total > 0 ? `，已到位 ${ready}/${total}` : ""}`
        : state === "running"
          ? `正在合并 Worktree${mergeTotal > 0 ? `，已完成 ${mergeCompleted}/${mergeTotal}` : ""}`
          : state === "done"
            ? "合并验证已完成"
            : state === "failed"
              ? run.mergeState === "conflict"
                ? `合并发生文件冲突${mergeTotal > 0 ? `，已完成 ${mergeCompleted}/${mergeTotal}` : ""}`
                : "合并验证失败"
              : state === "ready"
                ? `合并验证依赖已到位，${ready}/${total}`
                : `合并验证未触发${total > 0 ? `，当前 ${ready}/${total}` : ""}`;

    result[mergeNode.id] = {
      nodeId: mergeNode.id,
      ready,
      total,
      state,
      text,
      ariaLabel
    };
  }

  return result;
}

const ACTIVE_WORKFLOW_RUN_STATUSES = new Set<WorkflowRun["status"]>([
  "planning",
  "awaiting_approval",
  "implementing",
  "reviewing",
  "fixing"
]);

/**
 * 收集“此刻确实可流转”的边。
 * 审批只让边保持活动态等待，不产生新 token；解除阻塞后同一 token 重新出现才会播放一次。
 */
export function collectWorkflowFlowTokens(
  run: WorkflowRun | null | undefined,
  graph: Pick<WorkflowGraphRecord, "edges">,
  projection: Pick<WorkflowRunVisualProjection, "nodeVisuals" | "edgeStates"> | null | undefined
): WorkflowFlowSignalToken[] {
  if (!run || !projection || !ACTIVE_WORKFLOW_RUN_STATUSES.has(run.status)) return [];

  const tokens: WorkflowFlowSignalToken[] = [];
  for (const edge of graph.edges) {
    const edgeState = projection.edgeStates[edge.id];
    if (edgeState !== "active" && edgeState !== "loop-active") continue;
    const target = projection.nodeVisuals[edge.to];
    // activeEdgeIds 可能先于 Worker 真正启动写入；必须等目标节点实际运行且没有停在审批上。
    if (!target || target.status !== "running" || target.waitingApproval) continue;
    const kind = edgeState === "loop-active" ? "loop" : "normal";
    const activation = target.stage?.id ?? `round-${run.round}`;
    tokens.push({
      edgeId: edge.id,
      kind,
      token: `${run.id}:${edge.id}:${kind}:${activation}`
    });
  }
  return tokens;
}

/** 对比同一运行中的前后快照；首次观测和已存在的流转 token 都不重播。 */
export function selectNewWorkflowFlowTokens(
  previous: readonly WorkflowFlowSignalToken[] | null,
  current: readonly WorkflowFlowSignalToken[]
): WorkflowFlowSignalToken[] {
  if (previous === null) return [];
  const known = new Set(previous.map((item) => item.token));
  return current.filter((item) => !known.has(item.token));
}

/** 三泳道甘特分段条数据 */
export interface TraceTimelineSegment {
  entry: WorkflowTraceEntry;
  index: number;
  leftPct: number;
  widthPct: number;
}

/** 三泳道时间轴计算结果 */
export interface TraceTimelineMetrics {
  totalDurationMs: number;
  byLane: Record<WorkflowTraceLane, TraceTimelineSegment[]>;
}

/** 计算三泳道（input / model / tool）甘特时间轴比例位置 */
export function computeTraceTimelineMetrics(
  traces: readonly WorkflowTraceEntry[]
): TraceTimelineMetrics {
  const byLane: Record<WorkflowTraceLane, TraceTimelineSegment[]> = {
    input: [],
    model: [],
    tool: []
  };

  if (traces.length === 0) {
    return { totalDurationMs: 0, byLane };
  }

  // 解析时间戳；若时间戳缺失或相同，退化为顺序累加 offset，确保甘特条永不堆叠消失
  const parsedStarts = traces.map((t) => Date.parse(t.startedAt));
  const allValidTs = parsedStarts.every((v) => Number.isFinite(v));
  const minTs = allValidTs ? Math.min(...parsedStarts) : 0;

  let fallbackCursor = 0;
  const spans = traces.map((entry, index) => {
    const dur = Math.max(10, Number.isFinite(entry.durationMs) ? entry.durationMs : 40);
    let offsetMs: number;
    if (allValidTs) {
      offsetMs = Math.max(0, parsedStarts[index] - minTs);
    } else {
      offsetMs = fallbackCursor;
      fallbackCursor += dur;
    }
    return { entry, index, offsetMs, dur };
  });

  const maxEnd = Math.max(100, ...spans.map((s) => s.offsetMs + s.dur));

  for (const span of spans) {
    const rawLeft = (span.offsetMs / maxEnd) * 100;
    const rawWidth = Math.max(5, (span.dur / maxEnd) * 100);
    const clampedLeft = Math.min(95, Math.max(0, rawLeft));
    const clampedWidth = Math.min(100 - clampedLeft, rawWidth);
    byLane[span.entry.lane].push({
      entry: span.entry,
      index: span.index,
      leftPct: Number(clampedLeft.toFixed(2)),
      widthPct: Number(clampedWidth.toFixed(2))
    });
  }

  return {
    totalDurationMs: Math.round(maxEnd),
    byLane
  };
}

/** 校验前端编排图草稿合法性（与后端 01-spec.md 第 4.1 节完全对齐） */
export function validateWorkflowGraphDraft(
  nodes: readonly WorkflowGraphNode[],
  edges: readonly WorkflowGraphEdge[]
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (nodes.length < 1 || nodes.length > 32) {
    errors.push("画布节点数量必须在 1 到 32 个之间");
  }

  const nodeIds = new Set<string>();
  let hasRoleNode = false;

  for (const node of nodes) {
    if (!node.id || !node.id.trim()) {
      errors.push("存在缺少 ID 的节点");
      continue;
    }
    if (nodeIds.has(node.id)) {
      errors.push(`存在重复的节点 ID：${node.id}`);
    }
    nodeIds.add(node.id);
    if (node.type === "role") {
      hasRoleNode = true;
    }
  }

  if (nodes.length > 0 && !hasRoleNode) {
    errors.push("拓扑图中至少需要包含 1 个「Agent 角色」节点");
  }

  for (const node of nodes) {
    if (node.onFail && node.onFail.startsWith("loop-to:")) {
      const targetId = node.onFail.slice("loop-to:".length);
      if (!nodeIds.has(targetId)) {
        errors.push(`节点「${node.title || node.id}」的失败回跳目标节点「${targetId}」不存在`);
      }
    }
  }

  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (!edge.id || !edge.id.trim()) {
      errors.push("存在缺少 ID 的连线");
      continue;
    }
    if (edgeIds.has(edge.id)) {
      errors.push(`存在重复的连线 ID：${edge.id}`);
    }
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      errors.push(`连线「${edge.label || edge.id}」引用了不存在的起点或终点节点`);
    } else if (edge.from === edge.to) {
      errors.push(`连线「${edge.label || edge.id}」不允许自环连接`);
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/** 恢复标准工程级自动排布（标准节点归位，自定义扩展节点排在下方安全区） */
export function autoLayoutStandardGraph(nodes: readonly WorkflowGraphNode[], routed = false): WorkflowGraphNode[] {
  const count = routed ? nodes.filter(node => node.role === "custom").length : 0;
  let customIdx = 0;
  return nodes.map((node) => {
    if (count && node.role === "custom") return { ...node, x: 1292 + customIdx++ * 300, y: 184 };
    const stdPos = STANDARD_NODE_POSITIONS[node.id];
    if (stdPos) {
      return { ...node, x: stdPos.x + (["reviewer", "delivery"].includes(node.role) ? 300 * count : 0), y: stdPos.y };
    }
    const col = customIdx % 4;
    const row = Math.floor(customIdx / 4);
    customIdx += 1;
    return {
      ...node,
      x: 120 + col * 320,
      y: 470 + row * 168
    };
  });
}

/**
 * 画布上只影响展示的内容（节点增删、连线、工具权限、门禁处置策略与不变量说明）是否开放编辑。
 * 标准节点的执行依赖通过规则面板生成，不允许手绘连线绕过审批和审测。
 */
export const DISPLAY_ONLY_GRAPH_EDITABLE = false;

/** 与运行时一致：每个职责取图中同职责节点里标准编号的那个，没有则取第一个。 */
const executionNodeIds: Record<string, string> = {
  planner: "n-plan",
  frontend: "n-fe",
  backend: "n-be",
  reviewer: "n-review",
  gate: "n-gate",
  merge: "n-merge",
  delivery: "n-done"
};

/** 流水线实际读取的节点；不参与的职责（如手工新增的 custom 节点）返回 undefined。 */
export function findExecutionNodeId(
  nodes: readonly WorkflowGraphNode[],
  role: string
): string | undefined {
  if (!Object.hasOwn(executionNodeIds, role)) return undefined;
  const expectedType = role === "merge" ? "merge" : role === "gate" || role === "delivery" ? "gate" : "role";
  const candidates = nodes.filter((node) => node.role === role && node.type === expectedType);
  return (candidates.find((node) => node.id === executionNodeIds[role]) ?? candidates[0])?.id;
}

/** 节点是否被流水线读取：手工新增的节点与多余的同类节点不参与执行。 */
export function isExecutionNode(nodes: readonly WorkflowGraphNode[], node: WorkflowGraphNode): boolean {
  return findExecutionNodeId(nodes, node.role) === node.id;
}

/** 创建画布新增节点草稿 */
export function createDraftGraphNode(
  kind: "role" | "gate" | "merge",
  existingNodes: readonly WorkflowGraphNode[]
): WorkflowGraphNode {
  const suffix = Math.random().toString(36).slice(2, 6);
  const id = `n-${kind}-${suffix}`;
  const count = existingNodes.length;

  if (kind === "gate") {
    return {
      id,
      type: "gate",
      role: "gate",
      title: "新增质量门禁",
      icon: "🛡️",
      x: 520 + (count % 3) * 44,
      y: 450,
      harnessId: "creaone-native",
      modelId: "质量不变量",
      permission: "approval",
      requireApproval: true,
      onFail: "block",
      maxRounds: 3,
      invariant: "请补充门禁校验规则"
    };
  }

  if (kind === "merge") {
    return {
      id,
      type: "merge",
      role: "merge",
      title: "Worktree 合并点",
      icon: "🌿",
      x: 860 + (count % 3) * 32,
      y: 450,
      harnessId: "creaone-native",
      modelId: "GitCheckpoint",
      permission: "checkpoint",
      prompt: "自动合并并行工作树并生成 Git Checkpoint"
    };
  }

  return {
    id,
    type: "role",
    role: "custom",
    title: "新增专项 Agent",
    icon: "🤖",
    x: 240 + (count % 4) * 44,
    y: 450,
    harnessId: "deepseek-harness",
    modelId: "",
    permission: "worktree_write",
    worktreeGroup: true,
    prompt: "执行专项研发或验证任务"
  };
}

/** 创建画布新增连线草稿 */
export function createDraftGraphEdge(
  fromId: string,
  toId: string,
  existingEdges: readonly WorkflowGraphEdge[],
  kind: "normal" | "loop" = "normal"
): WorkflowGraphEdge {
  let idx = existingEdges.length + 1;
  while (existingEdges.some((e) => e.id === `e-${idx}`)) {
    idx += 1;
  }
  return {
    id: `e-${idx}`,
    from: fromId,
    to: toId,
    kind,
    label: kind === "loop" ? "失败回跳 · loop-to" : "流转"
  };
}

/** 画布聚焦信号 */
export interface CanvasFocusSignal {
  nodeId: string;
  seq: number;
}

/** 判定当前聚焦信号是否应当触发画布平移（仅在收到全新 seq 时生效，防止 nodes 刷新触发回跳） */
export function shouldApplyCanvasFocusSignal(
  signal: CanvasFocusSignal | null | undefined,
  lastFocusedSeq: number
): signal is CanvasFocusSignal {
  return Boolean(signal && signal.nodeId && signal.seq > 0 && signal.seq !== lastFocusedSeq);
}

/** 计算将目标节点居中到视口时的平移坐标 */
export function computeCenteredViewportPosition(
  target: { x: number; y: number },
  viewportSize: { width: number; height: number },
  zoom: number
): { x: number; y: number } {
  return {
    x: viewportSize.width / 2 - (target.x + GRAPH_NODE_WIDTH / 2) * zoom,
    y: viewportSize.height / 2 - (target.y + GRAPH_NODE_HEIGHT / 2) * zoom
  };
}
