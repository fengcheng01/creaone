/**
 * 编排指挥台右侧抽屉组件
 * 设计态：节点与连线属性检查器（引擎与模型联动、审测回跳策略；工具权限、门禁处置策略与连线仅作展示，不改变执行）
 * 运行态：三泳道执行时间轴（Input / Model / Tool）、实时流式输出与变更 Diff / Git Checkpoint 回滚
 */

import { Select } from "../ui/Select";
import { remainingRevisions } from "../../../../common/workflow-routing";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { UnifiedModelPicker } from "../UnifiedModelPicker";
import {
  formatWorkflowFailureBanner,
  formatWorkflowRouteBadge,
  type UnifiedModelSelection,
} from "../../utils/unifiedModelSelection";
import { apiClient } from "../../api/client";
import type {
  GitCheckpoint,
  HarnessId,
  HarnessInfo,
  ModelProvider,
  PublicAgentModelConnection,
  ReasoningLevel,
  WorkflowGraphEdge,
  WorkflowGraphEdgeKind,
  WorkflowGraphNode,
  WorkflowGraphPermission,
  WorkflowRun,
  WorkflowWorkspaceVerification
} from "../../types/contract";
import type { StudioSelection } from "./GraphCanvas";
import {
  DISPLAY_ONLY_GRAPH_EDITABLE,
  computeWorkflowNodeTiming,
  computeTraceTimelineMetrics,
  describeWorkflowEdgeActivityBadge,
  describeWorkflowEdgeRuntime,
  describeRuntimeActivityBadge,
  isExecutionNode,
  resolveStudioEngineColor,
  type WorkflowRunVisualProjection
} from "../../utils/workflowGraph";
import { RunDiagnosisPanel } from "./RunDiagnosisPanel";
import { StageFailureEvidence } from "./StageFailureEvidence";
import { WorkflowIssueList } from "./WorkflowIssueList";
import {
  parseWorkflowReviewOutput,
  toWorkflowReviewIssueView,
  type WorkflowReviewIssueView
} from "../../../../common/workflow-review";

interface NodeInspectorDrawerProps {
  routed: boolean;
  mode: "design" | "runtime";
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  harnesses: HarnessInfo[];
  models: ModelProvider[];
  selected: StudioSelection;
  runtimeProjection?: WorkflowRunVisualProjection | null;
  activeRun?: WorkflowRun | null;
  sessionRuns: readonly WorkflowRun[];
  onSelectRun: (id: string) => void;
  onRecoverRun?: () => void;
  recoveringRun?: boolean;
  checkpoints: GitCheckpoint[];
  submittingApproval?: boolean;
  revertingCheckpointId?: string | null;
  onGateDecision?: (decision: "approve" | "revise" | "reject", feedback?: string) => void;
  onRevertCheckpoint?: (checkpointId: string, filePath?: string) => void;
  onJumpToRightDiff?: () => void;
  onUpdateNode: (nodeId: string, patch: Partial<WorkflowGraphNode>) => void;
  /** 保存单个节点配置并立即持久化（运行时也可用） */
  onSaveNodeConfig?: (nodeId: string, patch: Partial<WorkflowGraphNode>) => void;
  onDeleteNode: (nodeId: string) => void;
  onUpdateEdge: (edgeId: string, patch: Partial<WorkflowGraphEdge>) => void;
  onDeleteEdge: (edgeId: string) => void;
  /** 单独重跑某阶段（支持显式跨来源/跨厂商切换引擎、模型、连接与思考等级） */
  onRetryStage?: (
    role: "planner" | "frontend" | "backend" | "reviewer",
    override: {
      harnessId?: HarnessId;
      modelId?: string;
      modelSource?: "inherit" | "native" | "creaone";
      sharedConnectionId?: string;
      reasoning?: ReasoningLevel;
      confirmRouteChange?: boolean;
    }
  ) => void;
  retryingStage?: boolean;
  /** 由画布横幅或诊断区发起的精确定位请求 */
  viewRequest?: RuntimeDrawerRequest | null;
  onInspectNodeOutput?: (nodeId?: string) => void;
  onClose?: () => void;
}

export type RuntimeDrawerTab = "trace" | "output" | "diff" | "diagnosis";

function formatRecordedDuration(value: number | null, applicable = true) {
  if (!applicable) return "不适用";
  if (value === null) return "未记录";
  if (value < 1000) return `${Math.max(0, Math.round(value))} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

function ReviewWorkspaceVerificationBadge({ verification }: { verification: WorkflowWorkspaceVerification }) {
  const status = verification.status === "consistent"
    ? "工作区稳定"
    : verification.status === "changed"
      ? "审测期间有改动"
      : "无法确认稳定";
  const scope = verification.scope === "workspace"
    ? `全工作区 ${verification.files} 项`
    : verification.scope === "changed-files"
      ? `本次改动 ${verification.files} 项`
      : "未形成可靠核验范围";
  return (
    <div
      className={`studio-review-verification ${verification.status}`}
      role="status"
      title={verification.reason}
      data-runtime-section="workspace-verification"
    >
      <strong>{status}</strong>
      <span>{scope}</span>
      {verification.reason && <small>{verification.reason}</small>}
    </div>
  );
}

export interface RuntimeDrawerRequest {
  tab: RuntimeDrawerTab;
  section?: "issues" | "failures";
  seq: number;
}

/** 标注只用于展示、不改变执行的编辑项 */
function ReadonlyNote({ children }: { children: React.ReactNode }) {
  return <div className="studio-readonly-note">{children}</div>;
}

/** 格式化 Unified Diff 单行类别 */
function classifyDiffLine(line: string): "hunk" | "add" | "del" | "ctx" {
  if (
    line.startsWith("@@") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("Index:") ||
    line.startsWith("===")
  ) {
    return "hunk";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

/** 格式化 ISO 时间点为本地时分秒 */
function formatTraceTime(iso?: string): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

export const NodeInspectorDrawer: React.FC<NodeInspectorDrawerProps> = ({
  mode,
  routed,
  nodes,
  edges,
  harnesses,
  models,
  selected,
  runtimeProjection,
  activeRun,
  sessionRuns,
  onSelectRun,
  onRecoverRun,
  recoveringRun,
  checkpoints,
  submittingApproval = false,
  revertingCheckpointId = null,
  onGateDecision,
  onRevertCheckpoint,
  onJumpToRightDiff,
  onUpdateNode,
  onDeleteNode,
  onUpdateEdge,
  onDeleteEdge,
  onRetryStage,
  onSaveNodeConfig,
  retryingStage = false,
  viewRequest,
  onInspectNodeOutput,
  onClose
}) => {
  const [runtimeTab, setRuntimeTab] = useState<RuntimeDrawerTab>("trace");
  const [agentModelConnections, setAgentModelConnections] = useState<PublicAgentModelConnection[]>([]);
  useEffect(() => {
    void apiClient.listAgentModelConnections().then(setAgentModelConnections).catch(() => {});
  }, []);
  const [selectedTraceIdx, setSelectedTraceIdx] = useState(0);
  const [gateFeedback, setGateFeedback] = useState("");
  const drawerBodyRef = useRef<HTMLDivElement | null>(null);
  const selectRuntimeTab = (tab: RuntimeDrawerTab) => {
    setRuntimeTab(tab);
    requestAnimationFrame(() => drawerBodyRef.current?.scrollTo({ top: 0, behavior: "auto" }));
  };

  /** 切换选中节点时重置展开的轨迹索引，防止越界 */
  useEffect(() => {
    setSelectedTraceIdx(0);
  }, [selected?.kind, selected?.id]);

  useEffect(() => {
    if (!viewRequest || mode !== "runtime") return;
    setRuntimeTab(viewRequest.tab);
    if (!viewRequest.section) return;
    let innerFrame = 0;
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        const section = drawerBodyRef.current?.querySelector<HTMLElement>(
          `[data-runtime-section="${viewRequest.section}"]`
        );
        const reduceMotion = document.documentElement.dataset.reducedMotion === "on";
        section?.scrollIntoView({
          block: "start",
          behavior: reduceMotion ? "auto" : "smooth"
        });
      });
    });
    return () => {
      cancelAnimationFrame(outerFrame);
      if (innerFrame) cancelAnimationFrame(innerFrame);
    };
  }, [mode, viewRequest]);

  useEffect(() => {
    if (!onClose) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  const selectedNode = useMemo(
    () => (selected?.kind === "node" ? nodes.find((n) => n.id === selected.id) ?? null : null),
    [nodes, selected]
  );
  const retryPlanBlocked = Boolean(
    activeRun &&
    activeRun.mode !== "review_only" &&
    activeRun.profileSnapshot.requirePlanApproval &&
    (selectedNode?.role === "frontend" || selectedNode?.role === "backend") &&
    (!activeRun.planApproval || activeRun.planApproval.version !== (activeRun.planVersion ?? 0))
  );
  const runtimeNode = useMemo(() => {
    if (mode !== "runtime") return null;
    if (selectedNode) return selectedNode;
    if (selected?.kind === "edge") return null;
    return nodes[0] ?? null;
  }, [mode, nodes, selected, selectedNode]);

  // 4B：运行态「最后活动时间/心跳」——即便引擎不上报工具事件，也能看出 worker 是否还在动、是否静默过久。
  const [nowTick, setNowTick] = useState(() => Date.now());
  const runIsActive = Boolean(activeRun) && !["completed", "halted", "failed", "cancelled"].includes(activeRun!.status);
  useEffect(() => {
    if (!runIsActive) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runIsActive]);
  const activityTimes = useMemo(() => {
    const run = activeRun;
    if (!run) return { run: 0, node: 0 };
    let runMax = 0;
    let nodeMax = 0;
    const bump = (value: string | undefined, current: number) => {
      const ms = value ? Date.parse(value) : NaN;
      return Number.isFinite(ms) ? Math.max(current, ms) : current;
    };
    for (const stage of run.stages) {
      const matchesNode = Boolean(runtimeNode) && (
        stage.nodeId ? stage.nodeId === runtimeNode!.id : stage.role === runtimeNode!.role
      );
      const values: Array<string | undefined> = [stage.startedAt, stage.lastActivityAt, stage.finishedAt];
      for (const tr of stage.traces ?? []) values.push(tr.startedAt, tr.finishedAt);
      for (const value of values) {
        runMax = bump(value, runMax);
        if (matchesNode) nodeMax = bump(value, nodeMax);
      }
    }
    const updated = Date.parse(run.updatedAt);
    if (!runMax) runMax = Number.isFinite(updated) ? updated : 0;
    if (!nodeMax) nodeMax = runMax;
    return { run: runMax, node: nodeMax };
  }, [activeRun, runtimeNode]);


  // 单阶段重跑的就地覆盖状态（完整模型身份：引擎/来源/连接/模型/思考等级），优先回显冻结的 profileSnapshot。
  const [retrySelection, setRetrySelection] = useState<UnifiedModelSelection>({
    harnessId: "creaone-native",
    modelSource: "native",
    modelId: "",
    reasoning: "auto",
  });
  useEffect(() => {
    if (!selectedNode) return;
    const roleKey = selectedNode.role === "planner" || selectedNode.role === "frontend" ||
      selectedNode.role === "backend" || selectedNode.role === "reviewer"
      ? selectedNode.role
      : null;
    const frozenRole = activeRun && roleKey ? activeRun.profileSnapshot.roles[roleKey] : undefined;
    const frozenBinding = frozenRole?.modelBinding;
    const harnessId = frozenRole?.harnessId ?? selectedNode.harnessId ?? "creaone-native";
    const modelSource = frozenBinding?.source
      ?? frozenRole?.modelSource
      ?? selectedNode.modelSource
      ?? (frozenRole?.sharedConnectionId || selectedNode.sharedConnectionId ? "creaone" : "inherit");
    const sharedConnectionId = modelSource === "creaone"
      ? (frozenBinding?.connectionId ?? frozenRole?.sharedConnectionId ?? selectedNode.sharedConnectionId ?? "")
      : undefined;
    const modelId = frozenBinding?.modelId ?? frozenRole?.modelId ?? selectedNode.modelId ?? "";
    const reasoning = frozenRole?.reasoning ?? selectedNode.reasoning ?? "auto";
    setRetrySelection({
      harnessId,
      modelSource,
      ...(sharedConnectionId ? { sharedConnectionId } : {}),
      modelId,
      reasoning,
    });
  }, [activeRun?.id, activeRun?.revision, selectedNode?.id]);

  // 右侧抽屉宽度可拖拽调整并记忆（内容多时便于查看）
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("creaone.studio.drawerWidth"));
      if (Number.isFinite(saved) && saved >= 320 && saved <= 760) return saved;
    } catch { /* 忽略存储读取失败 */ }
    return 368;
  });
  const resizeStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);
  const handleResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    resizeStateRef.current = { startX: e.clientX, startWidth: drawerWidth };
    const onMove = (ev: PointerEvent) => {
      const state = resizeStateRef.current;
      if (!state) return;
      // 抽屉在右侧：左缘向左拖（clientX 变小）应加宽
      const next = Math.min(760, Math.max(320, state.startWidth + (state.startX - ev.clientX)));
      setDrawerWidth(next);
    };
    const cleanup = () => {
      resizeStateRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      setDrawerWidth((w) => {
        try { localStorage.setItem("creaone.studio.drawerWidth", String(w)); } catch { /* 忽略存储写入失败 */ }
        return w;
      });
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const selectedEdge = useMemo(
    () => (selected?.kind === "edge" ? edges.find((e) => e.id === selected.id) ?? null : null),
    [edges, selected]
  );
  const selectedEdgeState = selectedEdge
    ? runtimeProjection?.edgeStates[selectedEdge.id] ?? "idle"
    : null;

  const runtimeVisual = runtimeNode ? runtimeProjection?.nodeVisuals[runtimeNode.id] ?? null : null;
  const runtimeStage = runtimeVisual?.stage ?? null;
  const nodeTiming = useMemo(
    () => computeWorkflowNodeTiming(activeRun, runtimeNode, runtimeStage, nowTick),
    [activeRun, nowTick, runtimeNode, runtimeStage]
  );
  const heartbeatScope = runtimeTab === "diagnosis" ? "run" : "node";
  const heartbeatBadge = activeRun
    ? runtimeTab !== "diagnosis" && selectedEdge && !runtimeNode
      ? describeWorkflowEdgeActivityBadge(selectedEdge, selectedEdgeState ?? "idle")
      : describeRuntimeActivityBadge({
          scope: heartbeatScope,
          visual: heartbeatScope === "node" ? runtimeVisual : null,
          runActive: runIsActive,
          lastActivityAt: heartbeatScope === "run" ? activityTimes.run : activityTimes.node,
          nowMs: nowTick
        })
    : null;
  const triggerHistory = activeRun?.stages.filter(stage => stage.nodeId === runtimeNode?.id && stage.trigger) ?? [];
  const traceMetrics = useMemo(
    () => computeTraceTimelineMetrics(runtimeVisual?.traces ?? []),
    [runtimeVisual?.traces]
  );

  /** 与当前流水线关联的 Git Checkpoint 记录 */
  const matchedCheckpoints = useMemo(() => {
    const ids = new Set(activeRun?.checkpointIds ?? []);
    if (ids.size === 0) return [];
    return checkpoints.filter((cp) => ids.has(cp.id));
  }, [activeRun?.checkpointIds, checkpoints]);

  // 1. 运行态抽屉头部文案
  let headerTitle = "节点检查器";
  let headerSubtitle = "点击画布节点或连线查看详情";
  if (mode === "runtime" && runtimeTab === "diagnosis") {
    headerTitle = "运行路径对照";
    headerSubtitle = activeRun
      ? `试运行与实际执行 · Round ${activeRun.round}/${activeRun.maxRounds}`
      : "当前会话暂无流水线记录";
  } else if (mode === "runtime" && runtimeNode) {
    const engMeta = resolveStudioEngineColor(runtimeNode.harnessId, harnesses);
    headerTitle = runtimeNode.title;
    headerSubtitle = `${engMeta.name} · ${runtimeNode.modelId || "默认模型"}`;
  } else if (selectedEdge) {
    const fromN = nodes.find((n) => n.id === selectedEdge.from);
    const toN = nodes.find((n) => n.id === selectedEdge.to);
    headerTitle = mode === "runtime" ? "连线运行状态" : "连线属性配置";
    headerSubtitle = `${fromN?.title || selectedEdge.from} → ${toN?.title || selectedEdge.to}`;
  } else if (selectedNode) {
    headerTitle = selectedNode.title;
    headerSubtitle = `节点 ID：${selectedNode.id}`;
  }

  const selectedEdgeStatus = selectedEdge && selectedEdgeState
    ? describeWorkflowEdgeRuntime(selectedEdge, selectedEdgeState)
    : null;

  return (
    <aside className="studio-right-drawer" style={{ "--drawer-width": `${drawerWidth}px` } as React.CSSProperties}>
      <div
        className="studio-drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右侧面板宽度"
        title="拖动调整宽度（双击恢复默认）"
        onPointerDown={handleResizeStart}
        onDoubleClick={() => {
          setDrawerWidth(368);
          try { localStorage.setItem("creaone.studio.drawerWidth", "368"); } catch { /* 忽略存储写入失败 */ }
        }}
      />
      <div className="studio-drawer-head">
        <div style={{ minWidth: 0 }}>
          <div className="studio-drawer-title" title={headerTitle}>
            {headerTitle}
          </div>
          <div className="studio-drawer-subtitle" title={headerSubtitle}>
            {headerSubtitle}
          </div>
        </div>
        <div className="studio-drawer-head-actions">
          <span className="studio-mini-chip">{mode === "runtime" ? "运行观测" : "设计态"}</span>
          {onClose && (
            <button
              type="button"
              className="studio-drawer-close"
              aria-label="关闭右侧面板"
              title="关闭（Esc）"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {mode === "runtime" && (
        <div className="studio-drawer-tabs" role="tablist" aria-label="节点观测子面板">
          <button
            type="button"
            role="tab"
            aria-selected={runtimeTab === "trace"}
            className={`studio-drawer-tab ${runtimeTab === "trace" ? "active" : ""}`}
            onClick={() => selectRuntimeTab("trace")}
            aria-label="三泳道轨迹"
            title="三泳道轨迹"
          >
            轨迹
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={runtimeTab === "output"}
            className={`studio-drawer-tab ${runtimeTab === "output" ? "active" : ""}`}
            onClick={() => selectRuntimeTab("output")}
            aria-label="实时输出"
            title="实时输出"
          >
            输出
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={runtimeTab === "diff"}
            className={`studio-drawer-tab ${runtimeTab === "diff" ? "active" : ""}`}
            onClick={() => selectRuntimeTab("diff")}
            aria-label="变更与 Diff"
            title="变更与 Diff"
          >
            变更
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={runtimeTab === "diagnosis"}
            className={`studio-drawer-tab ${runtimeTab === "diagnosis" ? "active" : ""}`}
            onClick={() => selectRuntimeTab("diagnosis")}
            aria-label="运行路径对照"
            title="运行路径对照"
          >
            对照
          </button>
          {heartbeatBadge && (
            <span
              className={`studio-drawer-heartbeat ${heartbeatBadge.tone}`}
              title={heartbeatBadge.title}
            >
              <span className="studio-hb-dot" aria-hidden="true" />
              {heartbeatBadge.text}
            </span>
          )}
        </div>
      )}

      <div className="studio-drawer-body" ref={drawerBodyRef}>
        {/* ===================== 运行态内容 ===================== */}
        {mode === "runtime" && runtimeTab === "diagnosis" && (
          activeRun
            ? <RunDiagnosisPanel run={activeRun} nowMs={nowTick} sessionRuns={sessionRuns} onSelectRun={onSelectRun}
                onRecoverRun={onRecoverRun} recoveringRun={recoveringRun}
                onInspectOutput={onInspectNodeOutput} />
            : <div className="diagnosis-empty">当前会话还没有可对照的运行记录。</div>
        )}
        {mode === "runtime" && runtimeTab !== "diagnosis" && !runtimeNode && selectedEdge && selectedEdgeStatus && (
          <div
            className={`node-reason studio-edge-runtime-card ${selectedEdgeStatus.tone}`}
            data-edge-runtime-state={selectedEdgeState}
          >
            <div className="studio-edge-runtime-head">
              <strong>{selectedEdge.label || "未命名连线"}</strong>
              <span className={`studio-runtime-chip ${selectedEdgeStatus.tone}`}>
                {selectedEdgeStatus.label}
              </span>
            </div>
            <div>{selectedEdgeStatus.detail}</div>
            <div className="studio-edge-runtime-route">
              {nodes.find((node) => node.id === selectedEdge.from)?.title || selectedEdge.from}
              <span aria-hidden="true"> → </span>
              {nodes.find((node) => node.id === selectedEdge.to)?.title || selectedEdge.to}
            </div>
            <div className="studio-edge-runtime-hint">
              选择节点可查看该节点的轨迹、输出与变更；「对照」查看整轮路径。
            </div>
          </div>
        )}
        {mode === "runtime" && runtimeTab !== "diagnosis" && runtimeNode && (
          <>
            {runtimeVisual?.reason && <div className="node-reason">
              <strong>执行依据</strong>{runtimeVisual.reason}
              {triggerHistory.length > 1 && <details>
                <summary>历次执行（{triggerHistory.length}）</summary>
                {triggerHistory.map((stage, index) => <div key={stage.id}>{index + 1}. {stage.trigger}</div>)}
              </details>}
            </div>}
            <div className="studio-node-handoff" data-runtime-section="handoff">
              <div className="studio-node-handoff-head">
                <strong>交给该节点的材料</strong>
                <span>{runtimeStage?.handoff ? "实际派发快照" : "尚未派发或历史记录未保存"}</span>
              </div>
              {runtimeStage?.handoff ? (
                <div className="studio-node-handoff-grid">
                  <span>任务</span>
                  <div>{runtimeStage.handoff.task}</div>
                  <span>接口与验收约定</span>
                  <div>{runtimeStage.handoff.contract || "未记录"}</div>
                  <span>可修改范围</span>
                  <div>{runtimeStage.handoff.writeScope}</div>
                  <span>已授权验证</span>
                  <div>
                    {runtimeStage.handoff.verificationCommands.length
                      ? runtimeStage.handoff.verificationCommands.map((command) => (
                          <code key={command}>{command}</code>
                        ))
                      : "本次未附加获批命令"}
                  </div>
                </div>
              ) : (
                <div className="studio-node-handoff-empty">
                  该节点还没有可展示的派发记录；任务、契约和修改范围只从真实派发快照读取。
                </div>
              )}
            </div>
            <div className="studio-node-timing" data-runtime-section="timing">
              <div className="studio-node-timing-head">
                <strong>耗时拆解</strong>
                <span>只读真实事件，不按总时长猜测</span>
              </div>
              <div className="studio-node-timing-grid">
                <div>
                  <span>等依赖</span>
                  <strong>{formatRecordedDuration(nodeTiming.waitingDependencyMs)}</strong>
                </div>
                <div>
                  <span>等审批</span>
                  <strong>{formatRecordedDuration(
                    nodeTiming.waitingApprovalMs,
                    runtimeNode.role === "gate"
                  )}</strong>
                </div>
                <div>
                  <span>等并发名额</span>
                  <strong>{formatRecordedDuration(
                    nodeTiming.waitingConcurrencyMs,
                    Boolean(runtimeStage)
                  )}</strong>
                </div>
                <div>
                  <span>实际执行</span>
                  <strong>{formatRecordedDuration(
                    nodeTiming.executionMs,
                    runtimeNode.role !== "gate" &&
                      runtimeNode.role !== "merge" &&
                      runtimeNode.role !== "reviewer" &&
                      runtimeNode.role !== "custom"
                  )}</strong>
                </div>
                {runtimeNode.role === "merge" && (
                  <div>
                    <span>合并</span>
                    <strong>{formatRecordedDuration(nodeTiming.mergeMs)}</strong>
                  </div>
                )}
                {(runtimeNode.role === "reviewer" || runtimeNode.role === "custom") && (
                  <div>
                    <span>审测与验证</span>
                    <strong>{formatRecordedDuration(nodeTiming.verificationMs)}</strong>
                  </div>
                )}
              </div>
            </div>
            {/* 门禁节点处于等待确认时，提供完整审批操作与重规划意见输入 */}
            {runtimeVisual?.status === "waiting" &&
              activeRun?.status === "awaiting_approval" &&
              onGateDecision && (
                <div className="studio-gate-drawer-box">
                  <div style={{ fontSize: "var(--ui-font-sm)", fontWeight: 700, color: "var(--amber)" }}>
                    规划规格已就绪，等待人工确认放行
                  </div>
                  {runtimeNode.invariant && (
                    <div style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-secondary)" }}>
                      门禁不变量：{runtimeNode.invariant}
                    </div>
                  )}
                  <input
                    type="text"
                    className="studio-form-input"
                    value={gateFeedback}
                    onChange={(e) => setGateFeedback(e.target.value)}
                    disabled={submittingApproval}
                    placeholder="如需修订规划，可填写补充意见后点击「提交重规划」"
                  />
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-green studio-btn-sm"
                      style={{ flex: 1 }}
                      disabled={submittingApproval}
                      onClick={() => {
                        onGateDecision("approve", gateFeedback.trim() || undefined);
                        setGateFeedback("");
                      }}
                    >
                      ✓ 批准并开发
                    </button>
                    <button
                      type="button"
                      className="btn btn-subtle studio-btn-sm"
                      disabled={submittingApproval || remainingRevisions(activeRun) === 0}
                      onClick={() => {
                        onGateDecision("revise", gateFeedback.trim() || undefined);
                        setGateFeedback("");
                      }}
                    >
                      {remainingRevisions(activeRun) === 0 ? "修订已达上限" : "✎ 提交重规划"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger studio-btn-sm"
                      disabled={submittingApproval}
                      onClick={() => {
                        onGateDecision("reject", gateFeedback.trim() || undefined);
                        setGateFeedback("");
                      }}
                    >
                      ✕ 拒绝
                    </button>
                  </div>
                </div>
              )}

            {/* Tab 1: 三泳道轨迹 */}
            {runtimeTab === "trace" && (
              <>
                {!runtimeVisual || runtimeVisual.traces.length === 0 ? (
                  <div className="studio-empty-tip">
                    {activeRun
                      ? "该节点暂未产生三泳道执行轨迹（等待调度或该节点为非执行类门禁/合并点）。"
                      : "当前会话暂无运行中的流水线。可在对话中输入 /orchestrate 或点击顶栏快捷启动闭环任务。"}
                  </div>
                ) : (
                  <>
                    <div className="studio-swimlanes-card">
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          fontSize: "var(--ui-font-xs)",
                          fontWeight: 700
                        }}
                      >
                        <span>三泳道执行时间轴（Input / Model / Tool）</span>
                        <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                          {runtimeVisual.traces.length} 步 · {traceMetrics.totalDurationMs}ms
                        </span>
                      </div>
                      {(
                        [
                          { key: "input", label: "输入" },
                          { key: "model", label: "模型" },
                          { key: "tool", label: "工具" }
                        ] as const
                      ).map((lane) => (
                        <div key={lane.key} className="studio-lane-row">
                          <span className="studio-lane-label">{lane.label}</span>
                          <div className="studio-lane-track">
                            {traceMetrics.byLane[lane.key].map((seg) => (
                              <button
                                key={seg.entry.id}
                                type="button"
                                className={`studio-lane-seg ${lane.key} ${
                                  seg.index === selectedTraceIdx ? "active" : ""
                                }`}
                                style={{ left: `${seg.leftPct}%`, width: `${seg.widthPct}%` }}
                                title={`${seg.entry.title} (${seg.entry.durationMs}ms)`}
                                onClick={() => setSelectedTraceIdx(seg.index)}
                              />
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="studio-trace-list">
                      {runtimeVisual.traces.map((tr, idx) => {
                        const dotColor =
                          tr.lane === "input"
                            ? "var(--studio-blue)"
                            : tr.lane === "model"
                              ? "var(--accent)"
                              : "var(--green)";
                        const isOpen = idx === selectedTraceIdx;
                        const statusColor =
                          tr.status === "error"
                            ? "var(--red)"
                            : tr.status === "running"
                              ? "var(--accent)"
                              : "var(--green)";
                        return (
                          <div key={tr.id} className="studio-trace-item">
                            <button
                              type="button"
                              className="studio-trace-item-head"
                              onClick={() => setSelectedTraceIdx(isOpen ? -1 : idx)}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 6,
                                  minWidth: 0
                                }}
                              >
                                <span
                                  className="studio-trace-lane-dot"
                                  style={{ background: dotColor }}
                                />
                                <strong className="studio-trace-title">{tr.title}</strong>
                              </div>
                              <span
                                style={{
                                  fontFamily: "var(--font-mono)",
                                  fontSize: "var(--ui-font-caption)",
                                  color: tr.status === "error" ? "var(--red)" : "var(--text-muted)",
                                  flexShrink: 0
                                }}
                              >
                                {tr.durationMs}ms
                              </span>
                            </button>

                            {isOpen && (
                              <div className="studio-trace-detail">
                                <div className="studio-kv-table">
                                  <span>泳道</span>
                                  <span>{tr.lane.toUpperCase()}</span>
                                  <span>状态</span>
                                  <span style={{ color: statusColor, fontWeight: 700 }}>
                                    {tr.status === "ok"
                                      ? "完成 (OK)"
                                      : tr.status === "error"
                                        ? "异常 (ERROR)"
                                        : "运行中"}
                                  </span>
                                  <span>开始</span>
                                  <span>{formatTraceTime(tr.startedAt)}</span>
                                  <span>耗时</span>
                                  <span>{tr.durationMs} ms</span>
                                </div>
                                {tr.payload && (
                                  <div className="studio-code-box">{tr.payload}</div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            {/* Tab 2: 实时输出 */}
            {runtimeTab === "output" && (() => {
              const raw = runtimeVisual?.output?.trim() || "";
              const parsedReview = raw ? parseWorkflowReviewOutput(raw) : null;
              const stageReview = runtimeVisual?.stage?.reviewResult;
              const currentRoundReview = runtimeNode?.role === "reviewer" && runtimeVisual?.stage
                ? [...(activeRun?.reviews ?? [])].reverse()
                  .find(review => review.round === runtimeVisual.stage?.round)
                : undefined;
              const normalizeIssues = (
                issues: ReadonlyArray<Parameters<typeof toWorkflowReviewIssueView>[0]>
              ): WorkflowReviewIssueView[] => issues
                .map(toWorkflowReviewIssueView)
                .filter((issue): issue is WorkflowReviewIssueView => Boolean(issue));
              const review = currentRoundReview && runtimeVisual?.stage?.status !== "running"
                ? {
                    passed: currentRoundReview.passed,
                    summary: currentRoundReview.summary,
                    issues: normalizeIssues(currentRoundReview.issues)
                  }
                : stageReview
                  ? {
                      passed: stageReview.passed,
                      summary: stageReview.summary,
                      issues: normalizeIssues(stageReview.issues)
                    }
                  : parsedReview;
              const isReviewNode = runtimeNode?.role === "reviewer" || runtimeNode?.role === "custom";
              const outputTitle = review
                ? runtimeNode?.role === "custom"
                  ? "专项审查问题单"
                  : "本轮审测问题单"
                : "节点输出";
              return (
                <>
                  <div className="studio-output-heading">
                    <strong>{outputTitle}</strong>
                    <span>{isReviewNode ? "问题优先展示，原始审测 JSON 已折叠" : "失败工具和测试输出优先展示"}</span>
                  </div>
                  {currentRoundReview?.workspaceVerification && (
                    <ReviewWorkspaceVerificationBadge verification={currentRoundReview.workspaceVerification} />
                  )}
                  <StageFailureEvidence stage={runtimeVisual?.stage} traces={runtimeVisual?.traces ?? []} />
                  {review && (
                    <div data-runtime-section="issues">
                      <WorkflowIssueList
                        title={runtimeNode?.role === "custom" ? "专项问题明细" : "本轮审测问题明细"}
                        passed={review.passed}
                        summary={review.summary}
                        issues={review.issues}
                      />
                    </div>
                  )}
                  {!review && raw && (
                    <div className="studio-output-prose">
                      <MarkdownRenderer content={raw} />
                    </div>
                  )}
                  {review && raw && (
                    <details className="studio-raw-output">
                      <summary>查看原始审测输出</summary>
                      <pre>{raw}</pre>
                    </details>
                  )}
                  {!review && !raw && (
                    <div className="studio-code-box" style={{ maxHeight: "none" }}>
                      该节点尚未产生运行输出（等待流水线流转至此阶段）。
                    </div>
                  )}
                </>
              );
            })()}

            {/* Tab 3: 变更 & Diff + Checkpoint 回滚 */}
            {runtimeTab === "diff" && (
              <>
                {activeRun && activeRun.checkpointIds.length > 0 && (
                  <div className="studio-checkpoint-panel">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap"
                      }}
                    >
                      <span style={{ fontSize: "var(--ui-font-detail)", fontWeight: 700, color: "var(--green)" }}>
                        ✓ 已关联 {activeRun.checkpointIds.length} 个 Git Checkpoint 保护
                      </span>
                      {onJumpToRightDiff && (
                        <button
                          type="button"
                          className="btn btn-subtle studio-btn-sm"
                          onClick={onJumpToRightDiff}
                        >
                          ↗ 在工作台 Diff 面板查看
                        </button>
                      )}
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                      {activeRun.checkpointIds.map((cpId) => {
                        const cp = matchedCheckpoints.find((c) => c.id === cpId);
                        const busy = revertingCheckpointId === cpId;
                        return (
                          <div key={cpId} className="studio-cp-row">
                            <div style={{ minWidth: 0 }}>
                              <code className="workflow-cp-chip">{cpId.slice(0, 10)}</code>
                              {cp && (
                                <span
                                  style={{
                                    marginLeft: 6,
                                    fontSize: "var(--ui-font-xs)",
                                    color: "var(--text-muted)"
                                  }}
                                >
                                  {cp.files.length} 个文件
                                  {cp.reverted ? "（已回滚）" : ""}
                                </span>
                              )}
                            </div>
                            {onRevertCheckpoint && (
                              <button
                                type="button"
                                className="btn btn-subtle studio-btn-sm"
                                disabled={busy || Boolean(cp?.reverted)}
                                onClick={() => onRevertCheckpoint(cpId)}
                              >
                                {busy ? "回滚中…" : cp?.reverted ? "已回滚" : "↺ 回滚检查点"}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {!runtimeVisual || runtimeVisual.files.length === 0 ? (
                  <div className="studio-empty-tip">
                    该节点为只读角色或尚未产生代码文件变更。可点击「前端实现」「后端实现」或「Worktree 合并」节点查看阶段变更 Diff。
                  </div>
                ) : (
                  runtimeVisual.files.map((file) => {
                    const lines = file.diffText ? file.diffText.split(/\r?\n/) : [];
                    return (
                      <div key={file.filePath} className="studio-diff-file-card">
                        <div className="studio-diff-file-head">
                          <span title={file.filePath}>{file.filePath}</span>
                          <span>
                            <b style={{ color: "var(--green)" }}>+{file.additions}</b> /{" "}
                            <b style={{ color: "var(--red)" }}>-{file.deletions}</b>
                          </span>
                        </div>
                        {lines.length > 0 ? (
                          <div className="studio-diff-lines">
                            {lines.map((line, lineIdx) => {
                              const kind = classifyDiffLine(line);
                              return (
                                <div key={lineIdx} className={`studio-diff-line ${kind}`}>
                                  {line || " "}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div style={{ padding: 8, fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                            共变更 +{file.additions} / -{file.deletions} 行（详见工作台 Diff 面板）。
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </>
            )}
          </>
        )}

        {/* ===================== 设计态内容 ===================== */}
        {activeRun &&
          selectedNode &&
          selectedNode.type === "role" &&
          (selectedNode.role === "planner" || selectedNode.role === "frontend" ||
            selectedNode.role === "backend" || selectedNode.role === "reviewer") && (() => {
            const latestRoleStage = [...activeRun.stages].reverse().find((s) => s.role === selectedNode.role);
            const failureBanner = latestRoleStage?.status === "failed"
              ? formatWorkflowFailureBanner(latestRoleStage.failureCategory)
              : activeRun.haltReason === "model_route_changed"
                ? formatWorkflowFailureBanner("route_changed")
                : null;
            return (
              <div className="studio-form-group studio-retry-stage">
                <label className="studio-form-label">重跑本阶段（可就地切换引擎 / 模型 / 厂商连接 / 思考等级）</label>
                {latestRoleStage && (
                  <div style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-secondary)", marginBottom: 6 }}>
                    上次执行路由：{formatWorkflowRouteBadge({
                      harnessId: latestRoleStage.harnessId,
                      modelId: latestRoleStage.modelId,
                      modelSource: latestRoleStage.modelSource,
                      sharedConnectionId: latestRoleStage.sharedConnectionId,
                      providerName: latestRoleStage.providerName,
                      connectionName: latestRoleStage.connectionName,
                    }, agentModelConnections)}{latestRoleStage.modelId ? ` · ${latestRoleStage.modelId}` : ""}
                  </div>
                )}
                {failureBanner && (
                  <div
                    role="alert"
                    style={{
                      fontSize: "var(--ui-font-xs)",
                      lineHeight: 1.45,
                      padding: "6px 8px",
                      marginBottom: 6,
                      borderRadius: 6,
                      border: "1px solid var(--red, #e5484d)",
                      background: "color-mix(in srgb, var(--red, #e5484d) 8%, transparent)",
                      color: "var(--red, #e5484d)",
                    }}
                  >
                    <strong>{failureBanner.title}</strong>
                    <div style={{ marginTop: 2, color: "var(--text-primary)" }}>{failureBanner.hint}</div>
                  </div>
                )}
                <UnifiedModelPicker
                  compact
                  showReasoning
                  idPrefix={`studio-retry-${selectedNode.id}`}
                  value={retrySelection}
                  onChange={setRetrySelection}
                  harnesses={harnesses}
                  models={models}
                  connections={agentModelConnections}
                  engineLabel="重跑引擎"
                  modelLabel="重跑模型（自动携带来源与连接）"
                />
                <div style={{ display: "flex", gap: 6, marginTop: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    onClick={() =>
                      (onSaveNodeConfig ?? onUpdateNode)(selectedNode.id, {
                        harnessId: retrySelection.harnessId,
                        modelSource: retrySelection.modelSource,
                        sharedConnectionId: retrySelection.modelSource === "creaone"
                          ? (retrySelection.sharedConnectionId ?? "")
                          : undefined,
                        modelId: retrySelection.modelId,
                        reasoning: retrySelection.reasoning && retrySelection.reasoning !== "auto"
                          ? retrySelection.reasoning
                          : undefined,
                      })
                    }
                  >
                    保存配置
                  </button>
                  <button
                    type="button"
                    className="btn btn-accent"
                    disabled={retryingStage || retryPlanBlocked}
                    title={retryPlanBlocked ? "当前计划尚未批准，不能重跑实现并写入工作区" : undefined}
                    onClick={() => {
                      const roleKey = selectedNode.role as "planner" | "frontend" | "backend" | "reviewer";
                      const frozenRole = activeRun.profileSnapshot.roles[roleKey];
                      const frozenBinding = frozenRole?.modelBinding;
                      const prevHarness = frozenRole?.harnessId ?? selectedNode.harnessId;
                      const prevSource = frozenBinding?.source ?? frozenRole?.modelSource ?? "inherit";
                      const prevConnId = prevSource === "creaone"
                        ? (frozenBinding?.connectionId ?? frozenRole?.sharedConnectionId ?? "")
                        : "";
                      const prevModel = frozenBinding?.modelId ?? frozenRole?.modelId ?? "";
                      const nextConnId = retrySelection.modelSource === "creaone"
                        ? (retrySelection.sharedConnectionId ?? "")
                        : "";
                      const routeTargetChanged =
                        retrySelection.harnessId !== prevHarness ||
                        retrySelection.modelSource !== prevSource ||
                        nextConnId !== prevConnId;
                      const modelChanged = retrySelection.modelId.trim() !== prevModel;
                      const needsRouteConfirm = activeRun.haltReason === "model_route_changed" && !routeTargetChanged;
                      const override = routeTargetChanged || needsRouteConfirm
                        ? {
                          harnessId: retrySelection.harnessId,
                          modelSource: retrySelection.modelSource,
                          sharedConnectionId: retrySelection.modelSource === "creaone" ? nextConnId : "",
                          modelId: retrySelection.modelId.trim(),
                          ...(retrySelection.reasoning && retrySelection.reasoning !== "auto"
                            ? { reasoning: retrySelection.reasoning }
                            : {}),
                          ...(needsRouteConfirm ? { confirmRouteChange: true } : {}),
                        }
                        : {
                          ...(modelChanged ? { modelId: retrySelection.modelId.trim() } : {}),
                          ...(retrySelection.reasoning && retrySelection.reasoning !== "auto"
                            ? { reasoning: retrySelection.reasoning }
                            : {}),
                        };
                      onRetryStage?.(roleKey, override);
                    }}
                  >
                    {retryingStage ? "重跑中…" : activeRun.haltReason === "model_route_changed"
                      ? "↻ 确认新路由并重跑"
                      : selectedNode.role === "reviewer" && routed && nodes.some(n => n.role === "custom")
                        ? "↻ 重跑全部审测" : "↻ 重跑本阶段"}
                  </button>
                </div>
                <div style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)", marginTop: 4 }}>
                  {retryPlanBlocked
                    ? "当前计划尚未批准或规划已变化，只能查看和调整节点配置；请先确认计划后再重跑实现。"
                    : "选择模型时会自动携带对应来源与厂商连接；重跑仅影响本阶段，已完成阶段与工作树保持不变，不会改变权限或跳过审批。"}
                </div>
              </div>
            );
          })()}

        {mode === "design" && !selectedNode && !selectedEdge && (
          <>
            <div className="studio-sync-notice">
              ✓ 画布规则保存后自动双向同步至全局编排配置与日常 Master 提示词
            </div>
            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.65 }}>
              1. 点击左侧拓扑模板可一键切换四角色异构引擎组合，或新建自定义可编辑副本；
              <br />
              2. 拖动节点卡片标题可自由调整坐标，Git Worktree 并行隔离舱随节点位置自动伸缩；
              <br />
              3. 在「执行规则与试运行」中设置依赖、返工和重规划次数。
            </div>
          </>
        )}

        {mode === "design" && selectedEdge && (
          <>
            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-edge-kind">
                连线语义类型
              </label>
              <Select
                id="studio-edge-kind"
                className="studio-form-select"
                value={selectedEdge.kind}
                disabled={!DISPLAY_ONLY_GRAPH_EDITABLE}
                onChange={(e) =>
                  onUpdateEdge(selectedEdge.id, {
                    kind: e.target.value as WorkflowGraphEdgeKind
                  })
                }
              >
                <Select.Option value="normal">主序流转边（实线流光）</Select.Option>
                <Select.Option value="loop">审测失败回跳边（朱红虚线 · loop-to）</Select.Option>
              </Select>
            </div>
            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-edge-label">
                连线标签
              </label>
              <input
                id="studio-edge-label"
                className="studio-form-input"
                value={selectedEdge.label}
                disabled={!DISPLAY_ONLY_GRAPH_EDITABLE}
                onChange={(e) => onUpdateEdge(selectedEdge.id, { label: e.target.value })}
                placeholder="例如：提交规划规格 / 审测失败回跳"
              />
            </div>
            {!DISPLAY_ONLY_GRAPH_EDITABLE && (
              <ReadonlyNote>
                在「执行规则与试运行」中调整依赖和返工条件。拖动节点只改变布局。
              </ReadonlyNote>
            )}
            {DISPLAY_ONLY_GRAPH_EDITABLE && (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => onDeleteEdge(selectedEdge.id)}
              >
                删除此连线
              </button>
            )}
          </>
        )}

        {mode === "design" && selectedNode && selectedNode.type === "gate" && (
          <>
            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-gate-title">
                门禁名称
              </label>
              <input
                id="studio-gate-title"
                className="studio-form-input"
                value={selectedNode.title}
                onChange={(e) => onUpdateNode(selectedNode.id, { title: e.target.value })}
              />
            </div>

            {selectedNode.role === "gate" && <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-gate-approve">
                需人工点击确认才放行
              </label>
              <Select
                id="studio-gate-approve"
                className="studio-form-select"
                value={selectedNode.requireApproval ? "true" : "false"}
                onChange={(e) =>
                  onUpdateNode(selectedNode.id, {
                    requireApproval: e.target.value === "true"
                  })
                }
              >
                <Select.Option value="true">是 · 暂停流水线等待人工确认</Select.Option>
                <Select.Option value="false">否 · 一键跳过确认自动放行</Select.Option>
              </Select>
            </div>}

            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-gate-invariant">
                门禁不变量说明（Invariant）
              </label>
              <textarea
                id="studio-gate-invariant"
                className="studio-form-textarea"
                value={selectedNode.invariant ?? ""}
                disabled={!DISPLAY_ONLY_GRAPH_EDITABLE}
                onChange={(e) => onUpdateNode(selectedNode.id, { invariant: e.target.value })}
              />
            </div>

            {!DISPLAY_ONLY_GRAPH_EDITABLE && (
              <ReadonlyNote>
                在「执行规则与试运行」设置重规划上限。不变量说明仅供参考。
              </ReadonlyNote>
            )}

            {isExecutionNode(nodes, selectedNode) ? (
              !DISPLAY_ONLY_GRAPH_EDITABLE && (
                <ReadonlyNote>该节点对应流水线的固定环节，不能从画布移除。</ReadonlyNote>
              )
            ) : (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => onDeleteNode(selectedNode.id)}
              >
                删除此节点
              </button>
            )}
          </>
        )}

        {mode === "design" && selectedNode && selectedNode.type !== "gate" && (
          <>
            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-node-title">
                节点显示名称
              </label>
              <input
                id="studio-node-title"
                className="studio-form-input"
                value={selectedNode.title}
                onChange={(e) => onUpdateNode(selectedNode.id, { title: e.target.value })}
              />
            </div>

            {routed && selectedNode.role === "custom" ? (
              <ReadonlyNote>每轮在综合审测前只读执行，使用审测角色的引擎和模型。可在执行规则中管理专项。</ReadonlyNote>
            ) : <>
            <div className="studio-form-group">
              <UnifiedModelPicker
                compact
                idPrefix={`studio-node-${selectedNode.id}`}
                value={{
                  harnessId: selectedNode.harnessId,
                  modelSource: selectedNode.modelSource ?? (selectedNode.sharedConnectionId ? "creaone" : "inherit"),
                  ...(selectedNode.sharedConnectionId ? { sharedConnectionId: selectedNode.sharedConnectionId } : {}),
                  modelId: selectedNode.modelId,
                  reasoning: selectedNode.reasoning,
                }}
                onChange={(next) => {
                  onUpdateNode(selectedNode.id, {
                    harnessId: next.harnessId,
                    modelSource: next.modelSource,
                    sharedConnectionId: next.modelSource === "creaone" ? next.sharedConnectionId : undefined,
                    modelId: next.modelId,
                  });
                }}
                harnesses={harnesses}
                models={models}
                connections={agentModelConnections}
                engineLabel="绑定执行引擎（支持跨厂商混搭）"
                modelLabel="模型（自动携带来源与厂商连接）"
              />
            </div>

            {selectedNode.type === "role" && (
              <div className="studio-form-group">
                <label className="studio-form-label" htmlFor="studio-node-reasoning">
                  思考等级（内置模型生效；外部 CLI 引擎忽略）
                </label>
                <Select
                  id="studio-node-reasoning"
                  className="studio-form-select"
                  value={selectedNode.reasoning ?? "auto"}
                  onChange={(e) => onUpdateNode(selectedNode.id, { reasoning: e.target.value as ReasoningLevel })}
                >
                  <Select.Option value="auto">自动（跟随模型）</Select.Option>
                  <Select.Option value="low">低</Select.Option>
                  <Select.Option value="medium">中</Select.Option>
                  <Select.Option value="high">高</Select.Option>
                </Select>
              </div>
            )}

            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-node-perm">
                工具权限与工作树隔离
              </label>
              <Select
                id="studio-node-perm"
                className="studio-form-select"
                value={selectedNode.permission}
                disabled={!DISPLAY_ONLY_GRAPH_EDITABLE}
                onChange={(e) => {
                  const nextPerm = e.target.value as WorkflowGraphPermission;
                  onUpdateNode(selectedNode.id, {
                    permission: nextPerm,
                    worktreeGroup: nextPerm === "worktree_write"
                  });
                }}
              >
                <Select.Option value="read_only">强制只读（read_only · 禁用写入）</Select.Option>
                <Select.Option value="worktree_write">独立 Git Worktree 隔离读写</Select.Option>
                <Select.Option value="checkpoint">合并生成 Git Checkpoint</Select.Option>
              </Select>
            </div>
            {!DISPLAY_ONLY_GRAPH_EDITABLE && (
              <ReadonlyNote>
                不改变执行：各阶段的工具权限由阶段类型决定，规划与审测只读，实现与返工可写；是否使用独立工作树由编排设置中的并行隔离决定。
              </ReadonlyNote>
            )}

            {selectedNode.role === "reviewer" && (
              <>
                {routed ? <ReadonlyNote>按责任方处理阻塞问题，请在「执行规则与试运行」中调整。</ReadonlyNote> :
                  <div className="studio-form-group">
                    <label className="studio-form-label" htmlFor="studio-node-onfail">审测失败时</label>
                    <Select id="studio-node-onfail" className="studio-form-select"
                      value={selectedNode.onFail === "block" ? "block" : "fix"}
                      onChange={event => onUpdateNode(selectedNode.id, { onFail: event.target.value === "block"
                        ? "block" : `loop-to:${nodes.find(node => node.role === "frontend")?.id ?? "n-fe"}` })}>
                      <Select.Option value="block">停止并交给人工处理</Select.Option>
                      <Select.Option value="fix">按问题归属返工</Select.Option>
                    </Select>
                  </div>}

                <div className="studio-form-group">
                  <label className="studio-form-label" htmlFor="studio-node-maxrounds">
                    最大审测返工轮次（1 ~ 5）
                  </label>
                  <Select
                    id="studio-node-maxrounds"
                    className="studio-form-select"
                    value={selectedNode.maxRounds ?? 3}
                    onChange={(e) =>
                      onUpdateNode(selectedNode.id, {
                        maxRounds: Number(e.target.value)
                      })
                    }
                  >
                    {[1, 2, 3, 4, 5].map((num) => (
                      <Select.Option key={num} value={num}>
                        {num} 轮
                      </Select.Option>
                    ))}
                  </Select>
                </div>
              </>
            )}

            </>}
            <div className="studio-form-group">
              <label className="studio-form-label" htmlFor="studio-node-prompt">
                {routed && selectedNode.role === "custom" ? "检查要求" : "节点专属系统提示词 / 约束规范"}
              </label>
              <textarea
                id="studio-node-prompt"
                className="studio-form-textarea"
                value={selectedNode.prompt ?? ""}
                onChange={(e) => onUpdateNode(selectedNode.id, { prompt: e.target.value })}
              />
            </div>

            {selectedNode.role !== "custom" && <div className="studio-sync-notice">
              ✓ 已开启双轨同步：保存后全局 4 角色配置与日常 Master 提示词同步更新
            </div>}

            {isExecutionNode(nodes, selectedNode) ? (
              !DISPLAY_ONLY_GRAPH_EDITABLE && (
                <ReadonlyNote>该节点对应流水线的固定阶段，不能从画布移除。</ReadonlyNote>
              )
            ) : (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => onDeleteNode(selectedNode.id)}
              >
                删除此节点
              </button>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
